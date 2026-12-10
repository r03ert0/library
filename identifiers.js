// identifiers.js
// server-side code
// Finding ISBNs and DOIs in free text (file names, PDF metadata, the text of the first pages) and
// checking them. Pure functions, no I/O. The client (list.js) keeps a deliberately small copy of
// `detect` for the Title field: keep the two in step.
//
// ISBN: the check digit is always validated. A bare ISBN-13 must start with 978 or 979. A bare
// ISBN-10 is accepted only if it is written with hyphens (0-9613921-0-X); without hyphens it needs the
// word "ISBN" in front of it (ten digits in a row are too often a phone number). Everything is
// normalised to ISBN-13, and the ISBN-10 form is kept.
// DOI: `10.<4-9 digits>/<suffix>`, with the usual clutter removed (doi: and https://doi.org/ prefixes,
// %2F, trailing punctuation or brackets, a trailing .pdf), lower-cased.

const DASHES = "\\-\\u2010\\u2011\\u2012\\u2013\\u2014\\u2212";
const MAX_TEXT = 2 * 1024 * 1024; // a longer text is cut: nothing here needs more
const MAX_IDS = 50;

/**
 * Check digit of an ISBN-13
 * @param {string} digits 13 digits
 * @returns {boolean} true if valid
 */
const isValidIsbn13 = (digits) => {
  if (!/^97[89]\d{10}$/.test(digits)) {
    return false;
  }
  let sum = 0;
  for (let i = 0; i < 12; i++) {
    sum += Number(digits[i]) * (i % 2 ? 3 : 1);
  }

  return (10 - (sum % 10)) % 10 === Number(digits[12]);
};

/**
 * Check digit of an ISBN-10
 * @param {string} chars 10 characters, the last one a digit or X
 * @returns {boolean} true if valid
 */
const isValidIsbn10 = (chars) => {
  if (!/^\d{9}[\dX]$/.test(chars)) {
    return false;
  }
  let sum = 0;
  for (let i = 0; i < 10; i++) {
    sum += (10 - i) * (chars[i] === "X" ? 10 : Number(chars[i]));
  }

  return sum % 11 === 0;
};

const isbn13Of = (isbn10) => {
  const base = `978${isbn10.slice(0, 9)}`;
  let sum = 0;
  for (let i = 0; i < 12; i++) {
    sum += Number(base[i]) * (i % 2 ? 3 : 1);
  }

  return base + String((10 - (sum % 10)) % 10);
};

const isbn10Of = (isbn13) => {
  if (!isbn13.startsWith("978")) {
    return null;
  }
  const base = isbn13.slice(3, 12);
  let sum = 0;
  for (let i = 0; i < 9; i++) {
    sum += (10 - i) * Number(base[i]);
  }
  const check = (11 - (sum % 11)) % 11;

  return base + (check === 10 ? "X" : String(check));
};

/**
 * Normalise a string that should be one ISBN
 * @param {string} text Digits, hyphens, spaces, optional trailing X
 * @returns {{isbn13: string, isbn10: string|null}|null} null if the length or the check digit is wrong
 */
const normaliseIsbn = (text) => {
  const s = String(text).replace(new RegExp(`[${DASHES}\\s]`, "g"), "")
    .toUpperCase();
  if (s.length === 13 && isValidIsbn13(s)) {
    return {isbn13: s, isbn10: isbn10Of(s)};
  }
  if (s.length === 10 && isValidIsbn10(s)) {
    return {isbn13: isbn13Of(s), isbn10: s};
  }

  return null;
};

/**
 * ISBN-10 and ISBN-13 in free text. Duplicates (also an ISBN-10 and the ISBN-13 of the same book) are merged.
 * @param {string} text Any text
 * @returns {Array<{isbn13: string, isbn10: string|null}>} In order of appearance
 */
const extractIsbns = (text) => {
  const src = String(text || "").slice(0, MAX_TEXT);
  const found = []; // {index, value}
  const add = (index, value) => {
    if (value) {
      found.push({index, value});
    }
  };

  // 1. after the word ISBN (also "ISBN-13:", "ISBN: ", "urn:isbn:"): up to 13 characters of digits and separators
  const labelled = new RegExp(`isbn(?:[${DASHES} ]?(?:10|13))?\\s*[:#]?\\s*((?:97[89][${DASHES}\\s]?)?[\\dXx](?:[${DASHES}\\s]?[\\dXx]){8,12})`, "gi");
  for (const m of src.matchAll(labelled)) {
    const s = m[1].replace(new RegExp(`[${DASHES}\\s]`, "g"), "");
    const tries = [s.slice(0, 13), s.slice(0, 10)];
    for (const t of tries) {
      const n = (t.length === 13 || t.length === 10) ? normaliseIsbn(t) : null;
      if (n) {
        add(m.index, n);
        break;
      }
    }
  }
  // 2. bare ISBN-13 (978/979, separators allowed)
  const bare13 = new RegExp(`(?<![0-9A-Za-z])97[89](?:[${DASHES} ]?\\d){10}(?!\\d)(?![${DASHES}]\\d)`, "g");
  for (const m of src.matchAll(bare13)) {
    add(m.index, normaliseIsbn(m[0]));
  }
  // 3. bare ISBN-10 with hyphens: 4 groups, the last one a single check character
  const bare10 = new RegExp(`(?<![0-9A-Za-z${DASHES}])\\d{1,5}([${DASHES}])\\d{1,7}\\1\\d{1,7}\\1[\\dXx](?![0-9A-Za-z])(?![${DASHES}]\\d)`, "g");
  for (const m of src.matchAll(bare10)) {
    if (m[0].replace(new RegExp(`[${DASHES}]`, "g"), "").length === 10) {
      add(m.index, normaliseIsbn(m[0]));
    }
  }

  found.sort((a, b) => a.index - b.index);
  const seen = new Set();
  const out = [];
  for (const {value} of found) {
    if (!seen.has(value.isbn13)) {
      seen.add(value.isbn13);
      out.push(value);
    }
  }

  return out.slice(0, MAX_IDS);
};

const EXTENSIONS = /\.(?:full\.pdf|full|abstract|epdf|pdf|pdfplus|html?|xml|epub|djvu)$/i;
const OPENERS = {")": "(", "]": "[", "}": "{", ">": "<"};

/**
 * Remove what a DOI is often written with: trailing punctuation, a closing bracket nobody opened,
 * a file extension, a bioRxiv/medRxiv version suffix
 * @param {string} raw Candidate, starting with "10."
 * @returns {string} Cleaned candidate
 */
const cleanDoi = (raw) => {
  let doi = raw;
  for (let guard = 0; guard < 20; guard++) {
    const before = doi;
    doi = doi.replace(EXTENSIONS, "");
    doi = doi.replace(/[.,;:!?'"’”*_…]+$/, "");
    const last = doi[doi.length - 1];
    if (OPENERS[last]) {
      const opens = doi.split(OPENERS[last]).length - 1;
      const closes = doi.split(last).length - 1;
      if (closes > opens) {
        doi = doi.slice(0, -1);
      }
    }
    if (doi === before) {
      break;
    }
  }
  if (/^10\.1101\/\d{4}\.\d{2}\.\d{2}\.\d+v\d+$/.test(doi)) {
    doi = doi.replace(/v\d+$/, "");
  }

  return doi;
};

/**
 * DOIs in free text
 * @param {string} text Any text (a file name, a sentence, a reference list, the XMP of a pdf)
 * @returns {string[]} Lower-cased, without duplicates, in order of appearance
 */
const extractDois = (text) => {
  let src = String(text || "").slice(0, MAX_TEXT);
  src = src.replace(/%2f/gi, "/");
  const out = [];
  const seen = new Set();
  for (const m of src.matchAll(/(?<![0-9A-Za-z.])10\.\d{4,9}\/[^\s"'<> ]+/g)) {
    let doi = m[0];
    if (doi.includes("%")) {
      try {
        doi = decodeURIComponent(doi);
      } catch(err) {
        // keep it as it is
      }
    }
    doi = cleanDoi(doi).toLowerCase();
    const suffix = doi.slice(doi.indexOf("/") + 1);
    if (!/^10\.\d{4,9}\/.*[0-9a-z]/.test(doi) || suffix.length < 1) {
      continue;
    }
    if (!seen.has(doi)) {
      seen.add(doi);
      out.push(doi);
    }
  }

  return out.slice(0, MAX_IDS);
};

/**
 * Identifiers in a file name. A DOI whose "/" was replaced by "_" ("10.1038_nature14539.pdf") is understood.
 * @param {string} name File name or path
 * @returns {{isbns: Array, dois: string[]}} What was found
 */
const extractFromFilename = (name) => {
  const base = String(name || "").split(/[\\/]/)
    .pop();
  const fixed = base.replace(/(10\.\d{4,9})_(?=[^_\s])/, "$1/");

  return {isbns: extractIsbns(base), dois: extractDois(fixed)};
};

/**
 * Is the whole text one ISBN or one DOI (a query pasted by the user)?
 * @param {string} text Text of a field
 * @returns {{type: "isbn", isbn13: string, isbn10: string|null}|{type: "doi", doi: string}|null} null if it is neither
 */
const detect = (text) => {
  let s = String(text || "").trim();
  if (!s || s.length > 300) {
    return null;
  }
  const isbn = s.replace(/^(?:urn:)?isbn(?:[-\s]?1[03])?\s*[:#]?\s*/i, "");
  if (/^[\d\-‐-―−\sXx]+$/.test(isbn)) {
    const n = normaliseIsbn(isbn);
    if (n) {
      return {type: "isbn", ...n};
    }
  }
  s = s.replace(/^(?:https?:\/\/(?:dx\.)?doi\.org\/|doi:?\s*)/i, "").replace(/%2f/gi, "/");
  if (/^10\.\d{4,9}\/\S+$/.test(s)) {
    const dois = extractDois(s);
    if (dois.length === 1 && dois[0] === cleanDoi(s).toLowerCase()) {
      return {type: "doi", doi: dois[0]};
    }
  }

  return null;
};

module.exports = {extractIsbns, extractDois, extractFromFilename, detect, normaliseIsbn, isValidIsbn10, isValidIsbn13};
