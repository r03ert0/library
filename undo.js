// undo.js
// client-side code
// Undo for moves: before the squeeze carries books or section headers, their poses are recorded; the toolbox's
// "Undo move" button puts the last moved group back where it was (and saves it again). Moves that change
// nothing (a squeeze without moving) are not kept. The history lasts for the page, MAX_STEPS steps.

const MAX_STEPS = 30;
const MIN_CHANGE = 0.001; // metres or radians: below this, the squeeze did not move anything

const steps = [];
const listeners = [];
let pending = null;

const changed = () => {
  for (const fn of listeners) {
    fn();
  }
};

const poseOf = (obj) => ({obj, position: obj.position.clone(), rotation: obj.rotation.clone()});

const differs = ({obj, position, rotation}) => obj.position.distanceTo(position) > MIN_CHANGE ||
  Math.abs(obj.rotation.x - rotation.x) > MIN_CHANGE ||
  Math.abs(obj.rotation.y - rotation.y) > MIN_CHANGE ||
  Math.abs(obj.rotation.z - rotation.z) > MIN_CHANGE;

export const onChange = (fn) => { listeners.push(fn); };
export const count = () => steps.length;

// before a carry: the objects are still in the books group, so their pose is the one that is saved
export const begin = (objects) => {
  pending = objects.map(poseOf);
};

// after the carry, once the objects are back in the books group
export const commit = () => {
  const step = pending;
  pending = null;
  if (!step || !step.some(differs)) {
    return;
  }
  steps.push(step);
  if (steps.length > MAX_STEPS) {
    steps.shift();
  }
  changed();
};

// puts the last moved objects back; save(obj) saves each one. Objects removed since then are skipped.
export const undo = (save) => {
  const step = steps.pop();
  if (!step) {
    return;
  }
  for (const {obj, position, rotation} of step) {
    if (!obj.parent) {
      continue;
    }
    obj.position.copy(position);
    obj.rotation.copy(rotation);
    save(obj);
  }
  changed();
};
