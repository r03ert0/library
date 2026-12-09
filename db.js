// db.js
// server-side code
// Thin wrapper around the native MongoDB driver for the `library` collection.

const {MongoClient, ObjectId} = require("mongodb");

const MONGO_URL = process.env.MONGO_URL || "mongodb://127.0.0.1:27017";
const DB_NAME = process.env.MONGO_DB_NAME || "library";
const COLLECTION = "library";

let clientPromise;

const collectionOf = async (name) => {
  if (!clientPromise) {
    clientPromise = MongoClient.connect(MONGO_URL);
    // allow a retry on the next call if the connection fails
    clientPromise.catch(() => { clientPromise = undefined; });
  }
  const client = await clientPromise;

  return client.db(DB_NAME).collection(name);
};

const collection = () => collectionOf(COLLECTION);

/**
 * Query ids arrive from the browser as strings: convert them to ObjectId
 * @param {object} query MongoDB query
 * @returns {object} Query with `_id` converted when it is a valid ObjectId string
 */
const castId = (query = {}) => {
  if (typeof query._id === "string" && ObjectId.isValid(query._id)) {
    return {...query, _id: new ObjectId(query._id)};
  }

  return query;
};

const find = async (query = {}) => (await collection()).find(castId(query)).toArray();

const findOne = async (query = {}) => (await collection()).findOne(castId(query));

const insert = async (doc) => {
  const {insertedId} = await (await collection()).insertOne(doc);

  return {...doc, _id: insertedId};
};

/**
 * Update the first document matching `query`. If `update` contains operators
 * (`$set`, ...) it is applied as an update, otherwise it replaces the document.
 * @param {object} query MongoDB query
 * @param {object} update Update operators or replacement document
 * @param {object} options Driver options, e.g. `{upsert: true}`
 * @returns {object} Driver result
 */
const update = async (query, update, options = {}) => {
  const col = await collection();
  const hasOperators = Object.keys(update).some((k) => k.startsWith("$"));

  return hasOperators
    ? col.updateOne(castId(query), update, options)
    : col.replaceOne(castId(query), update, options);
};

// removing books removes their notes too
const remove = async (query) => {
  const col = await collection();
  const q = castId(query);
  const ids = (await col.find(q, {projection: {_id: 1}}).toArray()).map((b) => b._id);
  const result = await col.deleteMany(q);
  if (ids.length) {
    await (await collectionOf("notes")).deleteMany({book: {$in: ids}});
  }

  return result;
};

module.exports = {find, findOne, insert, update, remove, collectionOf, ObjectId};
