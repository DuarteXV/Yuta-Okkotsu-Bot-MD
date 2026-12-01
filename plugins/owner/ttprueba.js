// plugins/ttprueba.js
import axios from 'axios';
import { CookieJar } from 'tough-cookie';
import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import { pipeline } from 'stream/promises';

// ─── 1. Credenciales (cópialas de la sesión abierta en el navegador) ─────────
// Caducan: si empiezas a recibir 403 del CDN, refresca msToken y tt_chain_token.
const COOKIES = {
  tt_csrf_token: 'SleB4J5W-bdwxZq2QUkoNNonRkJtFCOGxemY',
  tt_chain_token: 'saJx6LpHvg71mYcHmD9CDg==',
  tiktok_webapp_theme_source: 'light',
  tiktok_webapp_theme: 'light',
  msToken: 'TAXgcwwfxhQN5v4yMoCZ3ac3mn4xDR82QmBQUcYK-DzEqK__QrW_AelTsTmX5DCECTRJuwFlkx3LXtJdQKtvqtZ1eJd6hl4JdZjz1utTz7l2Tdy8lRn0V92fLuGqIPe7rK_ZiNQsy8PH5Eb84u6u8huUcrujlV4=',
  ttwid: '1%7ChxaFOXDJsvlBJBJ-W5gmia_-jBEWuYJFQ04IsKDBoz0%7C1796068485%7C380a88b6a21bf38a24d35e4a50ea7e20000d25c3113f2025d769b6bb6dfcfdaf',
};

// Firma anti-bot (query de #24 / del detalle). Si el detalle viene vacío, rellénalas.
const X_BOGUS = '';
const X_GNARLY = '';
const X_DYNASAUR = '';

// ─── 2. UA Android Chrome móvil (coherente con os=android / browser_platform) ─
const UA = 'Mozilla/5.0 (Linux; Android 13; SM-S908B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';
const BROWSER_VERSION = '5.0 (Linux; Android 13; SM-S908B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';

const BASE = 'https://www.tiktok.com';
const REFERER = 'https://www.tiktok.com/es/';

// ─── 3. Cookie jar + axios con sesión persistente ────────────────────────────
const jar = new CookieJar();
for (const [k, v] of Object.entries(COOKIES)) {
  jar.setCookieSync(`${k}=${v}; Domain=.tiktok.com; Path=/`, BASE);
}

const client = axios.create({
  timeout: 30000,
  maxRedirects: 5,
  headers: {
    'User-Agent': UA,
    Referer: REFERER,
    Accept: '*/*',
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
      try { await jar.setCookie(c, res.config.url || BASE); } catch { /* cookie inválida */ }
    }
  }
  return res;
});

// ─── 4. Parámetros (literales de #24 y del detalle) ──────────────────────────
function feedParams(count = 9) {
  const p = {
    aid: '1988',
    app_name: 'tiktok_web',
    device_platform: 'web_mobile',
    channel: 'tiktok_web',
    app_language: 'es',
    browser_language: 'es-US',
    browser_name: 'Mozilla',
    browser_online: 'true',
    browser_platform: 'Linux aarch64',
    browser_version: BROWSER_VERSION,
    cookie_enabled: 'true',
    coverFormat: '2',
    data_collection_enabled: 'false',
    device_id: '7714043591807567378',
    focus_state: 'true',
    from_page: 'fyp',
    history_len: '2',
    isNonPersonalized: 'false',
    is_fullscreen: 'false',
    is_new_user: 'false',
    is_page_visible: 'true',
    os: 'android',
    priority_region: '',
    pullType: '1',
    referer: '',
    region: 'CO',
    root_referer: '',
    screen_height: '915',
    screen_width: '412',
    tz_name: 'America/Bogota',
    user_is_login: 'false',
    webcast_language: 'es',
    WebIdLastTime: '1796065742',
    count: String(count),
  };
  if (X_BOGUS) p['X-Bogus'] = X_BOGUS;
  if (X_GNARLY) p['X-Gnarly'] = X_GNARLY;
  if (X_DYNASAUR) p['X-Dynosaur'] = X_DYNASAUR;
  return p;
}

function detailParams(itemId) {
  const p = {
    itemId: String(itemId),
    aid: '1988',
    app_name: 'tiktok_web',
    device_platform: 'web_mobile',
    channel: 'tiktok_web',
    region: 'CO',
    priority_region: '',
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
    referer: '',
    root_referer: '',
    user_is_login: 'false',
    webcast_language: 'es',
    is_page_visible: 'true',
    focus_state: 'true',
    history_len: '2',
    from_page: 'video',
    WebIdLastTime: '1796065742',
  };
  if (X_BOGUS) p['X-Bogus'] = X_BOGUS;
  if (X_GNARLY) p['X-Gnarly'] = X_GNARLY;
  if (X_DYNASAUR) p['X-Dynosaur'] = X_DYNASAUR;
  return p;
}

// ─── 5. Utilidades ───────────────────────────────────────────────────────────
function extractVideoId(input) {
  const s = String(input || '');
  const m =
    s.match(/\/video\/(\d{15,25})/) ||
    s.match(/\/v\/(\d{15,25})/) ||
    s.match(/[?&]item_id=(\d{15,25})/) ||
    s.match(/(?:^|\/)(\d{19})(?:$|[/?#])/);
  return m ? m[1] : null;
}

async function resolveShortLink(url) {
  const res = await client.get(url, { maxRedirects: 10, responseType: 'text' });
  return (
    res.request?.res?.responseUrl ||
    res.request?._redirectable?._currentUrl ||
    res.config?.url ||
    url
  );
}

async function resolveItem(id) {
  // A) Endpoint de detalle: misma estructura itemInfo.itemStruct
  try {
    const { data } = await client.get(`${BASE}/api/item/detail/`, { params: detailParams(id) });
    if (data && data.itemInfo && data.itemInfo.itemStruct) return data.itemInfo.itemStruct;
  } catch { /* sigue al fallback */ }

  // B) Fallback: feed recomendado (solo si el vídeo está en el feed actual)
  try {
    const { data } = await client.get(`${BASE}/api/recommend/item_list/`, { params: feedParams(9) });
    const list = (data && data.itemList) || [];
    const found = list.find((i) => String(i.id) === String(id));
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
    playUrl: urls[0] || null,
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
    headers: { Referer: REFERER },
  });
  await pipeline(res.data, fs.createWriteStream(filePath));
  const { size } = fs.statSync(filePath);
  if (!size) throw new Error('archivo descargado vacío');
  return size;
}

// ─── 6. Plugin ───────────────────────────────────────────────────────────────
export default {
  name: ['ttprueba'],
  category: 'owner',
  ownerOnly: true,

  async run({ sock, from, msg, text, reply, react }) {
    const raw = String(text || '');
    const urlMatch = raw.match(/https?:\/\/[^\s]+/);
    if (!urlMatch) return reply('Uso: ttprueba <enlace de TikTok>');

    let tmpFile = null;
    try {
      try { await react('⏳'); } catch { /* react opcional */ }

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

      const item = await resolveItem(id);
      if (!item) {
        try { await react('❌'); } catch { /* opcional */ }
        return reply('❌ No pude obtener los datos del vídeo. Puede ser privado, estar eliminado o requerir firma (X-Bogus) actualizada.');
      }

      const src = videoSources(item);
      const videoUrl = src.downloadUrl || src.playUrl;
      if (!videoUrl) {
        try { await react('❌'); } catch { /* opcional */ }
        return reply('❌ Ese post no contiene vídeo descargable (¿publicación de fotos?).');
      }

      tmpFile = path.join(os.tmpdir(), `tt_${id}_${crypto.randomBytes(4).toString('hex')}.mp4`);
      const size = await downloadVideo(videoUrl, tmpFile);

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