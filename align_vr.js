// align_vr.js
// client-side code
// Room alignment, hub mode only (loaded by index.js with a dynamic import, never in local mode).
// Two people in the same physical room each start their XR session wherever they stand, so the scene's world
// frame does not coincide with the real room. Two-landmark calibration: the user touches two physical
// landmarks with the tip of the right controller and pulls the trigger on each. Landmark A becomes the
// origin of the room frame, and the horizontal direction A -> B becomes +X. The rig (`cameraRig`, which
// carries the camera and controllers) is then set to the pose that does it, so everything shown in scene
// coordinates (books, sections, presence avatars) is in the room frame for everyone who did the same.
// y is not calibrated: y = 0 stays the real floor (WebXR local-floor). Heights are displayed only.
// Reopen the panel without the toolbox: click the right thumbstick (xr-standard button 3).
// The maths (computeRoomTransform, toRigLocal, applyToRig) is pure: see align.spec.js.
/* globals Hosts */

import {
  BoxGeometry, CanvasTexture, ConeGeometry, CylinderGeometry, Group, Mesh, MeshBasicMaterial, SphereGeometry, Sprite,
  SpriteMaterial, Vector3
} from './node_modules/three/build/three.module.js';
import {makePanel, drawPlate, headPose, THEME, FONT} from './panel.js';

const MIN_DISTANCE = 0.3; // metres between A and B (horizontal): closer than that the direction is noise
const OPEN_BUTTON = 3; // xr-standard: thumbstick click
const GOOD_DISTANCE = 1.5; // metres: closer than that a small error in A or B becomes a large rotation
const MAX_HEIGHT_DIFF = 0.3; // metres between the heights of A and B beyond which we advise similar heights
export const CLOSE_WARNING = "Landmarks are close: a small error becomes a large rotation. Use points 2 m or more apart.";
export const HEIGHT_WARNING = "A and B are at different heights: touch points at similar heights.";

/**
 * Rigid transform (translation x, z and yaw about the vertical axis) of the room frame, from two landmarks
 * measured in the same XR reference space (the rig's local coordinates, whatever the rig has done since).
 * The result is the pose of the rig (three.js convention: rotation.y = yaw) that makes A the origin and the
 * A -> B direction the +X axis. The vertical components are ignored.
 * @param {{x:number,y?:number,z:number}} A Landmark A
 * @param {{x:number,y?:number,z:number}} B Landmark B
 * @returns {{x:number, z:number, yaw:number}} Rig pose; throws an Error if A and B are (nearly) one above the other
 */
export const computeRoomTransform = (A, B) => {
  for (const p of [A, B]) {
    if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.z)) {
      throw new Error("Landmarks need finite x and z coordinates.");
    }
  }
  const dx = B.x - A.x;
  const dz = B.z - A.z;
  if (Math.hypot(dx, dz) < MIN_DISTANCE) {
    throw new Error("Landmarks A and B are too close (or the same). Put B at least 30 cm from A, horizontally.");
  }
  // rotation about y by yaw maps (dx, dz) to (dx cos + dz sin, -dx sin + dz cos): it is (n, 0) for atan2(dz, dx)
  const yaw = Math.atan2(dz, dx);
  const cos = Math.cos(yaw);
  const sin = Math.sin(yaw);

  return {x: -(A.x * cos + A.z * sin), z: -(-A.x * sin + A.z * cos), yaw};
};

/**
 * Horizontal distance between the two landmarks.
 * @param {{x:number,z:number}} A Landmark A
 * @param {{x:number,z:number}} B Landmark B
 * @returns {number} Metres
 */
export const baselineLength = (A, B) => Math.hypot(B.x - A.x, B.z - A.z);

/**
 * Warning about the quality of the baseline: a yaw error is about (error of a point) / (A-B distance), so
 * a short A-B makes a small touching error a large rotation.
 * @param {{x:number,z:number}} A Landmark A
 * @param {{x:number,z:number}} B Landmark B
 * @returns {string} The warning, or "" when the baseline is long enough (1.5 m)
 */
export const baselineWarning = (A, B) => (baselineLength(A, B) < GOOD_DISTANCE ? CLOSE_WARNING : "");

/**
 * Advice when the two landmarks are at very different heights (a tilted controller makes the tip uncertain).
 * @param {{y?:number}} A Landmark A
 * @param {{y?:number}} B Landmark B
 * @returns {string} The advice, or ""
 */
export const heightWarning = (A, B) => (Math.abs((B.y || 0) - (A.y || 0)) > MAX_HEIGHT_DIFF ? HEIGHT_WARNING : "");

/**
 * Text of the length label of the markers, e.g. "A-B 2.31 m".
 * @param {{x:number,z:number}} A Landmark A
 * @param {{x:number,z:number}} B Landmark B
 * @returns {string} The label
 */
export const baselineLabel = (A, B) => `A-B ${baselineLength(A, B).toFixed(2)} m`;

/**
 * Map a scene point to the rig's local coordinates (the XR reference space) for a rig with a position and a yaw.
 * @param {{position:{x,y,z}, rotation:{y:number}}} rig Rig
 * @param {{x,y,z}} p Point in scene coordinates
 * @returns {{x:number,y:number,z:number}} Same point in the rig's local frame
 */
export const toRigLocal = (rig, p) => {
  const c = Math.cos(rig.rotation.y);
  const s = Math.sin(rig.rotation.y);
  const dx = p.x - rig.position.x;
  const dz = p.z - rig.position.z;

  // inverse of R(yaw): (dx c - dz s, dx s + dz c)
  return {x: dx * c - dz * s, y: p.y - rig.position.y, z: dx * s + dz * c};
};

/**
 * Put the rig at the transform. The rig's height (y) and its other rotations are kept.
 * @param {{position:{x,y,z}, rotation:{y:number}}} rig Rig
 * @param {{x:number,z:number,yaw:number}} t Result of computeRoomTransform (or {x:0,z:0,yaw:0})
 * @returns {void}
 */
export const applyToRig = (rig, t) => {
  rig.position.x = t.x;
  rig.position.z = t.z;
  rig.rotation.y = t.yaw;
};

/**
 * Scene position of a rig-local point (forward map, used by the tests and the display)
 * @param {{x:number,z:number,yaw:number}} t Rig pose
 * @param {{x,y?,z}} p Local point
 * @returns {{x:number,z:number}} Scene coordinates
 */
export const sceneOf = (t, p) => ({
  x: p.x * Math.cos(t.yaw) + p.z * Math.sin(t.yaw) + t.x,
  z: -p.x * Math.sin(t.yaw) + p.z * Math.cos(t.yaw) + t.z
});

// ---------------------------------------------------------------- state, panel and markers

const state = {
  step: "A", // "A" | "B" | "done"
  aligned: false,
  a: null, // landmark A in rig-local coordinates
  b: null,
  error: "",
  hidden: false, // the user hid the room markers
  transform: null
};
const IDENTITY = {x: 0, z: 0, yaw: 0};

let panel = null;
let rig = null;
let sceneRef = null;
let getHands = () => ({right: null});
let onTransform = () => {};
let markers = null; // Group in the rig: the gold spheres of the landmarks, cleared when the panel closes
let roomMarkers = null; // Group in the rig: poles, floor line and +X arrow, persistent once aligned
let openDown = false;
let ready = false;

export const getState = () => ({...state});
export const isCapturing = () => ready && panel && panel.mesh.visible && (state.step === "A" || state.step === "B");

const hostKey = () => {
  const m = location.pathname.match(/^\/h\/([^/]+)\//);

  return `library-aligned:${m ? m[1] : (typeof Hosts !== "undefined" && Hosts.hostId) || "host"}`;
};
// only a hint: the physical origin differs between sessions, so the transform itself is never stored
const wasAlignedBefore = () => {
  try {
    return sessionStorage.getItem(hostKey()) === "1";
  } catch(e) {
    return false;
  }
};
const rememberAligned = (yes) => {
  try {
    if (yes) { sessionStorage.setItem(hostKey(), "1"); } else { sessionStorage.removeItem(hostKey()); }
  } catch(e) {
    // storage unavailable: no hint
  }
};

const say = (g, text, x, y, {size = 28, color = THEME.soft, align = "left", weight = 500} = {}) => {
  g.fillStyle = color;
  g.font = `${weight} ${size}px ${FONT}`;
  g.textAlign = align;
  g.textBaseline = "alphabetic";
  g.fillText(text, x, y);
};

const cm = (v) => `${v.toFixed(2)} m`;

const draw = (g, p) => {
  drawPlate(g, p);
  const W = p.canvas.width;
  const m = 30;
  const inner = W - 2 * m;
  say(g, "Align to the room", m, 66, {size: 38, color: THEME.text, weight: 700});

  const step = (n, text, active, done) => {
    const y = 130 + (n - 1) * 70;
    say(g, text, m, y, {size: 29, color: active ? THEME.accent : done ? THEME.text : THEME.soft, weight: active ? 700 : 500});
  };
  step(1, state.a ? `1. Landmark A set (height ${cm(state.a.y)})` : "1. Touch landmark A with the right controller and pull the trigger", state.step === "A", Boolean(state.a));
  step(2, state.b ? `2. Landmark B set (height ${cm(state.b.y)})` : "2. Touch landmark B and pull the trigger", state.step === "B", Boolean(state.b));
  if (state.step === "done") {
    say(g, "Aligned", m, 290, {size: 40, color: THEME.accent, weight: 700});
    say(g, `A is the origin, A to B is the +X axis. ${baselineLabel(state.a, state.b)}`, m, 328, {size: 25});
    const warn = baselineWarning(state.a, state.b);
    if (warn) {
      say(g, "Landmarks are close: a small error becomes a large rotation.", m, 366, {size: 22, color: THEME.danger});
      say(g, "Use points 2 m or more apart.", m, 394, {size: 22, color: THEME.danger});
    }
    const height = heightWarning(state.a, state.b);
    if (height) {
      say(g, height, m, 422, {size: 22, color: THEME.danger});
    }
    say(g, "Check: both users should see the poles at the same spots.", m, 456, {size: 22});
  } else if (state.error) {
    say(g, state.error, m, 290, {size: 25, color: THEME.danger});
  } else if (!state.aligned && wasAlignedBefore()) {
    say(g, "You aligned earlier in this session:", m, 280, {size: 24});
    say(g, "the origin is new each time, align again.", m, 312, {size: 24});
  } else {
    say(g, "Everybody uses the same two spots.", m, 290, {size: 25});
    say(g, "Touch points on the floor or a table, at similar heights.", m, 328, {size: 22});
    say(g, "Use points 2 m or more apart.", m, 356, {size: 22});
  }
  const half = (inner - 24) / 3;
  const y = 490;
  p.button({x: m, y, w: half, h: 90}, {label: "Redo", id: "redo", onPress: redo});
  p.button({x: m + half + 12, y, w: half, h: 90}, {label: "Reset", id: "reset", danger: true, onPress: reset});
  p.button({x: m + 2 * (half + 12), y, w: half, h: 90}, {label: "Close", id: "close", onPress: close});
  if (state.step === "done") {
    p.button({x: m, y: y + 104, w: inner, h: 80}, {label: state.hidden ? "Show markers" : "Hide markers", id: "markers", onPress: toggleMarkers});
  }
};

const makeMarker = (letter, position) => {
  const group = new Group();
  group.name = `landmark${letter}`;
  const ball = new Mesh(new SphereGeometry(0.04, 16, 12), new MeshBasicMaterial({color: 0xffd34e, transparent: true, opacity: 0.8}));
  ball.raycast = () => null;
  group.add(ball);
  const canvas = document.createElement("canvas");
  canvas.width = 64;
  canvas.height = 64;
  const g = canvas.getContext("2d");
  g.fillStyle = "#0e1628";
  g.font = "700 48px sans-serif";
  g.textAlign = "center";
  g.textBaseline = "middle";
  g.fillText(letter, 32, 34);
  const label = new Sprite(new SpriteMaterial({map: new CanvasTexture(canvas), transparent: true, depthTest: false}));
  label.scale.set(0.06, 0.06, 1);
  label.renderOrder = 1000;
  label.raycast = () => null;
  group.add(label);
  group.position.set(position.x, position.y, position.z);

  return group;
};

const clearMarkers = () => {
  if (!markers) {
    return;
  }
  markers.traverse((o) => {
    if (o.geometry) { o.geometry.dispose(); }
    if (o.material) {
      if (o.material.map) { o.material.map.dispose(); }
      o.material.dispose();
    }
  });
  markers.removeFromParent();
  markers = null;
};

const showMarker = (letter, local) => {
  if (!markers) {
    markers = new Group();
    markers.name = "landmarks";
    rig.add(markers);
  }
  markers.add(makeMarker(letter, local));
};

// ---------------------------------------------------------------- persistent room markers
const MARK = {a: 0x29e0c0, b: 0xffa63d, line: 0xdff7ff};
const noRaycast = () => null;

const disposeGroup = (group) => {
  group.removeFromParent();
  group.traverse((o) => {
    if (o.geometry) { o.geometry.dispose(); }
    if (o.material) {
      if (o.material.map) { o.material.map.dispose(); }
      o.material.dispose();
    }
  });
};

const textSprite = (text, color, worldHeight) => {
  const canvas = document.createElement("canvas");
  canvas.width = 512;
  canvas.height = 128;
  const g = canvas.getContext("2d");
  g.font = "700 84px sans-serif";
  g.textAlign = "center";
  g.textBaseline = "middle";
  g.lineWidth = 12;
  g.strokeStyle = "rgba(10,14,24,0.9)";
  g.strokeText(text, 256, 68, 480);
  g.fillStyle = color;
  g.fillText(text, 256, 68, 480);
  const sprite = new Sprite(new SpriteMaterial({map: new CanvasTexture(canvas), transparent: true, depthTest: false}));
  sprite.scale.set(worldHeight * 4, worldHeight, 1);
  sprite.renderOrder = 1001;

  return sprite;
};

const flat = (color, opacity = 0.5) => new MeshBasicMaterial({color, transparent: true, opacity, depthWrite: false});

const makePole = (x, z, color, radius, letter) => {
  const group = new Group();
  const pole = new Mesh(new CylinderGeometry(radius, radius, 1.8, 12), flat(color, 0.45));
  pole.position.set(0, 0.9, 0);
  const label = textSprite(letter, `#${color.toString(16).padStart(6, "0")}`, 0.18);
  label.position.set(0, 1.98, 0);
  group.add(pole, label);
  group.position.set(x, 0, z);

  return group;
};

/**
 * The room origin markers, in rig-local coordinates (so they stay on the physical spots): a pole at A (1.8 m,
 * thick) and at B (thinner) with their letter on top, a thin line on the floor between them with its length,
 * and a short arrow along +X beside it. Never raycast, not in booksGroup.
 * @param {{x:number,z:number}} A Landmark A (rig-local)
 * @param {{x:number,z:number}} B Landmark B (rig-local)
 * @returns {Group} The group (the caller adds it to the rig)
 */
const buildRoomMarkers = (A, B) => {
  const group = new Group();
  group.name = "roomMarkers";
  const dx = B.x - A.x;
  const dz = B.z - A.z;
  const length = Math.hypot(dx, dz);
  const ux = dx / length;
  const uz = dz / length;
  const angle = -Math.atan2(dz, dx); // rotation about y that takes +X onto the A -> B direction

  group.add(makePole(A.x, A.z, MARK.a, 0.02, "A"), makePole(B.x, B.z, MARK.b, 0.01, "B"));

  const line = new Mesh(new BoxGeometry(length, 0.004, 0.012), flat(MARK.line, 0.7));
  line.position.set(A.x + dx / 2, 0.006, A.z + dz / 2);
  line.rotation.y = angle;
  const text = textSprite(baselineLabel(A, B), "#ffffff", 0.07);
  text.position.set(A.x + dx / 2, 0.16, A.z + dz / 2);
  group.add(line, text);

  // +X arrow 15 cm beside the line, 0.4 m long
  const ox = A.x - uz * 0.15 + ux * 0.1;
  const oz = A.z + ux * 0.15 + uz * 0.1;
  const arrow = new Group();
  const shaft = new Mesh(new BoxGeometry(0.32, 0.004, 0.02), flat(MARK.a, 0.85));
  shaft.position.set(0.16, 0.008, 0);
  const head = new Mesh(new ConeGeometry(0.04, 0.09, 12), flat(MARK.a, 0.85));
  head.rotation.z = -Math.PI / 2; // the cone's tip along +X
  head.position.set(0.365, 0.01, 0);
  const x = textSprite("+X", "#29e0c0", 0.05);
  x.position.set(0.16, 0.08, 0);
  arrow.add(shaft, head, x);
  arrow.position.set(ox, 0, oz);
  arrow.rotation.y = angle;
  group.add(arrow);

  group.traverse((o) => { o.raycast = noRaycast; });
  group.visible = !state.hidden;

  return group;
};

const clearRoomMarkers = () => {
  if (roomMarkers) {
    disposeGroup(roomMarkers);
    roomMarkers = null;
  }
};

const showRoomMarkers = () => {
  clearRoomMarkers();
  roomMarkers = buildRoomMarkers(state.a, state.b);
  rig.add(roomMarkers);
};

export const toggleMarkers = () => {
  state.hidden = !state.hidden;
  if (roomMarkers) {
    roomMarkers.visible = !state.hidden;
  }
  redraw();
};

const redraw = () => {
  if (panel) { panel.render(); }
};

export const redo = () => {
  state.step = "A";
  state.a = null;
  state.b = null;
  state.error = "";
  clearMarkers();
  clearRoomMarkers();
  redraw();
};

export const reset = () => {
  state.aligned = false;
  state.transform = null;
  rememberAligned(false);
  applyToRig(rig, IDENTITY);
  rig.updateMatrixWorld(true);
  onTransform(IDENTITY, false);
  redo();
};

export const close = () => {
  if (panel) { panel.mesh.visible = false; }
  clearMarkers();
};

// the panel is attached to the rig (physical place stays in front of the user when the rig changes)
const placeInFront = () => {
  const {position, quaternion} = headPose();
  const ahead = new Vector3(0, 0, -1).applyQuaternion(quaternion);
  ahead.y = 0;
  ahead.normalize();
  const at = position.clone().addScaledVector(ahead, 0.9);
  at.y = Math.max(position.y - 0.15, 0.6);
  panel.mesh.position.copy(at);
  panel.mesh.rotation.set(0, Math.atan2(position.x - at.x, position.z - at.z), 0);
  sceneRef.attach(panel.mesh);
  rig.attach(panel.mesh);
};

export const open = () => {
  if (!ready) {
    return;
  }
  panel.mesh.visible = true;
  placeInFront();
  redraw();
};

/**
 * Record a landmark (rig-local coordinates) for the current step. Pure of any device: the tests and the
 * trigger both go through here.
 * @param {{x,y,z}} local Point in the rig's local frame
 * @returns {boolean} true if the point was taken
 */
export const addLandmark = (local) => {
  if (state.step === "A") {
    state.a = {x: local.x, y: local.y, z: local.z};
    state.step = "B";
    state.error = "";
    showMarker("A", state.a);
  } else if (state.step === "B") {
    try {
      const t = computeRoomTransform(state.a, local);
      state.b = {x: local.x, y: local.y, z: local.z};
      showMarker("B", state.b);
      showRoomMarkers();
      applyToRig(rig, t);
      rig.updateMatrixWorld(true);
      state.transform = t;
      state.aligned = true;
      state.step = "done";
      state.error = "";
      rememberAligned(true);
      onTransform(t, true);
    } catch(err) {
      state.error = err.message;
    }
  } else {
    return false;
  }
  redraw();

  return true;
};

const tip = new Vector3();

/**
 * The trigger: take the tip of the right controller as the landmark. Called first in the select handlers.
 * @returns {boolean} true if it consumed the click
 */
export const capture = () => {
  const {right} = getHands();
  if (!isCapturing() || !right) {
    return false;
  }
  right.updateWorldMatrix(true, false);
  tip.setFromMatrixPosition(right.matrixWorld);

  return addLandmark(rig.worldToLocal(tip.clone()));
};

// every frame: right thumbstick click opens the panel
export const update = () => {
  const session = window.renderer.xr.getSession();
  if (!session || !ready) {
    return;
  }
  for (const source of session.inputSources) {
    if (source && source.handedness === "right" && source.gamepad) {
      const button = source.gamepad.buttons[OPEN_BUTTON];
      const down = Boolean(button && button.pressed);
      if (down && !openDown) {
        if (panel.mesh.visible) { close(); } else { open(); }
      }
      openDown = down;
    }
  }
};

/**
 * @param {object} opt scene, cameraRig, getHands() -> {right}, onTransform(t, aligned) called when the alignment changes
 * @returns {void}
 */
export const init = (opt) => {
  sceneRef = opt.scene;
  rig = opt.cameraRig;
  getHands = opt.getHands;
  onTransform = opt.onTransform || onTransform;
  panel = makePanel({name: "align", width: 0.4, height: 0.38, draw});
  panel.mesh.visible = false;
  sceneRef.add(panel.mesh);
  ready = true;
};
