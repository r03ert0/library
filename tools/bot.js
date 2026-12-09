#!/usr/bin/env node
// server-side code
// tools/bot.js: a headless fake visitor of the 3D room (hub mode), to test presence and shared changes
// with one person instead of two. It is not served to browsers.
//
// Usage:
//   node tools/bot.js --hub https://library.example.org --host <hostId> --token lib1_... [options]
//   (or BOT_TOKEN in the environment instead of --token)
// Options:
//   --name NAME          label used in this script's log only (the hub names a visitor after its token label)
//   --circle cx,cz,r     centre and radius (m) of the circle it walks, default 0,0,1.5
//   --speed V            walking speed in m/s, default 0.8
//   --height H           head height in m, default 1.6
//   --move-books N       needs a WRITER token: every --interval seconds (default 8) it picks one of N books,
//                        sends live moves and a final move that nudges it by --nudge cm (default 5), waits,
//                        then puts it back with a final move. Books without position and rotation are skipped.
//   --no-restore         NOT accepted together with --move-books: the library is never left changed.
//   --duration S         stop after S seconds (default: until Ctrl-C; the bot restores any book on exit)
//   --quiet              print only roster, joins, leaves, moves and rejections (no pose summary)
// Protocol: docs/6.plan_book-hosts.md ("Presence", "Shared changes"). Needs Node 22+ (built-in WebSocket).

"use strict";

const argv = process.argv.slice(2);
const opt = {circle: "0,0,1.5", speed: "0.8", height: "1.6", interval: "8", nudge: "5"};
for (let i = 0; i < argv.length; i += 1) {
  const a = argv[i];
  if (a === "--quiet" || a === "--no-restore") {
    opt[a.slice(2)] = true;
  } else if (a.startsWith("--")) {
    opt[a.slice(2)] = argv[i + 1];
    i += 1;
  }
}

const die = (msg) => {
  console.error(`bot: ${msg}`);
  process.exit(2);
};

const hub = String(opt.hub || "").replace(/\/+$/, "");
const hostId = opt.host;
const token = opt.token || process.env.BOT_TOKEN;
if (!hub || !hostId || !token) {
  die("usage: node tools/bot.js --hub URL --host ID --token T [--name N] [--circle cx,cz,r] [--move-books N] [--duration S]");
}
if (!/^https?:\/\//.test(hub)) {
  die("--hub must start with http:// or https://");
}
const [cx, cz, radius] = String(opt.circle).split(",").map(Number);
const speed = Number(opt.speed);
const height = Number(opt.height);
const moveBooks = opt["move-books"] === undefined ? 0 : Number(opt["move-books"]);
const interval = Number(opt.interval) * 1000;
const nudge = Number(opt.nudge) / 100;
if (![cx, cz, radius, speed, height, interval, nudge].every(Number.isFinite) || radius <= 0 || speed <= 0) {
  die("bad numeric option");
}
if (opt["no-restore"] && moveBooks > 0) {
  die("--move-books always restores the books: --no-restore is refused");
}
if (moveBooks > 0 && !(moveBooks >= 1)) {
  die("--move-books needs a number >= 1");
}

const name = opt.name || "bot";
const origin = new URL(hub).origin;
const wsUrl = `${origin.replace(/^http/, "ws")}/h/${hostId}/_events`;
const auth = {Authorization: `Bearer ${token}`};
const log = (...a) => console.log(new Date().toISOString().slice(11, 23), `[${name}]`, ...a);
const r4 = (x) => Math.round(x * 10000) / 10000;

let ws = null;
let myId = null;
let stopping = false;
const others = new Map(); // id -> {name, n, last}
const displaced = new Map(); // book id -> original {p, r}

const send = (obj) => {
  if (ws && ws.readyState === 1) {
    ws.send(JSON.stringify(obj));
  }
};

// ---------------------------------------------------------------- pose: walking a circle
const t0 = Date.now();
const poseAt = (t) => {
  const w = speed / radius; // rad/s
  const a = w * t;
  const x = cx + radius * Math.cos(a);
  const z = cz + radius * Math.sin(a);
  // heading along the path: d/dt = (-sin a, cos a); the head looks along -Z, so yaw = atan2(-dx, -dz)
  const yaw = Math.atan2(Math.sin(a), -Math.cos(a));
  const q = [0, Math.sin(yaw / 2), 0, Math.cos(yaw / 2)];
  const fwd = [-Math.sin(yaw), -Math.cos(yaw)]; // where the head looks (x, z)
  const side = [Math.cos(yaw), -Math.sin(yaw)]; // its right
  const hand = (s) => [
    r4(x + 0.3 * fwd[0] + s * 0.2 * side[0]), r4(height - 0.4), r4(z + 0.3 * fwd[1] + s * 0.2 * side[1]),
    ...q.map(r4)
  ];

  return {t: "pose", p: [r4(x), r4(height), r4(z)], q: q.map(r4), l: hand(-1), r: hand(1)};
};

// ---------------------------------------------------------------- moves
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const fetchBooks = async () => {
  const res = await fetch(`${origin}/h/${hostId}/api/books`, {headers: auth});
  if (!res.ok) {
    throw new Error(`GET api/books answered ${res.status}`);
  }
  const body = await res.json();

  return Array.isArray(body) ? body : body.books || [];
};

const moveMsg = (id, p, r, final) => ({t: "move", k: "book", id, p: p.map(r4), r: [r[0], r[1], r[2], "XYZ"], final});

const glide = async (id, from, to, r, ms) => {
  const steps = Math.max(1, Math.round(ms / 100));
  for (let i = 1; i <= steps && !stopping; i += 1) {
    const f = i / steps;
    send(moveMsg(id, from.map((v, k) => v + (to[k] - v) * f), r, false));
    await sleep(100);
  }
};

const restoreAll = async () => {
  for (const [id, o] of displaced) {
    send(moveMsg(id, o.p, o.r, true));
    log(`restore: final move of ${id} to its original position`);
  }
  if (displaced.size) {
    await sleep(800); // let the hub relay it to the host before we close
  }
  displaced.clear();
};

const moveLoop = async () => {
  let books;
  try {
    const who = await fetch(`${origin}/h/${hostId}/api/whoami`, {headers: auth});
    if (!who.ok || (await who.json()).write !== true) {
      log("--move-books needs a WRITER token (whoami says read-only): not moving anything");

      return;
    }
    books = (await fetchBooks()).filter((b) => b && /^[0-9a-f]{24}$/i.test(b._id || b.id || "")
      && Array.isArray(b.position) && Array.isArray(b.rotation) && b.rotation.length >= 3);
  } catch(err) {
    log("cannot list books:", err.message);

    return;
  }
  books = books.slice(0, moveBooks);
  if (!books.length) {
    log("no book with position and rotation to move");

    return;
  }
  log(`moving ${books.length} book(s), restoring each after`);
  let n = 0;
  while (!stopping) {
    const b = books[n % books.length];
    n += 1;
    const id = String(b._id || b.id);
    const p0 = b.position.slice(0, 3);
    const r0 = b.rotation.slice(0, 3);
    const p1 = [p0[0] + nudge, p0[1], p0[2] + nudge / 2];
    displaced.set(id, {p: p0, r: r0});
    log(`move: ${id} +${(nudge * 100).toFixed(0)} cm`);
    await glide(id, p0, p1, r0, 1500);
    send(moveMsg(id, p1, r0, true));
    await sleep(1500);
    await glide(id, p1, p0, r0, 1000);
    if (!stopping) {
      send(moveMsg(id, p0, r0, true));
      await sleep(500);
      displaced.delete(id);
      log(`move: ${id} back at its original position`);
    }
    await sleep(interval);
  }
};

// ---------------------------------------------------------------- incoming
let poseCounts = new Map();
const onMessage = (data) => {
  let m;
  try {
    m = JSON.parse(data);
  } catch(err) {
    return;
  }
  if (m.t === "roster") {
    myId = m.you || null;
    for (const v of m.visitors || []) {
      others.set(v.id, {name: v.name});
    }
    log(`roster: you=${m.you} visitors=${(m.visitors || []).map((v) => `${v.name}(${v.id})`).join(", ") || "none"}`);
  } else if (m.t === "join") {
    others.set(m.id, {name: m.name});
    log(`join: ${m.name} (${m.id})`);
  } else if (m.t === "leave") {
    others.delete(m.id);
    poseCounts.delete(m.id);
    log(`leave: ${m.id}`);
  } else if (m.t === "pose") {
    const c = poseCounts.get(m.id) || {n: 0, p: null};
    c.n += 1;
    c.p = m.p;
    poseCounts.set(m.id, c);
  } else if (m.t === "move") {
    log(`move from ${m.from}: ${m.k} ${m.id} p=${JSON.stringify(m.p)} ${m.final ? "FINAL" : "live"}`);
  } else if (m.t === "rejected") {
    log(`REJECTED: ${m.k} ${m.id} status ${m.status}`);
  } else if (m.t === "section") {
    log(`section ${m.action}: ${JSON.stringify(m.section)}`);
  } else {
    log("message:", JSON.stringify(m).slice(0, 200));
  }
};

// ---------------------------------------------------------------- main
const summary = setInterval(() => {
  if (opt.quiet) {
    poseCounts = new Map();

    return;
  }
  for (const [id, c] of poseCounts) {
    const who = (others.get(id) || {}).name || "?";
    log(`poses: ${who} (${id}) ${c.n}/s at ${c.p ? c.p.map((x) => x.toFixed(2)).join(",") : "-"}`);
  }
  poseCounts = new Map();
}, 1000);

let poseTimer = null;
let moving = false;
const connect = () => {
  // Node's WebSocket accepts a second argument {headers}: needed for Authorization and Origin
  ws = new WebSocket(wsUrl, {headers: {...auth, Origin: origin}});
  ws.addEventListener("open", () => {
    log(`connected to ${wsUrl}`);
    poseTimer = setInterval(() => send(poseAt((Date.now() - t0) / 1000)), 66);
    if (moveBooks > 0 && !moving) {
      moving = true;
      moveLoop().then(() => null, (err) => log("move loop:", err.message));
    }
  });
  ws.addEventListener("message", (e) => onMessage(typeof e.data === "string" ? e.data : String(e.data)));
  ws.addEventListener("error", (e) => log("socket error:", e.message || "failed"));
  ws.addEventListener("close", (e) => {
    clearInterval(poseTimer);
    log(`closed (${e.code})`);
    if (!stopping) {
      if (e.code === 1008) {
        process.exit(1);
      }
      setTimeout(connect, 2000);
    }
  });
};

const stop = async () => {
  if (stopping) {
    return;
  }
  stopping = true;
  clearInterval(summary);
  clearInterval(poseTimer);
  await sleep(150);
  await restoreAll();
  if (ws) {
    ws.close();
  }
  setTimeout(() => process.exit(0), 300);
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
if (opt.duration) {
  setTimeout(stop, Number(opt.duration) * 1000);
}
connect();
