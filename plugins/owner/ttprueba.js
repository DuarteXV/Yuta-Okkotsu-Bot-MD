
import axios from 'axios';
import { CookieJar } from 'tough-cookie';
import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import { pipeline } from 'stream/promises';

const COOKIES = {};
const REGION = 'CO';

const DEVICE_ID = String(Math.floor(Math.random() * 9e18) + 1e18).slice(0, 19);
const WEB_ID_LAST_TIME = String(Math.floor(Date.now() / 1000));

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const MOBILE_UA = 'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36';
const BROWSER_VERSION = '5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36';

const BASE = 'https://www.tiktok.com';
const REFERER = 'https://www.tiktok.com/es/';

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

client.interceptors.response.use(async (res) => {
  const sc = res.headers['set-cookie'];

  if (sc) {
    for (const c of sc) {
      try {
        await jar.setCookie(c, res.config.url || BASE);
      } catch {}
    }
  }

  const xms = res.headers['x-ms-token'];

  if (xms) {
    try {
      await jar.setCookie(`msToken=${xms}; Domain=.tiktok.com; Path=/`, BASE);
    } catch {}
  }

  return res;
});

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
  try {
    const u = new URL(url);
    u.search = '';
    u.hash = '';
    return u.toString();
  } catch {
    return url;
  }
}

function findItemStruct(node, depth = 0) {
  if (!node || typeof node !== 'object' || depth > 12) return null;

  if (node.itemInfo && node.itemInfo.itemStruct) {
    return node.itemInfo.itemStruct;
  }

  if (node.video && (node.video.downloadAddr || node.video.playAddr) && node.id) {
    return node;
  }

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
      const it = j?.videoDetail?.itemInfo?.itemStruct;

      if (it) return it;

      const alt = findItemStruct(j);
      if (alt) return alt;
    } catch {}
  }

  const b = html.match(/<script[^>]*id="__UNIVERSAL_DATA_FOR_REHYDRATION__"[^>]*>([\s\S]*?)<\/script>/);

  if (b) {
    try {
      const j = JSON.parse(b[1]);
      const it = findItemStruct(j);

      if (it) return it;
    } catch {}
  }

  return null;
}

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

async function bootstrap() {
  try {
    await client.get(`${BASE}/es/`, { responseType: 'text' });
  } catch {}

  try {
    await client.get(`${BASE}/api/recommend/item_list/`, {
      params: feedParams(),
    });
  } catch {}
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

  const html = typeof res.data === 'string' ? res.data : '';

  return { html, finalUrl };
}

async function resolveItem(link, id) {
  let finalUrl = link;

  try {
    const r = await fetchHtml(cleanUrl(link), null);
    finalUrl = r.finalUrl;

    const it = parseItemFromHtml(r.html);
    if (it) return it;
  } catch {}

  const vid = id || extractVideoId(finalUrl);

  if (vid) {
    for (const ua of [null, MOBILE_UA]) {
      try {
        const r = await fetchHtml(`${BASE}/@_/video/${vid}`, ua);
        const it = parseItemFromHtml(r.html);

        if (it) return it;
      } catch {}
    }
  }

  try {
    const r = await client.get(`${BASE}/api/recommend/item_list/`, {
      params: feedParams(),
    });

    const list = r.data?.itemList || [];
    const found = list.find((i) => String(i.id) === String(vid));

    if (found) return found;
  } catch {}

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

async function downloadVideo(url, filePath) {
  const res = await client.get(url, {
    responseType: 'stream',
    timeout: 120000,
    maxRedirects: 5,
    headers: {
      Referer: REFERER,
      Accept: '*/*',
    },
    validateStatus: (s) => (s >= 200 && s < 400) || s === 403,
  });

  const ct = res.headers['content-type'] || '?';

  if (res.status === 403) {
    try {
      res.data.destroy();
    } catch {}

    throw new Error('CDN 403: cookies caducadas o IP bloqueada');
  }

  if (!/video|octet-stream/i.test(ct)) {
    try {
      res.data.destroy();
    } catch {}

    throw new Error(`CDN devolvió ${ct} en vez de vídeo`);
  }

  await pipeline(res.data, fs.createWriteStream(filePath));

  const { size } = fs.statSync(filePath);

  if (!size) {
    throw new Error('Archivo descargado vacío');
  }

  return size;
}

export default {
  name: ['ttprueba'],
  category: 'owner',
  ownerOnly: true,

  async run({ sock, from, msg, text, reply, react }) {
    const raw = String(text || '');
    const urlMatch = raw.match(/https?:\/\/[^\s]+/);

    if (!urlMatch) {
      return reply('Uso: *ttprueba <enlace de TikTok>*');
    }

    let tmpFile = null;

    try {
      try {
        await react('⏳');
      } catch {}

      const link = urlMatch[0];
      const id = extractVideoId(link);

      await bootstrap();

      const item = await resolveItem(link, id);

      if (!item) {
        try {
          await react('❌');
        } catch {}

        return reply('❌ No pude obtener los datos del vídeo.');
      }

      const src = videoSources(item);
      const videoUrl = src.playUrl || src.downloadUrl;

      if (!videoUrl) {
        try {
          await react('❌');
        } catch {}

        return reply('❌ No se encontró una URL de vídeo válida.');
      }

      const vid = src.id || id || 'video';

      tmpFile = path.join(
        os.tmpdir(),
        `tt_${vid}_${crypto.randomBytes(4).toString('hex')}.mp4`
      );

      let size;

      try {
        size = await downloadVideo(videoUrl, tmpFile);
      } catch (e) {
        await bootstrap();

        if (src.downloadUrl && src.downloadUrl !== videoUrl) {
          size = await downloadVideo(src.downloadUrl, tmpFile);
        } else {
          throw e;
        }
      }

      const caption = [
        `🎬 @${src.author || 'desconocido'}`,
        src.desc ? src.desc.slice(0, 200) : '',
        `⏱ ${src.duration || '?'}s · ${(size / 1048576).toFixed(2)} MB`,
      ].filter(Boolean).join('\n');

      const buffer = fs.readFileSync(tmpFile);

      await sock.sendMessage(from, {
        video: buffer,
        mimetype: 'video/mp4',
        fileName: `${vid}.mp4`,
        caption,
      }, { quoted: msg });

      try {
        await react('✅');
      } catch {}

    } catch (err) {
      try {
        await react('❌');
      } catch {}

      await reply(`❌ Error: ${err.message}`);
    } finally {
      if (tmpFile) {
        try {
          fs.unlinkSync(tmpFile);
        } catch {}
      }
    }
  },
};
