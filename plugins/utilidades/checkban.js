import axios from 'axios';
import crypto from 'crypto';

const b = (n) => crypto.randomBytes(n).toString('base64url');
const h = (n) => crypto.randomBytes(n).toString('hex').toUpperCase();

export default {
  name: 'checkban',
  command: ['checkban'],
  category: 'utils',
  description: 'Consulta el estado de registro de un número de WhatsApp',

  async run({ sock, from, msg, text, reply, react }) {
    try {
      const number = text.replace(/\D/g, '');

      if (!number || number.length < 8 || number.length > 15) {
        return reply(
          '❌ Ingresa un número válido con código de país.\n\n' +
          'Ejemplo: .checkban 573001234567'
        );
      }

      await react?.('🔎');

      // Separación simple: código de país + número nacional (últimos 10 dígitos)
      const cc = number.slice(0, Math.max(1, number.length - 10));
      const inNumber = number.slice(-10);

      const params = new URLSearchParams({
        cc,
        in: inNumber,
        id: h(8),
        fdid: crypto.randomUUID(),
        expid: b(16),
        authkey: b(32),
        e_keytype: 'BQ',
        e_ident: b(32),
        e_regid: b(4),
        e_skey_id: b(3),
        e_skey_val: b(32),
        e_skey_sig: b(64),
        lg: 'en',
        lc: 'US',
        rc: '1',
        fd: 'false',
        hasav: '1',
        tos_version: '5',
        device_ram: '4,00'
      });

      const response = await axios.post(
        'https://v.whatsapp.net/v2/exist',
        params.toString(),
        {
          headers: {
            'User-Agent': 'WhatsApp/2.26.35.75 Android/13 Device/samsung-SM-A325F',
            'Content-Type': 'application/x-www-form-urlencoded'
          },
          timeout: 15000,
          validateStatus: () => true
        }
      );

      const data = response.data;

      if (!data || typeof data !== 'object') {
        return reply('❌ WhatsApp devolvió una respuesta no válida.');
      }

      if (data.reason === 'blocked') {
        return reply(
          `「 WHATSAPP BAN CHECK 」\n\n` +
          `📱 Número: +${number}\n` +
          `🔴 Estado: BLOQUEADO / POSIBLE SUSPENSIÓN\n` +
          `📌 Motivo: ${data.reason}\n` +
          `⚠️ Tipo de violación: ${data.violation_type ?? 'No disponible'}\n` +
          `📝 Apelación en aplicación: ${data.in_app_ban_appeal ? 'Disponible' : 'No indicada'}\n\n` +
          `> DuarteXV`
        );
      }

      if (data.status === 'fail') {
        return reply(
          `「 WHATSAPP BAN CHECK 」\n\n` +
          `📱 Número: +${number}\n` +
          `⚠️ Estado: CONSULTA FALLIDA\n` +
          `📌 Motivo: ${data.reason ?? 'Desconocido'}\n\n` +
          `> No se puede confirmar una suspensión.`
        );
      }

      return reply(
        `「 WHATSAPP BAN CHECK 」\n\n` +
        `📱 Número: +${number}\n` +
        `🟢 Estado: SIN BLOQUEO REPORTADO\n` +
        `📌 Respuesta: ${data.status ?? 'Desconocida'}\n\n` +
        `> Esto no garantiza que el número pueda registrarse.`
      );

    } catch (error) {
      console.error('[CHECKBAN]', error.message);
      return reply('❌ Error al consultar WhatsApp. Inténtalo más tarde.');
    }
  }
};