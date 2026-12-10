// anchor_vr.js
// client-side code
// Room anchor: keeps the library at the same place in the real room from one session to the next.
// A WebXR session starts its coordinates wherever the headset is (and again after a recenter), so without an
// anchor the books are placed relative to where the session started. "Anchor here" (toolbox) creates a WebXR
// anchor at the current origin of the library and asks the headset to keep it (a persistent anchor, Meta Quest
// Browser). Its id is kept in localStorage. In later sessions the anchor is restored, and when the headset finds
// it (only in the same room) the rig is placed so that the library is where it was. The saved positions of the
// books and sections are not changed: they stay relative to the anchor.
// Like align_vr.js, it works through the rig's home (teleport.js): A / X still puts the rig back there.
// The maths (anchorOfRig, rigOfAnchor) is pure.

import {setHome, resetSync, isOutOfSync} from './teleport.js';

const KEY = `library.anchor:${location.pathname}`;
const MOVE_EPS = 0.01; // metres: the anchor moved (the headset relocalised): move the rig again
const TURN_EPS = 0.005; // radians
const RESTORE_TIMEOUT_MS = 15000;

let renderer = null;
let rig = null;
let anchor = null; // the XRAnchor in use
let status = "off"; // off | searching | on | elsewhere | unsupported
let pendingCreate = null; // {resolve, reject}: createAnchor must be called inside a frame
let applied = null; // the rig pose last applied {x, z, yaw}
const listeners = [];

const setStatus = (s) => {
  if (s !== status) {
    status = s;
    listeners.forEach((fn) => fn());
  }
};

export const onChange = (fn) => { listeners.push(fn); };
export const getStatus = () => status;

/**
 * Inverse of a horizontal rigid transform (translation x, z and yaw about the vertical axis, three.js convention).
 * The anchor's pose (in the session's coordinates, which are the rig's local coordinates) is the inverse of the
 * rig's pose that makes the anchor the origin of the scene, and the other way round.
 * @param {{x:number, z:number, yaw:number}} t Transform
 * @returns {{x:number, z:number, yaw:number}} Inverse
 */
export const invert = ({x, z, yaw}) => {
  const c = Math.cos(yaw);
  const s = Math.sin(yaw);

  return {x: -x * c + z * s, z: -x * s - z * c, yaw: -yaw};
};
export const anchorOfRig = invert;
export const rigOfAnchor = invert;

// yaw of a pose's orientation: the angle of its forward (-Z) direction about the vertical axis
const yawOf = ({x, y, z, w}) => {
  const fx = -2 * (x * z + w * y);
  const fz = -(1 - 2 * (x * x + y * y));

  return Math.atan2(-fx, -fz);
};

const store = (uuid) => {
  try {
    if (uuid) {
      localStorage.setItem(KEY, uuid);
    } else {
      localStorage.removeItem(KEY);
    }
  } catch(err) {
    // private browsing: the anchor lasts for this session only
  }
};

const stored = () => {
  try {
    return localStorage.getItem(KEY);
  } catch(err) {
    return null;
  }
};

const supported = (session) => Boolean(session && typeof XRFrame !== "undefined" && XRFrame.prototype.createAnchor);
const persistent = (session) => Boolean(session && session.restorePersistentAnchor);

const sessionStart = async () => {
  const session = renderer.xr.getSession();
  anchor = null;
  applied = null;
  if (!supported(session)) {
    setStatus("unsupported");

    return;
  }
  const uuid = stored();
  if (!uuid || !persistent(session)) {
    setStatus("off");

    return;
  }
  if (Array.isArray(session.persistentAnchors) && !session.persistentAnchors.includes(uuid)) {
    // the headset no longer has it (cleared, or another headset)
    store(null);
    setStatus("off");

    return;
  }
  setStatus("searching");
  const timeout = new Promise((resolve, reject) => {
    setTimeout(() => reject(new Error("not found in time")), RESTORE_TIMEOUT_MS);
  });
  try {
    anchor = await Promise.race([session.restorePersistentAnchor(uuid), timeout]);
  } catch(err) {
    // most likely another room: the library stays where the session puts it
    console.warn("Room anchor not restored:", err.message);
    setStatus("elsewhere");
  }
};

/**
 * Anchor the library where it is now (the origin of the scene, as the rig shows it). Replaces the anchor
 * kept before. Resolves when the anchor is created (and kept, when the headset can keep it).
 * @returns {Promise<void>} Done
 */
export const anchorHere = () => {
  const session = renderer.xr.getSession();
  if (!supported(session)) {
    return Promise.reject(new Error("Anchors are not supported here"));
  }

  return new Promise((resolve, reject) => {
    pendingCreate = {resolve, reject};
  });
};

const create = async (frame) => {
  const {resolve, reject} = pendingCreate;
  pendingCreate = null;
  const session = renderer.xr.getSession();
  try {
    const pose = anchorOfRig({x: rig.position.x, z: rig.position.z, yaw: rig.rotation.y});
    const transform = new XRRigidTransform(
      {x: pose.x, y: 0, z: pose.z},
      {x: 0, y: Math.sin(pose.yaw / 2), z: 0, w: Math.cos(pose.yaw / 2)}
    );
    const made = await frame.createAnchor(transform, renderer.xr.getReferenceSpace());
    const old = stored();
    if (anchor && anchor.delete) {
      anchor.delete();
    }
    anchor = made;
    // the rig stays where it is: it already shows the library where it is anchored
    applied = {x: rig.position.x, z: rig.position.z, yaw: rig.rotation.y};
    setHome(applied.x, applied.z, applied.yaw);
    if (persistent(session) && made.requestPersistentHandle) {
      store(await made.requestPersistentHandle());
      if (old && session.deletePersistentAnchor) {
        session.deletePersistentAnchor(old).catch(() => {});
      }
    }
    setStatus("on");
    resolve();
  } catch(err) {
    reject(err);
  }
};

// every frame, with the XR frame
export const update = (frame) => {
  if (pendingCreate) {
    create(frame);
  }
  if (!anchor || !frame.trackedAnchors || !frame.trackedAnchors.has(anchor)) {
    if (status === "on" && anchor) {
      setStatus("searching");
    }

    return;
  }
  const pose = frame.getPose(anchor.anchorSpace, renderer.xr.getReferenceSpace());
  if (!pose) {
    return;
  }
  const {position: p, orientation: q} = pose.transform;
  const target = rigOfAnchor({x: p.x, z: p.z, yaw: yawOf(q)});
  const turn = applied ? Math.abs(Math.atan2(Math.sin(target.yaw - applied.yaw), Math.cos(target.yaw - applied.yaw))) : Infinity;
  if (!applied || Math.hypot(target.x - applied.x, target.z - applied.z) > MOVE_EPS || turn > TURN_EPS) {
    // first found, or the headset corrected its idea of the room (or the user recentered): follow it,
    // unless the user has teleported or turned away (A / X brings them back)
    const follow = !applied || !isOutOfSync();
    applied = target;
    setHome(target.x, target.z, target.yaw);
    if (follow) {
      resetSync();
    }
  }
  setStatus("on");
};

export const init = (aRenderer, aRig) => {
  renderer = aRenderer;
  rig = aRig;
  renderer.xr.addEventListener("sessionstart", () => {
    sessionStart().catch((err) => console.warn("Room anchor:", err.message));
  });
  renderer.xr.addEventListener("sessionend", () => {
    anchor = null;
    applied = null;
    if (pendingCreate) {
      pendingCreate.reject(new Error("The session ended"));
      pendingCreate = null;
    }
    setStatus(stored() ? "searching" : "off");
  });
};
