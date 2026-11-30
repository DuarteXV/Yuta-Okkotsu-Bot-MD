
import { delay } from "@whiskeysockets/baileys";

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const HOST = "https://www.pinterest.com";

function cookiesFrom(res) {
  return (res.headers.getSetCookie?.() || [])
    .map(c => c.split(";")[0])
    .join("; ");
}

function decodeHTML(s) {
  return String(s || "")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

function unique(arr) {
  return [...new Set(arr.filter(Boolean))];
}

/* ───────── EXTRAER VIDEOS ───────── */

function extractVideos(data) {
  const found = new Set();
  const seen = new Set();

  function walk(value, depth = 0) {
    if (!value || depth > 20) return;

    if (typeof value === "string") {
      const url = decodeHTML(value).replace(/\\u002F/g, "/");

      if (
        /^https?:\/\//i.test(url) &&
        (
          /\.mp4(?:[?#]|$)/i.test(url) ||
          /\.m3u8(?:[?#]|$)/i.test(url)
        )
      ) {
        found.add(url);
      }

      return;
    }

    if (typeof value !== "object" || seen.has(value)) return;

    seen.add(value);

    if (Array.isArray(value)) {
      for (const item of value) walk(item, depth + 1);
      return;
    }

    for (const [key, item] of Object.entries(value)) {
      if (
        /video|videos|video_list|video_url|video_src|playback/i.test(key)
      ) {
        walk(item, depth + 1);
      } else if (typeof item === "object") {
        walk(item, depth + 1);
      }
    }
  }

  walk(data);

  return [...found];
}

/* ───────── BÚSQUEDA ───────── */

async function searchVideos(query, limit = 10) {
  const sourceUrl =
    `/search/pins/?q=${encodeURIComponent(query)}&rs=typed`;

  const page = await fetch(HOST + sourceUrl, {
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
  const csrf =
    cookies.match(/csrftoken=([^;]+)/)?.[1] || "";

  let json = null;
  let results = [];

  try {
    const params = new URLSearchParams({
      source_url: sourceUrl,
      data: JSON.stringify({
        options: {
          query,
          scope: "pins",
          page_size: Math.max(limit * 5, 50),
          bookmarks: [],
          rs: "typed"
        },
        context: {}
      }),
      _: String(Date.now())
    });

    const res = await fetch(
      `${HOST}/resource/BaseSearchResource/get/?${params}`,
      {
        headers: {
          "User-Agent": UA,
          Accept: "application/json, text/javascript, */*; q=0.01",
          "X-Requested-With": "XMLHttpRequest",
          "X-CSRFToken": csrf,
          "X-Pinterest-Source-Url": sourceUrl,
          "X-Pinterest-PWS-Handler": "www/search/[scope].js",
          "X-Pinterest-AppState": "active",
          Referer: HOST + sourceUrl,
          Cookie: cookies
        }
      }
    );

    if (res.ok) {
      json = await res.json();

      results =
        json?.resource_response?.data?.results || [];
    }
  } catch (e) {
    console.error("PINTEREST SEARCH:", e.message);
  }

  const pins = [];
  const rawVideos = [];

  for (const pin of results) {
    const pinId = pin?.id || null;

    const videos = extractVideos(pin);

    if (videos.length) {
      for (const url of videos) {
        rawVideos.push({
          pinId,
          url
        });
      }
    }

    if (pinId) {
      pins.push({
        id: pinId,
        title: pin?.title || null,
        description: pin?.description || null,
        link: `https://www.pinterest.com/pin/${pinId}/`,
        videos
      });
    }
  }

  // Respaldo: inspección del HTML
  const htmlVideos =
    html.match(/https?:\\?\/\\?\/[^"'\\\s<>]+?\.(?:mp4|m3u8)(?:\?[^"'\\\s<>]*)?/gi) || [];

  for (const url of htmlVideos) {
    rawVideos.push({
      pinId: null,
      url: decodeHTML(url).replace(/\\\//g, "/")
    });
  }

  const uniqueVideos = unique(
    rawVideos.map(item => item.url)
  );

  return {
    query,
    pins,
    videos: uniqueVideos,
    totalPins: results.length,
    totalVideos: uniqueVideos.length,
    json
  };
}

/* ───────── DESCARGAR MP4 ───────── */

async function downloadVideo(url) {
  if (!/\.mp4(?:[?#]|$)/i.test(url)) {
    return null;
  }

  const res = await fetch(url, {
    headers: {
      "User-Agent": UA,
      Referer: "https://www.pinterest.com/",
      Accept: "video/mp4,video/*,*/*"
    },
    redirect: "follow"
  });

  if (!res.ok) {
    throw new Error(`Video HTTP ${res.status}`);
  }

  const type = res.headers.get("content-type") || "";

  if (
    !type.includes("video/") &&
    !type.includes("application/octet-stream")
  ) {
    throw new Error(`Formato no válido: ${type}`);
  }

  const buffer = Buffer.from(await res.arrayBuffer());

  if (buffer.length < 10000) {
    throw new Error("Video demasiado pequeño");
  }

  return buffer;
}

/* ───────── COMANDO ───────── */

export default {
  name: ["prueba1"],
  description: "Buscador y descargador de videos Pinterest",
  category: "search",
  ownerOnly: true,

  async run({ sock, from, msg, text, reply, react }) {
    const raw = String(text || "").trim();

    if (!raw) {
      return reply(
        "*PINTEREST VIDEO SCRAPER*\n\n" +
        "• .prueba1 kaiser\n" +
        "• .prueba1 kaiser x5\n" +
        "• .prueba1 kaiser json\n"
      );
    }

    try {
      await react?.("🔎");

      const jsonMode = /\bjson\b/i.test(raw);

      const countMatch = raw.match(/\bx(\d{1,2})\b/i);

      const limit = Math.min(
        Math.max(Number(countMatch?.[1] || 10), 1),
        10
      );

      const query = raw
        .replace(/\bx\d{1,2}\b/i, "")
        .replace(/\bjson\b/gi, "")
        .replace(/,/g, " ")
        .replace(/\s+/g, " ")
        .trim();

      if (!query) {
        return reply("Escribe un término de búsqueda.");
      }

      await reply(
        `🎬 Buscando videos de *${query}*...`
      );

      const result = await searchVideos(query, limit);

      // MODO JSON
      if (jsonMode) {
        const output = {
          query: result.query,
          totalPins: result.totalPins,
          totalVideos: result.totalVideos,
          videos: result.videos,
          pins: result.pins,
          pinterest_response: result.json
        };

        return reply(
          "```json\n" +
          JSON.stringify(output, null, 2).slice(0, 15000) +
          "\n```"
        );
      }

      if (!result.videos.length) {
        await react?.("❌");

        return reply(
          "❌ No encontré URLs de video.\n\n" +
          `Pins encontrados: ${result.totalPins}\n` +
          "Prueba con otros términos o utiliza .prueba1 " +
          query + " json para inspeccionar."
        );
      }

      let sent = 0;
      let checked = 0;

      for (const url of result.videos) {
        if (sent >= limit) break;

        checked++;

        try {
          const buffer = await downloadVideo(url);

          if (!buffer) {
            console.log("VIDEO OMITIDO:", url);
            continue;
          }

          await sock.sendMessage(
            from,
            {
              video: buffer,
              mimetype: "video/mp4",
              caption: sent === 0
                ? `🎬 Pinterest: ${query}\n📹 ${sent + 1}/${limit}`
                : ""
            },
            {
              quoted: msg
            }
          );

          sent++;

          await delay(1200);

        } catch (error) {
          console.log(
            "VIDEO ERROR:",
            error.message,
            url
          );
        }
      }

      if (!sent) {
        await react?.("❌");

        return reply(
          "❌ Encontré URLs, pero no pude descargar MP4.\n" +
          `URLs encontradas: ${result.totalVideos}\n` +
          `Comprobadas: ${checked}\n\n` +
          "Puede que los videos necesiten una URL directa " +
          "o que Pinterest entregue HLS."
        );
      }

      await reply(
        `✅ Proceso terminado.\n\n` +
        `🎬 Videos enviados: ${sent}\n` +
        `🔎 URLs encontradas: ${result.totalVideos}\n` +
        `🧪 URLs comprobadas: ${checked}`
      );

      await react?.("✅");

    } catch (error) {
      console.error("PRUEBA1 PINTEREST:", error);

      await reply(
        `❌ Error:\n${error.message}`
      );

      await react?.("❌");
    }
  }
};
