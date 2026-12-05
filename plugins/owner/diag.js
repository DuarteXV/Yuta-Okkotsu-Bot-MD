import fs from "fs";

export default {
  name: "diag",
  description: "Muestra desconexiones recientes y chats sin descifrar",
  category: "owner",
  ownerOnly: true,
  async run({ reply }) {
    let out = "🔌 *Últimos eventos de conexión*\n\n";
    try {
      const lines = fs.readFileSync("./logs/conexion.log", "utf8").trim().split("\n");
      out += lines.slice(-20).join("\n") + "\n\n";

      const cont = {};
      for (const l of lines.slice(-200)) {
        const m = l.match(/CERRADO (\d+)/);
        if (m) cont[m[1]] = (cont[m[1]] || 0) + 1;
      }
      out += "📊 *Códigos de cierre (últimos 200 eventos)*\n";
      out += Object.keys(cont).length
        ? Object.entries(cont).map(([c, n]) => `${c}: ${n} veces`).join("\n")
        : "ninguno";
    } catch {
      out += "Aún no hay registros.";
    }

    const map = globalThis.__undec || new Map();
    out += "\n\n🔐 *Chats sin descifrar*\n";
    if (!map.size) out += "ninguno desde el último reinicio";
    for (const [k, v] of [...map.entries()].sort((a, b) => b[1].n - a[1].n).slice(0, 10)) {
      const [bot, jid] = k.split("|");
      out += `\n• ${bot} → ${v.name || jid} | fallos: ${v.n}`;
    }

    await reply(out);
  },
};