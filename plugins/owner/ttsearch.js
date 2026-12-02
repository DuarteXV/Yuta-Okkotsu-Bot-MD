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

// ─── 3. Normalización y parseo ──────────────────────────────────────────────
// Solo para extraer enlaces: convierte \/ y \u002F en /
function normalizeHtml(html) {
  if (typeof html !== 'string') return '';
  return html.replace(/\\\//g, '/').replace(/\\u002F/gi, '/');
}

function pickUrl(x) {
  if (!x) return '';
  if (typeof x === 'string') return x;
  if (Array.isArray(x)) return x[0] || '';
  if (x.url_list) return x.url_list[0] || '';
  if (x.UrlList) return x.UrlList[0] || '';
  return '';
}

// Convierte cualquier objeto de vídeo (API móvil, API escritorio, itemStruct)
// a una forma canónica: { id, desc, author:{uniqueId}, video:{...} }
function normalizeItem(o) {
  if (!o || typeof o !== 'object') return null;

  let src = o;
  if (o.itemInfo && o.itemInfo.itemStruct) src = o.itemInfo.itemStruct;
  else if (o.itemStruct) src = o.itemStruct;

  const v = src.video;
  if (!v || typeof v !== 'object') return null;

  const id = src.id || src.aweme_id || src.awemeId || src.itemId;
  if (!id) return null;

  const play = pickUrl(v.playAddr || v.play_addr);
  const dl = pickUrl(v.downloadAddr || v.download_addr);
  if (!play && !dl) return null;

  const a = src.author || {};
  return {
    id: String(id),
    desc: src.desc || '',
    author: { uniqueId: a.uniqueId || a.unique_id || a.nickname || 'desconocido' },
    video: {
      playAddr: play,
      downloadAddr: dl,
      duration: v.duration || 0,
      bitrateInfo: v.bitrateInfo || v.bitrate_info || [],
    },
  };
}

// Recorre un JSON y recoge todo objeto que parezca un vídeo
function collectItems(node, out, seen, depth = 0) {
  if (!node || typeof node !== 'object' || depth > 16) return;
  if (Array.isArray(node)) {
    for (const el of node) collectItems(el, out, seen, depth + 1);
    return;
  }
  const it = normalizeItem(node);
  if (it && !seen.has(it.id)) { seen.add(it.id); out.push(it); }
  for (const k of Object.keys(node)) collectItems(node[k], out, seen, depth + 1);
}

// Extrae ítems embebidos del HTML CRUDO (api-data o __UNIVERSAL_DATA)
function extractItemsFromHtml(rawHtml) {
  if (typeof rawHtml !== 'string') return [];
  const out = [];
  const seen = new Set();
  const re = /<script[^>]*id="(?:__UNIVERSAL_DATA_FOR_REHYDRATION__|api-data)"[^>]*>([\s\S]*?)<\/script>/g;
  let m;
  while ((m = re.exec(rawHtml)) !== null) {
    try {
      const j = JSON.parse(m[1]);
      collectItems(j, out, seen, 0);
    } catch { /* JSON inválido, sigue */ }
  }
  return out;
}

// Enlaces reales de vídeo, tolerante a barras escapadas (HTML normalizado)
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

// Claves del scope, para diagnóstico (HTML crudo)
function scopeKeys(rawHtml) {
  if (typeof rawHtml !== 'string') return [];
  const m = rawHtml.match(/<script[^>]*id="__UNIVERSAL_DATA_FOR_REHYDRATION__"[^>]*>([\s\S]*?)<\/script>/);
  if (!m) return [];
  try {
    const j = JSON.parse(m[1]);
    const s = j.__DEFAULT_SCOPE__ || {};
    return Object.keys(s).slice(0, 12);
  } catch { return []; }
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
      const it = normalizeItem(entry.item);
      if (!it || seen.has(it.id)) continue;
      seen.add(it.id);
      items.push(it);
      if (items.length === MAX_VIDEOS) break;
    }
    return items;
  } catch {
    return [];
  }
}

// ─── 6. Resolver vídeo por ID (HTML de su página) ──────────────────────────
const cacheItems = new Map();

async function resolveById(id) {
  if (cacheItems.has(id)) return cacheItems.get(id);

  for (const ua of [UA_MOBILE, UA_DESKTOP]) {
    try {
      const r = await client.get(`${BASE}/@_/video/${id}`, {
        responseType: 'text',
        headers: { 'User-Agent': ua },
      });
      const raw = typeof r.data === 'string' ? r.data : '';
      const items = extractItemsFromHtml(raw);
      const it = items.find((x) => x.id === String(id)) || items[0];
      if (it) {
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

async function resolveMany(ids, maxNeeded) {
  const out = [];
  if (maxNeeded <= 0) return out;
  await pool(ids, CONCURRENCY, async (id) => {
    if (out.length >= maxNeeded) return;
    const it = await resolveById(id);
    if (it && !out.some((x) => x.id === it.id)) out.push(it);
  });
  return out;
}

// ─── 7. Vía 2: HTML → ítems embebidos → enlaces → IDs sueltos ─────────────
async function fetchPage(url, ua) {
  try {
    const r = await client.get(url, { responseType: 'text', headers: { 'User-Agent': ua } });
    const raw = typeof r.data === 'string' ? r.data : '';
    return { url, ua, status: r.status, raw, html: normalizeHtml(raw) };
  } catch (e) {
    return { url, ua, status: 0, raw: '', html: '', error: String(e.message || e).slice(0, 80) };
  }
}

function pageStat(p) {
  const raw = p.raw || '';
  const h = p.html || '';
  return {
    url: p.url.replace(BASE, ''),
    ua: p.ua === UA_MOBILE ? 'mobile' : 'desktop',
    status: p.status,
    len: raw.length,
    api: raw.includes('api-data'),
    uni: raw.includes('__UNIVERSAL_DATA'),
    items: extractItemsFromHtml(raw).length,
    links: extractVideoLinks(h).length,
    bare: (h.match(/"\d{19}"/g) || []).length,
    keys: scopeKeys(raw),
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
  const seen = new Set();
  const tried = new Set();
  const stats = [];

  for (const url of buildPages(keyword)) {
    if (found.length >= maxNeeded) break;

    // 1) Intenta con UA móvil; si no hay nada, con UA escritorio
    let p = await fetchPage(url, UA_MOBILE);
    let items = extractItemsFromHtml(p.raw);
    let links = extractVideoLinks(p.html);

    if (!items.length && !links.length) {
      const p2 = await fetchPage(url, UA_DESKTOP);
      const items2 = extractItemsFromHtml(p2.raw);
      const links2 = extractVideoLinks(p2.html);
      if (items2.length || links2.length) {
        p = p2; items = items2; links = links2;
      } else {
        stats.push(pageStat(p2));
      }
    }

    stats.push(pageStat(p));

    // 2) Ítems embebidos en el scope / api-data
    for (const it of items) {
      if (found.length >= maxNeeded) break;
      if (seen.has(it.id)) continue;
      seen.add(it.id);
      found.push(it);
    }
    if (found.length >= maxNeeded) break;

    // 3) Enlaces reales de vídeo
    const fresh = links.filter((id) => !tried.has(id));
    for (const id of fresh) tried.add(id);
    if (fresh.length) {
      const resolved = await resolveMany(fresh, maxNeeded - found.length);
      for (const it of resolved) {
        if (found.length >= maxNeeded) break;
        if (seen.has(it.id)) continue;
        seen.add(it.id);
        found.push(it);
      }
    }
    if (found.length >= maxNeeded) break;

    // 4) IDs sueltos como último recurso
    const bare = extractBareIds(p.html, tried).slice(0, MAX_BARE_IDS);
    for (const id of bare) tried.add(id);
    if (bare.length) {
      const resolved = await resolveMany(bare, maxNeeded - found.length);
      for (const it of resolved) {
        if (found.length >= maxNeeded) break;
        if (seen.has(it.id)) continue;
        seen.add(it.id);
        found.push(it);
      }
    }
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
    const p = await fetchPage(url, UA_MOBILE);
    out.push(pageStat(p));
    if (!extractItemsFromHtml(p.raw).length && !extractVideoLinks(p.html).length) {
      const p2 = await fetchPage(url, UA_DESKTOP);
      out.push(pageStat(p2));
    }
  }
  return out;
}

// ─── 8. URLs sin marca: mejor bitrate → playAddr → downloadAddr ────────────
function candidateUrls(item) {
  const v = item.video || {};
  const out = [];
  const brs = Array.isArray(v.bitrateInfo) ? v.bitrateInfo.slice() : [];
  brs.sort((a, b) => (b.Bitrate || b.bit_rate || 0) - (a.Bitrate || a.bit_rate || 0));
  for (const br of brs) {
    const pa = br.PlayAddr || br.play_addr;
    const list = (pa && (pa.UrlList || pa.url_list)) || [];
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

    // Subcomando de diagnóstico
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
        if (seen.has(it.id)) continue;
        seen.add(it.id);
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

        const vid = item.id;
        const tmp = path.join(os.tmpdir(), `tts_${vid}_${crypto.randomBytes(4).toString('hex')}.mp4`);
        temps.push(tmp);

        try {
          const size = await downloadVideo(urls, tmp);
          const buffer = fs.readFileSync(tmp);

          const author = item.author.uniqueId;
          const desc = (item.desc || '').trim();
          const dur = item.video.duration || '?';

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