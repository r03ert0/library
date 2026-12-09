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

module.exports = {run};
