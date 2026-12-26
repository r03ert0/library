# Library

A virtual library for your PDF, epub and djvu books. You can see it as a list in the browser, walk through it as a 3D room in VR/AR (WebXR, tested on Meta Quest 2 and 3), and read the books in a viewer with bookmarks and notes.

The library can also be shared. A public **hub** has no books of its own. A **host** (for example your laptop) connects to it, and the hub passes read requests from invited visitors to the host. Visitors need an invitation token. Several people can be in the 3D room at the same time and see each other.

## Contents

- [Run it locally](#run-it-locally)
- [Pages](#pages)
- [Sharing the library: hub, host and tokens](#sharing-the-library-hub-host-and-tokens)
- [The 3D room with other people](#the-3d-room-with-other-people)
- [Setting up a hub](#setting-up-a-hub)
- [Tests](#tests)
- [Files](#files)
- [Security](#security)

## Run it locally

You need Node.js 20 or later and a MongoDB at `127.0.0.1:27017` (database `library`). For HTTPS you also need `cert.pem` and `key.pem` in this folder (both are gitignored).

```
npm install
npm start
```

`npm start` runs `node app.js`, an HTTPS server on `127.0.0.1:8080`. Open `/list.html` for the list and `/` for the 3D room.

Environment variables:

| Variable | Meaning |
|---|---|
| `HOST` | address to listen on (default `127.0.0.1`; `0.0.0.0` to reach it from a headset) |
| `PORT` | port (default 8080) |
| `NO_HTTPS` | plain http, for testing only (`http://localhost` counts as a secure context for WebXR) |
| `NO_BROWSER` | do not open a browser |
| `MONGO_URL`, `MONGO_DB_NAME` | database (defaults `mongodb://127.0.0.1:27017`, `library`) |
| `HUB=1` | run as a hub (see below) |
| `HUB_URL` | run as a host of that hub (see below) |

### Adding books

Books are added **on the machine that holds them**, never through the hub. Nothing is copied or uploaded: a book is a reference to a file where it is (a path, plus a macOS file bookmark) or to a public URL.

- **Add books** button (list page, not shown on a hub): opens the native macOS file chooser (PDF, epub, djvu, several at once), adds the chosen files, and shows what was added, skipped (already in the library) or refused (not a real book file). Titles come from the file names; details and covers are looked up in the background.
- **Drag and drop**: in the desktop app, drop book files on the window. A plain browser does not give the path of a dropped file, so there the page only tells you to use the button (nothing is uploaded).
- **Import list**: `node import_tsv.js list.tsv` (it only checks) and `node import_tsv.js list.tsv --apply` (it inserts the books not yet there; also creates bookmarks, unless `--no-bookmarks`). See the header of `import_tsv.js` for the other options. After "Add books", a book that was added has a "Find details" button (with one book, its details open at once) to look it up by title, ISBN or DOI. It still works as before.
- **Import book** (path or URL, then pick details in Google Books) is still there.

**Bookmarks (macOS only).** Each book with a path gets a bookmark in the field `fileBookmark` (about 1.4 KB; `bookmark` is the reading position). If the file is moved or renamed, the library finds it again when you open the book or load the list: the book's `path` is updated, the old one is kept as `previousPath` (so open reader tabs keep working), and notes, sections and reading positions are kept (they belong to the book's id). Books on other systems work with plain paths and are not relinked.

- If a drive is unmounted, the books on it simply cannot be opened until you connect it (no error spam, nothing is changed).
- If a file is deleted (or in the Trash), the book stays in the list and cannot be opened; remove it from the list yourself.
- `node bookmarks-cli.js status` counts the books, those with a bookmark, with the file missing and relinkable. `backfill` creates the bookmarks of the books that have none, `relink` updates the paths of the books whose file moved. Both only report unless you add `--apply`.

**Details from identifiers (ISBN, DOI).** File names are often not titles, so details are also looked up by identifier, which is more reliable than a title search:

- **What is read from the file** (local books only, never through the hub): for a PDF, the document metadata (Info dictionary, XMP) and the text of the first 8 and the last 2 pages (10 pages at most; the ISBN and DOI of a book are usually on its copyright page); for an epub, the OPF `dc:identifier`/`dc:source` and the first 3 documents of the reading order; for djvu, nothing. Plus the file name. ISBNs are accepted only with a valid check digit (ISBN-13 must start with 978 or 979; an ISBN-10 without hyphens needs the word "ISBN" before it); DOIs are `10.xxxx/...`, cleaned of `doi:`, URL prefixes, trailing punctuation and `.pdf`. Results are ranked: metadata, file name, first pages, last pages (their DOIs are mostly references: at most 3 are returned, and the background lookup never uses them). The file is read in a child process (`identify_worker.js`) with limits of 50 MB, 10 s and 384 MB of memory, no network access and no logging of contents; a damaged file only gives "could not be read".
- **Edit details** shows what was found ("Found in the file: DOI ..., ISBN ...") with a **Use** button for each one. If the title search finds nothing, the first identifier is used by itself. You can also type or paste an ISBN or a DOI in the Title field: it is then looked up as such. The result is listed like the others (labelled Crossref, Open Library, Google Books or doi.org) and you choose whether to use it. The existing title search is unchanged.
- **Background lookup of new books** tries the identifiers (DOI, then ISBN) from the file name, the metadata and the first pages, then the title as before. An identifier match is accepted without comparing titles; a title-only match still needs a similarity of 0.9. The title of the book is left as you have it (the real title is used only to find the cover).
- **What is sent out**: only the ISBN or the DOI (or, for the title search, the title), never anything from the file. ISBN: Open Library, then Google Books. DOI: Crossref (`api.crossref.org`, User-Agent `library-vr (identifier lookup)`, no e-mail address), then `doi.org` content negotiation. Timeout 15 s; a failure is "no match".
- **New fields** (saved only by an identifier match, or kept if already present): `doi`, `year`, `publisher`, `journal`. They are public bibliographic data; the list shows nothing new because of them.
- `node live_check_lookup.js` is a manual check of Crossref and Open Library (not part of the tests).

The routes behind this (`POST /?mode=pick`, `POST /?mode=add`, `POST /?mode=identify` with `{path}` or `{_id}`, `POST /?mode=lookup` with `{isbn}` or `{doi}`) accept only same-origin requests with the header `X-Library-Upload: 1`, and answer 404 on a hub. `identify` answers only for books that are in the database. `LIBRARY_PICK_STUB='["/path/a.pdf"]'` replaces the file chooser (tests), `LIBRARY_NO_ENRICH=1` skips the background lookups, `LIBRARY_LOOKUP_STUB='{"<part of a url>": <body>}'` answers the identifier lookups without network (tests).

## Pages

| Page | What it is |
|---|---|
| `list.html` | the list and the editor (edit, remove, covers) |
| `index.html` | the 3D room (VR/AR). The page offers "ENTER AR" |
| `viewer.html?file=<id>` | the reader (PDF, epub, djvu) with table of contents, bookmarks and notes |
| `hosts.html` | on a hub: the list of connected hosts |

In the 3D room the right laser selects. In "Open" mode the trigger on a book opens it in the reader. If a reader page is open for the same visitor (a tablet, for example), the book opens there, not in the headset. The left-hand toolbox (Y button shows or hides it) has Open/Select mode, Select all, Clear, the section headers tools, Undo move, the room anchor, "Align to the room" and, for the owner, "Guests can edit".

- **Moving**: squeeze the right grip on a book to carry it. If it is part of a selection (Select mode, or Select all), the whole selection is carried. The right thumbstick pushes or pulls what you carry.
- **Turning and height**: push either thumbstick sideways to turn 45°, or pull the right one back to turn around. The left thumbstick takes you up (forward) and down (back), up to 4 m above the floor, also while you carry books, so you can stack them higher. Teleporting, or A / X, brings you back to the floor.
- **Saving**: the toolbox says **Saving… n** while moves are on their way to the database, and **All saved** once the host has confirmed every one. Through a hub each move is confirmed by the host; a refused one is sent again (waiting longer each time, for about 4 minutes), and one without an answer after a minute is compared with what the host has and sent again if needed. Do not leave while "Saving" is shown: the page warns if you close it, and leaving AR shows a message on the page until all is saved. "n not saved" means some moves were given up: move those books again.
- **Layout history**: the host keeps snapshots of where every book and section header is (the last 20; one is taken before a batch of moves that comes after a 2-minute pause, and at least every 10 minutes while moving). To put a lost or spoiled arrangement back, on the machine that holds the library: `node layouts-cli.js list`, then `node layouts-cli.js restore <n>` (it only counts) and `node layouts-cli.js restore <n> --apply`, then reload the room. The current layout is stored first, so a restore can be undone the same way; `node layouts-cli.js save` stores one by hand.
- **Undo move**: puts the last carried book or group back where it was, and saves it again. It keeps the last 30 moves for as long as the page is open (a reload clears it). A squeeze that moved nothing is not recorded.
- **Room anchor**: a WebXR session starts its coordinates wherever the headset is, so without an anchor the library is placed relative to where you started (or last recentered). Put the library where you want it and press **Anchor here**: the headset keeps a persistent anchor (Meta Quest Browser) and the page remembers it. In later sessions in the same room the library comes back to the same place; the status line in the toolbox says "anchored", "looking for the room" or "not in this room". **Re-anchor** (press twice) replaces it. The saved positions of the books are not changed by anchoring, and A / X still brings you back after teleporting. The anchor is kept per browser and per page address.

## Sharing the library: hub, host and tokens

```
  visitor (browser, headset, tablet) ──https──▶ hub ◀──websocket, dialed out── host (your laptop, with the books)
```

- The **host** is a normal library server started with `HUB_URL`. It opens an outgoing websocket to the hub, so it needs no open port. It authenticates with an ed25519 key (`~/.library/host-key.json`, created on first run, never shared). The key is the host's identity on the hub: if the file exists but cannot be read, the host does not replace it (that would change the host id and break every invitation link) and stays off the hub until the file is fixed or deleted; the local library keeps working.
- The **hub** (`HUB=1`) keeps one connection per host and relays requests. Hub URLs are `/h/<hostId>/...`. The host id is shown in the host's log and in the links the token tool prints.
- The **host decides everything**: it checks every request against its tokens. The hub holds no secrets and cannot give access by itself.

### Start a host

```
HUB_URL=https://library.example.org HOST_NAME="My laptop" PORT=8091 HOST=127.0.0.1 NO_HTTPS=1 NO_BROWSER=1 node app.js
```

The host is available only while this process runs and the computer is awake. For a permanent setup, run it as a service (launchd on macOS).

### Tokens (invitations)

Tokens are created on the host with `tokens-cli.js`. The token is shown once and only its hash is stored.

```
node tokens-cli.js create --label guest --all --days 30
node tokens-cli.js create --label me --all --days 365 --owner
node tokens-cli.js list
node tokens-cli.js revoke <label-or-id>
node tokens-cli.js set <label-or-id> --write | --no-write | --owner | --no-owner
```

| Option | Meaning |
|---|---|
| `--all` or `--books id,id` | scope: the whole library or a list of books |
| `--days N` | expiry |
| `--write` | the holder can also bookmark, take notes, move books and edit section headers |
| `--owner` | owner (implies `--write`): can switch "Guests can edit" |
| `--private` | the visitor does not appear to others in the room (still sees them) |
| `--label` | name shown to the others in the room (up to 24 characters) |

`create` prints a link like `https://<hub>/h/<hostId>/list.html#t=<token>`. The token travels in the URL fragment, which the browser never sends to a server. The page keeps it for that host and trades it for a short-lived HttpOnly cookie. Replace `list.html` by `index.html` (3D room) or `viewer.html` (reader) as needed.

What a token can do:

- **Read** (all tokens): the list, covers, book files, section headers, book information.
- **Write** (`--write` or the room's guest switch): bookmarks, notes, moving books and sections in the 3D room, adding, renaming and deleting section headers. These changes are saved in the host's database and shown to everyone in the room live.
- **Never through the hub**, with any token: adding, editing or removing books, and any other database change.

**Guests can edit**: the owner has a switch in the toolbox (on by default). While it is on, every visitor can move books and edit sections in the room, even with a read-only token. The setting is stored on the host and applies immediately.

## The 3D room with other people

- **Presence**: the other visitors appear as floating goggles with a name label (the token's label) and small hand markers. Positions are sent about 15 times a second and smoothed. You never see your own avatar. A visitor with a `--private` token is not shown.
- **Shared changes**: with write access, moving a book shows live for the others while it is carried, and the final position is saved on the host when it is released. If two writers move the same thing, the last one wins. The hub accepts at most 200 move messages a second from a visitor and closes the connection of one that keeps sending more, so the room sends live positions for at most 8 carried objects (the others jump to their place on release) and the final positions at about 65 a second; carrying the whole library takes a few seconds to save. Final positions that cannot be sent (connection down) wait and are sent after the reconnection.
- **Same physical room**: each headset starts its own coordinate system, so two people in the same real room would not see each other where they really are. Use **Align to the room** (it opens when you enter AR, from the toolbox, or by clicking the right thumbstick): touch landmark A with the right controller and pull the trigger, then landmark B. Both people use the same two real spots, A first. A becomes the origin and A→B the +X axis. Use points 2 m or more apart: a short distance turns a small error into a big rotation. After calibration a pole stands at A and one at B, so you can compare them with the other person. The alignment lasts for the page session.
- **Testing alone**: `tools/bot.js` is a fake visitor (needs Node 22+; run it from a computer, it is not served to browsers). It walks in the room and, with a writer token and `--move-books N`, nudges books and always puts them back. In the room it is named after its token's label.

```
node tools/bot.js --hub https://library.example.org --host <hostId> --token <token> --circle 0,-2,1.5
```

## Setting up a hub

The hub is this same code started with `HUB=1`. Typical setup on a Linux server: Node.js 20+, a MongoDB (only used for local state), a systemd service and a reverse proxy with TLS.

```
HUB=1 HOST=127.0.0.1 PORT=8888 NO_HTTPS=1 NO_BROWSER=1 HUB_TRUST_PROXY=1 \
  HUB_PUBLIC_URL=https://library.example.org MONGO_URL=mongodb://127.0.0.1:27018 node app.js
```

The reverse proxy (Apache, nginx, Caddy) must pass websockets for `/_host` and `/h/<hostId>/_events`, keep the `Host` header, and set `X-Forwarded-Proto`. The hub checks that the `Origin` of the visitor websocket equals its own host.

Update the hub by copying the code (without `node_modules`, certificates and personal data) and restarting the service. The hub serves its own copy of the client files (the 3D room, the list, the reader), so a change to them reaches visitors only once the hub is updated; updating the host is not enough. `git archive HEAD` gives a clean copy of the committed files. Restart the service whenever `library.js` changes (its list of files that may be served is read at start), and run `npm install` there if `package.json` changed.

## Tests

`node:test` suites, run one file at a time and always with a separate test database, never the real one:

```
MONGO_DB_NAME=library_test_tmp node --test tokens.spec.js
MONGO_DB_NAME=library_test_tmp node --test relay.spec.js
node --test align.spec.js
MONGO_DB_NAME=library_test_tmp node --test layouts.spec.js
MONGO_DB_NAME=library_test_tmp node --test host.spec.js
MONGO_DB_NAME=library_test_tmp node --test bookmarks.spec.js
node --test identifiers.spec.js
MONGO_DB_NAME=library_test_tmp node --test identify.spec.js
```

They cover the relay protocol, tokens, the write paths, presence, shared changes, the owner switch, the alignment maths and the layout history. The 3D interaction (controllers, the toolbox, the markers) can only be checked in a headset or with the Immersive Web Emulator.

## Files

Each file's first line says whether it is server-side or client-side code.

- Server: `app.js` (entry), `server.js`, `library.js` (HTTP routes and the list of files that may be served), `db.js`, `book_info.js`, `notes.js`, `sections.js`, `covers.js`, `bookmarks.js`, `relink.js`, `add_books.js`, `identifiers.js`, `identify.js` (with `identify_worker.js`), `lookup.js`, `bookmarks-cli.js`, `layouts.js`, `layouts-cli.js`, `hub.js`, `host.js`, `tokens.js`, `tokens-cli.js`.
- Client: `list.*`, `viewer.*`, `index.*`, `books_vr.js`, `room.js`, `panel.js`, `toolbox.js`, `keyboard_vr.js`, `selection.js`, `sections_vr.js`, `presence_vr.js`, `align_vr.js`, `undo.js`, `anchor_vr.js`, `hosts.js`, `hosts.html`, `hosts_page.js` and the vendored viewers `viewer-pdf/`, `viewer-epub/`, `viewer-djvu/`.
- A new client file must be added to the allowlist in `library.js`, and, for the desktop app, to `FILES` in `library-desktop/scripts/prepare-library.js`.

The design notes are in `docs/6.plan_book-hosts.md` (outside this repository, next to it).

## Security

- Do not publish tokens or the host key. A link with `#t=...` gives access to the library until it expires or is revoked.
- Any holder of a link can use it from any device. Keep scopes and expiry short for guests, and revoke with `tokens-cli.js revoke`.
- While "Guests can edit" is on, a leaked guest link allows moving books and editing section headers.
- The hub passes only a fixed list of operations. It does not relay changes to the book list, and it serves only the client files in the allowlist.
