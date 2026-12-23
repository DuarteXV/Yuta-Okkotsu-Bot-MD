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

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36'

const PAUSA_MS = 500
const LIMIT_MB = 80

const dormir = ms => new Promise(resolve => setTimeout(resolve, ms))

const VARIANTES_DESCARGA = [
  {
    nombre: 'referer+origin',
    headers: {
      Accept: '*/*',
      'Accept-Encoding': 'identity',
      Referer: REFERER,
      Origin: ORIGIN,
      'User-Agent': USER_AGENT
    }
  },
  {
    nombre: 'referer',
    headers: {
      Accept: '*/*',
      'Accept-Encoding': 'identity',
      Referer: REFERER,
      'User-Agent': USER_AGENT
    }
  },
  {
    nombre: 'minimo',
    headers: {
      Accept: '*/*',
      'User-Agent': USER_AGENT
    }
  }
]

let varianteGanadora = null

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

async function buscarYouTube(query, limite = 5) {
  const url = `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}&hl=es`

  const res = await fetch(url, {
    headers: {
      'User-Agent': UA,
      'Accept-Language': 'es-ES,es;q=0.9',
      Cookie: 'CONSENT=YES+1; SOCS=CAI'
    }
  })

  if (!res.ok) throw new Error(`YouTube respondió HTTP ${res.status}`)

  const html = await res.text()
  const m = html.match(/var ytInitialData\s*=\s*(\{.+?\});<\/script>/s)

  if (!m) throw new Error('No se pudo leer la página de YouTube')

  const data = JSON.parse(m[1])

  const secciones =
    data?.contents?.twoColumnSearchResultsRenderer?.primaryContents?.sectionListRenderer?.contents || []

  const resultados = []

  for (const sec of secciones) {
    for (const item of sec?.itemSectionRenderer?.contents || []) {
      const v = item.videoRenderer

      if (!v?.videoId || !v.lengthText) continue

      resultados.push({
        id: v.videoId,
        titulo: v.title?.runs?.[0]?.text || 'Sin título',
        canal: v.ownerText?.runs?.[0]?.text || 'Desconocido',
        duracion: v.lengthText?.simpleText || '--:--',
        vistas: v.viewCountText?.simpleText || '',
        fecha: v.publishedTimeText?.simpleText || '',
        url: `https://youtu.be/${v.videoId}`,
        thumb: `https://i.ytimg.com/vi/${v.videoId}/hqdefault.jpg`
      })

      if (resultados.length >= limite) return resultados
    }
  }

  return resultados
}

function nombreSeguro(nombre) {
  return (
    String(nombre ?? 'video')
      .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 100) || 'video'
  )
}

async function pedir(url, opciones = {}, { timeout = 30000, intentos = 3 } = {}) {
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
        const espera = reset ? Math.min(reset * 1000, 15000) : 1000 * 2 ** i

        if (i < intentos - 1) await dormir(espera)
        continue
      }

      return res
    } catch (e) {
      clearTimeout(timer)
      ultimoError = e

      if (i < intentos - 1) await dormir(1200 * (i + 1))
    }
  }

  throw new Error(`Falló la petición: ${ultimoError?.message ?? ultimoError}`)
}

async function firma(videoId) {
  const res = await pedir(`${SANITY_URL}?id=${encodeURIComponent(videoId)}`, {
    method: 'GET',
    headers: {
      Origin: ORIGIN,
      Referer: REFERER,
      Accept: '*/*',
      'Content-Type': 'application/json',
      'User-Agent': USER_AGENT
    }
  })

  const texto = await res.text()

  if (!res.ok) {
    throw new Error(`Firma HTTP ${res.status}: ${texto.slice(0, 160)}`)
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

async function convertir({ videoId, calidad = '720' }) {
  const cuerpo = new URLSearchParams()

  cuerpo.append('link', `https://youtu.be/${videoId}`)
  cuerpo.append('format', 'mp4')
  cuerpo.append('audioBitrate', '128')
  cuerpo.append('videoQuality', calidad)
  cuerpo.append('filenameStyle', 'pretty')
  cuerpo.append('vCodec', 'h264')

  const cuerpoStr = cuerpo.toString()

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
      body: cuerpoStr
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

    throw new Error(`Conversión HTTP ${res.status}: ${texto.slice(0, 160)}`)
  }

  throw new Error('No se pudo convertir el vídeo')
}

async function volcar(res, destino) {
  const fh = await fs.open(destino, 'w')
  const lector = res.body.getReader()
  let bytes = 0

  try {
    for (;;) {
      const { done, value } = await lector.read()

      if (done) break

      await fh.write(value)
      bytes += value.length
    }
  } catch (e) {
    await lector.cancel().catch(() => {})
    throw e
  } finally {
    await fh.close()
  }

  return bytes
}

async function descargarVideo({ videoId, calidad, destino }) {
  const orden =
    varianteGanadora === null
      ? VARIANTES_DESCARGA.map((_, i) => i)
      : [
          varianteGanadora,
          ...VARIANTES_DESCARGA.map((_, i) => i).filter(i => i !== varianteGanadora)
        ]

  let ultimoError = null
  let conversion = null

  for (let ronda = 0; ronda < 2; ronda++) {
    conversion = await convertir({ videoId, calidad })

    for (const idx of orden) {
      const variante = VARIANTES_DESCARGA[idx]

      let res

      try {
        res = await pedir(
          conversion.url,
          {
            method: 'GET',
            headers: variante.headers
          },
          {
            timeout: 180000,
            intentos: 1
          }
        )
      } catch (e) {
        ultimoError = e
        continue
      }

      const tipo = res.headers.get('content-type') || ''

      if (!res.ok || !res.body || /^text\/html/i.test(tipo)) {
        const muestra = await res.text().catch(() => '')

        ultimoError = new Error(
          `HTTP ${res.status}${tipo ? ` (${tipo})` : ''}` +
          (muestra ? ` · ${muestra.replace(/\s+/g, ' ').slice(0, 180)}` : '')
        )

        continue
      }

      let bytes

      try {
        bytes = await volcar(res, destino)
      } catch (e) {
        ultimoError = e
        continue
      }

      if (!bytes) {
        ultimoError = new Error('La descarga llegó vacía')
        continue
      }

      if (varianteGanadora !== idx) {
        varianteGanadora = idx
        console.log(`[y2mate] descarga OK con la variante "${variante.nombre}"`)
      }

      return {
        conversion,
        bytes,
        total: Number(res.headers.get('content-length')) || bytes
      }
    }

    if (ronda === 0) await dormir(1000)
  }

  throw ultimoError ?? new Error('No se pudo descargar el vídeo')
}

export default {
  name: ['play2'],
  description: 'Busca y descarga vídeos de YouTube mediante Y2mate',
  category: 'dl',
  ownerOnly: false,

  async run({ sock, from, msg, react, reply, text }) {
    let archivo

    try {
      const entrada = String(text || '').trim()

      if (!entrada) {
        return reply({
          text: '✧ Usa: .play2 nombre de canción o artista\n✧ También puedes enviar un enlace de YouTube.'
        })
      }

      const partes = entrada.split(/\s+/)
      let calidad = '720'

      if (['720', '1080'].includes(partes[0])) {
        calidad = partes.shift()
      }

      const consulta = partes.join(' ')

      if (!consulta) {
        return reply({ text: '✧ Ingresa un enlace o nombre de vídeo.' })
      }

      await react('🔍')

      let videoId
      let tituloBusqueda = null

      try {
        videoId = idDeVideo(consulta)
      } catch {
        const resultados = await buscarYouTube(consulta, 5)

        if (!resultados.length) {
          await react('❌')
          return reply({ text: '🍂 No se encontraron resultados en YouTube.' })
        }

        videoId = resultados[0].id
        tituloBusqueda = resultados[0].titulo
      }

      await react('⏳')

      archivo = path.join(
        os.tmpdir(),
        `y2mate-${crypto.randomBytes(8).toString('hex')}.mp4`
      )

      const { conversion, total } = await descargarVideo({
        videoId,
        calidad,
        destino: archivo
      })

      const nombre = tituloBusqueda || conversion.filename
      const titulo = nombreSeguro(nombre.replace(/\.mp4$/i, ''))
      const pesoMB = total / 1024 / 1024
      const caption = `> ${titulo} (${pesoMB.toFixed(2)} MB)`

      const buffer = await fs.readFile(archivo)
      const comoDocumento = pesoMB >= LIMIT_MB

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
      console.error('[PLAY2 ERROR]', error)
      await react('❌')
      await reply({ text: `❌ Error: ${error.message}` })
    } finally {
      if (archivo) {
        await fs.unlink(archivo).catch(() => {})
      }
    }
  }
}