// identifiers.spec.js
// server-side code (tests)
// node:test, pure functions, no database or network: node --test identifiers.spec.js

const test = require("node:test");
const assert = require("node:assert");
const ids = require("./identifiers.js");

const isbns = (text) => ids.extractIsbns(text).map((x) => x.isbn13);

// valid ISBN-13 / ISBN-10 pairs (check digits verified by hand and by the code)
const BOOKS = [
  ["9780306406157", "0306406152", "978-0-306-40615-7", "0-306-40615-2"],
  ["9783161484100", "316148410X", "978-3-16-148410-0", "3-16-148410-X"],
  ["9780961392109", "096139210X", "978-0-9613921-0-9", "0-9613921-0-X"],
  ["9780262033848", "0262033844", "978-0-262-03384-8", "0-262-03384-4"],
  ["9780198526636", "0198526636", "978-0-19-852663-6", "0-19-852663-6"],
  ["9780804429573", "080442957X", "978-0-8044-2957-3", "0-8044-2957-X"]
];

test("ISBN-13 with hyphens, spaces and without, labelled or bare", () => {
  for (const [i13, , h13] of BOOKS) {
    assert.deepStrictEqual(isbns(`ISBN ${h13}`), [i13]);
    assert.deepStrictEqual(isbns(`ISBN-13: ${h13}`), [i13]);
    assert.deepStrictEqual(isbns(`isbn:${i13}`), [i13]);
    assert.deepStrictEqual(isbns(`urn:isbn:${i13}`), [i13]);
    assert.deepStrictEqual(isbns(`ISBN ${h13.replace(/-/g, " ")}`), [i13]);
    assert.deepStrictEqual(isbns(`${h13}`), [i13]);
    assert.deepStrictEqual(isbns(`${i13}`), [i13]);
    assert.deepStrictEqual(isbns(`${h13.replace(/-/g, " ")}`), [i13]);
    assert.deepStrictEqual(isbns(`Published by X (${h13}), 2001.`), [i13]);
    assert.deepStrictEqual(isbns(`Print ISBN: ${h13}; ebook`), [i13]);
  }
});

test("ISBN-10 is normalised to ISBN-13 and the ISBN-10 form is kept", () => {
  for (const [i13, i10, , h10] of BOOKS) {
    assert.deepStrictEqual(ids.extractIsbns(`ISBN ${h10}`), [{isbn13: i13, isbn10: i10}]);
    assert.deepStrictEqual(ids.extractIsbns(`ISBN-10: ${i10}`), [{isbn13: i13, isbn10: i10}]);
    assert.deepStrictEqual(ids.extractIsbns(h10), [{isbn13: i13, isbn10: i10}]); // bare, with hyphens
  }
  assert.deepStrictEqual(ids.extractIsbns("ISBN 0-8044-2957-x"), [{isbn13: "9780804429573", isbn10: "080442957X"}]);
  assert.strictEqual(ids.extractIsbns("ISBN 979-10-90636-07-1")[0].isbn10, null, "979 has no ISBN-10");
});

test("an ISBN-10 and the ISBN-13 of the same book are one result; order of appearance", () => {
  assert.deepStrictEqual(isbns("ISBN 0-306-40615-2 / ISBN 978-0-306-40615-7"), ["9780306406157"]);
  assert.deepStrictEqual(isbns("a 978-3-16-148410-0 then 978-0-262-03384-8 then 978-3-16-148410-0"), ["9783161484100", "9780262033848"]);
  assert.deepStrictEqual(isbns("ISBNs: 978-0-306-40615-7, 978-0-262-03384-8"), ["9780306406157", "9780262033848"]);
});

test("wrong check digits are rejected", () => {
  assert.deepStrictEqual(isbns("ISBN 978-0-306-40615-8"), []);
  assert.deepStrictEqual(isbns("9780306406158"), []);
  assert.deepStrictEqual(isbns("ISBN 0-306-40615-3"), []);
  assert.deepStrictEqual(isbns("0-306-40615-3"), []);
  assert.deepStrictEqual(isbns("ISBN 0306406153"), []);
  assert.deepStrictEqual(isbns("ISBN 978-0-9613921-0-X"), []);
});

test("13-digit numbers that are not ISBNs (no 978/979 prefix) are rejected", () => {
  // 1234567890128 has a valid EAN-13 check digit but is not an ISBN
  assert.deepStrictEqual(isbns("1234567890128"), []);
  assert.deepStrictEqual(isbns("ISBN 1234567890128"), []);
  assert.deepStrictEqual(isbns("4006381333931"), []); // a real EAN-13 (Stabilo)
  assert.deepStrictEqual(isbns("5901234123457"), []); // the EAN-13 example of Wikipedia
  assert.deepStrictEqual(isbns("9770306406153"), []); // 977: ISSN barcodes
});

test("look-alikes: phone numbers, dates, DOIs, long digit runs, ids", () => {
  assert.deepStrictEqual(isbns("Call +33 1 40 61 34 56 or 0140613456"), []);
  assert.deepStrictEqual(isbns("tel 0612345678"), []);
  assert.deepStrictEqual(isbns("2020-01-15 and 15/01/2020 and 20200115"), []);
  assert.deepStrictEqual(isbns("10.1038/s41586-020-2649-2"), []);
  assert.deepStrictEqual(isbns("doi:10.1016/S0140-6736(20)30183-5"), []);
  assert.deepStrictEqual(isbns("10.1101/2020.03.01.972935v1"), []);
  assert.deepStrictEqual(isbns("order 97803064061570000"), []); // inside a longer number
  assert.deepStrictEqual(isbns("id 19780306406157"), []);
  assert.deepStrictEqual(isbns("uuid:97803064-0615-7000-8000-000000000000"), []);
  assert.deepStrictEqual(isbns("x9780306406157"), []);
  assert.deepStrictEqual(isbns("0306406152"), [], "ten bare digits are not enough without the word ISBN");
  assert.deepStrictEqual(isbns("1-2-3-4-5-6-7-8-9-0"), []);
  assert.deepStrictEqual(isbns(""), []);
  assert.deepStrictEqual(isbns(null), []);
  assert.deepStrictEqual(isbns(undefined), []);
});

test("a book DOI that holds an ISBN gives it (Springer style)", () => {
  assert.deepStrictEqual(isbns("https://doi.org/10.1007/978-3-16-148410-0"), ["9783161484100"]);
});

test("ISBNs in realistic page text", () => {
  const page = "Cambridge Elements\nPublished online by Cambridge University Press\nISBN 978-1-108-72595-9 Paperback\nISSN 2515-1126 (online)\nISSN 2515-1118 (print)\nCopyright 2020 1 2 3 4 5";
  assert.deepStrictEqual(isbns(page.replace("978-1-108-72595-9", "978-0-262-03384-8")), ["9780262033848"]);
  assert.deepStrictEqual(isbns("ISSN 2515-1126 ISSN 0028-0836"), []);
});

test("DOIs: plain, prefixed, URL forms, encoded", () => {
  const want = ["10.1038/nature14539"];
  for (const t of ["10.1038/nature14539", "doi:10.1038/nature14539", "DOI: 10.1038/nature14539", "https://doi.org/10.1038/nature14539",
    "http://dx.doi.org/10.1038/nature14539", "https://doi.org/10.1038%2Fnature14539", "https://doi.org/10.1038%2fnature14539",
    "10.1038/nature14539.", "(10.1038/nature14539)", "[10.1038/nature14539]", "10.1038/nature14539,", "10.1038/nature14539;", "10.1038/NATURE14539",
    "10.1038/nature14539.pdf", "see 10.1038/nature14539, and then", "\"10.1038/nature14539\""]) {
    assert.deepStrictEqual(ids.extractDois(t), want, t);
  }
});

test("DOIs of the usual publishers", () => {
  assert.deepStrictEqual(ids.extractDois("https://link.springer.com/article/10.1007/s00429-020-02001-5"), ["10.1007/s00429-020-02001-5"]);
  assert.deepStrictEqual(ids.extractDois("Springer: 10.1007/978-3-319-12345-6_12"), ["10.1007/978-3-319-12345-6_12"]);
  assert.deepStrictEqual(ids.extractDois("Elsevier: doi:10.1016/S0140-6736(20)30183-5"), ["10.1016/s0140-6736(20)30183-5"]);
  assert.deepStrictEqual(ids.extractDois("(see https://doi.org/10.1016/j.cell.2020.01.001)."), ["10.1016/j.cell.2020.01.001"]);
  assert.deepStrictEqual(ids.extractDois("Wiley 10.1002/hbm.24567."), ["10.1002/hbm.24567"]);
  assert.deepStrictEqual(ids.extractDois("Wiley 10.1002/(SICI)1097-0258(19980815/30)17:15/16<1661::AID-SIM968>3.0.CO;2-2"), ["10.1002/(sici)1097-0258(19980815/30)17:15/16"]);
  assert.deepStrictEqual(ids.extractDois("Nature https://doi.org/10.1038/s41586-020-2649-2"), ["10.1038/s41586-020-2649-2"]);
  assert.deepStrictEqual(ids.extractDois("PNAS 10.1073/pnas.1914273117"), ["10.1073/pnas.1914273117"]);
  assert.deepStrictEqual(ids.extractDois("bioRxiv doi: https://doi.org/10.1101/2020.03.01.972935"), ["10.1101/2020.03.01.972935"]);
  assert.deepStrictEqual(ids.extractDois("10.1101/2020.03.01.972935v2.full.pdf"), ["10.1101/2020.03.01.972935"]);
  assert.deepStrictEqual(ids.extractDois("10.1371/journal.pone.0123456"), ["10.1371/journal.pone.0123456"]);
  assert.deepStrictEqual(ids.extractDois("10.1093/cercor/bhz123"), ["10.1093/cercor/bhz123"]);
});

test("several DOIs: order, duplicates, case", () => {
  assert.deepStrictEqual(ids.extractDois("A 10.1038/nature14539, B 10.1073/PNAS.1914273117 and again 10.1038/Nature14539."),
    ["10.1038/nature14539", "10.1073/pnas.1914273117"]);
});

test("DOI look-alikes are not found", () => {
  assert.deepStrictEqual(ids.extractDois("version 10.2 and 10.123/abc (three digits only)"), []);
  assert.deepStrictEqual(ids.extractDois("110.1038/nature14539"), []);
  assert.deepStrictEqual(ids.extractDois("x10.1038/nature14539"), []);
  assert.deepStrictEqual(ids.extractDois("10.1038/"), []);
  assert.deepStrictEqual(ids.extractDois("10.1038/..."), []);
  assert.deepStrictEqual(ids.extractDois("price 10.50 per 1000"), []);
  assert.deepStrictEqual(ids.extractDois("9780306406157"), []);
  assert.deepStrictEqual(ids.extractDois(""), []);
  assert.deepStrictEqual(ids.extractDois(null), []);
});

test("extractFromFilename", () => {
  assert.deepStrictEqual(ids.extractFromFilename("/Users/x/Documents/10.1038_nature14539.pdf"), {isbns: [], dois: ["10.1038/nature14539"]});
  assert.deepStrictEqual(ids.extractFromFilename("/a/b/10.1016%2Fj.cell.2020.01.001.pdf").dois, ["10.1016/j.cell.2020.01.001"]);
  assert.deepStrictEqual(ids.extractFromFilename("Tufte - Visual Display (978-0-9613921-0-9).pdf").isbns.map((x) => x.isbn13), ["9780961392109"]);
  assert.deepStrictEqual(ids.extractFromFilename("9780961392109.pdf").isbns.map((x) => x.isbn13), ["9780961392109"]);
  assert.deepStrictEqual(ids.extractFromFilename("2020Jablonka-Lamb;Inheritance Systems and the Extended Evolutionary Synthesis;Cambridge Elements;Book.pdf"), {isbns: [], dois: []});
  assert.deepStrictEqual(ids.extractFromFilename("/dir.10.1038/x/plain book.pdf"), {isbns: [], dois: []}, "directories are not looked at");
  assert.deepStrictEqual(ids.extractFromFilename(""), {isbns: [], dois: []});
});

test("detect: a pasted query that is one ISBN or one DOI", () => {
  assert.deepStrictEqual(ids.detect("978-0-9613921-0-9"), {type: "isbn", isbn13: "9780961392109", isbn10: "096139210X"});
  assert.deepStrictEqual(ids.detect("  ISBN 0-9613921-0-X "), {type: "isbn", isbn13: "9780961392109", isbn10: "096139210X"});
  assert.strictEqual(ids.detect("0306406152").isbn13, "9780306406157", "the whole string is an ISBN: 10 digits are accepted");
  assert.strictEqual(ids.detect("isbn:9780306406157").type, "isbn");
  assert.deepStrictEqual(ids.detect("10.1038/nature14539"), {type: "doi", doi: "10.1038/nature14539"});
  assert.deepStrictEqual(ids.detect("doi:10.1038/NATURE14539"), {type: "doi", doi: "10.1038/nature14539"});
  assert.deepStrictEqual(ids.detect("https://doi.org/10.1038/nature14539"), {type: "doi", doi: "10.1038/nature14539"});
  assert.deepStrictEqual(ids.detect("https://doi.org/10.1038%2Fnature14539"), {type: "doi", doi: "10.1038/nature14539"});
  for (const t of ["", "   ", "The Visual Display of Quantitative Information", "978-0-306-40615-8", "see 10.1038/nature14539", "10.1038/nature14539 and more",
    "0612345678 x", "2020", "1234567890128", "10.1038/", "ISBN", null, undefined, "x".repeat(400)]) {
    assert.strictEqual(ids.detect(t), null, String(t).slice(0, 30));
  }
});

test("check digit helpers", () => {
  assert.ok(ids.isValidIsbn13("9780306406157"));
  assert.ok(!ids.isValidIsbn13("9780306406158"));
  assert.ok(!ids.isValidIsbn13("1234567890128"));
  assert.ok(ids.isValidIsbn10("080442957X"));
  assert.ok(!ids.isValidIsbn10("080442957Y"));
  assert.strictEqual(ids.normaliseIsbn("0-9752298-0-X").isbn13, "9780975229804");
  assert.strictEqual(ids.normaliseIsbn("nope"), null);
});

test("a huge text is handled", () => {
  const big = `${"lorem ipsum ".repeat(300000)} ISBN 978-0-306-40615-7`;
  const t = Date.now();
  ids.extractIsbns(big);
  ids.extractDois(big);
  assert.ok(Date.now() - t < 3000);
});
