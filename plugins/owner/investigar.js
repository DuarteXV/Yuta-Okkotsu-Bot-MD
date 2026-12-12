// plugins/fingerprint.js — ESM. Requiere: npm i playwright && npx playwright install chromium
import { chromium } from 'playwright';

const BASE = 'https://fingerprint.to';
const DEMO = `${BASE}/demo`;
const UA =
  'Mozilla/5.0 (Linux; Android 11; moto g(9) play Build/RPXS31.Q2-58-17-7-3; wv) ' +
  'AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/158.0.8127.92 Mobile Safari/537.36';

const NAV_TIMEOUT = 60000;
const TOKEN_TIMEOUT = 60000;
const FETCH_TIMEOUT = 90000;
const COOLDOWN_MS = 10000;

let browser = null;
let context = null;
let page = null;
let queue = Promise.resolve();

async function closeBrowser() {
  try { await browser?.close(); } catch {}
  browser = context = page = null;
}

async function getPage() {
  if (browser?.isConnected() && page && !page.isClosed()) return page;

  await closeBrowser();

  browser = await chromium.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });

  context = await browser.newContext({
    userAgent: UA,
    locale: 'es-US',
    viewport: { width: 412, height: 915 },
    extraHTTPHeaders: { 'Accept-Language': 'es-US,es;q=0.9,en;q=0.8' },
  });

  // Solo se bloquea analítica. challenges.cloudflare.com DEBE pasar (Turnstile).
  await context.route('**/*', (route) => {
    const u = route.request().url();
    if (/google-analytics|googletagmanager|sentry\.io|cloudflareinsights|doubleclick/.test(u)) {
      return route.abort();
    }
    return route.continue();
  });

  page = await context.newPage();
  await page.goto(DEMO, { waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT });

  // No usar turnstile.ready(): el script va async y lanza TurnstileError.
  await page.waitForFunction(
    () => window.turnstile && typeof window.turnstile.getResponse === 'function',
    { timeout: NAV_TIMEOUT }
  );

  await page
    .waitForFunction(() => !!document.querySelector('iframe[src*="challenges.cloudflare.com"]'), { timeout: 15000 })
    .catch(() => {});

  return page;
}

async function getToken(p) {
  return p.evaluate(async (timeoutMs) => {
    const ts = window.turnstile;
    if (!ts) throw new Error('turnstile no disponible');

    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const deadline = Date.now() + timeoutMs;

    // El token es de UN SOLO USO: reset obligatorio antes de cada consulta.
    try { ts.reset(); } catch {}
    try { ts.execute(); } catch {}

    while (Date.now() < deadline) {
      let tok = null;
      try { tok = ts.getResponse(); } catch {}
      if (tok) return tok;
      await sleep(200);
    }
    throw new Error('turnstile token timeout');
  }, TOKEN_TIMEOUT);
}

// Eventos reales del stream: connected, start, checked, result, done, error.
const META_EVENTS = new Set(['connected', 'start', 'done']);
const IGNORE_EVENTS = new Set(['checked']);

function parseSSE(text) {
  const out = { meta: {}, results: [], error: null, events: [] };
  let ev = null;

  for (const raw of text.replace(/\r\n/g, '\n').split('\n')) {
    if (raw === '') { ev = null; continue; }
    if (raw.startsWith('event:')) { ev = raw.slice(6).trim(); continue; }
    if (!raw.startsWith('data:')) continue;

    let data;
    try { data = JSON.parse(raw.slice(5).trim()); } catch { continue; }

    out.events.push({ event: ev, data });

    if (ev === 'error') out.error = data;
    else if (ev === 'result') out.results.push(data);
    else if (META_EVENTS.has(ev) && data && typeof data === 'object' && !Array.isArray(data)) {
      Object.assign(out.meta, data);
    }
  }

  if (out.results.length === 0) {
    out.results = out.events
      .filter((e) => e.event !== 'error' && !META_EVENTS.has(e.event) && !IGNORE_EVENTS.has(e.event))
      .map((e) => e.data);
  }

  return out;
}

async function search(query, type, attempt = 0) {
  const p = await getPage();
  const token = await getToken(p);

  const url =
    `${BASE}/api/demo-search?query=${encodeURIComponent(query)}` +
    `&type=${encodeURIComponent(type)}&turnstile=${encodeURIComponent(token)}`;

  const { status, body } = await p.evaluate(async ({ url, timeoutMs }) => {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const resp = await fetch(url, {
        headers: { Accept: 'text/event-stream' },
        credentials: 'include',
        signal: ctrl.signal,
      });
      return { status: resp.status, body: await resp.text() };
    } finally {
      clearTimeout(timer);
    }
  }, { url, timeoutMs: FETCH_TIMEOUT });

  const parsed = parseSSE(body);
  parsed.status = status;

  // El status es 200 incluso al fallar: manda el evento "error".
  if (parsed.error) {
    if (parsed.error?.verificationFailed && attempt < 1) return search(query, type, attempt + 1);
    const e = new Error(parsed.error?.error || 'error del servidor');
    e.code = parsed.error?.verificationFailed ? 'VERIFY' : 'SERVER';
    throw e;
  }

  if (status >= 400) {
    const e = new Error(`HTTP ${status}`);
    e.code = 'HTTP';
    throw e;
  }

  return parsed;
}

function fmtValue(v) {
  if (Array.isArray(v)) return v.map(fmtValue).join(', ');
  if (v && typeof v === 'object') return JSON.stringify(v);
  return String(v);
}

// Campos reales de cada "result": platform, duration, platformUrl, phones,
// emails, userId, lastActive, locked, extras, sourceQuery.
const HIDDEN_FIELDS = new Set(['duration', 'sourceQuery']);

function buildCaption(query, type, { results, meta }) {
  const L = [];
  L.push(`🔎 *${query}* (${type === 'phone' ? 'teléfono' : 'correo'})`, '');
  L.push(
    `📊 ${results.length} resultado(s)` +
      (meta?.total ? ` · ${meta.total} plataformas revisadas` : ''),
    ''
  );

  if (!results.length) {
    L.push('❌ Sin resultados.');
    return L.join('\n');
  }

  const MAX = 10;
  for (let i = 0; i < Math.min(results.length, MAX); i++) {
    const r = results[i];
    if (!r || typeof r !== 'object' || Array.isArray(r)) {
      L.push(`*${i + 1}.* ${fmtValue(r)}`, '');
      continue;
    }

    const title = r.platform ? `*${i + 1}. ${r.platform}*` : `*${i + 1}.*`;
    L.push(r.locked ? `${title} 🔒` : title);

    if (r.platformUrl) L.push(`   🔗 ${r.platformUrl}`);

    for (const [k, v] of Object.entries(r)) {
      if (HIDDEN_FIELDS.has(k) || k === 'platform' || k === 'platformUrl' || k === 'locked') continue;
      if (v == null || v === '' || (Array.isArray(v) && v.length === 0)) continue;
      let s = fmtValue(v);
      if (s.length > 180) s = s.slice(0, 180) + '…';
      L.push(`   ${k}: ${s}`);
    }
    L.push('');
  }

  if (results.length > MAX) L.push(`… y ${results.length - MAX} más`);
  return L.join('\n').trim();
}

const cooldowns = new Map();
const running = new Set();

function detectType(input) {
  const s = String(input || '').trim();
  if (/^\+?\d[\d\s-]{6,}$/.test(s)) return 'phone';
  if (/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(s)) return 'email';
  return null;
}

function normalize(input, type) {
  const s = String(input || '').trim();
  return type === 'phone' ? s.replace(/[\s-]/g, '') : s;
}

function extractQuery(args, msg) {
  if (Array.isArray(args) && args.length) return args.join(' ');
  if (typeof args === 'string' && args.trim()) return args;

  const m = (msg && msg.message) || {};
  const text = (
    m.conversation ||
    m.extendedTextMessage?.text ||
    m.imageMessage?.caption ||
    m.videoMessage?.caption ||
    ''
  ).trim();

  if (!text) return '';
  return text.split(/\s+/).slice(1).join(' ');
}

async function editOrSend(sock, from, sent, text) {
  if (sent?.key) {
    try { return await sock.sendMessage(from, { text, edit: sent.key }); } catch {}
  }
  return sock.sendMessage(from, { text });
}

export default {
  name: ['numero', 'número', 'correo', 'fp'],
  description: 'Busca un teléfono o correo en fingerprint.to',
  category: 'utils',
  ownerOnly: false,

  async run({ sock, from, msg, reply, args }) {
    const raw = extractQuery(args, msg);
    const type = detectType(raw);

    if (!type) {
      return reply({
        text:
          '🔎 *Uso:*\n' +
          '> `.número +573135180876`\n' +
          '> `.correo duarte.xd@gmail.com`\n' +
          '> `.fp <teléfono o correo>`',
      });
    }

    if (running.has(from)) return reply({ text: '⏳ Ya hay una consulta en curso en este chat.' });

    const left = COOLDOWN_MS - (Date.now() - (cooldowns.get(from) || 0));
    if (left > 0) return reply({ text: `⏱️ Espera *${Math.ceil(left / 1000)}s* antes de otra consulta.` });

    running.add(from);
    cooldowns.set(from, Date.now());

    const query = normalize(raw, type);
    let sent = null;

    try {
      sent = await reply({ text: `🔎 Buscando *${query}*...` });

      // Cola: una consulta a la vez para no saturar el navegador.
      const job = queue.then(() => search(query, type));
      queue = job.catch(() => {});

      const data = await job;
      await editOrSend(sock, from, sent, buildCaption(query, type, data));
    } catch (error) {
      const text =
        error.code === 'VERIFY'
          ? `❌ Cloudflare rechazó el token (${error.message}). Reintenta en unos segundos.`
          : /abort|timeout/i.test(error.message)
            ? '❌ El servidor tardó demasiado en responder.'
            : `❌ No se pudo completar la búsqueda.\n> \`${error.message}\``;

      try {
        if (sent) await editOrSend(sock, from, sent, text);
        else await reply({ text });
      } catch {}
    } finally {
      running.delete(from);
    }
  },
};