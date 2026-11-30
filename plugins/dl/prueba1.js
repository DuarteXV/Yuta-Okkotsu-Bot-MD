
import { delay } from '@whiskeysockets/baileys'

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

const HOST = 'https://www.pinterest.com'

function cookiesFrom(res) {
  const raw = res.headers.getSetCookie?.() || []
  return raw.map(c => c.split(';')[0]).join('; ')
}

function cleanText(value) {
  return String(value || '')
    .replace(/\\u002F/gi, '/')
    .replace(/\\\//g, '/')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/\\u003D/gi, '=')
    .replace(/\\u0026/gi, '&')
}

function normalizeUrl(url) {
  return cleanText(url)
    .replace(/^["']|["']$/g, '')
    .replace(/\\u003F/gi, '?')
}

function isVideoUrl(url) {
  return /^https?:\/\//i.test(url) &&
    (
      /\.mp4(?:[?#]|$)/i.test(url) ||
      /\.m3u8(?:[?#]|$)/i.test(url) ||
      /\/videos?\//i.test(url)
    )
}

function extractVideoUrlsFromText(text) {
  const found = new Set()
  const source = cleanText(text)

  const regex =
    /https?:\\?\/\\?\/[^"'\\\s<>]+/gi

  for (const match of source.matchAll(regex)) {
    let url = normalizeUrl(match[0])
    url = url.replace(/[),;]+$/g, '')

    if (isVideoUrl(url)) {
      found.add(url)
    }
  }

  return [...found]
}

function inspectObject(obj, debug = {}, found = new Set(), path = '', depth = 0) {
  if (!obj || typeof obj !== 'object' || depth > 12) {
    return { found, debug }
  }

  for (const [key, value] of Object.entries(obj)) {
    const current = path ? `${path}.${key}` : key
    const videoField = /video|media|story|playback|hls|stream|source/i.test(key)

    if (videoField) {
      if (typeof value === 'string') {
        debug[current] = value.slice(0, 1200)

        if (isVideoUrl(value)) {
          found.add(normalizeUrl(value))
        }
      } else {
        try {
          debug[current] = JSON.stringify(value).slice(0, 1800)
        } catch {}
      }
    }

    if (typeof value === 'string') {
      if (isVideoUrl(value)) {
        found.add(normalizeUrl(value))
      }
    } else if (value && typeof value === 'object') {
      inspectObject(value, debug, found, current, depth + 1)
    }
  }

  return { found, debug }
}

function parseVideoData(html, pins = []) {
  const videos = new Set()
  const debug = []

  // Buscar URLs directamente en el HTML
  for (const url of extractVideoUrlsFromText(html)) {
    videos.add(url)
  }

  // Revisar los pines devueltos por Pinterest
  for (const pin of pins) {
    const fields = {}
    const result = inspectObject(pin, fields)

    for (const url of result.found) {
      videos.add(url)
    }

    debug.push({
      id: pin.id || null,
      title: pin.title || null,
      videoFields: fields
    })
  }

  // Inspeccionar scripts que contengan JSON
  const scripts =
    html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/gi)

  for (const match of scripts) {
    const content = match[1]

    if (!content || content.length < 20) continue

    for (const url of extractVideoUrlsFromText(content)) {
      videos.add(url)
    }

    try {
      const parsed = JSON.parse(content)
      const result = inspectObject(parsed)

      for (const url of result.found) {
        videos.add(url)
      }
    } catch {}
  }

  return {
    videos: [...videos],
    debug
  }
}

async function searchPinterestVideos(query, limit = 10) {
  const sourceUrl =
    `/search/pins/?q=${encodeURIComponent(query)}&rs=typed`

  const page = await fetch(HOST + sourceUrl, {
    headers: {
      'User-Agent': UA,
      'Accept-Language': 'es-419,es;q=0.9'
    },
    redirect: 'follow'
  })

  if (!page.ok) {
    throw new Error(`Página Pinterest HTTP ${page.status}`)
  }

  const cookies = cookiesFrom(page)
  const html = await page.text()
  const csrf =
    cookies.match(/csrftoken=([^;]+)/)?.[1] || ''

  let pins = []
  let endpointStatus = null

  // Intentar obtener los pines usando el mismo endpoint
  // del comando .prueba. Si responde 403, seguimos con el HTML.
  try {
    const data = JSON.stringify({
      options: {
        query,
        scope: 'pins',
        page_size: Math.max(limit * 5, 50),
        bookmarks: [],
        rs: 'typed'
      },
      context: {}
    })

    const qs = new URLSearchParams({
      source_url: sourceUrl,
      data,
      _: String(Date.now())
    })

    const res = await fetch(
      `${HOST}/resource/BaseSearchResource/get/?${qs}`,
      {
        headers: {
          'User-Agent': UA,
          Accept: 'application/json, text/javascript, */*; q=0.01',
          'X-Requested-With': 'XMLHttpRequest',
          'X-CSRFToken': csrf,
          'X-Pinterest-Source-Url': sourceUrl,
          'X-Pinterest-PWS-Handler': 'www/search/[scope].js',
          'X-Pinterest-AppState': 'active',
          Referer: HOST + sourceUrl,
          Cookie: cookies
        },
        redirect: 'follow'
      }
    )

    endpointStatus = res.status

    if (res.ok) {
      const json = await res.json()
      pins = json?.resource_response?.data?.results || []
    }
  } catch (error) {
    console.error('PINTEREST ENDPOINT:', error.message)
  }

  const parsed = parseVideoData(html, pins)

  return {
    query,
    totalPins: pins.length,
    totalVideos: parsed.videos.length,
    videos: parsed.videos.slice(0, limit),
    debug: parsed.debug.slice(0, 8),
    endpointStatus
  }
}

async function downloadVideo(url) {
  // Este comando solo descarga videos MP4 directos.
  // Los enlaces HLS M3U8 requieren otro proceso.
  if (!/\.mp4(?:[?#]|$)/i.test(url)) {
    return null
  }

  try {
    const res = await fetch(url, {
      headers: {
        'User-Agent': UA,
        Referer: 'https://www.pinterest.com/',
        Accept: 'video/mp4,video/*,*/*;q=0.8'
      },
      redirect: 'follow'
    })

    if (!res.ok) return null

    const type = res.headers.get('content-type') || ''

    if (
      !type.includes('video/') &&
      !type.includes('application/octet-stream')
    ) {
      return null
    }

    const buffer = Buffer.from(await res.arrayBuffer())

    if (buffer.length < 10000) return null

    return buffer
  } catch {
    return null
  }
}

export default {
  name: ['prueba1'],
  description: 'Buscador y descargador de videos de Pinterest',
  category: 'search',
  ownerOnly: true,

  async run({ sock, from, msg, text, reply, react }) {
    const raw = String(text || '').trim()

    if (!raw) {
      return reply(
        '*Uso:*\n' +
        '• .prueba1 kaiser\n' +
        '• .prueba1 kaiser x5\n' +
        '• .prueba1 kaiser json'
      )
    }

    try {
      await react?.('🔎')

      const jsonMode = /\bjson\b/i.test(raw)
      const countMatch = raw.match(/\bx(\d{1,2})\b/i)

      const limit = Math.min(
        Math.max(parseInt(countMatch?.[1] || '5', 10), 1),
        10
      )

      const query = raw
        .replace(/\bx\d{1,2}\b/i, '')
        .replace(/\bjson\b/gi, '')
        .replace(/\s+/g, ' ')
        .trim()

      if (!query) {
        return reply('Escribe un término para buscar.')
      }

      await reply(
        `🔍 Buscando videos de *${query}*...`
      )

      const result = await searchPinterestVideos(
        query,
        limit
      )

      // Modo diagnóstico
      if (jsonMode) {
        const output = {
          query: result.query,
          totalPins: result.totalPins,
          totalVideos: result.totalVideos,
          endpointStatus: result.endpointStatus,
          videos: result.videos,
          debug: result.debug
        }

        return reply(
          '```json\n' +
          JSON.stringify(output, null, 2).slice(0, 25000) +
          '\n```'
        )
      }

      if (!result.videos.length) {
        await react?.('❌')

        return reply(
          '❌ No encontré enlaces de video en los datos públicos de Pinterest.\n\n' +
          `📌 Pines recibidos: ${result.totalPins}\n` +
          `🌐 Estado del endpoint: ${result.endpointStatus ?? 'No disponible'}\n\n` +
          `Usa *.prueba1 ${query} json* para revisar los datos.`
        )
      }

      const mp4 = result.videos.filter(
        url => /\.mp4(?:[?#]|$)/i.test(url)
      )

      if (!mp4.length) {
        await react?.('⚠️')

        return reply(
          `Encontré ${result.videos.length} enlaces relacionados con video, ` +
          'pero ninguno es un MP4 directo que pueda enviar.'
        )
      }

      const downloaded = []

      for (const url of mp4) {
        if (downloaded.length >= limit) break

        await reply(
          `⬇️ Descargando video ${downloaded.length + 1}/${Math.min(mp4.length, limit)}...`
        )

        const buffer = await downloadVideo(url)

        if (buffer) {
          downloaded.push(buffer)
        }

        await delay(500)
      }

      if (!downloaded.length) {
        await react?.('❌')

        return reply(
          '❌ Encontré enlaces MP4, pero no pude descargar los videos.'
        )
      }

      for (let i = 0; i < downloaded.length; i++) {
        await sock.sendMessage(
          from,
          {
            video: downloaded[i],
            mimetype: 'video/mp4',
            caption: i === 0
              ? `🎥 Pinterest: ${query}\n📹 ${downloaded.length} videos`
              : ''
          },
          {
            quoted: msg
          }
        )

        await delay(1200)
      }

      await react?.('✅')

    } catch (error) {
      console.error('PRUEBA1 PINTEREST:', error)

      await reply(
        `❌ Error en Pinterest:\n${error.message}`
      )

      await react?.('❌')
    }
  }
}
