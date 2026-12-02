// plugins/ttprueba.js
import axios from 'axios';
import { CookieJar } from 'tough-cookie';
import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import { pipeline } from 'stream/promises';

// ─── 1. Credenciales (cópialas de la sesión abierta en el navegador) ─────────
const COOKIES = {
  tt_csrf_token: 'SleB4J5W-bdwxZq2QUkoNNonRkJtFCOGxemY',
  tt_chain_token: 'saJx6LpHvg71mYcHmD9CDg==',
  tiktok_webapp_theme_source: 'light',
  tiktok_webapp_theme: 'light',
  msToken: 'TAXgcwwfxhQN5v4yMoCZ3ac3mn4xDR82QmBQUcYK-DzEqK__QrW_AelTsTmX5DCECTRJuwFlkx3LXtJdQKtvqtZ1eJd6hl4JdZjz1utTz7l2Tdy8lRn0V92fLuGqIPe7rK_ZiNQsy8PH5Eb84u6u8huUcrujlV4=',
  ttwid: '1%7ChxaFOXDJsvlBJBJ-W5gmia_-jBEWuYJFQ04IsKDBoz0%7C1796068485%7C380a88b6a21bf38a24d35e4a50ea7e20000d25c3113f2025d769b6bb6dfcfdaf',
};

// ─── 2. UA + params ─────────────────────────────────────────────────────────
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const MOBILE_UA = 'Mozilla/5.0 (Linux; Android 11; moto g(9) play Build/RPXS31.Q2-58-17-7-3; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/157.0.8103.50 Mobile Safari/537.36';
const BROWSER_VERSION = '5.0 (Linux; Android 11; moto g(9) play Build/RPXS31.Q2-58-17-7-3; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/157.0.8103.50 Mobile Safari/537.36';

const BASE = 'https://www.tiktok.com';
const REFERER = 'https://www.tiktok.com/es/';

// ─── 3. Cookie jar + axios ──────────────────────────────────────────────────
const jar = new CookieJar();
for (const [k, v] of Object.entries(COOKIES)) {
  jar.setCookieSync(`${k}=${v}; Domain=.tiktok.com; Path=/`, BASE);
}

const client = axios.create({
  timeout: 30000,
  maxRedirects: 10,
  headers: {
    'User-Agent': UA,
    Referer: REFERER,
    Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'es-ES,es;q=0.9',
  },
  validateStatus: (s) => s >= 200 && s < 400,
});

client.interceptors.request.use(async (config) => {
  const cookie = await jar.getCookieString(config.url || BASE);
  if (cookie) config.headers.Cookie = cookie;
  return config;
});

client.interceptors.response.use(async (res) => {
  const sc = res.headers['set-cookie'];
  if (sc) {
    for (const c of sc) {
      try { await jar.setCookie(c, res.config.url || BASE); } catch { /* inválida */ }
    }
  }
  return res;
});

// ─── 4. Utilidades ──────────────────────────────────────────────────────────
function extractVideoId(input) {
  const s = String(input || '');
  const m =
    s.match(/\/video\/(\d{15,25})/) ||
    s.match(/\/v\/(\d{15,25})/) ||
    s.match(/[?&]item_id=(\d{15,25})/) ||
    s.match(/(?:^|\/)(\d{19})(?:$|[/?#])/);
  return m ? m[1] : null;
}

// CLAVE: quita ?_r=1&_t=... y #... — con esos params TikTok sirve otra página sin api-data
function cleanVideoUrl(url) {
  try {
    const u = new URL(url);
    u.search = '';
    u.hash = '';
    return u.toString();
  } catch {
    return url;
  }
}

async function resolveShortLink(url) {
  try {
    const res = await client.get(url, { responseType: 'text' });
    return res.request?.res?.responseUrl || res.request?._redirectable?._currentUrl || url;
  } catch {
    return url;
  }
}

// Extrae itemStruct del HTML: <script id="api-data"> → videoDetail.itemInfo.itemStruct
function parseItemFromHtml(html) {
  const m = html.match(/<script[^>]*id="api-data"[^>]*>([\s\S]*?)<\/script>/);
  if (!m) return null;
  try {
    const j = JSON.parse(m[1]);
    return j?.videoDetail?.itemInfo?.itemStruct || null;
  } catch {
    return null;
  }
}

async function resolveItem(link, id) {
  // A) HTML de la página del vídeo (URL LIMPIA, sin query)
  const cleanLink = cleanVideoUrl(link);
  try {
    const res = await client.get(cleanLink, { responseType: 'text' });
    let it = parseItemFromHtml(res.data);
    if (!it) {
      // Reintento con UA móvil (con el que se verificó que existe api-data)
      const res2 = await client.get(cleanLink, {
        responseType: 'text',
        headers: { 'User-Agent': MOBILE_UA },
      });
      it = parseItemFromHtml(res2.data);
    }
    if (it) return it;
  } catch { /* sigue */ }

  // B) Fallback: feed recomendado (solo si el vídeo está en el feed actual)
  try {
    const params = {
      aid: '1988', app_name: 'tiktok_web', device_platform: 'web_mobile',
      channel: 'tiktok_web', count: '9', from_page: 'fyp', region: 'CO',
      app_language: 'es', browser_language: 'es-US', cookie_enabled: 'true',
      screen_width: '412', screen_height: '915', browser_online: 'true',
      tz_name: 'America/Bogota', os: 'android', browser_platform: 'Linux aarch64',
      browser_version: BROWSER_VERSION, WebIdLastTime: '1796065742',
    };
    const { data } = await client.get(`${BASE}/api/recommend/item_list/`, { params });
    const found = (data?.itemList || []).find((i) => String(i.id) === String(id));
    if (found) return found;
  } catch { /* sin datos */ }

  return null;
}

function videoSources(item) {
  const v = item.video || {};
  const urls = (v.PlayAddrStruct && v.PlayAddrStruct.UrlList) || [];
  return {
    id: item.id,
    desc: (item.desc || '').trim(),
    author: item.author && item.author.uniqueId,
    duration: v.duration,
    definition: v.definition,
    playCount: item.stats && item.stats.playCount,
    downloadUrl: v.downloadAddr,
    // HTML trae v.playAddr (string); feed trae PlayAddrStruct.UrlList[0]
    playUrl: urls[0] || v.playAddr || null,
    playUrlAlt: urls[2] || null,
    bitrates: (v.bitrateInfo || []).map((b) => ({
      gear: b.GearName,
      codec: b.CodecType,
      bitrate: b.Bitrate,
      width: b.PlayAddr && b.PlayAddr.Width,
      height: b.PlayAddr && b.PlayAddr.Height,
      size: b.PlayAddr && b.PlayAddr.DataSize,
      url: (b.PlayAddr && b.PlayAddr.UrlList && b.PlayAddr.UrlList[0]) || null,
    })),
  };
}

async function downloadVideo(url, filePath) {
  const res = await client.get(url, {
    responseType: 'stream',
    timeout: 120000,
    maxRedirects: 5,
    headers: { Referer: REFERER, Accept: '*/*' },
  });
  await pipeline(res.data, fs.createWriteStream(filePath));
  const { size } = fs.statSync(filePath);
  if (!size) throw new Error('archivo descargado vacío');
  return size;
}

// ─── 5. Plugin ──────────────────────────────────────────────────────────────
export default {
  name: ['ttprueba'],
  category: 'owner',
  ownerOnly: true,

  async run({ sock, from, msg, text, reply, react }) {
    const raw = String(text || '');
    const urlMatch = raw.match(/https?:\/\/[^\s]+/);
    if (!urlMatch) return reply('Uso: *ttprueba <enlace de TikTok>*');

    let tmpFile = null;
    try {
      try { await react('⏳'); } catch { /* opcional */ }

      let link = urlMatch[0];
      let id = extractVideoId(link);
      if (!id) {
        link = await resolveShortLink(link);
        id = extractVideoId(link);
      }
      if (!id) {
        try { await react('❌'); } catch { /* opcional */ }
        return reply('❌ No pude extraer el ID del vídeo de ese enlace.');
      }

      const item = await resolveItem(link, id);
      if (!item) {
        try { await react('❌'); } catch { /* opcional */ }
        return reply('❌ No pude obtener los datos del vídeo. Puede ser privado o estar eliminado.');
      }

      const src = videoSources(item);
      const videoUrl = src.downloadUrl || src.playUrl;
      if (!videoUrl) {
        try { await react('❌'); } catch { /* opcional */ }
        return reply('❌ Ese post no contiene vídeo descargable (¿publicación de fotos?).');
      }

      tmpFile = path.join(os.tmpdir(), `tt_${id}_${crypto.randomBytes(4).toString('hex')}.mp4`);

      // Descarga con fallback: downloadAddr → playAddr
      let size;
      try {
        size = await downloadVideo(videoUrl, tmpFile);
      } catch (e) {
        if (src.playUrl && src.playUrl !== videoUrl) {
          size = await downloadVideo(src.playUrl, tmpFile);
        } else {
          throw e;
        }
      }

      const caption = [
        `🎬 @${src.author || 'desconocido'}`,
        src.desc ? src.desc.slice(0, 200) : '',
        `⏱ ${src.duration || '?'}s · ${(size / 1048576).toFixed(2)} MB`,
      ].filter(Boolean).join('\n');

      await sock.sendMessage(from, {
        video: { stream: fs.createReadStream(tmpFile) },
        mimetype: 'video/mp4',
        fileName: `${id}.mp4`,
        caption,
      }, { quoted: msg });

      try { await react('✅'); } catch { /* opcional */ }
    } catch (err) {
      try { await react('❌'); } catch { /* opcional */ }
      await reply(`❌ Error: ${err.message}`);
    } finally {
      if (tmpFile) {
        try { fs.unlinkSync(tmpFile); } catch { /* ya borrado */ }
      }
    }
  },
};