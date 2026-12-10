// covers.js
// server-side code
// Book covers, cached on disk. A cover is fetched once, saved as <COVERS_DIR>/<book id>.<ext>
// and recorded in the book as `cover: {file, source, width, height, bytes, fetched}`.
// A book with no match gets `coverTried: <ms>`, so that it is not searched again until `retryAfter`.
//
// Sources, in order: Google Books (the largest image it has; only with GOOGLE_BOOKS_KEY, since
// keyless requests share a quota that is often closed) and Open Library (no key needed).

const fs = require("fs");
const os = require("os");
const path = require("path");
const axios = require("axios");

const COVERS_DIR = process.env.COVERS_DIR || path.join(os.homedir(), ".library", "covers");
const AGENT = "library-covers/1.0";
const MIN_WIDTH = 120; // below this it is a placeholder or a thumbnail not worth keeping
const RETRY_AFTER = 30 * 24 * 3600 * 1000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Size of a jpeg or png without decoding it
 * @param {Buffer} buf Image bytes
 * @returns {object|null} {width, height, ext} or null if not a jpeg/png
 */
const imageSize = (buf) => {
  if (buf.length > 24 && buf.readUInt32BE(0) === 0x89504e47) {
    return {ext: "png", width: buf.readUInt32BE(16), height: buf.readUInt32BE(20)};
  }
  if (buf.length > 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) {
        i += 1;
        continue;
      }
      const marker = buf[i + 1];
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
        return {ext: "jpg", height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7)};
      }
      i += 2 + buf.readUInt16BE(i + 2);
    }
  }

  return null;
};

/* ---------- matching ---------- */

const fold = (s) => String(s || "").normalize("NFD").replace(/[̀-ͯ]/g, "")
  .toLowerCase();
const STOP = new Set(["the", "a", "an", "of", "and", "to", "in", "on", "for", "de", "la", "le", "el", "les", "der", "die", "das"]);
const tokens = (s) => fold(s).replace(/[^a-z0-9]+/g, " ").split(" ")
  .filter((w) => w && !STOP.has(w));

// the title without its subtitle, and without the leftovers of file names
const mainTitle = (title) => String(title || "").split(/[:;(\[]/)[0].replace(/_/g, " ")
  .trim();

const firstAuthor = (authors) => {
  const first = String(Array.isArray(authors) ? authors[0] : authors || "").split(/,|;| and | & /)[0];

  return first.trim();
};
const lastName = (name) => tokens(name).pop() || "";

/**
 * How well a candidate's title matches ours: 0..1
 * @param {string} ours Our title
 * @param {string} theirs Candidate title
 * @returns {number} Score
 */
const titleScore = (ours, theirs) => {
  const a = tokens(mainTitle(ours));
  const b = tokens(mainTitle(theirs));
  if (!a.length || !b.length) {
    return 0;
  }
  const common = a.filter((w) => b.includes(w)).length;

  return common / Math.max(a.length, b.length);
};

const authorMatches = (book, names) => {
  const want = lastName(firstAuthor(book.authors));
  if (!want) {
    return null; // we do not know the author
  }

  return (names || []).some((n) => tokens(n).includes(want));
};

/* ---------- sources ---------- */

const get = (url, options = {}) => axios.get(url, {
  timeout: 20000,
  headers: {"User-Agent": AGENT},
  ...options
});

const download = async (url) => {
  const res = await get(url, {responseType: "arraybuffer", maxContentLength: 30 * 1024 * 1024});
  const bytes = Buffer.from(res.data);
  const size = imageSize(bytes);
  if (!size || size.width < MIN_WIDTH) {
    return null;
  }

  return {bytes, ...size};
};

const fromGoogle = async (book, key) => {
  const title = mainTitle(book.title);
  const author = lastName(firstAuthor(book.authors));
  const q = `intitle:"${title}"${author ? `+inauthor:${author}` : ""}`;
  const res = await get("https://www.googleapis.com/books/v1/volumes", {params: {q, maxResults: 8, key, printType: "books"}});
  const items = (res.data.items || [])
    .filter((it) => it.volumeInfo && it.volumeInfo.imageLinks)
    .map((it) => ({it, score: titleScore(book.title, it.volumeInfo.title)}))
    .filter((x) => x.score >= 0.75 && authorMatches(book, x.it.volumeInfo.authors) !== false)
    .sort((x, y) => y.score - x.score);
  for (const {it} of items.slice(0, 3)) {
    // zoom=0 is the largest size the front-cover endpoint gives
    const urls = [`https://books.google.com/books/content?id=${it.id}&printsec=frontcover&img=1&zoom=0`,
      it.volumeInfo.imageLinks.thumbnail.replace("http:", "https:")];
    for (const url of urls) {
      const img = await download(url).catch(() => null);
      if (img) {
        return {...img, source: "google", sourceId: it.id};
      }
    }
  }

  return null;
};

const fromOpenLibrary = async (book) => {
  const title = mainTitle(book.title);
  const author = firstAuthor(book.authors);
  const params = {title, limit: 12, fields: "key,title,author_name,cover_i,edition_count"};
  if (author) {
    params.author = lastName(author);
  }
  const res = await get("https://openlibrary.org/search.json", {params});
  const strict = authorMatches(book, [""]) === null; // no author known: demand an exact title
  const docs = (res.data.docs || [])
    .filter((d) => d.cover_i)
    .map((d) => ({d, score: titleScore(book.title, d.title)}))
    .filter((x) => x.score >= (strict ? 1 : 0.75) && authorMatches(book, x.d.author_name) !== false)
    .sort((x, y) => y.score - x.score || (y.d.edition_count || 0) - (x.d.edition_count || 0));
  let best = null;
  for (const {d} of docs.slice(0, 3)) {
    const img = await download(`https://covers.openlibrary.org/b/id/${d.cover_i}-L.jpg?default=false`).catch(() => null);
    if (img && (!best || img.width * img.height > best.width * best.height)) {
      best = {...img, source: "openlibrary", sourceId: String(d.cover_i)};
    }
    await sleep(250);
  }

  return best;
};

/**
 * Find the best cover for a book
 * @param {object} book Book record
 * @param {object} [options] {googleKey}
 * @returns {Promise<object|null>} {bytes, ext, width, height, source, sourceId} or null
 */
const findCover = async (book, {googleKey} = {}) => {
  if (!mainTitle(book.title)) {
    return null;
  }
  const found = [];
  if (googleKey) {
    found.push(await fromGoogle(book, googleKey).catch((err) => {
      if (err.response && err.response.status === 429) {
        throw Object.assign(new Error("Google Books quota exceeded"), {quota: true});
      }

      return null;
    }));
  }
  if (!found[0]) {
    found.push(await fromOpenLibrary(book).catch(() => null));
  }

  return found.filter(Boolean).sort((x, y) => y.width * y.height - x.width * x.height)[0] || null;
};

/* ---------- cache ---------- */

const coverPath = (book) => (book && book.cover && book.cover.file ? path.join(COVERS_DIR, path.basename(book.cover.file)) : null);

const hasCover = (book) => {
  const file = coverPath(book);

  return Boolean(file) && fs.existsSync(file);
};

const saveCover = async (db, book, found) => {
  fs.mkdirSync(COVERS_DIR, {recursive: true});
  const file = `${book._id}.${found.ext}`;
  fs.writeFileSync(path.join(COVERS_DIR, file), found.bytes);
  const cover = {file, source: found.source, sourceId: found.sourceId, width: found.width, height: found.height,
    bytes: found.bytes.length, fetched: Date.now()};
  await db.update({_id: String(book._id)}, {$set: {cover}, $unset: {coverTried: ""}});

  return cover;
};

// The thumbnail that a chosen match gave (Edit details), downloaded as the book's cover, so that it is also
// seen where only cached covers are shown (the 3D room through the hub). Only the sites the lookups use.
const THUMBNAIL_HOSTS = new Set(["covers.openlibrary.org", "books.google.com", "books.googleusercontent.com"]);

const fromThumbnail = async (book) => {
  let url;
  try {
    url = new URL(String(book.thumbnail || "").replace(/^http:/, "https:"));
  } catch(err) {
    return null;
  }
  if (url.protocol !== "https:" || !THUMBNAIL_HOSTS.has(url.hostname)) {
    return null;
  }
  // Open Library: -M is the medium image, -L the large one
  const href = url.hostname === "covers.openlibrary.org" ? url.href.replace(/-[SM]\.jpg/, "-L.jpg") : url.href;
  const img = await download(href).catch(() => null);

  return img ? {...img, source: url.hostname === "covers.openlibrary.org" ? "openlibrary" : "google", sourceId: "thumbnail"} : null;
};

// Cache the cover of a book that has a thumbnail but no cover yet. Returns true when a cover was saved.
const ensureCoverFromThumbnail = async (db, book) => {
  if (!book || hasCover(book) || !book.thumbnail) {
    return false;
  }
  const found = await fromThumbnail(book);
  if (!found) {
    return false;
  }
  await saveCover(db, book, found);

  return true;
};

const markTried = (db, book) => db.update({_id: String(book._id)}, {$set: {coverTried: Date.now()}});

const wantsCover = (book, {retry = false} = {}) => {
  if (hasCover(book)) {
    return false;
  }

  return retry || !book.coverTried || Date.now() - book.coverTried > RETRY_AFTER;
};

module.exports = {COVERS_DIR, findCover, saveCover, markTried, wantsCover, hasCover, coverPath, imageSize, titleScore, ensureCoverFromThumbnail};
