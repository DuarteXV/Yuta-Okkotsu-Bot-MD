
import axios from "axios";
import {
  generateWAMessageFromContent,
  generateWAMessage,
  delay
} from "@whiskeysockets/baileys";

const SEARCH_URL = "https://www.bing.com/images/search";

function decodeHTML(value) {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&#34;/g, '"')
    .replace(/&amp;/g, "&")
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">");
}

function extractImages(html) {
  const results = new Set();
  const regex = /\bm="([^"]+)"/g;
  let match;

  while ((match = regex.exec(html)) !== null) {
    try {
      const data = JSON.parse(decodeHTML(match[1]));
      const url = data.murl || data.turl;

      if (url && /^https:\/\/i\.pinimg\.com\//i.test(url)) {
        results.add(url);
      }
    } catch {}
  }

  // Respaldo: buscar URLs de imágenes dentro del HTML.
  if (!results.size) {
    const decoded = decodeHTML(html);
    const urls = decoded.match(
      /https:\/\/i\.pinimg\.com\/[^"'\\\s<>]+?\.(?:jpg|jpeg|png|webp)(?:\?[^"'\\\s<>]*)?/gi
    ) || [];

    for (const url of urls) {
      results.add(url);
    }
  }

  return [...results].slice(0, 10);
}

async function searchPinterest(query) {
  const response = await axios.get(SEARCH_URL, {
    params: {
      q: `site:pinterest.com/pin/ ${query}`,
      form: "HDRSC3"
    },
    headers: {
      "User-Agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36",
      "Accept":
        "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
      "Accept-Language": "es-CO,es;q=0.9,en;q=0.8"
    },
    timeout: 30000,
    maxRedirects: 5
  });

  return extractImages(response.data);
}

async function sendAlbumMessage(sock, jid, medias, options = {}) {
  if (medias.length < 2) {
    throw new Error("Se necesitan al menos 2 imágenes");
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

  return album;
}

export default {
  name: ["prueba"],
  description: "Busca imágenes públicas de Pinterest",
  category: "search",
  ownerOnly: true,

  async run({ sock, from, msg, text, reply, react }) {
    const query = String(text || "").trim();

    if (!query) {
      return reply("Ejemplo: .prueba kaiser");
    }

    try {
      await react?.("🔎");
      await reply(`🔎 Buscando imágenes de *${query}*...`);

      const images = await searchPinterest(query);

      if (!images.length) {
        await reply(
          "❌ No encontré imágenes de Pinterest indexadas en Bing.\n" +
          "La búsqueda respondió, pero no se extrajeron resultados."
        );
        await react?.("❌");
        return;
      }

      await reply(
        `✅ Encontré *${images.length} imágenes*.\n\n` +
        images.map((url, i) => `${i + 1}. ${url}`).join("\n")
      );

      if (images.length >= 2) {
        try {
          await sendAlbumMessage(
            sock,
            from,
            images.map(url => ({ url })),
            {
              quoted: msg,
              caption: `Pinterest: ${query}`
            }
          );
        } catch (error) {
          await reply(
            `⚠️ Falló el álbum: ${error.message}\nEnviando individualmente...`
          );

          for (const url of images) {
            await sock.sendMessage(
              from,
              { image: { url } },
              { quoted: msg }
            );
            await delay(700);
          }
        }
      } else {
        await sock.sendMessage(
          from,
          {
            image: { url: images[0] },
            caption: `Pinterest: ${query}`
          },
          { quoted: msg }
        );
      }

      await react?.("✅");

    } catch (error) {
      console.error("PRUEBA PINTEREST:", error);

      await reply(
        `❌ Error en el scraper.\n\n` +
        `HTTP: ${error.response?.status || "N/A"}\n` +
        `Detalle: ${error.message}`
      );

      await react?.("❌");
    }
  }
};
