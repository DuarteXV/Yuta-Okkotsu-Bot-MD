// plugins/ttprueba.js
import axios from 'axios';
import { CookieJar } from 'tough-cookie';
import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import { pipeline } from 'stream/promises';

// ─── 1. Cookies iniciales (opcionales: el bootstrap las regenera) ────────────
// Valores literales de la sesión capturada (Storage/Cookies y cabecera Cookie de #20).
const COOKIES = {
  tt_chain_token: 'saJx6LpHvg71mYcHmD9CDg==',
  msToken: 'KUqEInD3Tt8gSB0Zpg08QCQPE07seB2_pVWmhAO-fxdL9HsAMn0GfXrfQ2XrUIsmy_wJdNzr5jMeTE5VYXtxO518fsCp3s4yJTmWvAAFIhxI6qhnsENvFv13FKjFcREil25KvaAOQpco3RpVxoB8XuAtFVKU_hw=',
  ttwid: '1%7ChxaFOXDJsvlBJBJ-W5gmia_-jBEWuYJFQ04IsKDBoz0%7C1796168349%7C0e37c400348df980e88ba7632dfd7f1a01ef26a30f2f515123aa21ea7cda9e6f',
};

const DEBUG = true; // ponlo en false cuando ya funcione

// ─── 2. UAs ─────────────────────────────────────────────────────────────────
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const MOBILE_UA = 'Mozilla/5.0 (Linux; Android 11; moto g(9) play Build/RPXS31.Q2-58-17-7-3; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/157.0.8103.50 Mobile Safari/537.36';
const BROWSER_VERSION = '5.0 (Linux; Android 11; moto g(9) play Build/RPXS31.Q2-58-17-7-3; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/157.0.8103.50 Mobile Safari/537.36';

const BASE = 'https://www.tiktok.com';
const REFERER = 'https://www.tiktok.com/es/';

// ─── 3. Cookie jar + axios ──────────────────────────────────────────────────
const jar = new CookieJar();
for (const [k, v] of Object.entries(COOKIES)) {
  if (v) jar.setCookieSync(`${k}=${v}; Domain=.tiktok.com; Path=/`, BASE);
}

const client = axios.create({
  timeout: 30000,
  maxRedirects: 10,
  headers: {
    'User-Agent': UA,
    Referer: REFERER,
    Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  },
  validateStatus: (s) => (s >= 200 && s < 400) || s === 403,
});

client.interceptors.request.use(async (config) => {
  const cookie = await jar.getCookieString(config.url || BASE);
  if (cookie) config.headers.Cookie = cookie;
  return config;
});

// Guarda set-cookie: así se renuevan solos msToken / ttwid / tt_chain_token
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

function cleanUrl(url) {
  try { const u = new URL(url); u.search = ''; u.hash = ''; return u.toString(); }
  catch { return url; }
}

function parseItemFromHtml(html) {
  if (typeof html !== 'string') return null;
  const m = html.match(/<script[^>]*id="api-data"[^>]*>([\s\S]*?)<\/script>/);
  if (!m) return null;
  try { const j = JSON.parse(m[1]); return j?.videoDetail?.itemInfo?.itemStruct || null; }
  catch { return null; }
}

function feedParams(count = 3) {
  return {
    aid: '1988', app_name: 'tiktok_web', device_platform: 'web_mobile',
    channel: 'tiktok_web', count: String(count), from_page: 'fyp', region: 'CO',
    app_language: 'es', browser_language: 'es-US', browser_name: 'Mozilla',
    browser_online: 'true', browser_platform: 'Linux aarch64',
    browser_version: BROWSER_VERSION, cookie_enabled: 'true',
    screen_width: '412', screen_height: '915', tz_name: 'America/Bogota',
    os: 'android', device_id: '7714043591807567378', WebIdLastTime: '1796065742',
  };
}

// ─── 5. Bootstrap: genera/renueva la sesión anónima ─────────────────────────
async function bootstrap(log) {
  // 1) Home → set-cookie ttwid / tt_chain_token
  try {
    const r = await client.get(`${BASE}/es/`, { responseType: 'text' });
    const len = typeof r.data === 'string' ? r.data.length : 0;
    log.push(`bootstrap home: ${r.status} ${len}b`);
  } catch (e) { log.push(`bootstrap home ERR: ${e.message}`); }

  // 2) Feed → set-cookie msToken (se renueva en cada llamada)
  try {
    const r = await client.get(`${BASE}/api/recommend/item_list/`, { params: feedParams(3) });
    const n = (r.data?.itemList || []).length;
    log.push(`bootstrap feed: ${r.status} items=${n}`);
  } catch (e) { log.push(`bootstrap feed ERR: ${e.message}`); }

  // 3) Cookies resultantes (solo nombres, no valores)
  try {
    const c = await jar.getCookieString(BASE);
    const names = c.split(';').map((x) => x.split('=')[0].trim()).filter(Boolean);
    log.push(`cookies: ${names.join(',') || 'ninguna'}`);
  } catch { /* nada */ }
}

async function fetchHtml(url, ua, log) {
  const res = await client.get(url, {
    responseType: 'text',
    headers: ua ? { 'User-Agent': ua } : undefined,
  });
  const finalUrl =
    res.request?.res?.responseUrl ||
    res.request?._redirectable?._currentUrl ||
    url;
  const html = typeof res.data === 'string' ? res.data : '';
  const hasApi = /id="api-data"/.test(html);
  const ct = res.headers['content-type'] || '?';
  log.push(`html ${res.status} ${html.length}b api-data=${hasApi} ct=${ct} ua=${ua ? 'movil' : 'desktop'}`);
  return { html, finalUrl, status: res.status };
}

async function resolveItem(link, id, log) {
  let finalUrl = link;

  // A) Enlace directo (axios sigue el redirect de vt.tiktok.com)
  try {
    const r = await fetchHtml(cleanUrl(link), null, log);
    finalUrl = r.finalUrl;
    const it = parseItemFromHtml(r.html);
    if (it) return it;
  } catch (e) { log.push(`html directo ERR: ${e.message}`); }

  // B) URL canónica desde el ID
  const vid = id || extractVideoId(finalUrl);
  if (vid) {
    for (const ua of [null, MOBILE_UA]) {
      try {
        const r = await fetchHtml(`${BASE}/@_/video/${vid}`, ua, log);
        const it = parseItemFromHtml(r.html);
        if (it) return it;
      } catch (e) { log.push(`html @_ ERR: ${e.message}`); }
    }
  }

  // C) Fallback: feed
  try {
    const r = await client.get(`${BASE}/api/recommend/item_list/`, { params: feedParams(9) });
    const list = r.data?.itemList || [];
    log.push(`fallback feed: ${r.status} items=${list.length}`);
    const found = list.find((i) => String(i.id) === String(vid));
    if (found) return found;
  } catch (e) { log.push(`fallback feed ERR: ${e.message}`); }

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
    downloadUrl: v.downloadAddr,
    playUrl: urls[0] || v.playAddr || null,
  };
}

async function downloadVideo(url, filePath, log) {
  const res = await client.get(url, {
    responseType: 'stream',
    timeout: 120000,
    maxRedirects: 5,
    headers: { Referer: REFERER, Accept: '*/*' },
    validateStatus: (s) => (s >= 200 && s < 400) || s === 403,
  });
  log.push(`cdn: ${res.status} ${res.headers['content-type'] || '?'}`);
  if (res.status === 403) {
    try { res.data.destroy(); } catch { /* ya cerrado */ }
    throw new Error('CDN 403 (cookies caducadas o IP bloqueada)');
  }
  await pipeline(res.data, fs.createWriteStream(filePath));
  const { size } = fs.statSync(filePath);
  if (!size) throw new Error('archivo descargado vacío');
  return size;
}

// ─── 6. Plugin ──────────────────────────────────────────────────────────────
export default {
  name: ['ttprueba'],
  category: 'owner',
  ownerOnly: true,

  async run({ sock, from, msg, text, reply, react }) {
    const raw = String(text || '');
    const urlMatch = raw.match(/https?:\/\/[^\s]+/);
    if (!urlMatch) return reply('Uso: *ttprueba <enlace de TikTok>*');

    const log = [];
    let tmpFile = null;

    try {
      try { await react('⏳'); } catch { /* opcional */ }

      const link = urlMatch[0];
      const id = extractVideoId(link);
      log.push(`link=${link}`);
      log.push(`id=${id || 'no detectado'}`);

      await bootstrap(log);

      const item = await resolveItem(link, id, log);
      if (!item) {
        try { await react('❌'); } catch { /* opcional */ }
        return reply(`❌ No pude obtener los datos.\n\n🔍 DEBUG:\n${log.join('\n')}`);
      }

      const src = videoSources(item);
      log.push(`item id=${src.id} autor=${src.author || '?'} dur=${src.duration || '?'}`);
      log.push(`downloadAddr=${src.downloadUrl ? 'sí' : 'NO'} playAddr=${src.playUrl ? 'sí' : 'NO'}`);

      const videoUrl = src.downloadUrl || src.playUrl;
      if (!videoUrl) {
        try { await react('❌'); } catch { /* opcional */ }
        return reply(`❌ Sin URL de vídeo (¿fotos?).\n\n🔍 DEBUG:\n${log.join('\n')}`);
      }

      const vid = src.id || id || 'video';
      tmpFile = path.join(os.tmpdir(), `tt_${vid}_${crypto.randomBytes(4).toString('hex')}.mp4`);

      let size;
      try {
        size = await downloadVideo(videoUrl, tmpFile, log);
      } catch (e) {
        log.push(`descarga1 ERR: ${e.message}`);
        if (src.playUrl && src.playUrl !== videoUrl) {
          size = await downloadVideo(src.playUrl, tmpFile, log);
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

      if (DEBUG) await reply(`✅ OK\n\n🔍 DEBUG:\n${log.join('\n')}`);
      try { await react('✅'); } catch { /* opcional */ }
    } catch (err) {
      try { await react('❌'); } catch { /* opcional */ }
      await reply(`❌ Error: ${err.message}\n\n🔍 DEBUG:\n${log.join('\n')}`);
    } finally {
      if (tmpFile) {
        try { fs.unlinkSync(tmpFile); } catch { /* ya borrado */ }
      }
    }
  },
};