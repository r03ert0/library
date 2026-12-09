// app.js
// server-side code
// Entry point for `npm start`: reads the environment and starts the server

const path = require("path");
const {startServer} = require("./server.js");

startServer({
  host: process.env.HOST,
  port: Number(process.env.PORT),
  noBrowser: Boolean(process.env.NO_BROWSER),
  // plain http is only for local testing: http://localhost is a secure context for WebXR
  https: process.env.NO_HTTPS ? undefined : path.join(__dirname, "https.conf.js")
});

console.log("rolling on own live-server");
