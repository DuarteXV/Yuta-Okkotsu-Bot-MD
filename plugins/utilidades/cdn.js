
import { downloadMediaMessage } from '@whiskeysockets/baileys'
import axios from 'axios'
import { FormData, Blob } from 'formdata-node'
import { fileTypeFromBuffer } from 'file-type'

const API_URL = 'https://cdn.dixhub.one'

const MEDIA_TYPES = {
  imageMessage: { ext: 'jpg', mime: 'image/jpeg' },
  videoMessage: { ext: 'mp4', mime: 'video/mp4' },
  audioMessage: { ext: 'm4a', mime: 'audio/mp4' },
  documentMessage: { ext: 'bin', mime: 'application/octet-stream' },
  stickerMessage: { ext: 'webp', mime: 'image/webp' },
  ptvMessage: { ext: 'mp4', mime: 'video/mp4' }
}

function getContentType(message) {
  if (!message) return null

  return Object.keys(message).find(
    key =>
      key !== 'messageContextInfo' &&
      key !== 'senderKeyDistributionMessage'
  )
}

async function subirDix(buffer, filename, mimetype, temporal, ttl) {
  const form = new FormData()
  const blob = new Blob([buffer], { type: mimetype })

  form.append('file', blob, filename)

  const endpoint = temporal
    ? `${API_URL}/upload/tmp?ttl=${ttl}`
    : `${API_URL}/upload`

  const { data } = await axios.post(endpoint, form, {
    timeout: 120000,
    maxBodyLength: Infinity,
    maxContentLength: Infinity,
    headers: {
      'User-Agent': 'Yuta-Bot/1.0'
    }
  })

  return data
}

export default {
  name: ['cdn', 'subir', 'upload', 'tmp'],
  description: 'Sube archivos al CDN de Dix',
  category: 'utils',
  ownerOnly: false,

  async run({ sock, from, msg, react, reply, args = [] }) {
    try {
      await react('⏳')

      const cmd = msg.body?.trim()?.split(/\s+/)[0]?.toLowerCase() || ''

      const temporal =
        cmd.includes('tmp') ||
        args.includes('--tmp') ||
        args.includes('-t')

      let ttl = 86400

      if (temporal) {
        const ttlArg = args.find(arg => {
          const value = Number(arg)
          return Number.isInteger(value) && value >= 60 && value <= 172800
        })

        if (ttlArg) ttl = Number(ttlArg)
      }

      let rawMessage = msg.message

      if (rawMessage?.ephemeralMessage) {
        rawMessage = rawMessage.ephemeralMessage.message
      }

      const msgType = getContentType(rawMessage)

      const context = rawMessage?.extendedTextMessage?.contextInfo
      let quotedMessage = context?.quotedMessage

      if (quotedMessage?.ephemeralMessage) {
        quotedMessage = quotedMessage.ephemeralMessage.message
      }

      const quotedType = getContentType(quotedMessage)

      let targetMsg
      let mediaInfo

      if (MEDIA_TYPES[msgType]) {
        targetMsg = msg
        mediaInfo = {
          type: msgType,
          ...MEDIA_TYPES[msgType]
        }
      } else if (quotedMessage && MEDIA_TYPES[quotedType]) {
        targetMsg = {
          key: {
            remoteJid: from,
            id: context.stanzaId,
            participant: context.participant || context.remoteJid
          },
          message: quotedMessage
        }

        mediaInfo = {
          type: quotedType,
          ...MEDIA_TYPES[quotedType]
        }
      }

      if (!targetMsg || !mediaInfo) {
        await react('❌')

        return reply({
          text: '❌ Responde a un archivo o envía uno junto al comando.\n\n' +
            '*Formatos:* Imágenes, vídeos, audios, documentos y stickers.\n\n' +
            '*Comandos:*\n' +
            '• .cdn — Subida permanente\n' +
            '• .tmp — Subida temporal\n' +
            '• .tmp 3600 — Temporal de 1 hora'
        })
      }

      const buffer = await downloadMediaMessage(
        targetMsg,
        'buffer',
        {},
        { sock }
      )

      if (!buffer?.length) {
        throw new Error('No se pudo obtener el archivo.')
      }

      const detected = await fileTypeFromBuffer(buffer)

      const ext = detected?.ext || mediaInfo.ext
      const mime = detected?.mime || mediaInfo.mime

      const filename = `file_${Date.now()}.${ext}`

      const result = await subirDix(
        buffer,
        filename,
        mime,
        temporal,
        ttl
      )

      if (!result?.status || !result?.data?.url) {
        throw new Error(
          result?.message || 'Dix rechazó la subida del archivo.'
        )
      }

      const data = result.data

      const expiration = temporal && data.expires
        ? `\n⏳ *Expira:* ${new Date(data.expires * 1000).toLocaleString('es-CO')}`
        : ''

      const texto = `✅ *ARCHIVO SUBIDO CORRECTAMENTE*

📄 *Nombre:* ${filename}
📦 *Mime:* ${mime}
📏 *Tamaño:* ${(buffer.length / 1024).toFixed(2)} KB
🆔 *Public ID:* ${data.public_id || '-'}
📂 *Tipo:* ${temporal ? 'Temporal' : 'Permanente'}${expiration}

🔗 *URL:*
${data.url}

📥 *URL RAW:*
${data.url}?raw`

      await reply({ text: texto })
      await react('✅')

    } catch (e) {
      console.error('[DIX CDN]', e)

      await react('❌')
      await reply({
        text: `❌ *Error al subir el archivo:*\n${e.response?.data?.message || e.message}`
      })
    }
  }
}
