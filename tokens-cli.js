#!/usr/bin/env node
// tokens-cli.js
// server-side code
// Usage:
//   node tokens-cli.js create --label X [--all | --books id,id | --tags a,b] [--days N] [--write] [--owner] [--private]
//   node tokens-cli.js set <id-or-label> [--write|--no-write] [--owner|--no-owner]   (id prefix of at least 4 hex digits; ambiguous matches are refused)
//   node tokens-cli.js list
//   node tokens-cli.js revoke <id|label>
// HUB_PUBLIC_URL (e.g. https://hub.example.org) is used for the share link.

const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const tokens = require("./tokens.js");

const hostId = () => {
  try {
    const key = JSON.parse(fs.readFileSync(path.join(os.homedir(), ".library", "host-key.json"), "utf8"));
    const pub = key.publicKey || key.pub || key.public;
    const der = typeof pub === "string" && pub.includes("BEGIN")
      ? crypto.createPublicKey(pub).export({type: "spki", format: "der"})
      : Buffer.from(pub, "base64");

    return crypto.createHash("sha256").update(der).digest("hex").slice(0, 20);
  } catch (err) {
    return "<hostId>";
  }
};

const parse = (argv) => {
  const o = {_: []};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--all") {
      o.all = true;
    } else if (a === "--write") {
      o.write = true;
    } else if (a === "--no-write") {
      o.write = false;
    } else if (a === "--owner") {
      o.owner = true;
    } else if (a === "--no-owner") {
      o.owner = false;
    } else if (a === "--private") {
      o.private = true;
    } else if (a.startsWith("--")) {
      o[a.slice(2)] = argv[++i];
    } else {
      o._.push(a);
    }
  }

  return o;
};

const main = async () => {
  const [cmd, ...rest] = process.argv.slice(2);
  const o = parse(rest);
  if (cmd === "create") {
    let scope;
    if (o.books) {
      scope = {books: o.books.split(",").filter(Boolean)};
    } else if (o.tags) {
      scope = {tags: o.tags.split(",").filter(Boolean)};
    } else if (o.all) {
      scope = {all: true};
    } else {
      throw new Error("give one of --all, --books id,id, --tags a,b");
    }
    const expires = o.days ? new Date(Date.now() + Number(o.days) * 86400000) : null;
    if (o.days && !(Number(o.days) > 0)) {
      throw new Error("--days must be a positive number");
    }
    const {token, record} = await tokens.create({label: o.label, scope, expires, write: o.write === true || o.owner === true, owner: o.owner === true, private: o.private === true});
    const hub = (process.env.HUB_PUBLIC_URL || "https://<HUB_PUBLIC_URL>").replace(/\/+$/, "");
    console.log(`id:      ${record.id}\nlabel:   ${record.label}\nscope:   ${JSON.stringify(record.scope)}\nwrite:   ${record.write ? "yes (bookmarks and notes)" : "no (read-only)"}\nowner:   ${record.owner ? "yes (may change the host settings)" : "no"}\nprivate: ${record.private ? "yes (not shown in the 3D room)" : "no"}\nexpires: ${record.expires ? record.expires.toISOString() : "never"}`);
    console.log(`token:   ${token}   (shown only once)`);
    console.log(`link:    ${hub}/h/${hostId()}/list.html#t=${token}`);
  } else if (cmd === "list") {
    for (const r of await tokens.list()) {
      console.log([r.id, r.label, JSON.stringify(r.scope), r.write ? "write" : "read-only", r.owner ? "owner" : "-", r.private ? "private" : "public", r.expires ? r.expires.toISOString() : "never", r.revoked ? "REVOKED" : "active"].join("\t"));
    }
  } else if (cmd === "set" && o._[0] && (o.write !== undefined || o.owner !== undefined)) {
    const r = await tokens.setFlags(o._[0], {write: o.write, owner: o.owner});
    console.log(`${r.id}\t${r.label}\t${r.write ? "write" : "read-only"}\t${r.owner ? "owner" : "-"}`);
  } else if (cmd === "revoke" && o._[0]) {
    console.log(`revoked ${await tokens.revoke(o._[0])} token(s)`);
  } else {
    console.error("usage: tokens-cli.js create --label X [--all | --books id,id | --tags a,b] [--days N] [--write] [--owner] [--private] | list | set <id|label> [--write|--no-write] [--owner|--no-owner] | revoke <id|label>");
    process.exitCode = 2;
  }
};

main().then(() => process.exit(process.exitCode || 0), (err) => {
  console.error(err.message);
  process.exit(1);
});
