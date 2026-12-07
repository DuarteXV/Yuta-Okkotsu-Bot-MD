/* ── checkban: verifica si un número está registrado y activo ── */
const digitos = (t = '') => String(t).replace(/\D/g, '')
const cooldown = new Map()
const COOLDOWN_MS = 5000

const safe = async (fn) => {
  try {
    return await fn()
  } catch {
    return null
  }
}

// Variantes del número (México 521 vs 52)
const variantes = (n) => {
  const lista = [n]
  if (n.startsWith('521') && n.length === 13) lista.push('52' + n.slice(3))
  if (n.startsWith('52') && !n.startsWith('521') && n.length === 12) lista.push('521' + n.slice(2))
  return lista
}

export default {
  name: 'checkban',
  description: 'Verifica si un número está registrado y activo en WhatsApp',
  category: 'tools',
  ownerOnly: false,

  async run({ sock, from, msg, text, reply, react }) {
    // anti-spam: muchas consultas seguidas pueden perjudicar a tu propio bot
    const quien = msg?.key?.participant || msg?.key?.remoteJid || from
    const ahora = Date.now()
    if (ahora - (cooldown.get(quien) || 0) < COOLDOWN_MS) {
      return reply('⏳ Espera unos segundos antes de consultar otro número.')
    }
    cooldown.set(quien, ahora)

    let numero = digitos(text || '')

    // si respondes a un mensaje, toma el número de ese usuario
    if (!numero) {
      const citado = msg?.message?.extendedTextMessage?.contextInfo?.participant
      if (citado) numero = digitos(citado.split('@')[0])
    }

    if (numero.length < 8 || numero.length > 15) {
      return reply('Uso: *.checkban 573001234567*\nTambién puedes responder a un mensaje.')
    }

    await react?.('🔎')

    let jid = null
    let registrado = false

    for (const v of variantes(numero)) {
      const r = await safe(() => sock.onWhatsApp(`${v}@s.whatsapp.net`))
      if (Array.isArray(r) && r[0]?.exists) {
        registrado = true
        jid = r[0].jid || `${v}@s.whatsapp.net`
        break
      }
    }

    if (!registrado) {
      return reply(
        [
          `📱 Número: +${numero}`,
          `🔎 Resultado: *No registrado en WhatsApp*`,
          '',
          'Puede significar:',
          '• El número nunca tuvo WhatsApp',
          '• La cuenta fue eliminada',
          '• La cuenta está baneada (no se puede distinguir desde aquí)'
        ].join('\n')
      )
    }

    const [foto, estadoRaw, biz] = await Promise.all([
      safe(() => sock.profilePictureUrl(jid, 'image')),
      safe(() => sock.fetchStatus(jid)),
      safe(() => sock.getBusinessProfile(jid))
    ])

    const st = Array.isArray(estadoRaw) ? estadoRaw[0] : estadoRaw
    const info = st?.status?.status ?? st?.status ?? null

    await reply(
      [
        `📱 Número: +${numero}`,
        `✅ Resultado: *Registrado y activo en WhatsApp*`,
        `🏢 Tipo: ${biz ? 'WhatsApp Business' : 'WhatsApp normal'}`,
        `🖼️ Foto de perfil: ${foto ? 'Sí' : 'No / privada'}`,
        `💬 Info: ${typeof info === 'string' && info ? info : 'No disponible / privada'}`,
        '',
        'ℹ️ Si responde aquí, la cuenta existe y no tiene baneo permanente.'
      ].join('\n')
    )

    await react?.('✅')
  }
}