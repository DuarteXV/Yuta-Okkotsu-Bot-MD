
import axios from 'axios'

const BASE_URL = 'https://www.pinterest.com'

function extractDebug(results) {
  return results.slice(0, 10).map(pin => {
    const fields = {}

    function inspect(obj, path = '', depth = 0) {
      if (!obj || typeof obj !== 'object' || depth > 10) return

      for (const [key, value] of Object.entries(obj)) {
        const current = path ? `${path}.${key}` : key

        if (/video|media|story|hls|playback|source|stream/i.test(key)) {
          fields[current] = value
        }

        if (value && typeof value === 'object') {
          inspect(value, current, depth + 1)
        }
      }
    }

    inspect(pin)

    return {
      id: pin.id,
      title: pin.title,
      videoFields: fields
    }
  })
}

async function searchVideos(query, limit = 10) {
  const url = `${BASE_URL}/resource/BaseSearchResource/get/`

  const params = {
    source_url: `/search/pins/?q=${encodeURIComponent(query)}`,
    data: JSON.stringify({
      options: {
        query,
        scope: 'pins',
        page_size: Math.max(limit * 5, 50),
        bookmarks: [''],
        rs: 'typed'
      },
      context: {}
    })
  }

  const response = await axios.get(url, {
    params,
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',
      'Accept': 'application/json, text/javascript, */*; q=0.01',
      'Referer': `${BASE_URL}/search/pins/?q=${encodeURIComponent(query)}`,
      'X-Requested-With': 'XMLHttpRequest'
    },
    timeout: 30000
  })

  const results = response.data?.resource_response?.data?.results || []

  const debug = extractDebug(results)

  return {
    query,
    totalPins: results.length,
    totalVideos: 0,
    videos: [],
    debug
  }
}

export default {
  name: 'prueba1',
  description: 'Diagnóstico de videos de Pinterest',
  category: 'search',

  async run({ sock, from, msg, text, reply, react }) {
    try {
      const args = text.trim().split(/\s+/)
      const jsonMode = args.includes('json')

      const cleanArgs = args.filter(arg => arg.toLowerCase() !== 'json')
      const query = cleanArgs.join(' ').replace(/\s+x\d+$/i, '').trim()

      if (!query) {
        return reply('Uso: .prueba1 kaiser json')
      }

      await react('🔎')
      await reply(`🔍 Buscando información de Pinterest para *${query}*...`)

      const result = await searchVideos(query)

      const output = {
        query: result.query,
        totalPins: result.totalPins,
        totalVideos: result.totalVideos,
        debug: result.debug
      }

      if (jsonMode) {
        return reply(
          '```json\n' +
          JSON.stringify(output, null, 2).slice(0, 25000) +
          '\n```'
        )
      }

      return reply(
        `📌 Pines encontrados: ${result.totalPins}\n` +
        `🎥 Videos detectados: ${result.totalVideos}\n\n` +
        'Usa *.prueba1 ' + query + ' json* para ver los campos internos.'
      )

    } catch (error) {
      console.error('[PRUEBA1]', error)

      return reply(
        `❌ Error en Pinterest:\n${error.response?.status || error.message}`
      )
    }
  }
}
