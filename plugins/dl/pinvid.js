
import {
  generateWAMessageFromContent,
  generateWAMessage,
  delay
} from '@whiskeysockets/baileys'

import { execFile } from 'child_process'
import { promisify } from 'util'
import fs from 'fs/promises'
import os from 'os'
import path from 'path'

const exec = promisify(execFile)

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

const HOST = 'https://www.pinterest.com'
const LIMIT = 5

/* ───────── UTILIDADES ───────── */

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

/* ───────── ANALIZAR DATOS ───────── */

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

  for (const url of extractVideoUrls(html)) {
    videos.add(url)
  }

  for (const pin of pins) {
    const result = inspectObject(pin)

    for (const url of result.found) {
      videos.add(url)
    }
  }

  return [...videos]
}

/* ───────── BÚSQUEDA ───────── */

async function searchPinterestVideos(query, limit = LIMIT) {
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

    if (res.ok) {
      const json = await res.json()
      pins = json?.resource_response?.data?.results || []
    }

  } catch (error) {
    console.error('PINTEREST SEARCH:', error.message)
  }

  const videos = parseVideoData(html, pins)

  return {
    query,
    totalPins: pins.length,
    videos: videos.slice(0, limit)
  }
}

/* ───────── URL DIRECTA ───────── */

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

  const videos = parseVideoData(html)

  if (!videos.length) {
    throw new Error(
      'No se encontró el video en el HTML del pin. Pinterest podría requerir otra forma de acceso.'
    )
  }

  return {
    video: videos[0],
    pinUrl: finalUrl
  }
}

/* ───────── DESCARGA ───────── */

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

/* ───────── ÁLBUM DE VIDEOS ───────── */

async function sendVideoAlbum(sock, jid, videos, quoted, query) {
  const album = generateWAMessageFromContent(
    jid,
    {
      messageContextInfo: {},
      albumMessage: {
        expectedVideoCount: videos.length
      }
    },
    quoted ? { quoted } : {}
  )

  await sock.relayMessage(
    jid,
    album.message,
    {
      messageId: album.key.id
    }
  )

  for (let i = 0; i < videos.length; i++) {
    const video = await generateWAMessage(
      jid,
      {
        video: videos[i],
        mimetype: 'video/mp4',
        ...(i === 0
          ? {
              caption:
                `🎥 Pinterest: ${query}\n` +
                `📹 ${videos.length} videos`
            }
          : {})
      },
      {
        upload: sock.waUploadToServer
      }
    )

    video.message.messageContextInfo = {
      messageAssociation: {
        associationType: 1,
        parentMessageKey: album.key
      }
    }

    await sock.relayMessage(
      jid,
      video.message,
      {
        messageId: video.key.id
      }
    )

    await delay(700)
  }
}

/* ───────── COMANDO ───────── */

export default {
  name: ['pinvid'],
  description: 'Busca y descarga videos de Pinterest',
  category: 'dl',
  ownerOnly: false,

  async run({ sock, from, msg, text, args, reply, react }) {
    const raw = String(text || args?.join(' ') || '').trim()

    if (!raw) {
      return reply(
        '*Uso:*\n' +
        '• .pinvid tag\n' +
        '• .pinvid url\n\n' +
        '*Ejemplos:*\n' +
        '• .pinvid kaiser blue lock\n' +
        '• .pinvid anime edit\n' +
        '• .pinvid https://pin.it/xxxxx'
      )
    }

    try {
      await react?.('🔎')

      /* ───────── MODO URL ───────── */

      const urlMatch = raw.match(/https?:\/\/\S+/i)

      if (urlMatch) {
        const url = urlMatch[0].replace(/[),;]+$/, '')

        if (!isPinterestUrl(url)) {
          await react?.('❌')
          return reply('❌ El enlace no pertenece a Pinterest.')
        }

        await reply('🔍 Obteniendo video del pin...')

        const result = await resolvePinterestUrl(url)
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

      /* ───────── MODO TAG ───────── */

      const query = raw
        .replace(/\s+/g, ' ')
        .trim()

      if (!query) {
        await react?.('❌')
        return reply('❌ Escribe un tag para buscar.')
      }

      await reply(
        `🔍 Buscando videos de *${query}*...`
      )

      const result = await searchPinterestVideos(
        query,
        LIMIT
      )

      if (!result.videos.length) {
        await react?.('❌')

        return reply(
          `❌ No encontré videos.\n` +
          `📌 Pines encontrados: ${result.totalPins}`
        )
      }

      /* ───────── DESCARGAR ───────── */

      const downloaded = []

      for (const url of result.videos) {
        if (downloaded.length >= LIMIT) break

        try {
          const buffer = await downloadVideo(url)
          downloaded.push(buffer)

        } catch (error) {
          console.error('VIDEO DOWNLOAD:', error.message)

          if (error.code === 'ENOENT') {
            await react?.('❌')

            return reply(
              '❌ FFmpeg no está instalado o no está disponible en el PATH.'
            )
          }
        }

        await delay(500)
      }

      if (!downloaded.length) {
        await react?.('❌')

        return reply(
          '❌ No pude descargar ningún video.\n' +
          'Comprueba que FFmpeg esté instalado y que los enlaces sigan disponibles.'
        )
      }

      /* ───────── ENVIAR ÁLBUM ───────── */

      if (downloaded.length >= 2) {
        try {
          await sendVideoAlbum(
            sock,
            from,
            downloaded,
            msg,
            query
          )

        } catch (error) {
          console.error('VIDEO ALBUM ERROR:', error)

          await reply(
            '⚠️ No se pudo crear el álbum. Enviando videos individualmente...'
          )

          for (let i = 0; i < downloaded.length; i++) {
            await sock.sendMessage(
              from,
              {
                video: downloaded[i],
                mimetype: 'video/mp4',
                caption: i === 0
                  ? `🎥 Pinterest: ${query}`
                  : ''
              },
              {
                quoted: msg
              }
            )

            await delay(1200)
          }
        }

      } else {
        await sock.sendMessage(
          from,
          {
            video: downloaded[0],
            mimetype: 'video/mp4',
            caption: `🎥 Pinterest: ${query}`
          },
          {
            quoted: msg
          }
        )
      }

      await react?.('✅')

    } catch (error) {
      console.error('PINVID PINTEREST:', error)

      await reply(
        `❌ Error en Pinterest:\n${error.message}`
      )

      await react?.('❌')
    }
  }
}
