// fetch_covers.js
// server-side code (command line)
// Fetch the covers of the books that have none yet, and cache them (see covers.js).
//   node fetch_covers.js [--limit=N] [--retry] [--refresh] [--dry-run]
// --retry    also search again the books that had no match before
// --refresh  fetch again the books that already have a cover (e.g. to look for a larger one)
// Environment: GOOGLE_BOOKS_KEY (optional API key), COVERS_DIR, MONGO_URL, MONGO_DB_NAME

const db = require("./db.js");
const covers = require("./covers.js");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const flag = (name) => process.argv.includes(`--${name}`);
const limitArg = process.argv.find((a) => a.startsWith("--limit="));
const limit = limitArg ? Number(limitArg.split("=")[1]) : Infinity;

(async () => {
  const googleKey = process.env.GOOGLE_BOOKS_KEY;
  console.log(googleKey ? "Sources: Google Books, then Open Library" : "Sources: Open Library (set GOOGLE_BOOKS_KEY to use Google Books first)");
  console.log("Cache:", covers.COVERS_DIR);
  const books = (await db.find()).filter((b) => (flag("refresh") ? true : covers.wantsCover(b, {retry: flag("retry")})));
  console.log(`${books.length} books to look up`);
  const counts = {saved: 0, kept: 0, none: 0, failed: 0};
  let done = 0;
  for (const book of books.slice(0, limit)) {
    done += 1;
    const label = `${done}/${Math.min(books.length, limit)} ${book.title || "(no title)"}`;
    try {
      const found = await covers.findCover(book, {googleKey});
      if (!found) {
        console.log(`  none   ${label}`);
        counts.none += 1;
        if (!flag("dry-run")) {
          await covers.markTried(db, book);
        }
      } else if (book.cover && book.cover.width * book.cover.height >= found.width * found.height && covers.hasCover(book)) {
        console.log(`  kept   ${label} (already ${book.cover.width}x${book.cover.height})`);
        counts.kept += 1;
      } else {
        console.log(`  ${flag("dry-run") ? "found " : "saved "} ${label}  ${found.width}x${found.height} ${found.source}`);
        counts.saved += 1;
        if (!flag("dry-run")) {
          await covers.saveCover(db, book, found);
        }
      }
    } catch(err) {
      counts.failed += 1;
      console.log(`  error  ${label}: ${err.message}`);
      if (err.quota) {
        console.log("Stopping: quota exceeded. Run again later; books done are cached.");
        break;
      }
    }
    await sleep(500);
  }
  console.log(counts);
  process.exit(0);
})();
