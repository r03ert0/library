// sections_vr.js
// client-side code
/* globals Hosts */
// Section headers: signs floating in the room to group books ("Statistics", ...). They live in the
// same group as the books, so they are hovered, selected and moved the same way (userData.kind = "section").
// The server keeps them in the `sections` collection.

import {
  CanvasTexture, DoubleSide, LinearFilter, Mesh, MeshBasicMaterial, PlaneBufferGeometry
} from './node_modules/three/build/three.module.js';
import {roundedRect, THEME, FONT} from './panel.js';
import * as Selection from './selection.js';
import {isUnsaved} from './books_vr.js';

const HEIGHT = 0.16; // meters
const CANVAS_HEIGHT = 192;

let group = null;
let call = null;
// every sign by id, also while it is carried (it is then in a carrier group or on the controller, not in `group`):
// looking in `group` only made a reconnection during a carry create a second copy of each carried sign
const signs = new Map();

// the sign: ink-blue plate, a gold bar on the left, the name in white
const drawSign = (title, canvas) => {
  const g = canvas.getContext("2d");
  g.font = `700 92px ${FONT}`;
  const width = Math.min(2400, Math.max(420, Math.ceil(g.measureText(title).width) + 150));
  canvas.width = width;
  canvas.height = CANVAS_HEIGHT;
  roundedRect(g, 3, 3, width - 6, CANVAS_HEIGHT - 6, 30);
  g.fillStyle = "rgba(14, 22, 40, 0.94)";
  g.fill();
  g.lineWidth = 5;
  g.strokeStyle = THEME.edge;
  g.stroke();
  g.fillStyle = THEME.accent;
  roundedRect(g, 28, 36, 14, CANVAS_HEIGHT - 72, 7);
  g.fill();
  g.fillStyle = THEME.text;
  g.font = `700 92px ${FONT}`;
  g.textAlign = "left";
  g.textBaseline = "middle";
  g.fillText(title, 76, CANVAS_HEIGHT / 2 + 4);

  return width;
};

const applyTitle = (mesh, title) => {
  const {canvas} = mesh.userData;
  const width = drawSign(title, canvas);
  mesh.material.map.needsUpdate = true;
  const w = HEIGHT * width / CANVAS_HEIGHT;
  mesh.geometry.dispose();
  mesh.geometry = new PlaneBufferGeometry(w, HEIGHT);
  mesh.userData.size = [w, HEIGHT];
  mesh.userData.name = title;
};

const create = ({id, title, position, rotation}) => {
  const canvas = document.createElement("canvas");
  const texture = new CanvasTexture(canvas);
  texture.generateMipmaps = false;
  texture.minFilter = LinearFilter;
  const mesh = new Mesh(
    new PlaneBufferGeometry(1, 1),
    new MeshBasicMaterial({map: texture, transparent: true, side: DoubleSide})
  );
  mesh.userData = {kind: "section", id, canvas};
  applyTitle(mesh, title);
  mesh.position.set(...position);
  mesh.rotation.set(...rotation);
  group.add(mesh);
  signs.set(id, mesh);

  return mesh;
};

const find = (id) => signs.get(id);

const dispose = (mesh) => {
  // it may be carried right now: the release must not put it back (index.js checks this mark)
  mesh.userData.removed = true;
  Selection.deselect(mesh);
  signs.delete(mesh.userData.id);
  if (mesh.parent) {
    mesh.parent.remove(mesh);
  }
  mesh.geometry.dispose();
  mesh.material.map.dispose();
  mesh.material.dispose();
};

// A change made by another visitor with a writer token (hub mode): {action: add|edit|remove, section}.
// Moves of a section arrive as `move` messages, which books_vr.js applies.
const applyRemote = ({action, section}) => {
  if (!section || typeof section.id !== "string") {
    return;
  }
  const mesh = find(section.id);
  if (action === "remove") {
    if (mesh) {
      dispose(mesh);
    }
  } else if (action === "add" || action === "edit") {
    if (!mesh) {
      create(section);
    } else {
      if (section.title !== mesh.userData.name) {
        applyTitle(mesh, section.title);
        Selection.refresh(mesh);
      }
      if (mesh.parent === group) {
        // not while this visitor carries it
        mesh.position.set(...section.position);
        mesh.rotation.set(...section.rotation);
      }
    }
  }
};

// After a reconnection: make the room show the sections as the host has them now
const resync = async () => {
  try {
    const list = await call("list");
    const ids = new Set(list.map((s) => s.id));
    for (const mesh of [...signs.values()].filter((o) => !ids.has(o.userData.id))) {
      dispose(mesh);
    }
    for (const section of list) {
      // a sign whose move is still being saved keeps the place it has here (it would jump back, and a retry
      // would then send the old place)
      if (find(section.id) && isUnsaved("section", section.id)) {
        continue;
      }
      applyRemote({action: find(section.id) ? "edit" : "add", section});
    }
  } catch(err) {
    console.warn("Could not refresh the sections:", err.message);
  }
};

export const init = async (booksGroup, sectionCall) => {
  group = booksGroup;
  call = sectionCall;
  try {
    for (const section of await call("list")) {
      create(section);
    }
  } catch(err) {
    // the books are still usable without their sections
    console.error("Could not load the sections:", err.message);
  }
  if (typeof Hosts !== "undefined" && Hosts.isHub) {
    Hosts.events.onShared((m) => {
      if (m.t === "section") {
        applyRemote(m);
      }
    });
    let wasUp = null;
    Hosts.events.onState((up) => {
      if (up && wasUp === false) {
        resync();
      }
      wasUp = up;
    });
  }
};

export const add = async (title, position, rotation) => create(await call("add", {title, position, rotation}));

export const rename = async (mesh, title) => {
  await call("edit", {id: mesh.userData.id, title});
  applyTitle(mesh, title);
  Selection.refresh(mesh);
};

// position and rotation as read when the move ended (default: now)
export const save = (mesh, position = mesh.position.toArray(), rotation = mesh.rotation.toArray()) => call("edit", {
  id: mesh.userData.id,
  position,
  rotation: rotation.slice(0, 3)
});

export const remove = async (mesh) => {
  await call("remove", {id: mesh.userData.id});
  dispose(mesh);
};
