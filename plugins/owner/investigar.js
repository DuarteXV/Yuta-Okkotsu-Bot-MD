import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import puppeteer from 'puppeteer-core';
import chromium from '@sparticuz/chromium';

const require_ = createRequire(import.meta.url);

/* ---------- entorno Chromium: sin root, sin libs del sistema ---------- */
// Usamos siempre os.tmpdir() (/tmp en Linux) porque es el único directorio
// que en contenedores garantiza W_OK + X_OK y permite chmod sobre los .so
// que extrae @sparticuz/chromium (libEGL.so, libGLESv2.so, etc.).
let TMP;
try {
  TMP = path.join(os.tmpdir(), 'chromium-fp');
  fs.mkdirSync(TMP, { recursive: true });
  fs.accessSync(TMP, fs.constants.W_OK | fs.constants.X_OK);
} catch {
  TMP = os.tmpdir();
}
process.env.TMPDIR = TMP;
process.env.TMP = TMP;

chromium.setGraphicsMode = false; // no extrae libEGL/libGLESv2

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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------- serialización de búsquedas (un token a la vez) ---------- */
let chain = Promise.resolve();
function serialize(fn) {
  const run = chain.then(fn, fn);
  chain = run.then(() => {}, () => {});
  return run;
}

function chromiumBinDir() {
  try {
    const pkg = require_.resolve('@sparticuz/chromium/package.json');
    return path.join(path.dirname(pkg), 'bin');
  } catch {
    return path.join(process.cwd(), 'node_modules', '@sparticuz', 'chromium', 'bin');
  }
}

function assertChromiumBin() {
  const BIN = chromiumBinDir();
  const NEEDED = ['chromium.br', 'fonts.tar.br'];
  const missing = NEEDED.filter((f) => !fs.existsSync(path.join(BIN, f)));
  if (missing.length) {
    throw new Error(
      `@sparticuz/chromium incompleto: falta ${missing.join(', ')} en ${BIN}. ` +
      `Reinstala: npm install @sparticuz/chromium@131.0.0`
    );
  }
}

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
    assertChromiumBin();
    await closeBrowser();
    browser = await puppeteer.launch({
      args: [
        ...chromium.args,
        '--no-sandbox',
        '--disable-dev-shm-usage',
        '--disable-gpu',
        '--disable-software-rasterizer',
      ],
      defaultViewport: { width: 412, height: 915 },
      // Sin argumento: usa el bin/ del paquete (chromium.br + fonts.tar.br)
      // y extrae el binario al TMPDIR que definimos arriba.
      executablePath: await chromium.executablePath(),
      headless: chromium.headless,
    });
    page = await browser.newPage();
    await page.setUserAgent(UA);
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

async function readToken(p) {
  return p.evaluate(() => {
    try { return window.turnstile.getResponse() || null; } catch { return null; }
  });
}

async function getToken(p, prev) {
  // 1) invalidar el token que la demo consume al cargar
  await p.evaluate(() => { try { window.turnstile.reset(); } catch {} });

  // 2) esperar a que getResponse() quede vacío (reset es asíncrono)
  const clearDeadline = Date.now() + 8000;
  while (Date.now() < clearDeadline) {
    if (!(await readToken(p))) break;
    await sleep(150);
  }

  // 3) disparar el challenge
  await p.evaluate(() => { try { window.turnstile.execute(); } catch {} });

  // 4) esperar token NUEVO (distinto del anterior)
  const deadline = Date.now() + TOKEN_TIMEOUT;
  while (Date.now() < deadline) {
    const tok = await readToken(p);
    if (tok && tok !== prev) return tok;
    await sleep(300);
  }
  throw new Error(`Turnstile no devolvió token nuevo en ${TOKEN_TIMEOUT} ms`);
}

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

function detectType(cmd, q) {
  if (TYPES[cmd]) return TYPES[cmd];
  if (/^[+\d][\d\s()-]{5,}$/.test(q)) return 'phone';
  if (q.includes('@')) return 'email';
  return 'username';
}

export default {
  name: ['numero', 'número', 'correo', 'usuario', 'fingerprint', 'fp'],
  description: 'investiga numeros',
  category: 'owner',
  ownerOnly: true,

  async run(ctx) {
    const { reply, args, text, usedPrefix = '.', command } = ctx;
    const q = (text || (args || []).join(' ') || '').trim();
    if (!q) {
      return reply({ text: `Uso:\n${usedPrefix}número +573135180876\n${usedPrefix}correo duarte.xd@gmail.com\n${usedPrefix}usuario nombre` });
    }
    const type = detectType(command || '', q);
    await reply({ text: '🔍 Buscando…' });
    try {
      const out = await serialize(() => search(q, type));
      if (out.error) {
        const msg = out.error.error || 'Error desconocido';
        const extra = out.error.verificationFailed ? ' (Turnstile rechazado)' : '';
        return reply({ text: `❌ ${msg}${extra}` });
      }
      return reply({ text: buildCaption(q, type, out) });
    } catch (e) {
      await closeBrowser();
      return reply({ text: `❌ No se pudo completar la búsqueda.\n> ${e.message}` });
    }
  },
};