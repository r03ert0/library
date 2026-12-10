// identify_worker.js
// server-side code
// Child process of identify.js: reads ONE book file and prints (to the parent, over IPC) the ISBNs and DOIs it finds,
// never the text itself. It opens no network connection and requires nothing that does. The parent limits its
// time and memory and kills it when it is late, so a malformed file cannot hang or crash the server.
//   pdf : document metadata (Info dictionary, XMP), text of the first 8 and the last 2 pages (10 pages at most)
//   epub: the OPF metadata (dc:identifier, dc:source...), text of the first 3 documents of the reading order
//   djvu: not read (no safe small reader)

const fs = require("fs");
const path = require("path");
const zlib = require("zlib");
const {extractIsbns, extractDois} = require("./identifiers.js");

const FIRST_PAGES = 8;
const LAST_PAGES = 2;
const MAX_PAGES = 10;
const MAX_PAGE_CHARS = 300000;
const MAX_ENTRY_BYTES = 2 * 1024 * 1024;

const scan = (text) => ({isbns: extractIsbns(text), dois: extractDois(text)});

/* ---------- pdf ---------- */

const readPdf = async (file) => {
  // pdf.js runs its "worker" in this process; giving it the worker module directly (instead of letting it
  // require a file by name) also lets the desktop app bundle it into its single executable
  globalThis.pdfjsWorker = require("pdfjs-dist/legacy/build/pdf.worker.js");
  const pdfjs = require("pdfjs-dist/legacy/build/pdf.js");
  const data = new Uint8Array(await fs.promises.readFile(file));
  const doc = await pdfjs.getDocument({
    data, disableWorker: true, isEvalSupported: false, disableFontFace: true, useSystemFonts: false,
    disableAutoFetch: true, verbosity: 0
  }).promise;
  const out = {};

  try {
    const meta = await doc.getMetadata();
    const texts = [];
    for (const value of Object.values(meta.info || {})) {
      if (typeof value === "string") {
        texts.push(value.slice(0, 20000));
      }
    }
    if (meta.metadata) {
      const raw = typeof meta.metadata.getRaw === "function" ? meta.metadata.getRaw() : meta.metadata._data;
      if (typeof raw === "string") {
        texts.push(raw.slice(0, 200000));
      }
    }
    out.metadata = scan(texts.join("\n"));
  } catch(err) {
    out.metadata = {isbns: [], dois: []};
  }

  const n = doc.numPages;
  const first = [];
  for (let i = 1; i <= Math.min(FIRST_PAGES, n); i++) {
    first.push(i);
  }
  const last = [];
  for (let i = Math.max(FIRST_PAGES + 1, n - LAST_PAGES + 1); i <= n; i++) {
    last.push(i);
  }
  const pageText = async (num) => {
    try {
      const page = await doc.getPage(num);
      const content = await page.getTextContent();
      let text = "";
      for (const item of content.items) {
        text += item.str + (item.hasEOL ? "\n" : " ");
        if (text.length > MAX_PAGE_CHARS) {
          break;
        }
      }
      page.cleanup();

      return text;
    } catch(err) {
      return "";
    }
  };
  let firstText = "";
  for (const num of first.slice(0, MAX_PAGES)) {
    firstText += `${await pageText(num)}\n`;
  }
  let lastText = "";
  for (const num of last.slice(0, MAX_PAGES - first.length)) {
    lastText += `${await pageText(num)}\n`;
  }
  out.first = scan(firstText);
  out.last = scan(lastText);
  out.pages = n;
  await doc.destroy();

  return out;
};

/* ---------- epub (a zip: a small reader, only what is needed) ---------- */

const readZip = (buf) => {
  const entries = new Map();
  const min = Math.max(0, buf.length - 66000);
  let eocd = -1;
  for (let i = buf.length - 22; i >= min; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) {
    throw new Error("not a zip file");
  }
  const count = Math.min(buf.readUInt16LE(eocd + 10), 5000);
  let p = buf.readUInt32LE(eocd + 16);
  for (let i = 0; i < count && p + 46 <= buf.length && buf.readUInt32LE(p) === 0x02014b50; i++) {
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const name = buf.toString("utf8", p + 46, p + 46 + nameLen);
    entries.set(name, {method: buf.readUInt16LE(p + 10), size: buf.readUInt32LE(p + 20), offset: buf.readUInt32LE(p + 42)});
    p += 46 + nameLen + extraLen + commentLen;
  }
  const read = (name) => {
    const e = entries.get(name);
    if (!e || e.offset + 30 > buf.length || buf.readUInt32LE(e.offset) !== 0x04034b50) {
      return null;
    }
    const start = e.offset + 30 + buf.readUInt16LE(e.offset + 26) + buf.readUInt16LE(e.offset + 28);
    const raw = buf.subarray(start, start + e.size);
    if (e.method === 0) {
      return raw.subarray(0, MAX_ENTRY_BYTES).toString("utf8");
    }
    if (e.method === 8) {
      return zlib.inflateRawSync(raw, {maxOutputLength: MAX_ENTRY_BYTES}).toString("utf8");
    }

    return null;
  };

  return {entries, read};
};

const unxml = (s) => s.replace(/<[^>]*>/g, " ").replace(/&amp;/g, "&")
  .replace(/&lt;/g, "<")
  .replace(/&gt;/g, ">")
  .replace(/&quot;/g, "\"")
  .replace(/&#x2d;|&#45;/gi, "-");

const readEpub = async (file) => {
  const zip = readZip(await fs.promises.readFile(file));
  const out = {};
  const container = zip.read("META-INF/container.xml") || "";
  const rootfile = (/full-path="([^"]+)"/.exec(container) || [])[1];
  if (!rootfile) {
    return out;
  }
  const opf = zip.read(rootfile) || "";
  const metaTexts = [];
  for (const m of opf.matchAll(/<dc:(?:identifier|source|relation)\b[^>]*>([\s\S]*?)<\/dc:(?:identifier|source|relation)>/gi)) {
    metaTexts.push(unxml(m[1]));
  }
  out.metadata = scan(metaTexts.join("\n"));

  // the first documents of the reading order (title page, copyright page)
  const manifest = new Map();
  for (const m of opf.matchAll(/<item\b[^>]*>/gi)) {
    const id = (/\bid="([^"]*)"/.exec(m[0]) || [])[1];
    const href = (/\bhref="([^"]*)"/.exec(m[0]) || [])[1];
    if (id && href) {
      manifest.set(id, href);
    }
  }
  const dir = path.posix.dirname(rootfile);
  let text = "";
  let taken = 0;
  for (const m of opf.matchAll(/<itemref\b[^>]*\bidref="([^"]*)"/gi)) {
    const href = manifest.get(m[1]);
    if (!href || taken >= 3) {
      continue;
    }
    taken++;
    try {
      const name = path.posix.normalize(path.posix.join(dir === "." ? "" : dir, decodeURIComponent(href.split("#")[0])));
      text += `${unxml(zip.read(name) || "")}\n`;
    } catch(err) {
      // skip this document
    }
  }
  out.first = scan(text);

  return out;
};

/* ---------- main ---------- */

const main = async () => {
  const file = process.argv.length > 2 ? process.argv[process.argv.length - 1] : undefined; // also when run as the desktop executable
  const ext = path.extname(file || "").toLowerCase();
  let result = {};
  if (ext === ".pdf") {
    result = await readPdf(file);
  } else if (ext === ".epub") {
    result = await readEpub(file);
  }

  return result;
};

main()
  .then((result) => process.send({ok: true, result}, () => process.exit(0)))
  .catch((err) => process.send({ok: false, error: (err && err.name) || "error"}, () => process.exit(0)));
