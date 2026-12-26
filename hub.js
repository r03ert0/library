// hub.js
// server-side code
// The hub: keeps the registry of connected hosts and relays read requests to them.
// A host dials out to `/_host` (websocket, ed25519 challenge). A visitor reads through
// `/h/<hostId>/api/*`. Protocol: docs/6.plan_book-hosts.md ("Relay protocol").
//
// The hub relays only the read operations (books, book, read, cover, info, sections, check) for GET, and
// these writes, for tokens the host knows as writers: `bookmark` and `note` of one book and `section` (POST
// routes, see writeRoute), and `move` (a final move of one book or section header sent on the visitor
// websocket). Live moves are only broadcast, never relayed. The only other relayed op is `settings` (an owner flips
// the host switch `guestWrite`, sent on the visitor websocket). Nothing a host sends is trusted: status,
// headers and content type are checked.

const crypto = require("crypto");
const WebSocket = require("faye-websocket");
const notes = require("./notes.js");
const sections = require("./sections.js");

const HOST_ID_RE = /^[0-9a-f]{20}$/;
const BOOK_ID_RE = /^[0-9a-f]{24}$/i;
const API_RE = /^\/h\/([0-9a-f]{20})\/api\/(.*)$/;
const EVENTS_RE = /^\/h\/([0-9a-f]{20})\/_events$/;
const WRITE_RE = /^book\/([0-9a-f]{24})\/(bookmark|note)$|^(section)$/i;
const PREFIX_RE = /^\/h\/([0-9a-f]{20})(\/.*)?$/;

const DEFAULTS = {
  handshakeMs: 10000, // time to answer the challenge
  silentMs: 70000, // a host silent for this long is dropped
  firstResponseMs: 30000, // no first response: 504
  maxPerHost: 64,
  maxPerIp: 32,
  initialCredit: 8,
  creditBatch: 4,
  trustProxy: false,
  maxPerGroup: 20, // visitor sockets per (host, token)
  maxVisitorsPerHost: 100,
  visitorRate: 10, // messages per second per visitor socket (not counting poses)
  poseRate: 30, // pose messages per second per visitor socket
  poseTickMs: 50, // the hub sends the newest pose of each visitor to the others at most every tick (20/s)
  visitorSilentMs: 70000,
  visitorPingSeconds: 25,
  maxWriteBody: 8 * 1024,
  writesPerMinute: 20, // per IP and host
  writeBodyMs: 10000,
  moveRate: 200, // move messages per second per visitor socket (live and final)
  moveTickMs: 100, // live moves are coalesced per object and sent at most every tick (10/s per object)
  maxPendingMoves: 300, // distinct objects with a live move waiting per visitor
  recheckMs: 30000 // a writer socket asks the host again whether its token still writes
};

// Response headers a host may set; anything else is dropped
const ALLOWED_HEADERS = ["content-type", "content-length", "content-range", "accept-ranges", "cache-control", "etag", "last-modified"];
// Content types the hub lets through (hosts are untrusted: no text/html from the hub's origin)
const ALLOWED_TYPES = ["application/json", "application/pdf", "application/epub+zip", "image/vnd.djvu", "image/jpeg", "image/png"];

const sha256 = (v) => crypto.createHash("sha256").update(String(v)).digest("hex");

const hostIdOf = (der) => crypto.createHash("sha256").update(der).digest("hex")
  .slice(0, 20);

// faye's ws.close() only accepts 1000 and 3000-4999; the visitor channel uses the standard 1008 and 1013,
// so those go straight to the driver (with the same fallback timer faye uses)
const closeWith = (ws, code, reason) => {
  try {
    if (code === 1000 || (code >= 3000 && code <= 4999)) {
      ws.close(code, reason);

      return;
    }
    ws._driver.close(reason, code);
    setTimeout(() => {
      if (ws.readyState !== 3 && typeof ws._beginClose === "function") {
        ws._beginClose("", 1006);
      }
    }, 3000).unref();
  } catch(err) {
    // already closed
  }
};

const text = (value, max) => (typeof value === "string" ? value.slice(0, max) : "");

const sendJSON = (res, status, body) => {
  if (res.headersSent || res.writableEnded) {
    res.destroy();

    return;
  }
  res.writeHead(status, {"Content-Type": "application/json", "Cache-Control": "no-store"});
  res.end(JSON.stringify(body));
};

// Display name of a visitor: the token label, printable, no markup, at most 24 characters
const cleanName = (label) => {
  const s = String(label === undefined || label === null ? "" : label)
    .replace(/[\p{C}\p{Zl}\p{Zp}<>&"'`\\]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();

  return Array.from(s).slice(0, 24)
    .join("")
    .trim();
};

const POSE_MAX_BYTES = 400;
const finiteNums = (a, n) => Array.isArray(a) && a.length === n && a.every((x) => typeof x === "number" && Number.isFinite(x));
const r4 = (x) => Math.round(x * 10000) / 10000;
// [x,y,z] within 100 of the origin, or null
const cleanPos = (a) => (finiteNums(a, 3) && a.every((x) => Math.abs(x) <= 100) ? a.map(r4) : null);
// unit quaternion (length within 0.9..1.1, normalized), or null
const cleanQuat = (a) => {
  if (!finiteNums(a, 4) || a.some((x) => Math.abs(x) > 2)) {
    return null;
  }
  const len = Math.hypot(a[0], a[1], a[2], a[3]);
  if (!(len >= 0.9 && len <= 1.1)) {
    return null;
  }

  return a.map((x) => r4(x / len));
};
const cleanHand = (a) => {
  if (!finiteNums(a, 7)) {
    return null;
  }
  const p = cleanPos(a.slice(0, 3));
  const q = cleanQuat(a.slice(3));

  return p && q ? [...p, ...q] : null;
};
/**
 * Validate a client pose message. Returns {p, q, l?, r?} (only these fields) or null.
 * @param {object} msg Parsed message
 * @returns {object|null} The clean pose
 */
const cleanPose = (msg) => {
  const p = cleanPos(msg.p);
  const q = cleanQuat(msg.q);
  if (!p || !q) {
    return null;
  }
  const out = {p, q};
  for (const k of ["l", "r"]) {
    if (msg[k] !== undefined) {
      const h = cleanHand(msg[k]);
      if (!h) {
        return null;
      }
      out[k] = h;
    }
  }

  return out;
};

const safeSend = (ws, obj) => {
  try {
    ws.send(typeof obj === "string" ? obj : JSON.stringify(obj));
  } catch(err) {
    // the socket is gone: its close handler cleans up
  }
};

/**
 * Create a hub
 * @param {object} [options] Limits and timeouts, see DEFAULTS
 * @returns {object} {middleware, handleUpgrade, listHosts, close}
 */
const createHub = (options = {}) => {
  const opt = {...DEFAULTS, ...options};
  const registry = new Map(); // hostId -> entry; ws is null while the host is offline
  const sockets = new Set();

  const ipOf = (req) => {
    if (opt.trustProxy && req.headers["x-forwarded-for"]) {
      return String(req.headers["x-forwarded-for"]).split(",")
        .pop()
        .trim();
    }

    return req.socket.remoteAddress || "";
  };

  /* ---------- pending requests ---------- */

  const finish = (entry, r) => {
    if (r.done) {
      return;
    }
    r.done = true;
    clearTimeout(r.timer);
    entry.pending.delete(r.id);
    const n = (entry.perIp.get(r.ip) || 1) - 1;
    if (n > 0) {
      entry.perIp.set(r.ip, n);
    } else {
      entry.perIp.delete(r.ip);
    }
  };

  // end a request that has not finished: answer with `status` if the head is not sent, else cut
  const abort = (entry, r, status, message, {cancel = false} = {}) => {
    if (r.done) {
      return;
    }
    if (cancel && entry.ws) {
      safeSend(entry.ws, {t: "cancel", id: r.id});
    }
    finish(entry, r);
    sendJSON(r.res, status, {error: message});
  };

  const onHostText = (entry, msg) => {
    if (msg.t === "ping") {
      safeSend(entry.ws, {t: "pong"});

      return;
    }
    const r = entry.pending.get(msg.id);
    if (!r) {
      return; // late message of a finished or cancelled request
    }
    if (msg.t === "res") {
      if (r.headSent) {
        return;
      }
      clearTimeout(r.timer);
      const status = Number.isInteger(msg.status) && msg.status >= 200 && msg.status < 400 ? msg.status : 502;
      const headers = {"X-Content-Type-Options": "nosniff"};
      const given = msg.headers && typeof msg.headers === "object" ? msg.headers : {};
      for (const name of ALLOWED_HEADERS) {
        if (typeof given[name] === "string" || typeof given[name] === "number") {
          headers[name] = String(given[name]);
        }
      }
      const type = String(headers["content-type"] || "").split(";")[0].trim()
        .toLowerCase();
      if (!ALLOWED_TYPES.includes(type)) {
        headers["content-type"] = "application/octet-stream";
      }
      if (/[\r\n]/.test(Object.values(headers).join(""))) {
        abort(entry, r, 502, "bad response", {cancel: true});

        return;
      }
      r.headSent = true;
      r.res.writeHead(status, headers);
    } else if (msg.t === "end") {
      if (!r.headSent) {
        abort(entry, r, 502, "bad response");

        return;
      }
      finish(entry, r);
      r.res.end();
    } else if (msg.t === "err") {
      const status = Number.isInteger(msg.status) && msg.status >= 400 && msg.status < 600 ? msg.status : 502;
      if (r.headSent) {
        finish(entry, r);
        r.res.destroy();
      } else {
        abort(entry, r, status, text(msg.message, 200) || "error");
      }
    }
  };

  const onHostBinary = (entry, buf) => {
    if (buf.length < 4) {
      return;
    }
    const r = entry.pending.get(buf.readUInt32BE(0));
    if (!r) {
      return;
    }
    if (!r.headSent) {
      abort(entry, r, 502, "bad response", {cancel: true});

      return;
    }
    r.sent += 1;
    if (r.sent - r.credited > opt.initialCredit + opt.creditBatch) {
      // the host ignores flow control
      finish(entry, r);
      safeSend(entry.ws, {t: "cancel", id: r.id});
      r.res.destroy();

      return;
    }
    r.res.write(buf.subarray(4), () => {
      r.written += 1;
      if (!r.done && r.written - r.credited >= opt.creditBatch) {
        const n = r.written - r.credited;
        r.credited = r.written;
        if (entry.ws) {
          safeSend(entry.ws, {t: "credit", id: r.id, n});
        }
      }
    });
  };

  // visitors of the events channel of a host that went away: they reconnect with backoff
  const closeVisitors = (entry) => {
    for (const group of [...(entry.groups || new Map()).values()]) {
      for (const v of [...group]) {
        closeWith(v.ws, 1013, "host offline");
      }
    }
  };

  const dropHost = (entry, ws) => {
    if (entry.ws !== ws) {
      return; // replaced by a newer connection
    }
    entry.ws = null;
    clearInterval(entry.watchdog);
    closeVisitors(entry);
    for (const r of [...entry.pending.values()]) {
      if (r.headSent) {
        finish(entry, r);
        r.res.destroy();
      } else {
        abort(entry, r, 503, "host offline");
      }
    }
  };

  /* ---------- host websocket ---------- */

  const register = (ws, hello) => {
    let entry = registry.get(hello.hostId);
    if (!entry) {
      entry = {hostId: hello.hostId, pending: new Map(), perIp: new Map(), nextId: 1, ws: null, groups: new Map(), visitors: 0};
      registry.set(hello.hostId, entry);
    }
    if (entry.ws) {
      // a second connection with the same hostId replaces the first
      const old = entry.ws;
      dropHost(entry, old);
      try {
        old.close(4000, "replaced");
      } catch(err) {
        // already closed
      }
    }
    entry.ws = ws;
    entry.name = text(hello.name, 100);
    entry.listed = hello.listed === true;
    entry.lastSeen = Date.now();
    entry.watchdog = setInterval(() => {
      if (Date.now() - entry.lastSeen > opt.silentMs) {
        console.log("hub: host silent, dropping", entry.hostId);
        const gone = entry.ws;
        dropHost(entry, gone);
        try {
          gone.close(4001, "silent");
        } catch(err) {
          // already closed
        }
      }
    }, Math.max(1000, Math.min(10000, opt.silentMs / 2)));
    entry.watchdog.unref();

    return entry;
  };

  const verifyHello = (hello, nonce) => {
    if (!hello || hello.t !== "hello" || hello.v !== 1 || typeof hello.pub !== "string" || typeof hello.sig !== "string") {
      throw new Error("bad hello");
    }
    const der = Buffer.from(hello.pub, "base64");
    const key = crypto.createPublicKey({key: der, format: "der", type: "spki"});
    if (key.asymmetricKeyType !== "ed25519") {
      throw new Error("key must be ed25519");
    }
    if (hello.hostId !== hostIdOf(der) || !HOST_ID_RE.test(hello.hostId)) {
      throw new Error("hostId does not match the key");
    }
    if (!crypto.verify(null, Buffer.from(nonce, "hex"), key, Buffer.from(hello.sig, "base64"))) {
      throw new Error("bad signature");
    }
  };

  /* ---------- visitor websocket: /h/<hostId>/_events ---------- */
  // Read-only channel between the pages of ONE visitor (same host, same token), e.g. the 3D room
  // telling a reader page which book to open. Nothing a visitor sends goes to the host.

  const rejectUpgrade = (socket, status, message) => {
    try {
      socket.end(`HTTP/1.1 ${status} ${message}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    } catch(err) {
      socket.destroy();
    }
  };

  // run one op on the host as if a visitor had asked: relays it through the normal request path and
  // resolves {status, body (parsed JSON or null)}
  const callHost = (entry, request, token, call) => new Promise((resolve) => {
    const chunks = [];
    let status = 0;
    let settled = false;
    const done = (v) => {
      if (!settled) {
        settled = true;
        resolve(v);
      }
    };
    const res = {
      headersSent: false,
      writableEnded: false,
      setHeader: () => null,
      on: () => null,
      writeHead(s) {
        status = s;
        this.headersSent = true;
      },
      write(buf, cb) {
        chunks.push(Buffer.from(buf));
        if (cb) {
          cb();
        }

        return true;
      },
      end() {
        this.writableEnded = true;
        let body = null;
        try {
          body = JSON.parse(Buffer.concat(chunks).toString());
        } catch(err) {
          body = null;
        }
        done({status, body});
      },
      destroy: () => done({status: 502, body: null})
    };
    relay(entry, request, res, call, token);
  });

  // ask the host whether the token is valid: relays the op `check`
  const checkToken = async (entry, request, token) => {
    const {status, body} = await callHost(entry, request, token, {op: "check", args: {}});
    const ok = status === 200 && Boolean(body) && body.ok === true;

    return {status: ok ? 200 : (status === 200 ? 502 : status), name: ok ? cleanName(body.label) : "", isPrivate: ok && body.private === true, write: ok && body.write === true, owner: ok && body.owner === true, guestWrite: ok && body.guestWrite === true};
  };

  // presence: all the visitors of a host, whatever their token (the `open` message keeps its token groups)
  const presenceOf = (entry) => {
    if (!entry.presence) {
      entry.presence = new Set();
    }

    return entry.presence;
  };
  // one timer per host while it has visitors: sends the newest pose of each visitor to the others, at most once per tick
  const startPoseTimer = (entry) => {
    if (entry.poseTimer) {
      return;
    }
    entry.poseTimer = setInterval(() => {
      const everyone = presenceOf(entry);
      if (everyone.size === 0) {
        clearInterval(entry.poseTimer);
        entry.poseTimer = null;

        return;
      }
      for (const v of everyone) {
        if (!v.pose) {
          continue;
        }
        const text = JSON.stringify({t: "pose", id: v.id, ...v.pose});
        v.pose = null;
        for (const o of everyone) {
          if (o !== v) {
            safeSend(o.ws, text);
          }
        }
      }
    }, opt.poseTickMs);
    entry.poseTimer.unref();
  };

  // live moves of the writers: the newest one of each object is sent to the others once per tick
  const startMoveTimer = (entry) => {
    if (entry.moveTimer) {
      return;
    }
    entry.moveTimer = setInterval(() => {
      const everyone = presenceOf(entry);
      if (everyone.size === 0) {
        clearInterval(entry.moveTimer);
        entry.moveTimer = null;

        return;
      }
      for (const v of everyone) {
        if (v.moves.size === 0) {
          continue;
        }
        const batch = [...v.moves.values()];
        v.moves.clear();
        for (const move of batch) {
          broadcastMove(entry, v, move);
        }
      }
    }, opt.moveTickMs);
    entry.moveTimer.unref();
  };

  // to every other visitor of the host (any token), never to the sender
  const broadcastMove = (entry, from, move) => {
    const out = JSON.stringify({t: "move", ...move, from: from.id});
    for (const o of presenceOf(entry)) {
      if (o !== from) {
        safeSend(o.ws, out);
      }
    }
  };

  // what the sender gets back about its final move: which one (k, id) and the pose it sent (p, and r or q), so that
  // an answer about an older move of the same object is not taken for the newer one
  const poseOf = (move) => ({k: move.k, id: move.id, p: move.p, ...(move.r ? {r: move.r} : {}), ...(move.q ? {q: move.q} : {})});

  // A final move is saved by the host first (through the same relay as any request, with the visitor's own
  // token), and shown to the others only after the host has said yes. In order, one at a time per visitor.
  const finalMove = (entry, request, v, move) => {
    v.chain = v.chain.then(async () => {
      v.moves.delete(`${move.k}:${move.id}`);
      if (!entry.ws) {
        // the host is away: say so, the visitor sends it again later (it used to be dropped without a word)
        safeSend(v.ws, {t: "rejected", ...poseOf(move), status: 503});

        return;
      }
      const {final, ...args} = move;
      const {status} = await callHost(entry, request, v.token, {op: "move", args});
      if (status === 200) {
        // to the sender: saved (it keeps the move until then); to the others: the move
        safeSend(v.ws, {t: "saved", ...poseOf(move)});
        broadcastMove(entry, v, move);
      } else {
        safeSend(v.ws, {t: "rejected", ...poseOf(move), status});
      }
    }).catch(() => null);
  };

  // the section as the host answered it, checked again before it is shown to anybody
  const cleanSectionOut = (action, s) => {
    if (!s || typeof s !== "object" || typeof s.id !== "string" || !BOOK_ID_RE.test(s.id)) {
      return null;
    }
    if (action === "remove") {
      return {id: s.id.toLowerCase()};
    }
    if (typeof s.title !== "string" || !cleanPos(s.position) || !finiteNums(s.rotation, 3) || s.rotation.some((x) => Math.abs(x) > 100)) {
      return null;
    }

    return {id: s.id.toLowerCase(), title: s.title.slice(0, 80), position: cleanPos(s.position), rotation: s.rotation.map(r4)};
  };

  // asks the host again what this visitor's token may do; closes it only when the token is no longer valid
  const recheckVisitor = (entry, request, v) => checkToken(entry, request, v.token).then((r) => {
    if (r.status === 401 || r.status === 403) {
      closeWith(v.ws, 1008, "token no longer valid");
    } else if (r.status === 200) {
      v.write = r.write;
      v.owner = r.owner;
    }
  });

  // An owner flips the host switch `guestWrite`: the host decides (op `settings`, with the owner's own token); then the hub
  // re-checks every visitor of the host at once and tells them all the new value.
  const changeSettings = (entry, request, v, guestWrite) => {
    v.chain = v.chain.then(async () => {
      if (!entry.ws) {
        return;
      }
      const {status, body} = await callHost(entry, request, v.token, {op: "settings", args: {guestWrite}});
      if (status !== 200 || !body || typeof body.guestWrite !== "boolean") {
        safeSend(v.ws, {t: "rejected", k: "settings", status});

        return;
      }
      const everyone = [...presenceOf(entry)];
      await Promise.all(everyone.map((o) => recheckVisitor(entry, request, o).catch(() => null)));
      for (const o of everyone) {
        safeSend(o.ws, {t: "settings", guestWrite: body.guestWrite});
      }
    }).catch(() => null);
  };

  const handleVisitor = (request, socket, head, hostId) => {
    // The session cookie is SameSite=Lax, which still sends it from another page of the same site (a sibling
    // subdomain): a browser that sets an Origin must be on this very host. Non-browser clients send no Origin.
    const origin = request.headers.origin;
    if (origin) {
      let originHost = "";
      try {
        originHost = new URL(origin).host;
      } catch(err) {
        originHost = "";
      }
      if (originHost !== request.headers.host) {
        rejectUpgrade(socket, 403, "Forbidden");

        return;
      }
    }
    const entry = registry.get(hostId);
    if (!entry) {
      rejectUpgrade(socket, 404, "Not Found");

      return;
    }
    if (!entry.ws) {
      rejectUpgrade(socket, 503, "Service Unavailable");

      return;
    }
    const token = tokenOf(request);
    if (!token) {
      rejectUpgrade(socket, 401, "Unauthorized");

      return;
    }
    socket.on("error", () => null);
    checkToken(entry, request, token).then(({status, name, isPrivate, write, owner}) => {
      if (status !== 200) {
        rejectUpgrade(socket, [401, 403, 404, 429, 503].includes(status) ? status : 502, "Rejected");

        return;
      }
      if (!entry.ws || socket.destroyed) {
        rejectUpgrade(socket, 503, "Service Unavailable");

        return;
      }
      const key = sha256(token);
      let group = entry.groups.get(key);
      if (entry.visitors >= opt.maxVisitorsPerHost || (group && group.size >= opt.maxPerGroup)) {
        rejectUpgrade(socket, 429, "Too Many Requests");

        return;
      }
      if (!group) {
        group = new Set();
        entry.groups.set(key, group);
      }
      const ws = new WebSocket(request, socket, head, [], {maxLength: 4096, ping: opt.visitorPingSeconds});
      const v = {
        ws, window: Math.floor(Date.now() / 1000), count: 0, poseCount: 0, abuse: 0, lastSeen: Date.now(),
        id: crypto.randomBytes(4).toString("hex"), name: name || "visitor", isPrivate: Boolean(isPrivate), pose: null,
        write: write === true, owner: owner === true, token, key, moves: new Map(), moveCount: 0, chain: Promise.resolve()
      };
      group.add(v);
      entry.visitors += 1;
      // presence: every visitor of the host (any token) sees the others, except private ones
      const everyone = presenceOf(entry);
      // `you` is this socket's own id (the client sends it back with a section write, so that the hub does not echo to it)
      safeSend(ws, {t: "roster", you: v.id, visitors: [...everyone].filter((o) => !o.isPrivate)
        .map((o) => ({id: o.id, name: o.name}))});
      if (!v.isPrivate) {
        for (const o of everyone) {
          safeSend(o.ws, {t: "join", id: v.id, name: v.name});
        }
      }
      everyone.add(v);
      startPoseTimer(entry);
      startMoveTimer(entry);
      sockets.add(ws);
      const watchdog = setInterval(() => {
        if (Date.now() - v.lastSeen > opt.visitorSilentMs) {
          closeWith(ws, 1001, "silent");
        }
      }, 10000);
      watchdog.unref();
      // a writer that has been revoked meanwhile stops being heard
      // (every visitor, not only writers: a guest may become a writer, and a writer a guest, when the owner flips the switch;
      // only a token that is no longer valid is disconnected, never one that merely lost its write)
      const recheck = setInterval(() => {
        if (!entry.ws) {
          return;
        }
        recheckVisitor(entry, request, v);
      }, opt.recheckMs);
      recheck.unref();
      ws.on("message", (event) => {
        v.lastSeen = Date.now();
        const now = Math.floor(Date.now() / 1000);
        if (now !== v.window) {
          v.window = now;
          v.count = 0;
          v.poseCount = 0;
          v.moveCount = 0;
          if (now % 10 === 0) {
            v.abuse = 0;
          }
        }
        const raw = event.data;
        const size = typeof raw === "string" ? Buffer.byteLength(raw) : Infinity;
        let msg = null;
        if (size < POSE_MAX_BYTES) {
          try {
            msg = JSON.parse(raw);
          } catch(err) {
            msg = null;
          }
        }
        const isPose = Boolean(msg) && typeof msg === "object" && msg.t === "pose";
        const isMove = Boolean(msg) && typeof msg === "object" && msg.t === "move";
        // poses and moves have their own budgets; everything else is counted as before
        if (isPose) {
          v.poseCount += 1;
        } else if (isMove) {
          v.moveCount += 1;
        } else {
          v.count += 1;
        }
        if (v.count > opt.visitorRate || v.poseCount > opt.poseRate || v.moveCount > opt.moveRate) {
          v.abuse += 1;
          if (v.abuse > 50) {
            console.log("hub: visitor closed for flooding", hostId);
            closeWith(ws, 1008, "rate limit");
          }

          return;
        }
        if (isPose) {
          const pose = v.isPrivate ? null : cleanPose(msg);
          if (pose) {
            v.pose = pose; // the timer sends only the newest one
          }

          return;
        }
        if (isMove) {
          // only a writer is heard; for anybody else the message is ignored
          const move = v.write ? sections.cleanMove(msg) : null;
          if (!move) {
            return;
          }
          if (move.final) {
            finalMove(entry, request, v, move);
          } else if (v.moves.size < opt.maxPendingMoves || v.moves.has(`${move.k}:${move.id}`)) {
            v.moves.set(`${move.k}:${move.id}`, move);
          }

          return;
        }
        if (size >= 256) {
          return;
        }
        if (msg && msg.t === "settings") {
          // only the owner (as the host reported it); the host checks again and validates the value
          if (v.owner && typeof msg.guestWrite === "boolean" && Object.keys(msg).length === 2) {
            changeSettings(entry, request, v, msg.guestWrite);
          }

          return;
        }
        if (msg && msg.t === "ping") {
          safeSend(ws, {t: "pong"});

          return;
        }
        if (!msg || typeof msg !== "object" || msg.t !== "open" || typeof msg.bookId !== "string" || !/^[0-9a-f]{24}$/.test(msg.bookId)) {
          return; // anything else is ignored
        }
        let n = 0;
        for (const other of group) {
          if (other !== v) {
            safeSend(other.ws, {t: "open", bookId: msg.bookId});
            n += 1;
          }
        }
        safeSend(ws, {t: "delivered", n});
      });
      ws.on("close", () => {
        clearInterval(watchdog);
        clearInterval(recheck);
        sockets.delete(ws);
        if (group.delete(v)) {
          entry.visitors -= 1;
          const everyone = presenceOf(entry);
          everyone.delete(v);
          if (!v.isPrivate) {
            for (const o of everyone) {
              safeSend(o.ws, {t: "leave", id: v.id});
            }
          }
        }
        if (group.size === 0 && entry.groups.get(key) === group) {
          entry.groups.delete(key);
        }
      });
      ws.on("error", () => null);
    });
  };

  const handleUpgrade = (request, socket, head) => {
    const pathname = (request.url || "").split("?")[0];
    const events = EVENTS_RE.exec(pathname);
    if (events && WebSocket.isWebSocket(request)) {
      handleVisitor(request, socket, head, events[1]);

      return true;
    }
    if (pathname !== "/_host" || !WebSocket.isWebSocket(request)) {
      return false;
    }
    const ws = new WebSocket(request, socket, head, [], {maxLength: 1024 * 1024});
    sockets.add(ws);
    const nonce = crypto.randomBytes(32).toString("hex");
    let entry = null;
    const timer = setTimeout(() => {
      safeSend(ws, {t: "error", message: "handshake timeout"});
      ws.close(4002, "handshake timeout");
    }, opt.handshakeMs);

    ws.on("message", (event) => {
      if (entry) {
        entry.lastSeen = Date.now();
        if (typeof event.data === "string") {
          let msg;
          try {
            msg = JSON.parse(event.data);
          } catch(err) {
            return;
          }
          if (msg && typeof msg === "object") {
            onHostText(entry, msg);
          }
        } else if (event.data) {
          onHostBinary(entry, Buffer.from(event.data));
        }

        return;
      }
      // before `ready` only a valid hello is accepted
      try {
        verifyHello(JSON.parse(String(event.data)), nonce);
        const hello = JSON.parse(String(event.data));
        clearTimeout(timer);
        entry = register(ws, hello);
        safeSend(ws, {t: "ready"});
        console.log("hub: host connected", entry.hostId, entry.name);
      } catch(err) {
        clearTimeout(timer);
        safeSend(ws, {t: "error", message: err.message});
        ws.close(4003, "handshake failed");
      }
    });
    ws.on("close", () => {
      clearTimeout(timer);
      sockets.delete(ws);
      if (entry) {
        console.log("hub: host disconnected", entry.hostId);
        dropHost(entry, ws);
      }
    });
    ws.on("error", () => {
      // 'close' follows
    });
    safeSend(ws, {t: "challenge", nonce});

    return true;
  };

  /* ---------- visitor HTTP ---------- */

  // The token comes in the Authorization header or in the session cookie `lib_t`
  // (set by POST /h/<hostId>/api/session, scoped to /h/<hostId>/). Never in the query string:
  // query strings end up in access logs.
  const tokenOf = (req) => {
    const auth = req.headers.authorization;
    if (typeof auth === "string" && /^Bearer /i.test(auth)) {
      return auth.slice(7).trim()
        .slice(0, 200);
    }
    const m = /(?:^|;\s*)lib_t=([A-Za-z0-9_-]{1,200})/.exec(req.headers.cookie || "");

    return m ? m[1] : "";
  };

  const SESSION_SECONDS = 8 * 3600;

  // POST sets the session cookie from the Bearer token, DELETE clears it
  const session = (req, res, hostId) => {
    const secure = req.socket.encrypted || /^https/i.test(String(req.headers["x-forwarded-proto"] || "")) ? "; Secure" : "";
    const attrs = `Path=/h/${hostId}/; HttpOnly; SameSite=Lax${secure}`;
    if (req.method === "DELETE") {
      res.setHeader("Set-Cookie", `lib_t=; Max-Age=0; ${attrs}`);
      sendJSON(res, 200, {ok: true});

      return;
    }
    const auth = req.headers.authorization;
    const token = typeof auth === "string" && /^Bearer /i.test(auth) ? auth.slice(7).trim() : "";
    if (!/^[A-Za-z0-9_-]{1,200}$/.test(token)) {
      sendJSON(res, 401, {error: "token required"});

      return;
    }
    res.setHeader("Set-Cookie", `lib_t=${token}; Max-Age=${SESSION_SECONDS}; ${attrs}`);
    res.setHeader("Cache-Control", "no-store");
    sendJSON(res, 200, {ok: true});
  };

  // translate /api/<rest> into {op, args} or null
  const parseApi = (rest, req) => {
    const parts = rest.split("/");
    if (parts[0] === "books" && parts.length === 1) {
      return {op: "books", args: {}};
    }
    if (parts[0] === "sections" && parts.length === 1) {
      return {op: "sections", args: {}};
    }
    if (parts[0] === "whoami" && parts.length === 1) {
      // the host answers {ok:true, write:<bool>} for any valid token
      return {op: "check", args: {}};
    }
    if (parts[0] !== "book" || !BOOK_ID_RE.test(parts[1] || "")) {
      return null;
    }
    const bookId = parts[1].toLowerCase();
    if (parts.length === 2) {
      return {op: "book", args: {bookId}};
    }
    if (parts.length === 3 && parts[2] === "file") {
      const range = typeof req.headers.range === "string" ? req.headers.range.slice(0, 100) : undefined;

      return {op: "read", args: range ? {bookId, range} : {bookId}};
    }
    if (parts.length === 3 && (parts[2] === "cover" || parts[2] === "info")) {
      return {op: parts[2], args: {bookId}};
    }

    return null;
  };

  const relay = (entry, req, res, {op, args}, token) => {
    const ip = ipOf(req);
    if (entry.pending.size >= opt.maxPerHost || (entry.perIp.get(ip) || 0) >= opt.maxPerIp) {
      res.setHeader("Retry-After", "1");
      sendJSON(res, 429, {error: "too many requests"});

      return;
    }
    const id = entry.nextId;
    entry.nextId = (entry.nextId + 1) % 0xffffffff || 1;
    const r = {id, res, ip, headSent: false, done: false, sent: 0, written: 0, credited: 0};
    entry.pending.set(id, r);
    entry.perIp.set(ip, (entry.perIp.get(ip) || 0) + 1);
    r.timer = setTimeout(() => abort(entry, r, 504, "host did not answer", {cancel: true}), opt.firstResponseMs);
    res.on("close", () => {
      if (!r.done) {
        // the visitor went away
        if (entry.ws) {
          safeSend(entry.ws, {t: "cancel", id});
        }
        finish(entry, r);
      }
    });
    safeSend(entry.ws, {t: "req", id, op, token, args});
  };

  /* ---------- the two writes: bookmark and note ---------- */
  // POST /h/<hostId>/api/book/<bookId>/bookmark  {"page": <number|string>}
  // POST /h/<hostId>/api/book/<bookId>/note      {"action": "add"|"edit"|"remove", ...fields of notes.js}
  // Accepted only with `Authorization: Bearer` (never the session cookie alone, which a foreign page could make
  // the browser send), `Content-Type: application/json`, a same-origin `Origin` if there is one, a body of at
  // most 8 KB and at most `writesPerMinute` per IP and host. The hub checks the body, passes only the validated
  // fields to the host (ops `bookmark` and `note`), and the host decides whether the token may write.
  const writeHits = new Map(); // `${ip}|${hostId}` -> {start, n}

  const writeLimited = (key) => {
    const now = Date.now();
    let hit = writeHits.get(key);
    if (!hit || now - hit.start >= 60000) {
      if (writeHits.size > 5000) {
        for (const [k, v] of writeHits) {
          if (now - v.start >= 60000) {
            writeHits.delete(k);
          }
        }
      }
      hit = {start: now, n: 0};
      writeHits.set(key, hit);
    }
    hit.n += 1;

    return hit.n > opt.writesPerMinute;
  };

  const refuse = (req, res, status, message) => {
    res.setHeader("Connection", "close");
    res.on("finish", () => req.destroy());
    sendJSON(res, status, {error: message});
  };

  // POST /h/<hostId>/api/section {action: add|edit|remove, ...}: the host saves it, and only after it has
  // said yes the others are told ({t:"section", action, section}). Every visitor of the host gets it, except the
  // socket that made the change (named by the X-Visitor-Id header, and only if it belongs to the same token).
  const sectionWrite = async (entry, req, res, token, args) => {
    const {status, body} = await callHost(entry, req, token, {op: "section", args});
    if (status !== 200 || !body || typeof body !== "object") {
      sendJSON(res, status >= 400 && status < 600 ? status : 502, body && body.error ? {error: text(body.error, 200)} : {error: "host refused"});

      return;
    }
    const section = cleanSectionOut(args.action, body.section);
    if (!section) {
      sendJSON(res, 502, {error: "bad response"});

      return;
    }
    sendJSON(res, 200, {action: args.action, section});
    const mine = /^[0-9a-f]{8}$/.test(String(req.headers["x-visitor-id"] || "")) ? String(req.headers["x-visitor-id"]) : "";
    const key = sha256(token);
    const out = JSON.stringify({t: "section", action: args.action, section});
    for (const o of presenceOf(entry)) {
      if (!(mine && o.id === mine && o.key === key)) {
        safeSend(o.ws, out);
      }
    }
  };

  const writeRoute = (req, res, hostId, [, bookId, kindBook, kindSection]) => {
    const kind = kindBook || kindSection;
    const auth = req.headers.authorization;
    const token = typeof auth === "string" && /^Bearer /i.test(auth) ? auth.slice(7).trim()
      .slice(0, 200) : "";
    if (!token) {
      refuse(req, res, 401, "an Authorization: Bearer header is required");

      return;
    }
    if (req.headers.origin) {
      let originHost = "";
      try {
        originHost = new URL(req.headers.origin).host;
      } catch(err) {
        originHost = "";
      }
      if (originHost !== req.headers.host) {
        refuse(req, res, 403, "cross-origin write refused");

        return;
      }
    }
    if (!/^application\/json\s*(;\s*charset=utf-8\s*)?$/i.test(String(req.headers["content-type"] || ""))) {
      refuse(req, res, 415, "Content-Type must be application/json");

      return;
    }
    if (Number(req.headers["content-length"]) > opt.maxWriteBody) {
      refuse(req, res, 413, "body too large");

      return;
    }
    if (writeLimited(`${ipOf(req)}|${hostId}`)) {
      res.setHeader("Retry-After", "60");
      refuse(req, res, 429, "too many writes");

      return;
    }
    const entry = registry.get(hostId);
    if (!entry) {
      refuse(req, res, 404, "unknown host");

      return;
    }
    if (!entry.ws) {
      refuse(req, res, 503, "host offline");

      return;
    }
    const chunks = [];
    let size = 0;
    let over = false;
    req.setTimeout(opt.writeBodyMs, () => refuse(req, res, 408, "request timeout"));
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > opt.maxWriteBody) {
        if (!over) {
          over = true;
          refuse(req, res, 413, "body too large");
        }

        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (over || res.writableEnded) {
        return;
      }
      let args;
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (kind.toLowerCase() === "section") {
          const {action, input} = sections.parseWrite(body);
          args = {action, ...input};
        } else if (kind.toLowerCase() === "bookmark") {
          if (body === null || typeof body !== "object" || Array.isArray(body) || Object.keys(body).join() !== "page") {
            throw new Error("Invalid bookmark");
          }
          args = {bookId: bookId.toLowerCase(), page: notes.cleanBookmark(body.page)};
        } else {
          const {action, input} = notes.parseWrite(body);
          args = {bookId: bookId.toLowerCase(), action, ...input};
        }
      } catch(err) {
        sendJSON(res, 400, {error: err instanceof SyntaxError ? "invalid JSON" : err.message});

        return;
      }
      if (!entry.ws) {
        sendJSON(res, 503, {error: "host offline"});

        return;
      }
      if (kind.toLowerCase() === "section") {
        sectionWrite(entry, req, res, token, args);

        return;
      }
      relay(entry, req, res, {op: kind.toLowerCase(), args}, token);
    });
    req.on("error", () => null);
  };

  const middleware = (req, res, next) => {
    const url = new URL(req.url || "/", "http://hub");
    const api = API_RE.exec(url.pathname);
    // the hub holds no books, so the room at its root would be empty (a blank page): show the libraries instead
    // (only the pages: the requests with a query string go on to library.js)
    if ((url.pathname === "/" || url.pathname === "/index.html") && !url.search && (req.method === "GET" || req.method === "HEAD")) {
      res.writeHead(302, {Location: "/hosts"});
      res.end();

      return;
    }
    if (!api && url.pathname === "/hosts") {
      req.url = "/hosts.html" + url.search;
      delete req._parsedUrl;
      require("parseurl")(req);
      next();

      return;
    }
    if (!api) {
      // /h/<hostId>/<client file>: serve the usual client files from the root
      const prefixed = PREFIX_RE.exec(url.pathname);
      if (prefixed && !prefixed[2]) {
        // /h/<hostId> without the slash: relative paths of the page would resolve outside /h/<hostId>/
        res.writeHead(301, {Location: `${url.pathname}/${url.search}`});
        res.end();

        return;
      }
      if (prefixed && !url.pathname.startsWith("/h/" + prefixed[1] + "/api")) {
        req.url = (prefixed[2] || "/") + url.search;
        delete req._parsedUrl;
        require("parseurl")(req);
      }
      next();

      return;
    }
    if (api[2] === "session" && (req.method === "POST" || req.method === "DELETE")) {
      session(req, res, api[1]);

      return;
    }
    const write = req.method === "POST" ? WRITE_RE.exec(api[2]) : null;
    if (write) {
      writeRoute(req, res, api[1], write);

      return;
    }
    if (req.method !== "GET") {
      res.setHeader("Allow", "GET");
      sendJSON(res, 405, {error: "method not allowed"});

      return;
    }
    const call = parseApi(api[2], req);
    if (!call) {
      sendJSON(res, 404, {error: "not found"});

      return;
    }
    const entry = registry.get(api[1]);
    if (!entry) {
      sendJSON(res, 404, {error: "unknown host"});

      return;
    }
    if (!entry.ws) {
      sendJSON(res, 503, {error: "host offline"});

      return;
    }
    const token = tokenOf(req);
    if (!token) {
      sendJSON(res, 401, {error: "token required"});

      return;
    }
    relay(entry, req, res, call, token);
  };

  const listHosts = ({listedOnly = false} = {}) => [...registry.values()]
    .filter((e) => !listedOnly || (e.listed && e.ws))
    .map((e) => ({hostId: e.hostId, name: e.name, listed: Boolean(e.listed), online: Boolean(e.ws)}));

  const close = () => {
    for (const entry of registry.values()) {
      clearInterval(entry.watchdog);
    }
    for (const ws of sockets) {
      try {
        ws.close();
      } catch(err) {
        // ignore
      }
    }
  };

  return {middleware, handleUpgrade, listHosts, close};
};

module.exports = {createHub, hostIdOf};
