// books_vr.js
// client-side code

/* globals cameraRig */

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
  Raycaster, BoxBufferGeometry, Vector3, TextureLoader, LinearFilter, BackSide, Quaternion
} from './node_modules/three/build/three.module.js';

const loader = new TextureLoader();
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

const dbCall = (fn, args) => new Promise((resolve, reject) => {
  const callbackId = randomString();
  callStack[callbackId] = {resolve, reject};
  ws.send(`db ${callbackId} ${fn} ${JSON.stringify(args)}`);
});

// section headers (see sections_vr.js): same round trip, other message
export const sectionCall = (op, input = {}) => new Promise((resolve, reject) => {
  const callbackId = randomString();
  callStack[callbackId] = {resolve, reject};
  ws.send(`section ${callbackId} ${op} ${JSON.stringify(input)}`);
});

const websocketMessage = (msg) => {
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

export const books = () => dbCall("find", []);

export const openBook = ({title, path, url}) => {
  console.log("open book:", title);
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

export const displayBook = ({id, path, url, title, thumbnail, cover, position, rotation, color}) => {
  title = bookName({title, path, url});
  const geometry = new BoxBufferGeometry(0.15, 0.2, 0.05);
  color = "#" + (Math.random() * 0xfffff * 1e6).toString(16).slice(0, 6);

  let material;
  // ?covers=off in the address shows the generated covers only (to tell if the cover images are a problem)
  const coversOff = new URLSearchParams(location.search).get("covers") === "off";
  if (!coversOff && (cover || thumbnail)) {
    const key = path ? `path=${escape(path)}` : `url=${escape(url)}`;
    const imgUrl = cover
      ? `${location.origin}/?mode=cover&${key}`
      : `${location.href}?mode=image&path=${escape(thumbnail)}`;
    // no mipmaps: a book is a small thing on screen, and 176 mipmapped images are a lot of GPU memory
    const map = loader.load(imgUrl);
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
  for (const {_id: id, path, url, title, thumbnail, cover, position, rotation, color} of arr) {
    // one book that cannot be drawn must not hide the others
    try {
      displayBook({id, path, url, title, thumbnail, cover, position, rotation, color});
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
  ws = await liveServerSocket();
  setWS(ws);
  await addBooks(scene);
};
