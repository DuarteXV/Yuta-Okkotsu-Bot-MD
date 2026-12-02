// plugins/ttsearch.js
import axios from 'axios';
import { CookieJar } from 'tough-cookie';
import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import { pipeline } from 'stream/promises';

// ─── 1. Configuración ───────────────────────────────────────────────────────
const REGION = 'CO'; // CO, US, MX, ES...
const BASE = 'https://www.tiktok.com';
const REFERER = 'https://www.tiktok.com/es/';

const UA_DESKTOP = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const UA_MOBILE = 'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36';
const BROWSER_VERSION = '5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36';

const DEVICE_ID = String(Math.floor(Math.random() * 9e18) + 1e18).slice(0, 19);
const WEB_ID_LAST_TIME = String(Math.floor(Date.now() / 1000));

// ─── 2. Cliente con cookies ─────────────────────────────────────────────────
const jar = new CookieJar();

const client = axios.create({
  timeout: 30000,
  maxRedirects: 10,
  headers: {
    'User-Agent': UA_DESKTOP,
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

// ─── 3. Utilidades de parseo ────────────────────────────────────────────────
// Busca recursivamente el primer itemStruct de vídeo en un JSON
function findItemStruct(node, depth = 0) {
  if (!node || typeof node !== 'object' || depth > 12) return null;
  if (node.itemInfo && node.itemInfo.itemStruct) return node.itemInfo.itemStruct;
  if (node.video && (node.video.playAddr || node.video.downloadAddr) && node.id) return node;
  for (const k of Object.keys(node)) {
    const r = findItemStruct(node[k], depth + 1);
    if (r) return r;
  }
  return null;
}

// Parser dual verificado: api-data (móvil) o __UNIVERSAL_DATA (escritorio)
function parseItemFromHtml(html) {
  if (typeof html !== 'string') return null;

  const a = html.match(/<script[^>]*id="api-data"[^>]*>([\s\S]*?)<\/script>/);
  if (a) {
    try {
      const j = JSON.parse(a[1]);
      const it = j && j.videoDetail && j.videoDetail.itemInfo && j.videoDetail.itemInfo.itemStruct;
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

// Extrae IDs de vídeo de cualquier HTML (sin inventar campos)
function extractIdsFromHtml(html) {
  const ids = new Set();
  const patterns = [
    /\/video\/(\d{17,20})/g,
    /\/v\/(\d{17,20})/g,
  ];
  for (const re of patterns) {
    let m;
    while ((m = re.exec(html)) !== null) ids.add(m[1]);
  }
  return [...ids];
}

// ─── 4. Bootstrap ───────────────────────────────────────────────────────────
function feedParamsBase() {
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
    channel: 'tiktok_web',
    device_platform: 'web_mobile',
    device_id: DEVICE_ID,
    region: REGION,
    priority_region: REGION,
  };
}

async function bootstrap() {
  try { await client.get(`${BASE}/es/`, { responseType: 'text' }); } catch { /* sigue */ }
  try {
    await client.get(`${BASE}/api/recommend/item_list/`, {
      params: feedParamsBase(),
      headers: { Accept: '*/*' },
    });
  } catch { /* sigue */ }
}

// ─── 5. Vía 1: API de búsqueda ─────────────────────────────────────────────
function searchParams(keyword) {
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
    channel: 'tiktok_web',
    count: '5',
    device_platform: 'web_mobile',
    device_id: DEVICE_ID,
    is_filter_search: '0',
    keyword,
    offset: '0',
    priority_region: REGION,
    query_correct_type: '1',
    region: REGION,
    search_source: 'normal_search',
  };
}

async function searchViaApi(keyword) {
  try {
    const res = await client.get(`${BASE}/api/search/general/full/`, {
      params: searchParams(keyword),
      headers: { Accept: '*/*' },
    });
    const ct = res.headers['content-type'] || '';
    if (!/json/i.test(ct)) return [];

    let body;
    try {
      body = typeof res.data === 'string' ? JSON.parse(res.data || '{}') : res.data;
    } catch { return []; }

    if (!body || body.status_code !== 0 || !Array.isArray(body.data)) return [];

    const seen = new Set();
    const items = [];
    for (const entry of body.data) {
      if (entry.type !== 1 || !entry.item) continue;
      const it = entry.item;
      if (!it.id || !it.video) continue;
      if (seen.has(String(it.id))) continue;
      seen.add(String(it.id));
      items.push(it);
      if (items.length === 5) break;
    }
    return items;
  } catch {
    return [];
  }
}

// ─── 6. Vía 2: HTML (funciona en tu servidor, como ttprueba) ───────────────
// Resuelve un vídeo por ID leyendo el HTML de su página
async function resolveById(id) {
  for (const ua of [UA_DESKTOP, UA_MOBILE]) {
    try {
      const r = await client.get(`${BASE}/@_/video/${id}`, {
        responseType: 'text',
        headers: { 'User-Agent': ua },
      });
      const html = typeof r.data === 'string' ? r.data : '';
      const it = parseItemFromHtml(html);
      if (it && it.video) return it;
    } catch { /* siguiente UA */ }
  }
  return null;
}

async function searchViaHtml(keyword) {
  const q = encodeURIComponent(keyword);
  // Las etiquetas no admiten espacios en la ruta: se eliminan del slug
  const slug = keyword.toLowerCase().replace(/[^a-z0-9]+/g, '');

  const urls = [`${BASE}/search?q=${q}`];
  if (slug) urls.push(`${BASE}/tag/${slug}`);

  for (const u of urls) {
    let html = '';
    try {
      const r = await client.get(u, { responseType: 'text', headers: { 'User-Agent': UA_DESKTOP } });
      html = typeof r.data === 'string' ? r.data : '';
    } catch { continue; }

    if (!html) continue;

    const ids = extractIdsFromHtml(html).slice(0, 15);
    if (!ids.length) continue;

    const items = [];
    const seen = new Set();
    for (const id of ids) {
      if (seen.has(id)) continue;
      seen.add(id);
      const it = await resolveById(id);
      if (it && it.video) items.push(it);
      if (items.length === 5) break;
    }
    if (items.length) return items;
  }
  return [];
}

async function searchVideos(keyword) {
  const api = await searchViaApi(keyword);
  if (api.length) return api;

  const html = await searchViaHtml(keyword);
  if (html.length) return html;

  throw new Error(
    'sin resultados: la API de búsqueda exige la firma X-Bogus (no disponible en Node) ' +
    'y el HTML de búsqueda no trajo IDs de vídeo.'
  );
}

// ─── 7. Descarga sin marca de agua ─────────────────────────────────────────
// bitrateInfo / playAddr = reproductor, SIN marca
// downloadAddr = botón "Descargar", CON logo → último recurso
function candidateUrls(item) {
  const v = item.video || {};
  const out = [];
  const brs = Array.isArray(v.bitrateInfo) ? v.bitrateInfo.slice() : [];
  brs.sort((a, b) => (b.Bitrate || 0) - (a.Bitrate || 0));
  for (const br of brs) {
    const list = (br.PlayAddr && br.PlayAddr.UrlList) || [];
    for (const u of list) if (u && !out.includes(u)) out.push(u);
  }
  if (v.playAddr && !out.includes(v.playAddr)) out.push(v.playAddr);
  if (v.downloadAddr && !out.includes(v.downloadAddr)) out.push(v.downloadAddr);
  return out;
}

async function downloadVideo(urls, filePath) {
  let lastErr = null;
  for (const url of urls) {
    try {
      const res = await client.get(url, {
        responseType: 'stream',
        timeout: 120000,
        maxRedirects: 5,
        headers: { Referer: REFERER, Accept: '*/*' },
        validateStatus: (s) => (s >= 200 && s < 400) || s === 403,
      });
      const ct = res.headers['content-type'] || '';
      if (res.status === 403 || !/video|octet-stream/i.test(ct)) {
        try { res.data.destroy(); } catch { /* cerrado */ }
        lastErr = new Error(`CDN ${res.status} ${ct}`);
        continue;
      }
      await pipeline(res.data, fs.createWriteStream(filePath));
      const { size } = fs.statSync(filePath);
      if (!size) throw new Error('archivo vacío');
      return size;
    } catch (e) {
      lastErr = e;
      try { if (fs.existsSync(filePath)) fs.unlinkSync(filePath); } catch { /* nada */ }
    }
  }
  throw lastErr || new Error('sin URL descargable');
}

// ─── 8. Plugin ──────────────────────────────────────────────────────────────
export default {
  name: ['ttsearch'],
  category: 'owner',
  ownerOnly: true,

  async run({ sock, from, msg, text, reply, react }) {
    const keyword = String(text || '').trim();
    if (!keyword) return reply('Uso: .ttsearch <palabra clave>');

    const temps = [];
    try {
      try { await react('⏳'); } catch { /* opcional */ }

      await bootstrap();
      const found = await searchVideos(keyword);

      // Deduplicar por id antes de descargar
      const seen = new Set();
      const items = [];
      for (const it of found) {
        const id = String(it.id);
        if (seen.has(id)) continue;
        seen.add(id);
        items.push(it);
        if (items.length === 5) break;
      }

      if (!items.length) {
        try { await react('❌'); } catch { /* opcional */ }
        return reply(`❌ Sin resultados de vídeo para: ${keyword}`);
      }

      let sent = 0;
      let failed = 0;

      for (const item of items) {
        const urls = candidateUrls(item);
        if (!urls.length) { failed += 1; continue; }

        const vid = item.id;
        const tmp = path.join(os.tmpdir(), `tts_${vid}_${crypto.randomBytes(4).toString('hex')}.mp4`);
        temps.push(tmp);

        try {
          const size = await downloadVideo(urls, tmp);
          const buffer = fs.readFileSync(tmp);

          const author = item.author && item.author.uniqueId ? item.author.uniqueId : 'desconocido';
          const desc = (item.desc || '').trim();
          const dur = item.video && item.video.duration ? item.video.duration : '?';

          const caption = [
            sent === 0 ? `🔎 ${keyword}` : '',
            `🎬 @${author}`,
            desc ? desc.slice(0, 200) : '',
            `⏱ ${dur}s · ${(size / 1048576).toFixed(2)} MB`,
          ].filter(Boolean).join('\n');

          await sock.sendMessage(from, {
            video: buffer,
            mimetype: 'video/mp4',
            fileName: `${vid}.mp4`,
            caption,
          }, sent === 0 ? { quoted: msg } : undefined);

          sent += 1;
          await new Promise((r) => setTimeout(r, 1200));
        } catch {
          failed += 1;
        } finally {
          try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch { /* nada */ }
        }
      }

      if (sent === 0) {
        try { await react('❌'); } catch { /* opcional */ }
        return reply('❌ No se pudo descargar ningún vídeo.');
      }

      if (failed > 0) await reply(`✅ ${sent} enviado(s). ⚠️ ${failed} sin poder descargar.`);
      try { await react('✅'); } catch { /* opcional */ }
    } catch (err) {
      try { await react('❌'); } catch { /* opcional */ }
      await reply(`❌ Error: ${err.message}`);
    } finally {
      for (const f of temps) {
        try { if (fs.existsSync(f)) fs.unlinkSync(f); } catch { /* nada */ }
      }
    }
  },
};