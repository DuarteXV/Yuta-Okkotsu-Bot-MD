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

const MAX_VIDEOS = 5;        // cuántos vídeos enviar como máximo
const MAX_BARE_IDS = 20;     // IDs sueltos a probar por página (último recurso)
const CONCURRENCY = 4;       // peticiones simultáneas al resolver IDs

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
  try {
    const cookie = await jar.getCookieString(config.url || BASE);
    if (cookie) config.headers.Cookie = cookie;
  } catch { /* sin cookies */ }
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

// ─── 3. Parseo de HTML ──────────────────────────────────────────────────────
// Convierte \/ y \u002F en / para que los enlaces escapados también se detecten
function normalizeHtml(html) {
  if (typeof html !== 'string') return '';
  return html.replace(/\\\//g, '/').replace(/\\u002F/gi, '/');
}

function findItemStruct(node, depth = 0) {
  if (!node || typeof node !== 'object' || depth > 12) return null;
  if (node.itemInfo && node.itemInfo.itemStruct) return node.itemInfo.itemStruct;
  if (node.video && node.id && (node.video.playAddr || node.video.downloadAddr)) return node;
  for (const k of Object.keys(node)) {
    const r = findItemStruct(node[k], depth + 1);
    if (r) return r;
  }
  return null;
}

function parseItemFromHtml(html) {
  if (typeof html !== 'string') return null;

  const a = html.match(/<script[^>]*id="api-data"[^>]*>([\s\S]*?)<\/script>/);
  if (a) {
    try {
      const j = JSON.parse(a[1]);
      const direct = j && j.videoDetail && j.videoDetail.itemInfo && j.videoDetail.itemInfo.itemStruct;
      if (direct && direct.video) return direct;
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

// Enlaces reales de vídeo, tolerante a barras escapadas
function extractVideoLinks(html) {
  if (typeof html !== 'string') return [];
  const ids = [];
  const seen = new Set();
  const re = /(?:\/|\\\/)(?:@[^/"\\]+\/)?video(?:\/|\\\/)(\d{16,20})/g;
  let m;
  while ((m = re.exec(html)) !== null) {
    if (!seen.has(m[1])) { seen.add(m[1]); ids.push(m[1]); }
  }
  return ids;
}

// IDs sueltos de 19 dígitos (ruido: música, usuarios, web_id) — último recurso
function extractBareIds(html, exclude = new Set()) {
  if (typeof html !== 'string') return [];
  const ids = [];
  const seen = new Set(exclude);
  const re = /"(\d{19})"/g;
  let m;
  while ((m = re.exec(html)) !== null) {
    if (!seen.has(m[1])) { seen.add(m[1]); ids.push(m[1]); }
  }
  return ids;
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
    count: String(MAX_VIDEOS),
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

    const items = [];
    const seen = new Set();
    for (const entry of body.data) {
      if (entry.type !== 1 || !entry.item) continue;
      const it = entry.item;
      if (!it.id || !it.video) continue;
      const id = String(it.id);
      if (seen.has(id)) continue;
      seen.add(id);
      items.push(it);
      if (items.length === MAX_VIDEOS) break;
    }
    return items;
  } catch {
    return [];
  }
}

// ─── 6. Vía 2: HTML → enlaces reales → resolver ───────────────────────────
const cacheItems = new Map();

async function resolveById(id) {
  if (cacheItems.has(id)) return cacheItems.get(id);

  for (const ua of [UA_DESKTOP, UA_MOBILE]) {
    try {
      const r = await client.get(`${BASE}/@_/video/${id}`, {
        responseType: 'text',
        headers: { 'User-Agent': ua },
      });
      const html = typeof r.data === 'string' ? r.data : '';
      const it = parseItemFromHtml(html);
      if (it && it.video) {
        cacheItems.set(id, it);
        return it;
      }
    } catch { /* siguiente UA */ }
  }

  return null;
}

async function pool(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const workers = new Array(Math.min(limit, items.length)).fill(0).map(async () => {
    while (true) {
      const i = next++;
      if (i >= items.length) return;
      try { results[i] = await fn(items[i], i); } catch { results[i] = null; }
    }
  });
  await Promise.all(workers);
  return results;
}

async function resolveMany(ids, maxNeeded, found) {
  await pool(ids, CONCURRENCY, async (id) => {
    if (found.length >= maxNeeded) return;
    const it = await resolveById(id);
    if (it && it.video && !found.some((x) => String(x.id) === String(it.id))) {
      found.push(it);
    }
  });
}

// ─── 7. Fetch de página con estadísticas ───────────────────────────────────
async function fetchPage(url) {
  try {
    const r = await client.get(url, { responseType: 'text', headers: { 'User-Agent': UA_DESKTOP } });
    const raw = typeof r.data === 'string' ? r.data : '';
    return { url, status: r.status, raw, html: normalizeHtml(raw) };
  } catch (e) {
    return { url, status: 0, raw: '', html: '', error: String(e.message || e).slice(0, 80) };
  }
}

function pageStat(p) {
  const h = p.html || '';
  return {
    url: p.url.replace(BASE, ''),
    status: p.status,
    len: h.length,
    api: h.includes('api-data'),
    uni: h.includes('__UNIVERSAL_DATA'),
    links: extractVideoLinks(h).length,
    esc: (p.raw.match(/\\\/video\\\//g) || []).length,
    bare: (h.match(/"\d{19}"/g) || []).length,
    err: p.error || undefined,
  };
}

function buildPages(keyword) {
  const q = encodeURIComponent(keyword);
  const slug = keyword.toLowerCase().replace(/[^a-z0-9]+/g, '');
  const pages = [];
  if (slug) pages.push(`${BASE}/discover/${slug}`);
  pages.push(`${BASE}/search?q=${q}`);
  if (slug) pages.push(`${BASE}/tag/${slug}`);
  return pages;
}

async function searchViaHtml(keyword, maxNeeded) {
  const found = [];
  const tried = new Set();
  const stats = [];

  for (const url of buildPages(keyword)) {
    if (found.length >= maxNeeded) break;

    const p = await fetchPage(url);
    stats.push(pageStat(p));
    if (!p.html || p.html.length < 5000) continue;

    // 1) Enlaces reales de vídeo (los que sí resuelven)
    const links = extractVideoLinks(p.html).filter((id) => !tried.has(id));
    for (const id of links) tried.add(id);
    if (links.length) await resolveMany(links, maxNeeded, found);
    if (found.length >= maxNeeded) break;

    // 2) IDs sueltos como último recurso (limitados)
    const bare = extractBareIds(p.html, tried).slice(0, MAX_BARE_IDS);
    for (const id of bare) tried.add(id);
    if (bare.length) await resolveMany(bare, maxNeeded, found);
  }

  return { items: found.slice(0, maxNeeded), stats };
}

async function searchVideos(keyword) {
  const api = await searchViaApi(keyword);
  if (api.length) return { items: api, stats: [{ via: 'api', count: api.length }] };

  const { items, stats } = await searchViaHtml(keyword, MAX_VIDEOS);
  if (items.length) return { items, stats };

  const err = new Error(
    `sin resultados para "${keyword}". API: firma X-Bogus no disponible en Node. ` +
    `HTML: ${stats.map((s) => JSON.stringify(s)).join(' | ')}`
  );
  err.stats = stats;
  throw err;
}

async function diagnose(keyword) {
  const out = [];
  for (const url of buildPages(keyword)) {
    const p = await fetchPage(url);
    out.push(pageStat(p));
  }
  return out;
}

// ─── 8. URLs sin marca: mejor bitrate → playAddr → downloadAddr ────────────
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

// ─── 9. Plugin ──────────────────────────────────────────────────────────────
export default {
  name: ['ttsearch'],
  category: 'owner',
  ownerOnly: true,

  async run({ sock, from, msg, text, reply, react }) {
    const keyword = String(text || '').trim();
    if (!keyword) {
      return reply('Uso: .ttsearch <palabra clave>\n.ttsearch debug <palabra> para diagnóstico');
    }

    // Subcomando de diagnóstico: muestra qué recibe el servidor de cada página
    if (keyword.startsWith('debug ')) {
      const kw = keyword.slice(6).trim();
      if (!kw) return reply('Uso: .ttsearch debug <palabra>');
      try {
        await bootstrap();
        const stats = await diagnose(kw);
        return reply('🔍 Diagnóstico:\n' + stats.map((s) => JSON.stringify(s)).join('\n'));
      } catch (e) {
        return reply('❌ ' + e.message);
      }
    }

    const temps = [];
    try {
      try { await react('⏳'); } catch { /* opcional */ }

      await bootstrap();
      const { items: found } = await searchVideos(keyword);

      const seen = new Set();
      const items = [];
      for (const it of found) {
        const id = String(it.id);
        if (seen.has(id)) continue;
        seen.add(id);
        items.push(it);
        if (items.length === MAX_VIDEOS) break;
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

        const vid = String(item.id);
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
            `https://www.tiktok.com/@${author}/video/${vid}`,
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