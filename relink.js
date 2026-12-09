// relink.js
// server-side code
// Finding a book again after its file moved: the book keeps a macOS file bookmark (`fileBookmark`,
// see bookmarks.js). When the file is missing, the bookmark is resolved; if it leads to an existing
// file, the `path` of the book is updated, the old one is kept in `previousPath` (open viewer tabs
// and old links keep working), and the bookmark is renewed if it was stale.
// Notes, sections and reading positions are keyed by the _id of the book, so they are not affected.

const fs = require("fs");
const path = require("path");
const db = require("./db.js");
const bookmarks = require("./bookmarks.js");

const EXTENSIONS = [".pdf", ".epub", ".djvu"];
const RETRY_MS = 10 * 60 * 1000; // a book is looked for at most once in this time (list loads)
const SCAN_MS = 30 * 1000; // a scan of the whole list is started at most once in this time
const CONCURRENCY = 4;

const attempts = new Map(); // book _id -> time of the last attempt
const inflight = new Map(); // book _id -> promise of the attempt running
let scanRunning = null;
let scanLast = 0;

const isFile = async (file) => {
  try {
    return (await fs.promises.stat(file)).isFile();
  } catch(err) {
    return false;
  }
};

// true when the file is on a /Volumes/<name> that is not mounted (nothing can be done, and it is no news)
const volumeMissing = async (file) => {
  const match = /^(\/Volumes\/[^/]+)\//.exec(file);
  if (!match) {
    return false;
  }
  try {
    await fs.promises.stat(match[1]);

    return false;
  } catch(err) {
    return true;
  }
};

/**
 * Where does the bookmark of a book lead now? Writes nothing.
 * @param {object} book Book record
 * @returns {Promise<{path: string, stale: boolean}|null>} An existing book file other than the current one, or null
 */
const locate = async (book) => {
  if (!book || !book.fileBookmark || typeof book.path !== "string" || await volumeMissing(book.path)) {
    return null;
  }
  const found = await bookmarks.resolve(book.fileBookmark);
  if (!found || found.path.normalize("NFC") === book.path.normalize("NFC") || found.path.includes("/.Trash/") || !EXTENSIONS.includes(path.extname(found.path).toLowerCase())
    || !await isFile(found.path)) {
    return null;
  }

  return found;
};

/**
 * Point the book to its new path
 * @param {object} book Book record (with _id)
 * @param {{path: string, stale: boolean}} found Result of locate
 * @returns {Promise<object|null>} The updated record, or null if another book already has that path
 */
const apply = async (book, found) => {
  if (await db.findOne({path: found.path})) {
    return null;
  }
  const set = {path: found.path, previousPath: book.path};
  if (found.stale) {
    const fresh = await bookmarks.create(found.path);
    if (fresh) {
      set.fileBookmark = fresh;
    }
  }
  await db.update({_id: String(book._id)}, {$set: set});
  console.log(`relinked: ${book.path} -> ${found.path}`);

  return {...book, ...set};
};

/**
 * If the file of the book is missing and its bookmark leads to it, relink the book
 * @param {object} book Book record
 * @param {object} [options] {minGapMs: shortest time between two attempts for the same book}
 * @returns {Promise<object|null>} The updated record, or null (file present, no bookmark, not found, too soon)
 */
const relinkBook = async (book, {minGapMs = RETRY_MS} = {}) => {
  try {
    if (!book || !book._id || !book.fileBookmark || typeof book.path !== "string" || await isFile(book.path)) {
      return null;
    }
    const key = String(book._id);
    if (inflight.has(key)) {
      return await inflight.get(key);
    }
    if (Date.now() - (attempts.get(key) || 0) < minGapMs) {
      return null;
    }
    attempts.set(key, Date.now());
    const job = (async () => {
      const found = await locate(book);

      return found ? apply(book, found) : null;
    })();
    inflight.set(key, job);
    try {
      return await job;
    } finally {
      inflight.delete(key);
    }
  } catch(err) {
    return null;
  }
};

/**
 * The record of a book named by a path: its current path, or the one it had before a relink
 * @param {string} file Path
 * @returns {Promise<object|null>} Record
 */
const findByPath = async (file) => (await db.findOne({path: file})) || (await db.findOne({previousPath: file}));

/**
 * Relink, within `ms`, the books of a list whose file is missing. What does not finish in time
 * goes on in the background. The books of the list are updated in place.
 * @param {array} books Book records (with _id)
 * @param {number} ms How long to wait at most
 * @returns {Promise<void>} Resolves when done or when the time is up
 */
const scanWithin = async (books, ms) => {
  if (!bookmarks.isDarwin()) {
    return;
  }
  if (!scanRunning && Date.now() - scanLast >= SCAN_MS) {
    scanLast = Date.now();
    const candidates = books.filter((b) => b.fileBookmark && typeof b.path === "string");
    if (candidates.length) {
      scanRunning = (async () => {
        const missing = (await bookmarks.mapLimit(candidates, 32, async (b) => ((await isFile(b.path)) ? null : b))).filter(Boolean);
        const done = await bookmarks.mapLimit(missing, CONCURRENCY, (b) => relinkBook(b));
        for (const updated of done.filter(Boolean)) {
          const original = books.find((b) => String(b._id) === String(updated._id));
          if (original) {
            original.path = updated.path;
            original.previousPath = updated.previousPath;
          }
        }
      })().catch(() => {})
        .finally(() => { scanRunning = null; });
    }
  }
  if (scanRunning) {
    let timer;
    await Promise.race([scanRunning, new Promise((r) => { timer = setTimeout(r, ms); })]);
    clearTimeout(timer);
  }
};

module.exports = {EXTENSIONS, isFile, volumeMissing, locate, apply, relinkBook, findByPath, scanWithin};
