import path from 'path'
import { pathToFileURL } from 'url'

// Importa desde la raíz del proyecto, así no depende de la carpeta del plugin
const importar = (ruta) => import(pathToFileURL(path.resolve(ruta)).href)

export default {
  name: ['delprefix', 'resetprefix'],
  description: 'Quita el prefijo personalizado y vuelve al original',
  category: 'sockets',
  ownerOrBot: true, // owner humano o el propio bot/subbot

  async run({ botJid, reply, react }) {
    try {
      const { db } = await importar('./database/db.js')
      const { default: config } = await importar('./config.js')

      const botNum = botJid.split('@')[0]

      if (!db.getBotPrefix(botNum)) {
        await react('❌')
        return await reply('❌ Este bot no tiene un prefijo personalizado.')
      }

      db.resetBotPrefix(botNum)

      const original = Array.isArray(config.prefix) ? config.prefix[0] : config.prefix
      await react('✅')
      await reply(`✅ Prefijo personalizado eliminado.\nAhora usa: *${original}help*`)
    } catch (e) {
      console.error('[delprefix]', e?.message || e)
      await react('❌')
      await reply({ text: `✦ error: ${e.message}` })
    }
  }
}