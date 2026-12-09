// toolbox.js
// client-side code
// The toolbox floating above the left controller: choose what the trigger does (open or select
// books), select all / none, and manage the section headers. The right laser presses its buttons.
// Button Y on the left controller shows or hides it.

import {Vector3} from './node_modules/three/build/three.module.js';
import {makePanel, drawPlate, headPose, THEME, FONT} from './panel.js';
import * as Selection from './selection.js';
import * as Sections from './sections_vr.js';
import * as Keyboard from './keyboard_vr.js';

const WIDTH = 0.26;
const HEIGHT = 0.34;
const HIDE_BUTTON = 5; // xr-standard: Y on the left controller

let panel = null;
let booksGroup = null;
let mode = "open"; // what the trigger does on a book: "open" or "select"
let confirmDelete = false;
let confirmTimer = null;
let hideDown = false;

export const getMode = () => mode;

const say = (g, text, x, y, {size = 26, color = THEME.soft, align = "left", weight = 500} = {}) => {
  g.fillStyle = color;
  g.font = `${weight} ${size}px ${FONT}`;
  g.textAlign = align;
  g.textBaseline = "alphabetic";
  g.fillText(text, x, y);
};

// wrap a hint on the panel's width
const wrap = (g, text, width) => {
  const lines = [];
  let line = "";
  for (const word of text.split(" ")) {
    const test = line ? `${line} ${word}` : word;
    if (line && g.measureText(test).width > width) {
      lines.push(line);
      line = word;
    } else {
      line = test;
    }
  }
  lines.push(line);

  return lines;
};

const placeNewSection = async (title) => {
  const {position, quaternion} = headPose();
  const ahead = new Vector3(0, 0, -1).applyQuaternion(quaternion);
  ahead.y = 0;
  ahead.normalize();
  const at = position.clone().addScaledVector(ahead, 1.1);
  const facing = Math.atan2(position.x - at.x, position.z - at.z);
  try {
    const mesh = await Sections.add(title, [at.x, position.y - 0.1, at.z], [0, facing, 0]);
    Selection.clear();
    Selection.select(mesh);
  } catch(err) {
    console.error("Could not add the section:", err.message);
  }
};

const renameSection = () => {
  const [mesh] = Selection.sections();
  Keyboard.open("Rename section", mesh.userData.name, (title) => {
    Sections.rename(mesh, title).catch((err) => console.error("Could not rename the section:", err.message));
  });
};

// two presses: the first asks, the second deletes
const deleteSections = () => {
  if (!confirmDelete) {
    confirmDelete = true;
    clearTimeout(confirmTimer);
    confirmTimer = setTimeout(() => {
      confirmDelete = false;
      panel.render();
    }, 3000);

    return;
  }
  confirmDelete = false;
  for (const mesh of Selection.sections()) {
    Sections.remove(mesh).catch((err) => console.error("Could not delete the section:", err.message));
  }
};

const draw = (g, p) => {
  drawPlate(g, p);
  const W = p.canvas.width;
  const m = 28;
  const inner = W - 2 * m;
  const half = (inner - 16) / 2;
  const nBooks = Selection.books().length;
  const nSections = Selection.sections().length;

  say(g, "Toolbox", m, 66, {size: 36, color: THEME.text, weight: 700});
  const count = [nBooks && `${nBooks} book${nBooks > 1 ? "s" : ""}`, nSections && `${nSections} section${nSections > 1 ? "s" : ""}`]
    .filter(Boolean).join(", ");
  say(g, count ? `${count} selected` : "Nothing selected", W - m, 66, {align: "right", color: count ? THEME.accent : THEME.soft, size: 26});

  say(g, "Trigger on a book", m, 124, {size: 24});
  p.button({x: m, y: 138, w: half, h: 84}, {label: "Open", id: "open", active: mode === "open", onPress: () => { mode = "open"; }});
  p.button({x: m + half + 16, y: 138, w: half, h: 84}, {label: "Select", id: "select", active: mode === "select", onPress: () => { mode = "select"; }});

  p.button({x: m, y: 248, w: half, h: 84}, {
    label: "Select all", id: "all", onPress: () => Selection.selectAllBooks(booksGroup)
  });
  p.button({x: m + half + 16, y: 248, w: half, h: 84}, {
    label: "Clear", id: "clear", disabled: Selection.count() === 0, onPress: () => Selection.clear()
  });

  say(g, "Section headers", m, 384, {size: 24});
  p.button({x: m, y: 398, w: inner, h: 84}, {
    label: "+ New section", id: "new", onPress: () => Keyboard.open("New section", "", placeNewSection)
  });
  p.button({x: m, y: 498, w: half, h: 84}, {
    label: "Rename", id: "rename", disabled: nSections !== 1, onPress: renameSection
  });
  p.button({x: m + half + 16, y: 498, w: half, h: 84}, {
    label: confirmDelete ? "Sure?" : "Delete", id: "delete", danger: true, active: confirmDelete, disabled: nSections === 0, onPress: deleteSections
  });

  g.font = `500 23px ${FONT}`;
  const hint = mode === "select"
    ? "Trigger adds or removes a book. Squeeze moves everything selected."
    : "Trigger opens a book. Squeeze moves it. Y hides this.";
  wrap(g, hint, inner).forEach((line, i) => say(g, line, m, 620 + i * 30, {size: 23}));
};

export const init = (group) => {
  booksGroup = group;
  panel = makePanel({name: "toolbox", width: WIDTH, height: HEIGHT, draw});
  // hovering above the controller, tilted back toward the eyes
  const tilt = -Math.PI / 2 + 0.6;
  panel.mesh.rotation.x = tilt;
  const up = new Vector3(0, Math.cos(tilt), Math.sin(tilt));
  panel.mesh.position.set(0, 0.07, 0).addScaledVector(up, HEIGHT / 2);
  Selection.onChange(() => panel.render());
};

export const attach = (grip) => {
  grip.add(panel.mesh);
};

// every frame: the Y button shows or hides the toolbox
export const update = () => {
  const session = window.renderer.xr.getSession();
  if (!session || !panel) {
    return;
  }
  for (const source of session.inputSources) {
    if (source && source.handedness === "left" && source.gamepad) {
      const button = source.gamepad.buttons[HIDE_BUTTON];
      const down = Boolean(button && button.pressed);
      if (down && !hideDown) {
        panel.mesh.visible = !panel.mesh.visible;
      }
      hideDown = down;
    }
  }
};
