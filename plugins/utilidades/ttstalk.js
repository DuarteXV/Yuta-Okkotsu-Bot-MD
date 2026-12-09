// plugins/ttstalk.js
// TikTok Profile Stalk + País de creación
// Powered by omar-thing.site

const SEAL_SECRET = "xK9#mQ2$vL7@nR4&jW8*pT6!cF3";
const BASE = "https://dev.omar-thing.site";
const WORKER = "https://worker.omar-thing.site/";

const UA = "Mozilla/5.0 (Linux; Android 11; moto g(9) play) AppleWebKit/537.36 Chrome/158.0.8127.92 Mobile Safari/537.36";

const TIMEOUT_MS = 20000;
const COOLDOWN_MS = 10000;

/* ───────── CIFRADO ───────── */

function morphByte(b, i, seed) {
  b ^= (i * 37 + 13) & 0xff;
  const s = ((seed + i) % 7) + 1;
  b = ((b << s) | (b >> (8 - s))) & 0xff;
  b ^= SEAL_SECRET.charCodeAt(i % SEAL_SECRET.length);
  b ^= 0xaa;
  return (b + (seed % 97)) & 0xff;
}

function unmorphByte(b, i, seed) {
  b = (b - (seed % 97)) & 0xff;
  b ^= 0xaa;
  b ^= SEAL_SECRET.charCodeAt(i % SEAL_SECRET.length);
  const s = ((seed + i) % 7) + 1;
  b = ((b >> s) | (b << (8 - s))) & 0xff;
  return b ^ ((i * 37 + 13) & 0xff);
}

function seal(value, sealId) {
  const seed = sealId % 10000;
  const raw = Buffer.from(String(value), "utf8");
  const out = Buffer.alloc(raw.length);

  for (let i = 0; i < raw.length; i++) {
    out[i] = morphByte(raw[i], i, seed);
  }

  return out.toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");
}

function unseal(value, sealId) {
  if (value == null || sealId == null)
    throw new Error("Respuesta cifrada vacía");

  let s = String(value).replace(/-/g, "+").replace(/_/g, "/");
  while (s.length % 4) s += "=";

  const encrypted = Buffer.from(s, "base64");
  const raw = Buffer.alloc(encrypted.length);
  const seed = sealId % 10000;

  for (let i = 0; i < encrypted.length; i++) {
    raw[i] = unmorphByte(encrypted[i], i, seed);
  }

  return raw.toString("utf8");
}

const randSealId = () =>
  Math.floor(Math.random() * 900000) + 100000;

/* ───────── DESCIFRADO WORKER ───────── */

function decryptResponse(hexPayload, hint) {
  if (
    typeof hexPayload !== "string" ||
    !/^[0-9a-fA-F]+$/.test(hexPayload) ||
    hexPayload.length % 2
  ) {
    throw new Error("Payload cifrado inválido");
  }

  const seed = Number(hint) || 0;
  const enc = Buffer.from(hexPayload, "hex");
  const out = Buffer.alloc(enc.length);

  for (let i = 0; i < enc.length; i++) {
    let b = enc[i];

    if (i > 0) b ^= enc[i - 1] & 0x3f;

    b = ((b >> 3) | (b << 5)) & 0xff;
    b ^= (255 - (i % 256)) & 0xff;
    b = ((b - 17 + 256) * 43) & 0xff;
    b ^= (seed >> (i % 8)) & 0xff;

    out[i] = b;
  }

  const text = out.toString("utf8");
  const MAGIC = "\x02\x1F\x03";
  const idx = text.indexOf(MAGIC);

  if (idx === -1)
    throw new Error("Respuesta inválida del servidor");

  return JSON.parse(text.slice(idx + MAGIC.length));
}

/* ───────── HTTP ───────── */

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function postJSON(url, body, retries = 2) {
  let lastError;

  for (let attempt = 0; attempt <= retries; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(),
      TIMEOUT_MS
    );

    try {
      const res = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Accept": "application/json",
          "User-Agent": UA,
          "Origin": "https://omar-thing.site",
          "Referer": "https://omar-thing.site/"
        },
        body: JSON.stringify(body),
        signal: controller.signal
      });

      const text = await res.text();

      if (res.status === 429 || res.status >= 500) {
        lastError = new Error(`HTTP ${res.status}`);
        if (attempt < retries)
          await sleep(1500 * (attempt + 1));
        continue;
      }

      if (!res.ok)
        throw new Error(`HTTP ${res.status}`);

      return JSON.parse(text);

    } catch (error) {
      lastError = error;

      if (
        error.name === "AbortError" ||
        error instanceof TypeError
      ) {
        if (attempt < retries)
          await sleep(1200 * (attempt + 1));
        continue;
      }

      throw error;

    } finally {
      clearTimeout(timer);
    }
  }

  throw lastError || new Error("Error HTTP");
}

/* ───────── PERFIL ───────── */

async function getProfile(username) {
  const sealRes = await postJSON(
    `${BASE}/api/v1/seal`,
    { username: String(username).replace(/^@/, "") }
  );

  if (!sealRes?.s || sealRes.id == null)
    throw new Error("No se pudo firmar la consulta");

  const workerRes = await postJSON(WORKER, {
    sealed: sealRes.s,
    seal_id: sealRes.id
  });

  if (!workerRes?.p || workerRes.h == null)
    throw new Error("Respuesta vacía del servidor");

  return decryptResponse(workerRes.p, workerRes.h);
}

/* ───────── PAÍS DE CREACIÓN ───────── */

// IMPORTANTE: userId SIN @
// Mismo procedimiento del scraper original.

async function getRegion(userId, rt) {
  const sealId = randSealId();

  const body = {
    sealed: seal(
      String(userId).replace(/^@/, ""),
      sealId
    ),
    seal_id: sealId
  };

  if (rt) body.rt = String(rt);

  const res = await postJSON(
    `${BASE}/api/v1/reg`,
    body
  );

  if (!res?.s || res.id == null)
    return null;

  const code = unseal(res.s, res.id)
    .trim()
    .toUpperCase();

  return /^[A-Z]{2}$/.test(code) ? code : null;
}

/* ───────── INFORMACIÓN ADICIONAL ───────── */

async function siteCall(name, payload) {
  const sealId = randSealId();

  const data = {
    t: Date.now(),
    ...payload
  };

  const res = await postJSON(
    `${BASE}/api/site/${name}`,
    {
      sealed: seal(JSON.stringify(data), sealId),
      seal_id: sealId
    }
  );

  if (!res?.s || res.id == null)
    throw new Error("Respuesta inválida");

  return JSON.parse(unseal(res.s, res.id));
}

const getLevel = async userId => {
  const data = await siteCall("level", {
    userId: String(userId)
  });

  return data.level;
};

const getLastActive = async userId => {
  const data = await siteCall("last_active", {
    userId: String(userId)
  });

  return data.label;
};

/* ───────── UTILIDADES ───────── */

function parseUsername(input) {
  let s = String(input || "").trim();

  if (!s) return "";

  const match = s.match(
    /tiktok\.com\/@([A-Za-z0-9._]+)/i
  );

  if (match) return match[1];

  return s
    .replace(/^@/, "")
    .split(/[\s?#]/)[0]
    .replace(/[^A-Za-z0-9._]/g, "");
}

function fmtNum(value) {
  if (
    value == null ||
    value === "" ||
    String(value).toUpperCase() === "N/A"
  ) return null;

  const n = Number(String(value).replace(/,/g, ""));

  return Number.isFinite(n)
    ? n.toLocaleString("es-ES")
    : String(value);
}

function countryName(code) {
  try {
    return new Intl.DisplayNames(
      ["es"],
      { type: "region" }
    ).of(code) || code;
  } catch {
    return code;
  }
}

function regionLabel(code) {
  if (!code) return null;

  const cc = String(code).toUpperCase();

  if (!/^[A-Z]{2}$/.test(cc)) return null;

  const emoji = String.fromCodePoint(
    ...[...cc].map(
      c => 0x1f1e6 + c.charCodeAt(0) - 65
    )
  );

  return `${emoji} ${countryName(cc)} (${cc})`;
}

function langLabel(code) {
  if (!code || code === "N/A") return null;

  try {
    const name = new Intl.DisplayNames(
      ["es"],
      { type: "language" }
    ).of(String(code).toLowerCase());

    return name
      ? name.charAt(0).toUpperCase() + name.slice(1)
      : String(code);

  } catch {
    return String(code);
  }
}

function yesNo(value) {
  return value ? "Sí" : "No";
}

function extractQuery(args, msg) {
  if (Array.isArray(args) && args.length)
    return args.join(" ");

  if (typeof args === "string" && args.trim())
    return args;

  const m = (msg && msg.message) || {};

  const text = (
    m.conversation ||
    m.extendedTextMessage?.text ||
    m.imageMessage?.caption ||
    m.videoMessage?.caption ||
    ""
  ).trim();

  if (!text) return "";

  const parts = text.split(/\s+/);
  const command = parts[0]
    .replace(/^[!./#]/, "")
    .toLowerCase();

  if (command === "ttstalk" || command === "tt")
    return parts.slice(1).join(" ");

  return text;
}

/* ───────── FORMATO ───────── */

function buildCaption(d, extra) {
  const L = [];

  const add = (label, value) => {
    if (
      value != null &&
      value !== "" &&
      value !== "N/A"
    ) {
      L.push(`*${label}:* ${value}`);
    }
  };

  L.push(
    "👤 *TikTok — Perfil público*",
    ""
  );

  add("Nickname", d.nickname);
  add("Usuario", d.username ? `@${d.username}` : null);
  add("ID", d.userId);

  add(
    "Idioma",
    langLabel(d.language)
  );

  add(
    "Nivel",
    extra.level ? `Lv.${extra.level}` : null
  );

  add("Creado", d.accountCreated);

  add("Verificado", yesNo(d.isVerified));

  add(
    "Privada",
    yesNo(d.privateAccount ?? d.isPrivate)
  );

  add("Comercio", yesNo(d.isSeller));
  add("En vivo", yesNo(d.isLive));

  add("Últ. actividad", extra.lastActive);

  L.push("", "📊 *Estadísticas*");

  const stats = d.stats || {};

  const values = [
    ["Seguidores", fmtNum(stats.followers)],
    ["Siguiendo", fmtNum(stats.following)],
    ["Me gusta", fmtNum(stats.hearts)],
    ["Videos", fmtNum(stats.videos)],
    ["Amigos", fmtNum(stats.friends)]
  ].filter(([, value]) => value != null);

  values.forEach(([label, value], i) => {
    L.push(
      `${i === values.length - 1 ? "└" : "├"} ${label}: ${value}`
    );
  });

  if (d.about && d.about !== "N/A") {
    L.push("", `📝 *Bio:* ${d.about}`);
  }

  if (d.bioLink && d.bioLink !== "N/A") {
    L.push(`🔗 *Enlace:* ${d.bioLink}`);
  }

  if (d.username) {
    L.push(`🌐 https://www.tiktok.com/@${d.username}`);
  }

  if (d.avatar && d.avatar !== "N/A") {
    L.push(`🖼️ *Avatar:* ${d.avatar}`);
  }

  // País de creación: primero consulta /api/v1/reg.
  // Si no está disponible, utiliza userRegionCode.

  const countryCode =
    extra.regionCode ||
    (
      d.userRegionCode &&
      d.userRegionCode !== "N/A"
        ? d.userRegionCode
        : null
    );

  L.push(
    "",
    `🌍 *País de creación:* ${
      regionLabel(countryCode) || "N/A (no disponible)"
    }`
  );

  return L.join("\n");
}

/* ───────── ESTADO ───────── */

const cooldowns = new Map();
const running = new Set();

async function editOrSend(sock, from, sent, text) {
  if (sent?.key) {
    try {
      return await sock.sendMessage(from, {
        text,
        edit: sent.key
      });
    } catch {}
  }

  return sock.sendMessage(from, { text });
}

/* ───────── PLUGIN ───────── */

export default {
  name: ["ttstalk", "tt"],

  description: "Consulta perfiles públicos de TikTok y país de creación",

  category: "utils",

  ownerOnly: false,

  async run({ sock, from, msg, reply, args }) {
    const username = parseUsername(
      extractQuery(args, msg)
    );

    if (!username) {
      return reply({
        text:
          "🔎 *Uso:* `ttstalk <usuario>`\n" +
          "> Ejemplo: `ttstalk zyzzspeed`\n" +
          "> También acepta @usuario o enlace de TikTok."
      });
    }

    if (running.has(from)) {
      return reply({
        text: "⏳ Ya hay una consulta en curso en este chat."
      });
    }

    const last = cooldowns.get(from) || 0;
    const left = COOLDOWN_MS - (Date.now() - last);

    if (left > 0) {
      return reply({
        text: `⏱️ Espera *${Math.ceil(left / 1000)}s* antes de otra consulta.`
      });
    }

    running.add(from);
    cooldowns.set(from, Date.now());

    let sent = null;

    try {
      sent = await reply({
        text: `🔎 Buscando *@${username}*...`
      });

      const data = await getProfile(username);

      if (!data?.userId || data.userId === "N/A") {
        await editOrSend(
          sock,
          from,
          sent,
          `❌ No se encontró el perfil *@${username}*.`
        );
        return;
      }

      // Consultas adicionales en paralelo,
      // igual que en el scraper original.

      const [region, level, lastActive] =
        await Promise.all([
          getRegion(data.userId, data.rt)
            .catch(() => null),

          getLevel(data.userId)
            .catch(() => null),

          getLastActive(data.userId)
            .catch(() => null)
        ]);

      const extra = {
        regionCode:
          region ||
          (
            data.userRegionCode !== "N/A"
              ? data.userRegionCode
              : null
          ),

        level:
          level && level !== "unknown"
            ? level
            : null,

        lastActive:
          lastActive || null
      };

      const caption = buildCaption(data, extra);

      await editOrSend(
        sock,
        from,
        sent,
        caption
      );

    } catch (error) {
      const msgErr = /429/.test(error.message)
        ? "Demasiadas peticiones. Inténtalo en unos segundos."
        : /abort|timeout/i.test(error.message)
          ? "El servidor tardó demasiado en responder."
          : "No se pudo obtener el perfil.";

      const text =
        `❌ ${msgErr}\n> \`${error.message}\``;

      try {
        if (sent) {
          await editOrSend(sock, from, sent, text);
        } else {
          await reply({ text });
        }
      } catch {}

    } finally {
      running.delete(from);
    }
  }
};