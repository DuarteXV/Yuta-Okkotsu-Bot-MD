// plugins/ttprueba.js
import axios from 'axios';
import { CookieJar } from 'tough-cookie';
import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import { pipeline } from 'stream/promises';

// ─── 1. Configuración ───────────────────────────────────────────────────────
// Sin cookies semilla: bootstrap() las genera en el servidor con su propia IP.
const COOKIES = {};

const REGION = 'CO';   // región del feed: CO, US, MX, ES...
const DEBUG = true;    // false cuando ya funcione

const DEVICE_ID = String(Math.floor(Math.random() * 9e18) + 1e18).slice(0, 19);
const WEB_ID_LAST_TIME = String(Math.floor(Date.now() / 1000));

// ─── 2. UAs genéricos ───────────────────────────────────────────────────────
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const MOBILE_UA = 'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36';
const BROWSER_VERSION = '5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36';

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

// Renueva la sesión anónima por dos vías verificadas:
//  a) set-cookie (ttwid, tt_chain_token, msToken)
//  b) cabecera x-ms-token que TikTok devuelve en el HTML del vídeo
client.interceptors.response.use(async (res) => {
  const sc = res.headers['set-cookie'];
  if (sc) {
    for (const c of sc) {
      try { await jar.setCookie(c, res.config.url || BASE); } catch { /* inválida */ }
    }
  }
  const xms = res.headers['x-ms-token'];
  if (xms) {
    try { await jar.setCookie(`msToken=${xms}; Domain=.tiktok.com; Path=/`, BASE); } catch { /* inválida */ }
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

// Busca recursivamente el primer itemStruct de vídeo en el JSON
function findItemStruct(node, depth = 0) {
  if (!node || typeof node !== 'object' || depth > 12) return null;
  if (node.itemInfo && node.itemInfo.itemStruct) return node.itemInfo.itemStruct;
  if (node.video && (node.video.downloadAddr || node.video.playAddr) && node.id) return node;
  for (const k of Object.keys(node)) {
    const r = findItemStruct(node[k], depth + 1);
    if (r) return r;
  }
  return null;
}

// Parser DUAL: api-data (variante móvil) o __UNIVERSAL_DATA_FOR_REHYDRATION__ (escritorio)
function parseItemFromHtml(html) {
  if (typeof html !== 'string') return null;

  const a = html.match(/<script[^>]*id="api-data"[^>]*>([\s\S]*?)<\/script>/);
  if (a) {
    try {
      const j = JSON.parse(a[1]);
      const it = j?.videoDetail?.itemInfo?.itemStruct;
      if (it) return it;
      const alt = findItemStruct(j);
      if (alt) return alt;
    } catch { /* sigue */ }
  }

  const b = html.match(/<script[^>]*id="__UNIVERSAL_DATA_FOR_REHYDRATION__"[^>]*>([\s\S]*?)<\/script>/);
  if (b) {
    try {
      const j = JSON.parse(b[1]);
      const it = findItemStruct(j);
      if (it) return it;
    } catch { /* sigue */ }
  }

  return null;
}

// Solo parámetros verificados en las peticiones capturadas (#12, #22, #27)
function feedParams() {
  return {
    WebIdLastTime: WEB_ID_LAST_TIME,
    aid: '1988',
    app_language: 'es',
    app_name: 'tiktok_web',
    browser_language: 'es-US',
    browser_name: 'Mozilla',
    browser_online: 'true',
    browser_platform: 'Linux aarch64',
    browser_version: BROWSER_VERSION,
    device_platform: 'web_mobile',
    device_id: DEVICE_ID,
    region: REGION,
    priority_region: REGION,
  };
}

// ─── 5. Bootstrap: genera/renueva la sesión anónima ─────────────────────────
async function bootstrap(log) {
  try {
    const r = await client.get(`${BASE}/es/`, { responseType: 'text' });
    const len = typeof r.data === 'string' ? r.data.length : 0;
    log.push(`bootstrap home: ${r.status} ${len}b`);
  } catch (e) { log.push(`bootstrap home ERR: ${e.message}`); }

  try {
    const r = await client.get(`${BASE}/api/recommend/item_list/`, { params: feedParams() });
    const n = (r.data?.itemList || []).length;
    log.push(`bootstrap feed: ${r.status} items=${n}`);
  } catch (e) { log.push(`bootstrap feed ERR: ${e.message}`); }

  try {
    const c = await jar.getCookieString(BASE);
    const names = c.split(';').map((x) => x.split('=')[0].trim()).filter(Boolean);
    log.push(`cookies: ${names.join(',') || 'ninguna'}`);
    if (!names.includes('ttwid')) log.push('AVISO: sin ttwid, el CDN dará 403');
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
  const hasUni = /id="__UNIVERSAL_DATA_FOR_REHYDRATION__"/.test(html);
  const hasDl = html.includes('downloadAddr');
  const ct = res.headers['content-type'] || '?';
  log.push(`html ${res.status} ${html.length}b api-data=${hasApi} universal=${hasUni} downloadAddr=${hasDl} ct=${ct} ua=${ua ? 'movil' : 'desktop'}`);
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

  // B) URL canónica desde el ID (del enlace o de la URL final del redirect)
  const vid = id || extractVideoId(finalUrl);
  log.push(`vid resuelto=${vid || 'ninguno'}`);
  if (vid) {
    for (const ua of [null, MOBILE_UA]) {
      try {
        const r = await fetchHtml(`${BASE}/@_/video/${vid}`, ua, log);
        const it = parseItemFromHtml(r.html);
        if (it) return it;
      } catch (e) { log.push(`html @_ ERR: ${e.message}`); }
    }
  }

  // C) Último recurso: feed (en servidores datacenter suele devolver 0 items)
  try {
    const r = await client.get(`${BASE}/api/recommend/item_list/`, { params: feedParams() });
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
    // downloadAddr = botón "Descargar" → CON marca de agua
    downloadUrl: v.downloadAddr,
    // playAddr = reproductor web → SIN marca de agua
    playUrl: urls[0] || v.playAddr || null,
  };
}

async function downloadVideo(url, filePath, log) {
  const res = await client.get(url, {
    responseType: 'stream',
    timeout: 120000,
    maxRedirects: 5,
    headers: { Referer: REFERER, Accept: '*/*' },
    // Necesario para poder inspeccionar el 403 y destruir el stream
    validateStatus: (s) => (s >= 200 && s < 400) || s === 403,
  });
  const ct = res.headers['content-type'] || '?';
  log.push(`cdn: ${res.status} ${ct}`);

  if (res.status === 403) {
    try { res.data.destroy(); } catch { /* ya cerrado */ }
    throw new Error('CDN 403 (cookies caducadas o IP bloqueada)');
  }
  // El CDN bloquea con 200/403 text/html: no escribir HTML como .mp4
  if (!/video|octet-stream/i.test(ct)) {
    try { res.data.destroy(); } catch { /* ya cerrado */ }
    throw new Error(`CDN devolvió ${ct} en vez de vídeo`);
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
      log.push(`playAddr=${src.playUrl ? 'sí' : 'NO'} downloadAddr=${src.downloadUrl ? 'sí' : 'NO'}`);

      // SIN marca de agua: playAddr primero, downloadAddr como respaldo
      const videoUrl = src.playUrl || src.downloadUrl;
      if (!videoUrl) {
        try { await react('❌'); } catch { /* opcional */ }
        return reply(`❌ Sin URL de vídeo (¿fotos?).\n\n🔍 DEBUG:\n${log.join('\n')}`);
      }
      log.push(`fuente=${src.playUrl ? 'playAddr (sin marca)' : 'downloadAddr (con marca)'}`);

      const vid = src.id || id || 'video';
      tmpFile = path.join(os.tmpdir(), `tt_${vid}_${crypto.randomBytes(4).toString('hex')}.mp4`);

      let size;
      try {
        size = await downloadVideo(videoUrl, tmpFile, log);
      } catch (e) {
        log.push(`descarga1 ERR: ${e.message}`);
        await bootstrap(log); // renueva cookies antes de reintentar
        if (src.downloadUrl && src.downloadUrl !== videoUrl) {
          log.push('reintento con downloadAddr (con marca)');
          size = await downloadVideo(src.downloadUrl, tmpFile, log);
        } else {
          throw e;
        }
      }

      const caption = [
        `🎬 @${src.author || 'desconocido'}`,
        src.desc ? src.desc.slice(0, 200) : '',
        `⏱ ${src.duration || '?'}s · ${(size / 1048576).toFixed(2)} MB`,
      ].filter(Boolean).join('\n');

      // Buffer: evita que el unlink del finally borre el archivo antes de leerlo
      const buffer = fs.readFileSync(tmpFile);

      await sock.sendMessage(from, {
        video: buffer,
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