// relay.spec.js
// Test of the hub/host relay. Run: node --test relay.spec.js
// Needs MongoDB at 127.0.0.1:27017; uses the database `library_test_tmp` only.
// A hub and a host run as two processes (app.js), on free ports, plain http.

process.env.NODE_ENV = "test";
process.env.MONGO_DB_NAME = "library_test_tmp";

const {test, before, after} = require("node:test");
const assert = require("node:assert");
const {spawn} = require("child_process");
const crypto = require("crypto");
const fs = require("fs");
const http = require("http");
const net = require("net");
const os = require("os");
const path = require("path");
const WebSocket = require("faye-websocket");
const db = require("./db.js");

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "relay-test-"));
const FILE_SIZE = 3 * 1024 * 1024 + 123;
const bytes = crypto.randomBytes(FILE_SIZE);
const pdfPath = path.join(tmp, "test book.pdf");
const covers = path.join(tmp, "covers");
const keyFile = path.join(tmp, "host-key.json");

let hubPort, hostPort, hubProc, hostProc, hostId, bookId, bookId2, accentPath, accentId;
const insertedIds = [];

const freePort = () => new Promise((resolve) => {
  const s = net.createServer().listen(0, "127.0.0.1", () => {
    const {port} = s.address();
    s.close(() => resolve(port));
  });
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const waitFor = async (fn, ms = 10000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    let v = null;
    try {
      v = await fn();
    } catch(err) {
      v = null;
    }
    if (v) {
      return v;
    }
    await sleep(100);
  }
  throw new Error("timeout waiting for condition");
};

const startProc = (env) => spawn(process.execPath, [path.join(__dirname, "app.js")], {
  cwd: __dirname,
  env: {...process.env, NODE_ENV: "test", NO_HTTPS: "1", NO_BROWSER: "1", MONGO_DB_NAME: "library_test_tmp", ...env},
  stdio: "ignore"
});

// GET returning {status, headers, body (Buffer)}; `abortAfter` bytes: destroy the request
const get = (port, urlPath, headers = {}, method = "GET") => new Promise((resolve, reject) => {
  const req = http.request({host: "127.0.0.1", port, path: urlPath, method, headers}, (res) => {
    const chunks = [];
    res.on("data", (c) => chunks.push(c));
    res.on("end", () => resolve({status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks)}));
    res.on("error", reject);
  });
  req.on("error", reject);
  req.end();
});
const hubGet = (urlPath, headers = {}) => get(hubPort, urlPath, headers);
const bearer = {Authorization: "Bearer lib1_test"};

before(async () => {
  hubPort = await freePort();
  hostPort = await freePort();
  fs.writeFileSync(pdfPath, bytes);
  fs.mkdirSync(covers);
  const book = await db.insert({title: "Relay test book", authors: ["Nobody"], path: pdfPath});
  const book2 = await db.insert({title: "Relay test book without file", authors: ["Nobody"], path: path.join(tmp, "missing.pdf")});
  // a title with accents, a semicolon and non-Latin-1 characters in the file name (macOS books have them)
  accentPath = path.join(tmp, "Lamé;Leçons Ñuño 中.pdf");
  fs.writeFileSync(accentPath, bytes);
  const book3 = await db.insert({title: "Accent book", authors: ["Nobody"], path: accentPath});
  accentId = String(book3._id);
  insertedIds.push(book._id, book2._id, book3._id);
  bookId = String(book._id);
  bookId2 = String(book2._id);
  fs.writeFileSync(path.join(covers, `${bookId}.png`), Buffer.concat([Buffer.from("89504e470d0a1a0a0000000d49484452", "hex"), crypto.randomBytes(40)]));
  await db.update({_id: bookId}, {$set: {cover: {file: `${bookId}.png`}}});

  hubProc = startProc({HUB: "1", PORT: String(hubPort), HOME: path.join(tmp, "hubhome")});
  hostProc = startProc({
    HUB_URL: `http://127.0.0.1:${hubPort}`, PORT: String(hostPort), HOST_KEY_FILE: keyFile,
    HOST_NAME: "test host", COVERS_DIR: covers, HOST_TOKENS_STUB: "1"
  });
  await waitFor(() => fs.existsSync(keyFile));
  hostId = crypto.createHash("sha256").update(Buffer.from(JSON.parse(fs.readFileSync(keyFile, "utf8")).publicKey, "base64")).digest("hex")
    .slice(0, 20);
  await waitFor(async () => (await hubGet(`/h/${hostId}/api/books`, bearer)).status === 200);
});

const extraProcs = [];

after(async () => {
  for (const p of [hostProc, hubProc, ...extraProcs]) {
    if (p) {
      p.kill();
    }
  }
  await db.remove({_id: {$in: insertedIds}}).catch(() => null);
  await (await db.collectionOf("tokens")).deleteMany({label: /^relay-write-test/}).catch(() => null);
  await (await db.collectionOf("settings")).deleteMany({}).catch(() => null);
  const col = await db.collectionOf("library");
  await col.deleteMany({_id: {$in: insertedIds}});
  fs.rmSync(tmp, {recursive: true, force: true});
  setTimeout(() => process.exit(), 200).unref();
});

test("key file is created with mode 0600 and the hostId matches", () => {
  assert.strictEqual(fs.statSync(keyFile).mode & 0o777, 0o600);
  assert.match(hostId, /^[0-9a-f]{20}$/);
});

test("books: list without path, behind a token", async () => {
  const res = await hubGet(`/h/${hostId}/api/books`, bearer);
  assert.strictEqual(res.status, 200);
  assert.match(res.headers["content-type"], /application\/json/);
  const list = JSON.parse(res.body);
  const mine = list.find((b) => b._id === bookId);
  assert.ok(mine, "test book is listed");
  assert.strictEqual(mine.title, "Relay test book");
  assert.ok(!list.some((b) => "path" in b), "no book has a path");
  assert.ok(!res.body.toString().includes(tmp), "the local folder never leaks");
  // a token in the query string is NOT accepted any more (it would end up in access logs)
  assert.strictEqual((await hubGet(`/h/${hostId}/api/books?t=lib1_x`)).status, 401);
});

test("session cookie: set from the Bearer token, scoped to the host, then accepted instead of the header", async () => {
  const post = (headers, method = "POST") => new Promise((resolve, reject) => {
    const r = http.request({host: "127.0.0.1", port: hubPort, path: `/h/${hostId}/api/session`, method, headers}, (res) => {
      res.resume();
      res.on("end", () => resolve({status: res.statusCode, headers: res.headers}));
    });
    r.on("error", reject);
    r.end();
  });
  assert.strictEqual((await post({})).status, 401, "no token, no session");
  const set = await post(bearer);
  assert.strictEqual(set.status, 200);
  const cookie = String(set.headers["set-cookie"]);
  assert.match(cookie, /^lib_t=lib1_test;/);
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Lax/);
  assert.ok(cookie.includes(`Path=/h/${hostId}/`), "scoped to this host");
  const withCookie = await hubGet(`/h/${hostId}/api/books`, {Cookie: "lib_t=lib1_test"});
  assert.strictEqual(withCookie.status, 200);
  assert.strictEqual((await post({}, "DELETE")).status, 200);
  assert.match(String((await post({}, "DELETE")).headers["set-cookie"]), /Max-Age=0/);
});

test("the root of the hub redirects to the directory page", async () => {
  for (const url of ["/", "/index.html"]) {
    const res = await hubGet(url);
    assert.equal(res.status, 302);
    assert.equal(res.headers.location, "/hosts");
  }
});

test("/hosts serves the directory page", async () => {
  const res = await hubGet("/hosts");
  assert.strictEqual(res.status, 200);
  assert.match(String(res.body), /<html/i);
  assert.strictEqual((await hubGet("/node_modules/qrcode-generator/dist/qrcode.js")).status, 200);
});

test("book and info", async () => {
  const one = await hubGet(`/h/${hostId}/api/book/${bookId}`, bearer);
  assert.strictEqual(one.status, 200);
  assert.strictEqual(JSON.parse(one.body).title, "Relay test book");
  assert.ok(!("path" in JSON.parse(one.body)));
  const info = await hubGet(`/h/${hostId}/api/book/${bookId}/info`, bearer);
  assert.strictEqual(info.status, 200);
  assert.deepStrictEqual(JSON.parse(info.body).notes, []);
  assert.strictEqual((await hubGet(`/h/${hostId}/api/book/${"0".repeat(24)}`, bearer)).status, 404);
});

test("a book whose file name has accents and non-Latin-1 characters can be read", async () => {
  const res = await hubGet(`/h/${hostId}/api/book/${accentId}/file`, {...bearer, Range: "bytes=0-9"});
  assert.strictEqual(res.status, 206);
  assert.strictEqual(res.body.length, 10);
  assert.ok(res.body.equals(bytes.subarray(0, 10)));
});

test("read: whole file, then Range requests", async () => {
  const whole = await hubGet(`/h/${hostId}/api/book/${bookId}/file`, bearer);
  assert.strictEqual(whole.status, 200);
  assert.strictEqual(whole.headers["content-type"], "application/pdf");
  assert.strictEqual(whole.headers["accept-ranges"], "bytes");
  assert.ok(whole.body.equals(bytes), "whole file identical");

  const part = await hubGet(`/h/${hostId}/api/book/${bookId}/file`, {...bearer, Range: "bytes=100-1048675"});
  assert.strictEqual(part.status, 206);
  assert.strictEqual(part.headers["content-range"], `bytes 100-1048675/${FILE_SIZE}`);
  assert.ok(part.body.equals(bytes.subarray(100, 1048676)));

  const tail = await hubGet(`/h/${hostId}/api/book/${bookId}/file`, {...bearer, Range: "bytes=-1000"});
  assert.strictEqual(tail.status, 206);
  assert.ok(tail.body.equals(bytes.subarray(FILE_SIZE - 1000)));

  const bad = await hubGet(`/h/${hostId}/api/book/${bookId}/file`, {...bearer, Range: `bytes=${FILE_SIZE + 5}-`});
  assert.strictEqual(bad.status, 416);
  assert.strictEqual((await hubGet(`/h/${hostId}/api/book/${bookId2}/file`, bearer)).status, 404);
});

test("cover", async () => {
  const res = await hubGet(`/h/${hostId}/api/book/${bookId}/cover`, bearer);
  assert.strictEqual(res.status, 200);
  assert.strictEqual(res.headers["content-type"], "image/png");
  assert.strictEqual((await hubGet(`/h/${hostId}/api/book/${bookId2}/cover`, bearer)).status, 404);
});

test("sections: read-only relay of the section headers, hub redirects /h/<id> to /h/<id>/", async () => {
  const col = await db.collectionOf("sections");
  const {insertedId} = await col.insertOne({title: "Relay section", position: [1, 2, 3], rotation: [0, 1, 0], secret: "x", created: new Date(), modified: new Date()});
  try {
    assert.strictEqual((await hubGet(`/h/${hostId}/api/sections`)).status, 401);
    const res = await hubGet(`/h/${hostId}/api/sections`, bearer);
    assert.strictEqual(res.status, 200);
    const list = JSON.parse(res.body);
    const mine = list.find((x) => x.id === String(insertedId));
    assert.deepStrictEqual(mine, {id: String(insertedId), title: "Relay section", position: [1, 2, 3], rotation: [0, 1, 0]});
    assert.strictEqual((await get(hubPort, `/h/${hostId}/api/sections`, bearer, "POST")).status, 405);
    assert.strictEqual((await hubGet(`/h/${hostId}/api/sections/x`, bearer)).status, 404);
    const redirect = await hubGet(`/h/${hostId}`);
    assert.strictEqual(redirect.status, 301);
    assert.strictEqual(redirect.headers.location, `/h/${hostId}/`);
    const page = await hubGet(`/h/${hostId}/`);
    assert.strictEqual(page.status, 200);
    assert.match(String(page.body), /importmap/);
  } finally {
    await col.deleteOne({_id: insertedId});
  }
});

test("401 without token, 404 unknown host, write ops not reachable", async () => {
  assert.strictEqual((await hubGet(`/h/${hostId}/api/books`)).status, 401);
  assert.strictEqual((await hubGet(`/h/${"a".repeat(20)}/api/books`, bearer)).status, 404);
  for (const method of ["POST", "PUT", "DELETE", "PATCH"]) {
    const res = await get(hubPort, `/h/${hostId}/api/books`, bearer, method);
    assert.strictEqual(res.status, 405, method);
  }
  for (const p of [`/h/${hostId}/api/db`, `/h/${hostId}/api/book/${bookId}/remove`, `/h/${hostId}/api/book/${bookId}/notes`, `/h/${hostId}/api/section`]) {
    assert.strictEqual((await hubGet(p, bearer)).status, 404, p);
  }
  // the hub never answers library.js routes about books on its own
  assert.ok((await hubGet("/?mode=read&path=/etc/hosts.pdf")).status >= 400);
});

test("a hub refuses database writes over its own websocket", async () => {
  const ws = new WebSocket.Client(`ws://127.0.0.1:${hubPort}/`);
  const replies = [];
  ws.on("message", (e) => replies.push(e.data));
  await waitFor(async () => replies.includes("connected"));
  ws.send(`db 1 insert ${JSON.stringify([{title: "hub write", path: "/x.pdf"}])}`);
  await sleep(500);
  ws.close();
  assert.strictEqual(replies.filter((r) => r !== "connected").length, 0);
  assert.strictEqual(await db.findOne({title: "hub write"}), null);
});

/* ---------- raw clients: handshake and protocol details ---------- */

const rawHost = (port, onHello) => new Promise((resolve) => {
  const ws = new WebSocket.Client(`ws://127.0.0.1:${port}/_host`);
  const log = [];
  const api = {ws, log, closed: false, send: (o) => ws.send(typeof o === "string" || Buffer.isBuffer(o) ? o : JSON.stringify(o))};
  ws.on("message", (e) => {
    if (typeof e.data !== "string") {
      return;
    }
    const msg = JSON.parse(e.data);
    log.push(msg);
    if (msg.t === "challenge") {
      onHello(api, msg.nonce);
    }
  });
  ws.on("close", () => {
    api.closed = true;
  });
  ws.on("open", () => resolve(api));
});

const keys = () => {
  const {publicKey, privateKey} = crypto.generateKeyPairSync("ed25519");
  const der = publicKey.export({type: "spki", format: "der"});

  return {privateKey, pub: der.toString("base64"), hostId: crypto.createHash("sha256").update(der).digest("hex")
    .slice(0, 20)};
};

const hello = (k, nonce, over = {}) => ({t: "hello", v: 1, hostId: k.hostId, name: "fake", listed: false, pub: k.pub,
  sig: crypto.sign(null, Buffer.from(nonce, "hex"), k.privateKey).toString("base64"), ...over});

test("handshake: a valid signature is accepted", async () => {
  const k = keys();
  const h = await rawHost(hubPort, (api, nonce) => api.send(hello(k, nonce)));
  await waitFor(async () => h.log.some((m) => m.t === "ready"));
  assert.strictEqual((await hubGet(`/h/${k.hostId}/api/books`)).status, 401); // known, online, no token
  h.ws.close();
  await waitFor(async () => (await hubGet(`/h/${k.hostId}/api/books`, bearer)).status === 503);
});

test("handshake: bad signature, wrong hostId and a signature by another key are rejected", async () => {
  const k = keys();
  const other = keys();
  const attempts = [
    (nonce) => hello(k, nonce, {sig: Buffer.alloc(64).toString("base64")}),
    (nonce) => hello(k, nonce, {hostId: "0".repeat(20)}),
    (nonce) => hello(other, nonce, {hostId: k.hostId}), // claims k's id with another key
    (nonce) => hello({...k, privateKey: other.privateKey}, nonce) // k's public key, signed by another key
  ];
  for (const make of attempts) {
    const h = await rawHost(hubPort, (api, nonce) => api.send(make(nonce)));
    await waitFor(async () => h.closed);
    assert.ok(h.log.some((m) => m.t === "error"));
    assert.ok(!h.log.some((m) => m.t === "ready"));
  }
  assert.strictEqual((await hubGet(`/h/${k.hostId}/api/books`, bearer)).status, 404, "never registered");
});

test("a signature over an old nonce is rejected (replay)", async () => {
  const k = keys();
  const first = await rawHost(hubPort, () => null);
  const nonce1 = await waitFor(async () => (first.log.find((m) => m.t === "challenge") || {}).nonce);
  const old = hello(k, nonce1);
  first.ws.close();
  const h = await rawHost(hubPort, (api) => api.send(old));
  await waitFor(async () => h.closed);
  assert.ok(h.log.some((m) => m.t === "error"));
});

test("relay: only read ops reach the host; flow control credits; cancel; errors; content-type/header filtering; 503 on drop", async () => {
  const k = keys();
  const seen = [];
  const frames = (id, n) => {
    for (let i = 0; i < n; i += 1) {
      const head = Buffer.alloc(4);
      head.writeUInt32BE(id);
      h.send(Buffer.concat([head, Buffer.alloc(64 * 1024, i)]));
    }
  };
  let h;
  h = await rawHost(hubPort, (api, nonce) => api.send(hello(k, nonce)));
  h.ws.on("message", (e) => {
    if (typeof e.data !== "string") {
      return;
    }
    const msg = JSON.parse(e.data);
    seen.push(msg);
    if (msg.t !== "req") {
      return;
    }
    if (msg.args.bookId === "1".repeat(24)) {
      h.send({t: "err", id: msg.id, status: 403, message: "token scope"});
    } else if (msg.op === "read") {
      // a large body sent without waiting; the hub must cancel when the visitor goes away
      h.send({t: "res", id: msg.id, status: 200, headers: {"content-type": "application/pdf", "x-evil": "1", "content-length": String(20 * 64 * 1024)}});
      frames(msg.id, 8);
      h.pump = (n) => frames(msg.id, n);
    } else {
      const body = JSON.stringify({op: msg.op, token: msg.token});
      h.send({t: "res", id: msg.id, status: 200, headers: {"content-type": "text/html", "content-length": String(body.length)}});
      const head = Buffer.alloc(4);
      head.writeUInt32BE(msg.id);
      h.send(Buffer.concat([head, Buffer.from(body)]));
      h.send({t: "end", id: msg.id});
    }
  });
  await waitFor(async () => (await hubGet(`/h/${k.hostId}/api/books`, {Authorization: "Bearer abc"})).status === 200);
  const books = await hubGet(`/h/${k.hostId}/api/books`, {Authorization: "Bearer tok123"});
  assert.deepStrictEqual(JSON.parse(books.body), {op: "books", token: "tok123"});
  assert.strictEqual(books.headers["content-type"], "application/octet-stream", "text/html from a host is not passed on");
  assert.strictEqual(books.headers["x-content-type-options"], "nosniff");
  const forbidden = await hubGet(`/h/${k.hostId}/api/book/${"1".repeat(24)}`, bearer);
  assert.strictEqual(forbidden.status, 403);

  // visitor reads part of a big file, then goes away
  await new Promise((resolve) => {
    const req = http.get({host: "127.0.0.1", port: hubPort, path: `/h/${k.hostId}/api/book/${bookId}/file`, headers: bearer}, (res) => {
      assert.ok(!("x-evil" in res.headers), "headers outside the allowlist are dropped");
      let got = 0;
      res.on("data", (c) => {
        got += c.length;
        if (got >= 128 * 1024) {
          req.destroy();
          resolve();
        }
      });
    });
  });
  await waitFor(async () => seen.some((m) => m.t === "cancel"));
  assert.ok(seen.some((m) => m.t === "credit" && m.n >= 1), "the hub gave credit for written chunks");
  const ops = seen.filter((m) => m.t === "req").map((m) => m.op);
  assert.ok(ops.every((op) => ["books", "book", "read", "cover", "info", "sections", "check"].includes(op)), `ops seen: ${ops}`);

  // a host that does not answer: 504
  seen.length = 0;
  h.ws.removeAllListeners("message");
  // (no handler any more: requests stay unanswered) -> shortened by closing the host: 503
  const pending = hubGet(`/h/${k.hostId}/api/books`, bearer);
  await sleep(300);
  h.ws.close();
  assert.strictEqual((await pending).status, 503);
});

/* ---------- visitor events channel: /h/<hostId>/_events ---------- */

// plain upgrade request: resolves with the HTTP status of a refusal, or 101
const upgradeStatus = (port, urlPath, headers = {}) => new Promise((resolve) => {
  const req = http.request({host: "127.0.0.1", port, path: urlPath, headers: {
    Connection: "Upgrade", Upgrade: "websocket", "Sec-WebSocket-Version": "13", "Sec-WebSocket-Key": crypto.randomBytes(16).toString("base64"), ...headers
  }});
  req.on("response", (res) => {
    res.resume();
    resolve(res.statusCode);
  });
  req.on("upgrade", (res, socket) => {
    socket.destroy();
    resolve(101);
  });
  req.on("error", () => resolve(0));
  req.end();
});

const visitor = (port, hid, token, {cookie = false} = {}) => new Promise((resolve, reject) => {
  const headers = cookie ? {Cookie: `lib_t=${token}`} : {Authorization: `Bearer ${token}`};
  const ws = new WebSocket.Client(`ws://127.0.0.1:${port}/h/${hid}/_events`, [], {headers});
  const v = {ws, log: [], pres: [], closed: null, send: (o) => ws.send(typeof o === "string" ? o : JSON.stringify(o))};
  // presence messages (roster, join, leave, pose) are kept apart from the `open` channel
  ws.on("message", (e) => {
    const m = JSON.parse(e.data);
    (["roster", "join", "leave", "pose"].includes(m.t) ? v.pres : v.log).push(m);
  });
  ws.on("close", (e) => {
    v.closed = e;
  });
  ws.on("error", reject);
  ws.on("open", () => resolve(v));
});

// a fake host that accepts the tokens "good*" and refuses the rest; records what it receives
const fakeEventsHost = async (profiles = {}, onReq = null) => {
  const k = keys();
  const seen = [];
  const h = await rawHost(hubPort, (api, nonce) => api.send(hello(k, nonce)));
  h.ws.on("message", (e) => {
    if (typeof e.data !== "string") {
      return;
    }
    const msg = JSON.parse(e.data);
    seen.push(msg);
    if (msg.t !== "req") {
      return;
    }
    if (msg.op === "check" && msg.token.startsWith("good")) {
      const body = JSON.stringify({ok: true, ...(profiles[msg.token] || {})});
      const head = Buffer.alloc(4);
      head.writeUInt32BE(msg.id);
      h.send({t: "res", id: msg.id, status: 200, headers: {"content-type": "application/json", "content-length": String(body.length)}});
      h.send(Buffer.concat([head, Buffer.from(body)]));
      h.send({t: "end", id: msg.id});
    } else if (onReq && msg.op !== "check") {
      onReq(msg, h);
    } else {
      h.send({t: "err", id: msg.id, status: 401, message: "unknown token"});
    }
  });
  await waitFor(async () => h.log.some((m) => m.t === "ready"));

  return {k, h, seen};
};

const BID = "a".repeat(24);

// opens a raw visitor socket, closes the fake host, and resolves with the first frame the hub sends after that
const rawCloseFrame = (fakeHost, hid, token) => new Promise((resolve, reject) => {
  const req = http.request({host: "127.0.0.1", port: hubPort, path: `/h/${hid}/_events`, headers: {
    Connection: "Upgrade", Upgrade: "websocket", "Sec-WebSocket-Version": "13", "Sec-WebSocket-Key": crypto.randomBytes(16).toString("base64"), Authorization: `Bearer ${token}`
  }});
  req.on("upgrade", (res, socket) => {
    // the hub sends the presence roster first: skip text frames, resolve with the close frame
    let buf = Buffer.alloc(0);
    socket.on("data", (d) => {
      buf = Buffer.concat([buf, d]);
      while (buf.length >= 2) {
        let len = buf[1] & 0x7f;
        let head = 2;
        if (len === 126) {
          if (buf.length < 4) {
            return;
          }
          len = buf.readUInt16BE(2);
          head = 4;
        }
        if ((buf[0] & 0x0f) === 8) {
          socket.destroy();
          resolve(buf);

          return;
        }
        if (buf.length < head + len) {
          return;
        }
        buf = buf.subarray(head + len);
      }
    });
    fakeHost.ws.close();
  });
  req.on("error", reject);
  req.end();
});

test("events: a token is required, and the host decides whether it is valid", async () => {
  const {k, h} = await fakeEventsHost();
  const path = `/h/${k.hostId}/_events`;
  assert.strictEqual(await upgradeStatus(hubPort, path), 401, "no token");
  assert.strictEqual(await upgradeStatus(hubPort, path, {Authorization: "Bearer bad"}), 401, "token refused by the host");
  assert.strictEqual(await upgradeStatus(hubPort, `/h/${"b".repeat(20)}/_events`, {Authorization: "Bearer good1"}), 404, "unknown host");
  assert.strictEqual(await upgradeStatus(hubPort, path, {Authorization: "Bearer good1"}), 101);
  assert.strictEqual(await upgradeStatus(hubPort, path, {Cookie: "lib_t=good1"}), 101, "session cookie");
  h.ws.close();
  await waitFor(async () => (await upgradeStatus(hubPort, path, {Authorization: "Bearer good1"})) === 503);
});

test("events: against the real host, the stub accepts a token and the channel works with the cookie", async () => {
  assert.strictEqual(await upgradeStatus(hubPort, `/h/${hostId}/_events`), 401);
  const a = await visitor(hubPort, hostId, "lib1_test", {cookie: true});
  const b = await visitor(hubPort, hostId, "lib1_test");
  a.send({t: "open", bookId: bookId});
  await waitFor(async () => b.log.length === 1 && a.log.length === 1);
  assert.deepStrictEqual(b.log[0], {t: "open", bookId});
  assert.deepStrictEqual(a.log[0], {t: "delivered", n: 1});
  a.ws.close();
  b.ws.close();
});

test("events: a browser page from another origin is refused", async () => {
  const {k} = await fakeEventsHost();
  const status = await new Promise((resolve) => {
    const req = http.request({host: "127.0.0.1", port: hubPort, path: `/h/${k.hostId}/_events`, headers: {
      Connection: "Upgrade", Upgrade: "websocket", "Sec-WebSocket-Version": "13", "Sec-WebSocket-Key": crypto.randomBytes(16).toString("base64"),
      Origin: "https://robot.braincatalogue.org", Authorization: "Bearer good1"
    }});
    req.on("response", (res) => resolve(res.statusCode));
    req.on("upgrade", () => resolve(101));
    req.on("error", () => resolve(0));
    req.end();
  });
  assert.strictEqual(status, 403);
});

test("events: same token reaches the other visitors only, never another token; invalid messages are ignored; host only gets `check`", async () => {
  const {k, h, seen} = await fakeEventsHost();
  const a1 = await visitor(hubPort, k.hostId, "good1");
  const a2 = await visitor(hubPort, k.hostId, "good1");
  const a3 = await visitor(hubPort, k.hostId, "good1");
  const o = await visitor(hubPort, k.hostId, "good2");
  a1.send({t: "open", bookId: BID});
  await waitFor(async () => a2.log.length === 1 && a3.log.length === 1 && a1.log.length === 1);
  assert.deepStrictEqual(a1.log, [{t: "delivered", n: 2}]);
  assert.deepStrictEqual(a2.log, [{t: "open", bookId: BID}]);
  // a token alone in its group: delivered 0, and nobody else hears it
  o.send({t: "open", bookId: BID});
  await waitFor(async () => o.log.length === 1);
  assert.deepStrictEqual(o.log, [{t: "delivered", n: 0}]);

  // invalid messages: no answer, nobody receives anything
  const bad = [
    {t: "open", bookId: "xyz"}, {t: "open", bookId: "A".repeat(24)}, {t: "open", bookId: "a".repeat(25)}, {t: "open"},
    {t: "close", bookId: BID}, {t: "open", bookId: BID, pad: "x".repeat(300)}, "not json", "[1]", "null", {t: "open", bookId: 5}
  ];
  for (const m of bad) {
    a1.send(m);
  }
  // the burst above (11 messages) is over the 10 messages/s limit: wait for the window to pass before the ping
  await sleep(1200);
  assert.strictEqual(a1.log.length, 1);
  assert.strictEqual(a2.log.length, 1);
  assert.strictEqual(a3.log.length, 1);
  assert.strictEqual(o.log.length, 1);
  a1.send({t: "ping"});
  await waitFor(async () => a1.log.some((m) => m.t === "pong"));

  // nothing a visitor sent reached the host: only `check` requests
  assert.ok(seen.filter((m) => m.t === "req").every((m) => m.op === "check"));
  assert.strictEqual(seen.filter((m) => m.t !== "req" && m.t !== "challenge" && m.t !== "ready" && m.t !== "pong").length, 0);

  // the host goes away: visitors are closed with 1013
  // (faye's client rejects 1013 as a protocol error, so read the close frame of a raw socket)
  const frame = await rawCloseFrame(h, k.hostId, "good1");
  assert.strictEqual(frame.readUInt16BE(2), 1013);
  assert.strictEqual(frame.subarray(4).toString(), "host offline");
  await waitFor(async () => a1.closed && o.closed);
});

test("events: rate limit drops excess messages and closes a flooder", async () => {
  const {k, h} = await fakeEventsHost();
  const a = await visitor(hubPort, k.hostId, "good1");
  const b = await visitor(hubPort, k.hostId, "good1");
  for (let i = 0; i < 40; i += 1) {
    a.send({t: "open", bookId: BID});
  }
  await sleep(600);
  assert.ok(b.log.length <= 20 && b.log.length >= 10, `received ${b.log.length}`);
  for (let i = 0; i < 400; i += 1) {
    a.send({t: "open", bookId: BID});
  }
  await waitFor(async () => a.closed);
  assert.strictEqual(a.closed.code, 1008);
  b.ws.close();
  h.ws.close();
});

test("events: at most 20 visitors per token", async () => {
  const {k, h} = await fakeEventsHost();
  const all = [];
  for (let i = 0; i < 20; i += 1) {
    all.push(await visitor(hubPort, k.hostId, "good1"));
  }
  assert.strictEqual(await upgradeStatus(hubPort, `/h/${k.hostId}/_events`, {Authorization: "Bearer good1"}), 429);
  assert.strictEqual(await upgradeStatus(hubPort, `/h/${k.hostId}/_events`, {Authorization: "Bearer good2"}), 101);
  all.forEach((v) => v.ws.close());
  h.ws.close();
});

/* ---------- presence: poses of the visitors of a host ---------- */

const POSE = {t: "pose", p: [1, 1.6, -2], q: [0, 0, 0, 1]};
const poseOf = (v) => v.pres.filter((m) => m.t === "pose");

test("presence: roster, join, pose and leave reach every visitor of the host (any token), never the sender or another host", async () => {
  const {k, h, seen} = await fakeEventsHost({good1: {label: "ana"}, good2: {label: "bo"}, good3: {label: "cy"}});
  const other = await fakeEventsHost({good1: {label: "zed"}});
  const a = await visitor(hubPort, k.hostId, "good1");
  const z = await visitor(hubPort, other.k.hostId, "good1");
  await waitFor(async () => a.pres.length === 1);
  assert.deepStrictEqual(a.pres[0].visitors, []);
  const b = await visitor(hubPort, k.hostId, "good2");
  await waitFor(async () => b.pres.length === 1 && a.pres.length === 2);
  assert.strictEqual(b.pres[0].t, "roster");
  assert.strictEqual(b.pres[0].visitors.length, 1);
  assert.strictEqual(b.pres[0].visitors[0].name, "ana");
  assert.match(b.pres[0].visitors[0].id, /^[0-9a-f]{8}$/);
  const idA = b.pres[0].visitors[0].id;
  assert.deepStrictEqual(a.pres[1], {t: "join", id: a.pres[1].id, name: "bo"});
  const idB = a.pres[1].id;
  assert.notStrictEqual(idA, idB);
  const c = await visitor(hubPort, k.hostId, "good3");
  await waitFor(async () => a.pres.length === 3 && b.pres.length === 2 && c.pres.length === 1);
  assert.deepStrictEqual(c.pres[0].visitors.map((x) => x.name).sort(), ["ana", "bo"]);
  assert.strictEqual(z.pres.length, 1, "the other host saw no join");

  // a pose with hands: forwarded to the others with the sender id and only the allowed fields
  a.send({...POSE, l: [0, 1, 0, 0, 0, 0, 1], r: [1, 1, 0, 0, 0, 0, 1.05], evil: "x", id: "forged"});
  await waitFor(async () => poseOf(b).length === 1 && poseOf(c).length === 1);
  assert.deepStrictEqual(poseOf(b)[0], {t: "pose", id: idA, p: [1, 1.6, -2], q: [0, 0, 0, 1], l: [0, 1, 0, 0, 0, 0, 1], r: [1, 1, 0, 0, 0, 0, 1]},
    "extra fields stripped, the id is the hub's, the quaternion is normalized");
  await sleep(200);
  assert.strictEqual(poseOf(a).length, 0, "not back to the sender");
  assert.strictEqual(poseOf(z).length, 0, "not to another host");
  assert.strictEqual(b.log.length + c.log.length + a.log.length, 0, "no `open` traffic");

  // leave
  b.ws.close();
  await waitFor(async () => a.pres.some((m) => m.t === "leave") && c.pres.some((m) => m.t === "leave"));
  assert.deepStrictEqual(a.pres.find((m) => m.t === "leave"), {t: "leave", id: idB});

  // the host only ever got `check`
  assert.ok(seen.filter((m) => m.t === "req").every((m) => m.op === "check"));
  assert.strictEqual(seen.filter((m) => !["req", "challenge", "ready", "pong"].includes(m.t)).length, 0);
  [a, c, z].forEach((v) => v.ws.close());
  h.ws.close();
  other.h.ws.close();
});

test("presence: `open` keeps its per-token groups", async () => {
  const {k, h} = await fakeEventsHost({good1: {label: "ana"}, good2: {label: "bo"}});
  const a1 = await visitor(hubPort, k.hostId, "good1");
  const a2 = await visitor(hubPort, k.hostId, "good1");
  const b = await visitor(hubPort, k.hostId, "good2");
  a1.send({t: "open", bookId: BID});
  await waitFor(async () => a2.log.length === 1 && a1.log.length === 1);
  await sleep(150);
  assert.deepStrictEqual(a1.log, [{t: "delivered", n: 1}]);
  assert.strictEqual(b.log.length, 0);
  [a1, a2, b].forEach((v) => v.ws.close());
  h.ws.close();
});

test("presence: names are sanitized (control characters, markup, length)", async () => {
  const {k, h} = await fakeEventsHost({
    good1: {label: "watcher"},
    good2: {label: "<img src=x onerror=alert(1)>\u0007Ana\u202e\n\t"},
    good3: {label: "x".repeat(100)},
    good4: {label: 42},
    good5: {}
  });
  const w = await visitor(hubPort, k.hostId, "good1");
  const names = [];
  for (const t of ["good2", "good3", "good4", "good5"]) {
    await visitor(hubPort, k.hostId, t);
  }
  await waitFor(async () => w.pres.filter((m) => m.t === "join").length === 4);
  const joins = w.pres.filter((m) => m.t === "join").map((m) => m.name);
  assert.ok(!/[<>&\u0007\u202e\n\t]/.test(joins[0]), joins[0]);
  assert.strictEqual(joins[0], "img src=x onerror=alert(");
  assert.strictEqual(joins[1], "x".repeat(24));
  assert.strictEqual(joins[2], "42");
  assert.strictEqual(joins[3], "visitor");
  names.push(...joins);
  h.ws.close();
});

test("presence: a private visitor is not announced and sends nothing, but receives", async () => {
  const {k, h} = await fakeEventsHost({good1: {label: "ana"}, good2: {label: "ghost", private: true}});
  const a = await visitor(hubPort, k.hostId, "good1");
  const p = await visitor(hubPort, k.hostId, "good2");
  await waitFor(async () => p.pres.length === 1);
  assert.deepStrictEqual(p.pres[0].visitors.map((x) => x.name), ["ana"], "the private visitor sees the roster");
  p.send(POSE);
  a.send(POSE);
  await waitFor(async () => poseOf(p).length === 1);
  await sleep(200);
  assert.strictEqual(poseOf(a).length, 0, "the private pose is not forwarded");
  assert.strictEqual(a.pres.length, 1, "not announced");
  const late = await visitor(hubPort, k.hostId, "good1");
  await waitFor(async () => late.pres.length === 1);
  assert.deepStrictEqual(late.pres[0].visitors.map((x) => x.name), ["ana"], "not in the roster");
  p.ws.close();
  await sleep(200);
  assert.ok(!a.pres.some((m) => m.t === "leave"), "no leave for a private visitor");
  [a, late].forEach((v) => v.ws.close());
  h.ws.close();
});

test("presence: invalid poses are ignored", async () => {
  const {k, h} = await fakeEventsHost({good1: {label: "ana"}, good2: {label: "bo"}});
  const a = await visitor(hubPort, k.hostId, "good1");
  const b = await visitor(hubPort, k.hostId, "good2");
  await waitFor(async () => b.pres.length === 1 && a.pres.length === 2);
  const bad = [
    {t: "pose", p: [1e999, 0, 0], q: [0, 0, 0, 1]}, // Infinity once parsed
    {t: "pose", p: [0, 0, "1"], q: [0, 0, 0, 1]},
    {t: "pose", p: [0, 0, 101], q: [0, 0, 0, 1]},
    {t: "pose", p: [0, -100.5, 0], q: [0, 0, 0, 1]},
    {t: "pose", p: [0, 0], q: [0, 0, 0, 1]},
    {t: "pose", p: [0, 0, 0, 0], q: [0, 0, 0, 1]},
    {t: "pose", p: [0, 0, 0], q: [0, 0, 0]},
    {t: "pose", p: [0, 0, 0], q: [0, 0, 0, 0]},
    {t: "pose", p: [0, 0, 0], q: [0, 0, 0, 1.2]},
    {t: "pose", p: [0, 0, 0], q: [0, 0, 0, 0.8]},
    {t: "pose", p: [0, 0, 0], q: [0, 0, 0, null]},
    {t: "pose", p: [0, 0, 0], q: [0, 0, 0, 1], l: [0, 0, 0]},
    {t: "pose", p: [0, 0, 0], q: [0, 0, 0, 1], r: [0, 0, 0, 0, 0, 0, 0]},
    {t: "pose", p: [0, 0, 0], q: [0, 0, 0, 1], l: "x"},
    {t: "pose", p: "0,0,0", q: [0, 0, 0, 1]},
    {t: "pose", q: [0, 0, 0, 1]},
    {t: "pose", p: [0, 0, 0], q: [0, 0, 0, 1], pad: "x".repeat(400)}, // oversize
    "{not json", "[1]", "null"
  ];
  const rawWait = async () => sleep(1100);
  // stay under the pose rate (30/s): 19 messages
  for (const m of bad) {
    a.send(m);
  }
  await rawWait();
  assert.strictEqual(poseOf(b).length, 0, JSON.stringify(poseOf(b)));
  // a valid one afterwards still works, and a 0.95-length quaternion is normalized
  a.send({t: "pose", p: [0, 0, 0], q: [0, 0, 0, 1.05]});
  await waitFor(async () => poseOf(b).length === 1);
  assert.deepStrictEqual(poseOf(b)[0].q, [0, 0, 0, 1]);
  a.ws.close();
  b.ws.close();
  h.ws.close();
});

test("presence: poses are coalesced to at most ~20 per second and the rate limit drops the excess", async () => {
  const {k, h} = await fakeEventsHost({good1: {label: "ana"}, good2: {label: "bo"}});
  const a = await visitor(hubPort, k.hostId, "good1");
  const b = await visitor(hubPort, k.hostId, "good2");
  await waitFor(async () => b.pres.length === 1 && a.pres.length === 2);
  // 30 poses in a burst: the hub sends the newest only (a few at most), and the last x is the last sent
  for (let i = 1; i <= 30; i += 1) {
    a.send({t: "pose", p: [i, 0, 0], q: [0, 0, 0, 1]});
  }
  await sleep(400);
  const got = poseOf(b);
  assert.ok(got.length >= 1 && got.length <= 4, `received ${got.length}`);
  assert.ok(got[got.length - 1].p[0] > 20, "the newest pose wins");
  // steady 30 msg/s over 2 s: at most 20/s (+ slack) reach b
  const before = poseOf(b).length;
  const t0 = Date.now();
  for (let i = 0; i < 60; i += 1) {
    a.send({t: "pose", p: [i % 90, 0, 0], q: [0, 0, 0, 1]});
    await sleep(33);
  }
  const secs = (Date.now() - t0) / 1000;
  await sleep(150);
  const n = poseOf(b).length - before;
  assert.ok(n <= 20 * secs + 3 && n >= 10 * secs, `${n} poses in ${secs.toFixed(2)} s`);
  // far over the 30/s limit: the excess is dropped silently, sustained abuse closes the socket with 1008
  for (let i = 0; i < 300; i += 1) {
    a.send(POSE);
  }
  await waitFor(async () => a.closed);
  assert.strictEqual(a.closed.code, 1008);
  b.ws.close();
  h.ws.close();
});

test("presence: at most 100 visitors per host, across tokens", async () => {
  const {k, h} = await fakeEventsHost({});
  const all = [];
  for (let i = 0; i < 100; i += 1) {
    all.push(await visitor(hubPort, k.hostId, `good${Math.floor(i / 20)}`));
  }
  assert.strictEqual(await upgradeStatus(hubPort, `/h/${k.hostId}/_events`, {Authorization: "Bearer good9"}), 429);
  all.forEach((v) => v.ws.close());
  h.ws.close();
});

test("host offline -> 503, and back online when it reconnects", async () => {
  hostProc.kill();
  await waitFor(async () => (await hubGet(`/h/${hostId}/api/books`, bearer)).status === 503);
  hostProc = startProc({
    HUB_URL: `http://127.0.0.1:${hubPort}`, PORT: String(hostPort), HOST_KEY_FILE: keyFile,
    HOST_NAME: "test host", COVERS_DIR: covers, HOST_TOKENS_STUB: "1"
  });
  await waitFor(async () => (await hubGet(`/h/${hostId}/api/books`, bearer)).status === 200, 15000);
});

test("the real host refuses everything when tokens.js is missing (outside NODE_ENV=test)", () => {
  const code = `
    process.env.NODE_ENV = "production";
    const Module = require("module");
    const orig = Module._resolveFilename;
    Module._resolveFilename = function(request, ...rest) {
      if (request === "./tokens.js") { const e = new Error("Cannot find module './tokens.js'"); e.code = "MODULE_NOT_FOUND"; throw e; }
      return orig.call(this, request, ...rest);
    };
    const host = require("./host.js");
    host.loadTokens().authorize("t", "books").then((r) => process.stdout.write(JSON.stringify(r)));
  `;
  const out = require("child_process").spawnSync(process.execPath, ["-e", code], {cwd: __dirname, encoding: "utf8"});
  assert.strictEqual(JSON.parse(out.stdout).ok, false);
});

/* ---------- writes: bookmark and note, for write tokens only ---------- */

// A second hub and host WITHOUT the token stub: real tokens.js, real tokens in library_test_tmp.
// The hub trusts X-Forwarded-For so that each test can use its own IP for the write rate limit.
const tokens = require("./tokens.js");
let W = null;

const post = (port, urlPath, headers, body, method = "POST") => new Promise((resolve, reject) => {
  const data = body === undefined ? "" : (typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body));
  const req = http.request({host: "127.0.0.1", port, path: urlPath, method, headers: {"Content-Length": Buffer.byteLength(data), ...headers}}, (res) => {
    const chunks = [];
    res.on("data", (c) => chunks.push(c));
    res.on("end", () => {
      const text = Buffer.concat(chunks).toString();
      let json = null;
      try {
        json = JSON.parse(text);
      } catch(err) {
        json = null;
      }
      resolve({status: res.statusCode, headers: res.headers, text, json});
    });
    res.on("error", reject);
  });
  req.on("error", reject);
  req.end(data);
});

const setupWriters = async () => {
  if (W) {
    return W;
  }
  const hubP = await freePort();
  const hostP = await freePort();
  const key = path.join(tmp, "host-key-w.json");
  const procs = [
    startProc({HUB: "1", HUB_TRUST_PROXY: "1", PORT: String(hubP), HOME: path.join(tmp, "hubhome-w")}),
    startProc({HUB_URL: `http://127.0.0.1:${hubP}`, PORT: String(hostP), HOST_KEY_FILE: key, HOST_NAME: "writer host", COVERS_DIR: covers})
  ];
  extraProcs.push(...procs);
  await waitFor(() => fs.existsSync(key));
  const id = crypto.createHash("sha256").update(Buffer.from(JSON.parse(fs.readFileSync(key, "utf8")).publicKey, "base64")).digest("hex")
    .slice(0, 20);
  const wbook = await db.insert({title: "Writable book", path: pdfPath});
  const obook = await db.insert({title: "Other book", path: pdfPath});
  insertedIds.push(wbook._id, obook._id);
  // the older tests are about read-only tokens being refused: the guest switch (default on) has its own tests below
  await tokens.setGuestWrite(false);
  const mk = async (label, scope, write, owner = false) => (await tokens.create({label: "relay-write-test-" + label, scope, write, owner})).token;
  const t = {
    writer: await mk("writer", {books: [String(wbook._id)]}, true),
    reader: await mk("reader", {all: true}, false),
    allWriter: await mk("allwriter", {all: true}, true),
    owner: await mk("owner", {all: true}, true, true),
    guestOne: await mk("guestone", {books: [String(wbook._id)]}, false)
  };
  const legacy = await tokens.create({label: "relay-write-test-legacy", scope: {all: true}});
  await (await db.collectionOf("tokens")).updateOne({label: "relay-write-test-legacy"}, {$unset: {write: ""}});
  t.legacy = legacy.token;
  W = {hubP, hostP, id, wb: String(wbook._id), ob: String(obook._id), t, n: 0};
  await waitFor(async () => (await get(hubP, `/h/${id}/api/books`, {Authorization: `Bearer ${t.reader}`})).status === 200, 15000);

  return W;
};

const json = {"Content-Type": "application/json"};
const bear = (t, extra = {}) => ({...json, Authorization: `Bearer ${t}`, ...extra});
let ipCounter = 0;
// a fresh client IP for each call site that needs its own rate-limit budget
const ip = () => ({"X-Forwarded-For": `10.1.${Math.floor(++ipCounter / 250)}.${ipCounter % 250}`});

test("writes: a read-only token and a legacy token (no `write` field) get 403 on both routes; an unknown token 401", async () => {
  const w = await setupWriters();
  const bm = `/h/${w.id}/api/book/${w.wb}/bookmark`;
  const nt = `/h/${w.id}/api/book/${w.wb}/note`;
  for (const t of [w.t.reader, w.t.legacy]) {
    const a = await post(w.hubP, bm, bear(t, ip()), {page: 3});
    assert.strictEqual(a.status, 403);
    assert.match(a.text, /read-only token/);
    const b = await post(w.hubP, nt, bear(t, ip()), {action: "add", mark: "idea", text: "no", at: null});
    assert.strictEqual(b.status, 403);
  }
  assert.strictEqual((await post(w.hubP, bm, bear("lib1_" + "z".repeat(32), ip()), {page: 3})).status, 401);
  const book = await db.findOne({_id: w.wb});
  assert.strictEqual(book.bookmark, undefined);
  assert.strictEqual(await (await db.collectionOf("notes")).countDocuments({book: book._id}), 0);
});

test("writes: a writer token sets the bookmark and adds, edits and removes a note; the DB and `info` show it; whoami says who may write", async () => {
  const w = await setupWriters();
  const base = `/h/${w.id}/api/book/${w.wb}`;
  const H = () => bear(w.t.writer, ip());
  const who = async (t) => JSON.parse((await get(w.hubP, `/h/${w.id}/api/whoami`, {Authorization: `Bearer ${t}`})).body);
  // `check` now also carries the label and the `private` flag of the token (the visitor's own, for the presence)
  const w1 = await who(w.t.writer);
  const w2 = await who(w.t.reader);
  assert.deepStrictEqual([w1.ok, w1.write, w1.private], [true, true, false]);
  assert.deepStrictEqual([w2.ok, w2.write, w2.private], [true, false, false]);
  assert.strictEqual((await get(w.hubP, `/h/${w.id}/api/whoami`)).status, 401);

  let r = await post(w.hubP, `${base}/bookmark`, H(), {page: 5});
  assert.deepStrictEqual([r.status, r.json], [200, {_id: w.wb, bookmark: "5"}]);
  assert.strictEqual((await db.findOne({_id: w.wb})).bookmark, "5");
  r = await post(w.hubP, `${base}/bookmark`, H(), {page: "epubcfi(/6/4!/4/2)"});
  assert.strictEqual(r.json.bookmark, "epubcfi(/6/4!/4/2)");

  r = await post(w.hubP, `${base}/note`, H(), {action: "add", mark: "idea", text: "first thought", at: "7"});
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.json._id, w.wb);
  assert.strictEqual(r.json.notes.length, 1);
  const note = r.json.notes[0];
  assert.deepStrictEqual([note.text, note.mark, note.at, note.book], ["first thought", "idea", "7", w.wb]);
  const stored = await (await db.collectionOf("notes")).find({book: new db.ObjectId(w.wb)}).toArray();
  assert.strictEqual(stored.length, 1);
  assert.strictEqual(stored[0].text, "first thought");

  r = await post(w.hubP, `${base}/note`, H(), {action: "edit", id: note.id, text: "second thought", mark: "question"});
  assert.deepStrictEqual([r.status, r.json.notes[0].text, r.json.notes[0].mark], [200, "second thought", "question"]);
  // a read-only token reads what the writer wrote
  const info = JSON.parse((await get(w.hubP, `${base}/info`, {Authorization: `Bearer ${w.t.reader}`})).body);
  assert.strictEqual(info.bookmark, "epubcfi(/6/4!/4/2)");
  assert.strictEqual(info.notes[0].text, "second thought");
  // undo of a removal: the same id and created come back
  r = await post(w.hubP, `${base}/note`, H(), {action: "remove", id: note.id});
  assert.deepStrictEqual([r.status, r.json.notes.length], [200, 0]);
  r = await post(w.hubP, `${base}/note`, H(), {action: "add", id: note.id, created: note.created, at: "7", mark: "idea", text: "back"});
  assert.deepStrictEqual([r.status, r.json.notes[0].id], [200, note.id]);
  r = await post(w.hubP, `${base}/note`, H(), {action: "remove", id: note.id});
  assert.strictEqual(r.json.notes.length, 0);
  assert.strictEqual(await (await db.collectionOf("notes")).countDocuments({book: new db.ObjectId(w.wb)}), 0);
  // removing a note that is not there: 404
  assert.strictEqual((await post(w.hubP, `${base}/note`, H(), {action: "remove", id: note.id})).status, 404);
});

test("writes: cookie alone, wrong content type, foreign Origin, big bodies and bad fields are refused", async () => {
  const w = await setupWriters();
  const base = `/h/${w.id}/api/book/${w.wb}`;
  const before = (await db.findOne({_id: w.wb})).bookmark;
  const noteCount = () => db.collectionOf("notes").then((c) => c.countDocuments({book: new db.ObjectId(w.wb)}));
  // the session cookie of a valid writer is not enough
  const cookie = await post(w.hubP, `${base}/bookmark`, {...json, Cookie: `lib_t=${w.t.writer}`, ...ip()}, {page: 9});
  assert.strictEqual(cookie.status, 401);
  // cookie plus an invalid bearer is still refused
  assert.strictEqual((await post(w.hubP, `${base}/bookmark`, {...bear("lib1_" + "q".repeat(32)), Cookie: `lib_t=${w.t.writer}`, ...ip()}, {page: 9})).status, 401);
  // content type
  for (const ct of ["text/plain", "application/x-www-form-urlencoded", "multipart/form-data; boundary=x", "application/jsonp"]) {
    const r = await post(w.hubP, `${base}/bookmark`, {"Content-Type": ct, Authorization: `Bearer ${w.t.writer}`, ...ip()}, '{"page":9}');
    assert.strictEqual(r.status, 415, ct);
  }
  assert.strictEqual((await post(w.hubP, `${base}/bookmark`, {Authorization: `Bearer ${w.t.writer}`, ...ip()}, '{"page":9}')).status, 415);
  // Origin: a foreign one is refused, the same one (or none) is accepted
  for (const origin of ["https://evil.example", "null", `http://127.0.0.1:${w.hubP + 1}`, "http://localhost:" + w.hubP]) {
    const r = await post(w.hubP, `${base}/bookmark`, bear(w.t.writer, {Origin: origin, ...ip()}), {page: 9});
    assert.strictEqual(r.status, 403, origin);
  }
  const same = await post(w.hubP, `${base}/bookmark`, bear(w.t.writer, {Origin: `http://127.0.0.1:${w.hubP}`, ...ip()}), {page: 11});
  assert.strictEqual(same.status, 200);
  // size
  const big = await post(w.hubP, `${base}/note`, bear(w.t.writer, ip()), {action: "add", mark: "idea", text: "x".repeat(9000)});
  assert.strictEqual(big.status, 413);
  const bigNoLength = await new Promise((resolve) => {
    const req = http.request({host: "127.0.0.1", port: w.hubP, path: `${base}/note`, method: "POST", headers: {...bear(w.t.writer, ip()), "Transfer-Encoding": "chunked"}}, (res) => {
      res.resume();
      resolve(res.statusCode);
    });
    req.on("error", () => resolve(413));
    req.write('{"action":"add","mark":"idea","text":"' + "y".repeat(9000));
    req.end('"}');
  });
  assert.strictEqual(bigNoLength, 413);
  // fields
  const bad = [
    ["bookmark", "{not json"], ["bookmark", "[]"], ["bookmark", "null"], ["bookmark", {}], ["bookmark", {page: ""}], ["bookmark", {page: "a b"}], ["bookmark", {page: "x".repeat(501)}],
    ["bookmark", {page: {$ne: 1}}], ["bookmark", {page: [1]}], ["bookmark", {page: 1, extra: true}], ["bookmark", {page: null}], ["bookmark", {page: true}],
    ["note", {}], ["note", {action: "drop"}], ["note", {action: "add", mark: "bogus", text: "x"}], ["note", {action: "add", mark: "idea", text: ""}],
    ["note", {action: "add", mark: "idea", text: "x", book: w.ob}], ["note", {action: "add", mark: "idea", text: "x", $set: {a: 1}}],
    ["note", {action: "add", mark: "idea", text: "x", id: "nothex"}], ["note", {action: "add", mark: "idea", text: "x", at: "has space"}],
    ["note", {action: "add", mark: "idea", text: "x", at: 5}], ["note", {action: "edit", text: "x"}], ["note", {action: "edit", id: "a".repeat(24)}],
    ["note", {action: "remove", id: "a".repeat(24), text: "x"}], ["note", {action: "remove"}], ["note", "[1]"]
  ];
  for (const [kind, body] of bad) {
    const r = await post(w.hubP, `${base}/${kind}`, bear(w.t.writer, ip()), body);
    assert.strictEqual(r.status, 400, `${kind} ${JSON.stringify(body)}`);
  }
  assert.strictEqual((await db.findOne({_id: w.wb})).bookmark, "11", "only the one valid write landed");
  assert.notStrictEqual(before, "11");
  assert.strictEqual(await noteCount(), 0);
});

test("writes: a book out of the token scope, or missing, is refused and nothing is written", async () => {
  const w = await setupWriters();
  const notesCol = await db.collectionOf("notes");
  for (const book of [w.ob, "f".repeat(24)]) {
    const a = await post(w.hubP, `/h/${w.id}/api/book/${book}/bookmark`, bear(w.t.writer, ip()), {page: 4});
    assert.strictEqual(a.status, 403, book);
    const b = await post(w.hubP, `/h/${w.id}/api/book/${book}/note`, bear(w.t.writer, ip()), {action: "add", mark: "idea", text: "x", at: null});
    assert.strictEqual(b.status, 403, book);
  }
  assert.strictEqual((await db.findOne({_id: w.ob})).bookmark, undefined);
  assert.strictEqual(await notesCol.countDocuments({book: new db.ObjectId(w.ob)}), 0);
  // a writer token for the whole library, on a book that does not exist: 404 from the host
  const gone = await post(w.hubP, `/h/${w.id}/api/book/${"e".repeat(24)}/bookmark`, bear(w.t.allWriter, ip()), {page: 4});
  assert.strictEqual(gone.status, 404);
  // a book id that is not 24 hex: the route does not exist
  assert.strictEqual((await post(w.hubP, `/h/${w.id}/api/book/abc/bookmark`, bear(w.t.writer, ip()), {page: 4})).status, 405);
});

test("writes: a write token cannot reach db insert/update/remove, sections, or any other route or method", async () => {
  const w = await setupWriters();
  const book = await db.findOne({_id: w.wb});
  const titles = async () => (await db.find({})).map((b) => b.title).sort()
    .join("|");
  const snapshot = await titles();
  const H = () => bear(w.t.allWriter, ip());
  const routes = [
    ["POST", "/api/books"], ["POST", "/api/sections"], ["POST", "/api/section/x"], ["GET", "/api/section"], ["PUT", "/api/section"], ["DELETE", "/api/section"], ["POST", "/api/db"], ["POST", `/api/book/${w.wb}`], ["POST", `/api/book/${w.wb}/file`],
    ["POST", `/api/book/${w.wb}/cover`], ["POST", `/api/book/${w.wb}/info`], ["POST", `/api/book/${w.wb}/remove`], ["POST", `/api/book/${w.wb}/notes`],
    ["POST", `/api/book/${w.wb}/update`], ["POST", "/api/whoami"], ["POST", `/api/book/${w.wb}/bookmark/x`],
    ["PUT", `/api/book/${w.wb}/bookmark`], ["PATCH", `/api/book/${w.wb}/note`], ["DELETE", `/api/book/${w.wb}/note`], ["DELETE", `/api/book/${w.wb}`],
    ["PUT", `/api/book/${w.wb}`], ["GET", `/api/book/${w.wb}/bookmark`], ["GET", `/api/book/${w.wb}/note`]
  ];
  for (const [method, route] of routes) {
    const r = await post(w.hubP, `/h/${w.id}${route}`, H(), {title: "hacked", $set: {title: "hacked"}}, method);
    assert.ok([404, 405].includes(r.status), `${method} ${route} -> ${r.status}`);
  }
  // the hub's own websocket refuses the database messages
  const ws = new WebSocket.Client(`ws://127.0.0.1:${w.hubP}/`);
  const replies = [];
  ws.on("message", (e) => replies.push(e.data));
  await waitFor(async () => replies.includes("connected"));
  for (const msg of [`db 1 insert ${JSON.stringify([{title: "hub write"}])}`, `db 2 update ${JSON.stringify([{_id: w.wb}, {$set: {title: "hacked"}}])}`,
    `db 3 remove ${JSON.stringify([{_id: w.wb}])}`, `bookmark ${w.wb} 99`, `section 4 add ${JSON.stringify({title: "x", position: [0, 0, 0], rotation: [0, 0, 0]})}`,
    `note 5 ${w.wb} add ${JSON.stringify({mark: "idea", text: "x"})}`]) {
    ws.send(msg);
  }
  await sleep(500);
  ws.close();
  assert.strictEqual(replies.filter((x) => x !== "connected").length, 0);
  assert.strictEqual(await titles(), snapshot);
  assert.strictEqual((await db.findOne({_id: w.wb})).title, book.title);
  assert.strictEqual((await db.findOne({_id: w.wb})).bookmark, "11", "the websocket bookmark was ignored");
  assert.strictEqual(await (await db.collectionOf("sections")).countDocuments({title: "x"}), 0);
});

test("writes: the hub passes the host only the validated fields, as the ops `bookmark` and `note`", async () => {
  const w = await setupWriters();
  const k = keys();
  const fake = await rawHost(w.hubP, (api, nonce) => api.send(hello(k, nonce)));
  await waitFor(() => fake.log.some((m) => m.t === "ready"));
  const reqs = () => fake.log.filter((m) => m.t === "req");
  const answer = () => {
    const last = reqs().pop();
    fake.send({t: "err", id: last.id, status: 418, message: "stop"});
  };
  const url = (kind) => `/h/${k.hostId}/api/book/${w.wb}/${kind}`;
  const tok = "lib1_" + "w".repeat(32);
  // refused by the hub: never relayed
  await post(w.hubP, url("note"), bear(tok, ip()), {action: "add", mark: "idea", text: "x", evil: 1});
  await post(w.hubP, url("bookmark"), {...json, Cookie: `lib_t=${tok}`, ...ip()}, {page: 1});
  await post(w.hubP, url("bookmark"), bear(tok, {Origin: "https://evil.example", ...ip()}), {page: 1});
  await sleep(200);
  assert.strictEqual(reqs().length, 0);
  // accepted: relayed with the op and only the cleaned fields
  const p1 = post(w.hubP, url("note"), bear(tok, ip()), {action: "add", mark: "idea", text: "x", at: null});
  await waitFor(() => reqs().length === 1);
  assert.deepStrictEqual(reqs()[0], {t: "req", id: reqs()[0].id, op: "note", token: tok, args: {bookId: w.wb, action: "add", mark: "idea", text: "x", at: null}});
  answer();
  assert.strictEqual((await p1).status, 418);
  const p2 = post(w.hubP, url("bookmark"), bear(tok, ip()), {page: 12});
  await waitFor(() => reqs().length === 2);
  assert.deepStrictEqual(reqs()[1].args, {bookId: w.wb, page: "12"});
  assert.strictEqual(reqs()[1].op, "bookmark");
  answer();
  await p2;
  fake.ws.close();
});

test("writes: at most 20 per minute per IP and host, then 429; another IP is not affected", async () => {
  const w = await setupWriters();
  const mine = {"X-Forwarded-For": "10.77.0.1"};
  const url = `/h/${w.id}/api/book/${w.wb}/bookmark`;
  let last = 0;
  for (let i = 1; i <= 20; i++) {
    last = (await post(w.hubP, url, bear(w.t.writer, mine), {page: i})).status;
    assert.strictEqual(last, 200, `write ${i}`);
  }
  const over = await post(w.hubP, url, bear(w.t.writer, mine), {page: 21});
  assert.strictEqual(over.status, 429);
  assert.ok(over.headers["retry-after"]);
  assert.strictEqual((await post(w.hubP, url, bear(w.t.writer, {"X-Forwarded-For": "10.77.0.2"}), {page: 22})).status, 200);
});

test("local server: the websocket messages `bookmark` and `note` still work (same code as the hub's writes)", async () => {
  const port = await freePort();
  const proc = startProc({PORT: String(port)});
  extraProcs.push(proc);
  const book = await db.insert({title: "Local book", path: pdfPath});
  insertedIds.push(book._id);
  const id = String(book._id);
  await waitFor(async () => (await get(port, "/list.html")).status === 200, 15000);
  const ws = new WebSocket.Client(`ws://127.0.0.1:${port}/`);
  const replies = [];
  ws.on("message", (e) => replies.push(e.data));
  await waitFor(async () => replies.includes("connected"));
  ws.send(`bookmark ${id} 42`);
  await waitFor(async () => (await db.findOne({_id: id})).bookmark === "42");
  ws.send(`bookmark ${id} ${"9".repeat(501)}`);
  ws.send(`bookmark ${id} two words`);
  ws.send(`bookmark nothex 5`);
  ws.send(`note n1 ${id} add ${JSON.stringify({mark: "says", text: "local note", at: "3"})}`);
  const added = JSON.parse(await waitFor(async () => replies.find((r) => /"callbackId":"n1"/.test(r))));
  assert.deepStrictEqual([added.type, added._id, added.notes[0].text], ["notes", id, "local note"]);
  ws.send(`note n2 ${id} edit ${JSON.stringify({id: added.notes[0].id, text: "edited"})}`);
  const edited = JSON.parse(await waitFor(async () => replies.find((r) => /"callbackId":"n2"/.test(r))));
  assert.strictEqual(edited.notes[0].text, "edited");
  ws.send(`note n3 ${id} remove ${JSON.stringify({id: added.notes[0].id})}`);
  const removed = JSON.parse(await waitFor(async () => replies.find((r) => /"callbackId":"n3"/.test(r))));
  assert.deepStrictEqual(removed.notes, []);
  ws.send(`note n4 ${id} add ${JSON.stringify({mark: "bogus", text: "x"})}`);
  assert.ok(JSON.parse(await waitFor(async () => replies.find((r) => /"callbackId":"n4"/.test(r)))).error);
  await sleep(300);
  ws.close();
  assert.strictEqual((await db.findOne({_id: id})).bookmark, "42", "the invalid messages changed nothing");
  await (await db.collectionOf("notes")).deleteMany({book: book._id});
});

/* ---------- shared changes: moves and sections, for write tokens only ---------- */

const ACK_BODY = (obj) => JSON.stringify(obj);
// the fake host answers a relayed op with a status and a JSON body
const answer = (h, msg, status, obj = {ok: true}) => {
  if (status !== 200) {
    h.send({t: "err", id: msg.id, status, message: "refused"});

    return;
  }
  const body = ACK_BODY(obj);
  const head = Buffer.alloc(4);
  head.writeUInt32BE(msg.id);
  h.send({t: "res", id: msg.id, status: 200, headers: {"content-type": "application/json", "content-length": String(body.length)}});
  h.send(Buffer.concat([head, Buffer.from(body)]));
  h.send({t: "end", id: msg.id});
};

const MID = "b".repeat(24);
const MOVE = {t: "move", k: "book", id: MID, p: [1, 1.5, -2], r: [0, 0.5, 0, "XYZ"], final: false};
const movesOf = (v) => v.log.filter((m) => m.t === "move");

test("moves: live moves of a writer reach the other visitors of the host (any token), coalesced, never the sender, never another host", async () => {
  const {k, h, seen} = await fakeEventsHost({good1: {label: "ana", write: true}, good2: {label: "bo"}, good3: {label: "cy", write: true}});
  const other = await fakeEventsHost({good1: {label: "zed", write: true}});
  const a = await visitor(hubPort, k.hostId, "good1");
  const b = await visitor(hubPort, k.hostId, "good2");
  const c = await visitor(hubPort, k.hostId, "good3");
  const z = await visitor(hubPort, other.k.hostId, "good1");
  await waitFor(async () => a.pres.length >= 1 && b.pres.length >= 1 && c.pres.length >= 1 && z.pres.length >= 1);
  const idA = a.pres[0].you;
  assert.match(idA, /^[0-9a-f]{8}$/, "the roster tells each socket its own id");
  assert.ok(b.pres[0].visitors.some((x) => x.id === idA));

  // 60 live moves in about a second: the hub sends the newest one of the object at most every 100 ms
  for (let i = 0; i < 60; i++) {
    a.send({...MOVE, p: [i / 10, 1.5, -2]});
    await sleep(15);
  }
  await sleep(300);
  const got = movesOf(b);
  assert.ok(got.length >= 3 && got.length <= 14, `coalesced to about 10/s, got ${got.length}`);
  assert.deepStrictEqual(got[got.length - 1], {t: "move", k: "book", id: MID, p: [5.9, 1.5, -2], final: false, r: [0, 0.5, 0, "XYZ"], from: idA}, "the last position arrives");
  assert.ok(movesOf(c).length >= 3, "another token gets it too");
  assert.strictEqual(movesOf(a).length, 0, "not back to the sender");
  assert.strictEqual(movesOf(z).length, 0, "not to another host");
  assert.strictEqual(seen.filter((m) => m.t === "req" && m.op !== "check").length, 0, "live moves are never relayed to the host");

  // a second object has its own budget; quaternion form is accepted; extra and forged fields are dropped
  b.log.length = 0;
  c.send({t: "move", k: "section", id: "c".repeat(24), p: [0, 1, 0], q: [0, 0, 0, 1], final: false, evil: "x", from: "forged", id2: 1});
  await waitFor(async () => movesOf(b).length === 1);
  assert.deepStrictEqual(movesOf(b)[0], {t: "move", k: "section", id: "c".repeat(24), p: [0, 1, 0], final: false, q: [0, 0, 0, 1], from: c.pres[0].you});

  // a visitor without `write` is ignored, whatever it sends
  a.log.length = 0;
  c.log.length = 0;
  b.send(MOVE);
  b.send({...MOVE, final: true});
  await sleep(350);
  assert.strictEqual(movesOf(a).length + movesOf(c).length, 0, "nothing from a read-only visitor");
  assert.strictEqual(seen.filter((m) => m.t === "req" && m.op !== "check").length, 0, "and nothing relayed");

  // invalid payloads from a writer are ignored
  const bad = [{...MOVE, id: "xyz"}, {...MOVE, id: MID.toUpperCase()}, {...MOVE, p: [1000, 0, 0]}, {...MOVE, p: [1, 2]}, {...MOVE, p: [1, 2, "3"]}, {...MOVE, k: "shelf"},
    {...MOVE, r: [0, 0, 0, "ZYX"]}, {...MOVE, q: [0, 0, 0, 0], r: undefined}, {...MOVE, q: [0, 0, 0, 1]}, {...MOVE, r: [0, 0, 1e9, "XYZ"]}, {t: "move"}, {...MOVE, pad: "x".repeat(500)},
    "move", "{\"t\":\"move\",\"p\":", {...MOVE, p: null}];
  for (const m of bad) {
    a.send(m);
  }
  await sleep(350);
  assert.strictEqual(movesOf(b).length + movesOf(c).length, 1, "only the earlier valid one");
  assert.deepStrictEqual(seen.filter((m) => m.t === "req").map((m) => m.op).filter((op) => op !== "check"), []);
  [a, b, c, z].forEach((v) => v.ws.close());
  h.ws.close();
  other.h.ws.close();
});

test("moves: a final move is saved by the host first, and shown to the others only after the host said yes", async () => {
  const held = [];
  const {k, h, seen} = await fakeEventsHost({good1: {label: "ana", write: true}, good2: {label: "bo"}, good3: {label: "cy", write: true}}, (msg, host) => held.push({msg, host}));
  const a = await visitor(hubPort, k.hostId, "good1");
  const b = await visitor(hubPort, k.hostId, "good2");
  const c = await visitor(hubPort, k.hostId, "good3");
  await waitFor(async () => a.pres.length >= 1 && b.pres.length >= 1 && c.pres.length >= 1);
  const idA = a.pres[0].you;
  a.send({...MOVE, final: true, evil: 1});
  await waitFor(async () => held.length === 1);
  // the relayed op carries the sender's token and only the clean fields
  assert.deepStrictEqual(held[0].msg, {t: "req", id: held[0].msg.id, op: "move", token: "good1", args: {k: "book", id: MID, p: [1, 1.5, -2], r: [0, 0.5, 0, "XYZ"]}});
  await sleep(300);
  assert.strictEqual(movesOf(b).length + movesOf(c).length, 0, "nothing is shown before the host has saved it");
  answer(held[0].host, held[0].msg, 200);
  await waitFor(async () => movesOf(b).length === 1 && movesOf(c).length === 1);
  assert.deepStrictEqual(movesOf(b)[0], {t: "move", k: "book", id: MID, p: [1, 1.5, -2], final: true, r: [0, 0.5, 0, "XYZ"], from: idA});
  assert.strictEqual(movesOf(a).length, 0, "not back to the sender");
  assert.strictEqual(a.log.filter((m) => m.t === "rejected").length, 0);
  assert.deepStrictEqual(a.log.filter((m) => m.t === "saved"), [{t: "saved", k: "book", id: MID, p: [1, 1.5, -2], r: [0, 0.5, 0, "XYZ"]}], "the sender is told it is saved");

  // a refused write is not shown to anybody; the sender is told
  b.log.length = 0;
  c.log.length = 0;
  a.send({...MOVE, final: true, id: "d".repeat(24)});
  await waitFor(async () => held.length === 2);
  answer(held[1].host, held[1].msg, 403);
  await waitFor(async () => a.log.some((m) => m.t === "rejected"));
  assert.deepStrictEqual(a.log.find((m) => m.t === "rejected"), {t: "rejected", k: "book", id: "d".repeat(24), p: [1, 1.5, -2], r: [0, 0.5, 0, "XYZ"], status: 403});
  await sleep(300);
  assert.strictEqual(movesOf(b).length + movesOf(c).length, 0, "a rejected write is not broadcast");

  // a live move that was waiting is dropped when the final one comes (the final position wins)
  a.send({...MOVE, p: [9, 9, 9]});
  a.send({...MOVE, p: [2, 2, 2], final: true});
  await waitFor(async () => held.length === 3);
  answer(held[2].host, held[2].msg, 200);
  await waitFor(async () => movesOf(b).length >= 1);
  await sleep(300);
  assert.deepStrictEqual(movesOf(b).map((m) => m.p), [[2, 2, 2]]);

  // the order of the final moves of one visitor is kept: the second is not asked before the first is answered
  a.send({...MOVE, id: "e".repeat(24), final: true});
  a.send({...MOVE, id: "f".repeat(24), final: true});
  await waitFor(async () => held.length === 4);
  await sleep(200);
  assert.strictEqual(held.length, 4, "one at a time");
  answer(held[3].host, held[3].msg, 200);
  await waitFor(async () => held.length === 5);
  answer(held[4].host, held[4].msg, 200);
  // a read-only visitor's final move never reaches the host
  b.send({...MOVE, final: true});
  await sleep(300);
  assert.strictEqual(held.length, 5);
  assert.ok(seen.filter((m) => m.t === "req").every((m) => ["check", "move"].includes(m.op)), "only check and move");
  [a, b, c].forEach((v) => v.ws.close());
  h.ws.close();
});

test("moves: final moves are saved by the real host (DB), only for writers and books in scope, and then shown to the others", async () => {
  const w = await setupWriters();
  const col = await db.collectionOf("library");
  const stored = async (id) => (await col.findOne({_id: new db.ObjectId(id)}));
  const writer = await visitor(w.hubP, w.id, w.t.writer); // scope: only the book `wb`
  const all = await visitor(w.hubP, w.id, w.t.allWriter);
  const reader = await visitor(w.hubP, w.id, w.t.reader);
  const legacy = await visitor(w.hubP, w.id, w.t.legacy);
  await waitFor(async () => [writer, all, reader, legacy].every((v) => v.pres.length >= 1));
  const idW = writer.pres[0].you;

  // a writer moves its book: saved with the shapes the local code stores, then shown to the others (also to other tokens)
  writer.send({t: "move", k: "book", id: w.wb, p: [1.25, 1.5, -2], r: [0.1, 0.2, 0.3, "XYZ"], final: true});
  await waitFor(async () => movesOf(reader).length === 1 && movesOf(all).length === 1);
  let doc = await stored(w.wb);
  assert.deepStrictEqual([doc.position, doc.rotation], [[1.25, 1.5, -2], [0.1, 0.2, 0.3, "XYZ"]]);
  assert.strictEqual(doc.title, "Writable book", "no other field changed");
  assert.deepStrictEqual(movesOf(reader)[0], {t: "move", k: "book", id: w.wb, p: [1.25, 1.5, -2], final: true, r: [0.1, 0.2, 0.3, "XYZ"], from: idW});
  assert.strictEqual(movesOf(writer).length, 0, "never echoed");
  // but the sender is told it was saved (it keeps the move until then, see books_vr.js)
  await waitFor(async () => writer.log.some((m) => m.t === "saved"));
  assert.deepStrictEqual(writer.log.find((m) => m.t === "saved"), {t: "saved", k: "book", id: w.wb, p: [1.25, 1.5, -2], r: [0.1, 0.2, 0.3, "XYZ"]});
  // it is saved before it is shown: a visitor who reads the books now sees the new position
  const listed = JSON.parse((await get(w.hubP, `/h/${w.id}/api/books`, {Authorization: `Bearer ${w.t.reader}`})).body).find((b) => b._id === w.wb);
  assert.deepStrictEqual([listed.position, listed.rotation], [[1.25, 1.5, -2], [0.1, 0.2, 0.3, "XYZ"]]);

  // a quaternion is saved as Euler angles XYZ
  all.log.length = 0;
  reader.log.length = 0;
  all.send({t: "move", k: "book", id: w.wb, p: [0, 1, 0], q: [0, 0, 0, 1], final: true});
  await waitFor(async () => movesOf(reader).length === 1);
  doc = await stored(w.wb);
  assert.deepStrictEqual([doc.position, doc.rotation], [[0, 1, 0], [0, 0, 0, "XYZ"]]);

  // refused by the host: another book (out of the token scope), a book that does not exist
  reader.log.length = 0;
  all.log.length = 0;
  writer.log.length = 0;
  const before = await stored(w.ob);
  writer.send({t: "move", k: "book", id: w.ob, p: [5, 5, 5], r: [0, 0, 0], final: true});
  writer.send({t: "move", k: "book", id: "0".repeat(24), p: [5, 5, 5], r: [0, 0, 0], final: true});
  writer.send({t: "move", k: "section", id: "0".repeat(24), p: [5, 5, 5], r: [0, 0, 0], final: true});
  await waitFor(async () => writer.log.filter((m) => m.t === "rejected").length === 3);
  assert.deepStrictEqual(writer.log.filter((m) => m.t === "rejected").map((m) => m.status), [403, 403, 403], "out of scope, unknown, section without whole-library scope");
  assert.deepStrictEqual((await stored(w.ob)).position, before.position, "not saved");
  all.send({t: "move", k: "book", id: "0".repeat(24), p: [5, 5, 5], r: [0, 0, 0], final: true});
  all.send({t: "move", k: "section", id: "0".repeat(24), p: [5, 5, 5], r: [0, 0, 0], final: true});
  await waitFor(async () => all.log.filter((m) => m.t === "rejected").length === 2);
  assert.deepStrictEqual(all.log.filter((m) => m.t === "rejected").map((m) => m.status), [404, 404]);
  await sleep(300);
  assert.strictEqual(movesOf(reader).length + movesOf(all).length, 0, "a rejected write is never shown");

  // read-only and legacy tokens: ignored, nothing saved, nothing shown
  reader.send({t: "move", k: "book", id: w.wb, p: [9, 9, 9], r: [0, 0, 0], final: true});
  legacy.send({t: "move", k: "book", id: w.wb, p: [9, 9, 9], r: [0, 0, 0], final: true});
  legacy.send({...MOVE, id: w.wb});
  await sleep(400);
  assert.deepStrictEqual((await stored(w.wb)).position, [0, 1, 0]);
  assert.strictEqual(movesOf(all).length + movesOf(writer).length, 0);
  assert.strictEqual(reader.log.filter((m) => m.t === "rejected").length, 0, "ignored, not even answered");

  // values the host would not accept never get that far
  for (const m of [{p: [500, 0, 0], r: [0, 0, 0]}, {p: [0, 0, 0], r: [0, 0, 0, "YXZ"]}, {p: [0, 0, 0], r: [0, 0]}]) {
    all.send({t: "move", k: "book", id: w.wb, final: true, ...m});
  }
  await sleep(300);
  assert.deepStrictEqual((await stored(w.wb)).position, [0, 1, 0]);
  assert.strictEqual(movesOf(reader).length, 0);
  [writer, all, reader, legacy].forEach((v) => v.ws.close());
});

const sectionsOf = (v) => v.log.filter((m) => m.t === "section");

test("sections: add, rename, move and delete through the hub are saved and shown to every visitor of the host except the sender's own socket", async () => {
  const w = await setupWriters();
  const col = await db.collectionOf("sections");
  const url = `/h/${w.id}/api/section`;
  const H = (t = w.t.allWriter, extra = {}) => bear(t, {...ip(), ...extra});
  const s1 = await visitor(w.hubP, w.id, w.t.allWriter); // the sender's socket
  const s2 = await visitor(w.hubP, w.id, w.t.allWriter); // another page of the same visitor
  const r = await visitor(w.hubP, w.id, w.t.reader);
  const o = await visitor(w.hubP, w.id, w.t.writer);
  await waitFor(async () => [s1, s2, r, o].every((v) => v.pres.length >= 1));
  const id1 = s1.pres[0].you;

  // refused: read-only and legacy tokens (403), a writer whose scope is not the whole library (403), cookie alone (401), no token (401)
  for (const t of [w.t.reader, w.t.legacy, w.t.writer]) {
    const res = await post(w.hubP, url, H(t), {action: "add", title: "No", position: [0, 1, 0], rotation: [0, 0, 0]});
    assert.strictEqual(res.status, 403, "token " + t.slice(0, 8));
  }
  assert.strictEqual((await post(w.hubP, url, {...json, Cookie: `lib_t=${w.t.allWriter}`, ...ip()}, {action: "add", title: "No", position: [0, 1, 0], rotation: [0, 0, 0]})).status, 401);
  assert.strictEqual((await post(w.hubP, url, {...json, ...ip()}, {action: "remove", id: "a".repeat(24)})).status, 401);
  assert.strictEqual((await post(w.hubP, url, {"Content-Type": "text/plain", Authorization: `Bearer ${w.t.allWriter}`, ...ip()}, "{}")).status, 415);
  assert.strictEqual((await post(w.hubP, url, H(w.t.allWriter, {Origin: "https://evil.example"}), {action: "remove", id: "a".repeat(24)})).status, 403);
  assert.strictEqual((await post(w.hubP, url, H(), {action: "add", title: "x".repeat(9000), position: [0, 1, 0], rotation: [0, 0, 0]})).status, 413);
  for (const body of [{action: "add", title: "x"}, {action: "add", title: "x", position: [0, 0, 0], rotation: [0, 0, 0], evil: 1}, {action: "drop", id: "a".repeat(24)},
    {action: "edit", id: "nope", title: "x"}, {action: "edit", id: "a".repeat(24)}, {action: "add", title: "", position: [0, 0, 0], rotation: [0, 0, 0]},
    {action: "add", title: "x", position: [0, 0, 999], rotation: [0, 0, 0]}, {action: "remove"}, [], "text"]) {
    assert.strictEqual((await post(w.hubP, url, H(), body)).status, 400, JSON.stringify(body));
  }
  assert.strictEqual(await col.countDocuments({title: {$in: ["No", "x"]}}), 0);
  await sleep(200);
  assert.strictEqual(sectionsOf(s2).length + sectionsOf(r).length + sectionsOf(o).length, 0, "nothing was shown for the refused requests");

  // add
  let res = await post(w.hubP, url, H(w.t.allWriter, {"X-Visitor-Id": id1}), {action: "add", title: "  Statistics ", position: [1, 1.2, -2], rotation: [0, 1, 0]});
  assert.strictEqual(res.status, 200);
  const section = {id: res.json.section.id, title: "Statistics", position: [1, 1.2, -2], rotation: [0, 1, 0]};
  assert.deepStrictEqual(res.json, {action: "add", section});
  const stored = await col.findOne({_id: new db.ObjectId(section.id)});
  assert.deepStrictEqual([stored.title, stored.position, stored.rotation], ["Statistics", [1, 1.2, -2], [0, 1, 0]]);
  await waitFor(async () => [s2, r, o].every((v) => sectionsOf(v).length === 1));
  for (const v of [s2, r, o]) {
    assert.deepStrictEqual(sectionsOf(v)[0], {t: "section", action: "add", section});
  }
  await sleep(150);
  assert.strictEqual(sectionsOf(s1).length, 0, "not to the socket that made the change");

  // a forged X-Visitor-Id of somebody else's socket does not silence it (another token)
  res = await post(w.hubP, url, H(w.t.allWriter, {"X-Visitor-Id": r.pres[0].you}), {action: "edit", id: section.id, title: "Statistics II"});
  assert.deepStrictEqual(res.json, {action: "edit", section: {...section, title: "Statistics II"}});
  await waitFor(async () => sectionsOf(r).length === 2 && sectionsOf(s1).length === 1);
  assert.strictEqual(sectionsOf(r)[1].section.title, "Statistics II");
  assert.strictEqual((await col.findOne({_id: new db.ObjectId(section.id)})).title, "Statistics II");

  // edit of the position and rotation, then remove
  res = await post(w.hubP, url, H(), {action: "edit", id: section.id, position: [3, 1, 3], rotation: [0, 2, 0]});
  assert.deepStrictEqual(res.json.section, {...section, title: "Statistics II", position: [3, 1, 3], rotation: [0, 2, 0]});
  res = await post(w.hubP, url, H(), {action: "remove", id: section.id});
  assert.deepStrictEqual(res.json, {action: "remove", section: {id: section.id}});
  assert.strictEqual(await col.countDocuments({_id: new db.ObjectId(section.id)}), 0);
  await waitFor(async () => sectionsOf(o).length === 4);
  assert.deepStrictEqual(sectionsOf(o)[3], {t: "section", action: "remove", section: {id: section.id}});
  // removing or editing something that is not there: the host's 404, nothing shown
  const n = sectionsOf(o).length;
  assert.strictEqual((await post(w.hubP, url, H(), {action: "remove", id: section.id})).status, 200, "removing a missing section is the local behaviour too (deleteOne)");
  assert.strictEqual((await post(w.hubP, url, H(), {action: "edit", id: section.id, title: "ghost"})).status, 404);

  // a section moved with a `move` message (k: "section") is saved and shown
  res = await post(w.hubP, url, H(), {action: "add", title: "Movable", position: [0, 1, 0], rotation: [0, 0, 0]});
  const sid = res.json.section.id;
  r.log.length = 0;
  s1.send({t: "move", k: "section", id: sid, p: [2, 1.5, 2], r: [0, 1.5, 0], final: true});
  await waitFor(async () => movesOf(r).length === 1);
  const moved = await col.findOne({_id: new db.ObjectId(sid)});
  assert.deepStrictEqual([moved.title, moved.position, moved.rotation], ["Movable", [2, 1.5, 2], [0, 1.5, 0]]);
  await col.deleteMany({_id: new db.ObjectId(sid)});
  void n;
  [s1, s2, r, o].forEach((v) => v.ws.close());
});

test("sections: the hub passes the host only the validated fields, as the op `section`; writes are limited to 20 per minute and IP", async () => {
  const w = await setupWriters();
  const k = keys();
  const fake = await rawHost(w.hubP, (api, nonce) => api.send(hello(k, nonce)));
  await waitFor(() => fake.log.some((m) => m.t === "ready"));
  const reqs = () => fake.log.filter((m) => m.t === "req");
  const tok = "lib1_" + "s".repeat(32);
  const url = `/h/${k.hostId}/api/section`;
  const p1 = post(w.hubP, url, bear(tok, ip()), {action: "add", title: " T ", position: [1, 2, 3], rotation: [0, 0, 0]});
  await waitFor(() => reqs().length === 1);
  assert.deepStrictEqual(reqs()[0], {t: "req", id: reqs()[0].id, op: "section", token: tok, args: {action: "add", title: "T", position: [1, 2, 3], rotation: [0, 0, 0]}});
  fake.send({t: "err", id: reqs()[0].id, status: 418, message: "stop"});
  assert.strictEqual((await p1).status, 418);
  // a host that answers nonsense is not believed: no section is built from it
  const p2 = post(w.hubP, url, bear(tok, ip()), {action: "add", title: "T", position: [1, 2, 3], rotation: [0, 0, 0]});
  await waitFor(() => reqs().length === 2);
  const body = JSON.stringify({action: "add", section: {id: "zz", title: "<script>"}});
  const head = Buffer.alloc(4);
  head.writeUInt32BE(reqs()[1].id);
  fake.send({t: "res", id: reqs()[1].id, status: 200, headers: {"content-type": "application/json"}});
  fake.send(Buffer.concat([head, Buffer.from(body)]));
  fake.send({t: "end", id: reqs()[1].id});
  assert.strictEqual((await p2).status, 502);
  assert.deepStrictEqual(reqs().map((m) => m.op), ["section", "section"]);
  fake.ws.close();

  const mine = {"X-Forwarded-For": "10.88.0.1"};
  let last = 0;
  for (let i = 1; i <= 20; i++) {
    last = (await post(w.hubP, `/h/${w.id}/api/section`, bear(w.t.allWriter, mine), {action: "remove", id: "a".repeat(24)})).status;
    assert.strictEqual(last, 200, `write ${i}`);
  }
  const over = await post(w.hubP, `/h/${w.id}/api/section`, bear(w.t.allWriter, mine), {action: "remove", id: "a".repeat(24)});
  assert.strictEqual(over.status, 429);
});

/* ---------- owner token and the "guests may write" switch ---------- */

const settingsOf = (v) => v.log.filter((m) => m.t === "settings");

test("settings (hub, fake host): only the owner reported by `check` is relayed, strictly; every visitor is re-checked and told", async () => {
  const profiles = {
    goodOwner: {label: "own", write: true, owner: true, guestWrite: true},
    goodGuest: {label: "guest", write: true, owner: false, guestWrite: true},
    goodWriter: {label: "wr", write: true, owner: false, guestWrite: true}
  };
  const checks = {};
  const reqs = [];
  const {k, h, seen} = await fakeEventsHost(profiles, (msg, hh) => {
    reqs.push(msg);
    if (msg.op !== "settings") {
      answer(hh, msg, 500);

      return;
    }
    if (msg.token !== "goodOwner") {
      answer(hh, msg, 403);

      return;
    }
    // the host's decision: the new value changes what `check` says for the guests
    profiles.goodGuest = {...profiles.goodGuest, write: msg.args.guestWrite, guestWrite: msg.args.guestWrite};
    answer(hh, msg, 200, {ok: true, guestWrite: msg.args.guestWrite});
  });
  const owner = await visitor(hubPort, k.hostId, "goodOwner");
  const guest = await visitor(hubPort, k.hostId, "goodGuest");
  const writer = await visitor(hubPort, k.hostId, "goodWriter");
  await waitFor(async () => [owner, guest, writer].every((v) => v.pres.length >= 1));
  const nChecks = () => seen.filter((m) => m.t === "req" && m.op === "check").length;

  // not the owner: ignored, never relayed
  guest.send({t: "settings", guestWrite: false});
  writer.send({t: "settings", guestWrite: false});
  // the owner, but not strictly a boolean, or with extra fields: ignored
  for (const bad of [{guestWrite: "false"}, {guestWrite: 0}, {guestWrite: null}, {}, {guestWrite: false, extra: 1}, {guestWrite: [false]}]) {
    owner.send({t: "settings", ...bad});
  }
  await sleep(400);
  assert.strictEqual(seen.filter((m) => m.t === "req" && m.op === "settings").length, 0);
  assert.strictEqual([owner, guest, writer].reduce((n, v) => n + settingsOf(v).length, 0), 0);

  // a valid change: relayed with the owner's own token, then re-check of all three, then broadcast to all (the owner too)
  const before = nChecks();
  owner.send({t: "settings", guestWrite: false});
  await waitFor(async () => [owner, guest, writer].every((v) => settingsOf(v).length === 1));
  assert.deepStrictEqual(settingsOf(guest)[0], {t: "settings", guestWrite: false});
  const rel = seen.filter((m) => m.t === "req" && m.op === "settings");
  assert.deepStrictEqual([rel.length, rel[0].token, rel[0].args], [1, "goodOwner", {guestWrite: false}]);
  assert.strictEqual(nChecks() - before, 3, "every visitor of the host is checked again at once");
  // the guest lost its write: its final move is ignored now (and was heard before)
  guest.send({t: "move", k: "book", id: MID, p: [1, 1, 1], r: [0, 0, 0], final: true});
  await sleep(300);
  assert.strictEqual(seen.filter((m) => m.t === "req" && m.op === "move").length, 0, "no longer a writer: not relayed");
  assert.strictEqual(guest.ws.readyState, 1, "a guest who loses write stays connected");
  assert.strictEqual(writer.ws.readyState, 1);

  // back on
  owner.send({t: "settings", guestWrite: true});
  await waitFor(async () => settingsOf(guest).length === 2);
  assert.strictEqual(settingsOf(guest)[1].guestWrite, true);
  guest.send({t: "move", k: "book", id: MID, p: [1, 1, 1], r: [0, 0, 0], final: true});
  await waitFor(async () => seen.some((m) => m.t === "req" && m.op === "move"));

  [owner, guest, writer].forEach((v) => v.ws.close());
  h.ws.close();
});

test("settings (hub, fake host): a host that refuses leaves everybody untold, and the sender gets `rejected`", async () => {
  const {k, h, seen} = await fakeEventsHost({goodOwner: {label: "own", write: true, owner: true, guestWrite: true}, goodB: {write: true, guestWrite: true}},
    (msg, hh) => answer(hh, msg, msg.op === "settings" ? 403 : 500));
  const owner = await visitor(hubPort, k.hostId, "goodOwner");
  const b = await visitor(hubPort, k.hostId, "goodB");
  await waitFor(async () => [owner, b].every((v) => v.pres.length >= 1));
  owner.send({t: "settings", guestWrite: false});
  await waitFor(async () => owner.log.some((m) => m.t === "rejected"));
  assert.deepStrictEqual(owner.log.find((m) => m.t === "rejected"), {t: "rejected", k: "settings", status: 403});
  await sleep(200);
  assert.strictEqual(settingsOf(b).length + settingsOf(owner).length, 0);
  assert.strictEqual(seen.filter((m) => m.t === "req" && m.op === "settings").length, 1);
  [owner, b].forEach((v) => v.ws.close());
  h.ws.close();
});

test("guests may write (real host): default on, owner-only switch, immediate effect, broadcast, check/whoami fields, scope still limits, persisted", async () => {
  const w = await setupWriters();
  const T = w.t;
  const col = await db.collectionOf("library");
  const stored = async (id) => (await col.findOne({_id: new db.ObjectId(id)}));
  const who = async (t) => JSON.parse((await get(w.hubP, `/h/${w.id}/api/whoami`, {Authorization: `Bearer ${t}`})).body);
  const sectionUrl = `/h/${w.id}/api/section`;
  const sectionAdd = (t) => post(w.hubP, sectionUrl, bear(t, ip()), {action: "add", title: "Guest section", position: [0, 1, 0], rotation: [0, 0, 0]});

  // the switch is off from setupWriters: no document means ON, so remove it, as on a fresh host
  await (await db.collectionOf("settings")).deleteMany({});
  const owner = await visitor(w.hubP, w.id, T.owner);
  const guest = await visitor(w.hubP, w.id, T.reader);
  const guestOne = await visitor(w.hubP, w.id, T.guestOne);
  const watcher = await visitor(w.hubP, w.id, T.allWriter);
  await waitFor(async () => [owner, guest, guestOne, watcher].every((v) => v.pres.length >= 1));
  const gid = guest.pres[0].you;

  // whoami / check fields
  const wo = await who(T.owner);
  const wg = await who(T.reader);
  const ww = await who(T.writer);
  assert.deepStrictEqual([wo.write, wo.owner, wo.guestWrite, wo.private], [true, true, true, false]);
  assert.deepStrictEqual([wg.write, wg.owner, wg.guestWrite, wg.tokenWrite], [true, false, true, false], "effective write for the room, not the token's");
  assert.deepStrictEqual([ww.write, ww.owner, ww.tokenWrite], [true, false, true]);

  // on: a guest moves a book, it is saved and the others see it; bookmarks and notes stay refused
  guest.send({t: "move", k: "book", id: w.wb, p: [2, 1, 2], r: [0, 0, 0, "XYZ"], final: true});
  await waitFor(async () => movesOf(watcher).length === 1);
  assert.deepStrictEqual((await stored(w.wb)).position, [2, 1, 2]);
  assert.strictEqual(movesOf(watcher)[0].from, gid);
  assert.strictEqual((await post(w.hubP, `/h/${w.id}/api/book/${w.wb}/bookmark`, bear(T.reader, ip()), {page: 3})).status, 403, "bookmark rule unchanged");
  // a guest with a one-book scope: its book yes, another book no, sections no (scope {all:true} needed)
  guestOne.send({t: "move", k: "book", id: w.ob, p: [7, 7, 7], r: [0, 0, 0], final: true});
  await waitFor(async () => guestOne.log.some((m) => m.t === "rejected"));
  assert.strictEqual(guestOne.log.find((m) => m.t === "rejected").status, 403);
  assert.notDeepStrictEqual((await stored(w.ob)).position, [7, 7, 7]);
  assert.strictEqual((await sectionAdd(T.guestOne)).status, 403);
  // a guest with the whole library adds a section; clean up afterwards
  const added = await sectionAdd(T.reader);
  assert.strictEqual(added.status, 200);
  await post(w.hubP, sectionUrl, bear(T.allWriter, ip()), {action: "remove", id: added.json.section.id});

  // only the owner flips the switch
  guest.send({t: "settings", guestWrite: false});
  watcher.send({t: "settings", guestWrite: false});
  await sleep(500);
  assert.strictEqual(await tokens.getGuestWrite(), true, "a guest and a plain writer cannot change it");
  assert.strictEqual(settingsOf(watcher).length, 0);

  // off, by the owner: broadcast to everybody, effective at once on the host
  owner.send({t: "settings", guestWrite: false});
  await waitFor(async () => [owner, guest, guestOne, watcher].every((v) => settingsOf(v).length === 1));
  assert.ok([owner, guest, guestOne, watcher].every((v) => settingsOf(v)[0].guestWrite === false));
  assert.strictEqual(await tokens.getGuestWrite(), false);
  assert.deepStrictEqual(await (await db.collectionOf("settings")).findOne({_id: "room"}).then((d) => [d._id, d.guestWrite]), ["room", false]);
  assert.deepStrictEqual(((x) => [x.write, x.guestWrite])(await who(T.reader)), [false, false]);
  assert.deepStrictEqual(((x) => [x.write, x.owner])(await who(T.owner)), [true, true]);
  movesOf(watcher).length = 0;
  watcher.log.length = 0;
  guest.send({t: "move", k: "book", id: w.wb, p: [3, 3, 3], r: [0, 0, 0], final: true});
  await sleep(500);
  assert.deepStrictEqual((await stored(w.wb)).position, [2, 1, 2], "refused, not saved");
  assert.strictEqual(movesOf(watcher).length, 0, "and not shown");
  assert.strictEqual((await sectionAdd(T.reader)).status, 403);
  assert.strictEqual(guest.ws.readyState, 1, "the guest stays connected");
  // the real writers and the owner still write
  watcher.send({t: "move", k: "book", id: w.wb, p: [4, 1, 4], r: [0, 0, 0], final: true});
  await waitFor(async () => movesOf(guest).some((m) => m.p[0] === 4));
  assert.deepStrictEqual((await stored(w.wb)).position, [4, 1, 4]);
  // the host itself enforces it, whatever the hub thinks of the visitor: a request from a guest the hub still believes to be a writer
  assert.strictEqual((await tokens.authorize(T.reader, "move", w.wb)).status, 403);
  // an owner token cannot be fooled through the HTTP side: no route for settings
  assert.ok([404, 405].includes((await post(w.hubP, `/h/${w.id}/api/settings`, bear(T.owner, ip()), {guestWrite: true})).status));

  // on again, and the guest writes again at once
  owner.send({t: "settings", guestWrite: true});
  await waitFor(async () => settingsOf(guest).length === 2);
  assert.strictEqual(settingsOf(guest)[1].guestWrite, true);
  guest.send({t: "move", k: "book", id: w.wb, p: [5, 1, 5], r: [0, 0, 0], final: true});
  await waitFor(async () => movesOf(watcher).some((m) => m.p[0] === 5));
  assert.deepStrictEqual((await stored(w.wb)).position, [5, 1, 5]);

  // persisted: a fresh process (as after a host restart) reads the stored value
  owner.send({t: "settings", guestWrite: false});
  await waitFor(async () => settingsOf(guest).length === 3);
  const {spawnSync} = require("child_process");
  const read = spawnSync(process.execPath, ["-e", "require('./tokens.js').getGuestWrite().then((v) => {console.log(String(v)); process.exit(0)})"],
    {cwd: __dirname, env: {...process.env, MONGO_DB_NAME: "library_test_tmp"}, encoding: "utf8"});
  assert.strictEqual(read.stdout.trim(), "false");
  [owner, guest, guestOne, watcher].forEach((v) => v.ws.close());
  await tokens.setGuestWrite(false);
});

test("settings: a non-owner token over the host op directly gets 403 (host side), and the op list is the documented one", async () => {
  const w = await setupWriters();
  assert.deepStrictEqual(tokens.ALLOWED_OPS, ["books", "book", "read", "cover", "info", "sections", "check", "bookmark", "note", "move", "section", "settings"]);
  for (const t of [w.t.reader, w.t.writer, w.t.allWriter, w.t.legacy]) {
    const r = await tokens.authorize(t, "settings");
    assert.deepStrictEqual([r.ok, r.status], [false, 403]);
  }
  assert.strictEqual((await tokens.authorize(w.t.owner, "settings")).ok, true);
});
