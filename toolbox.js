// toolbox.js
// client-side code
// The toolbox floating above the left controller: choose what the trigger does (open, preview or
// select books), select all / none, and manage the section headers. The right laser presses its buttons.
// Button Y on the left controller shows or hides it.

import {Vector3} from './node_modules/three/build/three.module.js';
import {makePanel, drawPlate, headPose, roundedRect, THEME, FONT} from './panel.js';
import * as Selection from './selection.js';
import * as Sections from './sections_vr.js';
import * as Keyboard from './keyboard_vr.js';
import * as Undo from './undo.js';
import * as Anchor from './anchor_vr.js';
import {readOnly, canWrite, onWriteChange, owner, guestWrite, requestGuestWrite, isHub, saveState, onSaveChange, connected, onConnectionChange} from './books_vr.js';

const WIDTH = 0.26;
// shrinks the whole panel (buttons and text together); the layout below is drawn at full size
const SCALE = 0.55;
// in the hub there are two more rows: the button that starts the alignment to the real room (align_vr.js), and the
// "Guests can edit" switch (a switch for the owner, a status line for everybody else)
const EXTRA_ROW = isHub ? 200 : 0;
// (the row "Undo move" / "Anchor here" is 150 px: 0.075 m)
const HEIGHT = 0.415 + EXTRA_ROW / 2000;
const ROOM_ROW = 150;
const HIDE_BUTTON = 5; // xr-standard: Y on the left controller

let panel = null;
let booksGroup = null;
let mode = "open"; // what the trigger does on a book: "open", "preview" or "select"
let confirmDelete = false;
let confirmTimer = null;
let confirmAnchor = false;
let anchorTimer = null;
let anchorError = "";
let undoMove = () => {};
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

// two presses when it replaces an anchor: the first asks, the second anchors
const ANCHOR_LABEL = {
  off: "Anchor here", elsewhere: "Anchor here", searching: "Finding room…", on: "Re-anchor", unsupported: "No anchors"
};
const ANCHOR_STATE = {
  off: "not anchored", elsewhere: "not in this room", searching: "looking for the room", on: "anchored", unsupported: "not supported"
};
const anchorPress = () => {
  const replaces = Anchor.getStatus() !== "off";
  if (replaces && !confirmAnchor) {
    confirmAnchor = true;
    clearTimeout(anchorTimer);
    anchorTimer = setTimeout(() => {
      confirmAnchor = false;
      panel.render();
    }, 3000);

    return;
  }
  confirmAnchor = false;
  anchorError = "";
  Anchor.anchorHere().catch((err) => {
    anchorError = "Could not anchor";
    console.error("Could not anchor the library:", err.message);
    panel.render();
  });
};

// "Guests can edit": the host decides, so what is drawn is the value the host confirmed (the broadcast), never a guess.
// The owner gets a switch (a button whose face is drawn here: label on the left, slider on the right); everybody else a status line.
const drawGuestSwitch = (g, p, m, inner) => {
  const y = 698 + ROOM_ROW;
  const h = 76;
  const on = guestWrite();
  const state = on === null ? "..." : on ? "on" : "off";
  if (!owner()) {
    say(g, `Guests can edit: ${state}`, m, y + 46, {size: 24});

    return;
  }
  p.button({x: m, y, w: inner, h}, {
    label: "", id: "guests", disabled: on === null, onPress: () => {
      // the new value is shown when the host's answer comes back as a broadcast
      if (on !== null) {
        requestGuestWrite(!on);
      }
    }
  });
  say(g, "Guests can edit", m + 24, y + 48, {size: 28, color: THEME.text, weight: 600});
  const tw = 96;
  const th = 44;
  const tx = m + inner - 24 - tw;
  const ty = y + (h - th) / 2;
  roundedRect(g, tx, ty, tw, th, th / 2);
  g.fillStyle = on ? THEME.accent : THEME.off;
  g.fill();
  const knobX = on ? tx + tw - th / 2 : tx + th / 2;
  g.beginPath();
  g.arc(knobX, ty + th / 2, th / 2 - 6, 0, Math.PI * 2);
  g.fillStyle = on ? THEME.onAccent : THEME.text;
  g.fill();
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
  // green: the server answers. Without it moves are not saved and previews do not load
  const up = connected();
  const dotX = m + g.measureText("Toolbox").width + 26;
  g.beginPath();
  g.arc(dotX, 54, 11, 0, Math.PI * 2);
  g.fillStyle = up ? "#4ade80" : THEME.danger;
  g.fill();
  const count = [nBooks && `${nBooks} book${nBooks > 1 ? "s" : ""}`, nSections && `${nSections} section${nSections > 1 ? "s" : ""}`]
    .filter(Boolean).join(", ");
  if (up) {
    say(g, count ? `${count} selected` : "Nothing selected", W - m, 66, {align: "right", color: count ? THEME.accent : THEME.soft, size: 26});
  } else {
    say(g, "Offline, retrying…", W - m, 66, {align: "right", color: THEME.danger, size: 26, weight: 600});
  }

  say(g, "Trigger on a book", m, 124, {size: 24});
  const third = (inner - 24) / 3;
  [["open", "Open"], ["preview", "Preview"], ["select", "Select"]].forEach(([id, label], i) => {
    p.button({x: m + i * (third + 12), y: 138, w: third, h: 84}, {label, id, size: 30, active: mode === id, onPress: () => { mode = id; }});
  });

  p.button({x: m, y: 248, w: half, h: 84}, {
    label: "Select all", id: "all", onPress: () => Selection.selectAll(booksGroup)
  });
  p.button({x: m + half + 16, y: 248, w: half, h: 84}, {
    label: "Clear", id: "clear", disabled: Selection.count() === 0, onPress: () => Selection.clear()
  });

  if (readOnly && !canWrite()) {
    // a library seen through the hub with a read-only token: the section headers can be seen but not changed
    say(g, "Read-only library", m, 384, {size: 24});
    say(g, "Sections and positions are not saved.", m, 418, {size: 23});
  } else {
    say(g, readOnly ? "Section headers (shared)" : "Section headers", m, 384, {size: 24});
    p.button({x: m, y: 398, w: inner, h: 84}, {
      label: "+ New section", id: "new", onPress: () => Keyboard.open("New section", "", placeNewSection)
    });
    p.button({x: m, y: 498, w: half, h: 84}, {
      label: "Rename", id: "rename", disabled: nSections !== 1, onPress: renameSection
    });
    p.button({x: m + half + 16, y: 498, w: half, h: 84}, {
      label: confirmDelete ? "Sure?" : "Delete", id: "delete", danger: true, active: confirmDelete, disabled: nSections === 0, onPress: deleteSections
    });
  }

  const status = Anchor.getStatus();
  const writable = !(readOnly && !canWrite());
  say(g, `Room: ${anchorError || ANCHOR_STATE[status]}`, m, 634, {size: 24, color: status === "on" ? THEME.accent : THEME.soft});
  // whether every move is saved: do not leave while "Saving" is shown
  const {pending, failed} = saveState();
  const saving = failed ? `${failed} not saved` : pending ? `Saving… ${pending}` : "All saved";
  say(g, saving, W - m, 634, {size: 24, align: "right", color: failed ? THEME.danger : pending ? "#ffd34e" : THEME.soft});
  p.button({x: m, y: 648, w: half, h: 84}, {
    label: Undo.count() ? `Undo move (${Undo.count()})` : "Undo move", id: "undo",
    size: 28, disabled: Undo.count() === 0 || !writable, onPress: () => undoMove()
  });
  p.button({x: m + half + 16, y: 648, w: half, h: 84}, {
    label: confirmAnchor ? "Sure?" : ANCHOR_LABEL[status], id: "anchor", active: confirmAnchor, size: 28,
    disabled: status === "unsupported", onPress: anchorPress
  });

  if (isHub) {
    p.button({x: m, y: 598 + ROOM_ROW, w: inner, h: 84}, {
      label: "Align to the room", id: "align", onPress: () => { if (window.Align) { window.Align.open(); } }
    });
  }

  if (isHub) {
    drawGuestSwitch(g, p, m, inner);
  }

  g.font = `500 23px ${FONT}`;
  const hint = {
    open: "Trigger opens a book. Squeeze moves it. Y hides this.",
    preview: "Trigger previews a book. Squeeze moves it. Y hides this.",
    select: "Trigger adds or removes a book. Squeeze moves everything selected."
  }[mode];
  wrap(g, hint, inner).forEach((line, i) => say(g, line, m, 620 + ROOM_ROW + EXTRA_ROW + i * 30, {size: 23}));
};

export const init = (group, {undo} = {}) => {
  booksGroup = group;
  if (undo) {
    undoMove = undo;
  }
  panel = makePanel({name: "toolbox", width: WIDTH, height: HEIGHT, draw});
  // hovering above the controller, tilted back toward the eyes
  const tilt = -Math.PI / 2 + 0.6;
  panel.mesh.rotation.x = tilt;
  const up = new Vector3(0, Math.cos(tilt), Math.sin(tilt));
  panel.mesh.scale.setScalar(SCALE);
  panel.mesh.position.set(0, 0.07, 0).addScaledVector(up, SCALE * HEIGHT / 2);
  Selection.onChange(() => panel.render());
  Undo.onChange(() => panel.render());
  // the count changes many times a second while a big move is saved: draw at most every 250 ms
  let saveTimer = null;
  onSaveChange(() => {
    if (!saveTimer) {
      saveTimer = setTimeout(() => {
        saveTimer = null;
        panel.render();
      }, 250);
    }
  });
  Anchor.onChange(() => {
    anchorError = "";
    panel.render();
  });
  onConnectionChange(() => panel.render());
  // the right to write, the owner role and the guest switch change at runtime
  onWriteChange(() => panel.render());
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
