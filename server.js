// server.js
// server-side code
// The server: live-server + library middleware + websocket protocol.
// Used by app.js (browser/VR) and by library-desktop (Electron main process).

/* eslint-disable no-sync */
const liveServer = require("live-server");
const library = require("./library.js");
const clients = new Map(); // uid -> {ws, homedir}
const path = require("path");
const os = require('os');
const homedir = path.join(os.homedir(), "/");
const db = require('./db.js');
const layouts = require('./layouts.js');
const notes = require('./notes.js');
const relink = require('./relink.js');
const sections = require('./sections.js');
const {createHub} = require('./hub.js');
const invitations = require('./invitations.js');
const {startHost} = require('./host.js');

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
// Messages that change the database; a hub (HUB=1) refuses them, since it holds no books
const WRITE_MESSAGES = ["bookmark", "note", "section", "db"];
let hubMode = false;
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
  if (hubMode && WRITE_MESSAGES.includes(key)) {
    console.log("Ignoring message in hub mode:", key);

    return;
  }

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
    (field === "path" ? relink.findByPath(value) : db.findOne(query))
      .then(async (result) => {
        // the file moved: find the book again (in the background; the answer does not wait)
        if (result && result.fileBookmark && !hubMode) {
          relink.relinkBook(result).catch(() => {});
        }

        return result;
      })
      .then(async (result) => (result ? {...result, notes: await notes.forBook(result._id)} : result))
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
    if (parts.length !== 3) {
      console.log("Invalid bookmark message");
      break;
    }
    console.log("Bookmark", _id, page);
    notes.setBookmark(_id, page)
      .catch((err) => {
        console.log("bookmark error:", err.message);
      });
    break;
  }
  case "note": {
    // note <callbackId> <_id> <add|edit|remove> <json object>
    const [, callbackId, _id, op, ...body] = parts;
    let input;
    try {
      input = JSON.parse(body.join(" "));
    } catch(err) {
      send(uid, {type: "notes", callbackId, error: "Invalid note request"});
      break;
    }
    notes.run(_id, op, input)
      .then((content) => {
        send(uid, {type: "notes", callbackId, _id, notes: content});
      })
      .catch((err) => {
        console.log("note error:", err.message);
        send(uid, {type: "notes", callbackId, error: err.message});
      });
    break;
  }
  case "section": {
    // section <callbackId> <list|add|edit|remove> <json object>
    const [, callbackId, op, ...body] = parts;
    let input = {};
    try {
      input = JSON.parse(body.join(" ") || "{}");
    } catch(err) {
      send(uid, {type: "section", callbackId, error: "Invalid section request"});
      break;
    }
    // a change of the room's layout: the layout history may take a snapshot first (layouts.js)
    (op === "list" ? Promise.resolve() : layouts.beforeChange())
      .then(() => sections.run(op, input))
      .then((content) => {
        send(uid, {type: "section", callbackId, content});
      })
      .catch((err) => {
        console.log("section error:", err.message);
        send(uid, {type: "section", callbackId, error: err.message});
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
    // moving a book changes the room's layout: the layout history may take a snapshot first (layouts.js)
    const set = fn === "update" && args[1] && args[1].$set;
    (set && ("position" in set || "rotation" in set) ? layouts.beforeChange() : Promise.resolve())
      .then(() => db[fn](...args))
      .then((content) => (["find", "findOne"].includes(fn) ? notes.withCounts(content) : content))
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

let rejectionLoggerInstalled = false;

/**
 * Start the library server
 * @param {object} [options] Options
 * @param {string} [options.host] Address to bind to (default: HOST or 127.0.0.1)
 * @param {number} [options.port] Port (default: PORT or 8080)
 * @param {string} [options.root] Folder served as static files (default: the folder of this file)
 * @param {string} [options.https] Absolute path to a module exporting {cert, key}; falsy for plain http
 * @param {boolean|string} [options.open] Passed to live-server: false to not open a browser
 * @param {boolean} [options.noBrowser] Passed to live-server: do not open a browser
 * @returns {{server: object, close: function}} The http(s) server, and a function that stops it
 */
const startServer = (options = {}) => {
  // Listen on the loopback interface only, unless host/HOST is set explicitly
  // (e.g. HOST=0.0.0.0 to reach the library from a headset)
  // Hub mode (HUB=1): relay the read requests of visitors to the hosts that dial in.
  // Host mode (HUB_URL=...): dial out to a hub and answer its requests. Both are off by default.
  hubMode = options.hub !== undefined ? Boolean(options.hub) : process.env.HUB === "1";
  library.setHubMode(hubMode);
  const hub = hubMode ? createHub({trustProxy: process.env.HUB_TRUST_PROXY === "1"}) : null;
  // an explicit `hubUrl` (even undefined: the desktop app checked the value and dropped it) wins over the environment
  const hubUrl = "hubUrl" in options ? options.hubUrl : process.env.HUB_URL;
  const params = {
    host: options.host || process.env.HOST || "127.0.0.1",
    port: options.port || Number(process.env.PORT) || 8080,
    root: options.root || __dirname,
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
        console.log("new websocket client added in server.js");
      }(client, getUId()));
    },
    middleware: hub ? [hub.middleware, library] : [library],
    https: options.https ? path.resolve(options.https) : undefined
  };
  if (options.open !== undefined) {
    params.open = options.open;
  }
  if (options.noBrowser !== undefined) {
    params.noBrowser = options.noBrowser;
  }
  const server = liveServer.start(params);

  if (hub) {
    // live-server turns every upgrade into a client websocket: let the hub take `/_host` first
    const inherited = server.listeners("upgrade");
    server.removeAllListeners("upgrade");
    server.on("upgrade", (request, socket, head) => {
      if (!hub.handleUpgrade(request, socket, head)) {
        for (const listener of inherited) {
          listener.call(server, request, socket, head);
        }
      }
    });
  }
  let host = null;
  if (hubUrl) {
    // a broken host setup (bad address, unreadable key) must not take the local library down with it
    try {
      host = startHost({hubUrl});
      invitations.setSharing(() => ({hubUrl, hostId: host.hostId, connected: host.connected}));
    } catch(err) {
      console.log(`host: not connecting to the hub (${err.message})`);
    }
  }

  // Last resort only: log rejections nobody handled, instead of crashing silently.
  // Installed here (once) and not in app.js so that the desktop app gets it too.
  if (!rejectionLoggerInstalled) {
    rejectionLoggerInstalled = true;
    process.on("unhandledRejection", (reason) => {
      console.log("unhandledRejection:", reason && reason.stack ? reason.stack : reason);
    });
  }

  return {
    server,
    hub,
    host,
    close: () => {
      if (host) {
        host.stop();
      }
      if (hub) {
        hub.close();
      }
      liveServer.shutdown();
    }
  };
};

module.exports = {startServer};
