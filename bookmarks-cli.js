// bookmarks-cli.js
// server-side code (command line)
// File bookmarks of the books (macOS), see bookmarks.js and relink.js.
//
//   node bookmarks-cli.js status            counts: books, with a bookmark, file missing, relinkable (changes nothing)
//   node bookmarks-cli.js backfill          books with a path and no bookmark: how many could get one (changes nothing)
//   node bookmarks-cli.js backfill --apply  create those bookmarks
//   node bookmarks-cli.js relink            books whose file is missing: where their bookmark leads (changes nothing)
//   node bookmarks-cli.js relink --apply    update the path of those books (the old one is kept as previousPath)
//
// The database is the one db.js uses (MONGO_URL, MONGO_DB_NAME). Without --apply nothing is written.

/* eslint-disable no-console */
const db = require("./db.js");
const bookmarks = require("./bookmarks.js");
const relink = require("./relink.js");

const [command] = process.argv.slice(2).filter((a) => !a.startsWith("--"));
const apply = process.argv.includes("--apply");

// the books with a local path whose file is not there, and where their bookmark leads
const scanMissing = async (books) => {
  const withPath = books.filter((b) => typeof b.path === "string");
  const missing = (await bookmarks.mapLimit(withPath, 32, async (b) => ((await relink.isFile(b.path)) ? null : b))).filter(Boolean);
  const unmounted = [];
  const checkable = [];
  for (const b of missing) {
    if (await relink.volumeMissing(b.path)) {
      unmounted.push(b);
    } else {
      checkable.push(b);
    }
  }
  const located = await bookmarks.mapLimit(checkable, 4, async (b) => ({book: b, found: b.fileBookmark ? await relink.locate(b) : null}));

  return {withPath, missing, unmounted, located};
};

const status = async (books) => {
  const {withPath, missing, unmounted, located} = await scanMissing(books);
  console.log(`Books:                          ${books.length}`);
  console.log(`  with a local path:            ${withPath.length}`);
  console.log(`  with a file bookmark:         ${withPath.filter((b) => b.fileBookmark).length}`);
  console.log(`File missing:                   ${missing.length}`);
  console.log(`  on a volume not mounted:      ${unmounted.length}`);
  console.log(`  without a bookmark:           ${located.filter(({book}) => !book.fileBookmark).length}`);
  console.log(`  relinkable (bookmark finds it): ${located.filter(({found}) => found).length}`);
};

const backfill = async (books) => {
  const todo = books.filter((b) => typeof b.path === "string" && !b.fileBookmark);
  const present = (await bookmarks.mapLimit(todo, 32, async (b) => ((await relink.isFile(b.path)) ? b : null))).filter(Boolean);
  console.log(`${todo.length} books have a path and no bookmark; ${present.length} of them have their file in place.`);
  if (!apply) {
    console.log("Nothing was changed. Add --apply to create the bookmarks.");

    return;
  }
  let created = 0;
  await bookmarks.mapLimit(present, 4, async (b) => {
    const mark = await bookmarks.create(b.path);
    if (mark) {
      await db.update({_id: String(b._id)}, {$set: {fileBookmark: mark}});
      created += 1;
    }
  });
  console.log(`Bookmarks created: ${created}`);
};

const relinkAll = async (books) => {
  const {located} = await scanMissing(books);
  const found = located.filter((l) => l.found);
  for (const {book, found: f} of found) {
    console.log(`  ${book.title || "(no title)"}\n    ${book.path}\n -> ${f.path}${f.stale ? "  (bookmark was stale)" : ""}`);
  }
  console.log(`${found.length} books can be relinked.`);
  if (!apply) {
    console.log("Nothing was changed. Add --apply to update their paths.");

    return;
  }
  let done = 0;
  for (const {book, found: f} of found) {
    if (await relink.apply(book, f)) {
      done += 1;
    }
  }
  console.log(`Books relinked: ${done}`);
};

const main = async () => {
  const commands = {status, backfill, relink: relinkAll};
  if (!commands[command]) {
    console.log("Usage: node bookmarks-cli.js status | backfill [--apply] | relink [--apply]");
    process.exit(2);
  }
  if (!bookmarks.isDarwin()) {
    console.log("File bookmarks need macOS: nothing to do here.");
    process.exit(0);
  }
  console.log(`Database: ${process.env.MONGO_DB_NAME || "library"}`);
  await commands[command](await db.find());
};

main().then(() => process.exit(0))
  .catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
