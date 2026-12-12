// invitations.spec.js
// server-side code
// Run: node --test invitations.spec.js (MongoDB at 127.0.0.1:27017; database `library_test_tmp` only)

process.env.MONGO_DB_NAME = "library_test_tmp";

const {test, before, after} = require("node:test");
const assert = require("assert");
const http = require("http");
const db = require("./db.js");
const tokens = require("./tokens.js");
const library = require("./library.js");
const invitations = require("./invitations.js");

let server;
let port;

const post = (body, headers = {}) => new Promise((resolve, reject) => {
  const req = http.request({host: "127.0.0.1", port, method: "POST", path: "/?mode=invitations", headers: {"X-Library-Upload": "1", "Content-Type": "application/json", ...headers}}, (res) => {
    let data = "";
    res.on("data", (c) => {
      data += c;
    });
    res.on("end", () => resolve({status: res.statusCode, body: data.startsWith("{") ? JSON.parse(data) : data}));
  });
  req.on("error", reject);
  req.end(JSON.stringify(body));
});

before(async () => {
  await (await db.collectionOf("tokens")).deleteMany({});
  server = http.createServer((req, res) => {
    req._parsedUrl = {query: req.url.split("?")[1]};
    library(req, res, () => res.end());
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = server.address().port;
  invitations.setSharing(() => ({hubUrl: "wss://hub.example.org", hostId: "a".repeat(20), connected: () => true}));
});

after(async () => {
  await (await db.collectionOf("tokens")).deleteMany({});
  server.close();
  await db.close?.();
  setTimeout(() => process.exit(), 100).unref();
});

test("a guest invitation has a link that works until it is deleted", async () => {
  const added = await post({action: "add", name: "Ana"});
  assert.strictEqual(added.status, 200);
  const [item] = added.body.items;
  assert.strictEqual(item.name, "Ana");
  assert.strictEqual(item.owner, false);
  assert.strictEqual(item.write, false);
  assert.match(item.link, /^https:\/\/hub\.example\.org\/h\/a{20}\/list\.html#t=lib1_[A-Za-z0-9_-]{32}$/);
  const token = item.link.split("#t=")[1];
  assert.strictEqual((await tokens.authorize(token, "books")).ok, true);
  assert.strictEqual((await post({action: "list"})).body.items[0].link, item.link);
  assert.strictEqual((await post({action: "remove", id: item.id})).body.items.length, 0);
  assert.strictEqual((await tokens.authorize(token, "books")).status, 401);
});

test("an invitation can be renamed, and its link stays", async () => {
  const [item] = (await post({action: "add", name: "guest-1"})).body.items;
  const renamed = await post({action: "rename", id: item.id, name: "  headset "});
  assert.deepStrictEqual(renamed.body.items.map((i) => [i.name, i.link]), [["headset", item.link]]);
  assert.strictEqual((await post({action: "rename", id: item.id, name: " "})).status, 400);
  assert.strictEqual((await post({action: "rename", id: "0123456789abcdef01234567", name: "x"})).status, 404);
  await post({action: "remove", id: item.id});
});

test("own devices are owners; a token made without keeping it is listed without a link", async () => {
  await tokens.create({label: "old", scope: {all: true}});
  const {body} = await post({action: "add", name: "headset", own: true});
  assert.deepStrictEqual(body.items.map((i) => [i.name, i.owner, i.kept, Boolean(i.link)]), [["old", false, false, false], ["headset", true, true, true]]);
});

test("refused: no name, no header, another origin, another host name, a hub", async () => {
  assert.strictEqual((await post({action: "add", name: " "})).status, 400);
  assert.strictEqual((await post({action: "list"}, {"X-Library-Upload": "0"})).status, 403);
  assert.strictEqual((await post({action: "list"}, {Origin: "https://evil.example"})).status, 403);
  assert.strictEqual((await post({action: "list"}, {Host: "evil.example", Origin: "http://evil.example"})).status, 403);
  library.setHubMode(true);
  assert.strictEqual((await post({action: "list"})).status, 404);
  library.setHubMode(false);
});
