// live_check_lookup.js
// server-side code (manual check, not part of the test suite)
// Asks the real Crossref and Open Library about two known identifiers and prints what lookup.js makes of them.
//   node live_check_lookup.js
const lookup = require("./lookup.js");

(async () => {
  const doi = await lookup.byDoi("10.1038/nature14539"); // LeCun, Bengio, Hinton: Deep learning, Nature 2015
  console.log("DOI 10.1038/nature14539:", JSON.stringify(doi, null, 1));
  const isbn = await lookup.byIsbn("9780961392109"); // Tufte, The Visual Display of Quantitative Information
  console.log("ISBN 9780961392109:", JSON.stringify(isbn, null, 1));
  process.exit(doi && doi.title && isbn && isbn.title ? 0 : 1);
})();
