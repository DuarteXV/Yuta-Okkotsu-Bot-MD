import {
  generateWAMessageFromContent,
  generateWAMessage,
  delay
} from "@whiskeysockets/baileys";

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

// Hash de la query de relacionados (de la captura). Si Pinterest lo cambia,
// los relacionados dejan de salir pero lo demás sigue funcionando.
const RELATED_HASH =
  "22d4b5f01f07c1be71875fc3555a98a630cb701ea7090b818d4dc456325515e6";

const LD_RE = /<script[^>]+type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/g;
const PIN_ID_RE = /\/pin\/(\d+)/;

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
  return raw.map((c) => c.split(";")[0]).join("; ");
}

/* ───────────── MODO LINK (pin directo) ───────────── */

function parsePinHtml(html) {
  const info = { title: null, author: null, image: null, date: null };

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

  const og = html.match(/<meta[^>]+property="og:image"[^>]+content="([^"]+)"/);
  if (og) info.image = decodeHTML(og[1]).replace("/736x/", "/originals/");
  const ot = html.match(/<meta[^>]+property="og:title"[^>]+content="([^"]+)"/);
  if (ot) info.title = decodeHTML(ot[1]);
  return info;
}

function parseRelated(payload) {
  const edges =
    payload?.data?.v3RelatedPinsForPinSeoQuery?.data?.connection?.edges || [];
  return edges
    .map((e) => e?.node?.images_orig?.url || e?.node?.images_736x?.url)
    .filter(Boolean);
}

async function getPin(url) {
  const res = await fetch(url, {
    headers: { "User-Agent": UA, "Accept-Language": "es-419,es;q=0.9" },
    redirect: "follow"
  });
  if (!res.ok) throw new Error(`Pinterest respondió ${res.status}`);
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
      "X-Pinterest-GraphQL-Name": "GatedCloseupRelatedPinsFeedQuery",
      "X-Pinterest-PWS-Handler": "www/pin/[id].js",
      Origin: host,
      Referer: finalUrl,
      Cookie: cookies
    },
    body: JSON.stringify({
      queryHash: RELATED_HASH,
      variables: { pinId: id, count: 25 }
    })
  });
  if (!res.ok) return [];
  return parseRelated(await res.json()).slice(0, count);
}

async function getImage(url) {
  let res = await fetch(url, { headers: { "User-Agent": UA } });
  if (res.status === 404 && url.includes("/originals/")) {
    res = await fetch(url.replace("/originals/", "/736x/"), {
      headers: { "User-Agent": UA }
    });
  }
  if (!res.ok) throw new Error(`Imagen HTTP ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

/* ───────────── MODO TAGS (búsqueda en Pinterest) ───────────── */

function toThumb(url) {
  // 736x casi nunca da 404; originals a veces sí
  return url.replace(/\/(?:originals|236x|474x|564x)\//, "/736x/");
}

async function searchPinterest(query, limit) {
  const host = "https://www.pinterest.com";
  const sourceUrl = `/search/pins/?q=${encodeURIComponent(query)}&rs=typed`;

  // 1) Cargar la página de búsqueda (da cookies/csrf y sirve de respaldo)
  const page = await fetch(host + sourceUrl, {
    headers: { "User-Agent": UA, "Accept-Language": "es-419,es;q=0.9" },
    redirect: "follow"
  });
  const cookies = cookiesFrom(page);
  const html = await page.text();
  const csrf = cookies.match(/csrftoken=([^;]+)/)?.[1] || "";

  // 2) Endpoint interno de búsqueda
  try {
    const data = JSON.stringify({
      options: {
        query,
        scope: "pins",
        page_size: Math.max(limit, 10),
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

    const res = await fetch(`${host}/resource/BaseSearchResource/get/?${qs}`, {
      headers: {
        "User-Agent": UA,
        Accept: "application/json, text/javascript, */*, q=0.01",
        "X-Requested-With": "XMLHttpRequest",
        "X-CSRFToken": csrf,
        "X-Pinterest-Source-Url": sourceUrl,
        "X-Pinterest-PWS-Handler": "www/search/[scope].js",
        "X-Pinterest-AppState": "active",
        Referer: host + sourceUrl,
        Cookie: cookies
      }
    });

    if (res.ok) {
      const json = await res.json();
      const results = json?.resource_response?.data?.results || [];
      const urls = results
        .map((r) => r?.images?.orig?.url || r?.images?.["736x"]?.url)
        .filter(Boolean)
        .map(toThumb);
      const unique = [...new Set(urls)];
      if (unique.length) return unique.slice(0, limit);
    }
  } catch {}

  // 3) Respaldo: sacar imágenes del HTML de la búsqueda
  const found = new Map();
  const re =
    /https:\/\/i\.pinimg\.com\/(?:originals|\d+x)\/[0-9a-f]{2}\/[0-9a-f]{2}\/[0-9a-f]{2}\/([0-9a-f]{32})\.(?:jpg|jpeg|png|webp)/gi;
  for (const m of html.replace(/\\u002F/g, "/").matchAll(re)) {
    if (!found.has(m[1])) found.set(m[1], toThumb(m[0]));
  }
  return [...found.values()].slice(0, limit);
}

async function sendAlbum(sock, jid, urls, { quoted, caption }) {
  const album = generateWAMessageFromContent(
    jid,
    {
      messageContextInfo: {},
      albumMessage: { expectedImageCount: urls.length }
    },
    quoted ? { quoted } : {}
  );

  await sock.relayMessage(album.key.remoteJid, album.message, {
    messageId: album.key.id
  });

  for (let i = 0; i < urls.length; i++) {
    const img = await generateWAMessage(
      album.key.remoteJid,
      {
        image: { url: urls[i] },
        ...(i === 0 ? { caption: caption || "" } : {})
      },
      { upload: sock.waUploadToServer }
    );

    img.message.messageContextInfo = {
      messageAssociation: { associationType: 1, parentMessageKey: album.key }
    };

    await sock.relayMessage(img.key.remoteJid, img.message, {
      messageId: img.key.id
    });
    await delay(500);
  }
}

/* ───────────── COMANDO ───────────── */

export default {
  name: ["prueba"],
  description: "Pinterest: link de pin o búsqueda por tags",
  category: "search",
  ownerOnly: true,

  async run({ sock, from, msg, text, reply, react }) {
    const raw = String(text || "").trim();

    if (!raw) {
      return reply(
        "*Uso:*\n" +
          "• .prueba <link del pin> [relacionados 0-5]\n" +
          "• .prueba kaiser blue lock\n" +
          "• .prueba kaiser, blue lock x6  (sin x manda 10, máx 10)"
      );
    }

    try {
      await react?.("🔎");

      const link = raw.split(/\s+/).find((a) => /pinterest\.|pin\.it/i.test(a));

      /* ── Modo link ── */
      if (link) {
        const n = Math.min(
          Math.max(
            parseInt(raw.split(/\s+/).find((a) => /^\d+$/.test(a)) || "0", 10),
            0
          ),
          5
        );

        const { info, cookies, finalUrl } = await getPin(link);

        if (!info.image) {
          await react?.("❌");
          return reply("❌ No encontré la imagen (¿pin privado o es un video?).");
        }

        const caption =
          `📌 *${info.title || "Sin título"}*\n` +
          (info.author ? `👤 ${info.author}\n` : "") +
          (info.date ? `📅 ${info.date.slice(0, 10)}` : "");

        await sock.sendMessage(
          from,
          { image: await getImage(info.image), caption },
          { quoted: msg }
        );

        if (n > 0) {
          const rel = await getRelated(finalUrl, cookies, n);
          if (!rel.length) {
            await reply(
              "⚠️ No pude traer relacionados (puede que Pinterest cambió el hash)."
            );
          }
          for (const r of rel) {
            await sock.sendMessage(
              from,
              { image: await getImage(r) },
              { quoted: msg }
            );
            await delay(1200);
          }
        }

        await react?.("✅");
        return;
      }

      /* ── Modo tags ── */
      const countMatch = raw.match(/\bx(\d{1,2})\b/i);
      const limit = Math.min(
        Math.max(parseInt(countMatch?.[1] || "10", 10), 1),
        10
      );
      const query = raw
        .replace(/\bx\d{1,2}\b/i, "")
        .replace(/,/g, " ")
        .replace(/\s+/g, " ")
        .trim();

      if (!query) return reply("Escribe al menos un tag. Ej: .prueba kaiser");

      await reply(`🔎 Buscando *${query}* (${limit} imágenes)...`);

      const images = await searchPinterest(query, limit);

      if (!images.length) {
        await react?.("❌");
        return reply(
          "❌ Pinterest no devolvió resultados (puede estar pidiendo login o captcha).\n" +
            "Prueba con menos palabras."
        );
      }

      if (images.length >= 2) {
        try {
          await sendAlbum(sock, from, images, {
            quoted: msg,
            caption: `Pinterest: ${query}`
          });
        } catch (error) {
          await reply(
            `⚠️ Falló el álbum: ${error.message}\nEnviando individualmente...`
          );
          for (const url of images) {
            await sock.sendMessage(from, { image: { url } }, { quoted: msg });
            await delay(700);
          }
        }
      } else {
        await sock.sendMessage(
          from,
          { image: { url: images[0] }, caption: `Pinterest: ${query}` },
          { quoted: msg }
        );
      }

      await react?.("✅");
    } catch (error) {
      console.error("PRUEBA PINTEREST:", error);
      await reply(`❌ Error en el scraper.\n\nDetalle: ${error.message}`);
      await react?.("❌");
    }
  }
};