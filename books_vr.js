// books_vr.js
// client-side code

/* globals cameraRig, Hosts */

/*
Implements:
init
getIntersection
intersectionStart
intersectionEnd

Called from:
initThree
handleRightHandSqueezeStart
handleRightHandSqueezeEnd
rightHandSelectStartFunctions
*/

import {
  CanvasTexture, DoubleSide, Group, Matrix4, Mesh,
  MeshBasicMaterial, PlaneBufferGeometry,
  Raycaster, BoxBufferGeometry, Vector3, TextureLoader, Texture, ImageLoader, LinearFilter, BackSide, Quaternion, Euler
} from './node_modules/three/build/three.module.js';

const loader = new TextureLoader();
const imageLoader = new ImageLoader();
// loader.crossOrigin = '';
console.log(loader.crossOrigin);

export let booksGroup;
let initialized = false;
const tempVector3 = new Vector3();
const tempMatrix = new Matrix4();
const raycaster = new Raycaster();
export let selectedBook = null;

let ws = null;
const callStack = {};

const randomString = () => Math.random().toString(16)
  .slice(2);

// Hub mode: the room is a read-only view of a remote host (see hosts.js). There is no local websocket,
// books come from the relay, and nothing is written.
export const isHub = typeof Hosts !== "undefined" && Hosts.isHub;
// `readOnly` is fixed for the page: the library is read through the hub, there is no direct database access.
// Whether THIS visitor may still change the room (move books, edit sections) is dynamic: see `canWrite`.
export const readOnly = isHub;

// Hub mode: the host saves the moves and section changes of a visitor that may write, and the hub shows them to the others
// (see "Shared changes" below). A visitor may write when its token has `write`, or while the host switch `guestWrite` is on;
// the owner flips that switch. All three change at runtime (the owner flips it, the host tells everybody), so they are read
// through functions and listeners, never copied. Known after `init`.
let roomWrite = false;
let isOwner = false;
let guestSwitch = null; // null until the host has said
const writeListeners = new Set();
export const canWrite = () => roomWrite;
export const owner = () => isOwner;
export const guestWrite = () => guestSwitch;
// fn() is called whenever canWrite(), owner() or guestWrite() may have changed
export const onWriteChange = (fn) => writeListeners.add(fn);
// The owner asks the host to turn "guests may edit" on or off (the hub ignores anybody else). Nothing changes here until the
// host's answer comes back as a broadcast. Returns false when the channel is down.
export const requestGuestWrite = (value) => isHub && owner() && Hosts.events.setGuestWrite(value);
const setWriteState = (write, ownerNow, guest) => {
  const changed = roomWrite !== write || isOwner !== ownerNow || guestSwitch !== guest;
  roomWrite = write;
  isOwner = ownerNow;
  guestSwitch = guest;
  if (changed) {
    writeListeners.forEach((fn) => fn());
  }
};

// A request on the local websocket. It fails at once when the socket is not open (a closed socket drops what it is
// given without an error) and after CALL_TIMEOUT_MS without an answer, so that nothing waits forever.
const CALL_TIMEOUT_MS = 30000;
const wsCall = (callbackId, text, resolve, reject) => {
  if (!ws || ws.readyState !== 1) {
    reject(new Error("No connection to the server"));

    return;
  }
  const timer = setTimeout(() => {
    if (callStack[callbackId]) {
      delete callStack[callbackId];
      reject(new Error("No answer from the server"));
    }
  }, CALL_TIMEOUT_MS);
  callStack[callbackId] = {
    resolve: (value) => {
      clearTimeout(timer);
      resolve(value);
    },
    reject: (err) => {
      clearTimeout(timer);
      reject(err);
    }
  };
  ws.send(text);
};

const dbCall = (fn, args) => new Promise((resolve, reject) => {
  if (readOnly) {
    reject(new Error("This library is read-only here"));

    return;
  }
  const callbackId = randomString();
  wsCall(callbackId, `db ${callbackId} ${fn} ${JSON.stringify(args)}`, resolve, reject);
});

// section headers (see sections_vr.js): same round trip, other message
const hubJSON = async (url) => {
  const res = await Hosts.apiFetch(url.replace(`${Hosts.base}/`, ""));
  if (!res.ok) {
    throw new Error(Hosts.explain(res.status).join(": "));
  }

  return res.json();
};

export const sectionCall = (op, input = {}) => new Promise((resolve, reject) => {
  if (readOnly) {
    if (op === "list") {
      hubJSON(Hosts.urls.sections()).then(resolve, reject);
    } else if (canWrite()) {
      // a writer on the hub: the host saves it, the hub tells the others (POST api/section)
      Hosts.post("api/section", {action: op, ...input})
        .then(async (res) => {
          const body = await res.json().catch(() => ({}));
          if (!res.ok) {
            throw new Error(body.error || Hosts.explain(res.status).join(": "));
          }

          return body.section;
        })
        .then(resolve, reject);
    } else {
      reject(new Error("This library is read-only here"));
    }

    return;
  }
  const callbackId = randomString();
  wsCall(callbackId, `section ${callbackId} ${op} ${JSON.stringify(input)}`, resolve, reject);
});

// Whether the server answers (the hub in hub mode): the toolbox shows it
let localUp = false;
let heard = 0; // when the local server last said something
const connectionListeners = new Set();
export const connected = () => (isHub ? Boolean(Hosts.events.connected) : localUp);
export const onConnectionChange = (fn) => {
  connectionListeners.add(fn);

  return () => connectionListeners.delete(fn);
};
const connectionChanged = () => connectionListeners.forEach((fn) => fn(connected()));

// the server's answer to "greet", which is what we ping it with
const GREETING = "Greetings for the day";

const websocketMessage = (msg) => {
  heard = Date.now();
  if(msg.data === GREETING) {
    return;
  }
  console.log({msg});
  if(msg.data === "connected" || msg.data === "reload") {
    return;
  }

  const data = JSON.parse(msg.data);
  if (data.type !== "book" && data.type !== "section") {
    return;
  }
  const {content, callbackId, error} = data;
  const pending = callStack[callbackId];
  if (!pending) {
    return;
  }
  delete callStack[callbackId];
  if (error) {
    pending.reject(new Error(error));
  } else {
    pending.resolve(content);
  }
};

export const getWS = () => ws;

export const setWS = (newWS) => {
  ws = newWS;
  ws.onmessage = websocketMessage;
};

export const add = (bm) => dbCall("insert", [bm]);

export const remove = (id) => dbCall("remove", [{_id: id}]);

export const findById = (id) => dbCall("findOne", [{_id: id}]);

// Only the given fields are written ($set): the rest of the record (bookmark, cover, ...) is left alone
export const updateDB = (id, data) => dbCall("update", [{_id: id}, {$set: data}]);

export const books = () => (readOnly ? hubJSON(Hosts.urls.books()) : dbCall("find", []));

// A short message on the page (visible outside an immersive session)
export const notice = (text, href) => {
  console.warn(text, href || "");
  const el = document.createElement("div");
  el.style.cssText = "position:fixed;left:50%;top:1rem;transform:translateX(-50%);z-index:10;padding:.6rem 1rem;background:#0e1628;color:#fff;border:2px solid #ffd34e;border-radius:.5rem;font:16px sans-serif";
  el.textContent = `${text} `;
  if (href) {
    const a = document.createElement("a");
    a.href = href;
    a.target = "_blank";
    a.textContent = "Open the book";
    a.style.color = "#ffd34e";
    el.appendChild(a);
  }
  document.body.appendChild(el);
  setTimeout(() => el.remove(), 15000);
};

export const openBook = ({id, title, path, url}) => {
  console.log("open book:", title);
  if (readOnly) {
    // tell a reader page of this visitor (e.g. a tablet) to open it; else try a new window here
    Hosts.events.connect();
    Hosts.events.send({t: "open", bookId: id}).then((delivered) => {
      if (delivered > 0) {
        return;
      }
      // nobody is listening; a browser may refuse a new window from an immersive session
      const viewer = Hosts.urls.viewer(id);
      const win = window.open(viewer, "_blank");
      notice(win ? "No reader is open on a tablet: opened here." : "No reader is open on a tablet, and the browser did not open the book.", win ? undefined : viewer);
    });

    return;
  }
  const obj = {type: "open"};
  if(typeof path !== "undefined") {
    obj.path = escape(path);
  }
  if(typeof url !== "undefined") {
    obj.url = escape(url);
  }
  ws.send(`open ${JSON.stringify(obj)}`);
};
window.openBook = openBook;

const _bookCoverCanvas = (text, backgroundColor) => {
  const txtcanvas = document.createElement("canvas");
  txtcanvas.width = 300;
  txtcanvas.height = 400;
  const ctx = txtcanvas.getContext("2d");

  ctx.fillStyle = backgroundColor;
  ctx.fillRect(0, 0, txtcanvas.width, txtcanvas.height);

  ctx.fillStyle = "rgba(255,255,255,1)";
  ctx.font = "30px sans-serif";
  ctx.textAlign = "left";
  ctx.textBaseline = "middle";
  const {width} = ctx.measureText(text);
  const nLines = Math.ceil(width/300);
  const lineLength = Math.ceil(text.length/nLines);
  for(let i=0;i<nLines;i++) {
    ctx.fillText(text.slice(i*lineLength, (i+1)*lineLength).trim(), 5, 40+40*i);
  }

  return new CanvasTexture(txtcanvas);
};

// The covers are kept on the device (Cache storage, some tens of MB), so that only new or changed ones are downloaded at
// startup. `version` changes with the cover (cover.fetched). Without it, or without Cache storage (plain http on the local
// network), the cover is loaded as any image.
const COVER_CACHE = "covers-v1";
const keptCover = async (id, url, version) => {
  const cache = await window.caches.open(COVER_CACHE);
  const name = `${location.origin}/kept-cover/${id}`;
  const kept = await cache.match(`${name}?v=${version}`);
  if (kept) {
    return kept.blob();
  }
  // no-store: the browser's own cache may still hold the previous cover
  const res = await fetch(url, {cache: "no-store"});
  if (!res.ok || !String(res.headers.get("content-type")).startsWith("image/")) {
    throw new Error(`No cover (${res.status})`);
  }
  const blob = await res.clone().blob();
  // a full or broken store must not lose the cover we just got
  await cache.delete(name, {ignoreSearch: true})
    .then(() => cache.put(`${name}?v=${version}`, res))
    .catch((err) => console.warn("Could not keep the cover:", err.message));

  return blob;
};

const coverTexture = (id, url, version, onError) => {
  if (!version || !window.caches) {
    return loader.load(url, undefined, undefined, onError);
  }
  const map = new Texture();
  keptCover(id, url, version).then((blob) => {
    const src = URL.createObjectURL(blob);
    imageLoader.load(src, (image) => {
      URL.revokeObjectURL(src);
      map.image = image;
      map.needsUpdate = true;
    }, undefined, () => {
      URL.revokeObjectURL(src);
      onError();
    });
  })
    .catch(onError);

  return map;
};

// A book without a title is named after its file
const bookName = ({title, path, url}) => {
  if (title) {
    return title;
  }
  let file = (path || url || "").split(/[?#]/)[0].split("/").pop();
  try {
    file = decodeURIComponent(file);
  } catch(err) {
    // not percent-encoded: keep the name as it is
  }

  return file.replace(/\.[a-z0-9]+$/i, "") || "Untitled";
};

export const displayBook = ({id, path, url, title, thumbnail, cover, hasCover, coverV, position, rotation, color}) => {
  title = bookName({title, path, url});
  const geometry = new BoxBufferGeometry(0.15, 0.2, 0.05);
  color = "#" + (Math.random() * 0xfffff * 1e6).toString(16).slice(0, 6);

  let material;
  // ?covers=off in the address shows the generated covers only (to tell if the cover images are a problem)
  const coversOff = new URLSearchParams(location.search).get("covers") === "off";
  if (!coversOff && (readOnly ? (hasCover || cover) : (cover || thumbnail))) {
    const key = path ? `path=${escape(path)}` : `url=${escape(url)}`;
    // hub mode: the cover comes through the relay (session cookie), never the thumbnail proxy
    const imgUrl = readOnly ? `${location.origin}${Hosts.urls.cover(id)}` : cover
      ? `${location.origin}/?mode=cover&${key}`
      : `${location.href}?mode=image&path=${escape(thumbnail)}`;
    // no mipmaps: a book is a small thing on screen, and 176 mipmapped images are a lot of GPU memory
    // (the image proxy of a thumbnail has no version: not kept)
    const version = readOnly ? coverV : cover && cover.fetched;
    const map = coverTexture(id, imgUrl, version, () => {
      // a cover that cannot be loaded (busy server, missing file) must not leave the book blank: draw the generated cover
      if (material) {
        material.map = _bookCoverCanvas(title, color);
        material.needsUpdate = true;
      }
    });
    map.generateMipmaps = false;
    map.minFilter = LinearFilter;
    material = new MeshBasicMaterial({
      map,
      color: "#ffffff"
    });
  } else {
    // material = new MeshBasicMaterial({color});
    material = new MeshBasicMaterial({
      map: _bookCoverCanvas(title, color),
      opacity: 1,
      side: DoubleSide
    })

  }

  const mesh = new Mesh(geometry, material);
  try {
    if (!position || typeof position === "undefined") {
      position = [8*(Math.random() - 0.5), 1 + Math.random(), 1 + 4*Math.random()]
    }
    mesh.position.set(...position);
  } catch(err) {
    console.log(err);
  }
  if(rotation) {
    mesh.rotation.set(...rotation);
  }
  mesh.userData.name = title;
  mesh.userData.path = path;
  mesh.userData.url = url;
  mesh.userData.color = color;
  mesh.userData.id = id;
  booksGroup.add(mesh);
};

const addBooks = async (scene) => {
  let arr = [];
  try {
    arr = await books();
  } catch(err) {
    // show an empty library rather than leaving the scene half built
    console.error("Could not load the books:", err.message);
  }
  booksGroup = new Group();
  window.booksGroup = booksGroup;
  for (const {_id: id, path, url, title, thumbnail, cover, hasCover, coverV, position, rotation, color} of arr) {
    // one book that cannot be drawn must not hide the others
    try {
      displayBook({id, path, url, title, thumbnail, cover, hasCover, coverV, position, rotation, color});
    } catch(err) {
      console.error("Could not show the book", path || url, err);
    }
  }
  scene.add(booksGroup);
  sceneRef = scene;

  initialized = true;
};

const liveServerSocket = async () => {
  const delay = 1000;
  const timeout = 10000;
  const now = new Date();
  ws = await new Promise((resolve, reject) => {
    const check = () => {
      if(new Date() - now > timeout) {
        reject(new Error("timeout"));
      }

      if(typeof window.LiveServerWebsocket !== "undefined") {
        resolve(window.LiveServerWebsocket);
      }
      setTimeout(check, delay);
    };
    check();
  });

  return ws;
};

// Local mode: the socket that live-server's script opens is never reopened, so from here on we look after it. A link that
// died without a word leaves it looking open: the server is pinged, and a socket that stays silent is given up.
const HEARTBEAT_MS = 10000;
const SILENT_MS = 25000;
const CONNECT_MS = 10000;
const MAX_RECONNECT_MS = 10000;

const keepConnected = (first) => {
  const {url} = first;
  let delay = 1000;

  const reconnect = () => {
    setTimeout(() => {
      const socket = new WebSocket(url);
      let dead = false;
      let beat = null;
      let connecting = null;
      const drop = () => {
        if (dead) {
          return;
        }
        dead = true;
        clearTimeout(connecting);
        clearInterval(beat);
        socket.close();
        reconnect();
      };
      connecting = setTimeout(drop, CONNECT_MS);
      socket.addEventListener("close", drop);
      socket.addEventListener("open", () => {
        if (!dead) {
          dead = true; // from here on `watch` looks after it
          clearTimeout(connecting);
          // eslint-disable-next-line no-use-before-define
          watch(socket);
        }
      });
    }, delay);
    delay = Math.min(delay * 2, MAX_RECONNECT_MS);
  };

  const watch = (socket) => {
    let lost = false;
    let beat = null;
    const lose = () => {
      if (lost) {
        return;
      }
      lost = true;
      clearInterval(beat);
      socket.onmessage = null;
      socket.close();
      localUp = false;
      // nothing will answer these any more
      for (const [id, call] of Object.entries(callStack)) {
        delete callStack[id];
        call.reject(new Error("No connection to the server"));
      }
      connectionChanged();
      reconnect();
    };
    setWS(socket);
    delay = 1000;
    heard = Date.now();
    localUp = true;
    socket.addEventListener("close", lose);
    beat = setInterval(() => {
      if (socket.readyState !== 1 || Date.now() - heard > SILENT_MS) {
        lose();
      } else {
        socket.send("greet");
      }
    }, HEARTBEAT_MS);
    connectionChanged();
  };

  watch(first);
};

export const getIntersection = (controller) => {
  if(initialized === false) {
    return {distance: Infinity};
  }

  // set raycaster from controller
  tempMatrix.identity().extractRotation( controller.matrixWorld );
  raycaster.ray.origin.setFromMatrixPosition( controller.matrixWorld );
  raycaster.ray.direction.set( 0, 0, -1 ).applyMatrix4( tempMatrix );

  // test against books
  // only the books themselves: the name label floating above a book is a mesh inside the group too,
  // and selecting it broke the selection (and with it the render loop)
  const intersection = raycaster.intersectObject(booksGroup, true).filter((hit) => hit.object.name !== "plane");
  if(intersection.length && intersection[0].distance > 0) {
    return intersection[0];
  }

  return {distance: Infinity};
};

/*
The hovered book: a pulsing halo around it, and its name on a label that always faces the user and
keeps the same apparent size whatever the distance (so the title can always be read).
Both are created once and reused. They are never hit by the laser (raycast is disabled).
*/

const LABEL_ASPECT = 4; // width / height of the label
const LABEL_ANGULAR_WIDTH = 0.5; // radians: how wide the label looks to the user
const HALO_COLOR = 0xffd34e;

let sceneRef = null;
let label = null;
let halo = null;
const labelWorld = new Vector3();
const bookWorld = new Vector3();
const cameraWorld = new Vector3();
const headQuaternion = new Quaternion();

// the title on two lines at most, as large as fits
const _labelCanvas = (text, canvas) => {
  const ctx = canvas.getContext("2d");
  const {width, height} = canvas;
  const pad = 36;
  ctx.clearRect(0, 0, width, height);

  const wrap = (size) => {
    ctx.font = `600 ${size}px sans-serif`;
    const lines = [];
    let line = "";
    for (const word of String(text).split(/\s+/)) {
      const test = line ? `${line} ${word}` : word;
      if (line && ctx.measureText(test).width > width - 2 * pad) {
        lines.push(line);
        line = word;
      } else {
        line = test;
      }
    }
    lines.push(line);

    return lines;
  };
  let size = 104;
  let lines = wrap(size);
  while ((lines.length > 2 || lines.length * size * 1.15 > height - 2 * pad) && size > 34) {
    size -= 6;
    lines = wrap(size);
  }
  if (lines.length > 2) {
    // still too long: keep two lines and end with an ellipsis
    lines = [lines[0], `${lines.slice(1).join(" ").slice(0, 60)}…`];
  }

  // a dark rounded plate, so the text reads against any background
  ctx.fillStyle = "rgba(14, 22, 40, 0.88)";
  ctx.beginPath();
  if (ctx.roundRect) {
    ctx.roundRect(4, 4, width - 8, height - 8, 40);
  } else {
    ctx.rect(4, 4, width - 8, height - 8);
  }
  ctx.fill();
  ctx.lineWidth = 6;
  ctx.strokeStyle = "rgba(255, 211, 78, 0.95)";
  ctx.stroke();

  ctx.fillStyle = "#ffffff";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  const lineHeight = size * 1.15;
  const top = height / 2 - ((lines.length - 1) * lineHeight) / 2;
  lines.forEach((l, i) => ctx.fillText(l, width / 2, top + i * lineHeight));
};

const _ensureLabel = () => {
  if (label) {
    return label;
  }
  const canvas = document.createElement("canvas");
  canvas.width = 1024;
  canvas.height = 1024 / LABEL_ASPECT;
  const texture = new CanvasTexture(canvas);
  label = new Mesh(
    new PlaneBufferGeometry(1, 1 / LABEL_ASPECT),
    new MeshBasicMaterial({map: texture, transparent: true, depthTest: false, depthWrite: false, side: DoubleSide})
  );
  label.name = "plane";
  label.renderOrder = 1000;
  label.visible = false;
  label.raycast = () => {};
  label.onBeforeRender = placeLabel;
  label.frustumCulled = false;
  label.userData.canvas = canvas;
  label.userData.texture = texture;
  sceneRef.add(label);

  return label;
};

const _ensureHalo = () => {
  if (halo) {
    return halo;
  }
  halo = new Mesh(
    new BoxBufferGeometry(0.15, 0.2, 0.05),
    new MeshBasicMaterial({color: HALO_COLOR, side: BackSide, transparent: true, opacity: 0.85})
  );
  halo.name = "halo";
  halo.scale.set(1.14, 1.11, 1.9);
  halo.raycast = () => {};

  return halo;
};

// a section header is a flat sign: its halo is a plane just behind it, and it needs no label
const sectionHaloMaterial = new MeshBasicMaterial({color: HALO_COLOR, side: DoubleSide, transparent: true, opacity: 0.85});
let sectionHalo = null;
const _sectionHalo = (sign) => {
  const [w, h] = sign.userData.size;
  if (!sectionHalo) {
    sectionHalo = new Mesh(new PlaneBufferGeometry(1, 1), sectionHaloMaterial);
    sectionHalo.name = "halo";
    sectionHalo.raycast = () => {};
  }
  sectionHalo.geometry.dispose();
  sectionHalo.geometry = new PlaneBufferGeometry(w + 0.05, h + 0.05);
  sectionHalo.position.z = -0.004;

  return sectionHalo;
};

const addSelectedBookName = () => {
  if (selectedBook.userData.kind === "section") {
    if (label) {
      label.visible = false;
    }
    selectedBook.add(_sectionHalo(selectedBook));

    return;
  }
  const l = _ensureLabel();
  _labelCanvas(selectedBook.userData.name, l.userData.canvas);
  l.userData.texture.needsUpdate = true;
  l.visible = true;
  selectedBook.add(_ensureHalo());
};

const removeSelectedBookName = () => {
  if (label) {
    label.visible = false;
  }
  if (halo && halo.parent) {
    halo.parent.remove(halo);
  }
  if (sectionHalo && sectionHalo.parent) {
    sectionHalo.parent.remove(sectionHalo);
  }
};

// Placed while drawing, with the camera that is drawing: in WebXR that is the eye's own camera,
// whose pose includes the rig's moves and turns (the head camera object only follows it a frame late)
const placeLabel = (renderer, scene, camera) => {
  if (selectedBook === null || !label.visible) {
    return;
  }
  camera.matrixWorld.decompose(cameraWorld, headQuaternion, labelWorld);
  selectedBook.getWorldPosition(bookWorld);

  const distance = Math.max(cameraWorld.distanceTo(bookWorld), 0.3);
  const width = distance * LABEL_ANGULAR_WIDTH;
  const height = width / LABEL_ASPECT;
  label.scale.set(width, width, 1);
  label.position.copy(bookWorld);
  label.position.y += 0.14 + height / 2;
  label.quaternion.copy(headQuaternion);
  label.updateMatrix();
  label.matrixWorld.copy(label.matrix);
};

/*
Shared changes (hub mode, writer token only). While this visitor carries objects, their pose goes to the hub
about 10 times a second (live, not saved) and once more on release (final: the host saves it, then the hub
shows it to the others). Moves of other writers arrive here and are applied with a 100 ms interpolation,
except for an object this visitor is carrying. Last writer wins. A visitor without `write` never sends.
*/

const LIVE_MS = 100;
const SMOOTH_MS = 100;
const HELD_MS = 1500; // an object somebody else carries is tinted until its updates stop for this long
const HELD_TINT = 0xfff0b0;
// The hub accepts 200 move messages a second from a visitor and closes the socket of one that keeps sending more
// (hub.js, moveRate). Carrying everything (Select all) used to send 50 objects 10 times a second: the socket was
// closed, the final moves were lost and the reconnection reloaded the room under the carried objects.
const MAX_LIVE = 8; // objects whose live pose is sent (80 messages a second); the others are only sent on release
const FINAL_MS = 15; // one final move every 15 ms (about 65 a second), well under the hub's limit
const RETRY_MS = 1000; // the connection is down: try again, the moves wait in the queue
const carried = new Set(); // objects this visitor is carrying
const incoming = new Map(); // object -> {p0, q0, p1, q1, r1, t0}
const finals = [];
let lastLive = 0;
let drainTimer = null;
const tPos = new Vector3();
const tQuat = new Quaternion();
const tScale = new Vector3();
const tEuler = new Euler();
const tMatrix = new Matrix4();
const r4 = (x) => Math.round(x * 10000) / 10000 + 0;

const kindOf = (obj) => (obj.userData.kind === "section" ? "section" : "book");

// (also an object being carried: it is then in a carrier group or on the controller, not in the books group)
const objectOf = (k, id) => {
  let found;
  if (booksGroup) {
    booksGroup.traverse((o) => {
      if (!found && o.userData.id === id && kindOf(o) === k) {
        found = o;
      }
    });
  }

  return found || [...carried].find((o) => o.userData.id === id && kindOf(o) === k);
};

// the move message of an object: pose relative to the books group, rotation as the local code saves it
const moveMessage = (obj, final) => {
  let p = obj.position;
  let e = obj.rotation;
  if (obj.parent !== booksGroup) {
    // being carried: it is a child of the controller or of a carrier
    obj.updateWorldMatrix(true, false);
    booksGroup.updateWorldMatrix(true, false);
    tMatrix.copy(booksGroup.matrixWorld).invert()
      .multiply(obj.matrixWorld)
      .decompose(tPos, tQuat, tScale);
    p = tPos;
    e = tEuler.setFromQuaternion(tQuat, "XYZ");
  }
  const k = kindOf(obj);
  const r = [r4(e.x), r4(e.y), r4(e.z)];
  if (k === "book") {
    r.push("XYZ");
  }

  return {t: "move", k, id: obj.userData.id, p: [r4(p.x), r4(p.y), r4(p.z)], r, final};
};

/*
Every move is checked until it is saved. A final move stays in `unsaved` until the hub says the host saved it
({t:"saved"}); a refused one ({t:"rejected"}) is sent again; one without an answer after ACK_TIMEOUT_MS (an older hub,
or the host went away while the hub was saving) is compared with what the host has, and sent again if it differs.
The toolbox shows how many moves are not saved yet (onSaveChange / saveState).
*/
const ACK_TIMEOUT_MS = 60000; // the hub saves one move at a time through the host: a big carry can take a while
const CHECK_MS = 5000;
const MAX_TRIES = 8; // retries wait 1, 2, 4 ... 128 s: about 4 minutes in all (the host may be asleep a while)
const unsaved = new Map(); // "k:id" -> {obj, msg, sentAt, tries}
const saveListeners = new Set();
let failedSaves = 0;
let localPending = 0; // local mode: database writes not answered yet
let checkTimer = null;
const keyOf = (m) => `${m.k}:${m.id}`;
const saveChanged = () => saveListeners.forEach((fn) => fn());
export const onSaveChange = (fn) => {
  saveListeners.add(fn);

  return () => saveListeners.delete(fn);
};
// {pending, failed}: moves not saved yet, moves given up after MAX_TRIES
export const saveState = () => ({pending: unsaved.size + localPending, failed: failedSaves});
// a move of this object is still on its way (sections_vr.js must not put it back to the saved place meanwhile)
export const isUnsaved = (k, id) => unsaved.has(`${k}:${id}`);
// an object that was removed (by somebody else) while it was carried: nothing to save any more
export const forget = (obj) => {
  carried.delete(obj);
  incoming.delete(obj);
  const key = `${kindOf(obj)}:${obj.userData.id}`;
  const entry = unsaved.get(key);
  if (entry && entry.obj === obj) {
    clearTimeout(entry.retryTimer);
    unsaved.delete(key);
    saveChanged();
  }
};

const enqueue = (msg) => {
  // a newer final move of the same object (an undo, a second move) replaces the one still waiting
  const queued = finals.findIndex((m) => keyOf(m) === keyOf(msg));
  if (queued >= 0) {
    finals[queued] = msg;
  } else {
    finals.push(msg);
  }
  if (!drainTimer) {
    // eslint-disable-next-line no-use-before-define
    drainTimer = setTimeout(drainFinals, 0);
  }
};

const resend = (key) => {
  const entry = unsaved.get(key);
  if (!entry) {
    return;
  }
  if (carried.has(entry.obj)) {
    return; // carried again: its next release sends it
  }
  clearTimeout(entry.retryTimer);
  entry.retryTimer = null;
  entry.tries += 1;
  if (entry.tries > MAX_TRIES) {
    console.error("The move could not be saved:", key);
    unsaved.delete(key);
    failedSaves += 1;
    saveChanged();

    return;
  }
  entry.msg = moveMessage(entry.obj, true);
  entry.sentAt = 0;
  enqueue(entry.msg);
};

const near = (a, b, n) => Array.isArray(a) && Array.isArray(b) && a.slice(0, n).every((x, i) => Math.abs(x - b[i]) < 0.002);

// moves sent long ago without an answer: compare with what the host has
const checkUnsaved = async () => {
  checkTimer = null;
  const now = performance.now();
  const late = [...unsaved.entries()].filter(([, e]) => e.sentAt && now - e.sentAt > ACK_TIMEOUT_MS);
  if (late.length) {
    try {
      const [books, signs] = await Promise.all([hubJSON(Hosts.urls.books()), hubJSON(Hosts.urls.sections())]);
      const saved = new Map([
        ...books.map((b) => [`book:${b._id}`, b]),
        ...signs.map((x) => [`section:${x.id}`, x])
      ]);
      for (const [key, entry] of late) {
        if (unsaved.get(key) !== entry || !entry.sentAt) {
          continue; // changed meanwhile
        }
        const doc = saved.get(key);
        if (doc && near(doc.position, entry.msg.p, 3) && near(doc.rotation, entry.msg.r, 3)) {
          unsaved.delete(key);
        } else {
          resend(key);
        }
      }
      saveChanged();
    } catch(err) {
      // no connection: checked again later
    }
  }
  if (unsaved.size) {
    checkTimer = setTimeout(checkUnsaved, CHECK_MS);
  }
};

const track = (msg, obj) => {
  const key = keyOf(msg);
  const entry = unsaved.get(key);
  unsaved.set(key, {obj, msg, sentAt: 0, tries: entry ? entry.tries : 0});
  if (!checkTimer) {
    checkTimer = setTimeout(checkUnsaved, CHECK_MS);
  }
  saveChanged();
};

// local mode: a database write; tried again (up to MAX_TRIES) if it fails
export const trackLocal = (write, tries = 1) => {
  localPending += 1;
  saveChanged();
  write()
    .catch((err) => {
      if (!connected()) {
        return new Promise((resolve) => {
          const off = onConnectionChange((up) => {
            if (up) {
              off();
              trackLocal(write, tries);
              resolve();
            }
          });
        });
      }
      if (tries >= MAX_TRIES) {
        console.error("Could not save the position:", err.message);
        failedSaves += 1;

        return null;
      }

      return new Promise((resolve) => {
        setTimeout(() => {
          trackLocal(write, tries + 1);
          resolve();
        }, 1000 * tries);
      });
    })
    .finally(() => {
      localPending -= 1;
      saveChanged();
    });
};

// leaving the page (or the immersive session) with moves not saved yet: warn
if (typeof window !== "undefined") {
  window.addEventListener("beforeunload", (e) => {
    if (saveState().pending > 0) {
      e.preventDefault();
      e.returnValue = "";
    }
  });
}

const drainFinals = () => {
  drainTimer = null;
  const msg = finals[0];
  if (!msg) {
    return;
  }
  if (Hosts.events.sendPresence(msg)) {
    finals.shift();
    const entry = unsaved.get(keyOf(msg));
    if (entry) {
      entry.sentAt = performance.now();
    }
  } else {
    // keep it: it is sent when the connection is back
    console.warn("No connection to the hub: the moves wait to be sent", finals.length);
    drainTimer = setTimeout(drainFinals, RETRY_MS);

    return;
  }
  if (finals.length) {
    drainTimer = setTimeout(drainFinals, FINAL_MS);
  }
};

// Squeeze start: these objects are ours until release
export const carryStart = (objects) => {
  if (!canWrite()) {
    return;
  }
  for (const obj of objects) {
    carried.add(obj);
    incoming.delete(obj);
  }
  lastLive = 0;
};

// Release (after the object is back in the books group): the position to save and to show to the others
export const shareFinal = (obj) => {
  carried.delete(obj);
  if (!canWrite() || !obj.userData.id) {
    return;
  }
  const msg = moveMessage(obj, true);
  track(msg, obj);
  enqueue(msg);
};

const onShared = (m) => {
  if (m.t === "saved" || m.t === "rejected") {
    const key = keyOf(m);
    const entry = unsaved.get(key);
    // only the answer to the move last sent: a newer one of the same object may be waiting
    // (the hub answers with the position and rotation it was given; an older hub only with the position)
    if (!entry || finals.some((f) => keyOf(f) === key) || (m.p && !near(m.p, entry.msg.p, 3)) ||
      (Array.isArray(m.r) && !near(m.r, entry.msg.r, 3))) {
      return;
    }
    if (m.t === "saved" || m.status === 404) {
      // saved, or the object no longer exists on the host (removed by somebody else): nothing more to do
      clearTimeout(entry.retryTimer);
      unsaved.delete(key);
      saveChanged();
    } else if (!entry.retryTimer) {
      // one retry at a time, however many refusals arrive (a move sent twice is refused twice)
      console.warn("The host did not save the move, sending it again:", m.k, m.id, m.status);
      entry.retryTimer = setTimeout(() => {
        entry.retryTimer = null;
        if (unsaved.get(key) === entry) {
          resend(key);
        }
      }, RETRY_MS * 2 ** Math.min(entry.tries, 7));
    }

    return;
  }
  if (m.t !== "move" || !Array.isArray(m.p) || !(Array.isArray(m.r) || Array.isArray(m.q))) {
    return;
  }
  const obj = objectOf(m.k === "section" ? "section" : "book", m.id);
  if (!obj || carried.has(obj)) {
    return; // ours while we carry it
  }
  const q1 = m.q
    ? new Quaternion(...m.q)
    : new Quaternion().setFromEuler(tEuler.set(m.r[0], m.r[1], m.r[2], "XYZ"));
  incoming.set(obj, {
    p0: obj.position.clone(), q0: obj.quaternion.clone(), p1: new Vector3(...m.p), q1, r1: m.q ? null : m.r, t0: performance.now()
  });
  if (obj.material && obj.material.color) {
    // somebody else is holding it: tinted until they let go (final) or go quiet
    obj.userData.heldUntil = m.final ? 0 : performance.now() + HELD_MS;
    if (!m.final) {
      obj.material.color.setHex(HELD_TINT);
    }
  }
};

// After a reconnection the hub may have told others things we missed: take the saved positions again
const resync = async () => {
  try {
    for (const b of await hubJSON(Hosts.urls.books())) {
      const obj = objectOf("book", b._id);
      const waiting = unsaved.has(`book:${b._id}`);
      if (obj && !carried.has(obj) && !waiting && Array.isArray(b.position) && Array.isArray(b.rotation)) {
        onShared({t: "move", k: "book", id: b._id, p: b.position, r: b.rotation, final: true});
      }
    }
  } catch(err) {
    console.warn("Could not refresh the room:", err.message);
  }
};

// every frame, in hub mode (also in the desktop view): interpolation of what others move, live poses of what we carry
export const updateShared = () => {
  const now = performance.now();
  for (const [obj, t] of incoming) {
    const a = Math.min(1, (now - t.t0) / SMOOTH_MS);
    obj.position.lerpVectors(t.p0, t.p1, a);
    obj.quaternion.copy(t.q0).slerp(t.q1, a);
    if (a >= 1) {
      if (t.r1) {
        obj.rotation.set(t.r1[0], t.r1[1], t.r1[2]);
      }
      incoming.delete(obj);
    }
  }
  for (const obj of booksGroup ? booksGroup.children : []) {
    if (obj.userData.heldUntil !== undefined && now > obj.userData.heldUntil && obj.material && obj.material.color) {
      obj.material.color.setHex(0xffffff);
      delete obj.userData.heldUntil;
    }
  }
  if (canWrite() && carried.size && now - lastLive >= LIVE_MS) {
    lastLive = now;
    [...carried].slice(0, MAX_LIVE)
      .forEach((obj) => Hosts.events.sendPresence(moveMessage(obj, false)));
  }
};

export const update = () => {
  const pulse = 0.7 + 0.25 * Math.sin(performance.now() / 180);
  if (halo && halo.parent) {
    halo.material.opacity = pulse;
  }
  if (sectionHalo && sectionHalo.parent) {
    sectionHaloMaterial.opacity = pulse;
  }
};

export const intersectionStart = (e) => {
  if(selectedBook === e.object) {
    return;
  }

  // the ray moved onto another book without leaving the previous one
  if(selectedBook !== null) {
    removeSelectedBookName();
  }
  selectedBook = e.object;
  addSelectedBookName();
};

export const intersectionEnd = () => {
  removeSelectedBookName();
  selectedBook = null;
};

export const init = async (scene) => {
  if (readOnly) {
    // the session cookie is what lets the cover images load
    await Hosts.ready;
    // ready before the first click: a new window opened later would be blocked
    Hosts.events.connect();
    // what the host says this token may do now; asked again after a reconnection and whenever the owner flips the switch
    let tokenWrite = false;
    const refreshWho = async () => {
      const who = await Hosts.whoami();
      tokenWrite = who.write;
      setWriteState(who.roomWrite, who.owner, who.ok ? who.guestWrite : null);
    };
    await refreshWho();
    // moves and section changes of the writers: every visitor receives them
    Hosts.events.onShared(onShared);
    Hosts.events.onSettings(({guestWrite: on}) => {
      // at once from the broadcast, then confirmed by the host (which is the authority)
      setWriteState(tokenWrite || on, isOwner, on);
      refreshWho();
    });
    let wasUp = null;
    Hosts.events.onState((up) => {
      connectionChanged();
      if (up && wasUp === false) {
        resync();
        refreshWho();
      }
      wasUp = up;
    });
  } else {
    keepConnected(await liveServerSocket());
  }
  await addBooks(scene);
};
