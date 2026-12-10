// book_info.js
// server-side code

const axios = require('axios');
const db = require('./db.js');
const notes = require('./notes.js');
const relink = require('./relink.js');
const bookmarks = require('./bookmarks.js');
const covers = require('./covers.js');

/**
 * Parse data from Google Books API
 * @param {object} data Data from Google Books API
 * @returns {object} Book data
 */
const parseData = (data) => {
  let parsedData;

  for (const item of data) {
    if (item.volumeInfo) {
      // console.log(item.volumeInfo);
      parsedData = {
        title: item.volumeInfo.title,
        industryIdentifiers: item.volumeInfo.industryIdentifiers,
        authors: item.volumeInfo.authors,
        pageCount: item.volumeInfo.pageCount,
        dimensions: item.volumeInfo.dimensions
      };
      if (item.volumeInfo.imageLinks) {
        parsedData.thumbnail = item.volumeInfo.imageLinks.thumbnail;
      }
      break;
    }
  }

  return parsedData;
};

/**
 * Get book information from the database
 * @param {object} query Object with `path` or `url` property containing the
 * path to the book pdf in the local file system or the url for a location
 * in the web
 * @returns {object} The book entry in the database
 */
const getBookInfoFromDB = async (query) => {
  const info = await new Promise((resolve, reject) => {

    if (query.path) {
      db.findOne({path: unescape(query.path)})
        .then((res) => {
          resolve(res);
        });
    }

    if (query.url) {
      db.findOne({url: unescape(query.url)})
        .then((res) => {
          resolve(res);
        });
    }
  });

  return info;

  /*
  if (query.isbn) {
    info = await new Promise((resolve, reject) => {
      db.findOne({industryIdentifiers: {
        $elemMatch: {
          identifier: `${query.isbn}`
        }
      }}).then((res)=> {
        resolve(res);
      });
    });
  } else if (query.title) {
    info = await new Promise((resolve, reject) => {
      db.findOne({title: {
        $regex: new RegExp(query.title, "i")
      }}).then((res) => {
        resolve(res);
      });
    });
  }
  */
};

/**
 * Get book information from Google Books. Used when batch importing books.
 * @param {object} query Query book info from Google Books using isbn or title.
 * @returns {void}
 */
const getBookInfoFromGoogle = async (query) => {
  console.log("  Querying Google Books API");

  let info;
  if (query.isbn) {
    console.log("  Query ISBN", query.isbn);
    info = await axios.get(`https://www.googleapis.com/books/v1/volumes?q=isbn:${query.isbn}`);
  } else if (query.title) {
    console.log("  Query Title", query.title);
    try {
      info = await axios.get(`https://www.googleapis.com/books/v1/volumes?q=intitle:"${query.title}"`);
    } catch (err) {
      console.log(err);
    }
  }

  if (info.data && info.data.items) {
    return parseData(info.data.items);
  }
  console.log("  No data for", query);

};

/**
 * File names often hold more than the title ("2020Jablonka-Lamb;Inheritance Systems...;Cambridge Elements;Book"):
 * keep the longest of the ";"-separated parts and drop a leading year.
 * @param {string} text Title as stored
 * @returns {string} Title to look up
 */
const searchTitle = (text) => {
  const parts = String(text || "").split(";").map((p) => p.trim()).filter(Boolean);
  const words = (p) => p.split(/\s+/).length;
  const best = parts.length > 1 ? parts.reduce((a, c) => (words(c) > words(a) ? c : a)) : String(text || "");

  return best.replace(/^\(?\d{4}\)?[\s._-]+/, "").trim();
};

/**
 * Look a title up in Open Library (openlibrary.org). The first matches come back in the shape of
 * getBookInfoFromGoogle, so that the caller can choose the one whose title is close enough.
 * @param {object} query {title}
 * @returns {array} Up to 10 matches (title, authors, pageCount, industryIdentifiers), possibly empty
 */
const searchOpenLibrary = async (query) => {
  if (!query.title) {
    return [];
  }
  const fields = "title,author_name,number_of_pages_median,isbn";
  const search = async (params) => {
    const res = await axios.get("https://openlibrary.org/search.json", {params: {...params, limit: 10, fields}, timeout: 15000});

    return (res.data && res.data.docs) || [];
  };
  // the title field is strict (a subtitle that Open Library does not have gives nothing): then the general search
  let docs = await search({title: query.title});
  if (!docs.length) {
    docs = await search({q: query.title});
  }

  return docs.filter((d) => d.title).map((d) => {
    const info = {title: d.title, authors: d.author_name};
    if (d.number_of_pages_median) {
      info.pageCount = d.number_of_pages_median;
    }
    const isbn = (d.isbn || []).find((x) => x.length === 13) || (d.isbn || []).find((x) => x.length === 10);
    if (isbn) {
      info.industryIdentifiers = [{type: isbn.length === 13 ? "ISBN_13" : "ISBN_10", identifier: isbn}];
    }

    return info;
  });
};

/**
 * Add book entry to database
 * @param {object} book Book data
 * @returns {void}
 */
const addBookToDB = (book) => new Promise((resolve, reject) => {
  db.insert(book)
    .then(resolve);
});

/**
 * Get information for a book, either from the local database or from Google Books.
 * Book data obtained from Google Books is added to the local database, creating
 * a new entry. If the information is unavailable, an incomplete record is created.
 * @param {object} query Query object containing the book's path in the local
 * filesystem, or title or author fields which can be used to query Google Books
 * @returns {object} The book entry in the database
 */
const getBookInfo = async (query) => {
  if(typeof query.path === "undefined" && typeof query.url === "undefined") {
    // console.log("ERROR: Query does not contain path to book's pdf", query);

    return;
  }

  // if info is available in the db, get it from there
  let info;
  info = await getBookInfoFromDB(query);
  if (info) {
    // console.log("  Found in local DB");

    return info;
  }

  // else, query google books
  info = await getBookInfoFromGoogle(query);
  if (info) {
    // console.log("Book found in Google Books: adding.");
    info.path = unescape(query.path);
    info.url = unescape(query.url);
    addBookToDB(info);

    return info;
  }

  // console.log("Book unavailable: store an incomplete record");
  info = query;
  info.recordIncomplete = true;
  addBookToDB(info);

  return info;
};

/**
 * 
 * @param {array} list List of books to add. Each entry should contain a path,
 * and can also contain title, authors or isbn.
 * @returns {array} Updated book information containing the fields provided by
 * Google Books
 */
const importBooks = async (list) => {
  const allBooksInfo = [];

  for(const [i, book] of list.entries()) {
    console.log(`${i}. Book path: ${unescape(book.path)}`);
    console.log(`${i}. Book url: ${unescape(book.url)}`);
    const info = await getBookInfo(book);
    if (info) {
      allBooksInfo.push(info);
    }
  }

  return allBooksInfo;
};

/**
 * @returns {array} List of all books in the database
 */
const queryAllBooks = async () => {
  const books = await notes.withCounts(await db.find());

  // books whose file moved are found again (at most ~1.5 s of waiting; the rest goes on in the background)
  await relink.scanWithin(books, 1500);

  for (const book of books) {
    // when the book was added (the creation time inside its ObjectId); the id itself is not sent
    if (book._id && typeof book._id.getTimestamp === "function") {
      book.added = book._id.getTimestamp().toISOString();
    }
    delete book._id;
    delete book.fileBookmark; // 1.4 KB each, and of no use to the list
  }

  return books;
};

/**
 * Update data for book at path
 * @param {object} book New book data, should contain all fields.
 * @returns {void}
 */
const updateBook = (book) => new Promise((resolve, reject) => {
  if (!book.path && !book.url) {
    return reject(new Error("ERROR: No path provided"));
  }

  const query = {
    $or: [
      {path: unescape(book.path)},
      {url: unescape(book.url)}
    ]
  };
  // a client that still holds the path the book had before it moved
  if (book.path) {
    query.$or.push({previousPath: unescape(book.path)});
  }

  const update = {
    title: book.title,
    authors: book.authors,
    industryIdentifiers: book.industryIdentifiers,
    pageCount: book.pageCount,
    dimensions: book.dimensions,
    thumbnail: book.thumbnail,
    doi: typeof book.doi === "string" ? book.doi.slice(0, 200) : undefined,
    year: Number.isInteger(book.year) ? book.year : undefined,
    publisher: typeof book.publisher === "string" ? book.publisher.slice(0, 200) : undefined,
    journal: typeof book.journal === "string" ? book.journal.slice(0, 300) : undefined,
    position: book.position,
    rotation: book.rotation
  };

  if(book.path) {
    update.path = unescape(book.path);
  }

  if(book.url) {
    update.url = unescape(book.url);
  }

  console.log("update");
  console.log(query);
  console.log(update);

  // $set: keeps the fields not listed here (bookmark, notes). Fields not sent are not touched.
  Object.keys(update).forEach((k) => update[k] === undefined && delete update[k]);
  (async () => {
    if (update.path) {
      const existing = await relink.findByPath(update.path);
      if (existing && existing.path !== update.path) {
        delete update.path; // the book has moved since: keep its current path
      }
      // a file bookmark, so that the book can be found again if the file moves
      if (!existing || !existing.fileBookmark) {
        const mark = await bookmarks.create(existing ? existing.path : update.path);
        if (mark) {
          update.fileBookmark = mark;
        }
      }
    }

    return db.update(query, {$set: update}, {upsert: true});
  })()
    .then(async(result) => {
      resolve(result);
      // the chosen match may have a thumbnail: keep it as the cover, in the background
      try {
        await covers.ensureCoverFromThumbnail(db, await db.findOne(query));
      } catch(err) {
        // no cover this time
      }
    })
    .catch(reject);
});

/**
 * Remove book at path from database
 * @param {object} book Book data including the path field
 * @returns {void}
 */
const removeBook = (book) => new Promise((resolve, reject) => {
  console.log("removeBook");
  if (!book.path && !book.url) {
    return reject(new Error("ERROR: No path nor url provided"));
  }

  const query = {
    $or: [
      {path: unescape(book.path)},
      {url: unescape(book.url)}
    ]
  };
  if (book.path) {
    query.$or.push({previousPath: unescape(book.path)});
  }

  db.remove(query)
    .then((res) => {
      console.log("remove", res);
      resolve(res);
    })
    .catch(reject);
});

module.exports = {
  getBookInfoFromGoogle,
  searchOpenLibrary,
  searchTitle,
  importBooks,
  queryAllBooks,
  updateBook,
  removeBook
};
