// app.js
// server-side code

/* eslint-disable no-sync */
const liveServer = require("live-server");
const library = require("./library.js");
const clients = new Map(); // uid -> {ws, homedir}
const path = require("path");
const os = require('os');
const homedir = path.join(os.homedir(), "/");
const db = require('./db.js');

console.log({homedir});

const getUId = () => {
  const uid = Math.random().toString(16)
    .slice(2, 8);

  return uid;
};

/**
 * Websocket interaction
 */

// Send a string to a websocket; a closed or broken socket must not throw
const safeSend = (ws, data) => {
  try {
    ws.send(data);
  } catch(err) {
    console.log("send error:", err.message);
  }
};

const broadcast = (msg) => {
  console.log("broadcast message:", msg);
  for(const [uid, client] of clients) {
    console.log("broadcast to uid:", uid);
    safeSend(client.ws, msg);
  }
};

const MAX_MESSAGE_LENGTH = 1024 * 1024;
const FORBIDDEN_OPERATORS = ["$where", "$function", "$accumulator"];

const send = (uid, obj) => {
  const client = clients.get(uid);
  if (client) {
    safeSend(client.ws, JSON.stringify(obj));
  }
};

const isPlainObject = (x) => typeof x === "object" && x !== null && !Array.isArray(x);

// true if `x` contains an operator that runs server-side javascript
const hasForbiddenOperator = (x) => {
  if (Array.isArray(x)) {
    return x.some(hasForbiddenOperator);
  }
  if (isPlainObject(x)) {
    return Object.entries(x).some(([k, v]) => FORBIDDEN_OPERATORS.includes(k) || hasForbiddenOperator(v));
  }

  return false;
};

/**
 * Parse and check the arguments of a `db` message
 * @param {string} fn Name of the db function
 * @param {string} text JSON array of arguments
 * @returns {array} The arguments
 */
const parseDbArgs = (fn, text) => {
  const args = text ? JSON.parse(text) : [];
  if (!Array.isArray(args) || args.length > 3 || !args.every(isPlainObject)) {
    throw new Error("Arguments must be an array of objects");
  }
  if (hasForbiddenOperator(args)) {
    throw new Error("Forbidden operator");
  }
  if (["insert", "update", "remove"].includes(fn) && !isPlainObject(args[0])) {
    throw new Error(`${fn} needs an object as first argument`);
  }
  if (["update", "remove"].includes(fn) && Object.keys(args[0]).length === 0) {
    throw new Error(`${fn} needs a non-empty query`);
  }
  if (fn === "update" && !isPlainObject(args[1])) {
    throw new Error("update needs an update document");
  }

  return args;
};

// eslint-disable-next-line max-statements
const wsmessage = (uid, event) => {
  const msg = event.data;
  if (typeof msg !== "string" || msg.length > MAX_MESSAGE_LENGTH) {
    console.log("Ignoring invalid message");

    return;
  }
  const parts = msg.split(" ");
  const [key] = parts; // gets 1st element only

  console.log("received message:", key);

  switch(key) {
  case "echo":
    console.log("VR>", msg);
    break;
  case "greet":
    if (clients.has(uid)) {
      safeSend(clients.get(uid).ws, "Greetings for the day");
    }
    break;
  case "open":
    if (parts[1]) {
      broadcast(parts[1]);
    }
    break;
  case "info": {
    const field = parts[1];
    const value = parts.slice(2).join(" ");
    if ((field !== "url" && field !== "path") || !value) {
      console.log("Invalid info message");
      break;
    }
    const query = {[field]: field === "url" ? unescape(value) : value};
    db.findOne(query)
      .then((result) => {
        send(uid, {type: "info", data: result});
      })
      .catch((err) => {
        console.log("info error:", err.message);
      });
    break;
  }
  case "bookmark": {
    // bookmark <_id> <page> (page is a number, or an epub cfi without spaces)
    const [, _id, page] = parts;
    if (parts.length !== 3 || !/^[0-9a-f]{24}$/i.test(_id) || page.length > 500) {
      console.log("Invalid bookmark message");
      break;
    }
    console.log("Bookmark", _id, page);
    db.update({_id}, {$set: {bookmark: page}})
      .catch((err) => {
        console.log("bookmark error:", err.message);
      });
    break;
  }
  case "db": {
    // db <callbackId> <fn> <json array of arguments>
    const [, callbackId, fn, ...rest] = parts;
    const allowed = ["find", "findOne", "insert", "update", "remove"];
    if (!allowed.includes(fn)) {
      console.log("Unknown db function:", fn);
      break;
    }
    let args;
    try {
      args = parseDbArgs(fn, rest.join(" "));
    } catch (err) {
      console.log("Invalid db message:", err.message);
      send(uid, {type: "book", callbackId, error: err.message});
      break;
    }
    db[fn](...args)
      .then((content) => {
        send(uid, {type: "book", callbackId, content});
      })
      .catch((err) => {
        console.log("db error:", err.message);
        send(uid, {type: "book", callbackId, error: "Database error"});
      });
    break;
  }
  default:
    console.log("Unknown message", msg);
  }
};

// Listen on the loopback interface only, unless HOST is set explicitly
// (e.g. HOST=0.0.0.0 to reach the library from a headset)
const params = {
  host: process.env.HOST || "127.0.0.1",
  port: Number(process.env.PORT) || 8080,
  noBrowser: Boolean(process.env.NO_BROWSER),
  ignorePattern: /.*\.git.*/,
  wait: 500,
  cors: true,
  setws: (client) => {
    (function (ws, uid) {
      console.log("new user:", uid);
      clients.set(uid, { ws, homedir });
      ws.onmessage = (msg) => {
        try {
          wsmessage(uid, msg);
        } catch(err) {
          console.log("message error:", err.message);
        }
      };
      // live-server assigns ws.onopen and ws.onclose after calling setws, which
      // would replace ours: use listeners, which are not overwritten
      ws.on("close", () => {
        console.log(">> onclose", uid);
        clients.delete(uid);
      });
      ws.on("error", (e) => {
        console.log(">> onerror", uid, e && e.message);
        clients.delete(uid);
      });
      console.log("new websocket client added in app.js");
    }(client, getUId()));
  },
  middleware: [library],
  // plain http is only for local testing: http://localhost is a secure context for WebXR
  https: process.env.NO_HTTPS ? undefined : "./https.conf.js"
};
liveServer.start(params);

// Last resort only: log rejections nobody handled, instead of crashing silently
process.on("unhandledRejection", (reason) => {
  console.log("unhandledRejection:", reason && reason.stack ? reason.stack : reason);
});

console.log("rolling on own live-server");
