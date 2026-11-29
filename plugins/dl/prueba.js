
import axios from "axios";
import {
  generateWAMessageFromContent,
  generateWAMessage,
  delay
} from "@whiskeysockets/baileys";

const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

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
        ...(i === 0 ? { caption: options.caption || "" } : {})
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

function extractPinterestImages(html) {
  const normalized = html
    .replace(/\\u002F|\\x2F|\\\//gi, "/")
    .replace(/&amp;/g, "&")
    .replace(/%2F/gi, "/")
    .replace(/\\u003D/g, "=");

  const regex =
    /https?:\/\/i\.pinimg\.com\/[^"'\\\s<>]+?\.(?:jpg|jpeg|png|webp)(?:\?[^\s"'<>]*)?/gi;

  const matches = normalized.match(regex) || [];
  const unique = new Set();

  for (const raw of matches) {
    const url = raw
      .replace(/[\\]+$/g, "")
      .replace(/[),}]+$/g, "");

    if (/\/(?:30x30|75x75|140x140)_RS\//i.test(url)) {
      continue;
    }

    unique.add(url);
  }

  return [...unique];
}

async function searchPinterest(query) {
  const url =
    `https://www.pinterest.com/search/pins/?q=${encodeURIComponent(query)}`;

  const response = await axios.get(url, {
    timeout: 25000,
    maxRedirects: 5,
    headers: {
      "User-Agent": USER_AGENT,
      "Accept": "text/html,application/xhtml+xml",
      "Accept-Language": "es-ES,es;q=0.9,en;q=0.8",
      "Referer": "https://www.pinterest.com/"
    }
  });

  const html = response.data;

  if (typeof html !== "string") {
    throw new Error("Pinterest no devolvió HTML válido");
  }

  const normalized = html
    .replace(/\\u002F|\\x2F|\\\//gi, "/")
    .replace(/&amp;/g, "&")
    .replace(/%2F/gi, "/");

  const imageOccurrences = [];
  let position = 0;

  while (
    (position = normalized.toLowerCase().indexOf("i.pinimg.com", position)) !== -1
  ) {
    const before = normalized.slice(
      Math.max(0, position - 10),
      position
    );

    if (!before.toLowerCase().endsWith("s.")) {
      imageOccurrences.push(
        normalized.slice(
          Math.max(0, position - 150),
          Math.min(normalized.length, position + 250)
        )
      );
    }

    position += 12;
  }

  const images = extractPinterestImages(normalized);

  const title =
    html.match(/<title[^>]*>(.*?)<\/title>/i)?.[1] || "No encontrado";

  const debug = [
    "🔧 *PINTEREST IMAGE DEBUG*",
    `Búsqueda: ${query}`,
    `HTTP: ${response.status}`,
    `URL final: ${response.request?.res?.responseUrl || url}`,
    `HTML: ${html.length} caracteres`,
    `Título: ${title.slice(0, 150)}`,
    `Referencias i.pinimg.com: ${imageOccurrences.length}`,
    `Imágenes extraídas: ${images.length}`,
    "",
    "*Fragmentos de imágenes:*",
    ...(imageOccurrences.length
      ? imageOccurrences.slice(0, 12).map(
          (item, i) =>
            `${i + 1}. ${item.replace(/\s+/g, " ").slice(0, 350)}`
        )
      : ["No se encontraron referencias."])
  ].join("\n");

  return { images, debug };
}

export default {
  name: ["prueba"],
  description: "Prueba de búsqueda y extracción de Pinterest",
  category: "test",
  ownerOnly: true,

  async run({ sock, from, msg, text, usedPrefix, react, reply }) {
    try {
      if (!text?.trim()) {
        return await reply({
          text:
            `🔎 *PINTEREST SCRAPER*\n\n` +
            `Uso: ${usedPrefix}prueba Goku`
        });
      }

      const query = text.trim();

      await react("⏳");

      await reply({
        text:
          `🔎 *PINTEREST SCRAPER*\n\n` +
          `Buscando: *${query}*\n` +
          `⏳ Extrayendo imágenes...`
      });

      const { images, debug } = await searchPinterest(query);

      await reply({ text: debug });

      if (!images.length) {
        await react("❌");
        return await reply({
          text: "❌ No se encontraron imágenes."
        });
      }

      const chunks = [];

      for (let i = 0; i < images.length; i += 8) {
        chunks.push(images.slice(i, i + 8));
      }

      for (let i = 0; i < chunks.length; i++) {
        const list = chunks[i]
          .map((url, index) =>
            `*${i * 8 + index + 1}.* ${url}`
          )
          .join("\n\n");

        await reply({
          text:
            `🔎 *RESULTADOS DE PINTEREST*\n\n` +
            `Búsqueda: *${query}*\n` +
            `Encontradas: *${images.length}*\n\n` +
            list
        });
      }

      const selected = images.slice(0, 10);

      if (selected.length >= 2) {
        const caption =
          `✨ *PINTEREST SCRAPER*\n\n` +
          `🔎 Búsqueda: ${query}\n` +
          `🖼️ Encontradas: ${images.length}\n` +
          `📦 Enviadas: ${selected.length}\n\n` +
          `⚔️ _Yuta Okotsu MD | DuarteXV_`;

        await sendAlbumMessage(
          sock,
          from,
          selected.map(url => ({ url })),
          { caption, quoted: msg }
        );
      } else {
        await reply({
          text: `⚠️ Solo se encontró ${selected.length} imagen.`
        });
      }

      await react("✅");

    } catch (error) {
      console.error("Error en prueba Pinterest:", error);

      await react("❌");

      await reply({
        text:
          `❌ *ERROR EN PINTEREST*\n\n` +
          `${error.response?.status
            ? `HTTP ${error.response.status}`
            : error.message}`
      });
    }
  }
};
