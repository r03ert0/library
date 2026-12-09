// bookmarks.spec.js
// server-side code (tests)
// node:test; run alone, with the test database:
//   MONGO_DB_NAME=library_test_tmp node --test bookmarks.spec.js
// The macOS parts are skipped on other platforms.

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const url = require("url");
const {execFile} = require("child_process");
const {MongoClient} = require("mongodb");

if (process.env.MONGO_DB_NAME !== "library_test_tmp") {
  throw new Error("Run with MONGO_DB_NAME=library_test_tmp: these tests write to the database");
}
process.env.LIBRARY_NO_ENRICH = "1";

const db = require("./db.js");
const bookmarks = require("./bookmarks.js");
const relink = require("./relink.js");
const library = require("./library.js");

const darwin = process.platform === "darwin";
const mac = {skip: !darwin};
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bookmarks-spec-")));
const PDF = "%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n";

const makePdf = (dir, name) => {
  const file = path.join(dir, name);
  fs.mkdirSync(path.dirname(file), {recursive: true});
  fs.writeFileSync(file, PDF);

  return file;
};

// library.js as the only middleware of a plain http server
let server;
let base;
const start = () => new Promise((resolve) => {
  server = http.createServer((req, res) => {
    req._parsedUrl = url.parse(req.url);
    library(req, res, () => { res.statusCode = 404; res.end("next"); });
  });
  server.listen(0, "127.0.0.1", () => {
    base = `http://127.0.0.1:${server.address().port}`;
    resolve();
  });
});

const request = (method, pathAndQuery, {headers = {}, body} = {}) => new Promise((resolve, reject) => {
  const req = http.request(base + pathAndQuery, {method, headers}, (res) => {
    const chunks = [];
    res.on("data", (c) => chunks.push(c));
    res.on("end", () => resolve({status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString()}));
  });
  req.on("error", reject);
  req.end(body);
});
const LOCAL = {"X-Library-Upload": "1", "Content-Type": "application/json"};
const postAdd = (paths, headers = LOCAL) => request("POST", "/?mode=add", {headers, body: JSON.stringify({paths})});
const readUrl = (file) => `/?mode=read&path=${encodeURIComponent(escape(file))}`;

test.before(async () => {
  await start();
  await (await db.collectionOf("library")).deleteMany({});
});

test.after(async () => {
  server.close();
  server.closeAllConnections();
  const client = await MongoClient.connect(process.env.MONGO_URL || "mongodb://127.0.0.1:27017");
  await client.db("library_test_tmp").dropDatabase();
  await client.close();
  fs.rmSync(tmp, {recursive: true, force: true});
  setImmediate(() => process.exit(0)); // db.js keeps its connection open
});

test("create, move, rename and resolve a bookmark", mac, async () => {
  const file = makePdf(tmp, "a/first.pdf");
  const mark = await bookmarks.create(file);
  assert.match(mark, /^[A-Za-z0-9+/]+=*$/);
  const same = await bookmarks.resolve(mark);
  assert.strictEqual(same.path, file);
  assert.strictEqual(same.stale, false);

  fs.mkdirSync(path.join(tmp, "b"));
  const moved = path.join(tmp, "b", "renamed.pdf");
  fs.renameSync(file, moved);
  const found = await bookmarks.resolve(mark);
  assert.strictEqual(found.path, moved);
  assert.strictEqual(found.stale, true);

  const fresh = await bookmarks.create(moved);
  assert.strictEqual((await bookmarks.resolve(fresh)).stale, false);
});

test("a deleted file resolves to null", mac, async () => {
  const file = makePdf(tmp, "c/gone.pdf");
  const mark = await bookmarks.create(file);
  fs.unlinkSync(file);
  assert.strictEqual(await bookmarks.resolve(mark), null);
  assert.strictEqual(await bookmarks.create(file), null);
});

test("bad input gives null, not an error", async () => {
  assert.strictEqual(await bookmarks.resolve("not base64 !"), null);
  assert.strictEqual(await bookmarks.resolve("AAAA"), null);
  assert.strictEqual(await bookmarks.resolve(42), null);
  assert.strictEqual(await bookmarks.create("relative/path.pdf"), null);
  assert.strictEqual(await bookmarks.create(undefined), null);
});

test("quotes, spaces, unicode, $(...) and backticks in names", mac, async () => {
  const canary = path.join(tmp, "canary");
  const names = [
    "it's \"quoted\".pdf", "with spaces  here.pdf", "ünïcödé 書 😀.pdf",
    `$(touch ${canary}).pdf`, `\`touch ${canary}\`.pdf`, "semi;colon && pipe | star *.pdf", "back\\slash.pdf"
  ];
  for (const name of names) {
    const file = makePdf(path.join(tmp, "odd"), name);
    const mark = await bookmarks.create(file);
    assert.ok(mark, `no bookmark for ${name}`);
    const dest = path.join(tmp, "odd2", `moved ${name}`);
    fs.mkdirSync(path.dirname(dest), {recursive: true});
    fs.renameSync(file, dest);
    assert.strictEqual((await bookmarks.resolve(mark)).path.normalize("NFC"), dest.normalize("NFC"), name);
  }
  assert.strictEqual(fs.existsSync(canary), false, "a path was run as a command");
});

test("relink through the read route after a move", mac, async () => {
  const file = makePdf(tmp, "r/old name.pdf");
  const mark = await bookmarks.create(file);
  const book = await db.insert({path: file, title: "Moved", fileBookmark: mark});
  assert.strictEqual((await request("GET", readUrl(file))).status, 200);

  const dest = path.join(tmp, "r2", "new name.pdf");
  fs.mkdirSync(path.dirname(dest));
  fs.renameSync(file, dest);

  const first = await request("GET", readUrl(file));
  assert.strictEqual(first.status, 200);
  assert.strictEqual(first.text, PDF);
  const record = await db.findOne({_id: String(book._id)});
  assert.strictEqual(record.path, dest);
  assert.strictEqual(record.previousPath, file);
  assert.ok(record.fileBookmark);

  // the old path (an open viewer tab) and the new one both work
  assert.strictEqual((await request("GET", readUrl(file))).status, 200);
  assert.strictEqual((await request("GET", readUrl(dest))).status, 200);
  assert.strictEqual((await relink.findByPath(file))._id.toString(), String(book._id));
});

test("the list finds a moved book again", mac, async () => {
  const file = makePdf(tmp, "l/list.pdf");
  const book = await db.insert({path: file, title: "Listed", fileBookmark: await bookmarks.create(file)});
  const dest = path.join(tmp, "l2", "list-moved.pdf");
  fs.mkdirSync(path.dirname(dest));
  fs.renameSync(file, dest);
  const res = await request("GET", "/?books=true");
  assert.strictEqual(res.status, 200);
  const listed = JSON.parse(res.text).body.find((b) => b.title === "Listed");
  assert.strictEqual(listed.path, dest);
  assert.strictEqual(listed.fileBookmark, undefined);
  assert.strictEqual((await db.findOne({_id: String(book._id)})).path, dest);
});

test("a missing volume or file fails fast and quietly", async () => {
  const gone = "/Volumes/NoSuchVolume_for_tests/Books/x.pdf";
  const book = await db.insert({path: gone, title: "Unmounted", fileBookmark: "AAAA"});
  const logs = [];
  const original = console.log;
  console.log = (...a) => { logs.push(a.join(" ")); };
  const t0 = Date.now();
  let res;
  let relinked;
  try {
    res = await request("GET", readUrl(gone));
    relinked = await relink.relinkBook(await db.findOne({_id: String(book._id)}), {minGapMs: 0});
  } finally {
    console.log = original;
  }
  assert.strictEqual(res.status, 404);
  assert.strictEqual(relinked, null);
  assert.ok(Date.now() - t0 < 1000, `took ${Date.now() - t0} ms`);
  assert.deepStrictEqual(logs.filter((l) => /relink|error/i.test(l)), []);

  // a book with a bookmark whose file was deleted
  const file = makePdf(tmp, "d/deleted.pdf");
  const mark = await bookmarks.create(file);
  const other = await db.insert({path: file, title: "Deleted", fileBookmark: mark});
  fs.unlinkSync(file);
  assert.strictEqual((await request("GET", readUrl(file))).status, 404);
  assert.strictEqual((await db.findOne({_id: String(other._id)})).path, file);
});

test("mode=pick: adds the chosen books, refused without header, foreign origin, and on a hub", async () => {
  const a = makePdf(tmp, "p/Pick_One.pdf");
  const b = makePdf(tmp, "p/Pick Two.pdf");
  process.env.LIBRARY_PICK_STUB = JSON.stringify([a, b]);

  const noHeader = await request("POST", "/?mode=pick");
  assert.strictEqual(noHeader.status, 403);
  const foreign = await request("POST", "/?mode=pick", {headers: {"X-Library-Upload": "1", Origin: "https://evil.example"}});
  assert.strictEqual(foreign.status, 403);
  assert.strictEqual(await (await db.collectionOf("library")).countDocuments({path: a}), 0);

  const res = await request("POST", "/?mode=pick", {headers: {"X-Library-Upload": "1", Origin: base}});
  assert.strictEqual(res.status, 200);
  const out = JSON.parse(res.text);
  assert.strictEqual(out.ok, true);
  assert.deepStrictEqual(out.added.map((x) => x.title).sort(), ["Pick One", "Pick Two"]);
  const record = await db.findOne({path: a});
  assert.strictEqual(record.title, "Pick One");
  assert.deepStrictEqual(record.authors, []);
  assert.strictEqual(Boolean(record.fileBookmark), darwin);

  // picking the same again: skipped
  const again = JSON.parse((await request("POST", "/?mode=pick", {headers: LOCAL})).text);
  assert.strictEqual(again.added.length, 0);
  assert.strictEqual(again.skipped.length, 2);

  // cancelled
  process.env.LIBRARY_PICK_STUB = "[]";
  assert.strictEqual(JSON.parse((await request("POST", "/?mode=pick", {headers: LOCAL})).text).cancelled, true);

  library.setHubMode(true);
  try {
    assert.strictEqual((await request("POST", "/?mode=pick", {headers: LOCAL})).status, 404);
    assert.strictEqual((await postAdd([a])).status, 404);
  } finally {
    library.setHubMode(false);
    delete process.env.LIBRARY_PICK_STUB;
  }
});

test("mode=add: what is refused", async () => {
  const good = makePdf(tmp, "add/ok book.pdf");
  const dir = path.join(tmp, "add", "folder.pdf");
  fs.mkdirSync(dir);
  const text = path.join(tmp, "add", "notes.txt");
  fs.writeFileSync(text, PDF);
  const fake = path.join(tmp, "add", "fake.pdf");
  fs.writeFileSync(fake, "this is not a pdf at all, just text\n");
  const fakeEpub = path.join(tmp, "add", "fake.epub");
  fs.writeFileSync(fakeEpub, PDF);
  const fakeDjvu = path.join(tmp, "add", "fake.djvu");
  fs.writeFileSync(fakeDjvu, PDF);
  const secret = path.join(tmp, "add", "secret.txt");
  fs.writeFileSync(secret, "not a book, long enough to pass a size check\n");
  const link = path.join(tmp, "add", "link.pdf");
  fs.symlinkSync(secret, link);
  const tiny = path.join(tmp, "add", "tiny.pdf");
  fs.writeFileSync(tiny, "%PDF-");

  const res = await postAdd([
    "relative/book.pdf", `${tmp}/add/../add/ok book.pdf`, dir, text, fake, fakeEpub, fakeDjvu, link, tiny,
    `${tmp}/add/missing.pdf`, "", 42, `${tmp}//add//ok book.pdf`, good
  ]);
  assert.strictEqual(res.status, 200);
  const out = JSON.parse(res.text);
  assert.deepStrictEqual(out.added.map((x) => x.title), ["ok book"]);
  assert.strictEqual(out.refused.length, 13, JSON.stringify(out.refused));
  assert.strictEqual(out.skipped.length, 0);
  for (const reason of ["the path is not absolute", "the path is not normalised", "not a regular file",
    "not a pdf, epub or djvu file", "the content is not a pdf file", "the content is not a epub file", "the content is not a djvu file"]) {
    assert.ok(out.refused.some((r) => r.reason === reason), reason);
  }
  assert.strictEqual(await (await db.collectionOf("library")).countDocuments({path: {$in: [link, fake, dir, tiny]}}), 0);

  // duplicates: in the same request, and already in the library
  const dup = JSON.parse((await postAdd([good, good])).text);
  assert.strictEqual(dup.added.length, 0);
  assert.strictEqual(dup.skipped.length, 2);
  assert.strictEqual(await (await db.collectionOf("library")).countDocuments({path: good}), 1);
});

test("mode=add: more than 500 paths, bad bodies, and the header", async () => {
  const many = Array.from({length: 501}, (_, i) => `/tmp/none${i}.pdf`);
  assert.strictEqual((await postAdd(many)).status, 413);
  assert.strictEqual((await request("POST", "/?mode=add", {headers: LOCAL, body: "{not json"})).status, 400);
  assert.strictEqual((await request("POST", "/?mode=add", {headers: LOCAL, body: JSON.stringify({paths: "x"})})).status, 400);
  assert.strictEqual((await postAdd([], {"Content-Type": "application/json"})).status, 403);
});

test("a file that moved is recognised when added again", mac, async () => {
  const file = makePdf(tmp, "m/before.pdf");
  const book = await db.insert({path: file, title: "Before", fileBookmark: await bookmarks.create(file)});
  const dest = path.join(tmp, "m2", "after.pdf");
  fs.mkdirSync(path.dirname(dest));
  fs.renameSync(file, dest);
  const out = JSON.parse((await postAdd([dest])).text);
  assert.strictEqual(out.added.length, 0);
  assert.strictEqual(out.skipped.length, 1);
  assert.strictEqual((await db.findOne({_id: String(book._id)})).path, dest);
});

const runNode = (args, env) => new Promise((resolve) => {
  execFile(process.execPath, args, {env: {...process.env, ...env}, cwd: __dirname, timeout: 60000}, (err, stdout, stderr) => {
    resolve({code: err ? err.code : 0, stdout, stderr});
  });
});

test("import_tsv.js: check-only changes nothing; --apply adds bookmarks unless --no-bookmarks", async () => {
  const a = makePdf(tmp, "tsv/one.pdf");
  const b = makePdf(tmp, "tsv/two.pdf");
  const tsv = path.join(tmp, "list.tsv");
  fs.writeFileSync(tsv, `${a}\tAuthor One\tTitle One\n${b}\tAuthor Two\tTitle Two\n`);
  const col = await db.collectionOf("library");
  const before = await col.countDocuments({});

  const check = await runNode(["import_tsv.js", tsv], {});
  assert.strictEqual(check.code, 0, check.stderr);
  assert.match(check.stdout, /Nothing was changed/);
  assert.strictEqual(await col.countDocuments({}), before);

  const apply = await runNode(["import_tsv.js", tsv, "--apply", "--no-bookmarks"], {});
  assert.strictEqual(apply.code, 0, apply.stderr);
  assert.strictEqual((await col.findOne({path: a})).fileBookmark, undefined);
  await col.deleteMany({path: {$in: [a, b]}});

  const withMarks = await runNode(["import_tsv.js", tsv, "--apply"], {});
  assert.strictEqual(withMarks.code, 0, withMarks.stderr);
  assert.strictEqual(Boolean((await col.findOne({path: a})).fileBookmark), darwin);
  assert.strictEqual((await col.findOne({path: b})).title, "Title Two");
});

test("bookmarks-cli.js: status and relink are check-only, backfill needs --apply", mac, async () => {
  const col = await db.collectionOf("library");
  const file = makePdf(tmp, "cli/x.pdf");
  const book = await db.insert({path: file, title: "Cli"});
  const mark = await bookmarks.create(file);
  const moved = await db.insert({path: makePdf(tmp, "cli/y.pdf"), title: "CliMoved"});
  await col.updateOne({_id: moved._id}, {$set: {fileBookmark: await bookmarks.create(moved.path)}});
  const dest = path.join(tmp, "cli", "y-moved.pdf");
  fs.renameSync(moved.path, dest);

  const status = await runNode(["bookmarks-cli.js", "status"], {});
  assert.match(status.stdout, /relinkable \(bookmark finds it\): 1/);

  const dry = await runNode(["bookmarks-cli.js", "backfill"], {});
  assert.match(dry.stdout, /Nothing was changed/);
  assert.strictEqual((await col.findOne({_id: book._id})).fileBookmark, undefined);
  const dryRelink = await runNode(["bookmarks-cli.js", "relink"], {});
  assert.match(dryRelink.stdout, /Nothing was changed/);
  assert.strictEqual((await col.findOne({_id: moved._id})).path, moved.path);

  await runNode(["bookmarks-cli.js", "backfill", "--apply"], {});
  assert.ok((await col.findOne({_id: book._id})).fileBookmark);
  await runNode(["bookmarks-cli.js", "relink", "--apply"], {});
  const after = await col.findOne({_id: moved._id});
  assert.strictEqual(after.path, dest);
  assert.strictEqual(after.previousPath, moved.path);
  assert.ok(mark);
});
