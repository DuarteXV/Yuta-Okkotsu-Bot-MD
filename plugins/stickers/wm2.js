import crypto from 'crypto'
import { downloadMediaMessage } from '@whiskeysockets/baileys'

async function addExif(buffer, author) {
  const { default: webp } = await import('node-webpmux')
  const img = new webp.Image()

  await img.load(buffer)

  const json = {
    'sticker-pack-id': crypto.randomUUID(),
    'sticker-pack-name': '\u200B',
    'sticker-pack-publisher': author,
    emojis: ['⚔️']
  }

  const jsonBuffer = Buffer.from(JSON.stringify(json), 'utf8')

  const exifAttr = Buffer.from([
    0x49, 0x49, 0x2A, 0x00,
    0x08, 0x00, 0x00, 0x00,
    0x01, 0x00, 0x41, 0x57,
    0x04, 0x00, 0x01, 0x00,
    0x00, 0x00, 0x16, 0x00,
    0x00, 0x00
  ])

  const exif = Buffer.concat([exifAttr, jsonBuffer])
  exif.writeUIntLE(jsonBuffer.length, 14, 4)

  img.exif = exif

  return await img.save(null)
}

export default {
  name: ['wm2'],
  description: 'Modifica metadata del sticker',
  category: 'stickers',
  ownerOnly: false,

  async run({ sock, from, msg, args, usedPrefix, react, reply }) {
    try {
      const contextInfo =
        msg.message?.extendedTextMessage?.contextInfo

      const quoted = contextInfo?.quotedMessage

      if (!quoted?.stickerMessage) {
        return reply({
          text: `❌ Responde a un sticker.\nEjemplo: ${usedPrefix}wm2 DuarteXV`
        })
      }

      const author = args.join(' ').trim()

      if (!author) {
        return reply({
          text: `❌ Escribe el autor.\nEjemplo: ${usedPrefix}wm2 DuarteXV`
        })
      }

      await react('🕒')

      const targetMsg = {
        key: {
          remoteJid: from,
          id: contextInfo.stanzaId,
          participant: contextInfo.participant
        },
        message: quoted
      }

      const buffer = await downloadMediaMessage(
        targetMsg,
        'buffer',
        {},
        { sock }
      )

      if (!buffer?.length) throw new Error('No se pudo descargar el sticker.')

      const sticker = await addExif(buffer, author)

      await sock.sendMessage(from, { sticker }, { quoted: msg })

      await react('✅')
    } catch (error) {
      console.error('Error en wm2:', error)
      await react('❌')
      await reply({ text: `❌ ${error.message}` })
    }
  }
}