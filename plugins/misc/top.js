const MEDALS = ["🥇", "🥈", "🥉"];

function shuffle(arr) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

const userPart = (jid = "") => String(jid).split("@")[0].split(":")[0];

export default {
  name: "top",
  description: "Top 10 aleatorio de miembros del grupo. Uso: .top heteros",
  category: "misc",
  groupOnly: true,
  async run({ sock, from, text, reply, groupMeta }) {
    const tema = (text || "")
      .replace(/[@\n\r]/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 40);

    if (!tema) {
      return reply("📊 Uso: *.top <tema>*\nEjemplo: *.top los más pro*");
    }

    let meta = groupMeta;
    if (!meta?.participants?.length) {
      try {
        meta = await sock.groupMetadata(from);
      } catch {
        return reply("❌ No pude leer los miembros del grupo.");
      }
    }

    const botIds = new Set(
      [userPart(sock.user?.id), userPart(sock.user?.lid)].filter(Boolean)
    );

    const candidatos = (meta.participants || []).filter((p) => {
      const ids = [p.id, p.lid, p.phoneNumber].filter(Boolean).map(userPart);
      return !ids.some((x) => botIds.has(x));
    });

    if (candidatos.length < 2) {
      return reply("❌ Se necesitan al menos 2 miembros en el grupo.");
    }

    const elegidos = shuffle(candidatos).slice(0, Math.min(10, candidatos.length));

    let out = "🏆 *TOP " + elegidos.length + " " + tema.toUpperCase() + "*\n\n";
    elegidos.forEach((p, i) => {
      const medalla = MEDALS[i] || (i + 1) + ".";
      out += medalla + " @" + userPart(p.id) + "\n";
    });
    out += "\n🎲 _Resultado aleatorio, es solo un juego._";

    return reply({ text: out, mentions: elegidos.map((p) => p.id) });
  },
};