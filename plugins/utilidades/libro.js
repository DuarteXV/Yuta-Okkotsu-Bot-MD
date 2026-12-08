// commands/utils/libro.js
// Busca y descarga libros de dominio público desde Open Library / Internet Archive.
//
// Endpoints (verificados en la página):
//   1) GET https://openlibrary.org/search.json?q=<q>&limit=<n>&fields=...
//   2) GET https://archive.org/metadata/<ia_id>
//   3) GET https://archive.org/download/<ia_id>/<fichero>   (redirige a ia*.us.archive.org)

const SEARCH_URL = "https://openlibrary.org/search.json";
const metadataUrl = (id) => `https://archive.org/metadata/${id}`;
const downloadUrl = (id, file) => `https://archive.org/download/${id}/${encodeURIComponent(file)}`;

// Campos reales devueltos por search.json (todos vistos en la respuesta capturada)
const FIELDS = "key,title,author_name,first_publish_year,ia,ebook_access,public_scan_b";

// formatos de archive.org -> extensión y mimetype
const FORMATOS = {
  EPUB: { ext: ".epub", mime: "application/epub+zip" },
  "Text PDF": { ext: ".pdf", mime: "application/pdf" },
  "Grayscale PDF": { ext: "_bw.pdf", mime: "application/pdf" },
  DjVuTXT: { ext: ".txt", mime: "text/plain" },
};

// alias que puede escribir el usuario al final del comando
const ALIAS = {
  epub: ["EPUB"],
  pdf: ["Text PDF", "Grayscale PDF"],
  txt: ["DjVuTXT"],
  texto: ["DjVuTXT"],
};

// colecciones de préstamo: la descarga directa devuelve 403
const PRESTAMO = new Set(["inlibrary", "printdisabled", "lendinglibrary", "internetarchivebooks"]);

const MAX_BYTES = 60 * 1024 * 1024; // límite práctico de WhatsApp
const MAX_LIBROS = 3;               // resultados a procesar por búsqueda
const MAX_IA = 3;                   // identificadores ia por libro
const TIMEOUT_JSON = 60000;
const TIMEOUT_DOWNLOAD = 120000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// HTTP con reintentos
// ---------------------------------------------------------------------------
async function getJson(url, intentos = 3) {
  let ultimo;
  for (let i = 0; i < intentos; i++) {
    try {
      const r = await fetch(url, {
        headers: { "User-Agent": "Mozilla/5.0 (compatible; OpenLibraryBot/1.0)", Accept: "*/*" },
        signal: AbortSignal.timeout(TIMEOUT_JSON),
      });
      if (r.status === 429 || r.status >= 500) throw new Error(`HTTP ${r.status}`);
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return await r.json();
    } catch (e) {
      ultimo = e;
      await sleep(2 ** i * 1000);
    }
  }
  throw new Error(`No se pudo obtener ${url}: ${ultimo?.message || ultimo}`);
}

// ---------------------------------------------------------------------------
// Entrada del usuario
// ---------------------------------------------------------------------------
function normalizarEntrada({ args, text, q, msg }) {
  let crudo = "";
  if (Array.isArray(args) && args.length) crudo = args.join(" ");
  else if (typeof text === "string" && text.trim()) crudo = text;
  else if (typeof q === "string" && q.trim()) crudo = q;
  else if (msg) crudo = msg.text || msg.body || msg.conversation || "";

  crudo = String(crudo).trim().replace(/^[.!#/]\S+\s+/, ""); // quita ".libro" si viene incluido
  const partes = crudo.split(/\s+/).filter(Boolean);

  let formatos = ["EPUB", "Text PDF", "DjVuTXT"];
  const ultima = (partes[partes.length - 1] || "").toLowerCase();
  if (ALIAS[ultima]) {
    formatos = ALIAS[ultima];
    partes.pop();
  }
  return { consulta: partes.join(" ").trim(), formatos };
}

// ---------------------------------------------------------------------------
// Búsqueda
// ---------------------------------------------------------------------------
async function buscar(consulta, limit = 10) {
  const url = `${SEARCH_URL}?q=${encodeURIComponent(consulta)}&limit=${limit}&fields=${FIELDS}`;
  const data = await getJson(url);
  return { total: data.numFound || 0, docs: data.docs || [] };
}

// ---------------------------------------------------------------------------
// Metadatos y selección de ficheros
// ---------------------------------------------------------------------------
function esDescargable(meta) {
  if (!meta || !meta.metadata) return false;
  let coll = meta.metadata.collection || [];
  if (typeof coll === "string") coll = [coll];
  return !coll.some((c) => PRESTAMO.has(c));
}

function elegirFicheros(meta, formatos) {
  const salida = [];
  for (const f of meta.files || []) {
    if (formatos.includes(f.format) && FORMATOS[f.format]) {
      salida.push({
        nombre: f.name,
        ext: FORMATOS[f.format].ext,
        mime: FORMATOS[f.format].mime,
        formato: f.format,
        size: Number(f.size || 0),
      });
    }
  }
  // EPUB primero, luego PDF, luego texto
  const orden = { EPUB: 0, "Text PDF": 1, "Grayscale PDF": 2, DjVuTXT: 3 };
  return salida.sort((a, b) => orden[a.formato] - orden[b.formato]);
}

function nombreSeguro(texto, max = 70) {
  return (
    String(texto)
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/[^\w\s.-]/g, "")
      .trim()
      .replace(/\s+/g, "_")
      .slice(0, max) || "libro"
  );
}

// ---------------------------------------------------------------------------
// Comando
// ---------------------------------------------------------------------------
export default {
  name: ["libro", "book", "openlibrary", "ol"],
  description: "Busca y descarga libros de dominio público desde Open Library / Internet Archive",
  category: "utils",
  ownerOnly: false,

  async run({ sock, from, msg, reply, args, text, q }) {
    const { consulta, formatos } = normalizarEntrada({ args, text, q, msg });

    if (!consulta) {
      return reply({
        text:
          "📚 *Buscador de libros*\n" +
          "> ⏤͟͟͞͞⊱☕︎ *Uso:* `.libro <título o autor>`\n" +
          "> ⏤͟͟͞͞⊱☕︎ *Formato opcional:* `pdf`, `epub`, `txt`\n" +
          "> ⏤͟͟͞͞⊱☕︎ *Ejemplo:* `.libro alice in wonderland epub`",
      });
    }

    const sent = await reply({
      text: `🔎 \`buscando...\`\n> ⏤͟͟͞͞⊱☕︎ *consulta:* ${consulta}`,
    });

    const editar = (t) => sock.sendMessage(from, { text: t, edit: sent.key });

    try {
      // 1) búsqueda
      const { total, docs } = await buscar(consulta, 10);
      if (!docs.length) {
        return editar(`🚫 \`sin resultados\`\n> ⏤͟͟͞͞⊱☕︎ *consulta:* ${consulta}`);
      }

      // solo dominio público / escaneo público
      const publicos = docs.filter((d) => d.ebook_access === "public" || d.public_scan_b === true);
      if (!publicos.length) {
        return editar(
          `🔒 \`solo resultados prestables\`\n> ⏤͟͟͞͞⊱☕︎ *total:* ${total}\n` +
            `> ⏤͟͟͞͞⊱☕︎ Ninguno es de dominio público, no se puede descargar sin cuenta.`,
        );
      }

      await editar(
        `📥 \`descargando...\`\n> ⏤͟͟͞͞⊱☕︎ *consulta:* ${consulta}\n` +
          `> ⏤͟͟͞͞⊱☕︎ *resultados:* ${total} · *públicos:* ${publicos.length}`,
      );

      let enviados = 0;
      let omitidos = 0;

      for (const doc of publicos.slice(0, MAX_LIBROS)) {
        const titulo = doc.title || "Sin título";
        const autores = (doc.author_name || []).join(", ") || "Anónimo";
        const anio = doc.first_publish_year || "s/f";
        const ids = (doc.ia || []).slice(0, MAX_IA);

        for (const iaId of ids) {
          let meta;
          try {
            meta = await getJson(metadataUrl(iaId));
          } catch {
            omitidos++;
            continue;
          }
          if (!esDescargable(meta)) {
            omitidos++;
            continue;
          }

          const ficheros = elegirFicheros(meta, formatos);
          if (!ficheros.length) {
            omitidos++;
            continue;
          }

          // nos quedamos con el mejor formato disponible de este ítem
          const f = ficheros[0];

          if (f.size > MAX_BYTES) {
            await sock.sendMessage(
              from,
              {
                text:
                  `📕 *${titulo}*\n> 👤 ${autores} (${anio})\n` +
                  `> ⚠️ El ${f.formato} pesa ${(f.size / 1e6).toFixed(1)} MB (demasiado para enviarlo)\n` +
                  `> 🔗 ${downloadUrl(iaId, f.nombre)}`,
              },
              { quoted: msg },
            );
            enviados++;
            if (enviados >= MAX_LIBROS) break;
            continue;
          }

          try {
            const r = await fetch(downloadUrl(iaId, f.nombre), {
              headers: { "User-Agent": "Mozilla/5.0 (compatible; OpenLibraryBot/1.0)", Accept: "*/*" },
              signal: AbortSignal.timeout(TIMEOUT_DOWNLOAD),
            });
            if (!r.ok) throw new Error(`HTTP ${r.status}`);
            const buffer = Buffer.from(await r.arrayBuffer());

            await sock.sendMessage(
              from,
              {
                document: buffer,
                fileName: `${nombreSeguro(titulo)}${f.ext}`,
                mimetype: f.mime,
                caption:
                  `📖 *${titulo}*\n` +
                  `> 👤 ${autores} (${anio})\n` +
                  `> 📄 ${f.formato} · ${(buffer.length / 1e6).toFixed(1)} MB\n` +
                  `> 🔗 https://archive.org/details/${iaId}`,
              },
              { quoted: msg },
            );
            enviados++;
            await sleep(1000);
          } catch {
            omitidos++;
          }

          if (enviados >= MAX_LIBROS) break;
        }

        if (enviados >= MAX_LIBROS) break;
      }

      await editar(
        `✅ \`listo\`\n` +
          `> ⏤͟͟͞͞⊱☕︎ *enviados:* ${enviados}\n` +
          `> ⏤͟͟͞͞⊱☕︎ *omitidos:* ${omitidos}\n` +
          `> ⏤͟͟͞͞⊱☕︎ *consulta:* ${consulta}`,
      );
    } catch (e) {
      await editar(
        `❌ \`error\`\n> ⏤͟͟͞͞⊱☕︎ *detalle:* ${String(e.message || e).slice(0, 200)}`,
      );
    }
  },
};