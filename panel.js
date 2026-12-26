// panel.js
// client-side code
// Flat panels drawn on a canvas that the right laser can point at: the toolbox on the left hand and the
// keyboard. A panel is a plane whose texture is redrawn when its state changes; its buttons are
// recorded while drawing, so what is drawn and what can be pressed never disagree.

import {
  CanvasTexture, LinearFilter, Matrix4, Mesh, MeshBasicMaterial, PlaneBufferGeometry, Quaternion, Raycaster, Vector3, DoubleSide
} from './node_modules/three/build/three.module.js';

// Same palette as the book labels: ink-blue plate, gold for what is active
export const THEME = {
  plate: "rgba(14, 22, 40, 0.94)",
  edge: "#ffd34e",
  text: "#ffffff",
  soft: "#9db0cc",
  button: "#1f2f52",
  hover: "#33497d",
  accent: "#ffd34e",
  onAccent: "#0e1628",
  danger: "#ff8f84",
  off: "#5d6b85"
};
export const FONT = "\"Avenir Next\", \"Helvetica Neue\", \"Segoe UI\", system-ui, sans-serif";
const PIXELS_PER_METER = 2000;

const panels = [];
const raycaster = new Raycaster();
const tempMatrix = new Matrix4();
let current = null; // {panel, button} under the laser

export const roundedRect = (g, x, y, w, h, r) => {
  g.beginPath();
  if (g.roundRect) {
    g.roundRect(x, y, w, h, r);
  } else {
    g.rect(x, y, w, h);
  }
};

/**
 * Draw a button
 * @param {CanvasRenderingContext2D} g Context
 * @param {object} rect {x, y, w, h} in pixels
 * @param {object} opts label, active (gold), hover, disabled, danger, size (font px)
 * @returns {void}
 */
const drawButton = (g, {x, y, w, h}, {label, active, hover, disabled, danger, size = 34}) => {
  roundedRect(g, x, y, w, h, 18);
  g.fillStyle = active ? THEME.accent : hover ? THEME.hover : THEME.button;
  g.fill();
  if (hover && !active) {
    g.lineWidth = 4;
    g.strokeStyle = THEME.accent;
    g.stroke();
  }
  g.fillStyle = active ? THEME.onAccent : disabled ? THEME.off : danger ? THEME.danger : THEME.text;
  g.font = `600 ${size}px ${FONT}`;
  g.textAlign = "center";
  g.textBaseline = "middle";
  g.fillText(label, x + w / 2, y + h / 2 + 2);
};

/**
 * Make a panel
 * @param {object} spec name, width and height in meters, draw(g, panel) that lays out and calls panel.button()
 * @returns {object} The panel: {mesh, render, button, at, hover, size, setSize}.
 * size is {w, h} in canvas pixels; it changes with setSize()
 */
export const makePanel = ({name, width, height, draw}) => {
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(width * PIXELS_PER_METER);
  canvas.height = Math.round(height * PIXELS_PER_METER);
  const g = canvas.getContext("2d");
  const size = {w: canvas.width, h: canvas.height};
  const texture = new CanvasTexture(canvas);
  texture.generateMipmaps = false;
  texture.minFilter = LinearFilter;
  const mesh = new Mesh(
    new PlaneBufferGeometry(width, height),
    new MeshBasicMaterial({map: texture, transparent: true, side: DoubleSide})
  );
  mesh.name = name;

  const panel = {
    mesh, canvas, g, width, height, size, buttons: [], hover: null,
    render() {
      panel.buttons = [];
      g.clearRect(0, 0, size.w, size.h);
      draw(g, panel);
      texture.needsUpdate = true;
    },
    // draw a button and make it pressable: opts.id (unique), opts.onPress, plus the drawing options
    button(rect, opts) {
      drawButton(g, rect, {...opts, hover: panel.hover === opts.id});
      panel.buttons.push({rect, ...opts});
    },
    // a new width and height in meters: what is drawn keeps its size, there is just more or less room
    setSize(w, h) {
      panel.width = w;
      panel.height = h;
      mesh.geometry.dispose();
      mesh.geometry = new PlaneBufferGeometry(w, h);
      size.w = canvas.width = Math.round(w * PIXELS_PER_METER);
      size.h = canvas.height = Math.round(h * PIXELS_PER_METER);
      texture.dispose(); // the texture on the graphics card has the old size
      panel.render();
    },
    at(uv) {
      const x = uv.x * size.w;
      const y = (1 - uv.y) * size.h;

      return panel.buttons.find(({rect}) => x >= rect.x && x <= rect.x + rect.w && y >= rect.y && y <= rect.y + rect.h);
    }
  };
  mesh.userData.panel = panel;
  panels.push(panel);
  panel.render();

  return panel;
};

// The plate every panel starts with
export const drawPlate = (g, panel) => {
  roundedRect(g, 4, 4, panel.size.w - 8, panel.size.h - 8, 36);
  g.fillStyle = THEME.plate;
  g.fill();
  g.lineWidth = 6;
  g.strokeStyle = THEME.edge;
  g.stroke();
};

const setHover = (panel, id) => {
  if (panel.hover !== id) {
    panel.hover = id;
    panel.render();
  }
};

// --- laser ---

export const getIntersection = (controller) => {
  const targets = panels.filter((p) => p.mesh.visible && p.mesh.parent).map((p) => p.mesh);
  if (!targets.length) {
    return {distance: Infinity};
  }
  tempMatrix.identity().extractRotation(controller.matrixWorld);
  raycaster.ray.origin.setFromMatrixPosition(controller.matrixWorld);
  raycaster.ray.direction.set(0, 0, -1).applyMatrix4(tempMatrix);
  const [hit] = raycaster.intersectObjects(targets, false);

  return hit && hit.distance > 0 ? hit : {distance: Infinity};
};

export const intersectionStart = (hit) => {
  const panel = hit.object.userData.panel;
  const button = panel.at(hit.uv);
  const point = {x: hit.uv.x * panel.size.w, y: (1 - hit.uv.y) * panel.size.h};
  if (current && current.panel !== panel) {
    setHover(current.panel, null);
  }
  current = {panel, button, point};
  setHover(panel, button && !button.disabled ? button.id : null);
};

export const intersectionEnd = () => {
  if (current) {
    setHover(current.panel, null);
    current = null;
  }
};

// The panel under the laser, if any
export const hoveredPanel = () => (current ? current.panel : null);

// The trigger while the laser is on a panel. Returns true: a panel always takes the click.
export const press = () => {
  const button = current && current.button;
  if (button && !button.disabled && button.onPress) {
    button.onPress(current.point); // canvas pixels, for bars and sliders
    current.panel.render();
  }

  return true;
};

// --- where the head is (in the room's coordinates), for placing things in front of the user ---

const poseQuaternion = new Quaternion();
const poseScale = new Vector3();

/**
 * @returns {{position: Vector3, quaternion: Quaternion}} The pose of the camera that draws the scene
 */
export const headPose = () => {
  const {renderer} = window;
  const position = new Vector3();
  const quaternion = new Quaternion();
  const eyes = renderer.xr.isPresenting ? renderer.xr.getCamera().cameras : [];
  if (eyes.length) {
    // the head is halfway between the eyes
    const eye = new Vector3();
    for (const camera of eyes) {
      camera.matrixWorld.decompose(eye, quaternion, poseScale);
      position.add(eye);
    }
    position.divideScalar(eyes.length);
  } else {
    const camera = window.cameraRig.children.find((o) => o.isCamera);
    camera.updateWorldMatrix(true, false);
    camera.matrixWorld.decompose(position, quaternion, poseScale);
  }
  poseQuaternion.copy(quaternion);

  return {position, quaternion};
};
