
const TIMEOUT_MS = 45000;
const UA =
  'Mozilla/5.0 (Linux; Android 11; moto g(9) play) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36';

function normalizarUrl(input) {
  let s = String(input || '').trim();
  if (!s) throw new Error('URL vacía');
  if (!/^https?:\/\//i.test(s)) s = 'https://' + s;

  let u;
  try {
    u = new URL(s);
  } catch {
    throw new Error(`URL no válida: ${input}`);
  }
  if (!/^https?:$/.test(u.protocol)) throw new Error('Solo se permiten http/https');
  if (!u.hostname.includes('.')) throw new Error(`Dominio no válido: ${u.hostname}`);
  return u.toString();
}

// Devuelve candidatos en orden de preferencia para un mismo proveedor.
function urlsThum(target, { width, height, fullPage }) {
  if (fullPage) {
    return [`https://image.thum.io/get/fullpage/width/${width}/${target}`];
  }
  return [
    `https://image.thum.io/get/width/${width}/crop/${height}/${target}`, // verificado con 1200/900
    `https://image.thum.io/get/width/${width}/${target}`,                // verificado con 1280 y 1200
  ];
}

// s-shot.ru: URL SIN codificar (codificada devuelve 404) y tamaño fijo 1024x768.
function urlSShot(target) {
  return `https://mini.s-shot.ru/1024x768/JPEG/1024/Z100/?${target}`;
}

async function descargar(url, timeoutMs = TIMEOUT_MS) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: ctrl.signal,
      redirect: 'follow',
      headers: {
        'user-agent': UA,
        accept: 'image/avif,image/webp,image/png,image/jpeg,*/*',
      },
    });

    if (!res.ok) throw new Error(`HTTP ${res.status}`);

    const ct = (res.headers.get('content-type') || '').toLowerCase();
    if (!ct.startsWith('image/')) throw new Error(`Content-Type inesperado: ${ct || 'ninguno'}`);

    const buffer = Buffer.from(await res.arrayBuffer());
    if (buffer.length < 2000) throw new Error(`imagen demasiado pequeña (${buffer.length} B)`);

    return { buffer, contentType: ct.split(';')[0], bytes: buffer.length };
  } catch (e) {
    if (e.name === 'AbortError') throw new Error(`timeout tras ${timeoutMs} ms`);
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

async function capturar(url, { width = 1200, height = 900, fullPage = false, reintentos = 1 } = {}) {
  const target = normalizarUrl(url);

  const candidatos = [
    ...urlsThum(target, { width, height, fullPage }).map((u, i) => ({
      proveedor: i === 0 ? 'thum.io' : 'thum.io (sin crop)',
      url: u,
    })),
    { proveedor: 's-shot.ru', url: urlSShot(target) },
  ];

  const errores = [];

  for (const c of candidatos) {
    for (let intento = 0; intento <= reintentos; intento++) {
      try {
        const r = await descargar(c.url);
        return { ...r, proveedor: c.proveedor, target };
      } catch (e) {
        errores.push(`${c.proveedor} (intento ${intento + 1}): ${e.message}`);
        if (intento < reintentos) await new Promise((r) => setTimeout(r, 2500));
      }
    }
  }

  throw new Error('No se pudo capturar la web.\n' + errores.join('\n'));
}

export default {
  name: ['ss', 'screenshot', 'captura'],
  description: 'Captura de pantalla de una web (gratis, sin API key)',
  category: 'utils',

  async run(ctx) {
    const { reply, text, sock, from, msg } = ctx;

    const partes = String(text || '').trim().split(/\s+/).filter(Boolean);
    if (!partes.length) {
      return reply({
        text: '❌ Uso: *.ss <url> [full] [ancho]x[alto]*\nEj: *.ss github.com full 1200x900',
      });
    }

    const target = partes[0];
    const flags = partes.slice(1).map((p) => p.toLowerCase());
    const fullPage = flags.includes('full') || flags.includes('fullpage');

    let width = 1200;
    let height = 900;
    const m = flags.find((f) => /^\d{2,5}x\d{2,5}$/.test(f));
    if (m) [width, height] = m.split('x').map(Number);
    width = Math.min(Math.max(width, 320), 2000);
    height = Math.min(Math.max(height, 240), 2000);

    await reply({ text: `📸 Capturando \`${target}\`…` });

    try {
      const shot = await capturar(target, { width, height, fullPage });

      const dims = fullPage ? `ancho ${width} · página completa` : `${width}×${height}`;
      const caption =
        `📸 *${shot.target}*\n${dims} · ${(shot.bytes / 1024).toFixed(0)} KB` +
        (shot.proveedor === 's-shot.ru' ? ' · 1024×768' : '');

      if (sock?.sendMessage && from) {
        await sock.sendMessage(
          from,
          { image: shot.buffer, mimetype: shot.contentType, caption },
          { quoted: msg }
        );
      } else {
        await reply({ text: `${caption}\nProveedor: ${shot.proveedor}` });
      }
    } catch (e) {
      await reply({
        text: `❌ No se pudo capturar:\n\`\`\`${String(e.message).slice(0, 1500)}\`\`\``,
      });
    }
  },
};