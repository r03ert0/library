// selection.js
// client-side code
// The set of books (and section headers) the user has picked to work on together.
// A selected object wears a blue outline, distinct from the gold hover halo.

import {
  BackSide, BoxBufferGeometry, DoubleSide, Mesh, MeshBasicMaterial, PlaneBufferGeometry
} from './node_modules/three/build/three.module.js';

const COLOR = 0x5ab0ff;
const selected = new Set();
const listeners = [];
const boxGeometry = new BoxBufferGeometry(0.15, 0.2, 0.05);
const boxMaterial = new MeshBasicMaterial({color: COLOR, side: BackSide, transparent: true, opacity: 0.9});
const planeMaterial = new MeshBasicMaterial({color: COLOR, side: DoubleSide, transparent: true, opacity: 0.9});

const outline = (obj) => {
  let mesh;
  if (obj.userData.kind === "section") {
    const [w, h] = obj.userData.size;
    mesh = new Mesh(new PlaneBufferGeometry(w + 0.04, h + 0.04), planeMaterial);
    mesh.position.z = -0.003;
  } else {
    mesh = new Mesh(boxGeometry, boxMaterial);
    mesh.scale.set(1.14, 1.11, 1.9);
  }
  mesh.name = "selection";
  mesh.raycast = () => {};

  return mesh;
};

const dropOutline = (obj) => {
  const mesh = obj.getObjectByName("selection");
  if (mesh) {
    obj.remove(mesh);
    if (mesh.geometry !== boxGeometry) {
      mesh.geometry.dispose();
    }
  }
};

const changed = () => {
  for (const fn of listeners) {
    fn();
  }
};

export const onChange = (fn) => { listeners.push(fn); };
export const has = (obj) => selected.has(obj);
export const count = () => selected.size;
export const all = () => [...selected];
export const books = () => all().filter((o) => o.userData.kind !== "section");
export const sections = () => all().filter((o) => o.userData.kind === "section");

export const select = (obj) => {
  if (!selected.has(obj)) {
    selected.add(obj);
    obj.add(outline(obj));
    changed();
  }
};

export const deselect = (obj) => {
  if (selected.delete(obj)) {
    dropOutline(obj);
    changed();
  }
};

export const toggle = (obj) => {
  if (selected.has(obj)) {
    deselect(obj);
  } else {
    select(obj);
  }
};

export const clear = () => {
  for (const obj of selected) {
    dropOutline(obj);
  }
  selected.clear();
  changed();
};

// every book and every section header of the room
export const selectAll = (group) => {
  for (const obj of group.children) {
    if (obj.userData.id && !selected.has(obj)) {
      selected.add(obj);
      obj.add(outline(obj));
    }
  }
  changed();
};
export const selectAllBooks = selectAll; // old name

// a section was renamed (its size changed): draw its outline again
export const refresh = (obj) => {
  if (selected.has(obj)) {
    dropOutline(obj);
    obj.add(outline(obj));
  }
};
