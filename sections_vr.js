// sections_vr.js
// client-side code
// Section headers: signs floating in the room to group books ("Statistics", ...). They live in the
// same group as the books, so they are hovered, selected and moved the same way (userData.kind = "section").
// The server keeps them in the `sections` collection.

import {
  CanvasTexture, DoubleSide, LinearFilter, Mesh, MeshBasicMaterial, PlaneBufferGeometry
} from './node_modules/three/build/three.module.js';
import {roundedRect, THEME, FONT} from './panel.js';
import * as Selection from './selection.js';

const HEIGHT = 0.16; // meters
const CANVAS_HEIGHT = 192;

let group = null;
let call = null;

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

  return mesh;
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
};

export const add = async (title, position, rotation) => create(await call("add", {title, position, rotation}));

export const rename = async (mesh, title) => {
  await call("edit", {id: mesh.userData.id, title});
  applyTitle(mesh, title);
  Selection.refresh(mesh);
};

export const save = (mesh) => call("edit", {
  id: mesh.userData.id,
  position: mesh.position.toArray(),
  rotation: [mesh.rotation.x, mesh.rotation.y, mesh.rotation.z]
});

export const remove = async (mesh) => {
  await call("remove", {id: mesh.userData.id});
  Selection.deselect(mesh);
  group.remove(mesh);
  mesh.geometry.dispose();
  mesh.material.map.dispose();
  mesh.material.dispose();
};
