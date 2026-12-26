// teleport.js
// client-side code

/* eslint-disable no-unused-vars */
/* global THREE */

import {headPose} from './panel.js';

/*
Implements:
init
getIntersection
intersectionStart
intersectionEnd
update

Called from:
initThree
rightHandSelectStartFunctions
*/

const Teleport = {
  cameraRig: null,
  initialized: false,
  raycaster: new THREE.Raycaster(),
  renderer: null,
  scene: null,
  teleportSpot: null,
  tempMatrix: new THREE.Matrix4(),
  tick: 0,
  turnTick: 1, // interval for testing the joystick
};

const headLocal = new THREE.Vector3();
const headNow = new THREE.Vector3();

// Land with the head over the marker, wherever the user stands inside the play area
export const jump = () => {
  if(Teleport.teleportSpot.visible === false) {
    return;
  }
  const spot = Teleport.teleportSpot.position;
  const rig = Teleport.cameraRig;
  const head = headPose().position;
  rig.position.set(rig.position.x + spot.x - head.x, spot.y, rig.position.z + spot.z - head.z);
};

// Snap turn with either thumbstick: push sideways to turn 45 degrees (once per push, and again
// every 0.35 s while it is held). Pull the right one back to turn around 180 degrees, unless a book is
// being moved.
const turnState = {left: {ready: true, last: 0}, right: {ready: true, last: 0}};
const TURN_REPEAT_MS = 350;

const turnBy = (angle) => {
  // turn around the head, so that the user stays where they are. The head's place is read from the
  // camera that draws the scene (its position in the room), whatever the rig has done so far.
  const rig = Teleport.cameraRig;
  rig.updateMatrixWorld();
  headNow.copy(headPose().position);
  headLocal.copy(headNow);
  rig.worldToLocal(headLocal);
  rig.rotation.y += angle;
  rig.updateMatrixWorld();
  const after = rig.localToWorld(headLocal.clone());
  rig.position.x += headNow.x - after.x;
  rig.position.z += headNow.z - after.z;
};

// Height: the left thumbstick goes up (forward) and down (back), faster the further it is pushed, also
// while books are carried (to stack them high). Teleporting, or button A / X, goes back to the floor.
const LIFT_SPEED = 1; // metres per second, stick fully pushed
const LIFT_DEADZONE = 0.2;
const MAX_HEIGHT = 4; // metres above the floor
const MAX_FRAME_S = 0.05; // a stalled frame does not make a jump
let lastFrame = 0;

const lift = (y, seconds) => {
  const push = (Math.abs(y) - LIFT_DEADZONE) / (1 - LIFT_DEADZONE);
  const rig = Teleport.cameraRig;
  const height = rig.position.y - Math.sign(y) * push * LIFT_SPEED * seconds;
  rig.position.y = Math.min(MAX_HEIGHT, Math.max(0, height));
};

/*
Re-sync: the walls drawn in the scene follow the real room only while the rig is at its origin,
unturned. Turning or teleporting breaks that. Button A (right) or X (left) puts the rig back, and
while it is out of sync a pulsing "A" ring is shown beside the right controller.
*/
const SYNC_BUTTON = 4; // xr-standard: A on the right controller, X on the left
let syncHint = null;
const pressed = {left: false, right: false};

// Where the rig belongs: the origin, or the pose found by the room alignment (align_vr.js, hub mode)
const home = {x: 0, z: 0, yaw: 0};
export const setHome = (x, z, yaw) => {
  home.x = x;
  home.z = z;
  home.yaw = yaw;
};

export const isOutOfSync = () => {
  const rig = Teleport.cameraRig;
  const turn = Math.abs(Math.atan2(Math.sin(rig.rotation.y - home.yaw), Math.cos(rig.rotation.y - home.yaw)));

  return Math.hypot(rig.position.x - home.x, rig.position.z - home.z) > 0.05 || turn > 0.03;
};

export const resetSync = () => {
  const rig = Teleport.cameraRig;
  rig.position.set(home.x, rig.position.y, home.z);
  rig.rotation.set(0, home.yaw, 0);
  rig.updateMatrixWorld();
};

// A pulsing ring drawn over the A button of the controller model. The model loads after the session
// starts, so the button's node ("a_button_pressed_value" in the Quest profiles) is looked up until found.
let syncGrips = [];
const SYNC_NODE = "a_button_pressed_value";

export const addSyncHint = (grips) => {
  syncGrips = grips;
  const canvas = document.createElement("canvas");
  canvas.width = 128;
  canvas.height = 128;
  const ctx = canvas.getContext("2d");
  ctx.lineWidth = 16;
  ctx.strokeStyle = "#ffd34e";
  ctx.beginPath();
  ctx.arc(64, 64, 52, 0, 2 * Math.PI);
  ctx.stroke();
  syncHint = new THREE.Sprite(new THREE.SpriteMaterial({
    map: new THREE.CanvasTexture(canvas), transparent: true, depthTest: false, depthWrite: false
  }));
  syncHint.name = "syncHint";
  syncHint.renderOrder = 1001;
  syncHint.visible = false;
  syncHint.raycast = () => {};
};

const attachSyncHint = () => {
  if (!syncHint || syncHint.parent) {
    return;
  }
  for (const grip of syncGrips) {
    const node = grip.getObjectByName(SYNC_NODE);
    if (node) {
      node.add(syncHint);
      syncHint.position.set(0, 0.002, 0);
      break;
    }
  }
};

const syncUpdate = (session) => {
  for (const source of session.inputSources) {
    if (!source || !source.gamepad || !pressed.hasOwnProperty(source.handedness)) {
      continue;
    }
    const down = Boolean(source.gamepad.buttons[SYNC_BUTTON] && source.gamepad.buttons[SYNC_BUTTON].pressed);
    if (down && !pressed[source.handedness]) {
      resetSync();
      Teleport.cameraRig.position.y = 0;
    }
    pressed[source.handedness] = down;
  }
  if (syncHint) {
    attachSyncHint();
    syncHint.visible = isOutOfSync() || Teleport.cameraRig.position.y > 0.05;
    const pulse = 0.032 + 0.008 * Math.sin(performance.now() / 160);
    syncHint.scale.set(pulse, pulse, 1);
  }
};

const turnUpdate = () => {
  const session = Teleport.renderer.xr.getSession();
  if (!session) {
    return;
  }
  const now = performance.now();
  syncUpdate(session);
  const seconds = Math.min((now - lastFrame) / 1000, MAX_FRAME_S);
  lastFrame = now;

  for (const source of session.inputSources) {
    if (!source || !source.handedness || !source.gamepad || !turnState[source.handedness]) {
      continue;
    }
    const state = turnState[source.handedness];
    const {axes} = source.gamepad;
    // thumbstick is axes[2], axes[3] (axes[0], axes[1] is the touchpad, which Quest leaves at 0)
    const x = axes[2] || 0;
    const y = axes[3] || 0;

    if (source.handedness === "left" && Math.abs(y) > LIFT_DEADZONE && Math.abs(y) >= Math.abs(x)) {
      lift(y, seconds);
      state.ready = true;
      continue;
    }

    if (Math.abs(x) < 0.4 && y < 0.7) {
      state.ready = true;
      continue;
    }
    if (!state.ready && now - state.last < TURN_REPEAT_MS) {
      continue;
    }

    if (Math.abs(x) >= 0.4 && Math.abs(x) > Math.abs(y)) {
      turnBy(-Math.sign(x) * Math.PI / 4);
    } else if (source.handedness === "right" && y >= 0.7 && !Teleport.holdingBook()) {
      turnBy(Math.PI);
    } else {
      continue;
    }
    state.ready = false;
    state.last = now;
  }
};

export const getIntersection = (controller, floor) => {
  if(Teleport.initialized === false) {
    return {distance: Infinity};
  }

  Teleport.teleportSpot.visible = false;

  // set raycaster from controller
  Teleport.tempMatrix.identity().extractRotation( controller.matrixWorld );
  Teleport.raycaster.ray.origin.setFromMatrixPosition( controller.matrixWorld );
  Teleport.raycaster.ray.direction.set( 0, 0, -1 ).applyMatrix4( Teleport.tempMatrix );

  // test against floor
  const intersection = Teleport.raycaster.intersectObject(floor);
  if(intersection.length && intersection[0].distance > 0) {
    return intersection[0];
  }

  return {distance: Infinity};
};

export const intersectionStart = (intersection) => {
  Teleport.teleportSpot.position.copy(intersection.point);
  Teleport.teleportSpot.visible = true;
};

export const update = (controller, floor) => {
  // check joystick
  if((Teleport.tick++)%Teleport.turnTick === 0) {
    turnUpdate();
  }
};

// index.js tells whether a book is being moved (the same stick then pushes and pulls it)
export const setHoldingBook = (fn) => { Teleport.holdingBook = fn; };

export const init = (scene, renderer, cameraRig) => {
  Teleport.cameraRig = cameraRig;
  Teleport.initialized = true;
  Teleport.renderer = renderer;
  Teleport.scene = scene;
  Teleport.holdingBook = () => false;
  Teleport.teleportSpot = new THREE.Mesh(
    new THREE.CylinderBufferGeometry(0.1, 0.1, 0.02),
    new THREE.MeshBasicMaterial({color: "red"})
  );
  Teleport.teleportSpot.position.set(0, 0, -4);
  Teleport.teleportSpot.visible = false;
  scene.add(Teleport.teleportSpot);
};
