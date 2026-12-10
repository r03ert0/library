// server-side code
// Layout history of the 3D room (see layouts.js), on the machine that holds the library:
//   node layouts-cli.js list                 the snapshots, newest first (numbered)
//   node layouts-cli.js save                 store the current layout now
//   node layouts-cli.js restore <n|id>       count what a restore would change (nothing is written)
//   node layouts-cli.js restore <n|id> --apply   put it back (the current layout is stored first)
// Reload the 3D room afterwards. MONGO_URL and MONGO_DB_NAME choose the database, as for the server.

const layouts = require("./layouts.js");

const fmt = (d) => d.toLocaleString("sv-SE").slice(0, 16);

const main = async () => {
  const [cmd, which, flag] = process.argv.slice(2);
  if (cmd === "list") {
    const all = await layouts.list();
    if (!all.length) {
      console.log("No snapshot yet.");
    }
    all.forEach((s, i) => console.log(`${String(i + 1).padStart(2)}  ${fmt(s.created)}  ${s.reason.padEnd(16)} ${s.books} books, ${s.sections} sections  ${s._id}`));
  } else if (cmd === "save") {
    const s = await layouts.snapshot("by hand");
    console.log(s ? `Stored ${s._id}` : "Same as the last snapshot: nothing stored.");
  } else if (cmd === "restore" && which) {
    let id = which;
    if (/^\d{1,3}$/.test(which)) {
      const all = await layouts.list();
      const s = all[Number(which) - 1];
      if (!s) {
        throw new Error(`There is no snapshot ${which}`);
      }
      id = String(s._id);
    }
    const apply = flag === "--apply";
    const r = await layouts.restore(id, apply);
    console.log(`${apply ? "Restored" : "Would restore"}: ${r.books} books, ${r.sections} sections moved, ${r.recreated} sections recreated, ${r.missingBooks} books no longer in the library.`);
    if (!apply) {
      console.log("Nothing written. Add --apply to do it.");
    } else {
      console.log("Reload the 3D room to see it.");
    }
  } else {
    console.log("Usage: node layouts-cli.js list | save | restore <n|id> [--apply]");
    process.exitCode = 1;
  }
};

main()
  .catch((err) => {
    console.error(err.message);
    process.exitCode = 1;
  })
  .finally(() => setTimeout(() => process.exit(), 100));
