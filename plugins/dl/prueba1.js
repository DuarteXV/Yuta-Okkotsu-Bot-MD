
import { delay } from '@whiskeysockets/baileys'
import { execFile } from 'child_process'
import { promisify } from 'util'
import fs from 'fs/promises'
import os from 'os'
import path from 'path'

const exec = promisify(execFile)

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
    .replace(/\\u003D/gi, '=')
    .replace(/\\u0026/gi, '&')
}

function normalizeUrl(url) {
  return cleanText(url)
    .replace(/^["']|["']$/g, '')
    .replace(/[),;]+$/g, '')
}

function isVideoUrl(url) {
  return /^https?:\/\//i.test(url) &&
    /\.(?:mp4|m3u8)(?:[?#]|$)/i.test(url)
}

function isPinterestUrl(value) {
  try {
    const url = new URL(value)

    return /(^|\.)pinterest\.[a-z.]+$/i.test(url.hostname) ||
      /^pin\.it$/i.test(url.hostname)
  } catch {
    return false
  }
}

function extractVideoUrls(text) {
  const found = new Set()
  const source = cleanText(text)

  const regex = /https?:\\?\/\\?\/[^"'\\\s<>]+/gi

  for (const match of source.matchAll(regex)) {
    const url = normalizeUrl(match[0])

    if (isVideoUrl(url)) {
      found.add(url)
    }
  }

  return [...found]
}

function inspectObject(
  obj,
  debug = {},
  found = new Set(),
  pathName = '',
  depth = 0
) {
  if (!obj || typeof obj !== 'object' || depth > 12) {
    return { found, debug }
  }

  for (const [key, value] of Object.entries(obj)) {
    const current = pathName
      ? `${pathName}.${key}`
      : key

    if (typeof value === 'string') {
      if (/video|media|story|playback|hls|stream|source/i.test(key)) {
        debug[current] = value.slice(0, 1000)
      }

      if (isVideoUrl(value)) {
        found.add(normalizeUrl(value))
      }

    } else if (value && typeof value === 'object') {
      inspectObject(
        value,
        debug,
        found,
        current,
        depth + 1
      )
    }
  }

  return { found, debug }
}

function parseVideoData(html, pins = []) {
  const videos = new Set()
  const debug = []

  for (const url of extractVideoUrls(html)) {
    videos.add(url)
  }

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

  return {
    videos: [...videos],
    debug
  }
}

// BÚSQUEDA DE VIDEOS
async function searchPinterestVideos(query, limit = 5) {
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
    throw new Error(`Pinterest HTTP ${page.status}`)
  }

  const cookies = cookiesFrom(page)
  const html = await page.text()

  const csrf =
    cookies.match(/csrftoken=([^;]+)/)?.[1] || ''

  let pins = []
  let endpointStatus = null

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
        }
      }
    )

    endpointStatus = res.status

    if (res.ok) {
      const json = await res.json()
      pins = json?.resource_response?.data?.results || []
    }
  } catch (error) {
    console.error('PINTEREST SEARCH:', error.message)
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

// EXTRAER VIDEO DESDE UN ENLACE
async function resolvePinterestUrl(url) {
  const page = await fetch(url, {
    headers: {
      'User-Agent': UA,
      'Accept-Language': 'es-419,es;q=0.9'
    },
    redirect: 'follow'
  })

  if (!page.ok) {
    throw new Error(`Pinterest HTTP ${page.status}`)
  }

  const finalUrl = page.url
  const html = await page.text()

  const parsed = parseVideoData(html)

  if (!parsed.videos.length) {
    throw new Error(
      'No se encontró el video en el HTML del pin. Pinterest podría requerir otra forma de acceso.'
    )
  }

  return {
    video: parsed.videos[0],
    pinUrl: finalUrl
  }
}

// DESCARGAR VIDEO
async function downloadVideo(url) {
  const directory = await fs.mkdtemp(
    path.join(os.tmpdir(), 'pinterest-')
  )

  const output = path.join(directory, 'video.mp4')

  try {
    const headers =
      'Referer: https://www.pinterest.com/\r\n'

    await exec(
      'ffmpeg',
      [
        '-y',
        '-hide_banner',
        '-loglevel', 'error',
        '-user_agent', UA,
        '-headers', headers,
        '-i', url,
        '-c', 'copy',
        '-movflags', '+faststart',
        output
      ],
      {
        timeout: 180000,
        maxBuffer: 5 * 1024 * 1024
      }
    )

    const buffer = await fs.readFile(output)

    if (buffer.length < 10000) {
      throw new Error('El video descargado está vacío o incompleto.')
    }

    return buffer

  } finally {
    await fs.rm(directory, {
      recursive: true,
      force: true
    }).catch(() => {})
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
        '• .prueba1 kaiser json\n' +
        '• .prueba1 https://pin.it/xxxxx\n' +
        '• .prueba1 https://www.pinterest.com/pin/xxxxx/'
      )
    }

    try {
      await react?.('🔎')

      // MODO ENLACE DIRECTO
      const urlMatch = raw.match(/https?:\/\/\S+/i)

      if (urlMatch && isPinterestUrl(urlMatch[0])) {
        await reply('🔍 Obteniendo video del pin...')

        const result = await resolvePinterestUrl(urlMatch[0])
        const buffer = await downloadVideo(result.video)

        await sock.sendMessage(
          from,
          {
            video: buffer,
            mimetype: 'video/mp4',
            caption: '🎥 Pinterest Downloader'
          },
          {
            quoted: msg
          }
        )

        await react?.('✅')
        return
      }

      // MODO BÚSQUEDA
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
        return reply('Escribe qué video quieres buscar.')
      }

      await reply(
        `🔍 Buscando videos de *${query}*...`
      )

      const result = await searchPinterestVideos(
        query,
        limit
      )

      if (jsonMode) {
        return reply(
          '```json\n' +
          JSON.stringify({
            query: result.query,
            totalPins: result.totalPins,
            totalVideos: result.totalVideos,
            endpointStatus: result.endpointStatus,
            videos: result.videos,
            debug: result.debug
          }, null, 2).slice(0, 25000) +
          '\n```'
        )
      }

      if (!result.videos.length) {
        await react?.('❌')

        return reply(
          `❌ No encontré videos.\n` +
          `📌 Pines encontrados: ${result.totalPins}`
        )
      }

      const downloaded = []

      for (const url of result.videos) {
        if (downloaded.length >= limit) break

        await reply(
          `⬇️ Procesando video ${downloaded.length + 1}/${Math.min(result.videos.length, limit)}...`
        )

        try {
          const buffer = await downloadVideo(url)
          downloaded.push(buffer)

        } catch (error) {
          console.error('VIDEO DOWNLOAD:', error.message)

          if (error.code === 'ENOENT') {
            await reply(
              '❌ FFmpeg no está instalado o no está disponible en el PATH.'
            )
            break
          }
        }

        await delay(500)
      }

      if (!downloaded.length) {
        await react?.('❌')

        return reply(
          '❌ No pude descargar ningún video.\n' +
          'Comprueba que FFmpeg esté instalado y que el enlace siga disponible.'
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
        `❌ Error:\n${error.message}`
      )

      await react?.('❌')
    }
  }
}
