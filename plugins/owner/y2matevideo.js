
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'

const SANITY_URL = 'https://cnv.cx/v2/sanity/key'
const CONVERTER_URL = 'https://cnv.cx/v2/converter'
const ORIGIN = 'https://iframe.y2meta-uk.com'
const REFERER = 'https://iframe.y2meta-uk.com/'

const USER_AGENT =
  'Mozilla/5.0 (Linux; Android 11; moto g(9) play Build/RPXS31.Q2-58-17-7-3; wv) ' +
  'AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/157.0.8103.50 ' +
  'Mobile Safari/537.36'

const PAUSA_MS = 500
const LIMIT_MB = 80
const LONG_VIDEO_SECONDS = 1200

const dormir = ms => new Promise(resolve => setTimeout(resolve, ms))

function idDeVideo(entrada) {
  const s = String(entrada ?? '').trim()

  if (/^[\w-]{11}$/.test(s)) return s

  const patrones = [
    /youtube\.com\/watch\?(?:.*&)?v=([\w-]{11})/,
    /youtu\.be\/([\w-]{11})/,
    /youtube\.com\/(?:embed|shorts|live|v)\/([\w-]{11})/,
    /youtube\.com\/.*[?&]v=([\w-]{11})/
  ]

  for (const re of patrones) {
    const m = s.match(re)
    if (m) return m[1]
  }

  throw new Error('Enlace o ID de YouTube no válido')
}

function nombreSeguro(nombre) {
  return String(nombre ?? 'video')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 100) || 'video'
}

async function pedir(url, opciones = {}, {
  timeout = 30000,
  intentos = 3
} = {}) {
  let ultimoError

  for (let i = 0; i < intentos; i++) {
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), timeout)

    try {
      const res = await fetch(url, {
        ...opciones,
        signal: ctrl.signal
      })

      clearTimeout(timer)

      if (res.status === 429 || res.status >= 500) {
        ultimoError = new Error(`HTTP ${res.status}`)
        const reset = Number(res.headers.get('ratelimit-reset'))
        const espera = reset
          ? Math.min(reset * 1000, 15000)
          : 1000 * 2 ** i

        if (i < intentos - 1) await dormir(espera)
        continue
      }

      return res
    } catch (e) {
      clearTimeout(timer)
      ultimoError = e

      if (i < intentos - 1) {
        await dormir(1200 * (i + 1))
      }
    }
  }

  throw new Error(
    `Falló la petición: ${ultimoError?.message ?? ultimoError}`
  )
}

async function firma(videoId) {
  const res = await pedir(
    `${SANITY_URL}?id=${encodeURIComponent(videoId)}`,
    {
      method: 'GET',
      headers: {
        Origin: ORIGIN,
        Referer: REFERER,
        Accept: '*/*',
        'Content-Type': 'application/json',
        'User-Agent': USER_AGENT
      }
    }
  )

  const texto = await res.text()

  if (!res.ok) {
    throw new Error(`Firma HTTP ${res.status}`)
  }

  let datos

  try {
    datos = JSON.parse(texto)
  } catch {
    throw new Error('Respuesta de firma inválida')
  }

  if (!datos?.key) {
    throw new Error('No se recibió la firma de conversión')
  }

  return datos.key
}

async function convertir({
  videoId,
  calidad = '720'
}) {
  const cuerpo = new URLSearchParams()

  cuerpo.append('link', `https://youtu.be/${videoId}`)
  cuerpo.append('format', 'mp4')
  cuerpo.append('audioBitrate', '128')
  cuerpo.append('videoQuality', calidad)
  cuerpo.append('filenameStyle', 'pretty')
  cuerpo.append('vCodec', 'h264')

  for (let intento = 0; intento < 2; intento++) {
    const key = await firma(videoId)

    const res = await pedir(CONVERTER_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: '*/*',
        key,
        Origin: ORIGIN,
        Referer: REFERER,
        'User-Agent': USER_AGENT
      },
      body: cuerpo.toString()
    })

    const texto = await res.text()

    if (res.ok) {
      let datos

      try {
        datos = JSON.parse(texto)
      } catch {
        throw new Error('Respuesta de conversión inválida')
      }

      if (datos?.status !== 'tunnel' || !datos?.url) {
        throw new Error('Y2mate no pudo generar el vídeo')
      }

      await dormir(PAUSA_MS)

      return {
        url: datos.url,
        filename: datos.filename ?? `${videoId}.mp4`
      }
    }

    if (res.status >= 400 && res.status < 500 && intento === 0) {
      await dormir(1000)
      continue
    }

    throw new Error(`Conversión HTTP ${res.status}`)
  }

  throw new Error('No se pudo convertir el vídeo')
}

async function getSize(url) {
  try {
    const res = await fetch(url, {
      method: 'HEAD',
      signal: AbortSignal.timeout(4000)
    })

    return Number(res.headers.get('content-length')) || 0
  } catch {
    return 0
  }
}

async function descargar(url, destino) {
  const res = await pedir(
    url,
    {
      method: 'GET',
      headers: {
        Accept: '*/*',
        'User-Agent': USER_AGENT
      }
    },
    { timeout: 120000 }
  )

  if (!res.ok || !res.body) {
    throw new Error(`Error descargando vídeo: HTTP ${res.status}`)
  }

  const fh = await fs.open(destino, 'w')
  const lector = res.body.getReader()

  try {
    for (;;) {
      const { done, value } = await lector.read()
      if (done) break
      await fh.write(value)
    }
  } catch (e) {
    await lector.cancel().catch(() => {})
    throw e
  } finally {
    await fh.close()
  }

  return destino
}

export default {
  name: ['y2matevideo'],
  description: 'Descarga vídeos de YouTube mediante Y2mate',
  category: 'owner',
  ownerOnly: true,

  async run({ sock, from, msg, react, reply, text }) {
    let archivo

    try {
      const entrada = String(text || '').trim()

      if (!entrada) {
        return reply({
          text: '✧ Ingresa un enlace o ID de YouTube\n\nEjemplo: .y2matevideo https://youtu.be/VIDEO_ID'
        })
      }

      const partes = entrada.split(/\s+/)
      let calidad = '720'

      if (['720', '1080'].includes(partes[0])) {
        calidad = partes.shift()
      }

      const url = partes.join(' ')
      if (!url) {
        return reply({ text: '✧ Ingresa un enlace de YouTube' })
      }

      await react('🔍')

      const videoId = idDeVideo(url)

      await react('⏳')

      const conversion = await convertir({
        videoId,
        calidad
      })

      const titulo = nombreSeguro(
        conversion.filename.replace(/\.mp4$/i, '')
      )

      const peso = await getSize(conversion.url)
      const pesoMB = peso / 1024 / 1024

      const caption = `> ${titulo}${peso ? ` (${pesoMB.toFixed(2)} MB)` : ''}`

      archivo = path.join(
        os.tmpdir(),
        `y2mate-${crypto.randomBytes(8).toString('hex')}.mp4`
      )

      await descargar(conversion.url, archivo)

      const buffer = await fs.readFile(archivo)

      const comoDocumento = peso
        ? pesoMB >= LIMIT_MB
        : false

      if (comoDocumento) {
        await sock.sendMessage(
          from,
          {
            document: buffer,
            mimetype: 'video/mp4',
            fileName: `${titulo}.mp4`,
            caption
          },
          { quoted: msg }
        )
      } else {
        await sock.sendMessage(
          from,
          {
            video: buffer,
            mimetype: 'video/mp4',
            fileName: `${titulo}.mp4`,
            caption
          },
          { quoted: msg }
        )
      }

      await react('✅')

    } catch (error) {
      await react('❌')
      await reply({
        text: `❌ Error: ${error.message}`
      })
    } finally {
      if (archivo) {
        await fs.unlink(archivo).catch(() => {})
      }
    }
  }
}
