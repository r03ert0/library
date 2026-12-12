// server-side code
// Test of the layout history (layouts.js). Run: MONGO_DB_NAME=library_test_tmp node --test layouts.spec.js
const {test, before, after} = require("node:test");
const assert = require("node:assert");
const db = require("./db.js");
const layouts = require("./layouts.js");

if (!/test/.test(process.env.MONGO_DB_NAME || "")) {
  throw new Error("Run with MONGO_DB_NAME=library_test_tmp (never the real database)");
}

let books;
let sections;
let col;

before(async () => {
  books = await db.collectionOf("library");
  sections = await db.collectionOf("sections");
  col = await db.collectionOf("layouts");
  await Promise.all([books.deleteMany({}), sections.deleteMany({}), col.deleteMany({})]);
  await books.insertMany([
    {title: "A", position: [1, 1, 1], rotation: [0, 0, 0, "XYZ"]},
    {title: "B", position: [2, 1, 1], rotation: [0, 1, 0, "XYZ"]},
    {title: "No position yet"}
  ]);
  await sections.insertOne({title: "Music", position: [0, 2, -1], rotation: [0, 0, 0], created: new Date(), modified: new Date()});
});

after(async () => {
  await Promise.all([books.deleteMany({}), sections.deleteMany({}), col.deleteMany({})]);
  setTimeout(() => process.exit(), 100).unref();
});

test("a snapshot stores the books with a position and the sections; the same layout is not stored twice", async () => {
  const s = await layouts.snapshot("test");
  assert.ok(s);
  assert.strictEqual(s.books.length, 2);
  assert.deepStrictEqual(s.sections.map((x) => x.title), ["Music"]);
  assert.strictEqual(await layouts.snapshot("again"), null, "unchanged: nothing stored");
  assert.strictEqual((await layouts.list()).length, 1);
});

test("restore: dry run writes nothing, apply puts positions back, recreates deleted sections, and stores the layout first", async () => {
  const [snap] = await layouts.list();
  await books.updateOne({title: "A"}, {$set: {position: [9, 9, 9]}});
  await books.updateOne({title: "No position yet"}, {$set: {position: [5, 5, 5], rotation: [0, 0, 0, "XYZ"]}});
  await sections.deleteMany({});

  const dry = await layouts.restore(String(snap._id), false);
  assert.deepStrictEqual(dry, {books: 1, sections: 0, recreated: 1, missingBooks: 0});
  assert.deepStrictEqual((await books.findOne({title: "A"})).position, [9, 9, 9], "dry run: unchanged");
  assert.strictEqual(await sections.countDocuments(), 0);

  const done = await layouts.restore(String(snap._id), true);
  assert.deepStrictEqual(done, dry);
  assert.deepStrictEqual((await books.findOne({title: "A"})).position, [1, 1, 1]);
  assert.deepStrictEqual((await books.findOne({title: "B"})).rotation, [0, 1, 0, "XYZ"]);
  assert.deepStrictEqual((await books.findOne({title: "No position yet"})).position, [5, 5, 5], "not in the snapshot: left alone");
  const music = await sections.findOne({});
  const stored = await col.findOne({_id: snap._id});
  assert.strictEqual(String(music._id), String(stored.sections[0]._id), "recreated with its id");
  assert.deepStrictEqual([music.title, music.position], ["Music", [0, 2, -1]]);

  const all = await layouts.list();
  assert.strictEqual(all[0].reason, "before restore", "the spoiled layout was stored first");
  // undo the restore with that snapshot
  const back = await layouts.restore(String(all[0]._id), false);
  assert.strictEqual(back.books, 1);
});

test("a removed book is skipped; an unknown snapshot is an error", async () => {
  const [snap] = await layouts.list();
  await books.deleteOne({title: "B"});
  const r = await layouts.restore(String(snap._id), false);
  assert.strictEqual(r.missingBooks, 1);
  await assert.rejects(layouts.restore("0123456789abcdef01234567", false), /No such snapshot/);
});

test("only the last KEEP snapshots are kept", async () => {
  for (let i = 0; i < layouts.KEEP + 3; i++) {
    await books.updateOne({title: "A"}, {$set: {position: [i, 0, 0]}});
    await layouts.snapshot(`n${i}`);
  }
  const all = await layouts.list();
  assert.strictEqual(all.length, layouts.KEEP);
  assert.strictEqual(all[0].reason, `n${layouts.KEEP + 2}`, "newest first");
});

test("beforeChange takes one snapshot for a burst of changes", async () => {
  await col.deleteMany({});
  await books.updateOne({title: "A"}, {$set: {position: [7, 7, 7]}});
  // the first change (none before in this process) takes a snapshot, the others of the burst do not
  const n0 = (await layouts.list()).length;
  for (let i = 0; i < 5; i++) {
    await layouts.beforeChange();
    await books.updateOne({title: "A"}, {$set: {position: [i, 8, 8]}});
  }
  assert.strictEqual((await layouts.list()).length - n0, 1);
});

test("named arrangements: save, see what moved, load, undo, delete", async () => {
  await (await db.collectionOf("arrangements")).deleteMany({});
  await books.updateOne({title: "A"}, {$set: {position: [1, 2, 3], rotation: [0, 0, 0, "XYZ"]}});
  let r = await layouts.manage({action: "save", name: "  Tidy   shelves "});
  assert.deepStrictEqual(r.items.map((i) => [i.name, i.changes]), [["Tidy shelves", 0]]);
  const [{id}] = r.items;
  await assert.rejects(layouts.manage({action: "save", name: "Tidy shelves"}), /already/);
  await assert.rejects(layouts.manage({action: "save", name: " "}), /name/);

  await books.updateOne({title: "A"}, {$set: {position: [4, 4, 4]}});
  assert.strictEqual((await layouts.manage({action: "list"})).items[0].changes, 1);
  r = await layouts.manage({action: "load", id});
  assert.strictEqual(r.loaded.books, 1);
  assert.deepStrictEqual((await books.findOne({title: "A"})).position, [1, 2, 3]);
  await layouts.manage({action: "undo", id: r.loaded.before});
  assert.deepStrictEqual((await books.findOne({title: "A"})).position, [4, 4, 4]);

  assert.strictEqual((await layouts.manage({action: "remove", id})).items.length, 0);
  await assert.rejects(layouts.manage({action: "load", id}), /does not exist/);
});
