// preview_vr.js
// client-side code
// The preview window of the VR room: a panel (50 x 70 cm at first, resized by dragging its
// bottom-right corner with the trigger) to leaf through
// a book without opening it on the tablet. There is one window: previewing another book shows it in the same place. The laser presses its
// buttons, the right thumbstick (up / down, laser on the window) turns pages, and squeeze carries it like
// the keyboard (see index.js).

/* globals Hosts */

import {Vector3, Ray, Matrix4} from './node_modules/three/build/three.module.js';
import {makePanel, drawPlate, headPose, hoveredPanel, roundedRect, THEME, FONT} from './panel.js';
import * as Books from './books_vr.js';
import * as Pages from './preview_pages.js';

const WIDTH = 0.5; // the first size, in meters
const HEIGHT = 0.7;
const MIN = {w: 0.36, h: 0.36};
const MAX = {w: 1.2, h: 1.5};
const PX = 2000; // canvas pixels per meter (see panel.js)
const REDRAW_MS = 60; // while resizing
const CACHE = 5; // rendered pages kept
const STICK_REPEAT_MS = 350;
const SIZE_KEY = "previewSize"; // the size chosen is remembered
let scene = null;
let panel = null;
let book = null;
let source = null;
let generation = 0; // a new book (or closing) makes everything started for the previous one obsolete
let index = 0;
let shown = null; // {index, canvas}: the page on screen, kept until the next one is ready
let message = "";
let busy = false;
let stickAt = 0;
let growTimer = null;
let drag = null; // while resizing: {x, y} from the point of the laser to the corner, and when last drawn
const cache = new Map();

const fileUrl = ({id, path, url}) => {
  if (Books.readOnly) {
    return Hosts.urls.file(id);
  }
  // the server decodes with unescape() (see library.js)
  const [key, value] = path ? ["path", path] : ["url", url];

  return `${location.origin}/viewer.html?mode=read&${key}=${encodeURIComponent(escape(value))}`;
};

// where the page goes, in canvas pixels
const area = () => ({x: 20, y: 122, w: panel.size.w - 40, h: panel.size.h - 304});

const redraw = () => {
  if (panel.mesh.visible) {
    panel.render();
  }
};

// render the page asked for (and then its neighbour), one at a time
const refresh = async () => {
  if (busy || !source) {
    return;
  }
  busy = true;
  const mine = generation;
  const doc = source;
  const get = async (i, {w, h}) => {
    const key = `${i}@${w}x${h}`;
    if (!cache.has(key)) {
      const canvas = await doc.render(i, w, h);
      if (mine !== generation) {
        return null;
      }
      cache.set(key, canvas);
      if (cache.size > CACHE) {
        cache.delete(cache.keys().next().value);
      }
    }

    return cache.get(key);
  };
  try {
    // while the window is being resized the page on screen is only stretched: rendered again at the end
    while (mine === generation && !drag) {
      const wanted = index;
      const {w, h} = area();
      const canvas = await get(wanted, {w, h});
      if (mine !== generation) {
        break;
      }
      if (wanted !== index || w !== area().w || h !== area().h) {
        continue;
      }
      shown = {index: wanted, canvas};
      message = "";
      redraw();
      if (wanted + 1 < doc.count()) {
        await get(wanted + 1, {w, h});
      }
      if (wanted === index && w === area().w && h === area().h) {
        break;
      }
    }
  } catch(err) {
    if (mine === generation) {
      console.error("Preview:", err.message);
      shown = null;
      message = "This page could not be shown";
      redraw();
    }
  }
  if (mine === generation) {
    busy = false;
  }
};

const goTo = (page) => {
  if (!source) {
    return;
  }
  const wanted = Math.max(0, Math.min(source.count() - 1, page));
  if (wanted !== index) {
    index = wanted;
    redraw();
    refresh();
  }
};

// a new size, the top-left corner staying where it is
const setSize = (w, h) => {
  const {mesh} = panel;
  const offset = new Vector3((w - panel.width) / 2, (panel.height - h) / 2, 0).applyQuaternion(mesh.quaternion);
  mesh.position.add(offset);
  panel.setSize(w, h);
};

export const isResizing = () => Boolean(drag);

// the trigger is let go (or the hand is lost): the size stays, and the page is rendered for it
export const endResize = () => {
  if (!drag) {
    return false;
  }
  drag = null;
  localStorage.setItem(SIZE_KEY, JSON.stringify([panel.width, panel.height]));
  panel.render();
  refresh();

  return true;
};

const startResize = (point) => {
  drag = {x: (panel.size.w - point.x) / PX, y: (point.y - panel.size.h) / PX, at: 0};
};

// the corner follows the point where the laser crosses the plane of the window
const resize = (controller) => {
  const {mesh} = panel;
  mesh.updateMatrixWorld();
  const toWindow = new Matrix4().copy(mesh.matrixWorld).invert()
    .multiply(controller.matrixWorld);
  const ray = new Ray(new Vector3(), new Vector3(0, 0, -1)).applyMatrix4(toWindow);
  const distance = -ray.origin.z / ray.direction.z;
  if (!(distance > 0) || performance.now() - drag.at < REDRAW_MS) {
    return;
  }
  const hit = ray.at(distance, new Vector3());
  const line = controller.getObjectByName("line");
  if (line) {
    line.scale.z = distance;
  }
  // in whole centimeters; the bottom does not go into the floor
  const clamp = (v, min, max) => Math.round(Math.max(min, Math.min(max, v)) * 100) / 100;
  const top = mesh.position.y + panel.height / 2;
  const w = clamp(hit.x + drag.x + panel.width / 2, MIN.w, MAX.w);
  const h = clamp(panel.height / 2 - (hit.y + drag.y), MIN.h, Math.max(MIN.h, Math.min(MAX.h, top)));
  if (w !== panel.width || h !== panel.height) {
    drag.at = performance.now();
    setSize(w, h);
  }
};

const release = () => {
  generation += 1;
  drag = null;
  if (source) {
    Promise.resolve(source.destroy()).catch(() => {});
  }
  source = null;
  shown = null;
  busy = false;
  cache.clear();
};

export const close = () => {
  release();
  book = null;
  if (panel) {
    panel.mesh.visible = false;
  }
};

const fit = (g, text, width) => {
  if (g.measureText(text).width <= width) {
    return text;
  }
  let n = text.length;
  while (n > 1 && g.measureText(`${text.slice(0, n)}…`).width > width) {
    n -= 1;
  }

  return `${text.slice(0, n)}…`;
};

const draw = (g, p) => {
  drawPlate(g, p);
  if (!book) {
    return;
  }
  g.textBaseline = "middle";
  g.textAlign = "left";
  g.font = `700 36px ${FONT}`;
  g.fillStyle = THEME.text;
  const W = p.size.w;
  const H = p.size.h;
  g.fillText(fit(g, book.title, W - 340), 32, 66);
  p.button({x: W - 280, y: 26, w: 160, h: 80}, {label: "Open", id: "open", onPress: () => Books.openBook(book)});
  p.button({x: W - 108, y: 26, w: 84, h: 80}, {label: "✕", id: "close", size: 40, onPress: close});

  const space = area();
  if (shown) {
    const {canvas} = shown;
    const scale = Math.min(space.w / canvas.width, space.h / canvas.height);
    const w = canvas.width * scale;
    const h = canvas.height * scale;
    g.drawImage(canvas, space.x + (space.w - w) / 2, space.y + (space.h - h) / 2, w, h);
  } else {
    g.fillStyle = THEME.soft;
    g.font = `500 34px ${FONT}`;
    g.textAlign = "center";
    g.fillText(message, space.x + space.w / 2, space.y + space.h / 2);
  }

  // the corner to resize by: held with the trigger
  const corner = {x: W - 80, y: H - 78, w: 68, h: 66};
  p.button(corner, {label: "", id: "resize", active: Boolean(drag), onPress: startResize});
  g.strokeStyle = drag ? THEME.onAccent : THEME.accent;
  g.lineWidth = 5;
  g.beginPath();
  for (const d of [14, 30, 46]) {
    g.moveTo(W - 22 - d, H - 22);
    g.lineTo(W - 22, H - 22 - d);
  }
  g.stroke();

  const count = source ? source.count() : 0;
  const first = index <= 0;
  const last = index >= count - 1;
  // a narrow window has no room for the jumps of ten pages
  const wide = W >= 900;
  const inner = wide ? 166 : 24;
  const buttons = [
    {x: inner, w: 210, label: "‹ Prev", id: "prev", disabled: first, onPress: () => goTo(index - 1)},
    {x: W - inner - 210, w: 210, label: "Next ›", id: "next", disabled: last, onPress: () => goTo(index + 1)}
  ];
  if (wide) {
    buttons.push(
      {x: 24, w: 130, label: "−10", id: "back10", disabled: first, onPress: () => goTo(index - 10)},
      {x: W - 154, w: 130, label: "+10", id: "next10", disabled: last, onPress: () => goTo(index + 10)}
    );
  }
  for (const {x, w, ...opts} of buttons) {
    p.button({x, y: H - 168, w, h: 86}, opts);
  }
  if (!source) {
    return;
  }
  // a "+" while the pages of an epub are still being set
  g.fillStyle = shown && shown.index === index ? THEME.text : THEME.soft;
  g.font = `600 36px ${FONT}`;
  g.textAlign = "center";
  g.textBaseline = "middle";
  g.fillText(`${index + 1} / ${count}${source.complete() ? "" : "+"}`, W / 2, H - 123);

  // the bar: press anywhere on it to jump there
  const bar = {x: 24, y: H - 70, w: W - 116, h: 48};
  const track = {x: 48, w: W - 164};
  p.button(bar, {
    label: "", id: "bar", onPress: (point) => goTo(Math.round((point.x - track.x) / track.w * (count - 1)))
  });
  roundedRect(g, track.x, bar.y + 20, track.w, 8, 4);
  g.fillStyle = THEME.off;
  g.fill();
  g.beginPath();
  g.arc(track.x + (count > 1 ? index / (count - 1) : 0) * track.w, bar.y + 24, 16, 0, Math.PI * 2);
  g.fillStyle = THEME.accent;
  g.fill();
};

// in front of the user, a little to the right so that the shelves stay within reach of the laser
const place = () => {
  const {position, quaternion} = headPose();
  const ahead = new Vector3(0, 0, -1).applyQuaternion(quaternion);
  ahead.y = 0;
  ahead.normalize().applyAxisAngle(new Vector3(0, 1, 0), -0.4);
  panel.mesh.position.copy(position).addScaledVector(ahead, 0.9);
  panel.mesh.position.y = Math.max(panel.height / 2 + 0.1, position.y - 0.15);
  panel.mesh.lookAt(position);
};

// left behind (after a teleport or a turn): more than 2.5 m away or well outside the view
const outOfSight = () => {
  const {position, quaternion} = headPose();
  const to = panel.mesh.position.clone().sub(position);

  return to.length() > 2.5 || to.angleTo(new Vector3(0, 0, -1).applyQuaternion(quaternion)) > 1.3;
};

/**
 * Show a book in the preview window
 * @param {object} data {id, title, path, url}
 * @returns {Promise<void>} Once the book is open (or has failed to)
 */
export const open = async (data) => {
  if (!panel) {
    panel = makePanel({name: "preview", width: WIDTH, height: HEIGHT, draw});
    panel.draggable = true;
    const saved = JSON.parse(localStorage.getItem(SIZE_KEY) || "null");
    if (Array.isArray(saved) && saved[0] > 0 && saved[1] > 0) {
      panel.setSize(saved[0], saved[1]);
    }
    panel.mesh.visible = false;
    scene.add(panel.mesh);
  }
  if (!panel.mesh.visible || outOfSight()) {
    place();
  }
  panel.mesh.visible = true;
  if (book && book.id === data.id && source) {
    return; // already there, on the page it was left
  }
  release();
  const mine = generation;
  book = {...data, title: data.title || "Untitled"};
  index = 0;
  message = "Loading…";
  panel.render();
  try {
    // the page count of an epub grows chapter by chapter: drawn at most twice a second
    const opened = await Pages.openBook(fileUrl(book), {onGrow: () => {
      if (mine === generation && !growTimer) {
        growTimer = setTimeout(() => {
          growTimer = null;
          if (book) {
            redraw();
          }
        }, 500);
      }
    }});
    if (mine !== generation) {
      Promise.resolve(opened.destroy()).catch(() => {});

      return;
    }
    source = opened;
    panel.render();
    await refresh();
  } catch(err) {
    if (mine !== generation) {
      return;
    }
    console.error("Preview:", book.title, err.message);
    message = "No preview for this book";
    redraw();
  }
};

// the laser is on the window: the thumbstick then turns its pages
export const isPointed = () => Boolean(panel && panel.mesh.visible && hoveredPanel() === panel);

export const getPanel = () => panel;

// every frame while nothing is carried: the corner being dragged, else right thumbstick up / down
export const update = (controller) => {
  if (drag) {
    resize(controller);

    return;
  }
  const session = window.renderer.xr.getSession();
  if (!session || !isPointed()) {
    stickAt = 0;

    return;
  }
  for (const input of session.inputSources) {
    if (input && input.handedness === "right" && input.gamepad) {
      const y = input.gamepad.axes[3] || 0;
      if (Math.abs(y) < 0.6) {
        stickAt = 0;
      } else if (performance.now() - stickAt > STICK_REPEAT_MS) {
        stickAt = performance.now();
        goTo(index + Math.sign(y));
      }
    }
  }
};

export const init = (aScene) => {
  scene = aScene;
};
