
import {
  generateWAMessageFromContent,
  generateWAMessage,
  delay
} from '@whiskeysockets/baileys'

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

/* ───────── BÚSQUEDA ───────── */

async function pinterestSearch(query) {
  const q = `${query} site:pinterest.com`

  const init = await fetch(
    `https://duckduckgo.com/?q=${encodeURIComponent(q)}&iax=images&ia=images`,
    {
      headers: {
        'User-Agent': UA
      }
    }
  )

  if (!init.ok) {
    throw new Error(`DuckDuckGo HTTP ${init.status}`)
  }

  const html = await init.text()
  const match = html.match(/vqd=["']?([^"'&]+)/)

  if (!match) {
    throw new Error('No se pudo obtener VQD')
  }

  const res = await fetch(
    `https://duckduckgo.com/i.js?l=mx-es&o=json&q=${encodeURIComponent(q)}&vqd=${match[1]}&f=,,,,,&p=1`,
    {
      headers: {
        'User-Agent': UA,
        Referer: 'https://duckduckgo.com/'
      }
    }
  )

  if (!res.ok) {
    throw new Error(`Búsqueda HTTP ${res.status}`)
  }

  const json = await res.json()

  return (json.results || [])
    .filter(item => item.image?.includes('pinimg.com'))
    .slice(0, 10)
    .map(item => ({
      title: item.title || 'Sin título',
      image: item.image.replace(/\/\d+x\//, '/736x/'),
      pin: item.url || item.image
    }))
}

/* ───────── DESCARGA ───────── */

async function downloadImage(url) {
  const res = await fetch(url, {
    headers: {
      'User-Agent': UA,
      Referer: 'https://www.pinterest.com/'
    },
    redirect: 'follow'
  })

  if (!res.ok) return null

  const type = res.headers.get('content-type') || ''

  if (!type.startsWith('image/')) return null

  const buffer = Buffer.from(await res.arrayBuffer())

  return buffer.length > 1000 ? buffer : null
}

/* ───────── ÁLBUM BAILEYS ───────── */

async function sendAlbum(sock, jid, buffers, caption, quoted) {
  if (!buffers.length) {
    throw new Error('No hay imágenes para enviar')
  }

  const album = generateWAMessageFromContent(
    jid,
    {
      messageContextInfo: {},
      albumMessage: {
        expectedImageCount: buffers.length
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

  for (let i = 0; i < buffers.length; i++) {
    const img = await generateWAMessage(
      jid,
      {
        image: buffers[i],
        ...(i === 0 ? { caption } : {})
      },
      {
        upload: sock.waUploadToServer
      }
    )

    img.message.messageContextInfo = {
      messageAssociation: {
        associationType: 1,
        parentMessageKey: album.key
      }
    }

    await sock.relayMessage(
      jid,
      img.message,
      {
        messageId: img.key.id
      }
    )

    await delay(500)
  }
}

/* ───────── PLUGIN ───────── */

export default {
  name: ['pinterest', 'pin'],
  category: 'dl',
  description: 'Busca imágenes de Pinterest y las envía en álbum',

  async run({ sock, from, msg, args, text, reply, react }) {
    const query = (text || args?.join(' ') || '').trim()

    if (!query) {
      return reply(
        '「 PINTEREST 」\n\n' +
        '❌ Escribe lo que deseas buscar.\n\n' +
        'Ejemplo: .pinterest Christian Bale'
      )
    }

    try {
      await react?.('🔎')

      await reply(
        `🔎 Buscando imágenes...\n📌 Consulta: ${query}`
      )

      const results = await pinterestSearch(query)

      if (!results.length) {
        await react?.('❌')
        return reply('❌ No se encontraron imágenes.')
      }

      const images = []

      for (const item of results) {
        if (images.length >= 10) break

        try {
          const buffer = await downloadImage(item.image)

          if (buffer) {
            images.push({
              buffer,
              title: item.title,
              pin: item.pin
            })
          }
        } catch (e) {
          console.error('[PINTEREST IMAGE]', e.message)
        }
      }

      if (!images.length) {
        await react?.('❌')
        return reply('❌ No se pudieron descargar las imágenes.')
      }

      const buffers = images.map(item => item.buffer)

      const caption =
        `「 PINTEREST 」\n\n` +
        `🔎 Búsqueda: ${query}\n` +
        `🖼️ Imágenes: ${images.length}/10\n\n` +
        `> Powered by Yuta Bot`

      await sendAlbum(
        sock,
        from,
        buffers,
        caption,
        msg
      )

      await react?.('✅')

    } catch (error) {
      console.error('[PINTEREST]', error)

      await react?.('❌')

      return reply(
        `❌ Error: ${error.message}`
      )
    }
  }
}
