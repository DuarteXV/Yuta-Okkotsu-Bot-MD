import puppeteer from 'puppeteer-core';
import chromium from '@sparticuz/chromium';

const DEMO = 'https://fingerprint.to/demo';
const UA =
  'Mozilla/5.0 (Linux; Android 11; moto g(9) play Build/RPXS31.Q2-58-17-7-3; wv) ' +
  'AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/158.0.8127.92 Mobile Safari/537.36';

const NAV_TIMEOUT = 60000;
const TOKEN_TIMEOUT = 45000;
const FETCH_TIMEOUT = 90000;
const IDLE_CLOSE = 5 * 60 * 1000;

// 'phone' está confirmado en la captura (#75/#103: type=phone).
// 'email' y 'username' son los valores del selector de la propia demo;
// si el servidor los rechaza, el error se muestra tal cual.
const TYPES = {
  numero: 'phone',
  'número': 'phone',
  tel: 'phone',
  phone: 'phone',
  correo: 'email',
  email: 'email',
  mail: 'email',
  usuario: 'username',
  username: 'username',
  user: 'username',
};

let browser = null;
let page = null;
let booting = null;
let idleTimer = null;

async function closeBrowser() {
  clearTimeout(idleTimer);
  try {
    await browser?.close();
  } catch {}
  browser = null;
  page = null;
}

function touch() {
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => {
    closeBrowser();
  }, IDLE_CLOSE);
  idleTimer.unref?.();
}

async function getPage() {
  if (page && !page.isClosed()) return page;
  if (booting) return booting;

  booting = (async () => {
    await closeBrowser();
    browser = await puppeteer.launch({
      args: [
        ...chromium.args,
        '--no-sandbox',
        '--disable-dev-shm-usage',
        '--disable-gpu',
      ],
      defaultViewport: { width: 412, height: 915 },
      executablePath: await chromium.executablePath(),
      headless: 'shell',
    });
    page = await browser.newPage();
    await page.setUserAgent(UA);
    await page.goto(DEMO, {
      waitUntil: 'domcontentloaded',
      timeout: NAV_TIMEOUT,
    });
    await page.waitForFunction(
      'window.turnstile && typeof window.turnstile.getResponse === "function"',
      { timeout: NAV_TIMEOUT }
    );
    return page;
  })();

  try {
    return await booting;
  } finally {
    booting = null;
  }
}

async function getToken(p) {
  await p.evaluate(() => {
    try {
      window.turnstile.reset();
    } catch {}
    try {
      window.turnstile.execute();
    } catch {}
  });

  const deadline = Date.now() + TOKEN_TIMEOUT;
  while (Date.now() < deadline) {
    const tok = await p.evaluate(() => {
      try {
        return window.turnstile.getResponse() || null;
      } catch {
        return null;
      }
    });
    if (tok) return tok;
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`Turnstile no devolvió token en ${TOKEN_TIMEOUT} ms`);
}

const META_EVENTS = new Set(['connected', 'start', 'done']);
const SKIP_EVENTS = new Set(['checked']);

function parseSSE(body) {
  const events = [];
  let ev = null;

  for (const raw of body.replace(/\r\n/g, '\n').split('\n')) {
    if (raw === '') {
      ev = null;
      continue;
    }
    if (raw.startsWith('event:')) {
      ev = raw.slice(6).trim();
      continue;
    }
    if (!raw.startsWith('data:')) continue;
    let data;
    try {
      data = JSON.parse(raw.slice(5).trim());
    } catch {
      continue;
    }
    events.push({ event: ev, data });
  }

  const out = { meta: {}, results: [], error: null, events };
  for (const { event, data } of events) {
    if (event === 'error') {
      out.error = data;
      continue;
    }
    if (event === 'result') {
      out.results.push(data);
      continue;
    }
    if (
      META_EVENTS.has(event) &&
      data &&
      typeof data === 'object' &&
      !Array.isArray(data)
    ) {
      Object.assign(out.meta, data);
    }
  }
  if (!out.results.length) {
    out.results = events
      .filter(
        (e) =>
          e.event !== 'error' &&
          !META_EVENTS.has(e.event) &&
          !SKIP_EVENTS.has(e.event)
      )
      .map((e) => e.data);
  }
  return out;
}

async function search(query, type, allowRetry = true) {
  const p = await getPage();
  const token = await getToken(p);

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
      } finally {
        clearTimeout(t);
      }
    },
    { url, timeout: FETCH_TIMEOUT }
  );

  touch();
  const out = parseSSE(body);

  if (
    allowRetry &&
    out.error &&
    /verification token/i.test(String(out.error.error || ''))
  ) {
    return search(query, type, false);
  }
  return { status, ...out };
}

function fmt(v) {
  if (Array.isArray(v)) return v.map(fmt).join(', ');
  if (v && typeof v === 'object') return JSON.stringify(v);
  return String(v);
}

function buildCaption(query, type, out) {
  const L = [];
  L.push(`🔎 *${query}* (${type})`, '');

  const total = out.meta?.total;
  L.push(
    `📊 ${out.results.length} resultado(s)${
      total != null ? ` · ${total} revisados` : ''
    }`,
    ''
  );

  if (!out.results.length) {
    L.push('❌ Sin resultados.');
    return L.join('\n').trim();
  }

  const MAX = 10;
  for (let i = 0; i < Math.min(out.results.length, MAX); i++) {
    const r = out.results[i];
    L.push(`*${i + 1}.*`);
    if (r && typeof r === 'object' && !Array.isArray(r)) {
      for (const [k, v] of Object.entries(r)) {
        if (v == null || v === '' || (Array.isArray(v) && !v.length)) continue;
        let s = fmt(v);
        if (s.length > 200) s = s.slice(0, 200) + '…';
        L.push(`   ${k}: ${s}`);
      }
    } else {
      L.push(`   ${fmt(r)}`);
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

  execute: async (m, { conn, args, text, usedPrefix, command }) => {
    const q = (text || (args || []).join(' ') || '').trim();

    if (!q) {
      return conn.reply(
        m.chat,
        `Uso:\n${usedPrefix}número +573135180876\n${usedPrefix}correo duarte.xd@gmail.com\n${usedPrefix}usuario nombre`,
        m
      );
    }

    const type = detectType(command, q);
    await conn.reply(m.chat, '🔍 Buscando…', m);

    try {
      const out = await search(q, type);

      if (out.error) {
        const msg = out.error.error || 'Error desconocido';
        const extra = out.error.verificationFailed
          ? ' (Turnstile rechazado)'
          : '';
        return conn.reply(m.chat, `❌ ${msg}${extra}`, m);
      }

      return conn.reply(m.chat, buildCaption(q, type, out), m);
    } catch (e) {
      await closeBrowser();
      return conn.reply(
        m.chat,
        `❌ No se pudo completar la búsqueda.\n> ${e.message}`,
        m
      );
    }
  },
};