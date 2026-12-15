import path from 'path'
import { pathToFileURL } from 'url'

// Importa desde la raíz del proyecto, así no depende de la carpeta del plugin
const importar = (ruta) => import(pathToFileURL(path.resolve(ruta)).href)

// Solo símbolos: sin letras, números, espacios ni emojis. Máx. 3 caracteres.
const EMOJI_RE = /[\p{Extended_Pictographic}\p{Regional_Indicator}\uFE0F\u200D\u20E3]/u
const SYMBOLS_ONLY_RE = /^[^\p{L}\p{N}\p{M}\p{C}\s]+$/u

function isValidPrefix(p) {
  if (!p) return false
  if (Array.from(p).length > 3) return false
  if (EMOJI_RE.test(p)) return false
  return SYMBOLS_ONLY_RE.test(p)
}

export default {
  name: ['setprefix', 'prefix'],
  description: 'Cambia el prefijo de este bot (solo símbolos)',
  category: 'sockets',
  ownerOrBot: true, // owner humano o el propio bot/subbot

  async run({ args, botJid, reply, react, usedPrefix }) {
    try {
      const { db } = await importar('./database/db.js')

      const botNum = botJid.split('@')[0]
      const current = db.getBotPrefix(botNum) || usedPrefix

      if (!args[0]) {
        return await reply(
          `🔣 Prefijo actual de este bot: *${current}*\n\n` +
          `Uso:\n` +
          `• *${usedPrefix}setprefix !*\n` +
          `• *${usedPrefix}delprefix* (volver al original)\n\n` +
          `Solo símbolos (máx. 3), sin letras, números ni emojis.`
        )
      }

      const input = args[0]

      if (input.toLowerCase() === 'reset') {
        db.resetBotPrefix(botNum)
        await react('✅')
        return await reply('✅ Prefijo restablecido al original del bot.')
      }

      if (!isValidPrefix(input)) {
        await react('❌')
        return await reply(
          '❌ Prefijo inválido. Solo se permiten símbolos (ej: ! # $ % & / ~ ^), ' +
          'máximo 3 caracteres, sin letras, números ni emojis.'
        )
      }

      db.setBotPrefix(botNum, input)
      await react('✅')
      await reply(`✅ Prefijo de este bot cambiado a *${input}*\nAhora usa: *${input}help*`)
    } catch (e) {
      console.error('[setprefix]', e?.message || e)
      await react('❌')
      await reply({ text: `✦ error: ${e.message}` })
    }
  }
}