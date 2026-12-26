// library.js
// server-side code

/* eslint-disable no-sync */
const fs = require('fs');
const bookInfo = require('./book_info.js');
const querystring = require('querystring');
const http = require('http');
const https = require('https');
const dns = require('dns').promises;
const net = require('net');
const {pipeline, Transform} = require('stream');
const db = require('./db.js');
const covers = require('./covers.js');
const relink = require('./relink.js');
const bookmarks = require('./bookmarks.js');
const addBooks = require('./add_books.js');
const {identify} = require('./identify.js');
const lookup = require('./lookup.js');
const invitations = require("./invitations.js");
const layouts = require("./layouts.js");
const identifiers = require('./identifiers.js');

// A hub (HUB=1) holds no books: it never adds any (set by server.js)
let hubMode = false;

const MAX_REDIRECTS = 5;
const MAX_BODY_BYTES = 1024 * 1024 * 1024; // 1 GB
const REQUEST_TIMEOUT_MS = 30000;

// Address ranges the server must never fetch from (loopback, private,
// link-local, unspecified, and similar non-public ranges)
const blockedAddresses = new net.BlockList();
for (const [addr, bits] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.168.0.0", 16],
  ["198.18.0.0", 15], ["224.0.0.0", 4], ["240.0.0.0", 4]
]) {
  blockedAddresses.addSubnet(addr, bits, "ipv4");
}
for (const [addr, bits] of [
  ["::", 128], ["::1", 128], ["fc00::", 7], ["fe80::", 10], ["ff00::", 8]
]) {
  blockedAddresses.addSubnet(addr, bits, "ipv6");
}

const isBlockedAddress = (address) => {
  if (net.isIPv4(address)) {
    return blockedAddresses.check(address, "ipv4");
  }
  const mapped = address.toLowerCase().match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) {
    return blockedAddresses.check(mapped[1], "ipv4");
  }

  return blockedAddresses.check(address, "ipv6");
};

/**
 * Resolve a hostname and refuse non-public addresses
 * @param {string} hostname Host name or IP literal
 * @returns {object} The validated {address, family}
 */
const resolvePublicAddress = async (hostname) => {
  const host = hostname.replace(/^\[|\]$/g, "");
  const list = net.isIP(host) ? [{address: host, family: net.isIP(host)}] : await dns.lookup(host, {all: true});
  if (!list.length || list.some(({address}) => isBlockedAddress(address))) {
    throw new Error(`Blocked address for host ${hostname}`);
  }

  return list[0];
};

/**
 * GET a http(s) url without letting the server reach internal addresses.
 * The address checked is the one connected to (no second DNS lookup), and
 * every redirect is checked again.
 * @param {string} urlString Remote url
 * @param {number} redirects Redirects already followed
 * @returns {Promise<http.IncomingMessage>} Response with status 200
 */
const safeGet = async (urlString, redirects = 0) => {
  const url = new URL(urlString);
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`Protocol not allowed: ${url.protocol}`);
  }
  const {address, family} = await resolvePublicAddress(url.hostname);
  const lib = url.protocol === "https:" ? https : http;

  const res = await new Promise((resolve, reject) => {
    const req = lib.get(url, {
      lookup: (host, opts, cb) => (opts && opts.all ? cb(null, [{address, family}]) : cb(null, address, family)),
      timeout: REQUEST_TIMEOUT_MS
    }, resolve);
    req.on("timeout", () => req.destroy(new Error("Request timeout")));
    req.on("error", reject);
  });

  if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
    res.resume();
    if (redirects >= MAX_REDIRECTS) {
      throw new Error("Too many redirects");
    }

    return safeGet(new URL(res.headers.location, url).href, redirects + 1);
  }
  if (res.statusCode !== 200) {
    res.resume();
    throw new Error(`Remote server answered ${res.statusCode}`);
  }

  return res;
};

// Only these paths are served to browsers. Everything else (key.pem, app.js,
// package.json, .git, my_book_*, node_modules internals...) answers 404.
const ALLOWED_FILES = new Set([
  "/", "/index.html", "/list.html", "/viewer.html",
  "/index.js", "/list.js", "/viewer.js", "/books_vr.js", "/room.js", "/planes.js",
  "/move.js", "/teleport.js", "/tractor.js", "/ARButton.js",
  "/panel.js", "/keyboard_vr.js", "/toolbox.js", "/sections_vr.js", "/selection.js", "/presence_vr.js", "/align_vr.js",
  "/undo.js", "/anchor_vr.js", "/preview_vr.js", "/preview_pages.js",
  "/hosts.html", "/hosts.js", "/hosts_page.js",
  "/style.css", "/viewer.css", "/viewer-theme.css", "/viewer-frame.css",
  "/node_modules/qrcode-generator/dist/qrcode.js"
]);
const ALLOWED_DIRS = [
  "/assets/", "/viewer-pdf/", "/viewer-epub/", "/viewer-djvu/",
  "/node_modules/three/build/", "/node_modules/three/examples/jsm/"
];

/**
 * Check a request path against the allowlist
 * @param {string} pathname Raw (still percent-encoded) path of the request
 * @returns {boolean} true if the browser may fetch it
 */
const isAllowedPath = (pathname) => {
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch(err) {
    return false;
  }
  // after one decoding no '%' (double encoding), backslash, NUL, empty,
  // '.' or '..' segment may remain
  if (decoded.includes("%") || decoded.includes("\\") || decoded.includes("\0") || decoded[0] !== "/") {
    return false;
  }
  if (decoded !== "/" && decoded.split("/").slice(1, -1).some((seg) => seg === "" || seg === "." || seg === "..")) {
    return false;
  }
  if (decoded.endsWith("/.") || decoded.endsWith("/..")) {
    return false;
  }
  if (ALLOWED_FILES.has(decoded)) {
    return true;
  }

  // a file inside an allowed folder (no directory listings)
  return !decoded.endsWith("/") && ALLOWED_DIRS.some((dir) => decoded.startsWith(dir));
};

const importBooks = (req, res) => {
  // const booksCSV = fs.readFileSync('my_book_titles.tsv').toString();
  // const books = booksCSV.split("\n").map((row)=> {
  //   const [path, authors, title] = row.split("\t");
  //   return { path, authors, title: title.trim() };
  // });
};

// Error with an HTTP status, answered to the client as is
class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// Answer with a short plain text body, or cut the connection if the headers are gone
const fail = (res, status, message) => {
  if (res.headersSent || res.writableEnded) {
    res.destroy();

    return;
  }
  res.statusCode = status;
  res.setHeader('Content-Type', 'text/plain');
  res.end(message);
};

const sendJSON = (res, statusCode, body) => {
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify(body));
};

// Transform stream that fails when more than `max` bytes go through
const limitBytes = (max) => {
  let size = 0;

  return new Transform({
    transform(chunk, encoding, callback) {
      size += chunk.length;
      callback(size > max ? new Error("Remote file too large") : null, chunk);
    }
  });
};

const queryAllBooks = async (req, res) => {
  console.log("queryAllBooks");
  const { headers, method, url } = req;
  const result = await bookInfo.queryAllBooks();
  const resBody = { headers, method, url, body: result };
  sendJSON(res, 200, resBody);
};

const CONTENT_TYPES = {
  pdf: 'application/pdf',
  djvu: 'image/vnd.djvu',
  epub: 'application/epub+zip'
};

// Query values are strings, unless a parameter is repeated
const asString = (value) => (typeof value === "string" ? value : undefined);

/**
 * Parse a Range header against a file size
 * @param {string} header Value of the Range header
 * @param {number} size File size in bytes
 * @returns {object|null} null: serve everything; {start, end}: partial content
 * @throws {HttpError} 416 if the range is invalid or cannot be satisfied
 */
const parseRange = (header, size) => {
  if (!header || !header.startsWith("bytes=")) {
    return null;
  }
  const spec = header.slice(6).trim();
  if (spec.includes(",")) {
    return null; // multiple ranges: answer with the whole file
  }
  const match = spec.match(/^(\d*)-(\d*)$/);
  if (!match || (match[1] === "" && match[2] === "")) {
    throw new HttpError(416, "Invalid range");
  }
  let start, end;
  if (match[1] === "") {
    // suffix: the last N bytes
    const n = Number(match[2]);
    start = Math.max(size - n, 0);
    end = size - 1;
  } else {
    start = Number(match[1]);
    end = match[2] === "" ? size - 1 : Math.min(Number(match[2]), size - 1);
  }
  if (size === 0 || start >= size || start > end || !Number.isSafeInteger(start)) {
    throw new HttpError(416, "Range not satisfiable");
  }

  return {start, end};
};

// Serve a local file, with Range support
const serveFile = async (req, res, file, type) => {
  let stat;
  try {
    stat = await fs.promises.stat(file);
  } catch(err) {
    throw new HttpError(404, "Book unavailable");
  }
  if (!stat.isFile()) {
    throw new HttpError(404, "Book unavailable");
  }
  const lastModified = stat.mtime.toUTCString();
  res.setHeader('Content-Type', type);
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Last-Modified', lastModified);

  let range = null;
  if (!req.headers["if-range"] || req.headers["if-range"] === lastModified) {
    try {
      range = parseRange(req.headers.range, stat.size);
    } catch(err) {
      res.setHeader('Content-Range', `bytes */${stat.size}`);
      throw err;
    }
  }
  const start = range ? range.start : 0;
  const end = range ? range.end : stat.size - 1;
  const length = stat.size ? end - start + 1 : 0;

  res.statusCode = range ? 206 : 200;
  res.setHeader('Content-Length', length);
  if (range) {
    res.setHeader('Content-Range', `bytes ${start}-${end}/${stat.size}`);
  }
  if (req.method === "HEAD" || length === 0) {
    res.end();

    return;
  }

  const stream = fs.createReadStream(file, {start, end});
  await new Promise((resolve, reject) => {
    stream.once('open', resolve);
    stream.once('error', reject);
  }).catch(() => {
    throw new HttpError(404, "Book unavailable");
  });
  // pipeline closes the file if the client goes away
  pipeline(stream, res, (err) => {
    if (err) {
      console.log("serveFile:", err.message);
    }
  });
};

// Stream a remote book (no Range support: always the whole body)
const serveRemote = async (req, res, url, type) => {
  let remote;
  try {
    remote = await safeGet(url);
  } catch(err) {
    console.log("serveRemote:", err.message);
    throw new HttpError(404, "Book unavailable");
  }
  const length = Number(remote.headers["content-length"]);
  if (length > MAX_BODY_BYTES) {
    remote.destroy();
    throw new HttpError(404, "Book unavailable");
  }
  res.statusCode = 200;
  res.setHeader('Content-Type', type);
  if (remote.headers["content-length"] && !remote.headers["content-encoding"]) {
    res.setHeader('Content-Length', length);
  }
  if (req.method === "HEAD") {
    remote.destroy();
    res.end();

    return;
  }
  pipeline(remote, limitBytes(MAX_BODY_BYTES), res, (err) => {
    if (err) {
      console.log("serveRemote:", err.message);
    }
  });
};

const serveBook = async (req, res) => {
  console.log("Serving book");
  const params = querystring.parse(req._parsedUrl.query);
  const bookPath = asString(params.path);
  const bookUrl = asString(params.url);
  const source = bookPath || bookUrl;
  if (!source) {
    throw new HttpError(404, "Book unavailable");
  }
  const type = CONTENT_TYPES[source.split(".").pop()];
  if (!type) {
    throw new HttpError(400, "Unknown book format");
  }

  if (bookPath) {
    const file = unescape(bookPath);
    // only serve files that are registered in the database (by their path, or by the one they had before moving)
    const record = await relink.findByPath(file);
    if (!record) {
      throw new HttpError(404, "Book unavailable");
    }
    let target = record.path;
    if (!await relink.isFile(target)) {
      // the file moved: its bookmark may know where it is now
      const moved = await relink.relinkBook(record, {minGapMs: 10000});
      if (moved) {
        target = moved.path;
      }
    }
    await serveFile(req, res, target, type);
  } else {
    await serveRemote(req, res, unescape(bookUrl), type);
  }
};

const serveImage = async (req, res) => {
  const params = querystring.parse(req._parsedUrl.query);
  try {
    const remote = await safeGet(unescape(asString(params.path)));
    if (remote.headers["content-type"]) {
      res.setHeader("Content-Type", remote.headers["content-type"]);
    }
    pipeline(remote, limitBytes(MAX_BODY_BYTES), res, (err) => {
      if (err) {
        console.log("serveImage:", err.message);
      }
    });
  } catch(err) {
    console.log("serveImage:", err.message);
    fail(res, 400, "Image unavailable");
  }
};

// A cached cover (see covers.js), found through the path or url of its book
const serveCover = async (req, res) => {
  const params = querystring.parse(req._parsedUrl.query);
  try {
    const path_ = asString(params.path);
    const url_ = asString(params.url);
    const book = path_ ? await relink.findByPath(unescape(path_)) : (url_ ? await db.findOne({url: unescape(url_)}) : null);
    if (book && book.fileBookmark) {
      // the cover is cached by book id and needs no file; the book is found again in the background
      relink.relinkBook(book, {minGapMs: 10 * 60 * 1000}).catch(() => {});
    }
    const file = covers.coverPath(book);
    if (!file || !fs.existsSync(file)) {
      return fail(res, 404, "No cover");
    }
    res.setHeader("Content-Type", file.endsWith(".png") ? "image/png" : "image/jpeg");
    res.setHeader("Cache-Control", "private, max-age=3600");
    fs.createReadStream(file).on("error", () => res.end())
      .pipe(res);
  } catch(err) {
    console.log("serveCover:", err.message);
    fail(res, 500, "Cover unavailable");
  }
};

const readJSONBody = (req) => new Promise((resolve, reject) => {
  const data = [];
  let size = 0;
  req.on('data', (chunk) => {
    size += chunk.length;
    if (size > 1024 * 1024) {
      reject(new HttpError(413, "Body too large"));
    } else {
      data.push(chunk);
    }
  });
  req.on('end', () => {
    try {
      resolve(JSON.parse(Buffer.concat(data)));
    } catch(err) {
      reject(err);
    }
  });
  req.on('error', reject);
});

// POST /?mode=remove with a JSON body {path} or {url}
const removeBook = async (req, res) => {
  console.log("removeBook");
  let book;
  try {
    book = await readJSONBody(req);
  } catch(err) {
    return fail(res, err.status || 400, err.status ? err.message : "Invalid JSON body");
  }
  const path = book && typeof book.path === "string" ? book.path : undefined;
  const url = book && typeof book.url === "string" ? book.url : undefined;
  if (!path && !url) {
    return sendJSON(res, 400, {error: "No path nor url provided"});
  }
  const result = await bookInfo.removeBook({path, url});
  console.log(`  ${path} | ${url}`);

  return sendJSON(res, 200, {body: result});
};

// POST / with a JSON body: the book to add or update
const updateBook = async (req, res) => {
  let book;
  try {
    book = await readJSONBody(req);
  } catch(err) {
    return fail(res, err.status || 400, err.status ? err.message : "Invalid JSON body");
  }
  if (!book || typeof book !== "object" || (typeof book.path !== "string" && typeof book.url !== "string")) {
    return sendJSON(res, 400, {error: "No path nor url provided"});
  }
  const result = await bookInfo.updateBook(book);
  console.log(result);

  return sendJSON(res, 200, {body: result});
};

const methodGet = async (req, res, next) => {
  const params = querystring.parse(req._parsedUrl.query);
  if (params.books) {
    await queryAllBooks(req, res);
  } else if (params.mode && params.mode === "read") {
    await serveBook(req, res);
  } else if (params.mode === "remove") {
    res.statusCode = 405;
    res.setHeader('Allow', 'POST');
    res.end("Use POST to remove a book");
  } else if (params.mode === "cover") {
    await serveCover(req, res);
  } else if (params.mode && params.mode === "image") {
    await serveImage(req, res);
  } else {
    return next();
  }
};

let picking = false;

// Local-only routes that add books: not on a hub, from this origin only, with a header a plain form cannot send
const checkLocalWrite = (req, res) => {
  if (hubMode) {
    fail(res, 404, "Not found");

    return false;
  }
  if (req.headers["x-library-upload"] !== "1") {
    fail(res, 403, "Forbidden");

    return false;
  }
  const {origin, host} = req.headers;
  if (origin !== undefined) {
    let originHost;
    try {
      originHost = new URL(origin).host;
    } catch(err) {
      originHost = null;
    }
    if (!host || originHost !== host) {
      fail(res, 403, "Forbidden");

      return false;
    }
  }

  return true;
};

// Invitation links are secrets, and arrangements move every book: asked from this machine only, and by a name for this machine (a web page that
// points its own domain name at 127.0.0.1 is refused)
const fromThisMachine = (req) => ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress)
  && /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(String(req.headers.host || ""));

// POST /?mode=invitations (invitations.js) and /?mode=arrangements (layouts.js)
const manageOwn = async (req, res, run) => {
  if (!fromThisMachine(req)) {
    return fail(res, 403, "This is managed on the computer that holds the library");
  }
  let body;
  try {
    body = await readJSONBody(req);
  } catch(err) {
    return fail(res, err.status || 400, err.status ? err.message : "Invalid JSON body");
  }
  try {
    res.setHeader("Cache-Control", "no-store");

    return sendJSON(res, 200, {ok: true, ...await run(body)});
  } catch(err) {
    if (!err.status) {
      throw err;
    }

    return sendJSON(res, err.status, {ok: false, error: err.message});
  }
};

// POST /?mode=pick: the native file chooser, then add what was chosen
const pickBooks = async (req, res) => {
  if (!bookmarks.canPick()) {
    return sendJSON(res, 501, {ok: false, error: "The file chooser is available on macOS only. Use import_tsv.js, or add books with their path."});
  }
  if (picking) {
    return sendJSON(res, 409, {ok: false, error: "A file chooser is already open"});
  }
  picking = true;
  try {
    const chosen = await bookmarks.pickFiles();
    if (chosen.length > addBooks.MAX_PATHS) {
      return sendJSON(res, 413, {ok: false, error: `At most ${addBooks.MAX_PATHS} files at a time`});
    }
    const result = chosen.length ? await addBooks.addPaths(chosen) : {added: [], skipped: [], refused: []};

    return sendJSON(res, 200, {ok: true, cancelled: chosen.length === 0, ...result});
  } finally {
    picking = false;
  }
};

// POST /?mode=add with {paths: [...]}: books by their path (drag and drop in the desktop app)
const addBookPaths = async (req, res) => {
  let body;
  try {
    body = await readJSONBody(req);
  } catch(err) {
    return fail(res, err.status || 400, err.status ? err.message : "Invalid JSON body");
  }
  if (!body || !Array.isArray(body.paths)) {
    return sendJSON(res, 400, {ok: false, error: "Expected {paths: [...]}"});
  }
  if (body.paths.length > addBooks.MAX_PATHS) {
    return sendJSON(res, 413, {ok: false, error: `At most ${addBooks.MAX_PATHS} files at a time`});
  }

  return sendJSON(res, 200, {ok: true, ...await addBooks.addPaths(body.paths)});
};

// The file of a book that is in the database, found again through its bookmark if it moved (null: no such local book)
const localFileOf = async (body) => {
  let record = null;
  if (typeof body.path === "string" && body.path.length <= 1024 && !body.path.includes("\0")) {
    record = await relink.findByPath(body.path);
  } else if (typeof body._id === "string" && /^[0-9a-f]{24}$/i.test(body._id)) {
    record = await db.findOne({_id: body._id});
  }
  if (!record || typeof record.path !== "string") {
    return null;
  }
  let target = record.path;
  if (!await relink.isFile(target)) {
    const moved = await relink.relinkBook(record, {minGapMs: 10000});
    if (moved) {
      target = moved.path;
    }
  }

  return target;
};

// POST /?mode=identify with {_id} or {path}: the ISBNs and DOIs of the book's file (see identify.js)
const identifyBook = async (req, res) => {
  let body;
  try {
    body = await readJSONBody(req);
  } catch(err) {
    return fail(res, err.status || 400, err.status ? err.message : "Invalid JSON body");
  }
  if (!body || typeof body !== "object") {
    return sendJSON(res, 400, {ok: false, error: "Expected {_id} or {path}"});
  }
  const file = await localFileOf(body);
  if (!file) {
    return sendJSON(res, 404, {ok: false, error: "Unknown book"});
  }

  return sendJSON(res, 200, {ok: true, ...await identify(file)});
};

// POST /?mode=lookup with {isbn} or {doi}: the details of that book or article (see lookup.js)
const lookupIdentifier = async (req, res) => {
  let body;
  try {
    body = await readJSONBody(req);
  } catch(err) {
    return fail(res, err.status || 400, err.status ? err.message : "Invalid JSON body");
  }
  const detected = body && typeof body === "object" ? identifiers.detect(String(body.isbn || body.doi || "")) : null;
  if (!detected || (body.isbn && detected.type !== "isbn") || (body.doi && detected.type !== "doi")) {
    return sendJSON(res, 400, {ok: false, error: "Expected {isbn} or {doi}, valid"});
  }
  const match = detected.type === "isbn" ? await lookup.byIsbn(detected.isbn13) : await lookup.byDoi(detected.doi);

  return sendJSON(res, 200, {ok: true, match});
};

const methodPost = async (req, res, next) => {
  const params = querystring.parse(req._parsedUrl.query);
  if (params.mode === "remove") {
    return removeBook(req, res);
  }
  if (params.mode === "pick" || params.mode === "add") {
    if (!checkLocalWrite(req, res)) {
      return;
    }

    return params.mode === "pick" ? pickBooks(req, res) : addBookPaths(req, res);
  }

  if (params.mode === "invitations" || params.mode === "arrangements") {
    if (!checkLocalWrite(req, res)) {
      return;
    }

    return manageOwn(req, res, params.mode === "invitations" ? invitations.run : layouts.manage);
  }

  if (params.mode === "identify" || params.mode === "lookup") {
    if (!checkLocalWrite(req, res)) {
      return;
    }

    return params.mode === "identify" ? identifyBook(req, res) : lookupIdentifier(req, res);
  }

  return updateBook(req, res);
};

const handler = async (req, res, next) => {
  try {
    const pathname = (req.url || "").split("?")[0];
    if (!isAllowedPath(pathname)) {
      return fail(res, 404, "Not found");
    }
    if (req.method === "GET" || req.method === "HEAD") {
      await methodGet(req, res, next);
    } else if (req.method === "POST") {
      await methodPost(req, res, next);
    } else {
      return next();
    }
  } catch(err) {
    // never let a rejection escape: answer the request
    if (!err || !err.status || err.status >= 500) {
      console.log("library error:", err && err.message);
    }
    fail(res, err && err.status ? err.status : 500, err && err.status ? err.message : "Internal server error");
  }
};

module.exports = handler;
module.exports.setHubMode = (value) => { hubMode = Boolean(value); };
