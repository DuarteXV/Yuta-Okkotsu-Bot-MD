import { generateWAMessageFromContent, generateWAMessage, delay } from '@whiskeysockets/baileys'

const HOST = 'https://www.pinterest.com'
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
const LIMIT = 10

const headers = {
  'User-Agent': UA,
  'Accept': 'text/html,application/json',
  'Accept-Language': 'es-ES,es;q=0.9,en;q=0.8'
}

function cleanText(text = '') {
  return text
    .replace(/\\u002F/g, '/')
    .replace(/\\u003D/g, '=')
    .replace(/&amp;/g, '&')
    .replace(/\\u0026/g, '&')
    .replace(/\\\//g, '/')
}

function normalizeUrl(url = '') {
  return cleanText(url)
    .replace(/&amp;/g, '&')
    .replace(/\\u002F/g, '/')
}

function isPinterestUrl(url) {
  return /(^|\.)pinterest\.com|pin\.it/i.test(url)
}

function getImage(data) {
  if (!data) return null

  if (typeof data === 'string') {
    const url = normalizeUrl(data)
    return /\.(jpg|jpeg|png|webp)(\?|$)/i.test(url) ? url : null
  }

  if (typeof data !== 'object') return null

  if (data.images) {
    const images = data.images

    const best =
      images.orig?.url ||
      images['1200x']?.url ||
      images['736x']?.url ||
      images['600x']?.url

    if (best) return normalizeUrl(best)
  }

  for (const value of Object.values(data)) {
    const result = getImage(value)
    if (result) return result
  }

  return null
}

function extractImages(html) {
  const images = new Set()

  const patterns = [
    /"url":"(https?:\\?\/\\?\/[^"]+\.(?:jpg|jpeg|png|webp)[^"]*)"/gi,
    /https?:\/\/i\.pinimg\.com\/[^"'\\\s]+/gi
  ]

  for (const pattern of patterns) {
    let match

    while ((match = pattern.exec(html)) !== null) {
      let url = normalizeUrl(match[1] || match[0])
      url = url.replace(/\\u002F/g, '/')

      if (url.includes('i.pinimg.com')) {
        url = url.replace(/\/\d+x\//, '/originals/')
        images.add(url)
      }
    }
  }

  return [...images]
}

async function searchPinterest(query, limit = LIMIT) {
  const url = `${HOST}/resource/BaseSearchResource/get/?source_url=%2Fsearch%2Fpins%2F%3Fq%3D${encodeURIComponent(query)}&data=${encodeURIComponent(JSON.stringify({
    options: {
      query,
      scope: 'pins',
      page_size: limit
    },
    context: {}
  }))}`

  const response = await fetch(url, {
    headers: {
      ...headers,
      Referer: HOST
    }
  })

  if (!response.ok) throw new Error(`Pinterest respondió ${response.status}`)

  const json = await response.json()
  const results = json?.resource_response?.data?.results || []

  const images = results
    .map(item => getImage(item))
    .filter(Boolean)

  return [...new Set(images)].slice(0, limit)
}

async function getPin(url) {
  if (!isPinterestUrl(url)) {
    throw new Error('El enlace no parece ser de Pinterest.')
  }

  const response = await fetch(url, {
    headers: {
      ...headers,
      Referer: HOST
    },
    redirect: 'follow'
  })

  if (!response.ok) throw new Error(`Pinterest respondió ${response.status}`)

  const html = await response.text()
  const images = extractImages(html)

  if (!images.length) {
    const image = getImage(html)
    if (image) images.push(image)
  }

  return [...new Set(images)].slice(0, LIMIT)
}

async function downloadImage(url) {
  const response = await fetch(url, { headers })

  if (!response.ok) throw new Error('No se pudo descargar la imagen.')

  const buffer = Buffer.from(await response.arrayBuffer())

  if (!buffer.length) throw new Error('La imagen está vacía.')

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

      let images = []
      let caption = ''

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