// tokens.js
// server-side code
// Invite tokens for visitors of a host (see docs/6.plan_book-hosts.md).
// Collection `tokens`: {_id, hash (sha256 hex of the token), label, scope, write, created, expires, revoked}.
// `private` (boolean, default false): the visitor is not announced in the 3D room presence and sends no pose, but sees the others.
// `write` (boolean, default false) lets the token set the bookmark and edit the notes of the books in its scope, move those
// books in the 3D room, and (scope {all: true} only) add, rename, move and delete section headers, and nothing else. A record without the field (older tokens) is read-only.
// `owner` (boolean, default false, only meaningful with `write`) lets the token change the host settings (op `settings`).
// Host setting `guestWrite` (collection `settings`, document {_id: "room", guestWrite}; default true): while on, every valid
// token may do the room-change ops `move` and `section` (scope still applies); bookmark and note still need `write`.
// The token (`lib1_` + 32 URL-safe random chars) is returned by `create`; only its hash is stored, except for the invitations
// made in the list page (`keep: true`), whose token stays in this database so that the link can be copied again.
// scope: {all: true} | {books: [<_id string>...]} | {tags: [<tag>...]}
// Books have no tags in the current data model (book_info.js and list.js never write any):
// `tags` scopes match against an optional array field `tags` of the book document.

const crypto = require("crypto");
const db = require("./db.js");

const PREFIX = "lib1_";
const TOKEN_CHARS = 32;
const ALLOWED_OPS = ["books", "book", "read", "cover", "info", "sections", "check", "bookmark", "note", "move", "section", "settings"];
// the only ops that write; they need `write === true` on the token.
// `move` sets position and rotation of ONE book (needs the book in scope); `section` is any write on the section
// headers (add, edit, remove, and moving one), which exist only for tokens whose scope is {all: true}.
const WRITE_OPS = ["bookmark", "note", "move", "section"];
// the room-change ops: allowed for a writer token, or for any valid token while the host setting `guestWrite` is on
const ROOM_OPS = ["move", "section"];
// fields of a book a visitor may see; anything else (path, cover file path, internal fields) is dropped
const PUBLIC_FIELDS = ["_id", "title", "author", "authors", "year", "url", "tags", "publisher", "isbn", "language", "description", "pages"];

// layout fields of the VR room: arrays of 3 finite numbers, a short plain colour string; anything else is dropped
const isVector = (v) => Array.isArray(v) && v.length === 3 && v.every((n) => typeof n === "number" && Number.isFinite(n));
// Euler angles as three.js saves them: [x, y, z] or [x, y, z, order] (e.g. "XYZ")
const isEuler = (v) => Array.isArray(v) && (v.length === 3 || (v.length === 4 && /^[XYZ]{3}$/.test(v[3])))
  && v.slice(0, 3).every((n) => typeof n === "number" && Number.isFinite(n));
const isColor = (c) => typeof c === "string" && c.length <= 40 && /^[#A-Za-z0-9(),.% ]+$/.test(c);

const sha256 = (s) => crypto.createHash("sha256").update(String(s)).digest("hex");

const safeEqual = (a, b) => {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));

  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
};

const col = () => db.collectionOf("tokens");

const newToken = () => {
  // 24 random bytes -> 32 base64url chars
  const body = crypto.randomBytes(24).toString("base64url").slice(0, TOKEN_CHARS);

  return PREFIX + body;
};

const cleanScope = (scope) => {
  if (!scope || typeof scope !== "object") {
    throw new Error("scope is required");
  }
  if (scope.all === true) {
    return {all: true};
  }
  const list = (x) => Array.isArray(x) && x.length > 0 && x.every((s) => typeof s === "string" && s);
  if (list(scope.books)) {
    return {books: scope.books.map(String)};
  }
  if (list(scope.tags)) {
    return {tags: scope.tags.map(String)};
  }
  throw new Error("scope must be {all:true}, {books:[ids]} or {tags:[tags]}");
};

/**
 * Display name for the 3D room presence: printable, no markup, at most 24 characters.
 * @param {*} label Token label
 * @returns {string} The clean name
 */
const cleanLabel = (label) => Array.from(String(label === undefined || label === null ? "" : label)
  .replace(/[\p{C}\p{Zl}\p{Zp}<>&"'`\\]/gu, " ")
  .replace(/\s+/g, " ")
  .trim()).slice(0, 24)
  .join("")
  .trim();

const SETTINGS_ID = "room";

/**
 * The host-level switch "guests may write" (default true). Read from the host's database on every call, so a change applies at once.
 * @returns {Promise<boolean>} Whether tokens without `write` may change the room
 */
const getGuestWrite = async () => {
  const doc = await (await db.collectionOf("settings")).findOne({_id: SETTINGS_ID});

  return !doc || doc.guestWrite !== false;
};

/**
 * Set the switch.
 * @param {boolean} value Strictly a boolean
 * @returns {Promise<boolean>} The new value
 */
const setGuestWrite = async (value) => {
  if (typeof value !== "boolean") {
    throw new Error("guestWrite must be a boolean");
  }
  await (await db.collectionOf("settings")).updateOne({_id: SETTINGS_ID}, {$set: {guestWrite: value, modified: new Date()}}, {upsert: true});

  return value;
};

const publicRecord = (r) => ({
  id: String(r._id), label: r.label, scope: r.scope, write: r.write === true, owner: r.owner === true && r.write === true, private: r.private === true, created: r.created, expires: r.expires, revoked: Boolean(r.revoked)
});

/**
 * Create a token. `expires` is a Date, an ISO string, a timestamp in ms or null (never).
 * @param {object} args {label, scope, expires, keep (true: store the token itself; default false), write (true: may set bookmarks and notes; default false), owner (true: may change the host settings; implies write), private (true: not shown to the others in the 3D room; default false)}
 * @returns {object} {token, record}: the token is not recoverable afterwards
 */
const create = async ({label, scope, expires = null, write = false, owner = false, private: isPrivate = false, keep = false} = {}) => {
  const clean = cleanScope(scope);
  let exp = null;
  if (expires !== null && expires !== undefined) {
    exp = new Date(expires);
    if (isNaN(exp.getTime())) {
      throw new Error("invalid expires");
    }
  }
  const token = newToken();
  const doc = {hash: sha256(token), label: String(label || ""), scope: clean, write: write === true || owner === true, owner: owner === true, private: isPrivate === true, created: new Date(), expires: exp, revoked: false, ...(keep === true ? {token} : {})};
  const {insertedId} = await (await col()).insertOne(doc);

  return {token, record: publicRecord({...doc, _id: insertedId})};
};

const list = async () => (await (await col()).find({}).sort({created: 1}).toArray()).map(publicRecord);

/**
 * Revoke by _id or by label (every token with that label).
 * @param {string} idOrLabel _id string or label
 * @returns {number} Number of tokens revoked
 */
const revoke = async (idOrLabel) => {
  const c = await col();
  const q = db.ObjectId.isValid(idOrLabel) && String(idOrLabel).length === 24
    ? {$or: [{_id: new db.ObjectId(idOrLabel)}, {label: idOrLabel}]}
    : {label: String(idOrLabel)};
  const r = await c.updateMany({...q, revoked: {$ne: true}}, {$set: {revoked: true}});

  return r.modifiedCount;
};

/**
 * Change write and/or owner of existing tokens, found by exact label or by _id prefix (at least 4 hex digits).
 * Refuses an ambiguous or unknown match. Taking write away also takes owner away.
 * @param {string} idOrLabel _id (or its prefix) or label
 * @param {object} changes {write: bool|undefined, owner: bool|undefined}; owner true implies write true
 * @returns {Promise<object>} The updated public record
 */
const setFlags = async (idOrLabel, {write, owner} = {}) => {
  const c = await col();
  const key = String(idOrLabel || "");
  if (!key) {
    throw new Error("give a token id or label");
  }
  const all = await c.find({}).toArray();
  let found = all.filter((r) => r.label === key);
  if (found.length === 0 && /^[0-9a-f]{4,24}$/i.test(key)) {
    found = all.filter((r) => String(r._id).startsWith(key.toLowerCase()));
  }
  if (found.length === 0) {
    throw new Error(`no token matches "${key}"`);
  }
  if (found.length > 1) {
    throw new Error(`"${key}" is ambiguous (${found.length} tokens): use a longer id`);
  }
  const rec = found[0];
  let w = write === undefined ? rec.write === true : write === true;
  let o = owner === undefined ? rec.owner === true : owner === true;
  if (owner === true) {
    w = true;
  } else if (!w) {
    o = false;
  }
  await c.updateOne({_id: rec._id}, {$set: {write: w, owner: o}});

  return publicRecord({...rec, write: w, owner: o});
};

/**
 * The invitations that still work or have expired (not the revoked ones), WITH the kept token. For the list page of
 * this machine only: never send this to a visitor.
 * @returns {Promise<object[]>} Public records, each with `token` (null when it was not kept)
 */
const invitations = async () => (await (await col()).find({revoked: {$ne: true}}).sort({created: 1}).toArray())
  .map((r) => ({...publicRecord(r), token: typeof r.token === "string" ? r.token : null}));

/**
 * Change the name of one token (the link stays the same).
 * @param {string} id _id (24 hex characters)
 * @param {string} label The new name
 * @returns {Promise<boolean>} Whether there was one
 */
const rename = async (id, label) => {
  if (typeof id !== "string" || !/^[0-9a-f]{24}$/i.test(id)) {
    return false;
  }

  return (await (await col()).updateOne({_id: new db.ObjectId(id)}, {$set: {label}})).matchedCount === 1;
};

/**
 * Delete one token: it stops working at once.
 * @param {string} id _id (24 hex characters)
 * @returns {Promise<boolean>} Whether there was one
 */
const remove = async (id) => {
  if (typeof id !== "string" || !/^[0-9a-f]{24}$/i.test(id)) {
    return false;
  }

  return (await (await col()).deleteOne({_id: new db.ObjectId(id)})).deletedCount === 1;
};

const denied = (status, reason) => ({ok: false, status, reason});

const inScope = (scope, book) => {
  if (scope.all) {
    return true;
  }
  if (scope.books) {
    return scope.books.includes(String(book._id));
  }
  if (scope.tags) {
    return Array.isArray(book.tags) && book.tags.some((t) => scope.tags.includes(t));
  }

  return false;
};

/**
 * Decide whether `token` may run `op` (on `bookId` if given). Fails closed on any error.
 * @param {string} token Token presented by the visitor
 * @param {string} op One of books, book, read, cover, info, sections, check; bookmark, note, move and section need a write token
 * @param {string} [bookId] Book _id, required for every op but `books`
 * @returns {object} {ok:true, scope, write} or {ok:false, status, reason}
 */
const authorize = async (token, op, bookId) => {
  try {
    if (typeof token !== "string" || !token.startsWith(PREFIX) || token.length > 100) {
      return denied(401, "missing or malformed token");
    }
    const hash = sha256(token);
    const rec = await (await col()).findOne({hash});
    if (!rec || !safeEqual(rec.hash, hash)) {
      return denied(401, "unknown token");
    }
    if (rec.revoked) {
      return denied(401, "revoked token");
    }
    if (rec.expires && new Date(rec.expires).getTime() <= Date.now()) {
      return denied(401, "expired token");
    }
    if (!ALLOWED_OPS.includes(op)) {
      return denied(403, "operation not allowed");
    }
    const tokenWrite = rec.write === true;
    const owner = tokenWrite && rec.owner === true;
    const guestWrite = await getGuestWrite();
    // `write` answered to the host is the EFFECTIVE write for room changes (move, section)
    const write = tokenWrite || guestWrite;
    const answer = {ok: true, scope: rec.scope, write, tokenWrite, owner, guestWrite, label: cleanLabel(rec.label), private: rec.private === true};
    if (op === "settings") {
      return owner ? answer : denied(403, "owner only");
    }
    if (WRITE_OPS.includes(op) && !(ROOM_OPS.includes(op) ? write : tokenWrite)) {
      return denied(403, "read-only token");
    }
    if (op === "books" || op === "sections" || op === "check") {
      return answer;
    }
    if (op === "section") {
      // no book; the section headers belong to the whole library
      return rec.scope.all ? answer : denied(403, "token scope");
    }
    if (typeof bookId !== "string" || !bookId) {
      return denied(403, "token scope");
    }
    if (rec.scope.all) {
      return answer;
    }
    const book = await db.findOne({_id: bookId});
    if (!book || !inScope(rec.scope, book)) {
      // same answer for a missing book and a book out of scope
      return denied(403, "token scope");
    }

    return answer;
  } catch (err) {
    return denied(401, "authorization unavailable");
  }
};

/**
 * Copy of a book with only the fields a visitor may see. A remote `url` is kept: it is a public
 * http(s) address the book was added from (the server only fetches public ones). The local `path`,
 * the cached `cover` file path and all other fields are dropped.
 * @param {object} book Book document
 * @returns {object} Filtered copy (`_id` as string, `hasCover` flag added)
 */
const filterBook = async (book) => {
  const out = {};
  for (const k of PUBLIC_FIELDS) {
    if (book && book[k] !== undefined) {
      out[k] = book[k];
    }
  }
  if (out._id !== undefined) {
    out._id = String(out._id);
  }
  if (typeof out.url === "string" && !/^https?:\/\//i.test(out.url)) {
    delete out.url;
  }
  if (book && isVector(book.position)) {
    out.position = book.position.slice();
  }
  if (book && isEuler(book.rotation)) {
    out.rotation = book.rotation.slice();
  }
  if (book && isColor(book.color)) {
    out.color = book.color;
  }
  out.hasCover = Boolean(book && book.cover);
  // changes when the cover does: the room keeps the covers on the device
  if (book && book.cover && book.cover.fetched) {
    out.coverV = book.cover.fetched;
  }
  // the file type, taken from the extension of the path or url, which are the ones library.js serves by
  const source = String((book && (book.path || book.url)) || "").split(/[?#]/)[0];
  const ext = (/\.(pdf|djvu|epub)$/i.exec(source) || [])[1];
  if (ext) {
    out.format = ext.toLowerCase();
  }

  return out;
};

/**
 * Mongo query restricting `books` listings to a scope.
 * @param {object} scope Token scope
 * @returns {object} Query for `db.find`; matches nothing for an unknown scope
 */
const scopeFilterQuery = async (scope) => {
  if (scope && scope.all) {
    return {};
  }
  if (scope && Array.isArray(scope.books)) {
    const ids = scope.books.filter((i) => db.ObjectId.isValid(i)).map((i) => new db.ObjectId(i));

    return {_id: {$in: ids}};
  }
  if (scope && Array.isArray(scope.tags)) {
    return {tags: {$in: scope.tags}};
  }

  return {_id: {$in: []}};
};

/**
 * Section headers of the VR room as a visitor may see them: only id, title, position and rotation.
 * @param {object} section Section document
 * @returns {object|null} Filtered copy, or null if it is not drawable
 */
const filterSection = (section) => {
  if (!section || typeof section.title !== "string" || !isVector(section.position) || !isEuler(section.rotation)) {
    return null;
  }

  return {id: String(section.id || section._id), title: section.title.slice(0, 80), position: section.position.slice(), rotation: section.rotation.slice()};
};

module.exports = {invitations, rename, remove, cleanLabel, getGuestWrite, setGuestWrite, setFlags, create, list, revoke, authorize, filterBook, scopeFilterQuery, filterSection, ALLOWED_OPS};
