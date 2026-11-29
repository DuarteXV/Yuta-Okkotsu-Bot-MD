
import axios from "axios";
import {
  generateWAMessageFromContent,
  generateWAMessage,
  delay
} from "@whiskeysockets/baileys";

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

function extractPinterestJSON(html) {
  const result = {};

  const regex =
    /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;

  let match;

  while ((match = regex.exec(html))) {
    const attrs = match[1] || "";
    const body = match[2] || "";

    const id = attrs.match(/\bid=["']([^"']+)["']/i)?.[1];

    if (
      id !== "__PWS_DATA__" &&
      id !== "__PWS_INITIAL_PROPS__"
    ) continue;

    try {
      result[id] = JSON.parse(body.trim());
    } catch (error) {
      result[id] = {
        __parseError: error.message,
        __bodyLength: body.length
      };
    }
  }

  return result;
}

function inspectObject(root, rootName) {
  const interesting = [];
  const imageUrls = new Set();

  const keyPattern =
    /pin|search|feed|grid|resource|response|image|visual|query|term|bookmark|board|result/i;

  const urlPattern =
    /https?:\/\/i\.pinimg\.com\/[^"'\\\s<>]+?\.(?:jpg|jpeg|png|webp)(?:\?[^\s"'<>]*)?/gi;

  let visited = 0;

  function walk(value, path, depth) {
    if (!value || typeof value !== "object") {
      if (typeof value === "string") {
        const matches = value.match(urlPattern) || [];
        for (const url of matches) imageUrls.add(url);
      }
      return;
    }

    if (depth > 18 || visited > 100000) return;

    visited++;

    if (Array.isArray(value)) {
      for (let i = 0; i < Math.min(value.length, 1000); i++) {
        walk(value[i], `${path}[${i}]`, depth + 1);
      }
      return;
    }

    const keys = Object.keys(value);

    for (const key of keys) {
      const item = value[key];
      const currentPath = `${path}.${key}`;

      if (keyPattern.test(key) && interesting.length < 100) {
        let detail;

        if (Array.isArray(item)) {
          detail = `Array(${item.length})`;
        } else if (item && typeof item === "object") {
          detail = `Objeto: ${Object.keys(item).slice(0, 15).join(", ")}`;
        } else {
          detail = String(item).slice(0, 120);
        }

        interesting.push(`${currentPath}\n  ${detail}`);
      }

      walk(item, currentPath, depth + 1);
    }
  }

  walk(root, rootName, 0);

  return {
    visited,
    interesting,
    imageUrls: [...imageUrls]
  };
}

function normalizeJSON(value) {
  return JSON.stringify(value)
    .replace(/\\u002F|\\x2F|\\\//gi, "/")
    .replace(/\\u003D/gi, "=");
}

async function searchPinterest(query) {
  const url =
    `https://www.pinterest.com/search/pins/?q=${encodeURIComponent(query)}`;

  const response = await axios.get(url, {
    timeout: 30000,
    maxRedirects: 5,
    headers: {
      "User-Agent": UA,
      "Accept": "text/html,application/xhtml+xml",
      "Accept-Language": "es-ES,es;q=0.9,en;q=0.8",
      "Referer": "https://www.pinterest.com/"
    }
  });

  const html = response.data;

  if (typeof html !== "string") {
    throw new Error("Pinterest no devolvió HTML válido");
  }

  const jsonObjects = extractPinterestJSON(html);

  const reports = [];
  const allImages = new Set();

  for (const [name, data] of Object.entries(jsonObjects)) {
    if (data.__parseError) {
      reports.push(
        `${name}: ERROR JSON (${data.__parseError})`
      );
      continue;
    }

    const inspection = inspectObject(data, name);

    for (const image of inspection.imageUrls) {
      allImages.add(image);
    }

    reports.push([
      `📦 *${name}*`,
      `Tipo: ${Array.isArray(data) ? "Array" : typeof data}`,
      `Claves principales: ${Object.keys(data).slice(0, 35).join(", ")}`,
      `Objetos inspeccionados: ${inspection.visited}`,
      `URLs encontradas: ${inspection.imageUrls.length}`,
      "",
      "*RUTAS INTERESANTES:*",
      ...(inspection.interesting.length
        ? inspection.interesting.slice(0, 45)
        : ["No se encontraron claves relacionadas."])
    ].join("\n"));
  }

  const title =
    html.match(/<title[^>]*>(.*?)<\/title>/i)?.[1] ||
    "No encontrado";

  const debug = [
    "🔧 *PINTEREST JSON STRUCTURE DEBUG*",
    `Búsqueda: ${query}`,
    `HTTP: ${response.status}`,
    `Título: ${title}`,
    `HTML: ${html.length} caracteres`,
    `JSON encontrados: ${Object.keys(jsonObjects).length}`,
    `Imágenes encontradas: ${allImages.size}`,
    "",
    ...reports,
    "",
    "*PRIMERAS IMÁGENES:*",
    ...(allImages.size
      ? [...allImages].slice(0, 15)
      : ["Ninguna"])
  ].join("\n");

  return {
    images: [...allImages],
    debug
  };
}

async function sendAlbumMessage(sock, jid, medias, options = {}) {
  if (medias.length < 2) {
    throw new RangeError("Se necesitan al menos 2 imágenes");
  }

  const album = generateWAMessageFromContent(
    jid,
    {
      messageContextInfo: {},
      albumMessage: {
        expectedImageCount: medias.length
      }
    },
    options.quoted ? { quoted: options.quoted } : {}
  );

  await sock.relayMessage(
    album.key.remoteJid,
    album.message,
    { messageId: album.key.id }
  );

  for (let i = 0; i < medias.length; i++) {
    const img = await generateWAMessage(
      album.key.remoteJid,
      {
        image: medias[i],
        ...(i === 0
          ? { caption: options.caption || "" }
          : {})
      },
      { upload: sock.waUploadToServer }
    );

    img.message.messageContextInfo = {
      messageAssociation: {
        associationType: 1,
        parentMessageKey: album.key
      }
    };

    await sock.relayMessage(
      img.key.remoteJid,
      img.message,
      { messageId: img.key.id }
    );

    await delay(500);
  }
}

export default {
  name: ["prueba"],
  description: "Diagnóstico de estructura interna de Pinterest",
  category: "test",
  ownerOnly: true,

  async run({ sock, from, msg, text, usedPrefix, react, reply }) {
    try {
      if (!text?.trim()) {
        return reply({
          text: `Uso: ${usedPrefix}prueba Kaiser`
        });
      }

      const query = text.trim();

      await react("⏳");

      await reply({
        text:
          `🔎 *PINTEREST SCRAPER*\n\n` +
          `Buscando: *${query}*\n` +
          `⏳ Inspeccionando estructuras JSON...`
      });

      const { images, debug } = await searchPinterest(query);

      // WhatsApp limita el tamaño de los mensajes.
      // Dividimos el diagnóstico en partes.
      const lines = debug.split("\n");
      const chunks = [];
      let current = "";

      for (const line of lines) {
        if ((current + "\n" + line).length > 3500) {
          chunks.push(current);
          current = line;
        } else {
          current += (current ? "\n" : "") + line;
        }
      }

      if (current) chunks.push(current);

      for (let i = 0; i < chunks.length; i++) {
        await reply({
          text:
            `🔧 *DIAGNÓSTICO ${i + 1}/${chunks.length}*\n\n` +
            chunks[i]
        });
      }

      if (images.length >= 2) {
        const selected = images.slice(0, 10);

        await sendAlbumMessage(
          sock,
          from,
          selected.map(url => ({ url })),
          {
            caption: `📌 Pinterest: ${query}`,
            quoted: msg
          }
        );
      }

      await react(images.length ? "✅" : "🔍");

    } catch (error) {
      console.error("Pinterest:", error);

      await react("❌");

      await reply({
        text: `❌ Error: ${error.message}`
      });
    }
  }
};
