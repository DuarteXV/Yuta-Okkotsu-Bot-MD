import fs from "fs";

const LOG_DIR = "./logs";
const LOG_FILE = `${LOG_DIR}/conexion.log`;
const MAX_BYTES = 1_000_000;
const lastWrite = new Map();

function trimIfBig() {
  try {
    if (fs.statSync(LOG_FILE).size > MAX_BYTES) {
      const lines = fs.readFileSync(LOG_FILE, "utf8").trim().split("\n");
      fs.writeFileSync(LOG_FILE, lines.slice(-500).join("\n") + "\n");
    }
  } catch {}
}

function writeLine(text) {
  const hora = new Date().toLocaleString("es-CO", { timeZone: "America/Bogota" });
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    trimIfBig();
    fs.appendFileSync(LOG_FILE, `${hora} | ${text}\n`);
  } catch {}
}

function isUndecryptable(m) {
  const jid = m.key?.remoteJid;
  if (!jid || jid === "status@broadcast" || jid.endsWith("@newsletter")) return false;
  if (m.message || m.key?.fromMe) return false;
  return m.messageStubType === 2 || m.messageStubType === "CIPHERTEXT";
}

export function trackSocket(sock, label) {
  sock.ev.on("connection.update", ({ connection, lastDisconnect }) => {
    if (connection === "open") {
      writeLine(`${label} | CONECTADO`);
      return;
    }
    if (connection === "close") {
      const code = lastDisconnect?.error?.output?.statusCode ?? "";
      writeLine(`${label} | CERRADO ${code} ${lastDisconnect?.error?.message || ""}`);
    }
  });

  sock.ev.on("messages.upsert", ({ messages }) => {
    for (const m of messages) {
      if (!isUndecryptable(m)) continue;

      const jid = m.key.remoteJid;
      const map = (globalThis.__undec ||= new Map());
      const key = `${label}|${jid}`;
      const e = map.get(key) || { n: 0, last: 0, stub: "", name: "", looking: false };
      e.n++;
      e.last = Date.now();
      e.stub = (m.messageStubParameters || []).join(" ").slice(0, 80);
      map.set(key, e);

      if (!e.name && !e.looking && jid.endsWith("@g.us")) {
        e.looking = true;
        sock.groupMetadata(jid)
          .then((md) => { e.name = md?.subject || ""; })
          .catch(() => {})
          .finally(() => { e.looking = false; });
      }

      const t = lastWrite.get(key) || 0;
      if (Date.now() - t > 300_000) {
        lastWrite.set(key, Date.now());
        writeLine(`${label} | SIN DESCIFRAR ${e.name || jid} | ${e.stub}`);
      }
    }
  });
}