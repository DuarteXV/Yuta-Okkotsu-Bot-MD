import fs from "fs";
import path from "path";
import Database from "better-sqlite3";
import { initAuthCreds, BufferJSON, proto } from "@whiskeysockets/baileys";

const openDbClosers = new Map();

export async function useSQLiteAuthState(sessionDir) {
  const resolvedDir = path.resolve(sessionDir);
  if (!fs.existsSync(resolvedDir)) {
    fs.mkdirSync(resolvedDir, { recursive: true });
  }

  const prevClose = openDbClosers.get(resolvedDir);
  if (prevClose) {
    try { prevClose(); } catch {}
    openDbClosers.delete(resolvedDir);
  }

  const authDb = new Database(path.join(resolvedDir, "auth.db"));
  authDb.pragma("journal_mode = WAL");
  authDb.pragma("synchronous = NORMAL");
  authDb.pragma("busy_timeout = 5000");
  authDb.exec(`CREATE TABLE IF NOT EXISTS auth (id TEXT PRIMARY KEY, data TEXT)`);

  const getStmt = authDb.prepare("SELECT data FROM auth WHERE id = ?");
  const setStmt = authDb.prepare("INSERT OR REPLACE INTO auth (id, data) VALUES (?, ?)");
  const delStmt = authDb.prepare("DELETE FROM auth WHERE id = ?");

  let closed = false;

  const readData = (id) => {
    if (closed) return null;
    const row = getStmt.get(id);
    return row ? JSON.parse(row.data, BufferJSON.reviver) : null;
  };

  const writeData = (data, id) => {
    if (closed) return;
    setStmt.run(id, JSON.stringify(data, BufferJSON.replacer));
  };

  const applyKeyUpdates = authDb.transaction((data) => {
    for (const cat in data) {
      for (const id in data[cat]) {
        const val = data[cat][id];
        const key = `${cat}-${id}`;
        if (val) {
          setStmt.run(key, JSON.stringify(val, BufferJSON.replacer));
        } else {
          delStmt.run(key);
        }
      }
    }
  });

  const creds = readData("creds") || initAuthCreds();

  const closeDb = () => {
    if (closed) return;
    closed = true;
    if (openDbClosers.get(resolvedDir) === closeDb) {
      openDbClosers.delete(resolvedDir);
    }
    try { authDb.close(); } catch {}
  };

  openDbClosers.set(resolvedDir, closeDb);

  return {
    state: {
      creds,
      keys: {
        get: async (type, ids) => {
          const data = {};
          if (closed) return data;
          for (const id of ids) {
            let value = readData(`${type}-${id}`);
            if (type === "app-state-sync-key" && value) {
              value = proto.Message.AppStateSyncKeyData.fromObject(value);
            }
            data[id] = value;
          }
          return data;
        },
        set: async (data) => {
          if (closed) return;
          applyKeyUpdates(data);
        },
      },
    },
    saveCreds: () => writeData(creds, "creds"),
    closeDb,
    scheduleCloseDb: (delayMs = 1500) => {
      setTimeout(() => closeDb(), delayMs);
    },
  };
}

export function createRetryCache(maxSize = 2000) {
  const store = new Map();
  return {
    get: (k) => store.get(k),
    set: (k, v) => {
      store.set(k, v);
      if (store.size > maxSize) {
        store.delete(store.keys().next().value);
      }
    },
    del: (k) => store.delete(k),
    flushAll: () => store.clear(),
  };
}

export function createMessageStore(maxSize = 500) {
  const store = new Map();
  return {
    cacheMessage(msg) {
      if (!msg?.key?.id || !msg?.key?.remoteJid) return;
      const cacheKey = `${msg.key.remoteJid}:${msg.key.id}`;
      store.set(cacheKey, msg);
      if (store.size > maxSize) {
        store.delete(store.keys().next().value);
      }
    },
    getMessage(key) {
      const cached = store.get(`${key.remoteJid}:${key.id}`);
      return cached?.message || undefined;
    },
  };
}
