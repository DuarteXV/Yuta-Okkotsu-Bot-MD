
import axios from 'axios';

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

      const response = await axios.post(
        'https://v.whatsapp.net/v2/exist',
        new URLSearchParams({
          cc: number.slice(0, number.length - 10),
          in: number.slice(-10)
        }).toString(),
        {
          headers: {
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
