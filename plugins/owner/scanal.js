
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

import {
  downloadMediaMessage,
  proto,
  prepareWAMessageMedia
} from '@whiskeysockets/baileys'

const execFileAsync = promisify(execFile)
const __dirname = path.dirname(fileURLToPath(import.meta.url))
const tmp = path.join(__dirname, '../../tmp')

if (!fs.existsSync(tmp)) fs.mkdirSync(tmp, { recursive: true })

const MAX_SECONDS = 10
const MAX_STICKER_SIZE = 1000 * 1024
const AUDIO_MIMETYPE = 'audio/ogg; codecs=opus'

const pendingAudio = new Map()
const PATCHED = Symbol.for('yuta.soundSticker.patched')

function keyOf(hash) {
  return Buffer.from(hash).toString('base64')
}

function installAudioPatch() {
  const StickerMessage = proto.Message.StickerMessage

  if (StickerMessage.encode[PATCHED]) return

  const originalEncode = StickerMessage.encode

  const patchedEncode = function (message, writer) {
    const result = originalEncode.call(this, message, writer)

    if (message?.fileSha256) {
      const audio = pendingAudio.get(keyOf(message.fileSha256))
      if (audio) result.uint32(210).bytes(audio)
    }

    return result
  }

  patchedEncode[PATCHED] = true
  StickerMessage.encode = patchedEncode
}

function getChannelCode(url) {
  try {
    const parsed = new URL(url)

    if (!['whatsapp.com', 'www.whatsapp.com'].includes(parsed.hostname)) {
      return null
    }

    return parsed.pathname.match(/^\/channel\/([a-zA-Z0-9]+)\/?$/)?.[1] || null
  } catch {
    return null
  }
}

async function addExif(buffer) {
  const { default: webp } = await import('node-webpmux')
  const img = new webp.Image()

  const json = {
    'sticker-pack-id': crypto.randomBytes(16).toString('hex'),
    'sticker-pack-name': 'Yuta Sound Stickers',
    'sticker-pack-publisher': 'Yuta Bot',
    emojis: ['🔊']
  }

  const attr = Buffer.from([
    0x49, 0x49, 0x2A, 0x00,
    0x08, 0x00, 0x00, 0x00,
    0x01, 0x00, 0x41, 0x57,
    0x07, 0x00, 0x00, 0x00,
    0x00, 0x00, 0x16, 0x00,
    0x00, 0x00
  ])

  const jsonBuffer = Buffer.from(JSON.stringify(json))
  const exif = Buffer.concat([attr, jsonBuffer])
  exif.writeUIntLE(jsonBuffer.length, 14, 4)

  await img.load(buffer)
  img.exif = exif

  return img.save(null)
}

async function probeVideo(input) {
  const { stdout } = await execFileAsync('ffprobe', [
    '-v', 'error',
    '-show_entries', 'format=duration:stream=codec_type',
    '-of', 'json',
    input
  ])

  const data = JSON.parse(stdout)
  const duration = Number(data.format?.duration)
  const hasAudio = data.streams?.some(s => s.codec_type === 'audio')

  if (!Number.isFinite(duration) || duration <= 0) {
    throw new Error('No se pudo detectar la duración del video.')
  }

  if (!hasAudio) {
    throw new Error('El video no contiene audio.')
  }

  return Math.min(duration, MAX_SECONDS)
}

async function getAudioDuration(file) {
  const { stdout } = await execFileAsync('ffprobe', [
    '-v', 'error',
    '-show_entries', 'format=duration',
    '-of', 'default=noprint_wrappers=1:nokey=1',
    file
  ])

  const duration = Number(stdout.trim())

  if (!Number.isFinite(duration) || duration <= 0) {
    throw new Error('No se pudo detectar la duración del audio.')
  }

  return duration
}

async function convertVideo(input, webpPath, oggPath, duration) {
  const attempts = [
    { fps: 12, quality: 55, scale: 512 },
    { fps: 12, quality: 45, scale: 512 },
    { fps: 10, quality: 40, scale: 512 },
    { fps: 10, quality: 38, scale: 480 },
    { fps: 8, quality: 35, scale: 448 },
    { fps: 8, quality: 30, scale: 416 },
    { fps: 6, quality: 28, scale: 384 }
  ]

  let success = false
  let finalSize = 0

  for (const preset of attempts) {
    await execFileAsync('ffmpeg', [
      '-y', '-i', input,
      '-t', String(duration),
      '-an',
      '-vf',
      `fps=${preset.fps},scale=${preset.scale}:${preset.scale}:force_original_aspect_ratio=decrease,format=rgba,pad=${preset.scale}:${preset.scale}:(ow-iw)/2:(oh-ih)/2:color=0x00000000`,
      '-c:v', 'libwebp',
      '-lossless', '0',
      '-q:v', String(preset.quality),
      '-compression_level', '6',
      '-loop', '0',
      '-vsync', '0',
      '-f', 'webp',
      webpPath
    ])

    finalSize = fs.statSync(webpPath).size

    if (finalSize <= MAX_STICKER_SIZE - 16 * 1024) {
      success = true
      break
    }
  }

  if (!success) {
    throw new Error(`No se pudo comprimir el sticker. Tamaño: ${(finalSize / 1024).toFixed(0)} KB.`)
  }

  await execFileAsync('ffmpeg', [
    '-y', '-i', input,
    '-map', '0:a:0',
    '-t', String(duration),
    '-vn',
    '-af', 'aresample=48000:async=1:first_pts=0,asetpts=PTS-STARTPTS',
    '-c:a', 'libopus',
    '-b:a', '48k',
    '-vbr', 'on',
    '-compression_level', '10',
    '-ar', '48000',
    '-ac', '1',
    '-application', 'audio',
    '-frame_duration', '20',
    '-map_metadata', '-1',
    '-avoid_negative_ts', 'make_zero',
    '-f', 'ogg',
    oggPath
  ])

  return Math.min(await getAudioDuration(oggPath), duration)
}

async function getWaveform(oggPath) {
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

  for (let b = 0; b < bars; b++) {
    const start = Math.floor(b * samples / bars)
    const end = Math.floor((b + 1) * samples / bars)
    let sum = 0

    for (let i = start; i < end; i++) {
      sum += Math.abs(pcm.readInt16LE(i * 2))
    }

    values[b] = end > start ? sum / (end - start) : 0
  }

  const peak = Math.max(...values) || 1

  return Buffer.from(
    values.map(v => Math.max(0, Math.min(100, Math.round(v / peak * 100))))
  )
}

async function sendSoundSticker(sock, channelId, webpBuffer, oggBuffer, seconds) {
  installAudioPatch()

  if (!sock.waUploadToServer) {
    throw new Error('Baileys no tiene waUploadToServer.')
  }

  const options = { upload: sock.waUploadToServer }
  const audioSeconds = Math.max(1, Math.ceil(seconds))

  const uploadedAudio = await prepareWAMessageMedia({
    audio: oggBuffer,
    mimetype: AUDIO_MIMETYPE,
    seconds: audioSeconds,
    ptt: true
  }, options)

  const uploadedSticker = await prepareWAMessageMedia({
    sticker: webpBuffer,
    isAnimated: true
  }, options)

  const audio = uploadedAudio.audioMessage
  const sticker = uploadedSticker.stickerMessage
  const waveform = await getWaveform(oggBuffer)

  const audioBytes = proto.Message.AudioMessage.encode(
    proto.Message.AudioMessage.create({
      url: audio.url,
      mimetype: AUDIO_MIMETYPE,
      fileSha256: audio.fileSha256,
      fileLength: audio.fileLength,
      seconds: audioSeconds,
      ptt: true,
      mediaKey: audio.mediaKey,
      fileEncSha256: audio.fileEncSha256,
      directPath: audio.directPath,
      mediaKeyTimestamp: audio.mediaKeyTimestamp || Math.floor(Date.now() / 1000),
      waveform
    })
  ).finish()

  sticker.isAnimated = true
  sticker.width = 512
  sticker.height = 512

  const hash = keyOf(sticker.fileSha256)
  pendingAudio.set(hash, audioBytes)

  try {
    // En canales se usa la API de envío de mensajes de newsletter.
    await sock.sendMessage(channelId, {
      sticker: webpBuffer,
      isAnimated: true
    })

    // IMPORTANTE:
    // sendMessage() no incorpora el campo protobuf 210.
    // Por tanto, este envío publica el sticker, pero no garantiza
    // que el audio integrado llegue al canal.
    throw new Error('El envío estándar del canal no admite confirmar el audio integrado. No se publicó un sticker con audio.')

  } finally {
    pendingAudio.delete(hash)
  }
}

export default {
  name: ['scanal'],
  description: 'Publica stickers con audio en canales',
  category: 'stickers',
  ownerOnly: true,

  async run({ sock, from, msg, args, react, reply }) {
    const id = crypto.randomBytes(8).toString('hex')
    const input = path.join(tmp, `scanal_${id}.mp4`)
    const webpPath = path.join(tmp, `scanal_${id}.webp`)
    const oggPath = path.join(tmp, `scanal_${id}.ogg`)

    try {
      await react('🕒')

      const parameters = Array.isArray(args)
        ? args
        : String(args || '').split(/\s+/)

      const channelUrl = parameters.find(arg => getChannelCode(arg))
      if (!channelUrl) {
        throw new Error('Uso: .scanal https://whatsapp.com/channel/ID')
      }

      if (typeof sock.newsletterMetadata !== 'function') {
        throw new Error('Tu versión de Baileys no tiene newsletterMetadata.')
      }

      const metadata = await sock.newsletterMetadata(
        'invite',
        getChannelCode(channelUrl)
      )

      if (!metadata?.id) {
        throw new Error('No se pudo obtener el ID del canal.')
      }

      const type = Object.keys(msg.message || {})[0]
      const context = msg.message?.extendedTextMessage?.contextInfo
      const quoted = context?.quotedMessage

      const directVideo = type === 'videoMessage'
      const quotedVideo = quoted?.videoMessage

      if (!directVideo && !quotedVideo) {
        throw new Error('Responde a un video con audio usando .scanal ENLACE.')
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

      const buffer = await downloadMediaMessage(
        target,
        'buffer',
        {},
        { sock }
      )

      fs.writeFileSync(input, buffer)

      const duration = await probeVideo(input)
      const audioDuration = await convertVideo(
        input,
        webpPath,
        oggPath,
        duration
      )

      const webpBuffer = await addExif(fs.readFileSync(webpPath))
      const oggBuffer = fs.readFileSync(oggPath)

      if (webpBuffer.length > MAX_STICKER_SIZE) {
        throw new Error('El sticker supera el límite de 1000 KB.')
      }

      await sendSoundSticker(
        sock,
        metadata.id,
        webpBuffer,
        oggBuffer,
        audioDuration
      )

      await react('✅')
      return reply({ text: 'Sticker publicado en el canal.' })

    } catch (error) {
      console.error('[SCANAL]', error)
      await react('❌')
      return reply({ text: `No se pudo publicar:\n${error.message}` })

    } finally {
      for (const file of [input, webpPath, oggPath]) {
        try { fs.unlinkSync(file) } catch {}
      }
    }
  }
}
