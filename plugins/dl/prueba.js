
import axios from "axios";
import {
  generateWAMessageFromContent,
  generateWAMessage,
  delay
} from "@whiskeysockets/baileys";

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

function normalize(value) {
  return String(value)
    .replace(/\\u002F|\\x2F|\\\//gi, "/")
    .replace(/\\u003D/gi, "=")
    .replace(/&amp;/g, "&")
    .replace(/%2F/gi, "/");
}

function extractUrls(text) {
  const normalized = normalize(text);
  const regex =
    /https?:\/\/i\.pinimg\.com\/[^"'\\\s<>]+?\.(?:jpg|jpeg|png|webp)(?:\?[^\s"'<>]*)?/gi;

  return [...new Set(
    (normalized.match(regex) || []).map(url =>
      url.replace(/[),}\]]+$/g, "")
    )
  )];
}

function extractBalancedJSON(text, start) {
  const opening = text[start];

  if (opening !== "{" && opening !== "[") return null;

  const closing = opening === "{" ? "}" : "]";
  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = start; i < text.length; i++) {
    const char = text[i];

    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (char === "\\") {
        escaped = true;
      } else if (char === '"') {
        inString = false;
      }
      continue;
    }

    if (char === '"') {
      inString = true;
    } else if (char === opening) {
      depth++;
    } else if (char === closing) {
      depth--;

      if (depth === 0) {
        return text.slice(start, i + 1);
      }
    }
  }

  return null;
}

function collectUrls(value, urls = []) {
  if (typeof value === "string") {
    urls.push(...extractUrls(value));
    return urls;
  }

  if (Array.isArray(value)) {
    for (const item of value) {
      collectUrls(item, urls);
    }
    return urls;
  }

  if (value && typeof value === "object") {
    for (const item of Object.values(value)) {
      collectUrls(item, urls);
    }
  }

  return urls;
}

function inspectPinterestHTML(html) {
  const normalized = normalize(html);

  const markers = [
    "__PWS_DATA__",
    "initialReduxState",
    "resourceResponses",
    "pin_id",
    "pinId",
    "images",
    "orig"
  ];

  const markerCounts = {};

  for (const marker of markers) {
    const regex = new RegExp(
      marker.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
      "gi"
    );

    markerCounts[marker] = [...normalized.matchAll(regex)].length;
  }

  const scripts = [
    ...normalized.matchAll(
      /<script\b([^>]*)>([\s\S]*?)<\/script>/gi
    )
  ];

  const parsedData = [];
  let jsonScripts = 0;

  for (const match of scripts) {
    const attributes = match[1] || "";
    const body = match[2] || "";

    if (!body.trim()) continue;

    let parsed = null;

    // Primero intentamos interpretar el contenido completo.
    try {
      parsed = JSON.parse(body.trim());
    } catch {}

    // También revisamos scripts que contienen JSON dentro de una asignación.
    if (!parsed) {
      const start = body.search(/[\[{]/);

      if (start !== -1) {
        const candidate = extractBalancedJSON(body, start);

        if (candidate) {
          try {
            parsed = JSON.parse(candidate);
          } catch {}
        }
      }
    }

    if (parsed) {
      jsonScripts++;
      parsedData.push(parsed);
    }
  }

  const dataUrls = [];

  for (const data of parsedData) {
    collectUrls(data, dataUrls);
  }

  // Inspeccionamos también los scripts que no pudieron parsearse como JSON.
  const scriptText = scripts
    .map(match => match[2] || "")
    .join("\n");

  const scriptUrls = extractUrls(scriptText);

  const images = [...new Set([
    ...dataUrls,
    ...scriptUrls
  ])];

  const pinIdMatches = [
    ...normalized.matchAll(/"pin_id"\s*:\s*"([^"]+)"/gi)
  ].map(match => match[1]);

  const fragments = [];

  for (const marker of [
    "__PWS_DATA__",
    "initialReduxState",
    "resourceResponses",
    "pin_id"
  ]) {
    const index = normalized.indexOf(marker);

    if (index !== -1) {
      fragments.push({
        marker,
        text: normalized.slice(
          Math.max(0, index - 120),
          Math.min(normalized.length, index + 650)
        )
      });
    }
  }

  return {
    images,
    debug: {
      htmlLength: html.length,
      scriptCount: scripts.length,
      jsonScripts,
      markerCounts,
      pinIds: [...new Set(pinIdMatches)].slice(0, 15),
      dataUrls: [...new Set(dataUrls)].length,
      scriptUrls: [...new Set(scriptUrls)].length,
      fragments
    }
  };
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

  if (typeof response.data !== "string") {
    throw new Error("Pinterest no devolvió HTML válido");
  }

  const result = inspectPinterestHTML(response.data);

  const title =
    response.data.match(/<title[^>]*>(.*?)<\/title>/i)?.[1] ||
    "No encontrado";

  const d = result.debug;

  const debugMessage = [
    "🔧 *PINTEREST DEEP DATA DEBUG*",
    `Búsqueda: ${query}`,
    `HTTP: ${response.status}`,
    `URL: ${response.request?.res?.responseUrl || url}`,
    `Título: ${title.slice(0, 100)}`,
    `HTML: ${d.htmlLength} caracteres`,
    "",
    "*ESTRUCTURA HTML*",
    `Scripts encontrados: ${d.scriptCount}`,
    `Scripts JSON interpretados: ${d.jsonScripts}`,
    "",
    "*MARCADORES EN HTML*",
    ...Object.entries(d.markerCounts).map(
      ([key, value]) => `${key}: ${value}`
    ),
    "",
    "*DATOS EXTRAÍDOS*",
    `IDs de pines: ${d.pinIds.length}`,
    `URLs dentro de JSON: ${d.dataUrls}`,
    `URLs dentro de scripts: ${d.scriptUrls}`,
    `Total de imágenes: ${result.images.length}`,
    "",
    "*PRIMEROS IDs DE PINES*",
    ...(d.pinIds.length ? d.pinIds : ["Ninguno"]),
    "",
    "*FRAGMENTOS ENCONTRADOS*",
    ...(d.fragments.length
      ? d.fragments.map(
          item =>
            `📌 ${item.marker}\n${item.text.replace(/\s+/g, " ").slice(0, 650)}`
        )
      : ["No se encontraron los marcadores principales."]),
    "",
    "*PRIMERAS IMÁGENES*",
    ...(result.images.length
      ? result.images.slice(0, 8)
      : ["No se extrajeron imágenes de los scripts JSON."])
  ].join("\n");

  return {
    images: result.images,
    debug: debugMessage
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
  description: "Diagnóstico de búsqueda de Pinterest",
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
          `⏳ Inspeccionando datos internos...`
      });

      const { images, debug } = await searchPinterest(query);

      await reply({ text: debug });

      if (!images.length) {
        await react("❌");

        return reply({
          text:
            "❌ No se encontraron imágenes dentro de los datos HTML.\n\n" +
            "Necesitamos revisar el diagnóstico para determinar " +
            "cómo Pinterest entrega los resultados."
        });
      }

      await reply({
        text:
          `🖼️ *IMÁGENES ENCONTRADAS*\n` +
          `Búsqueda: ${query}\n` +
          `Total: ${images.length}\n\n` +
          images.slice(0, 20).map((url, i) =>
            `*${i + 1}.* ${url}`
          ).join("\n\n")
      });

      const selected = images.slice(0, 10);

      if (selected.length >= 2) {
        await sendAlbumMessage(
          sock,
          from,
          selected.map(url => ({ url })),
          {
            caption:
              `📌 *PINTEREST*\n` +
              `Búsqueda: ${query}\n` +
              `Imágenes: ${selected.length}`,
            quoted: msg
          }
        );
      } else {
        await reply({
          text: "⚠️ Se encontró una sola imagen; no se puede crear un álbum."
        });
      }

      await react("✅");

    } catch (error) {
      console.error("Pinterest debug:", error);

      await react("❌");

      await reply({
        text:
          `❌ *ERROR PINTEREST*\n\n` +
          `${error.response?.status
            ? `HTTP ${error.response.status}`
            : error.message}`
      });
    }
  }
};
