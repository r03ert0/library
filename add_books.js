// add_books.js
// server-side code
// Adding books by reference: the files stay where they are. A book is a record with the path of
// the file and a macOS bookmark of it (bookmarks.js), nothing is copied or uploaded.

const fs = require("fs");
const path = require("path");
const db = require("./db.js");
const bookmarks = require("./bookmarks.js");
const relink = require("./relink.js");
const covers = require("./covers.js");

const MAX_PATHS = 500;
const MAX_PATH_LENGTH = 1024;
const MIN_SIZE = 16;
const MAX_SIZE = 8 * 1024 * 1024 * 1024;
const SIGNATURES = {".pdf": Buffer.from("%PDF-"), ".epub": Buffer.from([0x50, 0x4b, 0x03, 0x04]), ".djvu": Buffer.from("AT&TFORM")};

/**
 * Check a file that is about to become a book
 * @param {*} file Candidate path
 * @returns {Promise<string|null>} The reason it is refused, or null if it is a book
 */
const refusal = async (file) => {
  if (typeof file !== "string" || !file || file.length > MAX_PATH_LENGTH || file.includes("\0")) {
    return "not a valid path";
  }
  if (!path.isAbsolute(file)) {
    return "the path is not absolute";
  }
  if (path.normalize(file) !== file || file.split("/").includes("..")) {
    return "the path is not normalised";
  }
  const ext = path.extname(file).toLowerCase();
  if (!SIGNATURES[ext]) {
    return "not a pdf, epub or djvu file";
  }
  let stat;
  try {
    stat = await fs.promises.stat(file); // follows a symbolic link: it is the target that must be a book
  } catch(err) {
    return err.code === "ENOENT" ? "the file does not exist" : "the file cannot be read";
  }
  if (!stat.isFile()) {
    return "not a regular file";
  }
  if (stat.size < MIN_SIZE || stat.size > MAX_SIZE) {
    return "the file size is not plausible for a book";
  }
  try {
    const handle = await fs.promises.open(file, "r");
    try {
      const head = Buffer.alloc(8);
      await handle.read(head, 0, 8, 0);
      const sig = SIGNATURES[ext];
      if (!head.subarray(0, sig.length).equals(sig)) {
        return `the content is not a ${ext.slice(1)} file`;
      }
    } finally {
      await handle.close();
    }
  } catch(err) {
    return "the file cannot be read";
  }

  return null;
};

// "Deep_Learning  2nd.pdf" -> "Deep Learning 2nd"
const tidyTitle = (file) => path.basename(file, path.extname(file)).normalize("NFC")
  .replace(/[_\s]+/g, " ")
  .trim();

/* ---------- background enrichment: details from Google Books or Open Library, then the cover ---------- */

const queue = [];
let working = false;

const FIELDS = ["authors", "industryIdentifiers", "pageCount", "dimensions", "thumbnail", "doi", "year", "publisher", "journal"];

// Where an identifier was found decides whether it is trusted here. The last pages of a book are mostly its
// references: their DOIs are shown to the user (Edit details) but never used on their own.
const TRUSTED = new Set(["metadata", "filename", "first-pages"]);

// Details from an identifier of the file (its name, its metadata, its first pages): by DOI, then by ISBN.
// An identifier is authoritative, so the title is not compared.
const findByIdentifier = async (book) => {
  if (typeof book.path !== "string") {
    return undefined;
  }
  try {
    const found = await require("./identify.js").identify(book.path);
    const lookup = require("./lookup.js");
    for (const doi of found.dois.filter((d) => TRUSTED.has(found.sources[d])).slice(0, 2)) {
      const info = await lookup.byDoi(doi);
      if (info) {
        return info;
      }
    }
    for (const {isbn13} of found.isbns.filter((i) => TRUSTED.has(found.sources[i.isbn13])).slice(0, 2)) {
      const info = await lookup.byIsbn(isbn13);
      if (info) {
        return info;
      }
    }
  } catch(err) {
    // no identifier match: the title is tried next
  }

  return undefined;
};

// Identifiers first; then Google Books by title; if it has no clear match (or cannot be reached), Open Library
const findDetails = async (book) => {
  const byId = await findByIdentifier(book);
  if (byId) {
    return {...byId, byIdentifier: true};
  }
  const {getBookInfoFromGoogle, searchOpenLibrary, searchTitle} = require("./book_info.js");
  const wanted = searchTitle(book.title);
  const clear = (info) => info && info.title && covers.titleScore(wanted, info.title) >= 0.9;
  try {
    const info = await getBookInfoFromGoogle({title: wanted});
    if (clear(info)) {
      return info;
    }
  } catch(err) {
    // try Open Library
  }
  try {
    const matches = (await searchOpenLibrary({title: wanted})).filter(clear);
    matches.sort((x, y) => covers.titleScore(wanted, y.title) - covers.titleScore(wanted, x.title));

    return matches[0];
  } catch(err) {
    return undefined;
  }
};

const enrich = async (book) => {
  let current = book;
  try {
    // only a clear match fills in the details
    const info = await findDetails(book);
    if (info) {
      if (info.byIdentifier && info.title) {
        // the title stays as the user has it, but the cover is looked for with the real one
        current = {...book, title: info.title};
      }
      const set = {};
      for (const key of FIELDS) {
        if (info[key] !== undefined) {
          set[key] = info[key];
        }
      }
      if (Object.keys(set).length) {
        await db.update({_id: String(book._id)}, {$set: set});
        current = {...current, ...set};
      }
    }
  } catch(err) {
    // no details: the book stays as it is
  }
  try {
    const found = await covers.findCover(current, {googleKey: process.env.GOOGLE_BOOKS_KEY});
    if (found) {
      await covers.saveCover(db, current, found);
    } else {
      await covers.markTried(db, current);
    }
  } catch(err) {
    // no cover
  }
};

const work = async () => {
  if (working) {
    return;
  }
  working = true;
  while (queue.length) {
    await enrich(queue.shift()).catch(() => {});
  }
  working = false;
};

const enqueueEnrichment = (book) => {
  if (process.env.LIBRARY_NO_ENRICH === "1") {
    return;
  }
  queue.push(book);
  work();
};

/**
 * Add books by reference
 * @param {string[]} paths Absolute paths
 * @returns {Promise<object>} {added: [{_id, title, path}], skipped: [{path, reason}], refused: [{path, reason}]}
 */
const addPaths = async (paths) => {
  const out = {added: [], skipped: [], refused: []};
  const seen = new Set();
  const good = [];
  for (const file of paths) {
    const why = await refusal(file);
    if (why) {
      out.refused.push({path: String(file).slice(0, MAX_PATH_LENGTH), reason: why});
    } else if (seen.has(file)) {
      out.skipped.push({path: file, reason: "listed twice"});
    } else {
      seen.add(file);
      good.push(file);
    }
  }
  if (!good.length) {
    return out;
  }

  // books whose file moved: if one of them now is one of these files, it is that book
  const unlocated = new Map();
  if (bookmarks.isDarwin()) {
    const withMark = (await db.find({fileBookmark: {$exists: true}})).slice(0, 2000);
    const gone = (await bookmarks.mapLimit(withMark, 32, async (b) => ((await relink.isFile(b.path)) ? null : b))).filter(Boolean).slice(0, 200);
    for (const b of gone) {
      unlocated.set(String(b._id), b);
    }
  }
  const movedTo = new Map(); // path -> book that is there now
  if (unlocated.size) {
    const wanted = new Set(good);
    await bookmarks.mapLimit([...unlocated.values()], 4, async (b) => {
      const found = await relink.locate(b);
      if (found && wanted.has(found.path)) {
        movedTo.set(found.path, {book: b, found});
      }
    });
  }

  for (const file of good) {
    if (await relink.findByPath(file)) {
      out.skipped.push({path: file, reason: "already in the library"});
      continue;
    }
    if (movedTo.has(file)) {
      const {book, found} = movedTo.get(file);
      await relink.apply(book, found);
      out.skipped.push({path: file, reason: "already in the library (the book had moved, its record now follows the file)"});
      continue;
    }
    const title = tidyTitle(file);
    const record = {path: file, title, authors: []};
    const bookmark = await bookmarks.create(file);
    if (bookmark) {
      record.fileBookmark = bookmark;
    }
    const inserted = await db.insert(record);
    out.added.push({_id: String(inserted._id), title, path: inserted.path});
    enqueueEnrichment(inserted);
  }

  return out;
};

module.exports = {MAX_PATHS, refusal, tidyTitle, addPaths, findDetails};
