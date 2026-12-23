
import {
  generateWAMessageFromContent,
  generateWAMessage,
  delay
} from "@whiskeysockets/baileys";

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const RELATED_HASH =
  "22d4b5f01f07c1be71875fc3555a98a630cb701ea7090b818d4dc456325515e6";

const LD_RE =
  /<script[^>]+type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/g;

const PIN_ID_RE = /\/pin\/(\d+)/;

function decodeHTML(s) {
  return String(s || "")
    .replace(/&quot;/g, '"')
    .replace(/&#34;/g, '"')
    .replace(/&amp;/g, "&")
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">");
}

function cookiesFrom(res) {
  const raw = res.headers.getSetCookie?.() || [];
  return raw.map(c => c.split(";")[0]).join("; ");
}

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

function parseRelated(payload) {
  const edges =
    payload?.data?.v3RelatedPinsForPinSeoQuery?.data
      ?.connection?.edges || [];

  return edges
    .map(e =>
      e?.node?.images_orig?.url ||
      e?.node?.images_736x?.url
    )
    .filter(Boolean);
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
    cookies: cookiesFrom(res),
    finalUrl: res.url
  };
}

async function getRelated(finalUrl, cookies, count) {
  const id = finalUrl.match(PIN_ID_RE)?.[1];

  if (!id) return [];

  const host = new URL(finalUrl).origin;
  const csrf = cookies.match(/csrftoken=([^;]+)/)?.[1] || "";

  const res = await fetch(`${host}/_/graphql/`, {
    method: "POST",
    headers: {
      "User-Agent": UA,
      Accept: "application/json",
      "Content-Type": "application/json",
      "X-Requested-With": "XMLHttpRequest",
      "X-CSRFToken": csrf,
      "X-Pinterest-Source-Url": `/pin/${id}/`,
      "X-Pinterest-GraphQL-Name":
        "GatedCloseupRelatedPinsFeedQuery",
      "X-Pinterest-PWS-Handler": "www/pin/[id].js",
      Origin: host,
      Referer: finalUrl,
      Cookie: cookies
    },
    body: JSON.stringify({
      queryHash: RELATED_HASH,
      variables: {
        pinId: id,
        count: 25
      }
    })
  });

  if (!res.ok) return [];

  return parseRelated(await res.json()).slice(0, count);
}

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
    Accept:
      "image/avif,image/webp,image/apng,image/*,*/*;q=0.8"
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

      if (buffer.length > 1000) {
        return buffer;
      }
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
    throw new Error(`Página Pinterest HTTP ${page.status}`);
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
          Accept:
            "application/json, text/javascript, */*; q=0.01",
          "X-Requested-With": "XMLHttpRequest",
          "X-CSRFToken": csrf,
          "X-Pinterest-Source-Url": sourceUrl,
          "X-Pinterest-PWS-Handler":
            "www/search/[scope].js",
          "X-Pinterest-AppState": "active",
          Referer: host + sourceUrl,
          Cookie: cookies
        }
      }
    );

    if (res.ok) {
      const json = await res.json();
      results =
        json?.resource_response?.data?.results || [];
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

  return {
    urls: [...found],
    total: found.size
  };
}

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
    {
      messageId: album.key.id
    }
  );

  for (let i = 0; i < buffers.length; i++) {
    const img = await generateWAMessage(
      album.key.remoteJid,
      {
        image: buffers[i],
        ...(i === 0 ? { caption: caption || "" } : {})
      },
      {
        upload: sock.waUploadToServer
      }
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
      {
        messageId: img.key.id
      }
    );

    await delay(500);
  }
}

export default {
  name: ["pin", "pinterest"],
  description: "Pinterest: links y búsqueda por tags",
  category: "search",
  ownerOnly: true,

  async run({ sock, from, msg, text, reply, react }) {
    const raw = String(text || "").trim();

    if (!raw) {
      return reply(
        "*Uso:*\n" +
        "• .pin kaiser blue lock\n" +
        "• .pinterest kaiser blue lock\n" +
        "• .pin https://www.pinterest.com/pin/...\n" +
        "• .pinterest https://pin.it/..."
      );
    }

    try {
      await react?.("🔎");

      const link = raw
        .split(/\s+/)
        .find(a => /pinterest\.|pin\.it/i.test(a));

      if (link) {
        const n = Math.min(
          Math.max(
            parseInt(
              raw.split(/\s+/).find(a => /^\d+$/.test(a)) ||
              "0",
              10
            ),
            0
          ),
          5
        );

        const { info, cookies, finalUrl } =
          await getPin(link);

        if (!info.image) {
          await react?.("❌");
          return reply(
            "❌ No encontré la imagen (¿pin privado o video?)."
          );
        }

        const buffer = await getImage(info.image);

        if (!buffer) {
          await react?.("❌");
          return reply("❌ No pude descargar la imagen del pin.");
        }

        const caption =
          `📌 *${info.title || "Sin título"}*\n` +
          (info.author ? `👤 ${info.author}\n` : "") +
          (info.date ? `📅 ${info.date.slice(0, 10)}` : "");

        await sock.sendMessage(
          from,
          {
            image: buffer,
            caption
          },
          {
            quoted: msg
          }
        );

        if (n > 0) {
          const rel = await getRelated(
            finalUrl,
            cookies,
            n
          );

          if (!rel.length) {
            await reply(
              "⚠️ No pude traer relacionados."
            );
          }

          for (const url of rel) {
            const image = await getImage(url);

            if (!image) continue;

            await sock.sendMessage(
              from,
              {
                image
              },
              {
                quoted: msg
              }
            );

            await delay(1200);
          }
        }

        await react?.("✅");
        return;
      }

      const limit = 10;

      const query = raw
        .replace(/,/g, " ")
        .replace(/\s+/g, " ")
        .trim();

      if (!query) {
        return reply(
          "Escribe al menos un tag. Ej: .pin kaiser"
        );
      }

      await reply(
        `🔎 Buscando *${query}*...\nObjetivo: ${limit} imágenes`
      );

      const result = await searchPinterest(
        query,
        limit
      );

      if (!result.urls.length) {
        await react?.("❌");

        return reply(
          "❌ Pinterest no devolvió resultados.\n" +
          "Puede estar solicitando login o captcha."
        );
      }

      const images = [];
      let checked = 0;

      for (const url of result.urls) {
        if (images.length >= limit) break;

        checked++;

        const buffer = await getImage(url);

        if (!buffer) {
          console.log("PIN 403/FAIL:", url);
          continue;
        }

        images.push(buffer);

        console.log(
          `PIN OK: ${images.length}/${limit}`
        );
      }

      if (!images.length) {
        await react?.("❌");

        return reply(
          "❌ Ninguna imagen pudo descargarse.\n" +
          `URLs encontradas: ${result.total}`
        );
      }

      await reply(
        `📥 Descarga completada: ${images.length}/${limit}\n` +
        `🔎 URLs encontradas: ${result.total}\n` +
        `🧪 URLs comprobadas: ${checked}`
      );

      if (images.length >= 2) {
        try {
          await sendAlbum(sock, from, images, {
            quoted: msg,
            caption: `📌 Pinterest: ${query}\n🖼️ ${images.length} imágenes`
          });
        } catch (error) {
          console.error("ALBUM ERROR:", error);

          await reply(
            `⚠️ Falló el álbum: ${error.message}\nEnviando individualmente...`
          );

          for (let i = 0; i < images.length; i++) {
            await sock.sendMessage(
              from,
              {
                image: images[i],
                ...(i === 0
                  ? {
                      caption: `📌 Pinterest: ${query}`
                    }
                  : {})
              },
              {
                quoted: msg
              }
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
          {
            quoted: msg
          }
        );
      }

      await react?.("✅");

    } catch (error) {
      console.error("PINTEREST:", error);

      await reply(
        `❌ Error en el scraper.\n\nDetalle: ${error.message}`
      );

      await react?.("❌");
    }
  }
};
