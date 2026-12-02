// plugins/ttprueba.js
import axios from 'axios';
import { CookieJar } from 'tough-cookie';
import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import { pipeline } from 'stream/promises';

// ─── 1. Cookies (OBLIGATORIAS solo para el CDN; sin ellas el MP4 da 403) ─────
// Valores tomados de Storage/Cookies de la sesión abierta. Caducan: si el CDN
// devuelve 403, refresca msToken y tt_chain_token desde el navegador.
const COOKIES = {
  tt_csrf_token: 'SleB4J5W-bdwxZq2QUkoNNonRkJtFCOGxemY',
  tt_chain_token: 'saJx6LpHvg71mYcHmD9CDg==',
  tiktok_webapp_theme_source: 'light',
  tiktok_webapp_theme: 'light',
  msToken: 'KUqEInD3Tt8gSB0Zpg08QCQPE07seB2_pVWmhAO-fxdL9HsAMn0GfXrfQ2XrUIsmy_wJdNzr5jMeTE5VYXtxO518fsCp3s4yJTmWvAAFIhxI6qhnsENvFv13FKjFcREil25KvaAOQpco3RpVxoB8XuAtFVKU_hw=',
  ttwid: '7714043591807567378',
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

// Quita ?_r=1&_t=... y #... — con esos params TikTok sirve otra página SIN api-data
function cleanUrl(url) {
  try {
    const u = new URL(url);
    u.search = '';
    u.hash = '';
    return u.toString();
  } catch {
    return url;
  }
}

// <script id="api-data"> → videoDetail.itemInfo.itemStruct
function parseItemFromHtml(html) {
  if (typeof html !== 'string') return null;
  const m = html.match(/<script[^>]*id="api-data"[^>]*>([\s\S]*?)<\/script>/);
  if (!m) return null;
  try {
    const j = JSON.parse(m[1]);
    return j?.videoDetail?.itemInfo?.itemStruct || null;
  } catch {
    return null;
  }
}

async function fetchHtml(url, ua) {
  const res = await client.get(url, {
    responseType: 'text',
    headers: ua ? { 'User-Agent': ua } : undefined,
  });
  const finalUrl =
    res.request?.res?.responseUrl ||
    res.request?._redirectable?._currentUrl ||
    url;
  return { html: res.data, finalUrl };
}

async function resolveItem(link, id) {
  let finalUrl = link;

  // A) Petición directa al enlace (axios sigue el redirect de vt.tiktok.com)
  try {
    const r = await fetchHtml(cleanUrl(link));
    finalUrl = r.finalUrl;
    const it = parseItemFromHtml(r.html);
    if (it) return it;
  } catch { /* sigue */ }

  // B) URL canónica construida desde el ID (del enlace o de la URL final)
  const vid = id || extractVideoId(finalUrl);
  if (vid) {
    for (const ua of [null, MOBILE_UA]) {
      try {
        const r = await fetchHtml(`${BASE}/@_/video/${vid}`, ua);
        const it = parseItemFromHtml(r.html);
        if (it) return it;
      } catch { /* siguiente intento */ }
    }
  }

  // C) Fallback: feed recomendado (solo si el vídeo está en el feed actual)
  try {
    const params = {
      aid: '1988',
      app_name: 'tiktok_web',
      device_platform: 'web_mobile',
      channel: 'tiktok_web',
      count: '3',
      from_page: 'fyp',
      region: 'CO',
      app_language: 'es',
      browser_language: 'es-US',
      browser_name: 'Mozilla',
      browser_online: 'true',
      browser_platform: 'Linux aarch64',
      browser_version: BROWSER_VERSION,
      cookie_enabled: 'true',
      screen_width: '412',
      screen_height: '915',
      tz_name: 'America/Bogota',
      os: 'android',
      device_id: '7714043591807567378',
      WebIdLastTime: '1796065742',
    };
    const { data } = await client.get(`${BASE}/api/recommend/item_list/`, { params });
    const found = (data?.itemList || []).find((i) => String(i.id) === String(vid));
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
    // El HTML puede traer v.playAddr (string); el feed trae PlayAddrStruct.UrlList[0]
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
    // el CDN responde 403 sin cookies: lo dejamos pasar para informar del motivo
    validateStatus: (s) => (s >= 200 && s < 400) || s === 403,
  });
  if (res.status === 403) {
    throw new Error('CDN 403: cookies caducadas (refresca msToken y tt_chain_token)');
  }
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

      const link = urlMatch[0];
      const id = extractVideoId(link);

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

      const vid = src.id || id || 'video';
      tmpFile = path.join(os.tmpdir(), `tt_${vid}_${crypto.randomBytes(4).toString('hex')}.mp4`);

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
        fileName: `${vid}.mp4`,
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