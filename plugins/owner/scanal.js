
import { inspect } from 'node:util'

const WRAPPERS = [
  'ephemeralMessage',
  'viewOnceMessage',
  'viewOnceMessageV2',
  'viewOnceMessageV2Extension',
  'documentWithCaptionMessage'
]

function findVideo(message, depth = 0) {
  if (!message || depth > 10) return null

  if (message.videoMessage) {
    return {
      path: `videoMessage (nivel ${depth})`,
      video: message.videoMessage
    }
  }

  for (const wrapper of WRAPPERS) {
    const nested = message[wrapper]?.message
    if (!nested) continue

    const result = findVideo(nested, depth + 1)

    if (result) {
      return {
        ...result,
        path: `${wrapper} → ${result.path}`
      }
    }
  }

  return null
}

function findContext(message, depth = 0) {
  if (!message || depth > 10) return null

  for (const [key, value] of Object.entries(message)) {
    if (value?.contextInfo) {
      return {
        source: key,
        context: value.contextInfo
      }
    }
  }

  for (const wrapper of WRAPPERS) {
    const nested = message[wrapper]?.message
    if (!nested) continue

    const result = findContext(nested, depth + 1)
    if (result) return result
  }

  return null
}

function splitText(text, max = 3500) {
  const chunks = []

  while (text.length > max) {
    let index = text.lastIndexOf('\n', max)

    if (index < max / 2) index = max

    chunks.push(text.slice(0, index))
    text = text.slice(index)
  }

  if (text.length) chunks.push(text)

  return chunks
}

function safeInspect(value, depth = 8) {
  return inspect(value, {
    depth,
    colors: false,
    compact: false,
    maxArrayLength: 30,
    maxStringLength: 1500,
    breakLength: 100
  })
}

export default {
  name: ['scanal'],
  description: 'Diagnóstico de mensajes citados',
  category: 'stickers',
  ownerOnly: true,

  async run({ sock, from, msg, args, react, reply }) {
    try {
      await react('🔍')

      const message = msg.message || {}
      const contextResult = findContext(message)
      const context = contextResult?.context || null
      const quoted = context?.quotedMessage || null

      const directVideo = findVideo(message)
      const quotedVideo = findVideo(quoted)

      const report = [
        '🔎 *SCANAL — DEBUG*',
        '',
        '━━ 1. INFORMACIÓN DEL MENSAJE ━━',
        `Chat: ${from}`,
        `ID: ${msg.key?.id || 'No disponible'}`,
        `Participante: ${msg.key?.participant || 'No disponible'}`,
        '',
        '━━ 2. MESSAGE KEYS ━━',
        safeInspect(Object.keys(message), 3),
        '',
        '━━ 3. CONTEXTO ━━',
        `Encontrado: ${Boolean(contextResult)}`,
        `Origen: ${contextResult?.source || 'No encontrado'}`,
        safeInspect(context, 5),
        '',
        '━━ 4. MENSAJE CITADO ━━',
        `Existe: ${Boolean(quoted)}`,
        `Keys: ${safeInspect(quoted ? Object.keys(quoted) : [], 3)}`,
        '',
        '━━ 5. VIDEO DIRECTO ━━',
        `Detectado: ${Boolean(directVideo)}`,
        `Ruta: ${directVideo?.path || 'No detectado'}`,
        '',
        '━━ 6. VIDEO CITADO ━━',
        `Detectado: ${Boolean(quotedVideo)}`,
        `Ruta: ${quotedVideo?.path || 'No detectado'}`,
        '',
        '━━ 7. DATOS DEL VIDEO CITADO ━━',
        safeInspect(quotedVideo?.video || null, 5),
        '',
        '━━ 8. DATOS DEL VIDEO DIRECTO ━━',
        safeInspect(directVideo?.video || null, 5),
        '',
        '━━ 9. MENSAJE COMPLETO ━━',
        safeInspect(message, 10),
        '',
        '━━ 10. MENSAJE CITADO COMPLETO ━━',
        safeInspect(quoted, 10),
        '',
        '━━ 11. ARGUMENTOS ━━',
        safeInspect(args, 3),
        '',
        '━━ FIN DEL DEBUG ━━'
      ].join('\n')

      const chunks = splitText(report)

      for (let i = 0; i < chunks.length; i++) {
        await sock.sendMessage(from, {
          text: `*DEBUG ${i + 1}/${chunks.length}*\n\n${chunks[i]}`
        })
      }

      await react('✅')

    } catch (error) {
      console.error('[SCANAL DEBUG ERROR]', error)

      await react('❌')

      return reply({
        text: `Error ejecutando debug:\n${error.message}`
      })
    }
  }
}
