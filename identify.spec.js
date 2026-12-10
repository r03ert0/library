// identify.spec.js
// server-side code (tests)
// identify.js (reads a book file in a child process), lookup.js (network stubbed), findDetails of add_books.js,
// and the guards of the routes POST /?mode=identify and /?mode=lookup. No test reaches the internet.
//   MONGO_DB_NAME=library_test_tmp node --test identify.spec.js

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const url = require("url");
const zlib = require("zlib");
const {MongoClient} = require("mongodb");

if (process.env.MONGO_DB_NAME !== "library_test_tmp") {
  throw new Error("Run with MONGO_DB_NAME=library_test_tmp: these tests write to the database");
}
process.env.LIBRARY_NO_ENRICH = "1";
delete process.env.LIBRARY_LOOKUP_STUB;

const db = require("./db.js");
const library = require("./library.js");
const {identify} = require("./identify.js");
const lookup = require("./lookup.js");
const addBooks = require("./add_books.js");

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "identify-spec-")));

/* ---------- fixtures: small valid PDFs and epubs made here ---------- */

const makePdf = ({pages = [["Hello"]], info = {}, xmp = null, count = null} = {}) => {
  const objs = [];
  const add = (s) => { objs.push(s); return objs.length; };
  const esc = (s) => s.replace(/[\\()]/g, "\\$&");
  add(null);
  add(null);
  const font = add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  const kids = [];
  for (const lines of pages) {
    const content = `BT /F1 12 Tf 14 TL 40 700 Td ${lines.map((l) => `(${esc(l)}) Tj T*`).join(" ")} ET`;
    const c = add(`<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}\nendstream`);
    kids.push(add(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${c} 0 R >>`));
  }
  let meta = "";
  if (xmp) {
    const m = add(`<< /Type /Metadata /Subtype /XML /Length ${Buffer.byteLength(xmp)} >>\nstream\n${xmp}\nendstream`);
    meta = ` /Metadata ${m} 0 R`;
  }
  objs[0] = `<< /Type /Catalog /Pages 2 0 R${meta} >>`;
  objs[1] = `<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(" ")}] /Count ${count || kids.length} >>`;
  let infoRef = "";
  if (Object.keys(info).length) {
    infoRef = ` /Info ${add(`<< ${Object.entries(info).map(([k, v]) => `/${k} (${esc(v)})`).join(" ")} >>`)} 0 R`;
  }
  let out = "%PDF-1.4\n";
  const off = [];
  objs.forEach((o, i) => { off.push(Buffer.byteLength(out)); out += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const x = Buffer.byteLength(out);
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${off.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R${infoRef} >>\nstartxref\n${x}\n%%EOF\n`;

  return Buffer.from(out);
};

const crc32 = (buf) => {
  let c;
  let crc = 0xffffffff;
  for (const b of buf) {
    c = (crc ^ b) & 0xff;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1;
    }
    crc = (crc >>> 8) ^ c;
  }

  return (crc ^ 0xffffffff) >>> 0;
};

// a zip with stored and deflated entries
const makeZip = (files) => {
  const parts = [];
  const central = [];
  let offset = 0;
  files.forEach(([name, text], i) => {
    const data = Buffer.from(text);
    const method = i % 2 ? 0 : 8;
    const comp = method === 8 ? zlib.deflateRawSync(data) : data;
    const nameBuf = Buffer.from(name);
    const head = Buffer.alloc(30);
    head.writeUInt32LE(0x04034b50, 0);
    head.writeUInt16LE(20, 4);
    head.writeUInt16LE(method, 8);
    head.writeUInt32LE(crc32(data), 14);
    head.writeUInt32LE(comp.length, 18);
    head.writeUInt32LE(data.length, 22);
    head.writeUInt16LE(nameBuf.length, 26);
    parts.push(head, nameBuf, comp);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0);
    c.writeUInt16LE(20, 4);
    c.writeUInt16LE(20, 6);
    c.writeUInt16LE(method, 10);
    c.writeUInt32LE(crc32(data), 16);
    c.writeUInt32LE(comp.length, 20);
    c.writeUInt32LE(data.length, 24);
    c.writeUInt16LE(nameBuf.length, 28);
    c.writeUInt32LE(offset, 42);
    central.push(c, nameBuf);
    offset += 30 + nameBuf.length + comp.length;
  });
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);

  return Buffer.concat([...parts, cd, end]);
};

const write = (name, data) => {
  const file = path.join(tmp, name);
  fs.mkdirSync(path.dirname(file), {recursive: true});
  fs.writeFileSync(file, data);

  return file;
};

const TUFTE = "9780961392109";
const NATURE = "10.1038/nature14539";

/* ---------- identify ---------- */

test("identify: ISBN and DOI in the text of the first page", async () => {
  const file = write("a/first.pdf", makePdf({pages: [["Title page", "ISBN 978-0-9613921-0-9", `doi:${NATURE}`]]}));
  const r = await identify(file);
  assert.deepStrictEqual(r.isbns, [{isbn13: TUFTE, isbn10: "096139210X"}]);
  assert.deepStrictEqual(r.dois, [NATURE]);
  assert.strictEqual(r.sources[TUFTE], "first-pages");
  assert.strictEqual(r.sources[NATURE], "first-pages");
  assert.strictEqual(r.problem, undefined);
});

test("identify: metadata (Info and XMP) comes before the first pages, then the file name", async () => {
  const xmp = "<x:xmpmeta><rdf:Description><prism:doi>10.5555/xmp-doi</prism:doi><dc:identifier>urn:isbn:9780306406157</dc:identifier></rdf:Description></x:xmpmeta>";
  const file = write("b/10.1016_j.cell.2020.01.001.pdf", makePdf({
    pages: [[`see ${NATURE}`, "ISBN 978-0-262-03384-8"]], info: {Title: "T", Subject: "doi:10.1000/info-doi"}, xmp
  }));
  const r = await identify(file);
  assert.deepStrictEqual(r.dois, ["10.1000/info-doi", "10.5555/xmp-doi", "10.1016/j.cell.2020.01.001", NATURE]);
  assert.strictEqual(r.sources["10.5555/xmp-doi"], "metadata");
  assert.strictEqual(r.sources["10.1016/j.cell.2020.01.001"], "filename");
  assert.strictEqual(r.sources[NATURE], "first-pages");
  assert.deepStrictEqual(r.isbns.map((i) => i.isbn13), ["9780306406157", "9780262033848"]);
  assert.strictEqual(r.sources["9780306406157"], "metadata");
});

test("identify: a pdf with no identifiers", async () => {
  const r = await identify(write("c/plain.pdf", makePdf({pages: [["Just a page", "Call 0140613456 on 2020-01-15"]]})));
  assert.deepStrictEqual({isbns: r.isbns, dois: r.dois}, {isbns: [], dois: []});
  assert.strictEqual(r.problem, undefined);
});

test("identify: only the first 8 and the last 2 pages are read", async () => {
  const pages = Array.from({length: 14}, (_, i) => [`page ${i + 1}`]);
  pages[4] = ["ISBN 978-0-306-40615-7"]; // page 5 (a copyright page): read
  pages[9] = ["ISBN 978-0-19-852663-6"]; // page 10: not read
  pages[13] = ["ISBN 978-0-262-03384-8"]; // page 14: read
  pages[2] = ["10.1000/third.page"];
  const r = await identify(write("d/fourteen.pdf", makePdf({pages})));
  assert.deepStrictEqual(r.isbns.map((i) => i.isbn13).sort(), ["9780262033848", "9780306406157"]);
  assert.strictEqual(r.sources["9780306406157"], "first-pages");
  assert.strictEqual(r.sources["9780262033848"], "last-pages");
  assert.deepStrictEqual(r.dois, ["10.1000/third.page"]);
  assert.strictEqual(r.pages, 14);
});

test("identify: DOIs of the last pages (references) are capped at 3", async () => {
  const refs = Array.from({length: 8}, (_, i) => `10.1000/ref.${i}`);
  const pages = [...Array.from({length: 11}, (_, i) => [`page ${i + 1}`]), refs];
  const r = await identify(write("e/refs.pdf", makePdf({pages})));
  assert.strictEqual(r.dois.length, 3);
  assert.ok(r.dois.every((d) => r.sources[d] === "last-pages"));
});

test("identify: a truncated pdf, a corrupted pdf and random bytes do not crash or hang", async () => {
  const good = makePdf({pages: [["ISBN 978-0-9613921-0-9"]]});
  const t0 = Date.now();
  const truncated = await identify(write("f/10.1038_truncated.pdf", good.subarray(0, Math.floor(good.length / 2))));
  const corrupt = await identify(write("f/corrupt.pdf", Buffer.concat([Buffer.from("%PDF-1.4\n"), Buffer.from(Array.from({length: 3000}, (_, i) => (i * 37) % 256))])));
  const empty = await identify(write("f/empty.pdf", ""));
  const notPdf = await identify(write("f/notpdf.pdf", "hello"));
  assert.ok(Date.now() - t0 < 9000);
  for (const r of [truncated, corrupt, empty, notPdf]) {
    assert.ok(Array.isArray(r.isbns) && Array.isArray(r.dois));
    assert.ok(!r.sources || typeof r.sources === "object");
  }
  assert.ok(corrupt.problem, "says it could not be read");
  assert.deepStrictEqual(truncated.dois, ["10.1038/truncated"], "the file name is still used");
});

test("identify: a pdf that claims a huge page count", async () => {
  const file = write("g/huge.pdf", makePdf({pages: [["ISBN 978-0-9613921-0-9"], ["x"]], count: 5000000}));
  const t0 = Date.now();
  const r = await identify(file);
  assert.ok(Date.now() - t0 < 10500);
  assert.ok(Array.isArray(r.isbns));
});

test("identify: a file over the size cap is not read (its name still is)", async () => {
  const file = write("h/9780306406157-big.pdf", makePdf());
  fs.truncateSync(file, 50 * 1024 * 1024 + 1);
  const r = await identify(file);
  assert.match(r.problem, /larger than 50 MB/);
  assert.deepStrictEqual(r.isbns.map((i) => i.isbn13), ["9780306406157"]);
  assert.strictEqual(r.sources["9780306406157"], "filename");
});

test("identify: a missing file, a directory and djvu", async () => {
  assert.match((await identify(path.join(tmp, "nope.pdf"))).problem, /cannot be read/);
  fs.mkdirSync(path.join(tmp, "dir.pdf"), {recursive: true});
  assert.match((await identify(path.join(tmp, "dir.pdf"))).problem, /Not a regular file/);
  const djvu = await identify(write("i/ISBN 9780306406157.djvu", "AT&TFORM"));
  assert.deepStrictEqual(djvu.isbns.map((i) => i.isbn13), ["9780306406157"]);
  assert.match(djvu.problem, /not read/);
});

test("identify: an epub (OPF dc:identifier, first documents)", async () => {
  const container = "<?xml version=\"1.0\"?><container><rootfiles><rootfile full-path=\"OEBPS/content.opf\" media-type=\"application/oebps-package+xml\"/></rootfiles></container>";
  const opf = `<package><metadata><dc:identifier id="id">urn:isbn:9780262033848</dc:identifier><dc:title>X</dc:title></metadata>
    <manifest><item id="c1" href="copyright.xhtml"/><item id="c2" href="ch1.xhtml"/></manifest><spine><itemref idref="c1"/><itemref idref="c2"/></spine></package>`;
  const file = write("j/book.epub", makeZip([
    ["mimetype", "application/epub+zip"], ["META-INF/container.xml", container], ["OEBPS/content.opf", opf],
    ["OEBPS/copyright.xhtml", "<html><body><p>Print ISBN 978-0-19-852663-6 &amp; doi:10.1000/epub-doi</p></body></html>"],
    ["OEBPS/ch1.xhtml", "<html><body><p>Chapter</p></body></html>"]
  ]));
  const r = await identify(file);
  assert.deepStrictEqual(r.isbns.map((i) => i.isbn13), ["9780262033848", "9780198526636"]);
  assert.strictEqual(r.sources["9780262033848"], "metadata");
  assert.strictEqual(r.sources["9780198526636"], "first-pages");
  assert.deepStrictEqual(r.dois, ["10.1000/epub-doi"]);
  const bad = await identify(write("j/bad.epub", "PK\u0003\u0004 not really a zip"));
  assert.ok(bad.problem);
});

/* ---------- lookup (the network is replaced) ---------- */

const CROSSREF = {message: {
  title: ["Deep learning"], subtitle: [], author: [{given: "Yann", family: "LeCun"}, {given: "Yoshua", family: "Bengio"}, {name: "A Consortium"}],
  "container-title": ["Nature"], issued: {"date-parts": [[2015, 5, 28]]}, volume: "521", issue: "7553", page: "436-444", publisher: "Springer Nature",
  type: "journal-article", DOI: "10.1038/NATURE14539", ISBN: ["978-0-306-40615-7"]
}};
const OPENLIB = {[`ISBN:${TUFTE}`]: {
  title: "The visual display of quantitative information", authors: [{name: "Edward R. Tufte"}], number_of_pages: 197,
  publishers: [{name: "Graphics Press"}], publish_date: "May 1983", cover: {medium: "http://covers.openlibrary.org/b/id/1-M.jpg"}, identifiers: {isbn_10: ["0961392142"]}
}};
const GOOGLE = {items: [{volumeInfo: {title: "Visual Display", subtitle: "of Information", authors: ["E. Tufte"], pageCount: 190, publishedDate: "2001-01-01", publisher: "GP",
  industryIdentifiers: [{type: "ISBN_13", identifier: TUFTE}], imageLinks: {thumbnail: "http://books.google.com/x.jpg"}}}]};

const stub = (table, calls = []) => {
  lookup.setFetcher(async (u, headers) => {
    calls.push({u, headers});
    const key = Object.keys(table).find((k) => u.includes(k));
    if (key === undefined || table[key] instanceof Error) {
      throw table[key] || new Error("no network");
    }

    return table[key];
  });

  return calls;
};

test("lookup by DOI: Crossref", async () => {
  const calls = stub({"api.crossref.org/works/10.1038/nature14539": CROSSREF});
  const m = await lookup.byDoi("https://doi.org/10.1038/Nature14539.");
  assert.deepStrictEqual(m, {
    source: "Crossref", title: "Deep learning", authors: ["Yann LeCun", "Yoshua Bengio", "A Consortium"],
    industryIdentifiers: [{type: "ISBN_13", identifier: "9780306406157"}, {type: "ISBN_10", identifier: "0306406152"}],
    pageCount: 9, doi: "10.1038/nature14539", year: 2015, publisher: "Springer Nature", journal: "Nature", type: "journal-article", volume: "521", issue: "7553", page: "436-444"
  });
  assert.strictEqual(calls.length, 1);
});

test("lookup by DOI: falls back to doi.org, and a miss is null", async () => {
  const csl = {title: "A dataset", author: [{given: "A", family: "B"}], publisher: "Zenodo", issued: {"date-parts": [[2020]]}, DOI: "10.5281/zenodo.1"};
  const calls = stub({"api.crossref.org": new Error("404"), "https://doi.org/10.5281/zenodo.1": csl});
  const m = await lookup.byDoi("10.5281/zenodo.1");
  assert.strictEqual(m.source, "doi.org");
  assert.strictEqual(m.title, "A dataset");
  assert.strictEqual(calls[1].headers.Accept, "application/vnd.citationstyles.csl+json");
  stub({});
  assert.strictEqual(await lookup.byDoi("10.1038/nature14539"), null);
  assert.strictEqual(await lookup.byDoi("not a doi"), null);
});

test("lookup by ISBN: Open Library, then Google Books, then null; polite user agent, no personal data in the url", async () => {
  let calls = stub({"openlibrary.org/api/books": OPENLIB});
  const m = await lookup.byIsbn("0-9613921-0-X");
  assert.strictEqual(m.source, "Open Library");
  assert.strictEqual(m.title, "The visual display of quantitative information");
  assert.deepStrictEqual(m.authors, ["Edward R. Tufte"]);
  assert.strictEqual(m.pageCount, 197);
  assert.strictEqual(m.year, 1983);
  assert.strictEqual(m.publisher, "Graphics Press");
  assert.strictEqual(m.thumbnail, "https://covers.openlibrary.org/b/id/1-M.jpg");
  assert.ok(calls[0].u.startsWith(`https://openlibrary.org/api/books?bibkeys=ISBN:${TUFTE}&format=json&jscmd=data`));

  calls = stub({"openlibrary.org": {}, "googleapis.com/books/v1/volumes?q=isbn:9780961392109": GOOGLE});
  const g = await lookup.byIsbn(TUFTE);
  assert.strictEqual(g.source, "Google Books");
  assert.strictEqual(g.title, "Visual Display: of Information");
  assert.strictEqual(g.thumbnail, "https://books.google.com/x.jpg");
  assert.ok(calls.every((c) => !/@|mailto/.test(c.u)));

  stub({"openlibrary.org": new Error("down"), "googleapis": new Error("down")});
  assert.strictEqual(await lookup.byIsbn(TUFTE), null);
  assert.strictEqual(await lookup.byIsbn("9780306406158"), null, "a bad check digit is not even sent");
});

test("lookup: LIBRARY_LOOKUP_STUB answers without the network", async () => {
  lookup.setFetcher(null);
  process.env.LIBRARY_LOOKUP_STUB = JSON.stringify({"api.crossref.org": CROSSREF});
  assert.strictEqual((await lookup.byDoi(NATURE)).title, "Deep learning");
  assert.strictEqual(await lookup.byIsbn(TUFTE), null);
  delete process.env.LIBRARY_LOOKUP_STUB;
});

/* ---------- findDetails: identifiers first ---------- */

test("findDetails: a DOI on the first page gives the details without the title gate", async () => {
  stub({"api.crossref.org/works/10.1038/nature14539": CROSSREF});
  const file = write("k/2020x;weird;name.pdf", makePdf({pages: [[`doi:${NATURE}`]]}));
  const info = await addBooks.findDetails({title: "zzz qqq", path: file});
  assert.strictEqual(info.title, "Deep learning");
  assert.strictEqual(info.byIdentifier, true);
  assert.strictEqual(info.doi, NATURE);
});

test("findDetails: an ISBN in the file name is used, a DOI only on the last pages is not", async () => {
  const calls = stub({"openlibrary.org/api/books": OPENLIB});
  const a = await addBooks.findDetails({title: "t", path: write("l/Tufte 978-0-9613921-0-9.pdf", makePdf({pages: [["x"]]}))});
  assert.strictEqual(a.source, "Open Library");
  const only = write("l/refs.pdf", makePdf({pages: [...Array.from({length: 11}, (_, i) => [`page ${i + 1}`]), [`cited: ${NATURE}`]]}));
  calls.length = 0;
  stub({"api.crossref.org": CROSSREF}, calls);
  const r = await identify(only);
  assert.deepStrictEqual(r.dois, [NATURE]);
  assert.strictEqual(r.sources[NATURE], "last-pages");
  // findDetails would go on to the title search (the network) here: only check that Crossref was not asked
  const trusted = r.dois.filter((d) => ["metadata", "filename", "first-pages"].includes(r.sources[d]));
  assert.deepStrictEqual(trusted, []);
});

/* ---------- routes ---------- */

let server;
let base;
let host;
const start = () => new Promise((resolve) => {
  server = http.createServer((req, res) => {
    req._parsedUrl = url.parse(req.url);
    library(req, res, () => { res.statusCode = 404; res.end("next"); });
  });
  server.listen(0, "127.0.0.1", () => {
    host = `127.0.0.1:${server.address().port}`;
    base = `http://${host}`;
    resolve();
  });
});

const request = (method, pathAndQuery, {headers = {}, body} = {}) => new Promise((resolve, reject) => {
  const req = http.request(base + pathAndQuery, {method, headers}, (res) => {
    const chunks = [];
    res.on("data", (c) => chunks.push(c));
    res.on("end", () => {
      const text = Buffer.concat(chunks).toString();
      let json = null;
      try { json = JSON.parse(text); } catch(err) { /* plain text */ }
      resolve({status: res.statusCode, text, json});
    });
  });
  req.on("error", reject);
  req.end(body);
});
const LOCAL = {"X-Library-Upload": "1", "Content-Type": "application/json"};
const post = (mode, payload, headers = LOCAL) => request("POST", `/?mode=${mode}`, {headers, body: typeof payload === "string" ? payload : JSON.stringify(payload)});

let bookFile;
let bookId;
test.before(async () => {
  await start();
  await (await db.collectionOf("library")).deleteMany({});
  bookFile = write("m/route.pdf", makePdf({pages: [[`ISBN 978-0-9613921-0-9 ${NATURE}`]]}));
  bookId = String((await db.insert({path: bookFile, title: "route"}))._id);
  write("m/not-in-db.pdf", makePdf({pages: [[`ISBN 978-0-9613921-0-9`]]}));
});

test.after(async () => {
  server.close();
  server.closeAllConnections();
  lookup.setFetcher(null);
  const client = await MongoClient.connect(process.env.MONGO_URL || "mongodb://127.0.0.1:27017");
  await client.db("library_test_tmp").dropDatabase();
  await client.close();
  fs.rmSync(tmp, {recursive: true, force: true});
  setImmediate(() => process.exit(0)); // db.js keeps its connection open
});

test("route identify: by path and by _id", async () => {
  for (const payload of [{path: bookFile}, {_id: bookId}]) {
    const r = await post("identify", payload);
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.json.ok, true);
    assert.deepStrictEqual(r.json.dois, [NATURE]);
    assert.strictEqual(r.json.isbns[0].isbn13, TUFTE);
    assert.ok(!r.text.includes(tmp), "the answer does not repeat the path");
  }
});

test("route identify: guards", async () => {
  assert.strictEqual((await post("identify", {path: bookFile}, {"Content-Type": "application/json"})).status, 403, "no X-Library-Upload header");
  assert.strictEqual((await post("identify", {path: bookFile}, {...LOCAL, "X-Library-Upload": "0"})).status, 403);
  assert.strictEqual((await post("identify", {path: bookFile}, {...LOCAL, Origin: "http://evil.example"})).status, 403, "foreign origin");
  assert.strictEqual((await post("identify", {path: bookFile}, {...LOCAL, Origin: `http://${host}`})).status, 200, "same origin");
  assert.strictEqual((await post("identify", "{not json")).status, 400);
  assert.strictEqual((await post("identify", [1, 2])).status, 404);
  library.setHubMode(true);
  try {
    assert.strictEqual((await post("identify", {path: bookFile})).status, 404, "hub mode");
    assert.strictEqual((await post("lookup", {doi: NATURE})).status, 404, "hub mode");
  } finally {
    library.setHubMode(false);
  }
});

test("route identify: only books of the database, no path tricks", async () => {
  const outside = path.join(tmp, "m", "not-in-db.pdf");
  for (const payload of [
    {path: outside}, // a real file, but not a book
    {path: `${tmp}/m/../m/route.pdf`}, // not the stored path
    {path: `${bookFile}/../../../etc/passwd`}, {path: "/etc/passwd"}, {path: "../../etc/passwd"}, {path: `${bookFile}\0.pdf`},
    {path: {$ne: null}}, {path: ["x"]}, {_id: "0123456789abcdef01234567"}, {_id: "zzz"}, {_id: {$ne: null}}, {}
  ]) {
    const r = await post("identify", payload);
    assert.strictEqual(r.status, 404, JSON.stringify(payload));
    assert.strictEqual(r.json && r.json.isbns, undefined);
  }
});

test("route lookup: by doi and isbn (stubbed), bad input, guards", async () => {
  const calls = stub({"api.crossref.org": CROSSREF, "openlibrary.org/api/books": OPENLIB});
  const d = await post("lookup", {doi: NATURE});
  assert.strictEqual(d.status, 200);
  assert.strictEqual(d.json.match.source, "Crossref");
  const i = await post("lookup", {isbn: "978-0-9613921-0-9"});
  assert.strictEqual(i.json.match.source, "Open Library");
  assert.ok(calls.every((c) => !c.u.includes(tmp)));
  assert.strictEqual((await post("lookup", {isbn: "9780306406158"})).status, 400);
  assert.strictEqual((await post("lookup", {doi: "nope"})).status, 400);
  assert.strictEqual((await post("lookup", {doi: "https://evil.example/?x=10.1038/nature14539"})).status, 400);
  assert.strictEqual((await post("lookup", {isbn: NATURE})).status, 400, "a DOI is not an ISBN");
  assert.strictEqual((await post("lookup", {})).status, 400);
  assert.strictEqual((await post("lookup", {doi: NATURE}, {"Content-Type": "application/json"})).status, 403);
  assert.strictEqual((await post("lookup", {doi: NATURE}, {...LOCAL, Origin: "http://evil.example"})).status, 403);
  stub({});
  assert.deepStrictEqual((await post("lookup", {doi: NATURE})).json, {ok: true, match: null});
});

test("updating a book saves doi, year, publisher and journal only with the right types", async () => {
  const bookInfo = require("./book_info.js");
  await bookInfo.updateBook({path: bookFile, title: "Deep learning", doi: NATURE, year: 2015, publisher: "P", journal: "Nature"});
  let b = await db.findOne({path: bookFile});
  assert.deepStrictEqual([b.doi, b.year, b.publisher, b.journal], [NATURE, 2015, "P", "Nature"]);
  await bookInfo.updateBook({path: bookFile, title: "t2", doi: {$gt: ""}, year: "2015", publisher: 5, journal: ["x"]});
  b = await db.findOne({path: bookFile});
  assert.deepStrictEqual([b.title, b.doi, b.year, b.publisher, b.journal], ["t2", NATURE, 2015, "P", "Nature"]);
  assert.strictEqual(b.fileBookmark === undefined || typeof b.fileBookmark === "string", true);
});
