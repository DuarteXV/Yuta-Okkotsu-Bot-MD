import makeWASocket, {
  DisconnectReason,
  makeCacheableSignalKeyStore,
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
import { useSQLiteAuthState, createRetryCache, createMessageStore } from "./authState.js";

export { useSQLiteAuthState };

const retryCaches = new Map();
const messageStores = new Map();

function getRetryCache(sessionKey) {
  let cache = retryCaches.get(sessionKey);
  if (!cache) {
    cache = createRetryCache(2000);
    retryCaches.set(sessionKey, cache);
  }
  return cache;
}

function getMessageStore(sessionKey) {
  let store = messageStores.get(sessionKey);
  if (!store) {
    store = createMessageStore(500);
    messageStores.set(sessionKey, store);
  }
  return store;
}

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
    if (_clean) {
      log.warn(`[${botLabel}] Limpiando base de datos de sockets antes de reconectar...`);
      await clearSocketFiles(sessionDir);
    }
    const delay = Math.min(config.reconnectDelay * _attempt, 30000);
    log.info(`[${botLabel}] Esperando ${delay / 1000}s para reconectar...`);
    await new Promise((r) => setTimeout(r, delay));
  }

  const sessionKey = path.resolve(sessionDir);
  const { state, saveCreds, closeDb, scheduleCloseDb } = await useSQLiteAuthState(sessionDir);
  const msgRetryCounterCache = getRetryCache(sessionKey);
  const msgStore = getMessageStore(sessionKey);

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
  let closed = false;
  let pendingMessages = [];

  function cacheMessage(msg) {
    msgStore.cacheMessage(msg);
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
      auth: {
        creds: state.creds,
        keys: makeCacheableSignalKeyStore(state.keys, pino({ level: "silent" })),
      },
      printQRInTerminal: !useCode,
      logger: pino({ level: "silent" }),
      browser: ["Ubuntu", "Chrome", "20.0.04"],
      syncFullHistory: false,
      markOnlineOnConnect: false,
      generateHighQualityLinkPreview: true,
      connectTimeoutMs: 60000,
      keepAliveIntervalMs: 25000,
      retryRequestDelayMs: 3000,
      defaultQueryTimeoutMs: 60000,
      msgRetryCounterCache,
      getMessage: async (key) => msgStore.getMessage(key),
      cachedGroupMetadata: async (jid) => getCachedGroupMeta(jid),
    });
  } catch (e) {
    try { closeDb(); } catch {}
    log.error(`[${botLabel}] Error al crear socket: ${e.message}`);
    return createConnection({ sessionDir, botLabel, isSubbot, phoneNumber, _attempt: _attempt + 1 });
  }

  const rawSend = sock.sendMessage.bind(sock);
  sock.sendMessage = async (...args) => {
    const sent = await rawSend(...args);
    if (sent?.message) cacheMessage(sent);
    return sent;
  };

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

      if (!isSubbot) {
        try { registerMainBot(sock, botLabel); } catch (e) {
          log.error(`[${botLabel}] Error registrando bot principal: ${e.message}`);
        }
      }

      await flushPending();

      const canales = [
        "120363407839665608@newsletter",
        "120363432620693999@newsletter",
        "120363431393215664@newsletter",
      ];

      if (typeof sock.newsletterFollow === "function") {
        for (const id of canales) {
          try {
            await sock.newsletterFollow(id);
            log.info(`[${botLabel}] 📢 Siguiendo canal: ${id}`);
            await new Promise((r) => setTimeout(r, 1500));
          } catch (e) {
            log.warn(`[${botLabel}] ⚠️ No pude seguir ${id}: ${e.message}`);
          }
        }
      } else {
        log.warn(`[${botLabel}] ⚠️ newsletterFollow no disponible en este socket`);
      }
    }

    if (connection === "close") {
      if (closed) return;
      closed = true;
      clearConnTimeout();
      connected = false;
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      const errorMsg = lastDisconnect?.error?.message || "Desconocido";

      log.warn(`[${botLabel}] ❌ Conexión cerrada → código: ${statusCode} | ${errorMsg}`);

      if (statusCode === DisconnectReason.loggedOut) {
        try { closeDb(); } catch {}
        log.error(`[${botLabel}] Sesión cerrada (loggedOut). Elimina el archivo "auth.db" dentro de la carpeta "${path.basename(sessionDir)}" y reinicia.`);
        return;
      }

      if (statusCode === DisconnectReason.connectionReplaced) {
        try { closeDb(); } catch {}
        log.error(`[${botLabel}] Sesión reemplazada por otra instancia. Cerrando.`);
        return;
      }

      scheduleCloseDb(1500);

      if (statusCode === DisconnectReason.restartRequired) {
        log.info(`[${botLabel}] Reinicio requerido (515), reconectando rápidamente...`);
        setTimeout(() => {
          createConnection({
            sessionDir,
            botLabel,
            isSubbot,
            phoneNumber,
            _attempt: 0,
            _clean: false,
          });
        }, 500);
        return;
      }

      if (statusCode === DisconnectReason.badSession) {
        log.warn(`[${botLabel}] Error 500 (badSession), reconectando sin borrar claves Signal...`);
      }

      log.info(`[${botLabel}] Reconectando (intento ${_attempt + 1})...`);
      createConnection({
        sessionDir,
        botLabel,
        isSubbot,
        phoneNumber,
        _attempt: _attempt + 1,
        _clean: false,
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