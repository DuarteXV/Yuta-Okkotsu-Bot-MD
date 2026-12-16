
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

async function pinterestSearch(query) {
  const q = `${query} site:pinterest.com`

  const init = await fetch(
    `https://duckduckgo.com/?q=${encodeURIComponent(q)}&iax=images&ia=images`,
    {
      headers: { 'User-Agent': UA }
    }
  )

  if (!init.ok) {
    throw new Error(`Error inicial: HTTP ${init.status}`)
  }

  const html = await init.text()
  const match = html.match(/vqd=["']?([^"'&]+)/)

  if (!match) {
    throw new Error('No se pudo obtener el token VQD')
  }

  const res = await fetch(
    `https://duckduckgo.com/i.js?l=mx-es&o=json&q=${encodeURIComponent(q)}&vqd=${match[1]}&f=,,,,,&p=1`,
    {
      headers: {
        'User-Agent': UA,
        'Referer': 'https://duckduckgo.com/'
      }
    }
  )

  if (!res.ok) {
    throw new Error(`Error de búsqueda: HTTP ${res.status}`)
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

export default {
  name: ['pinterest', 'pin'],
  category: 'dl',

  async run({ sock, from, msg, args, text, reply }) {
    const query = (text || args?.join(' ') || '').trim()

    if (!query) {
      return reply(
        '「 PINTEREST 」\n\n' +
        '❌ Escribe lo que deseas buscar.\n\n' +
        'Ejemplo: .pinterest Christian Bale'
      )
    }

    try {
      await reply('🔎 Buscando imágenes en Pinterest...')

      const results = await pinterestSearch(query)

      if (!results.length) {
        return reply('❌ No se encontraron imágenes.')
      }

      const album = results.map(item => ({
        image: { url: item.image },
        caption: `📌 ${item.title}\n🔗 ${item.pin}`
      }))

      await sock.sendMessage(
        from,
        { album },
        { quoted: msg }
      )

    } catch (error) {
      console.error('[PINTEREST]', error)
      return reply(`❌ Error: ${error.message}`)
    }
  }
}
