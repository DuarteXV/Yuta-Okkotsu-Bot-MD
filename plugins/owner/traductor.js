
 // plugins/traductor.js
import crypto from 'crypto'

const BASE_URL = 'https://clients5.google.com/translate_a/t'
const LANGS_URL = 'https://clients5.google.com/translate_a/l'

const MAX_CHARS = 4000
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

class GoogleTranslate {
  constructor() {
    this.langs = null
  }

  async request(url, params = null) {
    const full = params ? `${url}?${params}` : url
    let lastError

    for (let i = 0; i < 3; i++) {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), 15000)

      try {
        const response = await fetch(full, {
          method: 'GET',
          headers: {
            'User-Agent': 'Mozilla/5.0',
            Accept: '*/*'
          },
          signal: controller.signal
        })

        if (response.status === 429 || response.status >= 500) {
          throw new Error(`HTTP ${response.status}`)
        }

        if (!response.ok) {
          throw new Error(`HTTP ${response.status}`)
        }

        return await response.json()

      } catch (error) {
        lastError = error
        if (i < 2) await sleep(1000 * (i + 1))
      } finally {
        clearTimeout(timer)
      }
    }

    throw lastError
  }

  async languages(ui = 'es') {
    if (this.langs) return this.langs

    const data = await this.request(
      `${LANGS_URL}?client=dict-chrome-ex&alpha=true&hl=${encodeURIComponent(ui)}`
    )

    if (!data || typeof data !== 'object') {
      throw new Error('Respuesta de idiomas inválida')
    }

    this.langs = {
      source: data.sl || {},
      target: data.tl || {}
    }

    return this.langs
  }

  async translate(text, target, source = 'auto') {
    const original = String(text ?? '').replace(/\r\n?/g, '\n')

    if (!original.trim()) throw new Error('Texto vacío')

    const lines = original.split('\n')
    const output = []
    let detected = null

    for (const line of lines) {
      if (!line.trim()) {
        output.push('')
        continue
      }

      const chunks = []

      for (let i = 0; i < line.length; i += MAX_CHARS) {
        chunks.push(line.slice(i, i + MAX_CHARS))
      }

      const translated = []

      for (const chunk of chunks) {
        const params = new URLSearchParams()

        params.append('client', 'dict-chrome-ex')
        params.append('sl', source)
        params.append('tl', target)
        params.append('q', chunk)

        const data = await this.request(BASE_URL, params.toString())

        if (!Array.isArray(data)) {
          throw new Error('Respuesta de traducción inválida')
        }

        if (Array.isArray(data[0])) {
          translated.push(data[0][0] || '')

          if (typeof data[0][1] === 'string') {
            detected ||= data[0][1]
          }
        } else if (typeof data[0] === 'string') {
          translated.push(data[0])
        } else {
          throw new Error('No se pudo interpretar la traducción')
        }

        await sleep(200)
      }

      output.push(translated.join(' '))
    }

    return {
      text: output.join('\n').trim(),
      detected
    }
  }
}

const translator = new GoogleTranslate()

export default {
  name: ['traducir', 'translate', 'tr', 'idiomas'],
  category: 'owner',
  ownerOnly: true,

  async run({ sock, from, msg, text, reply, react }) {
    const raw = String(text || '').trim()

    const messageText =
      msg?.message?.conversation ||
      msg?.message?.extendedTextMessage?.text ||
      ''

    const command = messageText
      .trim()
      .split(/\s+/)[0]
      .replace(/^[.!/#]+/, '')
      .toLowerCase()

    try {
      if (command === 'idiomas') {
        await react('⏳')

        const langs = await translator.languages()
        const entries = Object.entries(langs.target)

        const search = raw.toLowerCase()

        const filtered = search
          ? entries.filter(([code, name]) =>
              code.toLowerCase().includes(search) ||
              name.toLowerCase().includes(search)
            )
          : entries

        if (!filtered.length) {
          await react('❌')
          return reply('❌ No se encontraron idiomas.')
        }

        const output = filtered
          .slice(0, 60)
          .map(([code, name]) => `• ${name} — ${code}`)
          .join('\n')

        await react('✅')

        return reply(
          `🌐 *IDIOMAS DISPONIBLES*\n\n` +
          `📚 Total: ${entries.length}\n` +
          `🔎 Resultados: ${filtered.length}\n\n` +
          `${output}\n\n` +
          `${filtered.length > 60 ? 'Mostrando los primeros 60 resultados.\n\n' : ''}` +
          `Usa: .traducir <idioma> <texto>`
        )
      }

      if (!raw) {
        return reply(
          `🌐 *GOOGLE TRANSLATE*\n\n` +
          `Traduce textos a diferentes idiomas.\n\n` +
          `*EJEMPLOS*\n` +
          `> .traducir en Hola mundo\n` +
          `> .traducir ja Buenos días\n` +
          `> .traducir fr ¿Cómo estás?\n` +
          `> .traducir es Hello world\n\n` +
          `*OTROS COMANDOS*\n` +
          `> .idiomas\n` +
          `> .idiomas ingles\n\n` +
          `⚡ *Yuta Bot*`
        )
      }

      const match = raw.match(
        /^([a-z]{2,3}(?:-[a-z0-9]+)?)\s+([\s\S]+)$/i
      )

      if (!match) {
        return reply('❌ Uso: .traducir <idioma> <texto>')
      }

      const target = match[1].toLowerCase()
      const original = match[2].trim()

      await react('⏳')

      const langs = await translator.languages()

      if (!langs.target[target]) {
        await react('❌')

        return reply(
          `❌ Idioma no reconocido: *${target}*\n\n` +
          `Usa .idiomas para consultar los códigos disponibles.`
        )
      }

      const result = await translator.translate(original, target)

      await react('✅')

      return reply(
        `🌐 *GOOGLE TRANSLATE*\n\n` +
        `📝 *ORIGINAL*\n${original}\n\n` +
        `🔤 *TRADUCCIÓN (${langs.target[target]})*\n${result.text}\n\n` +
        `${result.detected
          ? `🔎 *IDIOMA DETECTADO:* ${langs.source[result.detected] || result.detected}\n\n`
          : ''}` +
        `⚡ *YUTA BOT*`
      )

    } catch (error) {
      console.error('[TRADUCTOR]', error)

      try {
        await react('❌')
      } catch {}

      return reply(`❌ Error: ${error.message}`)
    }
  }
}
