// index.js
// client-side code

import * as Books from "./books_vr.js";
import * as Move from "./move.js";
import * as Teleport from "./teleport.js";
import * as Tractor from "./tractor.js";
import {VRButton} from './node_modules/three/examples/jsm/webxr/VRButton.js';
import {ARButton} from './ARButton.js';
import {OrbitControls} from './node_modules/three/examples/jsm/controls/OrbitControls.js';
import {XRControllerModelFactory} from './node_modules/three/examples/jsm/webxr/XRControllerModelFactory.js';
import {addRoom} from "./room.js";
import * as planes from './planes.js';
import * as Panel from './panel.js';
import * as Selection from './selection.js';
import * as Sections from './sections_vr.js';
import * as Keyboard from './keyboard_vr.js';
import * as Toolbox from './toolbox.js';
import * as Presence from './presence_vr.js';
import * as Undo from './undo.js';
import * as Anchor from './anchor_vr.js';
import * as Preview from './preview_vr.js';
// (align_vr.js is imported dynamically in hub mode only)

let camera, cameraRig, controls, renderer, scene;
let controller1, controller2;
let controllerGrip1, controllerGrip2;
let rightHand = null;
let leftHand = null;
let debounce;
const intersectionFunctions = [];
const updateFunctions = [];
const rightHandSelectStartFunctions = [];
const rightHandSelectEndFunctions = [];

let useVR = true;
let usePassthrough = true;

THREE.Cache.enabled = false;

const indexOfMinimumIntersectionDistance = (intersections) => {
  let minDistance = Infinity;
  let indexMin;
  for(let i=0; i<intersections.length; i++) {
    const intersection = intersections[i];
    if(intersection.distance < minDistance) {
      minDistance = intersection.distance;
      indexMin = i;
    }
  }

  return indexMin;
};

let prevIndexMin = -1;
const handleIntersections = () => {
  // while a book is being moved, keep it selected whatever the ray crosses
  // (nor anything else while the corner of the preview window is dragged)
  if (Move.moving === true || Preview.isResizing()) {
    return;
  }

  const line = rightHand.getObjectByName( 'line' );

  // return if no laser
  if (typeof line === "undefined") {
    return;
  }

  // set laser length to maximum
  line.scale.z = line.userData.maxRayLength;

  // call all intersection functions
  const intersections = intersectionFunctions.map(
    (intersectionFunction) => intersectionFunction.getIntersection()
  );
  const indexMin = indexOfMinimumIntersectionDistance(intersections);

  if(indexMin >= 0 ) {
    // if intersection, adjust the laser length
    line.scale.z = intersections[indexMin].distance;

    // call the corresponding intersectionStart function
    intersectionFunctions[indexMin].intersectionStart(intersections[indexMin]);

    // if the intersected object is not the same as before, call
    // intersectionEnd on the previous one
    if(prevIndexMin >= 0 && indexMin !== prevIndexMin && intersectionFunctions[prevIndexMin].intersectionEnd) {
      intersectionFunctions[prevIndexMin].intersectionEnd();
    }

    // remember the intersected object
    prevIndexMin = indexMin;
  } else if (prevIndexMin >= 0 && intersectionFunctions[prevIndexMin].intersectionEnd) {
    // if there no intersection, but there was one before,
    // call intersectionEnd on that object
    intersectionFunctions[prevIndexMin].intersectionEnd();
    prevIndexMin = -1;
  }
};

const handleUpdates = () => {
  for(const func of updateFunctions) {
    func();
  }
};

// right hand trigger start
const handleRightHandSelectStart = (e) => {
  // a release that never came: this press ends the resize
  if (Preview.endResize()) { return; }
  if (e.timeStamp - debounce < 100) { return; }
  debounce = e.timeStamp;

  for(const func of rightHandSelectStartFunctions) {
    if (func()) {
      return;
    }
  }
};

// right hand trigger end
const handleRightHandSelectEnd = (e) => {
  // not debounced: a short press must let go of the corner too
  if (Preview.endResize()) { return; }
  if (e.timeStamp - debounce < 100) { return; }
  debounce = e.timeStamp;

  for(const func of rightHandSelectEndFunctions) {
    if (func()) {
      return;
    }
  }
};

// What the squeeze is holding: one book, or every selected book at once (carried in a temporary group)
let grabbed = null; // {objects, carrier, parent}

const saveMoved = (obj) => {
  // removed (by somebody else) while it was carried: nothing to save
  if (obj.userData.removed) {
    Books.forget(obj);

    return;
  }
  // a library seen through the hub: a writer's move is saved by the host and shown to the others
  // (final move, see books_vr.js); for anybody else it stays in this scene
  if (Books.readOnly) {
    Books.shareFinal(obj);

    return;
  }
  // the pose is read now: a later move of the same object must not change what this write sends
  const position = obj.position.toArray();
  const rotation = obj.rotation.toArray();
  Books.trackLocal(() => (obj.userData.kind === "section"
    ? Sections.save(obj, position, rotation)
    : Books.updateDB(obj.userData.id, {position, rotation})));
};

const handleRightHandSqueezeStart = () => {
  if (Move.moving === true || Preview.isResizing()) {
    return;
  }

  // squeezing a movable panel (the keyboard) carries it
  const panel = Panel.hoveredPanel();
  if (!Books.selectedBook && panel && panel.draggable) {
    grabbed = {objects: [], carrier: panel.mesh, parent: scene};
    Move.startMoving(grabbed.carrier, rightHand);

    return;
  }
  if (!Books.selectedBook) {
    return;
  }

  const target = Books.selectedBook;
  const objects = Selection.has(target) && Selection.count() > 1 ? Selection.all() : [target];
  Undo.begin(objects);
  if (objects.length === 1) {
    grabbed = {objects, carrier: target, parent: Books.booksGroup};
  } else {
    // the group sits where the hovered book is, so that it is the one under the hand
    const carrier = new THREE.Group();
    carrier.position.copy(target.position);
    Books.booksGroup.add(carrier);
    for (const obj of objects) {
      carrier.attach(obj);
    }
    grabbed = {objects, carrier, parent: Books.booksGroup};
  }
  Move.startMoving(grabbed.carrier, rightHand);
  Books.carryStart(objects);
};

const handleRightHandSqueezeEnd = () => {
  if (Move.moving === false || !grabbed) {
    return;
  }

  const {objects, carrier, parent} = grabbed;
  grabbed = null;
  Move.stopMoving(carrier, parent);
  if (objects.length > 1) {
    for (const obj of objects) {
      Books.booksGroup.attach(obj);
    }
    Books.booksGroup.remove(carrier);
  }
  // a section header deleted by somebody else while it was carried: put back above, it must go again
  for (const obj of objects) {
    if (obj.userData.removed && obj.parent) {
      obj.parent.remove(obj);
    }
  }
  objects.forEach(saveMoved);
  Undo.commit();
};

// toolbox "Undo move": the last carried objects go back where they were (not while carrying something)
const undoMove = () => {
  if (Move.moving === false) {
    Undo.undo(saveMoved);
  }
};

const handleLeftHandSelectStart = () => {};

const handleLeftHandSelectEnd = () => {};

const RIGHT_EVENTS = {
  selectstart: handleRightHandSelectStart,
  selectend: handleRightHandSelectEnd,
  squeezestart: handleRightHandSqueezeStart,
  squeezeend: handleRightHandSqueezeEnd
};

// the laser (a child of the right controller), created once per controller
const ensureLaser = (controller) => {
  let line = controller.getObjectByName('line');
  if (!line) {
    const geometry = new THREE.BufferGeometry().setFromPoints( [new THREE.Vector3( 0, 0, 0 ), new THREE.Vector3( 0, 0, -1 )] );
    line = new THREE.Line( geometry );
    line.name = 'line';
    line.userData.maxRayLength = 5;
    controller.add(line);
  }

  return line;
};

const setRightHand = (controller) => {
  if (rightHand === controller) {
    return;
  }
  if (rightHand) {
    Preview.endResize();
    for (const [type, fn] of Object.entries(RIGHT_EVENTS)) { rightHand.removeEventListener(type, fn); }
    const old = rightHand.getObjectByName('line');
    if (old) { old.visible = false; }
  }
  rightHand = controller;
  if (rightHand) {
    ensureLaser(rightHand).visible = true;
    for (const [type, fn] of Object.entries(RIGHT_EVENTS)) { rightHand.addEventListener(type, fn); }
  }
};

const setLeftHand = (controller, controllerGrip) => {
  if (leftHand === controller) {
    return;
  }
  leftHand = controller;
  if (controllerGrip) {
    Toolbox.attach(controllerGrip);
  }
};

// In three r132 the controller i always follows session.inputSources[i], but 'connected' fires only
// for sources that were added. When a Quest controller sleeps or wakes, or hands and controllers
// switch, the order of the sources changes and a slot silently changes hand: the laser stayed on a
// hidden controller and the toolbox on the wrong grip. So the roles are taken from the sources
// every frame, never from the events.
const updateHands = () => {
  const session = renderer.xr.getSession();
  if (!session || Move.moving === true) {
    return;
  }
  const slots = [[controller1, controllerGrip1], [controller2, controllerGrip2]];
  const {inputSources} = session;
  let right = null;
  let left = null;
  let other = null;
  slots.forEach((slot, i) => {
    const source = inputSources[i];
    if (!source) { return; }
    if (source.handedness === "right") { right = slot; }
    else if (source.handedness === "left") { left = slot; }
    else { other = other || slot; }
  });
  // a single pointer with no hand (gaze, transient) still works as the right hand
  right = right || (left ? null : other);
  // no right hand (asleep): no laser, and none left on the slot that now follows the left hand
  setRightHand(right ? right[0] : null);
  if (left) { setLeftHand(left[0], left[1]); }
};

const onWindowResize = () => {
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize( window.innerWidth, window.innerHeight );
};

const updateTractor = () => {
  if (Move.moving === false) {
    return;
  }

  if (prevIndexMin<0) {
    return;
  }

  const {name} = intersectionFunctions[prevIndexMin];
  if ((name === "books" || name === "ui") && grabbed) {
    Tractor.update(rightHand, grabbed.carrier);
  }
};

let lastLoopError = -Infinity;
const loop = (timestamp, frame) => {
  try {
    updateHands();
  } catch(err) {
    console.error("Hands error:", err);
  }
  if (rightHand) {
    // an error in the interaction code must not stop the frame from being drawn
    try {
      if(Move.moving === false) {
        handleIntersections();
      }
      handleUpdates();
    } catch(err) {
      if (timestamp - lastLoopError > 2000) {
        lastLoopError = timestamp;
        console.error("Interaction error:", err);
      }
    }
  }

  if (frame) {
    Anchor.update(frame);
    planes.processAnchors(timestamp, frame);
    planes.processPlanes(timestamp, frame);
  }

  if (Books.isHub) {
    // hub mode: sends our head pose, moves the other visitors' goggles
    Presence.update();
    // what other visitors move, and what we carry (also without a headset)
    Books.updateShared();
  }

  controls.update();
  renderer.render( scene, camera );
};

// Room alignment (hub mode only, the module is not even loaded in local mode): see align_vr.js
const initAlign = async () => {
  const Align = await import('./align_vr.js');
  window.Align = Align;
  Align.init({
    scene, cameraRig, getHands: () => ({right: rightHand}),
    onTransform: (t) => { Teleport.setHome(t.x, t.z, t.yaw); }
  });
  // the trigger goes to the calibration first, unless the laser is on a panel
  rightHandSelectStartFunctions.unshift(() => {
    const onPanel = prevIndexMin >= 0 && intersectionFunctions[prevIndexMin].name === "ui";

    return !onPanel && Align.capture();
  });
  updateFunctions.push(() => { Align.update(); });
  // the panel does not open by itself: in a mapped room the anchor puts the library in place, and in an
  // unmapped one the user opens it with the toolbox's "Align to the room" button (it appears in front of them)
};

/* eslint-disable max-statements */
const initThree = async () => {
  const WIDTH = window.innerWidth;
  const HEIGHT = window.innerHeight;

  // scene
  scene = new THREE.Scene();

  if (!usePassthrough) {
    scene.background = new THREE.Color( 0x7f7f7f );
  }

  // camera rig
  cameraRig = new THREE.Group();
  cameraRig.name = "cameraRig";
  window.cameraRig = cameraRig;
  cameraRig.position.set(0, 0, 0);
  camera = new THREE.PerspectiveCamera( 60, WIDTH / HEIGHT, 0.1, 100 );
  camera.position.set( 0, 1.6, 0 );
  camera.name = "camera";
  cameraRig.add(camera);
  scene.add(cameraRig);

  // renderer
  renderer = new THREE.WebGLRenderer({
    antialias: true
  });
  renderer.setPixelRatio( window.devicePixelRatio );
  renderer.setSize( WIDTH, HEIGHT );
  renderer.xr.enabled = true;
  window.renderer = renderer;
  renderer.localClippingEnabled = true;
  document.body.appendChild( renderer.domElement );

  // controls
  controls = new OrbitControls( camera, renderer.domElement );
  controls.target = new THREE.Vector3( 0, 1, -1.8 );
  controls.update();

  const sessionGrantedCallback = (session) => {
    console.log({session});
  }

  // VR button
  // document.body.appendChild(VRButton.createButton(renderer));
  if (useVR) {
    if (usePassthrough) {
      document.body.appendChild(ARButton.createButton(renderer, sessionGrantedCallback));
    } else {
      document.body.appendChild(VRButton.createButton(renderer));
    }
  }

  // Room (room's floor is later used for teleportation)
  const {floor} = await addRoom({scene, usePassthrough});

  // Books
  await Books.init(scene);
  await Sections.init(Books.booksGroup, Books.sectionCall);
  Keyboard.init(scene);
  Preview.init(scene);
  Toolbox.init(Books.booksGroup, {undo: undoMove});

  // Tractor
  Tractor.init(renderer);

  // Teleport
  Teleport.init(scene, renderer, cameraRig);
  // (on the preview window the same stick turns pages)
  Teleport.setHoldingBook(() => Move.moving === true || Preview.isPointed() || Preview.isResizing());

  // leaving the room while moves are still being saved: say so on the page, and again when it is done
  renderer.xr.addEventListener('sessionend', () => {
    const {pending} = Books.saveState();
    if (pending > 0) {
      Books.notice(`Saving ${pending} moves: keep this page open until it says "All saved".`);
      const off = Books.onSaveChange(() => {
        if (Books.saveState().pending === 0) {
          Books.notice("All saved.");
          off();
        }
      });
    }
  });

  // Room anchor: the library stays at the same place in the real room (see anchor_vr.js)
  Anchor.init(renderer, cameraRig);

  // Room planes: their poses are in the session's coordinates, which are the rig's local coordinates,
  // so they go in the rig (in the scene they were off as soon as the rig was moved, turned or anchored)
  planes.configure(THREE, cameraRig, renderer);

  /**
   * add controllers
   */

  // light for the controllers
  // (the rest of the scene is unlit, so these only light the controller models)
  const light = new THREE.HemisphereLight( 0xffffff, 0x9aa6b2, 1.6 );
  light.name = "light";
  cameraRig.add( light );
  const key = new THREE.DirectionalLight( 0xffffff, 1.4 );
  key.name = "keyLight";
  key.position.set( 0.5, 2, 1 );
  cameraRig.add( key );

  // right hand
  const controllerModelFactory = new XRControllerModelFactory();
  controller1 = renderer.xr.getController(0);
  cameraRig.add( controller1 );
  controllerGrip1 = renderer.xr.getControllerGrip(0);
  controllerGrip1.add( controllerModelFactory.createControllerModel( controllerGrip1 ) );
  cameraRig.add(controllerGrip1);

  // left hand
  controller2 = renderer.xr.getController(1);
  cameraRig.add( controller2 );
  controllerGrip2 = renderer.xr.getControllerGrip(1);
  controllerGrip2.add( controllerModelFactory.createControllerModel( controllerGrip2 ) );
  cameraRig.add(controllerGrip2);
  Teleport.addSyncHint([controllerGrip1, controllerGrip2]);

  /**
   * Events
   */

  // push intersection detection and handling functions
  intersectionFunctions.push({
    name: "teleport",
    getIntersection: () => Teleport.getIntersection(rightHand, floor),
    intersectionStart: Teleport.intersectionStart
  }, {
    name: "books",
    getIntersection: () => Books.getIntersection(rightHand),
    intersectionStart: Books.intersectionStart,
    intersectionEnd: Books.intersectionEnd
  }, {
    name: "ui",
    getIntersection: () => Panel.getIntersection(rightHand),
    intersectionStart: Panel.intersectionStart,
    intersectionEnd: Panel.intersectionEnd
  });

  // push update functions
  updateFunctions.push(
    () => { Teleport.update(rightHand, floor); },
    () => { Books.update(); },
    () => { Toolbox.update(); },
    () => { if (Move.moving === false) { Preview.update(rightHand); } },
    () => { updateTractor(); }
  );

  // push right hand selectStart functions
  rightHandSelectStartFunctions.push( () => {
    // the toolbox and the keyboard take the click first
    if(prevIndexMin >= 0 && intersectionFunctions[prevIndexMin].name === "ui") {
      return Panel.press();
    }
    // while the keyboard is open, the rest of the scene waits
    if(Keyboard.isOpen()) {
      return true;
    }
    if(Books.selectedBook) {
      // in select mode (and always for a section header) the trigger picks the object instead of opening it
      if(Toolbox.getMode() === "select" || Books.selectedBook.userData.kind === "section") {
        Selection.toggle(Books.selectedBook);

        return true;
      }
      const {userData: book} = Books.selectedBook;
      const {title, path, url, id, name} = book;
      if (Toolbox.getMode() === "preview") {
        Preview.open({id, title: name, path, url});

        return true;
      }
      console.log("open book:", title, path, url);
      Books.openBook({id, title, path, url});

      return true;
    }
  }, () => {
    // nothing is under the laser
    if(prevIndexMin < 0) {
      return false;
    }
    const {name} = intersectionFunctions[prevIndexMin];
    if(name === "teleport") {
      Teleport.jump();

      return true;
    }
  });

  // push right hand selectEnd functions
  // rightHandSelectEndFunctions.push();

  if (Books.isHub) {
    Presence.init({scene, camera, renderer, getHands: () => ({left: leftHand, right: rightHand})});
    initAlign();
  }

  // start animation
  renderer.setAnimationLoop( loop );

  // handle resize events
  window.addEventListener('resize', onWindowResize );
};
/* eslint-enable max-statements */

const main = async () => {
  await initThree();
};

main();
