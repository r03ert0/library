// identify.js
// server-side code
// Which ISBNs and DOIs does a book file carry? Local files only, no network access in this step.
// The file is read by identify_worker.js in a child process with a memory limit and a time limit, so a
// malformed file cannot crash or hang the server. Nothing from the file but the identifiers is returned or logged.
// Limits: 50 MB per file, 10 pages (the first 8 and the last 2), 10 s.
// Ranking (the first source that has an identifier names it): document metadata, file name, first pages, last pages.
// DOIs from the last pages are mostly the references of the book: at most 3 of them are returned.

const fs = require("fs");
const path = require("path");
const {fork} = require("child_process");
const {extractFromFilename} = require("./identifiers.js");

const MAX_FILE_BYTES = 50 * 1024 * 1024;
const TIMEOUT_MS = 10000;
const MAX_HEAP_MB = 384;
const MAX_PER_KIND = 10;
const MAX_LAST_DOIS = 3;
const WORKER = path.join(__dirname, "identify_worker.js");

// In the desktop app the server is a single executable (Node SEA) that cannot run another script: there the
// executable itself is started again with LIBRARY_ROLE=identify-worker, and its entry (library-desktop's
// sidecar/entry.js) runs identify_worker.js instead of the server.
const inSingleExecutable = () => {
  try {
    return require("node:sea").isSea();
  } catch(err) {
    return false;
  }
};

// Run the worker on a file: {result} or {problem}
const runWorker = (file) => new Promise((resolve) => {
  let done = false;
  let child;
  const finish = (value) => {
    if (!done) {
      done = true;
      clearTimeout(timer);
      if (child && child.exitCode === null) {
        child.kill("SIGKILL");
      }
      resolve(value);
    }
  };
  const timer = setTimeout(() => finish({problem: "The file took too long to read."}), TIMEOUT_MS);
  try {
    const heap = `--max-old-space-size=${MAX_HEAP_MB}`;
    const env = {PATH: process.env.PATH || ""}; // nothing of the server's environment
    const stdio = ["ignore", "ignore", "ignore", "ipc"];
    child = inSingleExecutable()
      ? fork(process.execPath, [file], {execPath: process.execPath, execArgv: [], env: {...env, LIBRARY_ROLE: "identify-worker", NODE_OPTIONS: heap}, stdio})
      : fork(WORKER, [file], {execArgv: [heap], env, stdio});
  } catch(err) {
    return finish({problem: "The file could not be read."});
  }
  child.on("message", (m) => {
    if (m && m.ok && m.result && typeof m.result === "object") {
      finish({result: m.result});
    } else {
      finish({problem: "The file could not be read (damaged?)."});
    }
  });
  child.on("error", () => finish({problem: "The file could not be read."}));
  child.on("close", () => finish({problem: "The file could not be read (damaged?)."}));
});

/**
 * Identifiers of a book file
 * @param {string} file Absolute path of a local file
 * @returns {Promise<{isbns: Array<{isbn13: string, isbn10: string|null}>, dois: string[], sources: object, kind: string, problem?: string}>}
 *   `sources` maps each identifier (ISBN-13 or DOI) to "metadata", "filename", "first-pages" or "last-pages"
 */
const identify = async (file) => {
  const ext = path.extname(file).toLowerCase();
  const out = {isbns: [], dois: [], sources: {}, kind: ext.slice(1)};
  const parts = [["filename", extractFromFilename(file)]];

  let stat = null;
  try {
    stat = await fs.promises.stat(file);
  } catch(err) {
    out.problem = "The file cannot be read.";
  }
  if (stat && !stat.isFile()) {
    out.problem = "Not a regular file.";
  } else if (stat && stat.size > MAX_FILE_BYTES) {
    out.problem = `The file is larger than ${MAX_FILE_BYTES / 1024 / 1024} MB: only its name was used.`;
  } else if (stat && (ext === ".pdf" || ext === ".epub")) {
    const {result, problem} = await runWorker(file);
    if (problem) {
      out.problem = problem;
    } else {
      parts.push(["metadata", result.metadata], ["first-pages", result.first], ["last-pages", result.last]);
      if (result.pages) {
        out.pages = result.pages;
      }
    }
  } else if (stat) {
    out.problem = "Only the file name was used (the content of this format is not read).";
  }

  const rank = ["metadata", "filename", "first-pages", "last-pages"];
  parts.sort((a, b) => rank.indexOf(a[0]) - rank.indexOf(b[0]));
  let lastDois = 0;
  for (const [where, found] of parts) {
    if (!found) {
      continue;
    }
    for (const isbn of found.isbns || []) {
      if (!(isbn.isbn13 in out.sources) && out.isbns.length < MAX_PER_KIND) {
        out.isbns.push(isbn);
        out.sources[isbn.isbn13] = where;
      }
    }
    for (const doi of found.dois || []) {
      if (!(doi in out.sources) && out.dois.length < MAX_PER_KIND && (where !== "last-pages" || lastDois < MAX_LAST_DOIS)) {
        out.dois.push(doi);
        out.sources[doi] = where;
        lastDois += where === "last-pages" ? 1 : 0;
      }
    }
  }

  return out;
};

module.exports = {identify, MAX_FILE_BYTES, TIMEOUT_MS};
