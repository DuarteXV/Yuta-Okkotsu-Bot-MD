import makeWASocket, {
  DisconnectReason,
  makeCacheableSignalKeyStore,
  initAuthCreds,
  BufferJSON,
  proto,
} from "@whiskeysockets/baileys";
import pino from "pino";
import { mkdir } from "fs/promises";
import path from "path";
import readline from "readline";
import Database from "better-sqlite3";
import fs from "fs";
import qrcode from "qrcode-terminal";
import { log } from "./logger.js";
import config from "../config.js";
import { handleMessage, registerGroupCacheEvents, getCachedGroupMeta } from "./messageHandler.js";
import { registerMainBot } from "./subbotManager.js";
import { trackSocket } from "./diagLog.js";

function question(prompt) {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  return new Promise((resolve) => {
    rl.question(prompt, (ans) => {
      rl.close();
      resolve(ans.trim());
    });
  });
}

export async function useSQLiteAuthState(sessionDir) {
  if (!fs.existsSync(sessionDir)) {
    fs.mkdirSync(sessionDir, { recursive: true });
  }

  const authDb = new Database(path.join(sessionDir, "auth.db"));
  authDb.pragma("journal_mode = WAL");
  authDb.exec(`CREATE TABLE IF NOT EXISTS auth (id TEXT PRIMARY KEY, data TEXT)`);

  const readData = (id) => {
    const row = authDb.prepare("SELECT data FROM auth WHERE id = ?").get(id);
    return row ? JSON.parse(row.data, BufferJSON.reviver) : null;
  };

  const writeData = (data, id) => {
    authDb
      .prepare("INSERT OR REPLACE INTO auth (id, data) VALUES (?, ?)")
      .run(id, JSON.stringify(data, BufferJSON.replacer));
  };

  const removeData = (id) => authDb.prepare("DELETE FROM auth WHERE id = ?").run(id);

  let creds = readData("creds") || initAuthCreds();

  return {
    state: {
      creds,
      keys: {
        get: async (type, ids) => {
          const data = {};
          ids.forEach((id) => {
            let value = readData(`${type}-${id}`);
            if (type === "app-state-sync-key" && value) {
              value = proto.Message.AppStateSyncKeyData.fromObject(value);
            }
            data[id] = value;
          });
          return data;
        },
        set: async (data) => {
          for (const cat in data) {
            for (const id in data[cat]) {
              const val = data[cat][id];
              if (val) {
                writeData(val, `${cat}-${id}`);
              } else {
                removeData(`${cat}-${id}`);
              }
            }
          }
        },
      },
    },
    saveCreds: () => writeData(creds, "creds"),
    closeDb: () => { try { authDb.close(); } catch {} },
  };
}

export async function clearSocketFiles(sessionDir) {
  try {
    const dbPath = path.join(sessionDir, "auth.db");
    if (fs.existsSync(dbPath)) {
      const db = new Database(dbPath);
      const result = db.prepare("DELETE FROM auth WHERE id != 'creds'").run();
      if (result.changes > 0) {
        log.warn(`🗑️ Limpiados ${result.changes} registros de socket en la base de datos de [${path.basename(sessionDir)}]`);
      }
      db.close();
    }
  } catch (e) {
    log.error(`Error al limpiar base de datos de sockets: ${e.message}`);
  }
}

export async function createConnection({
  sessionDir = config.sessionDir,
  botLabel = "MAIN",
  isSubbot = false,
  phoneNumber = null,
  _attempt = 0,
  _clean = false,
} = {}) {
  await mkdir(sessionDir, { recursive: true });

  if (_attempt > 0) {
    // Solo limpiamos sesiones cuando la sesión está corrupta (badSession)
    if (_clean) {
      log.warn(`[${botLabel}] Limpiando base de datos de sockets antes de reconectar...`);
      await clearSocketFiles(sessionDir);
    }
    const delay = Math.min(config.reconnectDelay * _attempt, 30000);
    log.info(`[${botLabel}] Esperando ${delay / 1000}s para reconectar...`);
    await new Promise((r) => setTimeout(r, delay));
  }

  const { state, saveCreds, closeDb } = await useSQLiteAuthState(sessionDir);

  let useCode = false;
  let phone = phoneNumber;

  if (!isSubbot && !state.creds.registered && _attempt === 0) {
    const choice = await question(
      "\n ╔══════════════════════════════════╗\n" +
      " ║ [1] Código de emparejamiento ║\n" +
      " ║ [2] Código QR ║\n" +
      " ╚══════════════════════════════════╝\n" +
      " Elige (1 o 2): "
    );

    if (choice === "1") {
      useCode = true;
      let rawPhone = await question(
        " Digita el número de teléfono (ej: 521XXXXXXXXXX): "
      );
      rawPhone = rawPhone.replace(/\D/g, "");
      if (!rawPhone.startsWith("+")) rawPhone = `+${rawPhone}`;
      if (rawPhone.startsWith("+521")) {
        rawPhone = rawPhone.replace("+521", "+52");
      } else if (rawPhone.startsWith("+52") && rawPhone[4] === "1") {
        rawPhone = rawPhone.replace("+52 1", "+52");
      }
      phone = rawPhone.replace(/\D/g, "");
    }
  }

  let sock;
  let connectionTimeout;
  let connected = false;
  let pendingMessages = [];

  const msgStore = new Map();
  const MAX_STORE_SIZE = 500;

  function cacheMessage(msg) {
    if (!msg?.key?.id) return;
    const cacheKey = `${msg.key.remoteJid}:${msg.key.id}`;
    msgStore.set(cacheKey, msg);
    if (msgStore.size > MAX_STORE_SIZE) {
      const oldestKey = msgStore.keys().next().value;
      msgStore.delete(oldestKey);
    }
  }

  function clearConnTimeout() {
    if (connectionTimeout) {
      clearTimeout(connectionTimeout);
      connectionTimeout = null;
    }
  }

  async function flushPending() {
    const queue = pendingMessages.splice(0);
    for (const { msg, label } of queue) {
      handleMessage(sock, msg, label).catch((e) =>
        log.error(`[${label}] Error en mensaje: ${e.message}`)
      );
    }
  }

  try {
    sock = makeWASocket({
      // Sin "version": usa la que trae el fork (se actualiza sola en el repo)
      auth: {
        creds: state.creds,
        keys: makeCacheableSignalKeyStore(state.keys, pino({ level: "silent" })),
      },
      printQRInTerminal: !useCode,
      logger: pino({ level: "silent" }),
      browser: useCode ? ["Ubuntu", "Chrome", "20.0.04"] : ["YutaBot", "Chrome", "1.0.0"],
      syncFullHistory: false,
      markOnlineOnConnect: false,
      generateHighQualityLinkPreview: true,
      connectTimeoutMs: 60000,
      keepAliveIntervalMs: 25000,
      retryRequestDelayMs: 3000,
      defaultQueryTimeoutMs: 60000,
      getMessage: async (key) => {
        const cacheKey = `${key.remoteJid}:${key.id}`;
        const cached = msgStore.get(cacheKey);
        return cached?.message || undefined;
      },
      cachedGroupMetadata: async (jid) => getCachedGroupMeta(jid),
    });
  } catch (e) {
    try { closeDb(); } catch {}
    log.error(`[${botLabel}] Error al crear socket: ${e.message}`);
    return createConnection({ sessionDir, botLabel, isSubbot, phoneNumber, _attempt: _attempt + 1 });
  }

  sock.sessionDir = sessionDir;
  trackSocket(sock, botLabel);

  if (useCode && !state.creds.registered) {
    await new Promise((r) => setTimeout(r, 3000));
    try {
      let code = await sock.requestPairingCode(phone, "GITHUBUG");
      code = code?.match(/.{1,4}/g)?.join("-") || code;
      console.log(
        `\n ┌─────────────────────────────┐\n` +
        ` │ 🔑 Tu código: ${String(code).padEnd(14)}│\n` +
        ` └─────────────────────────────┘\n`
      );
    } catch (e) {
      log.error(`[${botLabel}] Error al pedir código: ${e.message}`);
    }
  }

  connectionTimeout = setTimeout(() => {
    if (!connected) {
      log.warn(`[${botLabel}] Timeout de conexión alcanzado, reconectando...`);
      try { sock.end(new Error("timeout")); } catch {}
    }
  }, 75000);

  sock.ev.on("connection.update", async ({ connection, lastDisconnect, qr }) => {
    if (qr) {
      log.info(`[${botLabel}] QR listo para escanear`);
      qrcode.generate(qr, { small: true });
    }

    if (connection === "connecting") {
      log.conn(`[${botLabel}] Conectando...`);
    }

    if (connection === "open") {
      clearConnTimeout();
      connected = true;
      _attempt = 0;
      log.ok(`[${botLabel}] ✅ Conectado → ${sock.user?.id}`);

      // Registrar el bot principal con el socket actual en cada conexión
      // (incluye reconexiones), para que .bots y demás lo vean online.
      if (!isSubbot) {
        try { registerMainBot(sock, botLabel); } catch (e) {
          log.error(`[${botLabel}] Error registrando bot principal: ${e.message}`);
        }
      }

      await flushPending();
    }

    if (connection === "close") {
      clearConnTimeout();
      connected = false;
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      const errorMsg = lastDisconnect?.error?.message || "Desconocido";

      log.warn(`[${botLabel}] ❌ Conexión cerrada → código: ${statusCode} | ${errorMsg}`);

      try { closeDb(); } catch {}

      if (statusCode === DisconnectReason.loggedOut) {
        log.error(`[${botLabel}] Sesión cerrada (loggedOut). Elimina el archivo "auth.db" dentro de la carpeta "${path.basename(sessionDir)}" y reinicia.`);
        return;
      }

      if (statusCode === DisconnectReason.connectionReplaced) {
        log.error(`[${botLabel}] Sesión reemplazada por otra instancia. Cerrando.`);
        return;
      }

      const needsClean = statusCode === DisconnectReason.badSession;
      if (needsClean) {
        log.error(`[${botLabel}] Sesión corrupta. Se limpiará al reconectar...`);
      }

      log.info(`[${botLabel}] Reconectando (intento ${_attempt + 1})...`);
      createConnection({
        sessionDir,
        botLabel,
        isSubbot,
        phoneNumber,
        _attempt: _attempt + 1,
        _clean: needsClean,
      });
    }
  });

  sock.ev.on("CB:stream:error", (err) => {
    log.error(`[${botLabel}] Stream error: ${err?.message || err}`);
  });

  sock.ws?.on?.("error", (err) => {
    log.error(`[${botLabel}] WS error: ${err?.message || err}`);
  });

  sock.ev.on("creds.update", saveCreds);

  registerGroupCacheEvents(sock);

  sock.ev.on("messages.upsert", async ({ messages, type }) => {
    if (type !== "notify") return;

    for (const msg of messages) {
      if (!msg.message) continue;
      if (msg.key?.remoteJid === "status@broadcast") continue;

      cacheMessage(msg);

      if (!connected) {
        pendingMessages.push({ msg, label: botLabel });
        continue;
      }

      handleMessage(sock, msg, botLabel).catch((e) =>
        log.error(`[${botLabel}] Error en mensaje: ${e.message}`)
      );
    }
  });

  return sock;
}