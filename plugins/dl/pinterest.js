
import {
  generateWAMessageFromContent,
  generateWAMessage,
  delay
} from "@whiskeysockets/baileys";

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const LD_RE =
  /<script[^>]+type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/g;

function decodeHTML(s) {
  return String(s || "")
    .replace(/&quot;/g, '"')
    .replace(/&#34;/g, '"')
    .replace(/&amp;/g, "&")
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">");
}

function cookiesFrom(res) {
  const raw = res.headers.getSetCookie?.() || [];
  return raw.map(c => c.split(";")[0]).join("; ");
}

/* ───────── PIN DIRECTO ───────── */

function parsePinHtml(html) {
  const info = {
    title: null,
    author: null,
    image: null,
    date: null
  };

  for (const m of html.matchAll(LD_RE)) {
    let data;

    try {
      data = JSON.parse(m[1]);
    } catch {
      continue;
    }

    for (const it of Array.isArray(data) ? data : [data]) {
      if (it && it["@type"] === "SocialMediaPosting") {
        const a = it.author || {};

        return {
          title: it.headline || null,
          author: a.alternateName || a.name || null,
          image: it.image || null,
          date: it.datePublished || null
        };
      }
    }
  }

  const og = html.match(
    /<meta[^>]+property="og:image"[^>]+content="([^"]+)"/
  );

  if (og) {
    info.image = decodeHTML(og[1]).replace(
      "/736x/",
      "/originals/"
    );
  }

  const ot = html.match(
    /<meta[^>]+property="og:title"[^>]+content="([^"]+)"/
  );

  if (ot) info.title = decodeHTML(ot[1]);

  return info;
}

async function getPin(url) {
  const res = await fetch(url, {
    headers: {
      "User-Agent": UA,
      "Accept-Language": "es-419,es;q=0.9"
    },
    redirect: "follow"
  });

  if (!res.ok) {
    throw new Error(`Pinterest respondió ${res.status}`);
  }

  const html = await res.text();

  return {
    info: parsePinHtml(html),
    finalUrl: res.url
  };
}

/* ───────── DESCARGA ───────── */

function imageVariants(url) {
  const variants = [
    url,
    url.replace("/736x/", "/474x/"),
    url.replace("/736x/", "/originals/"),
    url.replace("/736x/", "/236x/"),
    url.replace("/originals/", "/736x/"),
    url.replace("/474x/", "/736x/")
  ];

  return [...new Set(variants)];
}

async function getImage(url) {
  const headers = {
    "User-Agent": UA,
    Referer: "https://www.pinterest.com/",
    Accept: "image/avif,image/webp,image/apng,image/*,*/*;q=0.8"
  };

  for (const variant of imageVariants(url)) {
    try {
      const res = await fetch(variant, {
        headers,
        redirect: "follow"
      });

      if (!res.ok) continue;

      const type = res.headers.get("content-type") || "";

      if (!type.startsWith("image/")) continue;

      const buffer = Buffer.from(await res.arrayBuffer());

      if (buffer.length > 1000) return buffer;
    } catch {}
  }

  return null;
}

function toThumb(url) {
  return url.replace(
    /\/(?:originals|236x|474x|564x)\//,
    "/736x/"
  );
}

/* ───────── BÚSQUEDA ───────── */

async function searchPinterest(query, limit = 10) {
  const host = "https://www.pinterest.com";

  const sourceUrl =
    `/search/pins/?q=${encodeURIComponent(query)}&rs=typed`;

  const page = await fetch(host + sourceUrl, {
    headers: {
      "User-Agent": UA,
      "Accept-Language": "es-419,es;q=0.9"
    },
    redirect: "follow"
  });

  if (!page.ok) {
    throw new Error(`Pinterest HTTP ${page.status}`);
  }

  const cookies = cookiesFrom(page);
  const html = await page.text();
  const csrf = cookies.match(/csrftoken=([^;]+)/)?.[1] || "";

  const data = JSON.stringify({
    options: {
      query,
      scope: "pins",
      page_size: Math.max(limit * 5, 50),
      bookmarks: [],
      rs: "typed"
    },
    context: {}
  });

  const qs = new URLSearchParams({
    source_url: sourceUrl,
    data,
    _: String(Date.now())
  });

  let results = [];

  try {
    const res = await fetch(
      `${host}/resource/BaseSearchResource/get/?${qs}`,
      {
        headers: {
          "User-Agent": UA,
          Accept: "application/json, text/javascript, */*; q=0.01",
          "X-Requested-With": "XMLHttpRequest",
          "X-CSRFToken": csrf,
          "X-Pinterest-Source-Url": sourceUrl,
          "X-Pinterest-PWS-Handler": "www/search/[scope].js",
          "X-Pinterest-AppState": "active",
          Referer: host + sourceUrl,
          Cookie: cookies
        }
      }
    );

    if (res.ok) {
      const json = await res.json();
      results = json?.resource_response?.data?.results || [];
    }
  } catch (error) {
    console.error("PINTEREST SEARCH:", error.message);
  }

  const found = new Set();

  for (const item of results) {
    const url =
      item?.images?.orig?.url ||
      item?.images?.["736x"]?.url;

    if (url) found.add(toThumb(url));
  }

  const regex =
    /https:\/\/i\.pinimg\.com\/(?:originals|\d+x)\/[0-9a-f]{2}\/[0-9a-f]{2}\/[0-9a-f]{2}\/([0-9a-f]{32})\.(?:jpg|jpeg|png|webp)/gi;

  for (const match of html
    .replace(/\\u002F/g, "/")
    .matchAll(regex)) {
    found.add(toThumb(match[0]));
  }

  return [...found].slice(0, limit);
}

/* ───────── ÁLBUM ───────── */

async function sendAlbum(sock, jid, buffers, { quoted, caption }) {
  const album = generateWAMessageFromContent(
    jid,
    {
      messageContextInfo: {},
      albumMessage: {
        expectedImageCount: buffers.length
      }
    },
    quoted ? { quoted } : {}
  );

  await sock.relayMessage(
    album.key.remoteJid,
    album.message,
    { messageId: album.key.id }
  );

  for (let i = 0; i < buffers.length; i++) {
    const img = await generateWAMessage(
      album.key.remoteJid,
      {
        image: buffers[i],
        ...(i === 0 ? { caption: caption || "" } : {})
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

/* ───────── COMANDO PIN ───────── */

export default {
  name: ["pin"],
  description: "Busca y descarga imágenes de Pinterest",
  category: "search",
  ownerOnly: true,

  async run({ sock, from, msg, text, args, reply, react }) {
    const raw = String(text || args?.join(" ") || "").trim();

    if (!raw) {
      return reply(
        "*Uso:*\n" +
        "• .pin tag\n" +
        "• .pin url\n\n" +
        "*Ejemplos:*\n" +
        "• .pin kaiser blue lock\n" +
        "• .pin https://pin.it/xxxxx"
      );
    }

    try {
      await react?.("🔎");

      const link = raw.match(
        /https?:\/\/(?:www\.)?(?:pinterest\.[a-z.]+\/[^\s]+|pin\.it\/[^\s]+)/i
      )?.[0];

      /* ───────── MODO URL ───────── */

      if (link) {
        const { info } = await getPin(link);

        if (!info.image) {
          await react?.("❌");
          return reply(
            "❌ No encontré la imagen. El pin podría ser privado o un video."
          );
        }

        const buffer = await getImage(info.image);

        if (!buffer) {
          await react?.("❌");
          return reply("❌ No pude descargar la imagen.");
        }

        await sock.sendMessage(
          from,
          {
            image: buffer,
            caption:
              `📌 *${info.title || "Sin título"}*\n` +
              (info.author ? `👤 ${info.author}\n` : "") +
              (info.date ? `📅 ${info.date.slice(0, 10)}` : "")
          },
          { quoted: msg }
        );

        await react?.("✅");
        return;
      }

      /* ───────── MODO TAG ───────── */

      const query = raw
        .replace(/,/g, " ")
        .replace(/\s+/g, " ")
        .trim();

      await reply(`🔎 Buscando *${query}* en Pinterest...`);

      const urls = await searchPinterest(query, 10);

      if (!urls.length) {
        await react?.("❌");
        return reply(
          "❌ Pinterest no devolvió resultados. Puede estar solicitando login o captcha."
        );
      }

      const images = [];
      let checked = 0;

      for (const url of urls) {
        if (images.length >= 10) break;

        checked++;

        const buffer = await getImage(url);

        if (!buffer) {
          console.log("PIN FAIL:", url);
          continue;
        }

        images.push(buffer);
      }

      if (!images.length) {
        await react?.("❌");
        return reply("❌ No pude descargar ninguna imagen.");
      }

      await reply(
        `📥 Descarga completada: ${images.length}/10 imágenes.`
      );

      if (images.length >= 2) {
        try {
          await sendAlbum(sock, from, images, {
            quoted: msg,
            caption: `📌 Pinterest: ${query}\n🖼️ ${images.length} imágenes`
          });
        } catch (error) {
          console.error("ALBUM ERROR:", error);

          for (let i = 0; i < images.length; i++) {
            await sock.sendMessage(
              from,
              {
                image: images[i],
                ...(i === 0
                  ? { caption: `📌 Pinterest: ${query}` }
                  : {})
              },
              { quoted: msg }
            );

            await delay(700);
          }
        }
      } else {
        await sock.sendMessage(
          from,
          {
            image: images[0],
            caption: `📌 Pinterest: ${query}`
          },
          { quoted: msg }
        );
      }

      await react?.("✅");

    } catch (error) {
      console.error("PIN:", error);

      await react?.("❌");

      await reply(
        `❌ Error en Pinterest.\n\nDetalle: ${error.message}`
      );
    }
  }
};
