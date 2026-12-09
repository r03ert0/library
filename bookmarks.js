// bookmarks.js
// server-side code
// macOS file bookmarks: a reference to a file that survives the file being moved or renamed
// (the same mechanism the macOS apps use). The books stay where they are; the library keeps the
// path and, next to it, a bookmark (base64) in the field `fileBookmark` of the book.
// (`bookmark` is taken: it is the reading position, see notes.js.)
//
// Everything runs through `osascript` (JXA / AppleScript) started with execFile and an argument
// list, never a shell. The script texts below are constants: paths and bookmarks only travel as
// arguments. Off macOS every function answers null / [] and the library works with plain paths.

const {execFile} = require("child_process");

const CREATE_TIMEOUT_MS = 10000;
const RESOLVE_TIMEOUT_MS = 8000;
const PICK_TIMEOUT_MS = 10 * 60 * 1000;
const MAX_BOOKMARK_LENGTH = 64 * 1024;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

const CREATE_SCRIPT = `ObjC.import('Foundation');
function run(argv) {
  const data = $.NSURL.fileURLWithPath(argv[0]).bookmarkDataWithOptionsIncludingResourceValuesForKeysRelativeToURLError(0, $(), $(), Ref());
  if (!data || data.isNil()) { return "ERR"; }
  return ObjC.unwrap(data.base64EncodedStringWithOptions(0));
}`;

// options 256 + 512: without user interface, and without mounting a volume (an unplugged drive fails at once)
const RESOLVE_SCRIPT = `ObjC.import('Foundation');
function run(argv) {
  const data = $.NSData.alloc.initWithBase64EncodedStringOptions(argv[0], 0);
  if (!data || data.isNil()) { return "ERR"; }
  const stale = Ref();
  const url = $.NSURL.URLByResolvingBookmarkDataOptionsRelativeToURLBookmarkDataIsStaleError(data, 768, $(), stale, Ref());
  if (!url || url.isNil()) { return "ERR"; }
  return JSON.stringify({path: ObjC.unwrap(url.path), stale: Boolean(stale[0])});
}`;

const PICK_SCRIPT = [
  "set chosen to choose file with prompt \"Add books to the library\" of type {\"pdf\", \"epub\", \"djvu\"} with multiple selections allowed",
  "set out to \"\"",
  "repeat with f in chosen",
  "set out to out & POSIX path of f & linefeed",
  "end repeat",
  "return out"
];

const isDarwin = () => process.platform === "darwin";

// stdout of the command, or null on any error or timeout
const run = (args, timeout) => new Promise((resolve) => {
  try {
    execFile("osascript", args, {timeout, maxBuffer: 4 * 1024 * 1024, windowsHide: true}, (err, stdout) => {
      resolve(err ? null : String(stdout));
    });
  } catch(err) {
    resolve(null);
  }
});

/**
 * Create a bookmark for a file
 * @param {string} file Absolute path of an existing file
 * @returns {Promise<string|null>} The bookmark in base64, or null
 */
const create = async (file) => {
  if (!isDarwin() || typeof file !== "string" || !file.startsWith("/") || file.includes("\0")) {
    return null;
  }
  const out = await run(["-l", "JavaScript", "-e", CREATE_SCRIPT, file], CREATE_TIMEOUT_MS);
  const text = out && out.trim();

  return text && text.length > 40 && BASE64.test(text) ? text : null;
};

/**
 * Find where a bookmarked file is now
 * @param {string} bookmark Bookmark in base64
 * @returns {Promise<{path: string, stale: boolean}|null>} null if the file cannot be found
 */
const resolve = async (bookmark) => {
  if (!isDarwin() || typeof bookmark !== "string" || bookmark.length > MAX_BOOKMARK_LENGTH || !BASE64.test(bookmark)) {
    return null;
  }
  const out = await run(["-l", "JavaScript", "-e", RESOLVE_SCRIPT, bookmark], RESOLVE_TIMEOUT_MS);
  try {
    const result = JSON.parse(out);

    return result && typeof result.path === "string" && result.path.startsWith("/") ? {path: result.path, stale: result.stale === true} : null;
  } catch(err) {
    return null;
  }
};

// LIBRARY_PICK_STUB=<json array of paths> replaces the native chooser (tests)
const pickStub = () => {
  if (process.env.LIBRARY_PICK_STUB === undefined) {
    return null;
  }
  try {
    const list = JSON.parse(process.env.LIBRARY_PICK_STUB);

    return Array.isArray(list) ? list.filter((p) => typeof p === "string") : [];
  } catch(err) {
    return [];
  }
};

const canPick = () => pickStub() !== null || isDarwin();

/**
 * Show the native file chooser (macOS) and answer the chosen files
 * @returns {Promise<string[]>} POSIX paths; empty if the visitor cancelled, or on error
 */
const pickFiles = async () => {
  const stub = pickStub();
  if (stub) {
    return stub;
  }
  if (!isDarwin()) {
    return [];
  }
  const args = [];
  for (const line of PICK_SCRIPT) {
    args.push("-e", line);
  }
  const out = await run(args, PICK_TIMEOUT_MS);

  return out ? out.split("\n").filter((p) => p.startsWith("/")) : [];
};

/**
 * Map with at most `limit` calls running at once
 * @param {array} items Items
 * @param {number} limit Concurrency
 * @param {function} fn Async function of (item, index)
 * @returns {Promise<array>} Results, in order
 */
const mapLimit = async (items, limit, fn) => {
  const results = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({length: Math.min(limit, items.length)}, worker));

  return results;
};

module.exports = {create, resolve, pickFiles, canPick, mapLimit, isDarwin};
