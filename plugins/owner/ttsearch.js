// plugins/ttsearch.js
import axios from 'axios';
import { CookieJar } from 'tough-cookie';
import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import { pipeline } from 'stream/promises';

// ─── 1. Configuración ───────────────────────────────────────────────────────
const REGION = 'CO';   // CO, US, MX, ES...
const BASE = 'https://www.tiktok.com';
const REFERER = 'https://www.tiktok.com/es/';

// Mismo UA desktop que ttprueba (es el que hace que TikTok cree el ttwid bueno)
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const BROWSER_VERSION = '5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36';

const DEVICE_ID = String(Math.floor(Math.random() * 9e18) + 1e18).slice(0, 19);
const WEB_ID_LAST_TIME = String(Math.floor(Date.now() / 1000));

// ─── 2. Cliente idéntico al de ttprueba ────────────────────────────────────
const jar = new CookieJar();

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

// Captura set-cookie Y x-ms-token (esto es lo que hace funcionar ttprueba)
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

// ─── 3. Bootstrap idéntico al de ttprueba ──────────────────────────────────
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

// Refuerzo: visitar una página de vídeo devuelve x-ms-token fresco.
// Es exactamente lo que hace ttprueba y lo que valida la sesión para buscar.
async function refreshSession() {
  try {
    const r = await client.get(`${BASE}/api/recommend/item_list/`, {
      params: feedParamsBase(),
      headers: { Accept: '*/*' },
    });
    const id = r.data?.itemList?.[0]?.id;
    if (id) {
      await client.get(`${BASE}/@_/video/${id}`, { responseType: 'text' });
    }
  } catch { /* sigue */ }
}

// ─── 4. Búsqueda (params completos, SIN msToken en query) ──────────────────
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

async function searchOnce(keyword) {
  const res = await client.get(`${BASE}/api/search/general/full/`, {
    params: searchParams(keyword),
    headers: { Accept: '*/*' }, // literal de la petición capturada (#6)
  });
  const ct = res.headers['content-type'] || '';
  const raw = typeof res.data === 'string' ? res.data : JSON.stringify(res.data || '');

  if (!/json/i.test(ct)) return { error: `no JSON (${res.status} ${ct})` };
  if (!raw || raw.length < 10) return { error: 'len=0 (sesión no validada)' };

  let body;
  try { body = typeof res.data === 'string' ? JSON.parse(res.data) : res.data; }
  catch { return { error: `JSON no parseable (len=${raw.length})` }; }

  if (body.status_code !== 0) {
    return { error: `status_code=${body.status_code}${body.status_msg ? ' · ' + body.status_msg : ''}` };
  }
  if (!Array.isArray(body.data)) return { error: 'data no es array' };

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
  return { items };
}

async function searchVideos(keyword) {
  // 1er intento con la sesión del bootstrap
  let r = await searchOnce(keyword);
  if (r.items && r.items.length) return r.items;

  // 2º intento: refrescar sesión visitando un vídeo (genera x-ms-token nuevo)
  await refreshSession();
  r = await searchOnce(keyword);
  if (r.items && r.items.length) return r.items;

  throw new Error(r.error || 'sin resultados');
}

// ─── 5. URLs sin marca de agua: mejor bitrate → playAddr → downloadAddr ────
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

// ─── 6. Plugin ──────────────────────────────────────────────────────────────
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
      const items = await searchVideos(keyword);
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