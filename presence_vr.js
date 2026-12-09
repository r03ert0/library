// presence_vr.js
// client-side code
// Presence in the 3D room, hub mode only: the other visitors of the same host appear as floating VR goggles
// with a name label (and two small hand markers) at their head position, in the world coordinates of the room.
// Transport: `Hosts.events` (websocket /h/<hostId>/_events), see docs/6.plan_book-hosts.md ("Presence").
//   to the hub:   {t:"pose", p:[x,y,z], q:[x,y,z,w], l:[x,y,z,qx,qy,qz,qw]?, r:[...]?}
//   from the hub: {t:"roster", visitors:[{id,name}]}, {t:"join", id, name}, {t:"leave", id}, {t:"pose", id, p, q, l?, r?}
/* globals Hosts */
// The avatars live in their own group `presence` in the scene (NOT in booksGroup) and are never raycast.

import {
  BoxGeometry, CanvasTexture, Color, CylinderGeometry, DoubleSide, Group, LinearFilter, Mesh, MeshBasicMaterial,
  Quaternion, SphereGeometry, Sprite, SpriteMaterial, Vector3
} from './node_modules/three/build/three.module.js';

const SEND_MS = 66; // ~15 Hz
const KEEPALIVE_MS = 2000; // nothing changed: still say we are here
const STALE_MS = 5000; // an avatar without a pose for this long is removed
const TAU = 0.09; // seconds: smoothing time constant
const MOVE_EPS = 0.004; // metres
const ROT_EPS = 0.0002; // 1 - |dot|

let root = null; // Group "presence"
let cameraRef = null;
let rendererRef = null;
let getHands = () => ({left: null, right: null});
let lastSend = -Infinity;
let lastSent = null;
let lastFrame = 0;
let started = false;
const names = new Map(); // id -> name
const avatars = new Map(); // id -> avatar

const tmpP = new Vector3();
const tmpP2 = new Vector3();
const tmpQ2 = new Quaternion();

const noRaycast = () => null;

const hashOf = (s) => {
  let h = 2166136261;
  for (let i = 0; i < s.length; i += 1) {
    h = Math.imul(h ^ s.charCodeAt(i), 16777619) >>> 0;
  }

  return h;
};

const makeLabel = (name) => {
  const canvas = document.createElement("canvas");
  canvas.width = 256;
  canvas.height = 64;
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "rgba(20,20,24,0.65)";
  ctx.beginPath();
  ctx.roundRect ? ctx.roundRect(4, 8, 248, 48, 20) : ctx.rect(4, 8, 248, 48);
  ctx.fill();
  ctx.fillStyle = "#ffffff";
  ctx.font = "600 30px sans-serif";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(name, 128, 33, 232);
  const texture = new CanvasTexture(canvas);
  texture.minFilter = LinearFilter;
  const sprite = new Sprite(new SpriteMaterial({map: texture, transparent: true, depthWrite: false}));
  sprite.scale.set(0.4, 0.1, 1);
  sprite.position.set(0, 0.22, 0);
  sprite.raycast = noRaycast;

  return sprite;
};

const makeHand = (color) => {
  const hand = new Mesh(new SphereGeometry(0.03, 12, 8), new MeshBasicMaterial({color}));
  hand.raycast = noRaycast;
  hand.visible = false;

  return hand;
};

// goggles in head space: the wearer looks along -Z
const createAvatar = (id, name) => {
  const hue = (hashOf(id) % 360) / 360;
  const tint = new Color().setHSL(hue, 0.7, 0.55);
  const dark = new Color().setHSL(hue, 0.5, 0.25);
  const group = new Group();
  group.name = `avatar:${id}`;
  group.userData = {presenceId: id, name};
  const head = new Group();
  head.name = "head";
  const visor = new Mesh(new BoxGeometry(0.18, 0.085, 0.07), new MeshBasicMaterial({color: tint}));
  visor.position.set(0, 0, -0.04);
  const lensGeometry = new CylinderGeometry(0.034, 0.034, 0.02, 20);
  const lensMaterial = new MeshBasicMaterial({color: 0x111418});
  const lensL = new Mesh(lensGeometry, lensMaterial);
  const lensR = new Mesh(lensGeometry, lensMaterial); // shares geometry and material: disposed once
  for (const [lens, x] of [[lensL, -0.036], [lensR, 0.036]]) {
    lens.rotation.x = Math.PI / 2;
    lens.position.set(x, 0, -0.078);
  }
  const strap = new Mesh(
    new CylinderGeometry(0.092, 0.092, 0.03, 24, 1, true),
    new MeshBasicMaterial({color: dark, side: DoubleSide})
  );
  strap.scale.z = 1.15;
  strap.position.set(0, 0, 0.05);
  head.add(visor, lensL, lensR, strap);
  const left = makeHand(tint);
  const right = makeHand(tint);
  const label = makeLabel(name);
  group.add(head, left, right, label);
  group.traverse((o) => {
    o.raycast = noRaycast;
  });
  group.visible = false; // until the first pose
  root.add(group);

  return {
    id, group, head, label, hands: {l: left, r: right},
    target: {p: new Vector3(), q: new Quaternion(), l: null, r: null},
    seen: false, lastPose: performance.now()
  };
};

const disposeAvatar = (a) => {
  root.remove(a.group);
  const geometries = new Set();
  const materials = new Set();
  a.group.traverse((o) => {
    if (o.geometry) {
      geometries.add(o.geometry);
    }
    if (o.material) {
      materials.add(o.material);
    }
  });
  geometries.forEach((g) => g.dispose());
  materials.forEach((m) => {
    if (m.map) {
      m.map.dispose();
    }
    m.dispose();
  });
};

const removeAvatar = (id) => {
  const a = avatars.get(id);
  if (a) {
    disposeAvatar(a);
    avatars.delete(id);
  }
};

const clearAll = () => {
  for (const id of [...avatars.keys()]) {
    removeAvatar(id);
  }
};

const setTargetHand = (a, key, arr) => {
  if (!Array.isArray(arr) || arr.length !== 7 || !arr.every(Number.isFinite)) {
    a.target[key] = null;
    a.hands[key].visible = false;

    return;
  }
  const first = !a.target[key];
  a.target[key] = {p: new Vector3(arr[0], arr[1], arr[2]), q: new Quaternion(arr[3], arr[4], arr[5], arr[6])};
  if (first) {
    // hands are children of the avatar group (which sits at the head): local = world - head
    a.hands[key].position.copy(a.target[key].p).sub(a.group.position);
    a.hands[key].quaternion.copy(a.target[key].q);
  }
  a.hands[key].visible = true;
};

const onPose = (msg) => {
  const {id} = msg;
  if (typeof id !== "string" || !names.has(id) || !Array.isArray(msg.p) || msg.p.length !== 3 || !Array.isArray(msg.q) || msg.q.length !== 4) {
    return; // unknown visitor (already left) or malformed
  }
  if (![...msg.p, ...msg.q].every(Number.isFinite)) {
    return;
  }
  let a = avatars.get(id);
  if (!a) {
    a = createAvatar(id, names.get(id));
    avatars.set(id, a);
  }
  a.lastPose = performance.now();
  a.target.p.set(msg.p[0], msg.p[1], msg.p[2]);
  a.target.q.set(msg.q[0], msg.q[1], msg.q[2], msg.q[3]).normalize();
  setTargetHand(a, "l", msg.l);
  setTargetHand(a, "r", msg.r);
  if (!a.seen) {
    // first pose: appear in place, no flight from the origin
    a.seen = true;
    a.group.position.copy(a.target.p);
    a.head.quaternion.copy(a.target.q);
    a.group.visible = true;
  }
};

const onMessage = (msg) => {
  if (!msg || typeof msg !== "object") {
    return;
  }
  if (msg.t === "roster" && Array.isArray(msg.visitors)) {
    clearAll();
    names.clear();
    for (const v of msg.visitors) {
      if (v && typeof v.id === "string") {
        names.set(v.id, String(v.name || "visitor").slice(0, 24));
      }
    }
  } else if (msg.t === "join" && typeof msg.id === "string") {
    names.set(msg.id, String(msg.name || "visitor").slice(0, 24));
  } else if (msg.t === "leave" && typeof msg.id === "string") {
    names.delete(msg.id);
    removeAvatar(msg.id);
  } else if (msg.t === "pose") {
    onPose(msg);
  }
};

const tmpHand = new Vector3();
const round = (x) => Math.round(x * 10000) / 10000;

// In an XR session three.js already stores the main camera's pose in WORLD coordinates (matrixWorld is final),
// so applying the parents again would apply the rig (teleport / room alignment) twice. Controllers are fine.
const readPose = (obj, isXrCamera = false) => {
  if (!isXrCamera) {
    obj.updateWorldMatrix(true, false);
  }
  obj.matrixWorld.decompose(tmpP2, tmpQ2, tmpP);
  const q = tmpQ2.normalize();

  return [round(tmpP2.x), round(tmpP2.y), round(tmpP2.z), round(q.x), round(q.y), round(q.z), round(q.w)];
};

const changed = (a, b) => {
  if (!a || !b || a.length !== b.length) {
    return true;
  }
  const dist = Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
  const dot = Math.abs(a[3] * b[3] + a[4] * b[4] + a[5] * b[5] + a[6] * b[6]);

  return dist > MOVE_EPS || 1 - dot > ROT_EPS;
};

const send = (now) => {
  if (document.visibilityState !== "visible" || now - lastSend < SEND_MS) {
    return;
  }
  const head = readPose(cameraRef, rendererRef.xr.isPresenting);
  const msg = {t: "pose", p: head.slice(0, 3), q: head.slice(3)};
  const poses = [head];
  if (rendererRef.xr.isPresenting) {
    const {left, right} = getHands();
    for (const [key, obj] of [["l", left], ["r", right]]) {
      if (obj && obj.visible) {
        const h = readPose(obj);
        msg[key] = h;
        poses.push(h);
      }
    }
  }
  const moved = !lastSent || poses.length !== lastSent.length || poses.some((p, i) => changed(p, lastSent[i]));
  if (!moved && now - lastSend < KEEPALIVE_MS) {
    return; // nothing changed: only the keepalive
  }
  if (Hosts.events.sendPresence(msg)) {
    lastSend = now;
    lastSent = poses;
  }
};

const smooth = (now) => {
  const dt = Math.min(0.25, Math.max(0, (now - lastFrame) / 1000));
  lastFrame = now;
  const alpha = 1 - Math.exp(-dt / TAU);
  for (const [id, a] of avatars) {
    if (now - a.lastPose > STALE_MS) {
      removeAvatar(id);
      continue;
    }
    a.group.position.lerp(a.target.p, alpha);
    a.head.quaternion.slerp(a.target.q, alpha);
    for (const key of ["l", "r"]) {
      const t = a.target[key];
      if (t) {
        a.hands[key].position.lerp(tmpHand.copy(t.p).sub(a.group.position), alpha);
        a.hands[key].quaternion.slerp(t.q, alpha);
      }
    }
  }
};

/**
 * Start the presence (hub mode only).
 * @param {object} opt {scene, camera, renderer, getHands: () => ({left, right}) Object3D or null}
 * @returns {void}
 */
export const init = ({scene, camera, renderer, getHands: hands}) => {
  if (started || typeof Hosts === "undefined" || !Hosts.isHub || !Hosts.events) {
    return;
  }
  started = true;
  cameraRef = camera;
  rendererRef = renderer;
  if (hands) {
    getHands = hands;
  }
  root = new Group();
  root.name = "presence";
  root.raycast = noRaycast;
  scene.add(root);
  Hosts.events.onPresence(onMessage);
  // a new connection brings a new roster; the old avatars would never leave
  Hosts.events.onState((up) => {
    if (!up) {
      clearAll();
      names.clear();
      lastSent = null;
    }
  });
  Hosts.events.connect();
  lastFrame = performance.now();
};

/**
 * Call once per frame: sends our pose and moves the avatars.
 * @returns {void}
 */
export const update = () => {
  if (!started) {
    return;
  }
  const now = performance.now();
  try {
    send(now);
  } finally {
    smooth(now);
  }
};

export const count = () => avatars.size;
