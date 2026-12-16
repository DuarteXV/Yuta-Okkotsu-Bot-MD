import fetch from 'node-fetch'

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

async function pinterestSearch(query) {
  const q = `${query} site:pinterest.com`

  const init = await fetch(
    `https://duckduckgo.com/?q=${encodeURIComponent(q)}&iax=images&ia=images`,
    { headers: { 'User-Agent': UA } }
  )

  const html = await init.text()
  const match = html.match(/vqd=["']?([^"'&]+)/)

  if (!match) throw new Error('No se pudo obtener VQD')

  const res = await fetch(
    `https://duckduckgo.com/i.js?l=mx-es&o=json&q=${encodeURIComponent(q)}&vqd=${match[1]}&f=,,,,,&p=1`,
    {
      headers: {
        'User-Agent': UA,
        'Referer': 'https://duckduckgo.com/'
      }
    }
  )

  if (!res.ok) throw new Error(`HTTP ${res.status}`)

  const json = await res.json()

  return (json.results || [])
    .filter(r => r.image?.includes('pinimg.com'))
    .slice(0, 10)
    .map(item => ({
      title: item.title || 'Sin título',
      image: item.image.replace(/\/\d+x\//, '/736x/'),
      pin: item.url || item.image
    }))
}

export default {
  name: 'pinterest',
  command: ['pinterest', 'pin'],
  category: 'search',

  async run({ sock, from, msg, args, text, reply }) {
    const query = text || args?.join(' ')

    if (!query) {
      return reply('Ejemplo: .pinterest Christian Bale')
    }

    try {
      await reply('🔎 Buscando imágenes en Pinterest...')

      const results = await pinterestSearch(query)

      if (!results.length) {
        return reply('❌ No se encontraron imágenes.')
      }

      for (const [i, item] of results.entries()) {
        await sock.sendMessage(from, {
          image: { url: item.image },
          caption: `「 PINTEREST 」\n\n📌 ${item.title}\n🔗 ${item.pin}\n\n📷 ${i + 1}/${results.length}`
        }, { quoted: msg })
      }

    } catch (error) {
      console.error('[PINTEREST]', error)
      return reply(`❌ Error: ${error.message}`)
    }
  }
}