// lookup.js
// server-side code
// Book and article details from an identifier. Only the ISBN or the DOI is sent to the services, never anything
// from the file.
//   ISBN: Open Library (api/books, then search.json?isbn=), then Google Books (volumes?q=isbn:)
//   DOI : Crossref (api.crossref.org/works/<doi>), then doi.org content negotiation (DataCite and others)
// Every function answers a match or null: errors and timeouts are "no match".
// Tests: `setFetcher(fn)` replaces the HTTP call, or the environment variable LIBRARY_LOOKUP_STUB (a JSON object
// {"<part of a url>": <body or null>}) answers from it and never touches the network.
//
// A match: {source, title, authors[], industryIdentifiers[], pageCount?, thumbnail?, doi?, year?, publisher?, journal?,
//           type?, volume?, issue?, page?}

const axios = require("axios");
const {normaliseIsbn, extractDois} = require("./identifiers.js");

const TIMEOUT_MS = 15000;
const AGENT = "library-vr (identifier lookup)";

let fetcher = null;
const setFetcher = (fn) => { fetcher = fn; };

/**
 * GET json
 * @param {string} url Url
 * @param {object} headers Extra headers
 * @returns {Promise<any|null>} Body, null when there is none (404, error, timeout, stub without that url)
 */
const getJSON = async (url, headers = {}) => {
  try {
    if (fetcher) {
      return await fetcher(url, headers);
    }
    if (process.env.LIBRARY_LOOKUP_STUB) {
      const stub = JSON.parse(process.env.LIBRARY_LOOKUP_STUB);
      const key = Object.keys(stub).find((k) => url.includes(k));

      return key === undefined ? null : stub[key];
    }
    const res = await axios.get(url, {timeout: TIMEOUT_MS, headers: {"User-Agent": AGENT, ...headers}, maxRedirects: 5, maxContentLength: 5 * 1024 * 1024});

    return res.data || null;
  } catch(err) {
    return null;
  }
};

const year = (text) => {
  const m = /\b(1[5-9]\d\d|20\d\d)\b/.exec(String(text || ""));

  return m ? Number(m[1]) : undefined;
};

const isbnIdentifiers = (list) => {
  const out = [];
  const seen = new Set();
  for (const raw of list || []) {
    const n = normaliseIsbn(raw);
    if (n && !seen.has(n.isbn13)) {
      seen.add(n.isbn13);
      out.push({type: "ISBN_13", identifier: n.isbn13});
      if (n.isbn10) {
        out.push({type: "ISBN_10", identifier: n.isbn10});
      }
    }
  }

  return out;
};

// drop the undefined and the empty
const clean = (match) => {
  for (const key of Object.keys(match)) {
    const v = match[key];
    if (v === undefined || v === null || v === "" || (Array.isArray(v) && !v.length && key !== "authors")) {
      delete match[key];
    }
  }

  return match;
};

const https = (url) => (typeof url === "string" ? url.replace(/^http:/, "https:") : undefined);

/* ---------- ISBN ---------- */

const fromOpenLibraryData = (d, isbn) => {
  if (!d || !d.title) {
    return null;
  }
  const ids = d.identifiers || {};
  const match = {
    source: "Open Library",
    title: d.subtitle ? `${d.title}: ${d.subtitle}` : d.title,
    authors: (d.authors || []).map((a) => a.name).filter(Boolean),
    industryIdentifiers: isbnIdentifiers([isbn, ...(ids.isbn_13 || []), ...(ids.isbn_10 || [])]),
    pageCount: d.number_of_pages,
    thumbnail: https(d.cover && (d.cover.medium || d.cover.large || d.cover.small)),
    publisher: d.publishers && d.publishers[0] && d.publishers[0].name,
    year: year(d.publish_date)
  };

  return clean(match);
};

const openLibrary = async (isbn) => {
  const data = await getJSON(`https://openlibrary.org/api/books?bibkeys=ISBN:${isbn.isbn13}&format=json&jscmd=data`);
  let match = data && fromOpenLibraryData(data[`ISBN:${isbn.isbn13}`], isbn.isbn13);
  if (!match && isbn.isbn10) {
    const data10 = await getJSON(`https://openlibrary.org/api/books?bibkeys=ISBN:${isbn.isbn10}&format=json&jscmd=data`);
    match = data10 && fromOpenLibraryData(data10[`ISBN:${isbn.isbn10}`], isbn.isbn13);
  }
  if (!match) {
    const search = await getJSON(`https://openlibrary.org/search.json?isbn=${isbn.isbn13}&limit=1&fields=title,author_name,number_of_pages_median,first_publish_year,publisher,cover_i`);
    const d = search && search.docs && search.docs[0];
    if (d && d.title) {
      match = clean({
        source: "Open Library",
        title: d.title,
        authors: d.author_name || [],
        industryIdentifiers: isbnIdentifiers([isbn.isbn13]),
        pageCount: d.number_of_pages_median,
        thumbnail: d.cover_i ? `https://covers.openlibrary.org/b/id/${d.cover_i}-M.jpg` : undefined,
        publisher: d.publisher && d.publisher[0],
        year: d.first_publish_year
      });
    }
  }

  return match || null;
};

const google = async (isbn) => {
  const key = process.env.GOOGLE_BOOKS_KEY ? `&key=${encodeURIComponent(process.env.GOOGLE_BOOKS_KEY)}` : "";
  const data = await getJSON(`https://www.googleapis.com/books/v1/volumes?q=isbn:${isbn.isbn13}${key}`);
  const item = data && Array.isArray(data.items) && data.items.find((it) => it.volumeInfo && it.volumeInfo.title);
  if (!item) {
    return null;
  }
  const v = item.volumeInfo;

  return clean({
    source: "Google Books",
    title: v.subtitle ? `${v.title}: ${v.subtitle}` : v.title,
    authors: v.authors || [],
    industryIdentifiers: v.industryIdentifiers,
    pageCount: v.pageCount,
    dimensions: v.dimensions,
    thumbnail: https(v.imageLinks && v.imageLinks.thumbnail),
    publisher: v.publisher,
    year: year(v.publishedDate)
  });
};

/**
 * Look a book up by ISBN
 * @param {string} text An ISBN-10 or ISBN-13 (check digit verified)
 * @returns {Promise<object|null>} A match, or null
 */
const byIsbn = async (text) => {
  const isbn = normaliseIsbn(text);
  if (!isbn) {
    return null;
  }

  return (await openLibrary(isbn)) || (await google(isbn)) || null;
};

/* ---------- DOI ---------- */

const doiPath = (doi) => doi.split("/").map(encodeURIComponent)
  .join("/");

const personName = (p) => {
  if (!p) {
    return "";
  }

  return [p.given, p.family].filter(Boolean).join(" ") || p.name || p.literal || "";
};

// Crossref's message and the CSL-JSON of doi.org look alike
const fromWork = (w, doi, source) => {
  const first = (x) => (Array.isArray(x) ? x[0] : x);
  const title = first(w.title);
  if (!title) {
    return null;
  }
  const subtitle = first(w.subtitle);
  const people = (w.author && w.author.length ? w.author : w.editor) || [];
  const issued = w.issued || w["published-print"] || w["published-online"] || w.published;
  const page = w.page ? String(w.page) : undefined;
  let pageCount;
  const range = page && /^(\d+)\s*[-–]\s*(\d+)$/.exec(page);
  if (range && Number(range[2]) >= Number(range[1]) && Number(range[2]) - Number(range[1]) < 2000) {
    pageCount = Number(range[2]) - Number(range[1]) + 1;
  }
  const container = first(w["container-title"]);

  return clean({
    source,
    title: subtitle && !title.includes(subtitle) ? `${title}: ${subtitle}` : title,
    authors: people.map(personName).filter(Boolean),
    industryIdentifiers: isbnIdentifiers(w.ISBN || (w.isbn ? [w.isbn] : [])),
    pageCount,
    doi: String(w.DOI || w.doi || doi).toLowerCase(),
    year: issued && issued["date-parts"] && issued["date-parts"][0] ? issued["date-parts"][0][0] : undefined,
    publisher: w.publisher,
    journal: container,
    type: w.type,
    volume: w.volume ? String(w.volume) : undefined,
    issue: w.issue ? String(w.issue) : undefined,
    page
  });
};

/**
 * Look a DOI up: Crossref, then doi.org content negotiation
 * @param {string} text A DOI (10.xxxx/...)
 * @returns {Promise<object|null>} A match, or null
 */
const byDoi = async (text) => {
  const doi = extractDois(text)[0];
  if (!doi) {
    return null;
  }
  const crossref = await getJSON(`https://api.crossref.org/works/${doiPath(doi)}`);
  let match = crossref && crossref.message && fromWork(crossref.message, doi, "Crossref");
  if (!match) {
    const csl = await getJSON(`https://doi.org/${doiPath(doi)}`, {Accept: "application/vnd.citationstyles.csl+json"});
    match = csl && typeof csl === "object" && fromWork(csl, doi, "doi.org");
  }

  return match || null;
};

module.exports = {byIsbn, byDoi, setFetcher, AGENT};
