// notes.js
// server-side code
// Notes of a book. Each note is a document of the `notes` collection, which makes them easy to query:
//   {_id, book (the _id of the book in `library`), at, mark, text, created, modified}
// e.g. db.notes.find({mark: "idea"}) lists the ideas of every book.
// `at` is where the note is attached: null for the whole book, otherwise the same
// position string as `bookmark` (a page number, or an epub cfi).
// `mark` is what the note does. The first two marks are in the book's voice, the rest in the reader's.

const crypto = require("crypto");
const db = require("./db.js");

const MARKS = ["says", "role", "question", "agree", "disagree", "link", "idea"];
const MAX_TEXT = 20000;
const MAX_AT = 500;
const MAX_NOTES = 2000;
const ID_PATTERN = /^[0-9a-f-]{8,36}$/i;

const isObject = (x) => x !== null && typeof x === "object" && !Array.isArray(x);

/**
 * Check the fields of a note. With `partial`, missing fields are left out.
 * @param {object} input Fields sent by the browser
 * @param {boolean} partial True when editing
 * @returns {object} Clean fields
 */
const clean = (input, partial) => {
  if (!isObject(input)) {
    throw new Error("A note must be an object");
  }
  const out = {};
  if (!partial || "text" in input) {
    if (typeof input.text !== "string" || input.text.trim() === "") {
      throw new Error("A note cannot be empty");
    }
    if (input.text.length > MAX_TEXT) {
      throw new Error("The note is too long");
    }
    out.text = input.text;
  }
  if (!partial || "mark" in input) {
    if (!MARKS.includes(input.mark)) {
      throw new Error("Unknown kind of note");
    }
    out.mark = input.mark;
  }
  if (!partial || "at" in input) {
    const {at} = input;
    if (at !== null && (typeof at !== "string" || at === "" || at.length > MAX_AT || /\s/.test(at))) {
      throw new Error("Invalid position");
    }
    out.at = at === undefined ? null : at;
  }

  return out;
};

const notesCollection = async () => {
  const col = await db.collectionOf("notes");
  if (!indexed) {
    indexed = true;
    col.createIndex({book: 1, created: 1}).catch(() => { indexed = false; });
    col.createIndex({mark: 1}).catch(() => {});
  }

  return col;
};
let indexed = false;

// a stored note -> what the browser gets
const present = (doc) => ({
  id: String(doc._id),
  book: String(doc.book),
  at: doc.at === undefined ? null : doc.at,
  mark: doc.mark,
  text: doc.text,
  created: doc.created,
  modified: doc.modified
});

const toObjectId = (hex) => new db.ObjectId(hex);

/**
 * All notes of a book, oldest first
 * @param {string|ObjectId} bookId Book id
 * @returns {Promise<array>} Notes
 */
const forBook = async (bookId) => {
  const docs = await (await notesCollection()).find({book: toObjectId(String(bookId))}).sort({created: 1})
    .toArray();

  return docs.map(present);
};

const bookExists = async (_id) => Boolean(await db.findOne({_id}));

/**
 * Add a note. A client may supply `id` and `created` to put back a note it removed.
 * @param {string} _id Book id
 * @param {object} input {at, mark, text, id?, created?}
 * @returns {Promise<array>} All notes of the book
 */
const add = async (_id, input) => {
  const now = Date.now();
  const fields = clean(input, false);
  const created = Number.isFinite(input.created) && input.created <= now ? input.created : now;
  if (!await bookExists(_id)) {
    throw new Error("The book is not in the library");
  }
  const col = await notesCollection();
  if (await col.countDocuments({book: toObjectId(_id)}) >= MAX_NOTES) {
    throw new Error("This book has too many notes");
  }
  const doc = {book: toObjectId(_id), ...fields, created, modified: now};
  if (typeof input.id === "string" && ID_PATTERN.test(input.id)) {
    doc._id = toObjectId(input.id);
  }
  try {
    await col.insertOne(doc);
  } catch(err) {
    throw new Error(err.code === 11000 ? "That note already exists" : "The note could not be saved");
  }

  return forBook(_id);
};

const edit = async (_id, input) => {
  if (!isObject(input) || typeof input.id !== "string" || !ID_PATTERN.test(input.id)) {
    throw new Error("Invalid note id");
  }
  const $set = {...clean(input, true), modified: Date.now()};
  const res = await (await notesCollection()).updateOne({_id: toObjectId(input.id), book: toObjectId(_id)}, {$set});
  if (res.matchedCount === 0) {
    throw new Error("Note not found");
  }

  return forBook(_id);
};

const remove = async (_id, input) => {
  if (!isObject(input) || typeof input.id !== "string" || !ID_PATTERN.test(input.id)) {
    throw new Error("Invalid note id");
  }
  const res = await (await notesCollection()).deleteOne({_id: toObjectId(input.id), book: toObjectId(_id)});
  if (res.deletedCount === 0) {
    throw new Error("Note not found");
  }

  return forBook(_id);
};

const OPS = {add, edit, remove};

/**
 * Run one operation
 * @param {string} _id Book id (24 hex digits)
 * @param {string} op add | edit | remove
 * @param {object} input Operation arguments
 * @returns {Promise<array>} All notes of the book
 */
const run = (_id, op, input) => {
  if (!/^[0-9a-f]{24}$/i.test(_id) || !Object.hasOwn(OPS, op) || !isObject(input)) {
    return Promise.reject(new Error("Invalid note request"));
  }

  return OPS[op](_id, input);
};

/**
 * Number of notes of each book
 * @returns {Promise<Map>} book id (string) -> count
 */
const counts = async () => {
  const rows = await (await notesCollection()).aggregate([{$group: {_id: "$book", n: {$sum: 1}}}]).toArray();

  return new Map(rows.map((r) => [String(r._id), r.n]));
};

/**
 * Add `noteCount` to book records, for lists
 * @param {object|array} books A book record or a list of them (records must still have their `_id`)
 * @returns {Promise<object|array>} The same, with `noteCount`
 */
const withCounts = async (books) => {
  const map = await counts();
  const one = (b) => (isObject(b) && b._id ? {...b, noteCount: map.get(String(b._id)) || 0} : b);

  return Array.isArray(books) ? books.map(one) : one(books);
};

const BOOK_ID_RE = /^[0-9a-f]{24}$/i;

/**
 * Check the position of a bookmark: a page number, or an epub cfi, without spaces. A finite number is
 * turned into its string.
 * @param {string|number} page Position
 * @returns {string} The position as stored
 */
const cleanBookmark = (page) => {
  const value = typeof page === "number" && Number.isFinite(page) ? String(page) : page;
  if (typeof value !== "string" || value === "" || value.length > MAX_AT || /\s/.test(value)) {
    throw new Error("Invalid bookmark");
  }

  return value;
};

/**
 * Set the bookmark of a book. Shared by the websocket message `bookmark <_id> <page>` and by the hub's
 * relayed op `bookmark`. Writes only the field `bookmark` of the book.
 * @param {string} _id Book id (24 hex digits)
 * @param {string|number} page Position, see cleanBookmark
 * @returns {Promise<object>} {_id, bookmark}
 */
const setBookmark = async (_id, page) => {
  if (typeof _id !== "string" || !BOOK_ID_RE.test(_id)) {
    throw new Error("Invalid book id");
  }
  const bookmark = cleanBookmark(page);
  await db.update({_id}, {$set: {bookmark}});

  return {_id, bookmark};
};

const NOTE_FIELDS = {add: ["text", "mark", "at", "id", "created"], edit: ["id", "text", "mark", "at"], remove: ["id"]};

/**
 * Strictly validate the body of a note write that arrives through the hub: {action, ...fields}.
 * Unknown fields are refused, ids must be 24 hex digits.
 * @param {object} body Parsed JSON body
 * @returns {object} {action, input}: the arguments for `run`
 */
const parseWrite = (body) => {
  if (!isObject(body) || typeof body.action !== "string" || !Object.hasOwn(NOTE_FIELDS, body.action)) {
    throw new Error("Invalid note request");
  }
  const {action} = body;
  for (const k of Object.keys(body)) {
    if (k !== "action" && !NOTE_FIELDS[action].includes(k)) {
      throw new Error("Invalid note request");
    }
  }
  const input = {};
  if (action === "add") {
    Object.assign(input, clean(body, false));
    if ("created" in body) {
      if (typeof body.created !== "number" || !Number.isFinite(body.created)) {
        throw new Error("Invalid note request");
      }
      input.created = body.created;
    }
  }
  if (action !== "add" || "id" in body) {
    if (typeof body.id !== "string" || !BOOK_ID_RE.test(body.id)) {
      throw new Error("Invalid note id");
    }
    input.id = body.id;
  }
  if (action === "edit") {
    const fields = clean(body, true);
    if (Object.keys(fields).length === 0) {
      throw new Error("Nothing to change");
    }
    Object.assign(input, fields);
  }

  return {action, input};
};

module.exports = {run, forBook, counts, withCounts, setBookmark, cleanBookmark, parseWrite, MARKS};
