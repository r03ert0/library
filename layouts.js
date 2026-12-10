// server-side code
// Layout history: snapshots of where every book and section header is in the 3D room, so that an arrangement
// that was lost or spoiled (a wrong global move, moves that were not saved) can be put back.
// Collection `layouts`: {_id, created, reason, hash, books: [{_id, position, rotation}],
//   sections: [{_id, title, position, rotation}]}. The last KEEP are kept.
// A snapshot is taken automatically before a position change that comes after a pause (QUIET_MS), and at
// least every EVERY_MS while changes go on; an identical layout is not stored twice. Restore with layouts-cli.js.

const crypto = require("crypto");
const db = require("./db.js");

const KEEP = 20;
const QUIET_MS = 2 * 60 * 1000;
const EVERY_MS = 10 * 60 * 1000;

let lastChange = 0;
let lastSnapshot = 0;
let running = null;

const current = async () => {
  const books = (await (await db.collectionOf("library")).find({position: {$exists: true}})
    .project({position: 1, rotation: 1})
    .sort({_id: 1})
    .toArray()).map(({_id, position, rotation}) => ({_id, position, rotation}));
  const sections = (await (await db.collectionOf("sections")).find({})
    .project({title: 1, position: 1, rotation: 1})
    .sort({_id: 1})
    .toArray()).map(({_id, title, position, rotation}) => ({_id, title, position, rotation}));

  return {books, sections};
};

const hashOf = (layout) => crypto.createHash("sha256").update(JSON.stringify(layout))
  .digest("hex");

/**
 * Store the current layout (unless it is the same as the last one stored), and keep only the last KEEP.
 * @param {string} reason Why (shown by the CLI)
 * @returns {Promise<object|null>} The snapshot stored, or null if it was the same as the last one
 */
const snapshot = async (reason) => {
  const col = await db.collectionOf("layouts");
  const layout = await current();
  const hash = hashOf(layout);
  const [last] = await col.find({}).sort({created: -1})
    .limit(1)
    .project({hash: 1})
    .toArray();
  if (last && last.hash === hash) {
    return null;
  }
  const doc = {created: new Date(), reason, hash, ...layout};
  const {insertedId} = await col.insertOne(doc);
  const old = await col.find({}).sort({created: -1})
    .skip(KEEP)
    .project({_id: 1})
    .toArray();
  if (old.length) {
    await col.deleteMany({_id: {$in: old.map((o) => o._id)}});
  }

  return {...doc, _id: insertedId};
};

/**
 * Call before changing a position (book or section). Takes a snapshot when due; never fails (a snapshot that
 * cannot be taken must not stop the move from being saved).
 * @returns {Promise<void>} Done
 */
const beforeChange = async () => {
  const now = Date.now();
  const due = now - lastChange > QUIET_MS || now - lastSnapshot > EVERY_MS;
  lastChange = now;
  if (due && !running) {
    lastSnapshot = now;
    running = snapshot("before changes")
      .catch((err) => {
        console.log("layout snapshot failed:", err.message);
      })
      .finally(() => {
        running = null;
      });
  }
  if (running) {
    await running;
  }
};

/**
 * The stored snapshots, newest first, without their contents.
 * @returns {Promise<Array>} [{_id, created, reason, books, sections}] with counts
 */
const list = async () => (await (await db.collectionOf("layouts")).find({})
  .sort({created: -1})
  .toArray()).map(({_id, created, reason, books, sections}) => ({_id, created, reason, books: books.length, sections: sections.length}));

const differs = (a, b) => JSON.stringify(a) !== JSON.stringify(b);

/**
 * Put a snapshot back: positions and rotations of the books and sections that still exist, and the sections
 * that were deleted since (with their id and title). Books removed since are skipped. Sections added since are
 * left as they are. The current layout is stored first (so the restore can be undone).
 * @param {string} id Snapshot id
 * @param {boolean} apply False: only count what would change
 * @returns {Promise<object>} {books, sections, recreated, missingBooks}
 */
const restore = async (id, apply) => {
  const col = await db.collectionOf("layouts");
  const snap = await col.findOne({_id: new db.ObjectId(id)});
  if (!snap) {
    throw new Error("No such snapshot");
  }
  const now = await current();
  const bookNow = new Map(now.books.map((b) => [String(b._id), b]));
  const sectionNow = new Map(now.sections.map((s) => [String(s._id), s]));
  const out = {books: 0, sections: 0, recreated: 0, missingBooks: 0};
  if (apply) {
    await snapshot("before restore");
  }
  const library = await db.collectionOf("library");
  const sections = await db.collectionOf("sections");
  for (const b of snap.books) {
    const cur = bookNow.get(String(b._id));
    if (!cur) {
      // a book without a position now still exists: it is restored too
      const exists = await library.countDocuments({_id: b._id});
      if (!exists) {
        out.missingBooks += 1;
        continue;
      }
    } else if (!differs([cur.position, cur.rotation], [b.position, b.rotation])) {
      continue;
    }
    out.books += 1;
    if (apply) {
      await library.updateOne({_id: b._id}, {$set: {position: b.position, rotation: b.rotation}});
    }
  }
  for (const s of snap.sections) {
    const cur = sectionNow.get(String(s._id));
    if (!cur) {
      out.recreated += 1;
      if (apply) {
        const date = new Date();
        await sections.insertOne({_id: s._id, title: s.title, position: s.position, rotation: s.rotation, created: date, modified: date});
      }
    } else if (differs([cur.position, cur.rotation], [s.position, s.rotation])) {
      out.sections += 1;
      if (apply) {
        await sections.updateOne({_id: s._id}, {$set: {position: s.position, rotation: s.rotation, modified: new Date()}});
      }
    }
  }

  return out;
};

module.exports = {beforeChange, snapshot, list, restore, KEEP};
