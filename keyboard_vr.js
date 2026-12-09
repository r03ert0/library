// keyboard_vr.js
// client-side code
// A small keyboard floating in front of the user, to type a name with the right laser.
// open(title, value, done) shows it; done(text) is called with the confirmed text.

import {Vector3} from './node_modules/three/build/three.module.js';
import {makePanel, drawPlate, headPose, roundedRect, THEME, FONT} from './panel.js';

const LETTERS = ["qwertyuiop", "asdfghjkl", "zxcvbnm"];
const SYMBOLS = ["1234567890", "@#|_&-+()/", "=*\"':;!?"];
const MAX = 60;
const WIDTH = 0.62;
const HEIGHT = 0.34;

const state = {title: "", text: "", shifted: false, symbols: false, done: null};
let panel = null;
const forward = new Vector3();

const type = (c) => {
  if (state.text.length < MAX) {
    state.text += state.shifted ? c.toUpperCase() : c;
    state.shifted = false;
  }
};

export const isOpen = () => Boolean(panel && panel.mesh.visible);

export const close = () => {
  panel.mesh.visible = false;
  state.done = null;
};

const confirm = () => {
  const text = state.text.trim();
  const {done} = state;
  if (!text) {
    return;
  }
  close();
  done(text);
};

// rows of keys; w is the width in letter keys
const layout = () => {
  const chars = (set) => [...set].map((c) => ({label: state.shifted ? c.toUpperCase() : c, w: 1, id: `k${c}`, onPress: () => type(c)}));
  const back = {label: "⌫", w: 1.5, id: "back", onPress: () => { state.text = state.text.slice(0, -1); }};
  const shift = {label: "⇧", w: 1.5, id: "shift", active: state.shifted, onPress: () => { state.shifted = !state.shifted; }};
  const rows = state.symbols
    ? [chars(SYMBOLS[0]), chars(SYMBOLS[1]), [...chars(SYMBOLS[2]), {...back, w: 2}]]
    : [chars(LETTERS[0]), [{gap: 0.5}, ...chars(LETTERS[1])], [shift, ...chars(LETTERS[2]), back]];
  rows.push([
    {label: state.symbols ? "abc" : "?123", w: 1.5, id: "mode", onPress: () => { state.symbols = !state.symbols; }},
    {label: ",", w: 1, id: "k,", onPress: () => type(",")},
    {label: "space", w: 4.5, id: "space", onPress: () => { if (state.text.length < MAX) { state.text += " "; } }},
    {label: ".", w: 1, id: "k.", onPress: () => type(".")},
    {label: "Done", w: 2, id: "done", active: state.text.trim() !== "", disabled: state.text.trim() === "", onPress: confirm}
  ]);

  return rows;
};

const draw = (g, p) => {
  const W = p.canvas.width;
  drawPlate(g, p);

  // title, cancel, and the text being typed
  const margin = 36;
  g.fillStyle = THEME.soft;
  g.font = `600 34px ${FONT}`;
  g.textAlign = "left";
  g.textBaseline = "middle";
  g.fillText(state.title, margin, 54);
  const titleWidth = g.measureText(state.title).width;
  g.font = `500 28px ${FONT}`;
  g.fillText("· squeeze to move", margin + titleWidth + 16, 54);
  p.button({x: W - margin - 130, y: 24, w: 130, h: 62}, {label: "Cancel", id: "cancel", size: 30, onPress: close});

  roundedRect(g, margin, 100, W - 2 * margin, 96, 20);
  g.fillStyle = "#0a1020";
  g.fill();
  // (the Cancel button above left the text centered)
  g.textAlign = "left";
  g.textBaseline = "middle";
  g.font = `600 52px ${FONT}`;
  g.fillStyle = THEME.text;
  const shown = state.text.length > 26 ? `…${state.text.slice(-25)}` : state.text;
  g.fillText(shown, margin + 28, 150);
  const caretX = margin + 28 + g.measureText(shown).width + 4;
  g.fillStyle = THEME.accent;
  g.fillRect(caretX, 122, 5, 52);

  // keys
  const rows = layout();
  const unit = (W - 2 * margin) / 10;
  const keyH = 104;
  const gap = 10;
  let y = 220;
  for (const row of rows) {
    const total = row.reduce((sum, k) => sum + (k.w || k.gap), 0);
    let x = margin + ((10 - total) * unit) / 2;
    for (const key of row) {
      if (key.gap) {
        x += key.gap * unit;
        continue;
      }
      p.button({x: x + gap / 2, y, w: key.w * unit - gap, h: keyH}, {size: key.label.length > 2 ? 32 : 46, ...key});
      x += key.w * unit;
    }
    y += keyH + gap;
  }
};

export const init = (scene) => {
  panel = makePanel({name: "keyboard", width: WIDTH, height: HEIGHT, draw});
  panel.mesh.visible = false;
  panel.draggable = true;
  panel.mesh.renderOrder = 900;
  scene.add(panel.mesh);
};

/**
 * Show the keyboard in front of the user
 * @param {string} title What is being named
 * @param {string} value Text to start from
 * @param {function(string): void} done Called with the confirmed text
 * @returns {void}
 */
export const open = (title, value, done) => {
  Object.assign(state, {title, text: value || "", shifted: !value, symbols: false, done});
  const {position, quaternion} = headPose();
  forward.set(0, 0, -1).applyQuaternion(quaternion);
  forward.y = 0;
  forward.normalize();
  panel.mesh.position.copy(position).addScaledVector(forward, 0.65);
  panel.mesh.position.y = position.y - 0.32;
  panel.mesh.lookAt(position);
  panel.mesh.rotateX(-0.3); // lean back, like a keyboard on a desk
  panel.mesh.visible = true;
  panel.render();
};

// redraw after the state changed under the laser
export const refresh = () => {
  if (isOpen()) {
    panel.render();
  }
};
