// server-side code
// Tests of the host's key file and of a broken host setup. Run: MONGO_DB_NAME=library_test_tmp node --test host.spec.js
const {test, after} = require("node:test");
const assert = require("node:assert");
const {spawn} = require("child_process");
const fs = require("fs");
const net = require("net");
const os = require("os");
const path = require("path");
const http = require("http");
const {loadKey} = require("./host.js");

if (!/test/.test(process.env.MONGO_DB_NAME || "")) {
  throw new Error("Run with MONGO_DB_NAME=library_test_tmp (never the real database)");
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "host-spec-"));
after(() => fs.rmSync(tmp, {recursive: true, force: true}));

test("the key is created when there is none, and read back the same", () => {
  const file = path.join(tmp, "k1", "host-key.json");
  const a = loadKey(file);
  assert.match(a.hostId, /^[0-9a-f]{20}$/);
  assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600);
  assert.strictEqual(loadKey(file).hostId, a.hostId);
});

test("a damaged key file is not replaced (a new key would be a new host id)", () => {
  const file = path.join(tmp, "k2.json");
  fs.writeFileSync(file, "{\"publicKey\": \"trunc");
  assert.throws(() => loadKey(file), /cannot be read/);
  assert.strictEqual(fs.readFileSync(file, "utf8"), "{\"publicKey\": \"trunc", "left as it was");
});

const freePort = () => new Promise((resolve) => {
  const s = net.createServer();
  s.listen(0, () => {
    const {port} = s.address();
    s.close(() => resolve(port));
  });
});

const get = (port, p) => new Promise((resolve) => {
  http.get({host: "127.0.0.1", port, path: p}, (res) => {
    res.resume();
    resolve(res.statusCode);
  }).on("error", () => resolve(0));
});

// startServer in a child process: `hubUrl` given explicitly (as the desktop app does) wins over HUB_URL, and a
// host setup that fails does not stop the local library
const serve = (port, script, env) => spawn(process.execPath, ["-e", script], {
  cwd: __dirname, env: {...process.env, ...env}, stdio: "ignore"
});

test("an explicit hubUrl: undefined ignores an invalid HUB_URL; a broken host setup leaves the library running", async () => {
  for (const [label, hubUrlOption, envUrl] of [["explicit undefined", "hubUrl: undefined,", "foo"], ["invalid HUB_URL", "", "not a url"]]) {
    const port = await freePort();
    const p = serve(port, `require("./server.js").startServer({host: "127.0.0.1", port: ${port}, noBrowser: true, ${hubUrlOption}});`,
      {HUB_URL: envUrl, HOST_KEY_FILE: path.join(tmp, `k-${port}.json`), NO_HTTPS: "1"});
    let status = 0;
    for (let i = 0; i < 50 && status !== 200; i++) {
      await new Promise((r) => setTimeout(r, 200));
      status = await get(port, "/list.html");
    }
    p.kill();
    assert.strictEqual(status, 200, `${label}: the library answers`);
  }
});
