// host.js
// server-side code
// A book host: dials out to the hub (HUB_URL) and answers its read requests with the code
// this server already has (db.js, notes.js, library.js, covers.js). Protocol: docs/6.plan_book-hosts.md.
// A local `path` never leaves this process; every request is checked with tokens.js.

const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const {Writable} = require("stream");
const WebSocket = require("faye-websocket");
const db = require("./db.js");
const notes = require("./notes.js");
const library = require("./library.js");
const sections = require("./sections.js");
const layouts = require("./layouts.js");

// `bookmark`, `note`, `move` and `section` are the only writes: they need a token created with `write` (see tokens.js)
const OPS = ["books", "book", "read", "cover", "info", "sections", "check", "bookmark", "note", "move", "section", "settings"];
const BOOK_ID_RE = /^[0-9a-f]{24}$/i;
const CHUNK = 64 * 1024;
const INITIAL_CREDIT = 8;
const PING_MS = 25000;
const SILENT_MS = 70000;

/* ---------- identity ---------- */

const defaultKeyFile = () => process.env.HOST_KEY_FILE || path.join(os.homedir(), ".library", "host-key.json");

/**
 * Load the ed25519 key of this host, creating it on the first start
 * @param {string} [file] Key file (default ~/.library/host-key.json)
 * @returns {object} {hostId, privateKey (KeyObject), pub (DER base64)}
 */
const loadKey = (file = defaultKeyFile()) => {
  let stored;
  try {
    stored = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch(err) {
    if (err.code !== "ENOENT") {
      // an unreadable or damaged key is not replaced: a new key is a new host id on the hub, and every invitation
      // link would stop working. Fix or remove the file by hand.
      throw new Error(`the host key ${file} cannot be read (${err.message}); fix it, or delete it to make a new host id`);
    }
    const {publicKey, privateKey} = crypto.generateKeyPairSync("ed25519");
    stored = {
      publicKey: publicKey.export({type: "spki", format: "der"}).toString("base64"),
      privateKey: privateKey.export({type: "pkcs8", format: "der"}).toString("base64"),
      created: new Date().toISOString()
    };
    fs.mkdirSync(path.dirname(file), {recursive: true, mode: 0o700});
    fs.writeFileSync(file, JSON.stringify(stored, null, 2), {mode: 0o600});
  }
  const der = Buffer.from(stored.publicKey, "base64");

  return {
    hostId: crypto.createHash("sha256").update(der).digest("hex")
      .slice(0, 20),
    pub: stored.publicKey,
    privateKey: crypto.createPrivateKey({key: Buffer.from(stored.privateKey, "base64"), format: "der", type: "pkcs8"})
  };
};

/* ---------- tokens (fail closed) ---------- */

const denyAll = {
  authorize: async () => ({ok: false, status: 503, reason: "tokens unavailable"}),
  filterBook: async () => null
};
// Stub for tests only: allows everything
let stubGuestWrite = true;
const allowAll = {
  authorize: async () => ({ok: true, scope: {all: true}, write: true, tokenWrite: true, owner: true, guestWrite: stubGuestWrite}),
  setGuestWrite: async (v) => {
    stubGuestWrite = v;

    return v;
  },
  filterBook: async (book) => book,
  filterSection: ({id, title, position, rotation}) => ({id, title, position, rotation})
};

const loadTokens = () => {
  const test = process.env.NODE_ENV === "test";
  if (test && process.env.HOST_TOKENS_STUB === "1") {
    return allowAll;
  }
  try {
    return require("./tokens.js");
  } catch(err) {
    if (err.code === "MODULE_NOT_FOUND" && /tokens\.js/.test(err.message)) {
      return test ? allowAll : denyAll;
    }
    console.log("host: tokens.js failed to load:", err.message);

    return denyAll;
  }
};

const inScope = (scope, book) => {
  if (!scope) {
    return false;
  }
  if (scope.all) {
    return true;
  }
  if (Array.isArray(scope.books)) {
    return scope.books.map(String).includes(String(book._id));
  }
  if (Array.isArray(scope.tags)) {
    return Array.isArray(book.tags) && book.tags.some((t) => scope.tags.includes(t));
  }

  return false;
};

/* ---------- request handling ---------- */

class OpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// Writable that stands in for the http response of library.js: it collects the status and
// headers, and hands the body to `onChunk`, which may wait (flow control)
class ResponseSink extends Writable {
  constructor(onHead, onChunk) {
    super();
    this.statusCode = 200;
    this.headers = {};
    this.headSent = false;
    this.onHead = onHead;
    this.onChunk = onChunk;
  }

  setHeader(name, value) {
    this.headers[name.toLowerCase()] = String(value);
  }

  getHeader(name) {
    return this.headers[name.toLowerCase()];
  }

  removeHeader(name) {
    delete this.headers[name.toLowerCase()];
  }

  get headersSent() {
    return this.headSent;
  }

  sendHead() {
    if (!this.headSent) {
      this.headSent = true;
      this.onHead(this.statusCode, this.headers);
    }
  }

  _write(chunk, enc, cb) {
    this.sendHead();
    this.onChunk(Buffer.from(chunk)).then(() => cb(), (err) => cb(err));
  }

  _final(cb) {
    this.sendHead();
    cb();
  }
}

/**
 * Start the host
 * @param {object} options {hubUrl, name, listed, keyFile}
 * @returns {object} {hostId, connected(), stop()}
 */
const startHost = (options = {}) => {
  const key = loadKey(options.keyFile);
  const name = options.name || process.env.HOST_NAME || os.hostname();
  const listed = options.listed !== undefined ? options.listed : process.env.HOST_LISTED === "1";
  const hubUrl = new URL(options.hubUrl);
  hubUrl.protocol = hubUrl.protocol === "https:" || hubUrl.protocol === "wss:" ? "wss:" : "ws:";
  hubUrl.pathname = hubUrl.pathname.replace(/\/$/, "") + "/_host";
  hubUrl.hash = "";
  const tokens = loadTokens();

  let ws = null;
  let ready = false;
  let stopped = false;
  let delay = 1000;
  let retryTimer = null;
  let pingTimer = null;
  let lastSeen = 0;
  const active = new Map(); // id -> {cancelled, credits, wake, abort}

  const sendText = (obj) => {
    if (ws) {
      ws.send(JSON.stringify(obj));
    }
  };

  const sendError = (id, status, message) => sendText({t: "err", id, status, message});

  const sendBody = (id, req, status, headers, body) => {
    const buf = Buffer.from(body);
    sendText({t: "res", id, status, headers: {...headers, "content-length": String(buf.length)}});
    for (let i = 0; i < buf.length; i += CHUNK) {
      const frame = Buffer.alloc(4);
      frame.writeUInt32BE(id);
      ws.send(Buffer.concat([frame, buf.subarray(i, i + CHUNK)]));
    }
    sendText({t: "end", id});
  };

  // wait for a credit; false if the request was cancelled meanwhile
  const takeCredit = async (req) => {
    while (req.credits <= 0 && !req.cancelled) {
      await new Promise((resolve) => {
        req.wake = resolve;
      });
    }
    if (req.cancelled) {
      return false;
    }
    req.credits -= 1;

    return true;
  };

  const authorize = async (msg, bookId) => {
    let auth;
    try {
      auth = await tokens.authorize(msg.token, msg.op, bookId);
    } catch(err) {
      console.log("host: authorize failed:", err.message);
      throw new OpError(500, "authorization failed");
    }
    if (!auth || !auth.ok) {
      throw new OpError(auth && Number.isInteger(auth.status) ? auth.status : 403, (auth && auth.reason) || "denied");
    }

    return {scope: auth.scope, write: auth.write === true, tokenWrite: auth.tokenWrite === true, owner: auth.owner === true, guestWrite: auth.guestWrite === true, label: typeof auth.label === "string" ? auth.label : "", private: auth.private === true};
  };

  // the book, checked against the scope of the token
  const loadBook = async (scope, bookId) => {
    const book = await db.findOne({_id: bookId});
    if (!book) {
      throw new OpError(404, "book not found");
    }
    if (!inScope(scope, book)) {
      throw new OpError(403, "token scope");
    }

    return book;
  };

  // book as the visitor may see it: never with its path
  const present = async (book) => {
    const filtered = await tokens.filterBook({...book});
    if (!filtered) {
      throw new OpError(403, "token scope");
    }
    delete filtered.path;

    return filtered;
  };

  // run library.js's own handler for `read` and `cover` (Range, remote urls, cover cache)
  const viaLibrary = (id, req, mode, book, range) => new Promise((resolve) => {
    const source = book.path ? {path: book.path} : {url: book.url};
    if (!source.path && !source.url) {
      resolve(sendError(id, 404, "book unavailable"));

      return;
    }
    const field = book.path ? "path" : "url";
    // library.js decodes the value with unescape(), like the clients that send escape(path): the value must be
    // escape()d (not UTF-8 percent-encoded, which turns "é" into "Ã©"), and then URI-encoded once for the query parser
    const query = `mode=${mode}&${field}=${encodeURIComponent(escape(source[field]))}`;
    const fakeReq = {method: "GET", url: `/?${query}`, headers: range ? {range} : {}, _parsedUrl: {query}};
    let failed = null;
    const sink = new ResponseSink((status, headers) => {
      if (status >= 400) {
        failed = {status, body: ""};
      } else {
        const out = {};
        for (const h of ["content-type", "content-length", "content-range", "accept-ranges", "cache-control", "etag", "last-modified"]) {
          if (headers[h]) {
            out[h] = headers[h];
          }
        }
        sendText({t: "res", id, status, headers: out});
      }
    }, async (chunk) => {
      if (failed) {
        failed.body += chunk.toString().slice(0, 200);

        return;
      }
      for (let i = 0; i < chunk.length; i += CHUNK) {
        if (!await takeCredit(req)) {
          throw new Error("cancelled");
        }
        const frame = Buffer.alloc(4);
        frame.writeUInt32BE(id);
        ws.send(Buffer.concat([frame, chunk.subarray(i, i + CHUNK)]));
      }
    });
    req.abort = () => sink.destroy();
    sink.on("close", () => {
      if (failed) {
        sendError(id, failed.status, failed.body.trim() || "error");
      } else if (!req.cancelled && sink.writableFinished) {
        sendText({t: "end", id});
      } else if (!req.cancelled) {
        sendError(id, 500, "read failed");
      }
      resolve();
    });
    library(fakeReq, sink, () => sink.destroy());
  });

  // Validate strictly, then reuse the code of the local websocket messages (notes.js)
  const writeOp = async (op, bookId, body) => {
    let job;
    try {
      if (op === "bookmark") {
        if (Object.keys(body).some((k) => k !== "page")) {
          throw new Error("Invalid bookmark");
        }
        const page = notes.cleanBookmark(body.page);
        job = () => notes.setBookmark(bookId, page);
      } else {
        const {action, input} = notes.parseWrite(body);
        job = async () => ({_id: bookId, notes: await notes.run(bookId, action, input)});
      }
    } catch(err) {
      throw new OpError(400, err.message);
    }
    try {
      return await job();
    } catch(err) {
      throw new OpError(/not found/i.test(err.message) ? 404 : 400, err.message);
    }
  };

  // Move of one book or one section header: only `position` and `rotation`, in the shapes the local code saves
  const moveOp = async (move, scope) => {
    await layouts.beforeChange();
    if (move.k === "section") {
      // sections.run("edit") checks the section exists and sets only these fields (and `modified`)
      try {
        return await sections.run("edit", {id: move.id, position: move.p, rotation: sections.rotationOf(move)});
      } catch(err) {
        throw new OpError(/not exist/i.test(err.message) ? 404 : 400, err.message);
      }
    }
    await loadBook(scope, move.id);
    await db.update({_id: move.id}, {$set: {position: move.p, rotation: sections.rotationOf(move)}});

    return {k: "book", id: move.id, position: move.p, rotation: sections.rotationOf(move)};
  };

  const sectionOp = async (args) => {
    let parsed;
    try {
      parsed = sections.parseWrite(args);
    } catch(err) {
      throw new OpError(400, err.message);
    }
    try {
      await layouts.beforeChange();
      const out = await sections.run(parsed.action, parsed.input);
      // after an edit the whole section is answered, so that the hub can tell the others
      const section = parsed.action === "edit" ? await sections.one(parsed.input.id) : out;

      return {action: parsed.action, section};
    } catch(err) {
      throw new OpError(/not exist/i.test(err.message) ? 404 : 400, err.message);
    }
  };

  // op `settings`: only an owner token (tokens.authorize says 403 otherwise); one boolean; at most 10 changes a minute
  const settingsHits = [];
  const settingsOp = async (args) => {
    const now = Date.now();
    while (settingsHits.length && now - settingsHits[0] > 60000) {
      settingsHits.shift();
    }
    if (settingsHits.length >= 10) {
      throw new OpError(429, "too many settings changes");
    }
    if (!args || typeof args !== "object" || Array.isArray(args) || Object.keys(args).some((k) => k !== "guestWrite") || typeof args.guestWrite !== "boolean") {
      throw new OpError(400, "invalid settings");
    }
    settingsHits.push(now);
    try {
      return {ok: true, guestWrite: await tokens.setGuestWrite(args.guestWrite)};
    } catch(err) {
      throw new OpError(500, "settings failed");
    }
  };

  const run = async (msg, req) => {
    const {id, op, args = {}} = msg;
    if (!OPS.includes(op)) {
      throw new OpError(400, "unknown operation");
    }
    let move = null;
    if (op === "move") {
      move = sections.cleanMove(args);
      if (!move) {
        throw new OpError(400, "invalid move");
      }
    }
    // a section move is authorized as the `section` op (no book, whole-library scope)
    const authOp = move && move.k === "section" ? "section" : op;
    const noBook = ["books", "sections", "check", "section", "settings"].includes(authOp);
    const bookId = noBook ? undefined : String(move ? move.id : args.bookId || "");
    if (!noBook && !BOOK_ID_RE.test(bookId)) {
      throw new OpError(400, "bad book id");
    }
    const {scope, write, tokenWrite, owner, guestWrite, label, private: isPrivate} = await authorize({...msg, op: authOp}, bookId);
    const json = {"content-type": "application/json"};

    if (op === "move") {
      sendBody(id, req, 200, json, JSON.stringify(await moveOp(move, scope)));
    } else if (op === "section") {
      sendBody(id, req, 200, json, JSON.stringify(await sectionOp(args)));
    } else if (op === "settings") {
      sendBody(id, req, 200, json, JSON.stringify(await settingsOp(args)));
    } else if (op === "check") {
      // visitor websocket of the hub: only says that the token is valid, no data
      sendBody(id, req, 200, json, JSON.stringify({ok: true, write, tokenWrite, owner, guestWrite, label, private: isPrivate}));
    } else if (op === "bookmark" || op === "note") {
      // the two writes; tokens.authorize has already required `write === true` and the book in scope
      await loadBook(scope, bookId);
      const {bookId: ignored, ...body} = args;
      sendBody(id, req, 200, json, JSON.stringify(await writeOp(op, bookId, body)));
    } else if (op === "books") {
      const books = await notes.withCounts(await db.find());
      const out = [];
      for (const book of books.filter((b) => inScope(scope, b))) {
        out.push(await present(book));
      }
      sendBody(id, req, 200, json, JSON.stringify(out));
    } else if (op === "sections") {
      // section headers carry no book data; they are shown only to a token that sees the whole library
      let out = [];
      if (scope && scope.all && typeof tokens.filterSection === "function") {
        out = (await sections.run("list", {})).map((s) => tokens.filterSection(s)).filter(Boolean);
      }
      sendBody(id, req, 200, json, JSON.stringify(out));
    } else if (op === "book") {
      const book = await loadBook(scope, bookId);
      const [withCount] = await notes.withCounts([book]);
      sendBody(id, req, 200, json, JSON.stringify(await present(withCount)));
    } else if (op === "info") {
      const book = await loadBook(scope, bookId);
      sendBody(id, req, 200, json, JSON.stringify({_id: String(book._id), bookmark: book.bookmark || null, notes: await notes.forBook(book._id)}));
    } else {
      const book = await loadBook(scope, bookId);
      const range = typeof args.range === "string" ? args.range : undefined;
      await viaLibrary(id, req, op === "read" ? "read" : "cover", book, op === "read" ? range : undefined);
    }
  };

  const onRequest = (msg) => {
    if (!Number.isInteger(msg.id) || active.has(msg.id)) {
      return;
    }
    const req = {cancelled: false, credits: INITIAL_CREDIT, wake: null, abort: null};
    active.set(msg.id, req);
    run(msg, req)
      .catch((err) => {
        if (!req.cancelled && ws) {
          if (!(err instanceof OpError)) {
            console.log("host: request failed:", err.message);
          }
          sendError(msg.id, err instanceof OpError ? err.status : 500, err instanceof OpError ? err.message : "internal error");
        }
      })
      .finally(() => active.delete(msg.id));
  };

  const onText = (msg) => {
    if (msg.t === "req") {
      onRequest(msg);
    } else if (msg.t === "cancel" || msg.t === "credit") {
      const req = active.get(msg.id);
      if (!req) {
        return;
      }
      if (msg.t === "credit") {
        req.credits += Number.isInteger(msg.n) && msg.n > 0 && msg.n <= 64 ? msg.n : 0;
      } else {
        req.cancelled = true;
        if (req.abort) {
          req.abort();
        }
      }
      if (req.wake) {
        req.wake();
      }
    }
  };

  const stopRequests = () => {
    for (const req of active.values()) {
      req.cancelled = true;
      if (req.abort) {
        req.abort();
      }
      if (req.wake) {
        req.wake();
      }
    }
  };

  const connect = () => {
    if (stopped) {
      return;
    }
    const socket = new WebSocket.Client(hubUrl.href, [], {maxLength: 1024 * 1024});
    ws = socket;
    ready = false;
    lastSeen = Date.now();
    socket.on("message", (event) => {
      lastSeen = Date.now();
      if (typeof event.data !== "string") {
        return;
      }
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch(err) {
        return;
      }
      if (!msg || typeof msg !== "object") {
        return;
      }
      if (msg.t === "challenge" && typeof msg.nonce === "string") {
        const sig = crypto.sign(null, Buffer.from(msg.nonce, "hex"), key.privateKey).toString("base64");
        sendText({t: "hello", v: 1, hostId: key.hostId, name, listed, pub: key.pub, sig});
      } else if (msg.t === "ready") {
        ready = true;
        delay = 1000;
        console.log("host: connected to hub as", key.hostId);
      } else if (msg.t === "error") {
        console.log("host: hub refused:", msg.message);
      } else if (ready) {
        onText(msg);
      }
    });
    socket.on("error", (event) => {
      console.log("host: connection error:", event && event.message);
    });
    socket.on("close", () => {
      if (ws !== socket) {
        return;
      }
      ws = null;
      ready = false;
      stopRequests();
      if (!stopped) {
        console.log(`host: disconnected, retrying in ${delay} ms`);
        retryTimer = setTimeout(connect, delay);
        delay = Math.min(delay * 2, 60000);
      }
    });
  };

  pingTimer = setInterval(() => {
    if (ws && ready) {
      if (Date.now() - lastSeen > SILENT_MS) {
        ws.close();

        return;
      }
      sendText({t: "ping"});
    }
  }, PING_MS);
  pingTimer.unref();
  connect();

  return {
    hostId: key.hostId,
    connected: () => ready,
    stop: () => {
      stopped = true;
      clearTimeout(retryTimer);
      clearInterval(pingTimer);
      stopRequests();
      if (ws) {
        ws.close();
      }
    }
  };
};

module.exports = {startHost, loadKey, loadTokens, OPS};
