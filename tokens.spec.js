// tokens.spec.js
// server-side code
// Run: MONGO_DB_NAME=library_test_tmp node --test tokens.spec.js
process.env.MONGO_DB_NAME = "library_test_tmp";

const {describe, it, before, after} = require("node:test");
const assert = require("node:assert");
const db = require("./db.js");
const tokens = require("./tokens.js");

let b1, b2, b3;
const READ_OPS = ["book", "read", "cover", "info"];

describe("tokens", () => {
  before(async () => {
    assert.strictEqual(process.env.MONGO_DB_NAME, "library_test_tmp");
    await (await db.collectionOf("tokens")).deleteMany({});
    // the older tests are about read-only tokens being refused: the guest switch (default on) has its own test
    await (await db.collectionOf("settings")).deleteMany({});
    await tokens.setGuestWrite(false);
    await (await db.collectionOf("library")).deleteMany({});
    b1 = await db.insert({title: "One", path: "/secret/one.pdf", cover: "/home/x/cover1.jpg", tags: ["a"], year: 2000});
    b2 = await db.insert({title: "Two", url: "https://example.org/two.pdf", tags: ["b"]});
    b3 = await db.insert({title: "Three", path: "/secret/three.pdf"});
  });
  after(async () => {
    await (await db.collectionOf("tokens")).deleteMany({});
    await (await db.collectionOf("settings")).deleteMany({});
    await (await db.collectionOf("library")).deleteMany({});
    process.exit(0);
  });

  it("stores only the hash", async () => {
    const {token, record} = await tokens.create({label: "h", scope: {all: true}});
    assert.match(token, /^lib1_[A-Za-z0-9_-]{32}$/);
    assert.strictEqual(record.hash, undefined);
    const raw = await (await db.collectionOf("tokens")).find({}).toArray();
    assert.ok(!JSON.stringify(raw).includes(token));
    assert.ok(!JSON.stringify(await tokens.list()).includes(token));
    assert.match(raw[0].hash, /^[0-9a-f]{64}$/);
  });

  it("accepts a valid token and rejects missing/unknown ones", async () => {
    const {token} = await tokens.create({label: "v", scope: {all: true}});
    assert.strictEqual((await tokens.authorize(token, "books")).ok, true);
    for (const t of [undefined, "", null, "lib1_" + "x".repeat(32), "nonsense"]) {
      const r = await tokens.authorize(t, "books");
      assert.strictEqual(r.ok, false);
      assert.strictEqual(r.status, 401);
    }
  });

  it("rejects expired and revoked tokens", async () => {
    const e = await tokens.create({label: "e", scope: {all: true}, expires: new Date(Date.now() - 1000)});
    assert.strictEqual((await tokens.authorize(e.token, "books")).status, 401);
    const f = await tokens.create({label: "f", scope: {all: true}, expires: new Date(Date.now() + 60000)});
    assert.strictEqual((await tokens.authorize(f.token, "books")).ok, true);
    const r = await tokens.create({label: "rev", scope: {all: true}});
    assert.strictEqual(await tokens.revoke("rev"), 1);
    const res = await tokens.authorize(r.token, "books");
    assert.strictEqual(res.status, 401);
    const r2 = await tokens.create({label: "rev2", scope: {all: true}});
    assert.strictEqual(await tokens.revoke(r2.record.id), 1);
    assert.strictEqual((await tokens.authorize(r2.token, "books")).status, 401);
  });

  it("scope all", async () => {
    const {token} = await tokens.create({label: "all", scope: {all: true}});
    for (const op of READ_OPS) {
      assert.strictEqual((await tokens.authorize(token, op, String(b3._id))).ok, true);
    }
    assert.deepStrictEqual(await tokens.scopeFilterQuery({all: true}), {});
  });

  it("scope books", async () => {
    const {token} = await tokens.create({label: "bk", scope: {books: [String(b1._id)]}});
    assert.strictEqual((await tokens.authorize(token, "read", String(b1._id))).ok, true);
    const r = await tokens.authorize(token, "read", String(b2._id));
    assert.deepStrictEqual([r.ok, r.status], [false, 403]);
    assert.strictEqual((await tokens.authorize(token, "read", "000000000000000000000000")).status, 403);
    assert.strictEqual((await tokens.authorize(token, "read")).status, 403);
    const q = await tokens.scopeFilterQuery({books: [String(b1._id)]});
    const found = await db.find(q);
    assert.deepStrictEqual(found.map((b) => b.title), ["One"]);
  });

  it("scope tags", async () => {
    const {token} = await tokens.create({label: "tg", scope: {tags: ["b", "z"]}});
    assert.strictEqual((await tokens.authorize(token, "cover", String(b2._id))).ok, true);
    assert.strictEqual((await tokens.authorize(token, "cover", String(b1._id))).status, 403);
    assert.strictEqual((await tokens.authorize(token, "cover", String(b3._id))).status, 403);
    const found = await db.find(await tokens.scopeFilterQuery({tags: ["b", "z"]}));
    assert.deepStrictEqual(found.map((b) => b.title), ["Two"]);
  });

  it("write defaults to false, a legacy record without the field is read-only, and the CLI flag sets it", async () => {
    const plain = await tokens.create({label: "plain", scope: {all: true}});
    assert.strictEqual(plain.record.write, false);
    const col = await db.collectionOf("tokens");
    assert.strictEqual((await col.findOne({label: "plain"})).write, false);
    // a record as older versions stored it: no `write` field at all
    const legacy = await tokens.create({label: "legacy", scope: {all: true}});
    await col.updateOne({label: "legacy"}, {$unset: {write: ""}});
    assert.strictEqual((await col.findOne({label: "legacy"})).write, undefined);
    for (const op of ["bookmark", "note"]) {
      const r = await tokens.authorize(legacy.token, op, String(b1._id));
      assert.deepStrictEqual([r.ok, r.status, r.reason], [false, 403, "read-only token"], op);
    }
    assert.strictEqual((await tokens.authorize(legacy.token, "info", String(b1._id))).write, false);
    assert.strictEqual((await tokens.list()).find((r) => r.label === "legacy").write, false);
    // CLI
    const {spawnSync} = require("child_process");
    const cli = (...args) => spawnSync(process.execPath, [require("path").join(__dirname, "tokens-cli.js"), ...args], {
      env: {...process.env, MONGO_DB_NAME: "library_test_tmp"}, encoding: "utf8"
    });
    const w = cli("create", "--label", "cli-writer", "--all", "--write");
    assert.strictEqual(w.status, 0, w.stderr);
    assert.match(w.stdout, /write:\s+yes/);
    const r = cli("create", "--label", "cli-reader", "--all");
    assert.match(r.stdout, /write:\s+no/);
    const listing = cli("list").stdout.split("\n");
    assert.match(listing.find((l) => l.includes("cli-writer")), /\twrite\t/);
    assert.match(listing.find((l) => l.includes("cli-reader")), /\tread-only\t/);
    assert.strictEqual((await col.findOne({label: "cli-writer"})).write, true);
    assert.strictEqual((await col.findOne({label: "cli-reader"})).write, false);
  });

  it("a write token passes for bookmark and note on books in scope, and for nothing else", async () => {
    const all = await tokens.create({label: "wall", scope: {all: true}, write: true});
    for (const op of ["bookmark", "note", ...READ_OPS]) {
      const r = await tokens.authorize(all.token, op, String(b1._id));
      assert.strictEqual(r.ok, true, op);
      assert.strictEqual(r.write, true, op);
    }
    assert.strictEqual((await tokens.authorize(all.token, "check")).write, true);
    const one = await tokens.create({label: "wone", scope: {books: [String(b1._id)]}, write: true});
    assert.strictEqual((await tokens.authorize(one.token, "note", String(b1._id))).ok, true);
    for (const op of ["bookmark", "note"]) {
      const out = await tokens.authorize(one.token, op, String(b2._id));
      assert.deepStrictEqual([out.ok, out.status], [false, 403], "out of scope: " + op);
      assert.strictEqual((await tokens.authorize(one.token, op)).status, 403, "no book id: " + op);
    }
    const tags = await tokens.create({label: "wtag", scope: {tags: ["b"]}, write: true});
    assert.strictEqual((await tokens.authorize(tags.token, "bookmark", String(b2._id))).ok, true);
    assert.strictEqual((await tokens.authorize(tags.token, "bookmark", String(b1._id))).status, 403);
    // still nothing else, and `write: "yes"` or `write: 1` do not count
    for (const op of ["insert", "update", "remove", "find", "findOne", "sections-write", "section ", "move-all", "db", "notes", "", undefined, "__proto__"]) {
      const r = await tokens.authorize(all.token, op, String(b1._id));
      assert.deepStrictEqual([r.ok, r.status], [false, 403], String(op));
    }
    const col = await db.collectionOf("tokens");
    const odd = await tokens.create({label: "odd", scope: {all: true}});
    await col.updateOne({label: "odd"}, {$set: {write: "true"}});
    assert.strictEqual((await tokens.authorize(odd.token, "note", String(b1._id))).status, 403);
    await col.updateOne({label: "odd"}, {$set: {write: 1}});
    assert.strictEqual((await tokens.authorize(odd.token, "bookmark", String(b1._id))).status, 403);
    // revoked and expired write tokens are refused like any other
    await tokens.revoke("wall");
    assert.strictEqual((await tokens.authorize(all.token, "note", String(b1._id))).status, 401);
  });

  it("move needs a writer and a book in scope; section needs a writer with scope {all: true}; read-only and legacy tokens get 403", async () => {
    const all = await tokens.create({label: "mvall", scope: {all: true}, write: true});
    const one = await tokens.create({label: "mvone", scope: {books: [String(b1._id)]}, write: true});
    const ro = await tokens.create({label: "mvro", scope: {all: true}});
    const legacy = await tokens.create({label: "mvlegacy", scope: {all: true}});
    await (await db.collectionOf("tokens")).updateOne({label: "mvlegacy"}, {$unset: {write: ""}});
    assert.ok(tokens.ALLOWED_OPS.includes("move") && tokens.ALLOWED_OPS.includes("section"));
    assert.strictEqual((await tokens.authorize(all.token, "move", String(b2._id))).ok, true);
    assert.strictEqual((await tokens.authorize(all.token, "section")).ok, true);
    assert.strictEqual((await tokens.authorize(one.token, "move", String(b1._id))).ok, true);
    // a book outside the scope, or no book at all
    assert.deepStrictEqual(((r) => [r.ok, r.status])(await tokens.authorize(one.token, "move", String(b2._id))), [false, 403]);
    assert.strictEqual((await tokens.authorize(one.token, "move")).status, 403);
    // the section headers belong to the whole library
    assert.deepStrictEqual(((r) => [r.ok, r.status, r.reason])(await tokens.authorize(one.token, "section")), [false, 403, "token scope"]);
    for (const t of [ro.token, legacy.token]) {
      for (const op of ["move", "section"]) {
        const r = await tokens.authorize(t, op, String(b1._id));
        assert.deepStrictEqual([r.ok, r.status, r.reason], [false, 403, "read-only token"], op);
      }
    }
    assert.strictEqual((await tokens.authorize("lib1_" + "c".repeat(32), "move", String(b1._id))).status, 401);
  });

  it("guestWrite: on by default (no record), persisted, strict, and the room ops follow it at once", async () => {
    await (await db.collectionOf("settings")).deleteMany({});
    assert.strictEqual(await tokens.getGuestWrite(), true);
    const ro = await tokens.create({label: "gro", scope: {all: true}});
    const one = await tokens.create({label: "gone", scope: {books: [String(b1._id)]}});
    const w = await tokens.create({label: "gw", scope: {all: true}, write: true});
    const own = await tokens.create({label: "gown", scope: {all: true}, owner: true});
    assert.deepStrictEqual([own.record.write, own.record.owner], [true, true], "owner implies write");
    assert.deepStrictEqual([w.record.owner, ro.record.owner], [false, false]);
    const id1 = String(b1._id);
    // on: a read-only token moves books in scope and sections (scope all), but not notes or bookmarks, and no settings
    const a = await tokens.authorize(ro.token, "check");
    assert.deepStrictEqual([a.write, a.tokenWrite, a.owner, a.guestWrite], [true, false, false, true]);
    assert.strictEqual((await tokens.authorize(ro.token, "move", id1)).ok, true);
    assert.strictEqual((await tokens.authorize(ro.token, "section")).ok, true);
    assert.strictEqual((await tokens.authorize(ro.token, "bookmark", id1)).status, 403);
    assert.strictEqual((await tokens.authorize(ro.token, "note", id1)).status, 403);
    assert.deepStrictEqual(((r) => [r.status, r.reason])(await tokens.authorize(ro.token, "settings")), [403, "owner only"]);
    assert.strictEqual((await tokens.authorize(w.token, "settings")).status, 403, "write is not owner");
    // scope still limits
    assert.strictEqual((await tokens.authorize(one.token, "move", id1)).ok, true);
    assert.strictEqual((await tokens.authorize(one.token, "move", String(b2._id))).status, 403);
    assert.deepStrictEqual(((r) => [r.status, r.reason])(await tokens.authorize(one.token, "section")), [403, "token scope"]);
    // revoked or expired tokens get nothing
    const dead = await tokens.create({label: "gdead", scope: {all: true}});
    await tokens.revoke("gdead");
    assert.strictEqual((await tokens.authorize(dead.token, "move", id1)).status, 401);
    const old = await tokens.create({label: "gold", scope: {all: true}, expires: new Date(Date.now() - 1000)});
    assert.strictEqual((await tokens.authorize(old.token, "section")).status, 401);
    // the owner sets it off; immediately refused, persisted in the database
    assert.strictEqual((await tokens.authorize(own.token, "settings")).ok, true);
    assert.strictEqual(await tokens.setGuestWrite(false), false);
    assert.deepStrictEqual(await (await db.collectionOf("settings")).findOne({_id: "room"}).then((d) => [d._id, d.guestWrite]), ["room", false]);
    const off = await tokens.authorize(ro.token, "check");
    assert.deepStrictEqual([off.write, off.guestWrite], [false, false]);
    assert.deepStrictEqual(((r) => [r.status, r.reason])(await tokens.authorize(ro.token, "move", id1)), [403, "read-only token"]);
    assert.strictEqual((await tokens.authorize(ro.token, "section")).status, 403);
    assert.strictEqual((await tokens.authorize(w.token, "move", id1)).ok, true, "a writer keeps writing");
    assert.strictEqual((await tokens.authorize(own.token, "section")).ok, true);
    // strict
    for (const bad of ["true", 1, 0, null, undefined, {}, []]) {
      await assert.rejects(tokens.setGuestWrite(bad), /boolean/);
    }
    assert.strictEqual(await tokens.getGuestWrite(), false);
    await tokens.setGuestWrite(true);
    assert.strictEqual((await tokens.authorize(ro.token, "move", id1)).ok, true);
    assert.ok(tokens.ALLOWED_OPS.includes("settings"));
    // a record as older versions stored it: no owner field
    await (await db.collectionOf("tokens")).updateOne({label: "gw"}, {$unset: {owner: ""}});
    assert.strictEqual((await tokens.authorize(w.token, "check")).owner, false);
    // owner without write (hand-edited record) is not an owner
    await (await db.collectionOf("tokens")).updateOne({label: "gown"}, {$set: {write: false}});
    assert.strictEqual((await tokens.authorize(own.token, "settings")).status, 403);
    await tokens.setGuestWrite(false);
  });

  it("tokens-cli: create --owner implies write; list shows owner; set changes write/owner by label or id prefix and refuses ambiguity", async () => {
    const {spawnSync} = require("child_process");
    const col = await db.collectionOf("tokens");
    const cli = (...args) => spawnSync(process.execPath, [require("path").join(__dirname, "tokens-cli.js"), ...args], {
      env: {...process.env, MONGO_DB_NAME: "library_test_tmp"}, encoding: "utf8"
    });
    const c = cli("create", "--label", "cli-owner", "--all", "--owner");
    assert.strictEqual(c.status, 0, c.stderr);
    assert.match(c.stdout, /owner:\s+yes/);
    const rec = await col.findOne({label: "cli-owner"});
    assert.deepStrictEqual([rec.write, rec.owner], [true, true]);
    assert.match(cli("list").stdout.split("\n").find((l) => l.includes("cli-owner")), /\twrite\towner\t/);
    cli("create", "--label", "cli-plain", "--all");
    assert.match(cli("list").stdout.split("\n").find((l) => l.includes("cli-plain")), /\tread-only\t-\t/);
    // set by label
    let r = cli("set", "cli-plain", "--owner");
    assert.strictEqual(r.status, 0, r.stderr);
    assert.deepStrictEqual(await col.findOne({label: "cli-plain"}).then((d) => [d.write, d.owner]), [true, true]);
    r = cli("set", "cli-plain", "--no-owner");
    assert.deepStrictEqual(await col.findOne({label: "cli-plain"}).then((d) => [d.write, d.owner]), [true, false]);
    // by id prefix; --no-write also drops owner
    const id = String((await col.findOne({label: "cli-owner"}))._id);
    r = cli("set", id.slice(0, 12), "--no-write");
    assert.strictEqual(r.status, 0, r.stderr);
    assert.deepStrictEqual(await col.findOne({label: "cli-owner"}).then((d) => [d.write, d.owner]), [false, false]);
    // unknown, ambiguous, no change given
    assert.notStrictEqual(cli("set", "nobody-here", "--write").status, 0);
    cli("create", "--label", "twin", "--all");
    cli("create", "--label", "twin", "--all");
    r = cli("set", "twin", "--write");
    assert.notStrictEqual(r.status, 0);
    assert.match(r.stderr, /ambiguous/);
    assert.strictEqual(await col.countDocuments({label: "twin", write: true}), 0);
    assert.notStrictEqual(cli("set", "cli-plain").status, 0);
    // an id prefix shared by every token (the empty-ish "0") is refused too: too short
    assert.notStrictEqual(cli("set", id.slice(0, 2), "--write").status, 0);
  });

  it("cleanMove and parseWrite (sections.js) accept only the documented shapes", () => {
    const sections = require("./sections.js");
    const id = "a".repeat(24);
    assert.deepStrictEqual(sections.cleanMove({k: "book", id, p: [1, 2, 3], r: [0, 1, 0], final: true, evil: 1}),
      {k: "book", id, p: [1, 2, 3], final: true, r: [0, 1, 0, "XYZ"]});
    assert.deepStrictEqual(sections.cleanMove({k: "section", id, p: [1, 2, 3], r: [0, 1, 0, "XYZ"]}).r, [0, 1, 0]);
    assert.strictEqual(sections.cleanMove({id, p: [1, 2, 3], r: [0, 1, 0]}).k, "book");
    const q = sections.cleanMove({id, p: [0, 0, 0], q: [0, 0, 0, 2 / 2]});
    assert.deepStrictEqual(sections.rotationOf(q), [0, 0, 0, "XYZ"]);
    const bad = [null, [], {id, p: [1, 2, 3]}, {id: "x", p: [1, 2, 3], r: [0, 0, 0]}, {id: id.toUpperCase(), p: [1, 2, 3], r: [0, 0, 0]},
      {id, p: [1, 2, 101], r: [0, 0, 0]}, {id, p: [1, 2], r: [0, 0, 0]}, {id, p: [1, 2, NaN], r: [0, 0, 0]}, {id, p: [1, 2, "3"], r: [0, 0, 0]},
      {id, p: [1, 2, 3], r: [0, 0, 0, "ZYX"]}, {id, p: [1, 2, 3], r: [0, 0]}, {id, p: [1, 2, 3], q: [0, 0, 0, 0]}, {id, p: [1, 2, 3], q: [0, 0, 0, 5]},
      {id, p: [1, 2, 3], q: [0, 0, 0, 1], r: [0, 0, 0]}, {k: "shelf", id, p: [1, 2, 3], r: [0, 0, 0]}, {id, p: [Infinity, 0, 0], r: [0, 0, 0]}];
    for (const m of bad) {
      assert.strictEqual(sections.cleanMove(m), null, JSON.stringify(m));
    }
    assert.deepStrictEqual(sections.parseWrite({action: "remove", id}), {action: "remove", input: {id}});
    assert.deepStrictEqual(sections.parseWrite({action: "edit", id, title: " T "}).input, {id, title: "T"});
    for (const body of [null, {}, {action: "drop"}, {action: "add", title: "x"}, {action: "add", title: "x", position: [0, 0, 0], rotation: [0, 0, 0], extra: 1},
      {action: "edit", id}, {action: "edit", id: "zz", title: "x"}, {action: "remove"}, {action: "remove", id, title: "x"}, {action: "add", title: "x", position: [0, 0, 500], rotation: [0, 0, 0]},
      {action: "__proto__"}, {action: "add", title: "  ", position: [0, 0, 0], rotation: [0, 0, 0]}]) {
      assert.throws(() => sections.parseWrite(body), Error, JSON.stringify(body));
    }
  });

  it("the shared note and bookmark functions validate and write (what the local websocket and the hub both call)", async () => {
    const notes = require("./notes.js");
    const id = String(b1._id);
    assert.deepStrictEqual(await notes.setBookmark(id, 12), {_id: id, bookmark: "12"});
    assert.strictEqual((await db.findOne({_id: id})).bookmark, "12");
    assert.deepStrictEqual(await notes.setBookmark(id, "epubcfi(/6/4!/4/2)"), {_id: id, bookmark: "epubcfi(/6/4!/4/2)"});
    for (const bad of ["", "a b", "x".repeat(501), NaN, null, {}, [1], true]) {
      await assert.rejects(notes.setBookmark(id, bad), /Invalid bookmark/, JSON.stringify(bad));
    }
    await assert.rejects(notes.setBookmark("nothex", 1), /Invalid book id/);
    const added = await notes.run(id, "add", notes.parseWrite({action: "add", mark: "idea", text: "hello", at: "3"}).input);
    assert.strictEqual(added.length, 1);
    assert.deepStrictEqual(added[0].book, id);
    const nid = added[0].id;
    const edited = await notes.run(id, "edit", notes.parseWrite({action: "edit", id: nid, text: "changed"}).input);
    assert.strictEqual(edited[0].text, "changed");
    assert.strictEqual((await notes.run(id, "remove", notes.parseWrite({action: "remove", id: nid}).input)).length, 0);
    for (const bad of [
      null, [], {}, {action: "drop"}, {action: "__proto__"}, {action: "add", text: "x", mark: "bogus"}, {action: "add", text: "", mark: "idea"},
      {action: "add", text: "x", mark: "idea", extra: 1}, {action: "add", text: "x", mark: "idea", id: "zz"}, {action: "add", text: "x", mark: "idea", created: "1"},
      {action: "add", text: "x".repeat(20001), mark: "idea"}, {action: "add", text: "x", mark: "idea", at: "a b"}, {action: "edit"}, {action: "edit", id: nid},
      {action: "edit", id: "abc", text: "x"}, {action: "remove"}, {action: "remove", id: nid, text: "x"}, {action: "remove", id: "1".repeat(23)}
    ]) {
      assert.throws(() => notes.parseWrite(bad), Error, JSON.stringify(bad));
    }
    await (await db.collectionOf("notes")).deleteMany({book: b1._id});
  });

  it("refuses write and unknown ops with 403", async () => {
    const {token} = await tokens.create({label: "w", scope: {all: true}});
    for (const op of ["insert", "update", "remove", "find", "note", "section", "bookmark", "", undefined, "__proto__"]) {
      const r = await tokens.authorize(token, op, String(b1._id));
      assert.deepStrictEqual([r.ok, r.status], [false, 403], String(op));
    }
  });

  it("filterBook strips path and internals", async () => {
    const f = await tokens.filterBook({...b1, secret: 1});
    assert.strictEqual(f.path, undefined);
    assert.strictEqual(f.cover, undefined);
    assert.strictEqual(f.secret, undefined);
    assert.strictEqual(f.title, "One");
    assert.strictEqual(f.hasCover, true);
    const eul = await tokens.filterBook({title: "x", position: [1, 2, 3], rotation: [0.1, 0.2, 0.3, "XYZ"]});
    assert.deepStrictEqual(eul.rotation, [0.1, 0.2, 0.3, "XYZ"], "Euler rotation with its order survives");
    assert.strictEqual((await tokens.filterBook({title: "x", rotation: [0.1, 0.2, 0.3, "<script>"]})).rotation, undefined);
    assert.strictEqual((await tokens.filterBook({title: "x", rotation: [0.1, "a", 0.3, "XYZ"]})).rotation, undefined);
    assert.strictEqual((await tokens.filterBook({title: "x", path: "/a/b/c.EPUB"})).format, "epub");
    assert.strictEqual((await tokens.filterBook({title: "x", url: "https://e.org/a.pdf?x=1"})).format, "pdf");
    assert.strictEqual((await tokens.filterBook({title: "x", path: "/a/b/c.txt"})).format, undefined);
    assert.strictEqual(typeof f._id, "string");
    assert.ok(!JSON.stringify(f).includes("/secret"));
    const g = await tokens.filterBook(b2);
    assert.strictEqual(g.url, "https://example.org/two.pdf");
    assert.strictEqual((await tokens.filterBook({title: "x", url: "file:///etc/passwd"})).url, undefined);
    assert.ok(b1.path, "input not mutated");
  });

  it("filterBook keeps a valid layout (position, rotation, color) and drops malformed ones", async () => {
    const ok = await tokens.filterBook({title: "L", position: [1, 2.5, -3], rotation: [0, 1, 0], color: "#a1b2c3"});
    assert.deepStrictEqual([ok.position, ok.rotation, ok.color], [[1, 2.5, -3], [0, 1, 0], "#a1b2c3"]);
    const bad = await tokens.filterBook({title: "L", position: [1, 2], rotation: [0, "1", 0], color: "<script>"});
    assert.deepStrictEqual([bad.position, bad.rotation, bad.color], [undefined, undefined, undefined]);
    for (const v of [[NaN, 0, 0], [Infinity, 0, 0], [1, 2, 3, 4], "1,2,3", {0: 1, 1: 2, 2: 3}, null, [null, 0, 0]]) {
      const f = await tokens.filterBook({title: "L", position: v, rotation: v});
      assert.deepStrictEqual([f.position, f.rotation], [undefined, undefined], JSON.stringify(v));
    }
    assert.strictEqual((await tokens.filterBook({title: "L", color: 12})).color, undefined);
    assert.strictEqual((await tokens.filterBook({title: "L", color: "#" + "f".repeat(60)})).color, undefined);
  });

  it("the sections op is allowed with any valid token, and filterSection keeps only drawable fields", async () => {
    const {token} = await tokens.create({label: "s", scope: {books: [String(b1._id)]}});
    assert.strictEqual((await tokens.authorize(token, "sections")).ok, true);
    assert.strictEqual((await tokens.authorize("lib1_" + "b".repeat(32), "sections")).status, 401);
    assert.ok(tokens.ALLOWED_OPS.includes("sections"));
    // `check` (visitor websocket of the hub): any valid token, no book needed, nothing else changes
    assert.strictEqual((await tokens.authorize(token, "check")).ok, true);
    assert.strictEqual((await tokens.authorize("lib1_" + "b".repeat(32), "check")).status, 401);
    assert.ok(tokens.ALLOWED_OPS.includes("check"));
    assert.deepStrictEqual(
      tokens.filterSection({_id: "abc", title: "T", position: [0, 1, 2], rotation: [0, 0, 0], created: 1, secret: 1}),
      {id: "abc", title: "T", position: [0, 1, 2], rotation: [0, 0, 0]}
    );
    assert.strictEqual(tokens.filterSection({_id: "abc", title: "T", position: [0, 1], rotation: [0, 0, 0]}), null);
    assert.strictEqual(tokens.filterSection({_id: "abc", title: 5, position: [0, 1, 2], rotation: [0, 0, 0]}), null);
  });

  it("private defaults to false, the CLI flag sets it, and check answers label and private", async () => {
    const col = await db.collectionOf("tokens");
    const plain = await tokens.create({label: "pplain", scope: {all: true}});
    assert.strictEqual(plain.record.private, false);
    assert.strictEqual((await col.findOne({label: "pplain"})).private, false);
    const a = await tokens.authorize(plain.token, "check");
    assert.strictEqual(a.private, false);
    assert.strictEqual(a.label, "pplain");
    // a record as older versions stored it: no `private` field
    const old = await tokens.create({label: "pold", scope: {all: true}});
    await col.updateOne({label: "pold"}, {$unset: {private: ""}});
    assert.strictEqual((await tokens.authorize(old.token, "check")).private, false);
    assert.strictEqual((await tokens.list()).find((r) => r.label === "pold").private, false);
    const priv = await tokens.create({label: "ppriv", scope: {all: true}, private: true});
    assert.strictEqual((await tokens.authorize(priv.token, "check")).private, true);
    // the label that leaves through check is sanitized
    const dirty = await tokens.create({label: "  <b>Ana</b>\u0007\u202e\n" + "x".repeat(40), scope: {all: true}});
    const d = await tokens.authorize(dirty.token, "check");
    assert.ok(d.label.length <= 24 && !/[<>&\u0007\u202e\n]/.test(d.label), d.label);
    assert.strictEqual(tokens.cleanLabel("a\u0000b"), "a b");
    // CLI
    const {spawnSync} = require("child_process");
    const cli = (...args) => spawnSync(process.execPath, [require("path").join(__dirname, "tokens-cli.js"), ...args], {
      env: {...process.env, MONGO_DB_NAME: "library_test_tmp"}, encoding: "utf8"
    });
    const p = cli("create", "--label", "cli-private", "--all", "--private");
    assert.strictEqual(p.status, 0, p.stderr);
    assert.match(p.stdout, /private:\s+yes/);
    assert.match(cli("create", "--label", "cli-public", "--all").stdout, /private:\s+no/);
    const listing = cli("list").stdout.split("\n");
    assert.match(listing.find((l) => l.includes("cli-private")), /\tprivate\t/);
    assert.match(listing.find((l) => l.includes("cli-public")), /\tpublic\t/);
    assert.strictEqual((await col.findOne({label: "cli-private"})).private, true);
  });

  it("fails closed on DB error", async () => {
    const saved = db.collectionOf;
    db.collectionOf = async () => { throw new Error("down"); };
    try {
      const r = await tokens.authorize("lib1_" + "a".repeat(32), "books");
      assert.strictEqual(r.ok, false);
    } finally {
      db.collectionOf = saved;
    }
  });
});
