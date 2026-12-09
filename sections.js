// sections.js
// server-side code
// Section headers: signs floating in the VR room to group books ("Statistics", ...).
// Each one is a document of the `sections` collection:
//   {_id, title, position: [x, y, z], rotation: [x, y, z], created, modified}

const db = require("./db.js");

const MAX_TITLE = 80;
const MAX_SECTIONS = 500;

const isObject = (x) => x !== null && typeof x === "object" && !Array.isArray(x);
const isVector = (v) => Array.isArray(v) && v.length === 3 && v.every((n) => typeof n === "number" && Number.isFinite(n));

/**
 * Check the fields sent by the browser. With `partial`, missing fields are left out.
 * @param {object} input Fields
 * @param {boolean} partial True when editing
 * @returns {object} Clean fields
 */
const clean = (input, partial) => {
  if (!isObject(input)) {
    throw new Error("A section must be an object");
  }
  const out = {};
  if (!partial || "title" in input) {
    if (typeof input.title !== "string" || input.title.trim() === "") {
      throw new Error("A section needs a name");
    }
    out.title = input.title.trim().slice(0, MAX_TITLE);
  }
  for (const key of ["position", "rotation"]) {
    if (!partial || key in input) {
      if (!isVector(input[key])) {
        throw new Error(`Invalid ${key}`);
      }
      out[key] = input[key];
    }
  }

  return out;
};

const toClient = ({_id, title, position, rotation}) => ({id: String(_id), title, position, rotation});

const toObjectId = (id) => {
  if (typeof id !== "string" || !db.ObjectId.isValid(id)) {
    throw new Error("Invalid section id");
  }

  return new db.ObjectId(id);
};

/**
 * Run one operation.
 * @param {string} op list, add, edit or remove
 * @param {object} input Fields (and `id` for edit and remove)
 * @returns {Promise<object|Array>} The sections (list) or the section concerned
 */
const run = async (op, input) => {
  const collection = await db.collectionOf("sections");
  switch (op) {
  case "list":
    return (await collection.find({}).sort({created: 1})
      .toArray()).map(toClient);
  case "add": {
    if (await collection.countDocuments() >= MAX_SECTIONS) {
      throw new Error("Too many sections");
    }
    const now = new Date();
    const doc = {...clean(input, false), created: now, modified: now};
    const {insertedId} = await collection.insertOne(doc);

    return toClient({...doc, _id: insertedId});
  }
  case "edit": {
    const _id = toObjectId(input && input.id);
    const fields = clean(input, true);
    const {matchedCount} = await collection.updateOne({_id}, {$set: {...fields, modified: new Date()}});
    if (!matchedCount) {
      throw new Error("That section does not exist");
    }

    return {id: String(_id), ...fields};
  }
  case "remove": {
    const _id = toObjectId(input && input.id);
    await collection.deleteOne({_id});

    return {id: String(_id)};
  }
  default:
    throw new Error("Unknown section operation");
  }
};

const r4 = (x) => Math.round(x * 10000) / 10000 + 0; // + 0: no negative zero
const nums = (a, n) => Array.isArray(a) && a.length === n && a.every((x) => typeof x === "number" && Number.isFinite(x));
const ID_RE = /^[0-9a-f]{24}$/;
const MAX_POS = 100; // metres from the origin, as for the presence poses
const MAX_ANGLE = 100; // radians

// Euler angles XYZ (three.js order) of a unit quaternion [x, y, z, w]
const quatToEuler = ([x, y, z, w]) => {
  const m13 = 2 * (x * z + y * w);
  const m11 = 1 - 2 * (y * y + z * z);
  const m12 = 2 * (x * y - z * w);
  const m22 = 1 - 2 * (x * x + z * z);
  const m23 = 2 * (y * z - x * w);
  const m33 = 1 - 2 * (x * x + y * y);
  const ey = Math.asin(Math.max(-1, Math.min(1, m13)));
  if (Math.abs(m13) < 0.9999999) {
    return [Math.atan2(-m23, m33), ey, Math.atan2(-m12, m11)];
  }

  return [Math.atan2(2 * (y * z + x * w), m22), ey, 0];
};

/**
 * Validate a live move of a book or a section (the shared 3D room, see docs/6.plan_book-hosts.md).
 * Only k, id, p, q or r, and final survive. Positions are within 100 m of the origin, a quaternion has a
 * length of 0.9..1.1 (it is normalised), Euler angles are finite. `r` is [x,y,z,"XYZ"] for a book and
 * [x,y,z] for a section, exactly what the local code saves.
 * @param {object} msg Parsed message
 * @returns {object|null} {k, id, p, r|q, final} or null when anything is wrong
 */
const cleanMove = (msg) => {
  if (!isObject(msg)) {
    return null;
  }
  const k = msg.k === undefined ? "book" : msg.k;
  if ((k !== "book" && k !== "section") || typeof msg.id !== "string" || !ID_RE.test(msg.id)) {
    return null;
  }
  if (!nums(msg.p, 3) || msg.p.some((x) => Math.abs(x) > MAX_POS)) {
    return null;
  }
  const out = {k, id: msg.id, p: msg.p.map(r4), final: msg.final === true};
  if (msg.q !== undefined && msg.r !== undefined) {
    return null;
  }
  if (msg.q !== undefined) {
    if (!nums(msg.q, 4) || msg.q.some((x) => Math.abs(x) > 2)) {
      return null;
    }
    const len = Math.hypot(...msg.q);
    if (!(len >= 0.9 && len <= 1.1)) {
      return null;
    }
    out.q = msg.q.map((x) => r4(x / len));
  } else {
    const r = msg.r;
    const ok = Array.isArray(r) && ((r.length === 3 && nums(r, 3)) || (r.length === 4 && nums(r.slice(0, 3), 3) && r[3] === "XYZ"));
    if (!ok || r.slice(0, 3).some((x) => Math.abs(x) > MAX_ANGLE)) {
      return null;
    }
    out.r = r.slice(0, 3).map(r4);
    if (k === "book") {
      out.r.push("XYZ");
    }
  }

  return out;
};

/**
 * The rotation to save for a clean move: the Euler angles as the local code stores them
 * @param {object} move Result of cleanMove
 * @returns {Array} [x, y, z, "XYZ"] for a book, [x, y, z] for a section
 */
const rotationOf = (move) => {
  const r = move.r || quatToEuler(move.q).map(r4);

  return move.k === "book" ? [r[0], r[1], r[2], "XYZ"] : [r[0], r[1], r[2]];
};

const ACTIONS = {add: ["title", "position", "rotation"], edit: ["id", "title", "position", "rotation"], remove: ["id"]};

/**
 * Validate the body of a section write coming from the hub: known action, known fields only,
 * and the same checks as the local websocket (`clean`), plus positions within 100 m.
 * @param {object} body Parsed JSON body
 * @returns {object} {action, input}
 */
const parseWrite = (body) => {
  if (!isObject(body) || typeof body.action !== "string" || !Object.prototype.hasOwnProperty.call(ACTIONS, body.action)) {
    throw new Error("Invalid section action");
  }
  const {action, ...input} = body;
  if (Object.keys(input).some((key) => !ACTIONS[action].includes(key))) {
    throw new Error("Unknown section field");
  }
  if (action !== "add") {
    toObjectId(input.id);
  }
  if (action !== "remove") {
    const fields = clean(input, action === "edit");
    if (action === "edit" && Object.keys(fields).length === 0) {
      throw new Error("Nothing to change");
    }
    if ((fields.position && fields.position.some((x) => Math.abs(x) > MAX_POS)) || (fields.rotation && fields.rotation.some((x) => Math.abs(x) > MAX_ANGLE))) {
      throw new Error("Section out of range");
    }
    return {action, input: {...(input.id ? {id: input.id} : {}), ...fields}};
  }

  return {action, input: {id: input.id}};
};

/**
 * One section as the client draws it
 * @param {string} id Section _id (24 hex)
 * @returns {Promise<object|null>} {id, title, position, rotation} or null
 */
const one = async (id) => {
  const doc = await (await db.collectionOf("sections")).findOne({_id: toObjectId(id)});

  return doc ? toClient(doc) : null;
};

module.exports = {run, cleanMove, rotationOf, parseWrite, one};
