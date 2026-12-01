import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

import * as Baileys from '@whiskeysockets/baileys'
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

// Ponlo en false cuando termines de depurar
const DEBUG = true

const MAX_SECONDS = 10
const MAX_STICKER_SIZE = 1000 * 1024
const AUDIO_MIMETYPE = 'audio/ogg; codecs=opus'
const ACK_TIMEOUT_MS = 8000

const pendingAudio = new Map()
const PATCHED = Symbol.for('yuta.soundSticker.message134.patched')

// Rutas de subida propias de canales (este Baileys no las trae)
const CHANNEL_ROUTES = {
  'newsletter-image': '/newsletter/newsletter-image',
  'newsletter-audio': '/newsletter/newsletter-audio'
}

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

// ───────────── Subida a canales (sin tocar node_modules) ─────────────

let cachedPathMap = null

async function getMediaPathMap() {
  if (cachedPathMap) return cachedPathMap

  if (Baileys.MEDIA_PATH_MAP) {
    cachedPathMap = Baileys.MEDIA_PATH_MAP
    return cachedPathMap
  }

  // Plan B: importar el módulo de Defaults directamente
  const file = path.join(
    process.cwd(),
    'node_modules/@whiskeysockets/baileys/lib/Defaults/index.js'
  )

  const mod = await import(pathToFileURL(file).href)

  if (!mod.MEDIA_PATH_MAP) {
    throw new Error('No pude acceder a MEDIA_PATH_MAP en esta versión de Baileys.')
  }

  cachedPathMap = mod.MEDIA_PATH_MAP
  return cachedPathMap
}

// Devuelve una función de subida que usa la ruta de canal indicada.
// Solo se agregan claves NUEVAS al mapa, así que las subidas normales
// del bot (chats, grupos) no se ven afectadas.
async function makeChannelUploader(sock, targetType) {
  const map = await getMediaPathMap()

  for (const [key, route] of Object.entries(CHANNEL_ROUTES)) {
    if (map[key] !== route) map[key] = route
  }

  return (filePath, opts) =>
    sock.waUploadToServer(filePath, { ...opts, mediaType: targetType })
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
    `directPath: ${m.directPath ? String(m.directPath).slice(0, 48) : 'NO'}`,
    `fileSha256: ${len(m.fileSha256)}`,
    `fileEncSha256: ${len(m.fileEncSha256)}`,
    `mediaKey: ${len(m.mediaKey)}`,
    `fileLength: ${m.fileLength ?? 'NO'}`,
    `mimetype: ${m.mimetype ?? 'NO'}`
  ].join(' | ')
}

// Busca la etiqueta del campo 134 (varint 1074 = B2 08)
function hasField134(buf) {
  for (let i = 0; i < buf.length - 1; i++) {
    if (buf[i] === 0xB2 && buf[i + 1] === 0x08) return true
  }
  return false
}

// Envía el mensaje y espera el ACK del servidor para saber si lo aceptó
function sendAndWait(sock, channelId, message, messageId) {
  return new Promise((resolve) => {
    let finished = false
    let timer = null

    const onAck = (node) => {
      if (node?.attrs?.id !== messageId) return
      finish({ error: node.attrs.error || null, attrs: node.attrs })
    }

    const finish = (result) => {
      if (finished) return
      finished = true
      clearTimeout(timer)
      try { sock.ws?.off?.('CB:ack,class:message', onAck) } catch {}
      resolve(result)
    }

    timer = setTimeout(
      () => finish({ error: 'timeout (sin ACK)', attrs: null }),
      ACK_TIMEOUT_MS
    )

    sock.ws?.on?.('CB:ack,class:message', onAck)

    sock
      .relayMessage(channelId, message, { messageId })
      .catch((e) => finish({ error: `relay: ${e.message}`, attrs: null }))
  })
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
  dbg,
  plano
) {
  installAudioPatch()

  dbg(
    `Baileys: ${getBaileysVersion()}\n` +
    `Parche encode aplicado: ${!!proto.Message.encode[PATCHED]}\n` +
    `Canal: ${channelId}\n` +
    `webp: ${Math.round(webpBuffer.length / 1024)} KB | ogg: ${Math.round(oggBuffer.length / 1024)} KB\n` +
    `Modo: ${plano ? 'CONTROL (sticker plano, sin audio)' : 'sticker con audio'}\n` +
    `Rutas de canal: sticker → ${CHANNEL_ROUTES['newsletter-image']} | audio → ${CHANNEL_ROUTES['newsletter-audio']}`
  )

  if (!sock.waUploadToServer) {
    throw new Error(
      'No existe waUploadToServer en esta versión de Baileys.'
    )
  }

  // El sticker (webp) se sube a la ruta de imágenes de canal
  const stickerUploader = await makeChannelUploader(sock, 'newsletter-image')

  const uploadedSticker = await prepareWAMessageMedia(
    {
      sticker: webpBuffer,
      isAnimated: true
    },
    {
      upload: stickerUploader,
      jid: channelId
    }
  )

  const sticker = uploadedSticker?.stickerMessage

  dbg(`🖼️ STICKER\n${describeMedia(sticker)}`)

  if (!sticker?.fileSha256 || !sticker?.directPath) {
    throw new Error(
      'La subida del sticker no devolvió los datos necesarios.'
    )
  }

  sticker.isAnimated = true

  const hash = Buffer
    .from(sticker.fileSha256)
    .toString('base64')

  // Intenta enviar y devuelve si el servidor lo aceptó
  const trySend = async (label, audioBytes) => {
    if (audioBytes) {
      pendingAudio.set(hash, audioBytes)
    } else {
      pendingAudio.delete(hash)
    }

    try {
      const generated = generateWAMessageFromContent(
        channelId,
        { stickerMessage: sticker },
        { userJid: sock.user?.id }
      )

      if (!generated?.message || !generated?.key?.id) {
        throw new Error('No se pudo construir el mensaje.')
      }

      let encInfo = ''

      try {
        const enc = Buffer.from(
          proto.Message.encode(generated.message).finish()
        )
        encInfo = `${enc.length} bytes | campo 134: ${hasField134(enc)}`
      } catch (e) {
        encInfo = `error: ${e.message}`
      }

      const res = await sendAndWait(
        sock,
        channelId,
        generated.message,
        generated.key.id
      )

      dbg(
        `➡️ ${label}\n` +
        `encode: ${encInfo}\n` +
        `ACK: ${res.error ? `❌ ERROR ${res.error}` : '✅ aceptado'}` +
        (res.attrs ? `\n${JSON.stringify(res.attrs)}` : '')
      )

      return { ok: !res.error, id: generated.key.id }

    } finally {
      pendingAudio.delete(hash)
    }
  }

  // CONTROL: sticker normal sin audio
  if (plano) {
    const r = await trySend('CONTROL: sticker plano (sin audio)', null)

    if (!r.ok) {
      throw new Error(
        'El canal rechazó incluso el sticker sin audio (ruta de subida, permisos del bot o del canal).'
      )
    }

    return r.id
  }

  // El audio se sube a la ruta de audio de canal (sin cifrar)
  const audioUploader = await makeChannelUploader(sock, 'newsletter-audio')

  const uploadedAudio = await prepareWAMessageMedia(
    {
      audio: oggBuffer,
      mimetype: AUDIO_MIMETYPE,
      ptt: false
    },
    {
      upload: audioUploader,
      jid: channelId
    }
  )

  const audio = uploadedAudio?.audioMessage

  dbg(`🔊 AUDIO (ruta de canal)\n${describeMedia(audio)}`)

  if (!audio?.directPath || !audio?.fileSha256) {
    throw new Error(
      'Faltan los datos esenciales de la subida del audio.'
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

  const base = {
    url: audio.url || undefined,
    mimetype: AUDIO_MIMETYPE,
    fileSha256: audio.fileSha256,
    fileLength: audio.fileLength,
    seconds,
    ptt: false,
    directPath: audio.directPath,
    waveform
  }

  const variants = [
    [
      'VARIANTE A: audio de canal + fileEncSha256 = fileSha256',
      { ...base, fileEncSha256: audio.fileSha256 }
    ],
    [
      'VARIANTE B: audio de canal sin fileEncSha256',
      { ...base }
    ]
  ]

  for (const [label, fields] of variants) {
    const audioBytes = proto.Message.AudioMessage
      .encode(proto.Message.AudioMessage.create(fields))
      .finish()

    const r = await trySend(label, audioBytes)

    if (r.ok) return r.id
  }

  throw new Error(
    'El servidor rechazó todas las variantes (mira el debug).'
  )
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

    const debugLines = []

    const dbg = (text) => {
      console.log('[SCANAL][DBG]', text)
      debugLines.push(text)
    }

    const flushDebug = async () => {
      if (!DEBUG || !debugLines.length) return

      try {
        await sock.sendMessage(
          from,
          { text: `🛠️ [DEBUG scanal]\n\n${debugLines.join('\n\n')}` },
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
          'Uso: .scanal https://whatsapp.com/channel/ID  (agrega "plano" para probar sin audio)'
        )
      }

      const plano = params.some(
        arg => String(arg).toLowerCase() === 'plano'
      )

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
        dbg,
        plano
      )

      await react('✅')

      return reply({
        text:
          `✅ ${plano ? 'Sticker plano' : 'Sticker con audio'} aceptado por el servidor.\n\n` +
          `Canal: ${metadata.name || metadata.id}\n` +
          `ID: ${messageId}`
      })

    } catch (error) {
      console.error('[SCANAL]', error)

      dbg(
        `💥 ERROR: ${error.message}\n` +
        `${String(error.stack || '').split('\n').slice(1, 5).join('\n')}`
      )

      await react('❌')

      return reply({
        text: `❌ No se pudo publicar el sticker.\n${error.message}`
      })

    } finally {
      await flushDebug()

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