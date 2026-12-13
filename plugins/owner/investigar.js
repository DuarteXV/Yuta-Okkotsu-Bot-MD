import puppeteer from 'puppeteer-core';
import fs from 'node:fs';
import path from 'node:path';

const DEMO = 'https://fingerprint.to/demo';
const UA =
  'Mozilla/5.0 (Linux; Android 11; moto g(9) play Build/RPXS31.Q2-58-17-7-3; wv) ' +
  'AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/158.0.8127.92 Mobile Safari/537.36';

const NAV_TIMEOUT = 60000;
const TOKEN_TIMEOUT = 45000;
const FETCH_TIMEOUT = 90000;
const IDLE_CLOSE = 5 * 60 * 1000;

const TYPES = {
  numero: 'phone', 'número': 'phone', tel: 'phone', phone: 'phone',
  correo: 'email', email: 'email', mail: 'email',
  usuario: 'username', username: 'username', user: 'username',
};

let browser = null;
let page = null;
let booting = null;
let idleTimer = null;
let lastToken = null;
let chromePathCache = null;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------- serialización de búsquedas ---------- */
let chain = Promise.resolve();
function serialize(fn) {
  const run = chain.then(fn, fn);
  chain = run.then(() => {}, () => {});
  return run;
}

/* ---------- localización del binario de Chromium ---------- */
function findChromePath() {
  if (chromePathCache) return chromePathCache;

  const cwd = process.cwd();
  const candidates = [
    process.env.CHROME_PATH,
    // 👇 ruta confirmada en tu contenedor
    '/home/container/chromium-custom',
    path.join(cwd, 'chromium-custom'),
    // fallbacks por si mueves el binario
    path.join(cwd, 'chromium-v131.0.0-pack', 'chromium'),
    path.join(cwd, 'chromium-v131.0.0-pack', 'chrome'),
    path.join(cwd, 'chromium-pack', 'chromium'),
    path.join(cwd, 'chromium', 'chrome'),
    path.join(cwd, 'chrome-linux', 'chrome'),
    path.join(cwd, 'chrome-linux64', 'chrome'),
    '/home/container/chromium-v131.0.0-pack/chromium',
    '/home/container/chromium/chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome',
  ].filter(Boolean);

  for (const c of candidates) {
    try {
      const st = fs.statSync(c);
      if (!st.isFile()) continue;
      fs.accessSync(c, fs.constants.X_OK);
      chromePathCache = c;
      return c;
    } catch {}
  }

  // último recurso: búsqueda recursiva en cwd
  try {
    const walk = (dir, depth) => {
      if (depth < 0) return null;
      let entries;
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return null;
      }
      for (const e of entries) {
        const full = path.join(dir, e.name);
        if (e.isFile() && (e.name === 'chromium' || e.name === 'chrome' || e.name === 'chromium-custom')) {
          try {
            fs.accessSync(full, fs.constants.X_OK);
            return full;
          } catch {}
        }
      }
      for (const e of entries) {
        if (e.isDirectory() && !e.name.startsWith('.')) {
          const found = walk(path.join(dir, e.name), depth - 1);
          if (found) return found;
        }
      }
      return null;
    };
    const found = walk(cwd, 3);
    if (found) {
      chromePathCache = found;
      return found;
    }
  } catch {}

  return null;
}

function requireChromePath() {
  const p = findChromePath();
  if (!p) {
    throw new Error(
      'Chromium estático no encontrado. Asegúrate de tener /home/container/chromium-custom ' +
      'o define CHROME_PATH en el entorno.'
    );
  }
  return p;
}

/* ---------- ciclo de vida del navegador ---------- */
async function closeBrowser() {
  clearTimeout(idleTimer);
  try { await browser?.close(); } catch {}
  browser = null;
  page = null;
  lastToken = null;
}

function touch() {
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => { closeBrowser(); }, IDLE_CLOSE);
  idleTimer.unref?.();
}

async function getPage() {
  if (page && !page.isClosed()) return page;
  if (booting) return booting;

  booting = (async () => {
    await closeBrowser();
    const executablePath = requireChromePath();

    browser = await puppeteer.launch({
      executablePath,
      headless: true,
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--disable-gpu',
        '--disable-software-rasterizer',
        '--single-process',
        '--no-zygote',
      ],
      defaultViewport: { width: 412, height: 915 },
      userAgent: UA,
    });

    page = await browser.newPage();
    await page.goto(DEMO, { waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT });
    await page.waitForFunction(
      'window.turnstile && typeof window.turnstile.getResponse === "function"',
      { timeout: NAV_TIMEOUT }
    );

    lastToken = null;
    return page;
  })();

  try { return await booting; } finally { booting = null; }
}

/* ---------- Turnstile ---------- */
async function readToken(p) {
  return p.evaluate(() => {
    try { return window.turnstile.getResponse() || null; } catch { return null; }
  });
}

async function getToken(p, prev) {
  await p.evaluate(() => { try { window.turnstile.reset(); } catch {} });

  const clearDeadline = Date.now() + 8000;
  while (Date.now() < clearDeadline) {
    if (!(await readToken(p))) break;
    await sleep(150);
  }

  await p.evaluate(() => { try { window.turnstile.execute(); } catch {} });

  const deadline = Date.now() + TOKEN_TIMEOUT;
  while (Date.now() < deadline) {
    const tok = await readToken(p);
    if (tok && tok !== prev) return tok;
    await sleep(300);
  }
  throw new Error(`Turnstile no devolvió token nuevo en ${TOKEN_TIMEOUT} ms`);
}

/* ---------- SSE ---------- */
const META_EVENTS = new Set(['connected', 'start', 'done']);
const SKIP_EVENTS = new Set(['checked']);
const META_FIELDS = ['total', 'usernamePlatforms', 'emailPlatforms'];

function parseSSE(body) {
  const events = [];
  let ev = null;
  for (const raw of body.replace(/\r\n/g, '\n').split('\n')) {
    if (raw === '') { ev = null; continue; }
    if (raw.startsWith('event:')) { ev = raw.slice(6).trim(); continue; }
    if (!raw.startsWith('data:')) continue;
    let data;
    try { data = JSON.parse(raw.slice(5).trim()); } catch { continue; }
    events.push({ event: ev, data });
  }
  const out = { meta: {}, results: [], error: null, events };
  for (const { event, data } of events) {
    if (event === 'error') { out.error = data; continue; }
    if (event === 'result') { out.results.push(data); continue; }
    if (META_EVENTS.has(event) && data && typeof data === 'object' && !Array.isArray(data)) {
      for (const k of META_FIELDS) if (data[k] != null) out.meta[k] = data[k];
    }
  }
  if (!out.results.length) {
    out.results = events
      .filter((e) => e.event !== 'error' && !META_EVENTS.has(e.event) && !SKIP_EVENTS.has(e.event))
      .map((e) => e.data);
  }
  return out;
}

async function search(query, type, allowRetry = true) {
  const p = await getPage();
  const token = await getToken(p, lastToken);
  lastToken = token;

  const url =
    `/api/demo-search?query=${encodeURIComponent(query)}` +
    `&type=${encodeURIComponent(type)}` +
    `&turnstile=${encodeURIComponent(token)}`;

  const { status, body } = await p.evaluate(
    async ({ url, timeout }) => {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), timeout);
      try {
        const resp = await fetch(url, { signal: ctrl.signal });
        return { status: resp.status, body: await resp.text() };
      } finally { clearTimeout(t); }
    },
    { url, timeout: FETCH_TIMEOUT }
  );

  touch();
  const out = parseSSE(body);

  if (allowRetry && out.error &&
      (out.error.verificationFailed || /verification/i.test(String(out.error.error || '')))) {
    return search(query, type, false);
  }
  return { status, ...out };
}

/* ---------- formato del mensaje ---------- */
function fmt(v) {
  if (Array.isArray(v)) return v.map(fmt).join(', ');
  if (v && typeof v === 'object') return JSON.stringify(v);
  return String(v);
}

const HIDDEN = new Set(['duration', 'sourceQuery', 'platform', 'platformUrl', 'locked']);

function buildCaption(query, type, out) {
  const L = [];
  L.push(`🔎 *${query}* (${type})`, '');
  const total = out.meta?.total;
  L.push(`📊 ${out.results.length} resultado(s)${total != null ? ` · ${total} revisados` : ''}`, '');
  if (!out.results.length) { L.push('❌ Sin resultados.'); return L.join('\n').trim(); }
  const MAX = 10;
  for (let i = 0; i < Math.min(out.results.length, MAX); i++) {
    const r = out.results[i];
    if (!r || typeof r !== 'object' || Array.isArray(r)) { L.push(`*${i + 1}.* ${fmt(r)}`, ''); continue; }
    const title = r.platform ? `*${i + 1}. ${r.platform}*` : `*${i + 1}.*`;
    L.push(r.locked ? `${title} 🔒` : title);
    if (r.platformUrl) L.push(`   🔗 ${r.platformUrl}`);
    for (const [k, v] of Object.entries(r)) {
      if (HIDDEN.has(k)) continue;
      if (v == null || v === '' || (Array.isArray(v) && !v.length)) continue;
      if (k === 'extras' && v && typeof v === 'object') {
        const n = Object.keys(v).length;
        if (n) L.push(`   extras: ${n} campo(s) oculto(s)`);
        continue;
      }
      let s = fmt(v);
      if (s.length > 200) s = s.slice(0, 200) + '…';
      L.push(`   ${k}: ${s}`);
    }
    L.push('');
  }
  if (out.results.length > MAX) L.push(`… y ${out.results.length - MAX} más`);
  return L.join('\n').trim();
}

function detectType(q) {
  const first = q.split(/\s+/)[0]?.toLowerCase();
  if (TYPES[first]) return TYPES[first];
  if (/^[+\d][\d\s()-]{5,}$/.test(q)) return 'phone';
  if (q.includes('@')) return 'email';
  return 'username';
}

/* ---------- export ---------- */
export default {
  name: ['numero', 'número', 'correo', 'usuario', 'fingerprint', 'fp'],
  description: 'investiga numeros',
  category: 'owner',
  ownerOnly: true,

  async run({ sock, from, args, react, msg }) {
    const raw = args.join(' ').trim();
    if (!raw) {
      return sock.sendMessage(
        from,
        {
          text:
            'Uso:\n' +
            '• .numero +573135180876\n' +
            '• .correo duarte.xd@gmail.com\n' +
            '• .usuario nombre\n' +
            '• .fp <query> (detección automática)',
        },
        { quoted: msg }
      );
    }

    const parts = raw.split(/\s+/);
    let type;
    let query;
    if (TYPES[parts[0]?.toLowerCase()]) {
      type = TYPES[parts[0].toLowerCase()];
      query = parts.slice(1).join(' ').trim();
    } else {
      type = detectType(raw);
      query = raw;
    }

    if (!query) {
      return sock.sendMessage(
        from,
        { text: '❌ Falta el valor a buscar después del tipo.' },
        { quoted: msg }
      );
    }

    await react('🔍');
    await sock.sendMessage(from, { text: '🔍 Buscando…' }, { quoted: msg });

    try {
      const out = await serialize(() => search(query, type));

      if (out.error) {
        const m = out.error.error || 'Error desconocido';
        const extra = out.error.verificationFailed ? ' (Turnstile rechazado)' : '';
        await react('❌');
        return sock.sendMessage(from, { text: `❌ ${m}${extra}` }, { quoted: msg });
      }

      await react('✅');
      return sock.sendMessage(
        from,
        { text: buildCaption(query, type, out) },
        { quoted: msg }
      );
    } catch (e) {
      await closeBrowser();
      await react('❌');
      return sock.sendMessage(
        from,
        { text: `❌ No se pudo completar la búsqueda.\n> ${e.message}` },
        { quoted: msg }
      );
    }
  },
};