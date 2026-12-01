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
  generateWAMessageFromContent,
  jidNormalizedUser
} from '@whiskeysockets/baileys'

const execFileAsync = promisify(execFile)

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const tmp = path.join(__dirname, '../../tmp')

if (!fs.existsSync(tmp)) {
  fs.mkdirSync(tmp, { recursive: true })
}

// Ponlo en false cuando termines de depurar
const DEBUG = true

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

function encodeLengthDelimited(field, data) {
  return Buffer.concat([
    encodeVarint((field << 3) | 2),
    encodeVarint(data.length),
    data
  ])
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

// ───────────── Helpers de debug ─────────────

function getBaileysVersion() {
  try {
    const p = path.join(
      process.cwd(),
      'node_modules/@whiskeysockets/baileys/package.json'
    )
    const j = JSON.parse(fs.readFileSync(p, 'utf8'))
    return `${j.name}@${j.version}`
  } catch {
    return 'desconocida'
  }
}

function describeMedia(m) {
  if (!m) return 'null'

  const len = (v) => (v == null ? 'NO' : (v.length ?? 'sí'))

  return [
    `url: ${m.url ? 'sí' : 'NO'}`,
    `directPath: ${m.directPath ? 'sí' : 'NO'}`,
    `fileSha256: ${len(m.fileSha256)}`,
    `fileEncSha256: ${len(m.fileEncSha256)}`,
    `mediaKey: ${len(m.mediaKey)}`,
    `fileLength: ${m.fileLength ?? 'NO'}`,
    `mimetype: ${m.mimetype ?? 'NO'}`
  ].join('\n')
}

// Busca la etiqueta del campo 134 (varint 1074 = B2 08)
function hasField134(buf) {
  for (let i = 0; i < buf.length - 1; i++) {
    if (buf[i] === 0xB2 && buf[i + 1] === 0x08) return true
  }
  return false
}

// Escucha el ack/errores del servidor para este mensaje
function listenServerReply(sock, msgId, dbg) {
  const handlers = []

  try {
    const onAck = (node) => {
      if (node?.attrs?.id !== msgId) return
      dbg(`📨 ACK del servidor:\n${JSON.stringify(node.attrs)}`)
    }
    sock.ws?.on?.('CB:ack,class:message', onAck)
    handlers.push(() => sock.ws?.off?.('CB:ack,class:message', onAck))
  } catch (e) {
    dbg(`No pude escuchar ACK: ${e.message}`)
  }

  try {
    const onUpdate = (updates) => {
      for (const u of updates || []) {
        if (u?.key?.id !== msgId) continue
        dbg(`📬 messages.update:\n${JSON.stringify(u.update || {})}`)
      }
    }
    sock.ev.on('messages.update', onUpdate)
    handlers.push(() => sock.ev.off('messages.update', onUpdate))
  } catch (e) {
    dbg(`No pude escuchar messages.update: ${e.message}`)
  }

  return () => {
    for (const off of handlers) {
      try { off() } catch {}
    }
  }
}

// ───────────── Parche de encode ─────────────

function installAudioPatch() {
  const Message = proto.Message

  if (Message.encode[PATCHED]) return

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

    const normalMessage = { ...message }
    delete normalMessage.stickerMessage

    const result = originalEncode.call(
      this,
      normalMessage,
      writer
    )

    const stickerBytes = proto.Message.StickerMessage
      .encode(sticker)
      .finish()

    const stickerWithAudio = Buffer.concat([
      stickerBytes,
      encodeVarint(192),
      encodeVarint(0),
      encodeLengthDelimited(26, audioBytes)
    ])

    const innerMessage = encodeLengthDelimited(
      26,
      stickerWithAudio
    )

    const wrapper = encodeLengthDelimited(
      1,
      innerMessage
    )

    result.uint32(1074).bytes(wrapper)

    return result
  }

  patchedEncode[PATCHED] = true
  Message.encode = patchedEncode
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
  oggPath,
  dbg
) {
  installAudioPatch()

  await dbg(
    `Baileys: ${getBaileysVersion()}\n` +
    `waUploadToServer: ${typeof sock.waUploadToServer}\n` +
    `relayMessage: ${typeof sock.relayMessage}\n` +
    `Parche encode aplicado: ${!!proto.Message.encode[PATCHED]}\n` +
    `Canal: ${channelId}\n` +
    `Tamaño webp: ${Math.round(webpBuffer.length / 1024)} KB\n` +
    `Tamaño ogg: ${Math.round(oggBuffer.length / 1024)} KB`
  )

  if (!sock.waUploadToServer) {
    throw new Error(
      'No existe waUploadToServer en esta versión de Baileys.'
    )
  }

  // El audio se sube CIFRADO usando un jid que NO es de canal.
  const audioUploadJid = sock.user?.id
    ? jidNormalizedUser(sock.user.id)
    : channelId

  const uploadedAudio = await prepareWAMessageMedia(
    {
      audio: oggBuffer,
      mimetype: AUDIO_MIMETYPE,
      ptt: false
    },
    {
      upload: sock.waUploadToServer,
      jid: audioUploadJid
    }
  )

  const audio = uploadedAudio?.audioMessage

  await dbg(
    `🔊 AUDIO subido con jid: ${audioUploadJid}\n` +
    `Claves devueltas: ${Object.keys(uploadedAudio || {}).join(', ') || 'ninguna'}\n` +
    describeMedia(audio)
  )

  if (!audio) {
    throw new Error('Baileys no devolvió audioMessage.')
  }

  if (
    !audio.directPath ||
    !audio.fileSha256 ||
    !audio.fileEncSha256 ||
    !audio.mediaKey
  ) {
    throw new Error(
      'Faltan los datos esenciales de la subida del audio.'
    )
  }

  // El sticker sí se sube con el jid del canal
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

  const sticker = uploadedSticker?.stickerMessage

  await dbg(
    `🖼️ STICKER subido con jid: ${channelId}\n` +
    `Claves devueltas: ${Object.keys(uploadedSticker || {}).join(', ') || 'ninguna'}\n` +
    describeMedia(sticker)
  )

  if (!sticker?.fileSha256 || !sticker?.directPath) {
    throw new Error(
      'La subida del sticker no devolvió los datos necesarios.'
    )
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

  const audioMessage = proto.Message.AudioMessage.create({
    url: audio.url || undefined,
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

  let stopListening = () => {}

  try {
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

    // Prueba de codificación: con y sin el audio pendiente
    let plainSize = 0
    let patchedSize = 0
    let plainHas = false
    let patchedHas = false

    try {
      pendingAudio.delete(hash)
      const plain = Buffer.from(
        proto.Message.encode(generated.message).finish()
      )
      plainSize = plain.length
      plainHas = hasField134(plain)

      pendingAudio.set(hash, audioBytes)
      const patched = Buffer.from(
        proto.Message.encode(generated.message).finish()
      )
      patchedSize = patched.length
      patchedHas = hasField134(patched)
    } catch (e) {
      await dbg(`Error en prueba de encode: ${e.message}`)
      pendingAudio.set(hash, audioBytes)
    }

    await dbg(
      `🧪 PRUEBA DE ENCODE\n` +
      `Sin audio: ${plainSize} bytes | campo 134: ${plainHas}\n` +
      `Con audio: ${patchedSize} bytes | campo 134: ${patchedHas}\n` +
      `audioBytes: ${audioBytes.length} bytes\n` +
      `Claves del mensaje: ${Object.keys(generated.message).join(', ')}\n` +
      `ID del mensaje: ${generated.key.id}`
    )

    stopListening = listenServerReply(sock, generated.key.id, dbg)

    await sock.relayMessage(
      channelId,
      generated.message,
      {
        messageId: generated.key.id
      }
    )

    await dbg('✅ relayMessage terminó sin lanzar error. Esperando respuesta del servidor (6 s)...')

    await new Promise((r) => setTimeout(r, 6000))

    return generated.key.id

  } finally {
    stopListening()
    pendingAudio.delete(hash)
  }
}

export default {
  name: ['scanal'],
  description: 'Publica stickers animados con audio en canales',
  category: 'stickers',
  ownerOnly: false,

  async run({ sock, from, msg, args, react, reply }) {
    const id = crypto.randomBytes(8).toString('hex')

    const input = path.join(tmp, `scanal_${id}.mp4`)
    const webpPath = path.join(tmp, `scanal_${id}.webp`)
    const oggPath = path.join(tmp, `scanal_${id}.ogg`)

    const dbg = async (text) => {
      console.log('[SCANAL][DBG]', text)
      if (!DEBUG) return
      try {
        await sock.sendMessage(
          from,
          { text: `🛠️ [DEBUG scanal]\n${text}` },
          { quoted: msg }
        )
      } catch (e) {
        console.error('[SCANAL][DBG] No se pudo enviar debug:', e)
      }
    }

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

      const message = msg.message || {}
      const context = getContext(message)
      const quoted = context?.quotedMessage

      const directVideo = findVideo(message)
      const quotedVideo = findVideo(quoted)

      const video = directVideo || quotedVideo

      if (!video) {
        throw new Error(
          'No se detectó ningún video. Responde directamente a un video con audio.'
        )
      }

      if (!directVideo && !context?.stanzaId) {
        throw new Error('No se encontró el ID del video citado.')
      }

      const metadata = await sock.newsletterMetadata(
        'invite',
        channelCode
      )

      if (!metadata?.id) {
        throw new Error('No se pudo obtener el ID del canal.')
      }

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

      const duration = await probeVideo(input)

      const converted = await convertVideo(
        input,
        webpPath,
        oggPath,
        duration
      )

      const messageId = await createSoundSticker(
        sock,
        metadata.id,
        converted.webp,
        converted.ogg,
        oggPath,
        dbg
      )

      await react('✅')

      return reply({
        text:
          `✅ Sticker con audio publicado.\n\n` +
          `Canal: ${metadata.name || metadata.id}\n` +
          `ID: ${messageId}`
      })

    } catch (error) {
      console.error('[SCANAL]', error)

      await dbg(
        `💥 ERROR: ${error.message}\n\n` +
        `${String(error.stack || '').split('\n').slice(0, 6).join('\n')}`
      )

      await react('❌')

      return reply({
        text: `❌ No se pudo publicar el sticker.\n${error.message}`
      })

    } finally {
      for (const file of [input, webpPath, oggPath]) {
        try {
          if (fs.existsSync(file)) {
            fs.unlinkSync(file)
          }
        } catch (error) {
          console.error('[SCANAL] Error eliminando temporal:', error)
        }
      }
    }
  }
}