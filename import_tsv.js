// import_tsv.js
// server-side code
//
// Import a tab-separated list of books (path, authors, title per line) into the
// library database, and check that the files exist.
//
//   node import_tsv.js [file.tsv]                  check only, changes nothing
//   node import_tsv.js [file.tsv] --apply          insert the books not yet in the database
//   node import_tsv.js [file.tsv] --apply --skip-missing
//                                                  ...and leave out the files that are not usable
//   node import_tsv.js [file.tsv] --find-moved=/Volumes/T7
//                                                  for files that are not where the list says, look for a
//                                                  file with the same name under that folder (Spotlight)
//                                                  and use it when the match is unambiguous
//   node import_tsv.js [file.tsv] --apply --no-bookmarks
//                                                  do not create the macOS file bookmarks (with --apply, on macOS,
//                                                  every inserted book gets one, so that it is found again if its
//                                                  file moves; see bookmarks.js)
//   node import_tsv.js [file.tsv] --report=out.tsv write the problem rows to a file
//   node import_tsv.js [file.tsv] --map=OLD=NEW    rewrite the start of every path, for books that
//                                                  moved: --map=/Users/me/Documents=/Volumes/T7/Documents
//                                                  (the new path is what is checked and stored)
//
// The database is the one db.js uses (MONGO_URL, MONGO_DB_NAME).

/* eslint-disable no-sync, no-console */
const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");
const db = require("./db.js");
const bookmarks = require("./bookmarks.js");

const FORMATS = [".pdf", ".djvu", ".epub"];
const SIGNATURES = { ".pdf": "%PDF-", ".djvu": "AT&TFORM", ".epub": "PK" };

const args = process.argv.slice(2);
const flags = args.filter((a) => a.startsWith("--"));
const file = args.find((a) => !a.startsWith("--")) || path.join(__dirname, "my_book_titles.tsv");
const apply = flags.includes("--apply");
const skipMissing = flags.includes("--skip-missing");
const noBookmarks = flags.includes("--no-bookmarks");
const reportFlag = flags.find((f) => f.startsWith("--report="));
const reportFile = reportFlag ? reportFlag.slice("--report=".length) : null;
const findFlag = flags.find((f) => f.startsWith("--find-moved="));
const findRoot = findFlag ? findFlag.slice("--find-moved=".length) : null;
const maps = flags.filter((f) => f.startsWith("--map=")).map((f) => {
    const [from, ...to] = f.slice("--map=".length).split("=");

    return [from, to.join("=")];
});

const remap = (bookPath) => {
    for (const [from, to] of maps) {
        if (from && bookPath.startsWith(from)) {
            return to + bookPath.slice(from.length);
        }
    }

    return bookPath;
};

/**
 * Check one file: is it there, is it readable, is it a real book in a format the
 * server can serve (a Finder alias or a cloud placeholder is a tiny file that is
 * not a book)
 * @param {string} bookPath Absolute path of the file
 * @returns {string} "ok", or the reason the file cannot be used
 */
const checkFile = (bookPath) => {
    const ext = path.extname(bookPath).toLowerCase();
    if (!FORMATS.includes(ext)) {
        return `unsupported format (${ext || "no extension"})`;
    }
    let stat;
    try {
        stat = fs.statSync(bookPath);
    } catch (err) {
        return err.code === "ENOENT" || err.code === "ENOTDIR" ? "missing" : `unreadable (${err.code})`;
    }
    if (!stat.isFile()) {
        return "not a file";
    }
    if (stat.size === 0) {
        return "empty file";
    }
    try {
        const fd = fs.openSync(bookPath, "r");
        const head = Buffer.alloc(8);
        fs.readSync(fd, head, 0, 8, 0);
        fs.closeSync(fd);
        if (!head.toString("latin1").startsWith(SIGNATURES[ext])) {
            return `not a real ${ext.slice(1)} (${stat.size} bytes: an alias or placeholder?)`;
        }
    } catch (err) {
        return `unreadable (${err.code})`;
    }

    return "ok";
};

/**
 * Typical damage in a path: a stray quote or space at the end, or the suffix macOS
 * leaves on a file while it is being saved (".pdf.sb-1a2b3c4d-AbCdEf")
 * @param {string} bookPath A path that does not lead to a usable book
 * @returns {string|null} A corrected path, or null when there is nothing to correct
 */
const repairPath = (bookPath) => {
    const fixed = bookPath.replace(/\.sb-[0-9a-f]{8}-[A-Za-z0-9]{6}$/, "").replace(/["'\s]+$/, "");

    return fixed !== bookPath ? fixed : null;
};

/**
 * Look for a book that moved: a usable file with the same name under findRoot
 * (a Finder alias is looked up by the name of the file it points to)
 * @param {string} bookPath Path from the list
 * @returns {{path: string|null, others: string[]}} The match, if there is exactly one best one
 */
const findMoved = (bookPath) => {
    const name = path.basename(bookPath).replace(/ alias$/, "");
    let found = [];
    try {
        found = execFileSync("mdfind", ["-onlyin", findRoot, "-name", name], { encoding: "utf8", timeout: 20000, stdio: ["ignore", "pipe", "ignore"] })
            .split("\n")
            .filter((p) => p && path.basename(p) === name && checkFile(p) === "ok");
    } catch (err) {
        return { path: null, others: [] };
    }
    if (found.length <= 1) {
        return { path: found[0] || null, others: [] };
    }
    // several copies: prefer the one under the first --map destination (the main documents folder)
    const preferred = maps.length ? found.filter((p) => p.startsWith(maps[0][1])) : [];

    return preferred.length === 1
        ? { path: preferred[0], others: found.filter((p) => p !== preferred[0]) }
        : { path: null, others: found };
};

const readRows = (tsvFile) => fs.readFileSync(tsvFile, "utf8")
    .split(/\r?\n/)
    .filter((line) => line.trim() !== "")
    .map((line, i) => {
        const [bookPath, authors = "", title = ""] = line.split("\t");

        return { line: i + 1, path: remap(bookPath.trim()), authors: authors.trim(), title: title.trim() };
    });

const main = async() => {
    const rows = readRows(file);
    console.log(`${file}: ${rows.length} rows`);

    // the same path listed twice is one book
    const seen = new Set();
    const unique = [];
    let repeated = 0;
    for (const row of rows) {
        if (seen.has(row.path)) {
            repeated++;
        } else {
            seen.add(row.path);
            unique.push(row);
        }
    }

    const states = new Map();
    let repaired = 0;
    let relocated = 0;
    for (const row of unique) {
        row.state = checkFile(row.path);
        if (row.state !== "ok") {
            const fixed = repairPath(row.path);
            if (fixed && checkFile(fixed) === "ok") {
                console.log(`  line ${String(row.line).padStart(3)}  repaired: ${row.path}\n            ->  ${fixed}`);
                row.path = fixed;
                row.state = "ok";
                repaired++;
            }
        }
        if (row.state !== "ok" && findRoot) {
            const moved = findMoved(row.path);
            if (moved.path) {
                console.log(`  line ${String(row.line).padStart(3)}  found moved: ${row.path}\n            ->  ${moved.path}` +
                    (moved.others.length ? `\n            (other copies, not used: ${moved.others.join(", ")})` : ""));
                row.path = moved.path;
                row.state = "ok";
                relocated++;
            } else if (moved.others.length) {
                row.state = `several copies found, none preferred: ${moved.others.join(" | ")}`;
            }
        }
        states.set(row.state, (states.get(row.state) || 0) + 1);
    }

    // repairs and relocations can make two rows point to the same file
    const finalPaths = new Map();
    let nowRepeated = 0;
    for (const row of unique) {
        if (finalPaths.has(row.path)) {
            console.log(`  line ${String(row.line).padStart(3)}  same file as line ${finalPaths.get(row.path)}: left out`);
            row.duplicate = true;
            states.set(row.state, states.get(row.state) - 1);
            nowRepeated++;
        } else {
            finalPaths.set(row.path, row.line);
        }
    }

    const list = unique.filter((row) => !row.duplicate);
    const existing = new Set((await db.find({})).map((b) => b.path).filter(Boolean));
    const fresh = list.filter((row) => !existing.has(row.path));

    const usable = list.filter((row) => row.state === "ok").length;
    if (repaired) {
        console.log(`\n${repaired} damaged paths repaired (shown above)`);
    }
    if (relocated) {
        console.log(`${relocated} moved files found (shown above)`);
    }
    const ignored = repeated + nowRepeated;
    console.log(`\nFiles (${list.length} distinct books${ignored ? `, ${ignored} repeated rows ignored` : ""}):`);
    console.log(`  usable                        ${usable}`);
    for (const [state, count] of [...states].filter(([s, n]) => s !== "ok" && n > 0)
        .sort((a, b) => b[1] - a[1])) {
        console.log(`  ${state.length > 60 ? `${state.slice(0, 57)}...` : state}  ${count}`);
    }
    console.log(`\nAlready in the database:        ${list.length - fresh.length}`);
    console.log(`Without authors in the file:    ${list.filter((r) => !r.authors).length}`);
    console.log(`Without a title in the file:    ${list.filter((r) => !r.title).length}`);

    const problems = list.filter((row) => row.state !== "ok");
    if (problems.length) {
        console.log("\nFirst problems:");
        for (const row of problems.slice(0, 8)) {
            console.log(`  line ${String(row.line).padStart(3)}  ${row.state}  ${row.path}`);
        }
    }
    if (reportFile) {
        const text = problems.map((r) => [r.line, r.state, r.path, r.authors, r.title].join("\t")).join("\n");
        fs.writeFileSync(reportFile, `line\tproblem\tpath\tauthors\ttitle\n${text}\n`);
        console.log(`\nAll ${problems.length} problem rows written to ${reportFile}`);
    }

    if (!apply) {
        console.log("\nNothing was changed. Add --apply to insert the books that are not in the database yet" +
            " (and --skip-missing to leave out the unusable files).");

        return;
    }

    const toInsert = skipMissing ? fresh.filter((row) => row.state === "ok") : fresh;
    // file bookmarks (4 at a time); a file that is not there has none
    const marks = noBookmarks ? [] : await bookmarks.mapLimit(toInsert, 4, (row) => (row.state === "ok" ? bookmarks.create(row.path) : null));
    for (const [i, row] of toInsert.entries()) {
        const book = { path: row.path };
        if (marks[i]) {
            book.fileBookmark = marks[i];
        }
        if (row.title) {
            book.title = row.title;
        }
        if (row.authors) {
            book.authors = row.authors;
        }
        await db.insert(book);
    }
    console.log(`\nInserted ${toInsert.length} books` +
        (noBookmarks ? "" : ` (${marks.filter(Boolean).length} with a file bookmark)`) +
        (skipMissing ? ` (skipped ${fresh.length - toInsert.length} unusable files)` : ""));
};

main().then(() => process.exit(0))
    .catch((err) => {
        console.error(err);
        process.exit(1);
    });
