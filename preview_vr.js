// preview_vr.js
// client-side code
// The preview window of the VR room: a 50 x 70 cm panel to leaf through a book without opening it on the
// tablet. There is one window: previewing another book shows it in the same place. The laser presses its
// buttons, the right thumbstick (up / down, laser on the window) turns pages, and squeeze carries it like
// the keyboard (see index.js).

/* globals Hosts */

import {Vector3} from './node_modules/three/build/three.module.js';
import {makePanel, drawPlate, headPose, hoveredPanel, roundedRect, THEME, FONT} from './panel.js';
import * as Books from './books_vr.js';
import * as Pages from './preview_pages.js';

const WIDTH = 0.5;
const HEIGHT = 0.7;
const AREA = {x: 20, y: 122, w: 960, h: 1096}; // where the page goes, in canvas pixels
const CACHE = 5; // rendered pages kept
const STICK_REPEAT_MS = 350;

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
const cache = new Map();

const fileUrl = ({id, path, url}) => {
  if (Books.readOnly) {
    return Hosts.urls.file(id);
  }
  // the server decodes with unescape() (see library.js)
  const [key, value] = path ? ["path", path] : ["url", url];

  return `${location.origin}/viewer.html?mode=read&${key}=${encodeURIComponent(escape(value))}`;
};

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
  const get = async (i) => {
    if (!cache.has(i)) {
      const canvas = await doc.render(i, AREA.w, AREA.h);
      if (mine !== generation) {
        return null;
      }
      cache.set(i, canvas);
      if (cache.size > CACHE) {
        cache.delete(cache.keys().next().value);
      }
    }

    return cache.get(i);
  };
  try {
    while (mine === generation) {
      const wanted = index;
      const canvas = await get(wanted);
      if (mine !== generation) {
        break;
      }
      if (wanted !== index) {
        continue;
      }
      shown = {index: wanted, canvas};
      message = "";
      redraw();
      if (wanted + 1 < doc.count()) {
        await get(wanted + 1);
      }
      if (wanted === index) {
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

const release = () => {
  generation += 1;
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
  g.fillText(fit(g, book.title, 660), 32, 66);
  p.button({x: 720, y: 26, w: 160, h: 80}, {label: "Open", id: "open", onPress: () => Books.openBook(book)});
  p.button({x: 892, y: 26, w: 84, h: 80}, {label: "✕", id: "close", size: 40, onPress: close});

  if (shown) {
    const {canvas} = shown;
    g.drawImage(canvas, AREA.x + (AREA.w - canvas.width) / 2, AREA.y + (AREA.h - canvas.height) / 2);
  } else {
    g.fillStyle = THEME.soft;
    g.font = `500 34px ${FONT}`;
    g.textAlign = "center";
    g.fillText(message, AREA.x + AREA.w / 2, AREA.y + AREA.h / 2);
  }

  const count = source ? source.count() : 0;
  const first = index <= 0;
  const last = index >= count - 1;
  const buttons = [
    {x: 24, w: 130, label: "−10", id: "back10", disabled: first, onPress: () => goTo(index - 10)},
    {x: 166, w: 210, label: "‹ Prev", id: "prev", disabled: first, onPress: () => goTo(index - 1)},
    {x: 624, w: 210, label: "Next ›", id: "next", disabled: last, onPress: () => goTo(index + 1)},
    {x: 846, w: 130, label: "+10", id: "next10", disabled: last, onPress: () => goTo(index + 10)}
  ];
  for (const {x, w, ...opts} of buttons) {
    p.button({x, y: 1232, w, h: 86}, opts);
  }
  if (!source) {
    return;
  }
  // a "+" while the pages of an epub are still being set
  g.fillStyle = shown && shown.index === index ? THEME.text : THEME.soft;
  g.font = `600 36px ${FONT}`;
  g.textAlign = "center";
  g.textBaseline = "middle";
  g.fillText(`${index + 1} / ${count}${source.complete() ? "" : "+"}`, 500, 1277);

  // the bar: press anywhere on it to jump there
  const bar = {x: 24, y: 1330, w: 952, h: 48};
  const track = {x: 48, w: 904};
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
  panel.mesh.position.y = Math.max(0.45, position.y - 0.15);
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

// every frame while nothing is carried: right thumbstick up / down
export const update = () => {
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
