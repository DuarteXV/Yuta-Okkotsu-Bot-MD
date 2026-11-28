
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

import {
  downloadMediaMessage,
  proto,
  prepareWAMessageMedia,
  generateWAMessageFromContent
} from '@whiskeysockets/baileys'

const execFileAsync = promisify(execFile)

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const tmp = path.join(__dirname, '../../tmp')

if (!fs.existsSync(tmp)) {
  fs.mkdirSync(tmp, { recursive: true })
}

const MAX_SECONDS = 10
const MAX_STICKER_SIZE = 1000 * 1024
const AUDIO_MIMETYPE = 'audio/ogg; codecs=opus'

const pendingAudio = new Map()
const PATCHED = Symbol.for('yuta.soundSticker.message134.patched')

const WRAPPERS = [
  'ephemeralMessage',
  'viewOnceMessage',
  'viewOnceMessageV2',
  'viewOnceMessageV2Extension',
  'documentWithCaptionMessage'
]

let currentStage = 'Inicializando'

function log(...args) {
  console.log('[SCANAL]', ...args)
}

// Codifica un número como varint protobuf.
function encodeVarint(value) {
  const bytes = []

  let n = BigInt(value)

  while (n > 127n) {
    bytes.push(Number(n & 127n) | 128)
    n >>= 7n
  }

  bytes.push(Number(n))

  return Buffer.from(bytes)
}

// Codifica un campo protobuf de tipo length-delimited.
function encodeLengthDelimited(field, data) {
  return Buffer.concat([
    encodeVarint((field << 3) | 2),
    encodeVarint(data.length),
    data
  ])
}

async function chatDebug(sock, jid, message) {
  try {
    await sock.sendMessage(jid, {
      text: `🔧 *SCANAL DEBUG*\n${message}`
    })
  } catch (error) {
    log('No se pudo enviar debug:', error.message)
  }
}

function getChannelCode(url) {
  try {
    const parsed = new URL(url)

    if (
      !['whatsapp.com', 'www.whatsapp.com'].includes(
        parsed.hostname.toLowerCase()
      )
    ) return null

    return parsed.pathname.match(
      /^\/channel\/([a-zA-Z0-9]+)\/?$/
    )?.[1] || null
  } catch {
    return null
  }
}

function findVideo(message, depth = 0) {
  if (!message || depth > 10) return null

  if (message.videoMessage) {
    return message.videoMessage
  }

  for (const wrapper of WRAPPERS) {
    const nested = message[wrapper]?.message
    if (!nested) continue

    const result = findVideo(nested, depth + 1)
    if (result) return result
  }

  return null
}

function getContext(message) {
  if (!message) return null

  if (message.extendedTextMessage?.contextInfo) {
    return message.extendedTextMessage.contextInfo
  }

  for (const wrapper of WRAPPERS) {
    const nested = message[wrapper]?.message
    const result = getContext(nested)

    if (result) return result
  }

  return null
}

/*
 * Estructura que se inyecta:
 *
 * Message
 * └── 134: FutureProofMessage
 *     └── 1: Message
 *         └── 26: StickerMessage
 *             ├── campos normales del sticker
 *             ├── 24: 0
 *             └── 26: AudioMessage
 *
 * Se modifica Message.encode, no StickerMessage.encode.
 */
function installAudioPatch() {
  const Message = proto.Message

  if (Message.encode[PATCHED]) {
    return
  }

  const originalEncode = Message.encode

  function patchedEncode(message, writer) {
    const sticker = message?.stickerMessage

    if (!sticker?.fileSha256) {
      return originalEncode.call(this, message, writer)
    }

    const hash = Buffer
      .from(sticker.fileSha256)
      .toString('base64')

    const audioBytes = pendingAudio.get(hash)

    if (!audioBytes) {
      return originalEncode.call(this, message, writer)
    }

    /*
     * Evitamos que el encoder normal escriba el sticker
     * como campo 26 directamente.
     */
    const normalMessage = { ...message }
    delete normalMessage.stickerMessage

    const result = originalEncode.call(
      this,
      normalMessage,
      writer
    )

    /*
     * StickerMessage normal.
     */
    const stickerBytes = proto.Message.StickerMessage
      .encode(sticker)
      .finish()

    /*
     * Campo 24: varint 0.
     * Campo 26: AudioMessage.
     */
    const stickerWithAudio = Buffer.concat([
      stickerBytes,
      encodeVarint(192),
      encodeVarint(0),
      encodeLengthDelimited(26, audioBytes)
    ])

    /*
     * Message interno:
     * campo 26 = StickerMessage.
     */
    const innerMessage = encodeLengthDelimited(
      26,
      stickerWithAudio
    )

    /*
     * FutureProofMessage:
     * campo 1 = Message interno.
     */
    const wrapper = encodeLengthDelimited(
      1,
      innerMessage
    )

    /*
     * Message exterior:
     * campo 134 = FutureProofMessage.
     *
     * 134 * 8 + 2 = 1074.
     */
    result.uint32(1074).bytes(wrapper)

    return result
  }

  patchedEncode[PATCHED] = true
  Message.encode = patchedEncode

  log('Parche protobuf campo 134 instalado')
}

async function probeVideo(file) {
  const { stdout } = await execFileAsync('ffprobe', [
    '-v', 'error',
    '-show_entries', 'format=duration:stream=codec_type',
    '-of', 'json',
    file
  ])

  const data = JSON.parse(stdout)
  const duration = Number(data.format?.duration)

  const hasVideo = data.streams?.some(
    stream => stream.codec_type === 'video'
  )

  const hasAudio = data.streams?.some(
    stream => stream.codec_type === 'audio'
  )

  if (!hasVideo) {
    throw new Error('El archivo no contiene video.')
  }

  if (!hasAudio) {
    throw new Error('El video no contiene audio.')
  }

  if (!Number.isFinite(duration) || duration <= 0) {
    throw new Error('No se pudo detectar la duración.')
  }

  return Math.min(duration, MAX_SECONDS)
}

async function convertVideo(input, webpPath, oggPath, duration) {
  const presets = [
    { fps: 12, quality: 55, scale: 512 },
    { fps: 12, quality: 45, scale: 512 },
    { fps: 10, quality: 40, scale: 480 },
    { fps: 8, quality: 35, scale: 448 },
    { fps: 8, quality: 30, scale: 416 },
    { fps: 6, quality: 28, scale: 384 }
  ]

  let stickerSize = 0
  let completed = false

  for (const preset of presets) {
    await execFileAsync('ffmpeg', [
      '-y',
      '-i', input,
      '-t', String(duration),
      '-an',
      '-vf',
      `fps=${preset.fps},scale=${preset.scale}:${preset.scale}:force_original_aspect_ratio=decrease,pad=${preset.scale}:${preset.scale}:(ow-iw)/2:(oh-ih)/2:color=0x00000000`,
      '-c:v', 'libwebp',
      '-lossless', '0',
      '-q:v', String(preset.quality),
      '-compression_level', '6',
      '-loop', '0',
      '-vsync', '0',
      '-f', 'webp',
      webpPath
    ])

    stickerSize = fs.statSync(webpPath).size

    log('Compresión:', preset, stickerSize)

    if (stickerSize <= MAX_STICKER_SIZE) {
      completed = true
      break
    }
  }

  if (!completed) {
    throw new Error(
      `No se pudo comprimir el sticker. Tamaño: ${Math.round(stickerSize / 1024)} KB`
    )
  }

  await execFileAsync('ffmpeg', [
    '-y',
    '-i', input,
    '-map', '0:a:0',
    '-t', String(duration),
    '-vn',
    '-af', 'aresample=48000:async=1:first_pts=0',
    '-c:a', 'libopus',
    '-b:a', '48k',
    '-vbr', 'on',
    '-compression_level', '10',
    '-ar', '48000',
    '-ac', '1',
    '-application', 'audio',
    '-frame_duration', '20',
    '-map_metadata', '-1',
    '-f', 'ogg',
    oggPath
  ])

  return {
    webp: fs.readFileSync(webpPath),
    ogg: fs.readFileSync(oggPath)
  }
}

async function createWaveform(oggPath) {
  const { stdout } = await execFileAsync('ffmpeg', [
    '-v', 'error',
    '-i', oggPath,
    '-map', '0:a:0',
    '-f', 's16le',
    '-acodec', 'pcm_s16le',
    '-ac', '1',
    '-ar', '8000',
    'pipe:1'
  ], {
    encoding: 'buffer',
    maxBuffer: 10 * 1024 * 1024
  })

  const pcm = stdout
  const bars = 64
  const samples = Math.floor(pcm.length / 2)
  const values = new Array(bars).fill(0)

  if (!samples) return Buffer.from(values)

  for (let bar = 0; bar < bars; bar++) {
    const start = Math.floor(bar * samples / bars)
    const end = Math.floor((bar + 1) * samples / bars)

    let sum = 0

    for (let i = start; i < end; i++) {
      sum += Math.abs(pcm.readInt16LE(i * 2))
    }

    values[bar] = end > start
      ? sum / (end - start)
      : 0
  }

  const peak = Math.max(...values) || 1

  return Buffer.from(
    values.map(value =>
      Math.max(0, Math.min(100, Math.round(value / peak * 100)))
    )
  )
}

async function createSoundSticker(
  sock,
  channelId,
  webpBuffer,
  oggBuffer,
  oggPath
) {
  installAudioPatch()

  if (!sock.waUploadToServer) {
    throw new Error(
      'No existe waUploadToServer en esta versión de Baileys.'
    )
  }

  currentStage = 'Subiendo audio'

  const uploadedAudio = await prepareWAMessageMedia(
    {
      audio: oggBuffer,
      mimetype: AUDIO_MIMETYPE,
      ptt: false
    },
    {
      upload: sock.waUploadToServer,
      jid: channelId
    }
  )

  const audio = uploadedAudio.audioMessage

  if (!audio?.url || !audio?.mediaKey || !audio?.fileSha256) {
    throw new Error('La subida del audio no devolvió los datos necesarios.')
  }

  currentStage = 'Subiendo sticker'

  const uploadedSticker = await prepareWAMessageMedia(
    {
      sticker: webpBuffer,
      isAnimated: true
    },
    {
      upload: sock.waUploadToServer,
      jid: channelId
    }
  )

  const sticker = uploadedSticker.stickerMessage

  if (!sticker?.fileSha256 || !sticker?.url) {
    throw new Error('La subida del sticker no devolvió los datos necesarios.')
  }

  const waveform = await createWaveform(oggPath)

  const { stdout } = await execFileAsync('ffprobe', [
    '-v', 'error',
    '-show_entries', 'format=duration',
    '-of', 'default=noprint_wrappers=1:nokey=1',
    oggPath
  ])

  const seconds = Math.max(
    1,
    Math.ceil(Number(stdout.trim()) || 1)
  )

  /*
   * AudioMessage utilizado dentro del StickerMessage.
   * No debe ser una nota de voz.
   */
  const audioMessage = proto.Message.AudioMessage.create({
    url: audio.url,
    mimetype: AUDIO_MIMETYPE,
    fileSha256: audio.fileSha256,
    fileLength: audio.fileLength,
    seconds,
    ptt: false,
    mediaKey: audio.mediaKey,
    fileEncSha256: audio.fileEncSha256,
    directPath: audio.directPath,
    mediaKeyTimestamp: audio.mediaKeyTimestamp ||
      Math.floor(Date.now() / 1000),
    waveform
  })

  const audioBytes = proto.Message.AudioMessage
    .encode(audioMessage)
    .finish()

  sticker.isAnimated = true

  const hash = Buffer
    .from(sticker.fileSha256)
    .toString('base64')

  pendingAudio.set(hash, audioBytes)

  try {
    currentStage = 'Construyendo mensaje compuesto'

    const generated = generateWAMessageFromContent(
      channelId,
      {
        stickerMessage: sticker
      },
      {
        userJid: sock.user?.id
      }
    )

    if (!generated?.message || !generated?.key?.id) {
      throw new Error('No se pudo construir el mensaje.')
    }

    currentStage = 'Enviando mensaje al canal'

    await sock.relayMessage(
      channelId,
      generated.message,
      {
        messageId: generated.key.id
      }
    )

    return generated.key.id

  } finally {
    pendingAudio.delete(hash)
  }
}

export default {
  name: ['scanal'],
  description: 'Publica stickers animados con audio en canales',
  category: 'stickers',
  ownerOnly: true,

  async run({ sock, from, msg, args, react, reply }) {
    const id = crypto.randomBytes(8).toString('hex')

    const input = path.join(tmp, `scanal_${id}.mp4`)
    const webpPath = path.join(tmp, `scanal_${id}.webp`)
    const oggPath = path.join(tmp, `scanal_${id}.ogg`)

    currentStage = 'Iniciando'

    try {
      await react('⏳')

      const params = Array.isArray(args)
        ? args
        : String(args || '').split(/\s+/)

      const channelUrl = params.find(arg => getChannelCode(arg))

      if (!channelUrl) {
        throw new Error(
          'Uso: .scanal https://whatsapp.com/channel/ID'
        )
      }

      const channelCode = getChannelCode(channelUrl)

      currentStage = 'Buscando video citado'

      const message = msg.message || {}
      const context = getContext(message)
      const quoted = context?.quotedMessage

      const directVideo = findVideo(message)
      const quotedVideo = findVideo(quoted)

      const video = directVideo || quotedVideo

      log('Mensaje:', Object.keys(message))
      log('Contexto:', Boolean(context))
      log('Video directo:', Boolean(directVideo))
      log('Video citado:', Boolean(quotedVideo))

      await chatDebug(
        sock,
        from,
        `Etapa: detección de video\n` +
        `Video directo: ${Boolean(directVideo)}\n` +
        `Video citado: ${Boolean(quotedVideo)}`
      )

      if (!video) {
        throw new Error(
          'No se detectó ningún video. Responde directamente a un video con audio.'
        )
      }

      if (!directVideo && !context?.stanzaId) {
        throw new Error('No se encontró el ID del video citado.')
      }

      currentStage = 'Obteniendo información del canal'

      const metadata = await sock.newsletterMetadata(
        'invite',
        channelCode
      )

      if (!metadata?.id) {
        throw new Error('No se pudo obtener el ID del canal.')
      }

      log('Canal:', metadata.id)

      currentStage = 'Descargando video'

      await chatDebug(sock, from, 'Descargando video citado...')

      const target = directVideo
        ? msg
        : {
            key: {
              remoteJid: from,
              id: context.stanzaId,
              participant: context.participant
            },
            message: quoted
          }

      const videoBuffer = await downloadMediaMessage(
        target,
        'buffer',
        {},
        {
          reuploadRequest: sock.updateMediaMessage
        }
      )

      if (!videoBuffer?.length) {
        throw new Error('La descarga del video devolvió un archivo vacío.')
      }

      fs.writeFileSync(input, videoBuffer)

      log('Video descargado:', videoBuffer.length, 'bytes')

      await chatDebug(
        sock,
        from,
        `Video descargado: ${(videoBuffer.length / 1024).toFixed(1)} KB`
      )

      currentStage = 'Analizando video'

      const duration = await probeVideo(input)

      log('Duración procesada:', duration)

      currentStage = 'Convirtiendo video y audio'

      await chatDebug(
        sock,
        from,
        `Convirtiendo video y audio...\nDuración máxima: ${duration} segundos.`
      )

      const converted = await convertVideo(
        input,
        webpPath,
        oggPath,
        duration
      )

      log('WebP:', converted.webp.length)
      log('OGG:', converted.ogg.length)

      currentStage = 'Preparando sticker con audio'

      await chatDebug(
        sock,
        from,
        `Conversión completada.\n` +
        `WebP: ${(converted.webp.length / 1024).toFixed(1)} KB\n` +
        `OGG: ${(converted.ogg.length / 1024).toFixed(1)} KB`
      )

      currentStage = 'Publicando en canal'

      await chatDebug(
        sock,
        from,
        'Subiendo los archivos y construyendo el mensaje con audio...'
      )

      const messageId = await createSoundSticker(
        sock,
        metadata.id,
        converted.webp,
        converted.ogg,
        oggPath
      )

      log('Relay ejecutado. ID:', messageId)

      await react('✅')

      await chatDebug(
        sock,
        from,
        `Relay completado.\nID: ${messageId}\n` +
        `El servidor aceptó el envío. Comprueba la reproducción en el canal.`
      )

      return reply({
        text:
          `✅ Solicitud de publicación enviada.\n\n` +
          `Canal: ${metadata.name || metadata.id}\n` +
          `ID: ${messageId}\n\n` +
          `Verifica en el canal que el sticker conserve el audio.`
      })

    } catch (error) {
      log('ERROR:', error)
      log('ETAPA:', currentStage)

      await react('❌')

      await chatDebug(
        sock,
        from,
        `❌ Error en SCANAL\n\n` +
        `Etapa: ${currentStage}\n` +
        `Error: ${error.message}`
      )

      return reply({
        text:
          `❌ *SCANAL ERROR*\n\n` +
          `Etapa: ${currentStage}\n` +
          `Error: ${error.message}\n\n` +
          `Revisa también la consola del bot para más detalles.`
      })

    } finally {
      for (const file of [input, webpPath, oggPath]) {
        try {
          if (fs.existsSync(file)) {
            fs.unlinkSync(file)
          }
        } catch (error) {
          log('No se pudo eliminar temporal:', file, error.message)
        }
      }
    }
  }
}
