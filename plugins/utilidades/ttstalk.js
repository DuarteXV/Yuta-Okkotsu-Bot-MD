// plugins/ttstalk.js
// Consulta perfiles públicos de TikTok vía omar-thing.site
// Node >= 18 (fetch, Buffer e Intl nativos). Sin dependencias externas.

const SEAL_SECRET = "xK9#mQ2$vL7@nR4&jW8*pT6!cF3"; // de index.js?v=13
const BASE   = "https://dev.omar-thing.site";
const WORKER = "https://worker.omar-thing.site/";
const UA = "Mozilla/5.0 (Linux; Android 11; moto g(9) play Build/RPXS31.Q2-58-17-7-3; wv) " +
           "AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/158.0.8127.92 Mobile Safari/537.36";

const TIMEOUT_MS  = 20000;
const COOLDOWN_MS = 10000; // la web aplica ~10 s entre búsquedas

/* ─────────── cifrado "seal" (morphByte / unmorphByte) ─────────── */
function morphByte(b, i, seed) {
  b = b ^ ((i * 37 + 13) & 0xff);
  const s = ((seed + i) % 7) + 1;
  b = ((b << s) | (b >> (8 - s))) & 0xff;
  b = b ^ SEAL_SECRET.charCodeAt(i % SEAL_SECRET.length);
  b = b ^ 0xaa;
  return (b + (seed % 97)) & 0xff;
}
function unmorphByte(b, i, seed) {
  b = (b - (seed % 97)) & 0xff;
  b = b ^ 0xaa;
  b = b ^ SEAL_SECRET.charCodeAt(i % SEAL_SECRET.length);
  const s = ((seed + i) % 7) + 1;
  b = ((b >> s) | (b << (8 - s))) & 0xff;
  return b ^ ((i * 37 + 13) & 0xff);
}
function seal(value, sealId) {
  const seed = sealId % 10000;
  const raw = Buffer.from(String(value), "utf8");
  const m = Buffer.alloc(raw.length);
  for (let i = 0; i < raw.length; i++) m[i] = morphByte(raw[i], i, seed);
  return m.toString("base64").replace(/\+/g, "-").replace(/\//g, "_");
}
function unseal(sealed, sealId) {
  if (sealed == null) throw new Error("Respuesta vacía");
  const seed = sealId % 10000;
  let s = String(sealed).replace(/-/g, "+").replace(/_/g, "/");
  while (s.length % 4) s += "=";
  const m = Buffer.from(s, "base64");
  const raw = Buffer.alloc(m.length);
  for (let i = 0; i < m.length; i++) raw[i] = unmorphByte(m[i], i, seed);
  return raw.toString("utf8");
}

/* ─────────── descifrado de la respuesta del worker ─────────── */
function decryptResponse(hexPayload, hint) {
  if (typeof hexPayload !== "string" || !/^[0-9a-fA-F]+$/.test(hexPayload) || hexPayload.length % 2)
    throw new Error("Payload cifrado inválido");
  const seed = Number(hint) || 0;
  const enc = Buffer.from(hexPayload, "hex");
  const out = Buffer.alloc(enc.length);
  for (let i = 0; i < enc.length; i++) {
    let b = enc[i];
    if (i > 0) b = b ^ (enc[i - 1] & 0x3f);
    b = ((b >> 3) | (b << 5)) & 0xff;
    b = b ^ ((255 - (i % 256)) & 0xff);
    b = ((b - 17 + 256) * 43) & 0xff;
    b = b ^ ((seed >> (i % 8)) & 0xff);
    out[i] = b;
  }
  const full = out.toString("utf8");
  const MAGIC = "\x02\x1F\x03";
  const idx = full.indexOf(MAGIC);
  if (idx === -1) throw new Error("Respuesta inválida del servidor");
  return JSON.parse(full.slice(idx + MAGIC.length));
}

/* ─────────── HTTP ─────────── */
const randSealId = () => Math.floor(Math.random() * 900000) + 100000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function postJSON(url, body, retries = 2) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Accept": "application/json",
          "User-Agent": UA,
          "Origin": "https://omar-thing.site",
          "Referer": "https://omar-thing.site/",
        },
        body: JSON.stringify(body),
        signal: ctrl.signal,
      });
      const text = await res.text();
      if (res.status === 429 || res.status >= 500) {
        lastErr = new Error(`HTTP ${res.status}`);
        await sleep(1500 * (attempt + 1));
        continue;
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return JSON.parse(text);
    } catch (e) {
      lastErr = e;
      if (e.name === "AbortError" || e instanceof TypeError) {
        await sleep(1200 * (attempt + 1));
        continue;
      }
      throw e;
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastErr;
}

/* ─────────── API ─────────── */
async function lookup(username) {
  const sealRes = await postJSON(`${BASE}/api/v1/seal`, { username });
  if (!sealRes || !sealRes.s || sealRes.id == null) throw new Error("No se pudo firmar la consulta");

  const workerRes = await postJSON(WORKER, { sealed: sealRes.s, seal_id: sealRes.id });
  if (!workerRes || !workerRes.p || workerRes.h == null) throw new Error("Respuesta vacía del servidor");

  return decryptResponse(workerRes.p, workerRes.h);
}

async function siteCall(name, payload) {
  const sealId = randSealId();
  const sealed = seal(JSON.stringify(Object.assign({ t: Date.now() }, payload)), sealId);
  const res = await postJSON(`${BASE}/api/site/${name}`, { sealed, seal_id: sealId });
  if (!res || !res.s) throw new Error("Respuesta inválida");
  return JSON.parse(unseal(res.s, res.id));
}

async function getRegion(userId, rt) {
  const sealId = randSealId();
  const sealed = seal("@" + String(userId).replace(/^@/, ""), sealId);
  const body = { sealed, seal_id: sealId };
  if (rt) body.rt = rt;
  const res = await postJSON(`${BASE}/api/v1/reg`, body);
  if (!res || !res.s) throw new Error("sin región");
  return unseal(res.s, res.id).trim().toUpperCase();
}

/* ─────────── utilidades de formato ─────────── */
function fmtNum(v) {
  if (v == null || v === "" || String(v).toUpperCase() === "N/A") return null;
  const n = Number(String(v).replace(/,/g, ""));
  return Number.isFinite(n) ? n.toLocaleString("es-ES") : String(v);
}
function regionLabel(code) {
  if (!code || code === "N/A" || String(code).length !== 2) return null;
  const cc = String(code).toUpperCase();
  if (!/^[A-Z]{2}$/.test(cc)) return null;
  const emoji = String.fromCodePoint(...[...cc].map((c) => 0x1f1e6 + c.charCodeAt(0) - 65));
  let name = cc;
  try { name = new Intl.DisplayNames(["es"], { type: "region" }).of(cc) || cc; } catch {}
  return `${emoji} ${name} (${cc})`;
}
function langLabel(code) {
  if (!code || code === "N/A") return null;
  try {
    const n = new Intl.DisplayNames(["es"], { type: "language" }).of(String(code).toLowerCase());
    return n ? n.charAt(0).toUpperCase() + n.slice(1) : String(code);
  } catch { return String(code); }
}
function parseUsername(input) {
  let s = String(input || "").trim();
  if (!s) return "";
  const m = s.match(/tiktok\.com\/@([A-Za-z0-9._]+)/i);
  if (m) return m[1];
  s = s.replace(/^@/, "").split(/[\s?#]/)[0];
  return s.replace(/[^A-Za-z0-9._]/g, "");
}
function extractQuery(args, msg) {
  if (Array.isArray(args) && args.length) return args.join(" ");
  if (typeof args === "string" && args.trim()) return args;
  const m = (msg && msg.message) || {};
  const text = (m.conversation ||
                (m.extendedTextMessage && m.extendedTextMessage.text) ||
                (m.imageMessage && m.imageMessage.caption) ||
                (m.videoMessage && m.videoMessage.caption) || "").trim();
  if (!text) return "";
  const parts = text.split(/\s+/);
  const first = parts[0].replace(/^[!./#]/, "").toLowerCase();
  if (first === "ttstalk" || first === "tt") return parts.slice(1).join(" ");
  return text;
}
function buildCaption(d, extra) {
  const L = [];
  const add = (label, value) => {
    if (value != null && value !== "" && value !== "N/A") L.push(`*${label}:* ${value}`);
  };

  L.push("👤 *TikTok — Perfil público*", "");
  add("Nickname", d.nickname);
  add("Usuario", d.username ? `@${d.username}` : null);
  add("ID", d.userId);
  add("Región", regionLabel(extra.regionCode) || (d.region && d.region !== "N/A" ? d.region : null));
  add("Idioma", langLabel(d.language));
  add("Nivel", extra.level ? `Lv.${extra.level}` : null);
  add("Creado", d.accountCreated);
  add("Verificado", d.isVerified);
  add("Privada", d.isPrivate);
  add("Comercio", d.isSeller);
  add("En vivo", d.isLive);
  add("Últ. actividad", extra.lastActive);

  const s = d.stats || {};
  const stats = [
    ["Seguidores", fmtNum(s.followers)],
    ["Siguiendo", fmtNum(s.following)],
    ["Me gusta", fmtNum(s.hearts)],
    ["Videos", fmtNum(s.videos)],
    ["Amigos", fmtNum(s.friends)],
  ].filter(([, v]) => v != null);

  if (stats.length) {
    L.push("", "📊 *Estadísticas*");
    stats.forEach(([k, v], i) => L.push(`${i === stats.length - 1 ? "└" : "├"} ${k}: ${v}`));
  }

  if (d.about && d.about !== "N/A") L.push("", `📝 *Bio:* ${d.about}`);
  if (d.bioLink && d.bioLink !== "N/A") L.push(`🔗 *Enlace:* ${d.bioLink}`);
  if (d.username) L.push(`🌐 https://www.tiktok.com/@${d.username}`);
  if (d.avatar && d.avatar !== "N/A") L.push(`🖼️ *Avatar:* ${d.avatar}`);

  return L.join("\n");
}

/* ─────────── estado del plugin ─────────── */
const cooldowns = new Map();
const running = new Set();

async function editOrSend(sock, from, sent, text) {
  if (sent && sent.key) {
    try { return await sock.sendMessage(from, { text, edit: sent.key }); } catch {}
  }
  return sock.sendMessage(from, { text });
}

export default {
  name: ["ttstalk", "tt"],
  description: "Consulta perfiles públicos de TikTok (nick, ID, región, stats, nivel)",
  category: "utils",
  ownerOnly: false,

  async run({ sock, from, msg, reply, args }) {
    const username = parseUsername(extractQuery(args, msg));

    if (!username) {
      return reply({
        text: "🔎 *Uso:* `ttstalk <usuario>`\n> Ejemplo: `ttstalk zyzzspeed`\n> También acepta `@usuario` o un enlace de TikTok.",
      });
    }

    if (running.has(from)) {
      return reply({ text: "⏳ Ya hay una consulta en curso en este chat." });
    }

    const last = cooldowns.get(from) || 0;
    const left = COOLDOWN_MS - (Date.now() - last);
    if (left > 0) {
      return reply({ text: `⏱️ Espera *${Math.ceil(left / 1000)}s* antes de otra consulta.` });
    }

    running.add(from);
    cooldowns.set(from, Date.now());

    let sent = null;
    try {
      sent = await reply({ text: `🔎 Buscando *@${username}*...` });

      const data = await lookup(username);

      if (!data || !data.userId || data.userId === "N/A") {
        await editOrSend(sock, from, sent, `❌ No se encontró el perfil *@${username}*.`);
        return;
      }

      const extra = { regionCode: null, level: null, lastActive: null };

      // Región real (el campo `region` del perfil suele venir "N/A")
      try { extra.regionCode = await getRegion(data.userId, data.rt); } catch {}
      if (!extra.regionCode && data.userRegionCode && data.userRegionCode !== "N/A") {
        extra.regionCode = data.userRegionCode;
      }

      // Nivel de cuenta
      try {
        const lv = await siteCall("level", { userId: String(data.userId) });
        if (lv && lv.level && lv.level !== "unknown") extra.level = lv.level;
      } catch {}

      // Última actividad (opcional, puede fallar)
      try {
        const la = await siteCall("last_active", { userId: String(data.userId) });
        if (la && la.label) extra.lastActive = la.label;
      } catch {}

      await editOrSend(sock, from, sent, buildCaption(data, extra));
    } catch (e) {
      const msgErr = /429/.test(e.message)
        ? "Demasiadas peticiones. Inténtalo en unos segundos."
        : /abort|timeout/i.test(e.message)
          ? "El servidor tardó demasiado en responder."
          : "No se pudo obtener el perfil.";
      const text = `❌ ${msgErr}\n> \`${e.message}\``;
      try {
        if (sent) await editOrSend(sock, from, sent, text);
        else await reply({ text });
      } catch {}
    } finally {
      running.delete(from);
    }
  },
};