
import { generateWAMessageFromContent, generateWAMessage, delay } from '@whiskeysockets/baileys'

const HOST = 'https://www.pinterest.com'
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
const LIMIT = 10

const BASE_HEADERS = {
  'User-Agent': UA,
  'Accept-Language': 'es-ES,es;q=0.9,en;q=0.8',
  Accept: 'text/html,application/json'
}

function cleanText(text = '') {
  return String(text)
    .replace(/\\u002F/g, '/')
    .replace(/\\u003D/g, '=')
    .replace(/&amp;/g, '&')
    .replace(/\\u0026/g, '&')
    .replace(/\\\//g, '/')
}

function isPinterestUrl(value) {
  try {
    const hostname = new URL(value).hostname.toLowerCase()
    return hostname === 'pinterest.com' ||
      hostname.endsWith('.pinterest.com') ||
      hostname === 'pin.it'
  } catch {
    return false
  }
}

function createCookieJar() {
  const cookies = new Map()

  return {
    update(response) {
      const setCookies = response.headers.getSetCookie?.() || []
      const fallback = response.headers.get('set-cookie')

      for (const cookie of setCookies.length ? setCookies : fallback ? [fallback] : []) {
        const part = cookie.split(';')[0]
        const index = part.indexOf('=')

        if (index > 0) {
          cookies.set(part.slice(0, index).trim(), part.slice(index + 1).trim())
        }
      }
    },

    get(name) {
      return cookies.get(name)
    },

    header() {
      return [...cookies.entries()]
        .map(([key, value]) => `${key}=${value}`)
        .join('; ')
    }
  }
}

async function request(url, options = {}) {
  return fetch(url, {
    ...options,
    signal: AbortSignal.timeout(30000)
  })
}

async function createSession(url) {
  const jar = createCookieJar()

  const response = await request(url, {
    headers: {
      ...BASE_HEADERS,
      Referer: HOST + '/'
    }
  })

  jar.update(response)

  if (!response.ok) {
    throw new Error(`Pinterest rechazó la sesión: HTTP ${response.status}`)
  }

  const html = await response.text()
  return { jar, html }
}

function getImage(data, depth = 0) {
  if (!data || depth > 12) return null

  if (typeof data === 'string') {
    const url = cleanText(data)

    if (
      url.includes('i.pinimg.com') &&
      /\.(jpg|jpeg|png|webp)(\?|$)/i.test(url)
    ) return url

    return null
  }

  if (typeof data !== 'object') return null

  if (data.images) {
    const images = data.images

    const best =
      images.orig?.url ||
      images['1200x']?.url ||
      images['736x']?.url ||
      images['600x']?.url

    if (best) return cleanText(best)
  }

  for (const value of Object.values(data)) {
    const result = getImage(value, depth + 1)
    if (result) return result
  }

  return null
}

function extractImages(html) {
  const images = new Set()

  const patterns = [
    /"url"\s*:\s*"(https?:\\?\/\\?\/[^"]+\.(?:jpg|jpeg|png|webp)[^"]*)"/gi,
    /https?:\/\/i\.pinimg\.com\/[^"'\\\s<>]+/gi
  ]

  for (const pattern of patterns) {
    let match

    while ((match = pattern.exec(html)) !== null) {
      let url = cleanText(match[1] || match[0])
      url = url.replace(/[\\]+/g, '')

      if (!url.includes('i.pinimg.com')) continue

      url = url.replace(/\/\d+x\//, '/originals/')
      images.add(url)
    }
  }

  return [...images]
}

function extractInitialData(html) {
  const patterns = [
    /<script[^>]*id="__PWS_DATA__"[^>]*>([\s\S]*?)<\/script>/i,
    /var\s+__PWS_INITIAL_PROPS__\s*=\s*({[\s\S]*?});/i,
    /window\.__PWS_INITIAL_PROPS__\s*=\s*({[\s\S]*?});/i
  ]

  for (const pattern of patterns) {
    const match = html.match(pattern)

    if (!match) continue

    try {
      return JSON.parse(match[1])
    } catch {}
  }

  return null
}

function extractFromHtml(html) {
  const images = extractImages(html)
  const data = extractInitialData(html)

  if (data) {
    images.push(...extractImages(JSON.stringify(data)))
  }

  return [...new Set(images)]
}

async function searchPinterest(query, limit = LIMIT) {
  const searchPath = `/search/pins/?q=${encodeURIComponent(query)}`
  const searchUrl = `${HOST}${searchPath}`

  const { jar, html } = await createSession(searchUrl)

  let images = []
  const csrf = jar.get('csrftoken')

  try {
    const apiUrl = `${HOST}/resource/BaseSearchResource/get/?source_url=${encodeURIComponent(searchPath)}&data=${encodeURIComponent(JSON.stringify({
      options: {
        query,
        scope: 'pins',
        page_size: limit
      },
      context: {}
    }))}`

    const response = await request(apiUrl, {
      headers: {
        ...BASE_HEADERS,
        Accept: 'application/json, text/javascript, */*',
        Referer: searchUrl,
        Cookie: jar.header(),
        ...(csrf ? { 'X-CSRFToken': csrf } : {}),
        'X-Requested-With': 'XMLHttpRequest'
      }
    })

    jar.update(response)

    if (response.ok) {
      const json = await response.json()
      const results = json?.resource_response?.data?.results || []

      images = results
        .map(item => getImage(item))
        .filter(Boolean)
    } else {
      console.log(`[PIN] API HTTP ${response.status}`)
    }
  } catch (error) {
    console.log('[PIN] API:', error.message)
  }

  if (!images.length) {
    images = extractFromHtml(html)
  }

  return [...new Set(images)].slice(0, limit)
}

async function getPin(url) {
  if (!isPinterestUrl(url)) {
    throw new Error('El enlace no parece ser de Pinterest.')
  }

  const { html } = await createSession(url)
  return extractFromHtml(html).slice(0, LIMIT)
}

async function downloadImage(url) {
  const response = await fetch(url, {
    headers: {
      'User-Agent': UA,
      Accept: 'image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8',
      'Accept-Language': 'es-ES,es;q=0.9,en;q=0.8',
      Referer: 'https://www.pinterest.com/',
      'Sec-Fetch-Dest': 'image',
      'Sec-Fetch-Mode': 'no-cors',
      'Sec-Fetch-Site': 'cross-site'
    },
    redirect: 'follow',
    signal: AbortSignal.timeout(30000)
  })

  if (!response.ok) {
    console.log('[PIN CDN]', {
      url,
      status: response.status,
      type: response.headers.get('content-type'),
      server: response.headers.get('server')
    })

    const body = await response.text().catch(() => '')

    throw new Error(
      `Error descargando imagen: HTTP ${response.status}` +
      (body ? ` · ${body.slice(0, 100)}` : '')
    )
  }

  const type = response.headers.get('content-type') || ''

  if (!type.startsWith('image/')) {
    throw new Error(`Respuesta no válida del CDN: ${type}`)
  }

  const buffer = Buffer.from(await response.arrayBuffer())

  if (!buffer.length) {
    throw new Error('La imagen está vacía.')
  }

  return buffer
}

async function sendAlbum(sock, jid, images, quoted, caption = '') {
  const album = generateWAMessageFromContent(jid, {
    messageContextInfo: {},
    albumMessage: {
      expectedImageCount: images.length
    }
  }, quoted ? { quoted } : {})

  await sock.relayMessage(jid, album.message, {
    messageId: album.key.id
  })

  for (let i = 0; i < images.length; i++) {
    const buffer = await downloadImage(images[i])

    const image = await generateWAMessage(jid, {
      image: buffer,
      mimetype: 'image/jpeg',
      ...(i === 0 && caption ? { caption } : {})
    }, {
      upload: sock.waUploadToServer
    })

    image.message.messageContextInfo = {
      messageAssociation: {
        associationType: 1,
        parentMessageKey: album.key
      }
    }

    await sock.relayMessage(jid, image.message, {
      messageId: image.key.id
    })

    await delay(500)
  }
}

export default {
  name: ['pin'],
  description: 'Busca y descarga imágenes de Pinterest',
  category: 'dl',
  ownerOnly: false,

  async run({ sock, from, msg, text, args, reply, react }) {
    try {
      const input = (text || args?.join(' ') || '').trim()

      if (!input) {
        return reply('📌 Usa:\n.pin tag\n.pin url')
      }

      await react('⏳')

      let images
      let caption

      if (isPinterestUrl(input)) {
        images = await getPin(input)
        caption = '📌 Imagen de Pinterest'
      } else {
        images = await searchPinterest(input)
        caption = `📌 Pinterest: ${input}`
      }

      if (!images.length) {
        await react('❌')
        return reply('No encontré imágenes para esa búsqueda.')
      }

      await sendAlbum(sock, from, images, msg, caption)
      await react('✅')
    } catch (error) {
      console.error('[PIN ERROR]', error)
      await react('❌')
      await reply(`Error: ${error.message}`)
    }
  }
}
