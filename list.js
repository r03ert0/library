// list.js
// client-side code

let books = [];
let sortOrder = "added";
let filter = "";
let pageEl;
let countEl;
let listEl;
let findEl;
let sortEls = {};

const CLOTHS = ["#1f5a60", "#70303a", "#8f6620", "#3b475a", "#44602f", "#593a5c", "#1f3f73"];

// Create an element with text content (never parsed as HTML) and attributes
const _el = (tag, text, attrs = {}) => {
    const el = document.createElement(tag);
    if (text !== undefined) {
        el.textContent = text;
    }
    for (const [key, value] of Object.entries(attrs)) {
        if (value !== undefined && value !== null) {
            el.setAttribute(key, value);
        }
    }

    return el;
};

const _button = (text, className, fn) => {
    const button = _el("button", text, { type: "button", class: className });
    button.addEventListener("click", fn);

    return button;
};

const _authorsText = (authors) => {
    if (!authors) {
        return "";
    }

    return (typeof authors === "object") ? authors.join(", ") : authors;
};

// Lower-case and strip accents, one output character per input character, so
// that positions in the folded text are positions in the original
const _fold = (text) => Array.from(text, (c) => c.normalize("NFD")[0].toLowerCase()).join("");

const _terms = (text) => _fold(text).split(/\s+/)
    .filter(Boolean);

// the key that names a book in this browser (open windows, hand-off to the reader)
const _key = (book) => (Hosts.isHub ? `${Hosts.hostId}:${book._id}` : (book.path || book.url));

const _format = (book) => {
    if (book.format || book.ext) {
        return { pdf: "PDF", djvu: "DjVu", epub: "EPUB" }[String(book.format || book.ext).toLowerCase()] || "";
    }
    const source = (book.path || book.url || "").split(/[?#]/)[0];
    const ext = source.includes(".") ? source.split(".").pop().toLowerCase() : "";

    return { pdf: "PDF", djvu: "DjVu", epub: "EPUB" }[ext] || "";
};

const _surname = (authors) => {
    const first = _authorsText(authors).split(",")[0].trim();

    return first.split(/\s+/).pop() || "";
};

// What to call a book: its title, or else the name of its file
const _name = (book) => {
    if (book.title) {
        return book.title;
    }
    const source = (book.path || book.url || "").split(/[?#]/)[0];

    let file = source.split("/").pop();
    try {
        file = decodeURIComponent(file);
    } catch (err) {
        // not percent-encoded after all: keep the name as it is
    }

    return file.replace(/\.[a-z0-9]+$/i, "") || "Untitled";
};

// The year of the edition: from the details, or else from a file name that starts with it ("2024Author;Title.pdf")
const _year = (book) => {
    const known = Number(book.year) || Number(String(book.publishedDate || "").slice(0, 4));
    if (known >= 1000 && known <= 2999) {
        return known;
    }
    const file = (book.path || book.url || "").split(/[?#]/)[0].split("/").pop();
    const m = /^(1[4-9]\d\d|20\d\d)(?!\d)/.exec(file);

    return m ? Number(m[1]) : 0;
};

// When a book was added (the server sends it, from the creation time of the book's database record)
const _addedAt = (book) => Date.parse(book.added || "") || 0;

const _pages = (count) => `${count} ${count === 1 ? "page" : "pages"}`;

const _compare = (a, b) => a.localeCompare(b, undefined, { sensitivity: "base", numeric: true });

const _matches = (book, terms) => {
    const haystack = _fold(`${book.title || ""} ${_authorsText(book.authors)}`);

    return terms.every((term) => haystack.includes(term));
};

// Text with the matched terms wrapped in <mark>, built from DOM nodes only
const _highlight = (text, terms) => {
    const fragment = document.createDocumentFragment();
    const folded = _fold(text);
    const ranges = [];
    if (folded.length === text.length) {
        for (const term of terms) {
            let from = folded.indexOf(term);
            while (from > -1) {
                ranges.push([from, from + term.length]);
                from = folded.indexOf(term, from + term.length);
            }
        }
    }
    ranges.sort((a, b) => a[0] - b[0]);
    const merged = [];
    for (const range of ranges) {
        const last = merged[merged.length - 1];
        if (last && range[0] <= last[1]) {
            last[1] = Math.max(last[1], range[1]);
        } else {
            merged.push([...range]);
        }
    }
    let at = 0;
    for (const [start, end] of merged) {
        fragment.append(text.slice(at, start), _el("mark", text.slice(start, end), { class: "match" }));
        at = end;
    }
    fragment.append(text.slice(at));

    return fragment;
};

/**
 * Covers: Google Books thumbnail when there is one, otherwise a bookcloth
 * cover coloured from the title
 */
const _cloth = (title) => {
    let hash = 5381;
    for (const c of _fold(title || "")) {
        hash = ((hash * 33) ^ c.codePointAt(0)) >>> 0;
    }

    return CLOTHS[hash % CLOTHS.length];
};

const _clothCover = (title) => {
    const el = _el("div", undefined, { class: "cover cover--cloth", "aria-hidden": "true" });
    el.style.setProperty("--cloth", _cloth(title));
    const initial = Array.from((title || "?").trim())[0] || "?";
    el.appendChild(_el("span", initial.toUpperCase(), { class: "cover__initial" }));

    return el;
};

// the cached cover when there is one, otherwise the Google Books thumbnail
const _coverSrc = (book) => {
    if (Hosts.isHub) {
        return book._id ? Hosts.urls.cover(book._id) : null;
    }
    if (book.cover && (book.path || book.url)) {
        const key = book.path ? `path=${escape(book.path)}` : `url=${escape(book.url)}`;

        return `${location.pathname}?mode=cover&${key}`;
    }

    return book.thumbnail ? book.thumbnail.replace("http:", "https:") : null;
};

const _cover = (book) => {
    const src = _coverSrc(book);
    if (!src) {
        return _clothCover(book.title);
    }
    const el = _el("div", undefined, { class: "cover", "aria-hidden": "true" });
    const img = _el("img", undefined, {
        class: "cover__image",
        alt: "",
        loading: "lazy",
        src
    });
    // offline, or a dead link: fall back to the cloth cover
    img.addEventListener("error", () => {
        // on a host, the thumbnail is the second choice
        if (Hosts.isHub && book.thumbnail && img.src !== book.thumbnail.replace("http:", "https:")) {
            img.src = book.thumbnail.replace("http:", "https:");

            return;
        }
        el.replaceWith(_clothCover(book.title));
    });
    el.appendChild(img);

    return el;
};

/**
 * Dialogs (native <dialog>, so nothing blocks the page and keyboard focus stays inside)
 */
const _openDialog = ({ wide = false } = {}) => {
    const dialog = _el("dialog", undefined, { class: wide ? "dialog dialog--wide" : "dialog" });
    const body = _el("div", undefined, { class: "dialog__body" });
    dialog.appendChild(body);
    dialog.addEventListener("close", () => { dialog.remove(); });
    document.body.appendChild(dialog);
    dialog.showModal();

    return { dialog, body };
};

const _field = (label, value = "", attrs = {}) => {
    const wrapper = _el("label", undefined, { class: "field" });
    const input = _el("input", undefined, { class: "field__input", type: "text", ...attrs });
    input.value = value;
    wrapper.append(_el("span", label, { class: "field__label" }), input);

    return { wrapper, input };
};

/**
 * A short message at the bottom of the page (role="status")
 */
let _statusEl;
let _statusTimer;
const _say = (message, ms = 6000) => {
    if (!_statusEl) {
        _statusEl = _el("p", "", { class: "status", role: "status" });
        document.body.appendChild(_statusEl);
    }
    _statusEl.textContent = message;
    _statusEl.classList.add("status--on");
    clearTimeout(_statusTimer);
    _statusTimer = setTimeout(() => { _statusEl.classList.remove("status--on"); }, ms);
};

/**
 * Books open in their own window. The reader is told what the list already knows
 * (title, authors, whether there is a cover) through localStorage, so it can show
 * the book at once, and the window is named after the book so that it is opened once.
 */
const openHostBook = async(book) => {
    if (!book._id) {
        return;
    }
    // find out now if the host will give the file, rather than in an empty window
    try {
        const probe = await Hosts.apiFetch(`api/book/${encodeURIComponent(book._id)}/file`, { headers: { Range: "bytes=0-0" } });
        if (!probe.ok) {
            const [title, text] = Hosts.explain(probe.status);
            _say(`“${_name(book)}”: ${title}. ${text}`);

            return;
        }
    } catch(err) {
        _say("The library did not answer. Check your connection and try again.");

        return;
    }
    const key = _key(book);
    try {
        localStorage.setItem(`book:${key}`, JSON.stringify({
            title: book.title || "",
            authors: _authorsText(book.authors),
            cover: true,
            t: Date.now()
        }));
    } catch(err) {
        // the reader will take the title from the record instead
    }
    window.open(Hosts.urls.viewer(book._id), `book-${key}`);
};

const openBook = async(book) => {
    if (Hosts.isHub) {
        return openHostBook(book);
    }
    const { path, url } = book;
    const key = path || url;
    if (!key) {
        return;
    }
    const param = path ? `path=${encodeURIComponent(path)}` : `url=${encodeURIComponent(url)}`;

    // find out now if the file cannot be read (an unplugged drive), rather than in an empty window
    try {
        const probe = await fetch(`/?mode=read&${path ? `path=${escape(path)}` : `url=${escape(url)}`}`, { headers: { Range: "bytes=0-0" } });
        if (probe.status === 404) {
            _say(path
                ? `“${_name(book)}” cannot be read. If your books are on an external drive, connect it and try again.`
                : `“${_name(book)}” cannot be downloaded. Check your internet connection and the address.`);

            return;
        }
    } catch(err) {
        _say("The library server did not answer. Restart the app and try again.");

        return;
    }

    try {
        localStorage.setItem(`book:${key}`, JSON.stringify({
            title: book.title || "",
            authors: _authorsText(book.authors),
            cover: Boolean(book.cover),
            t: Date.now()
        }));
    } catch(err) {
        // the reader will take the title from the record instead
    }
    window.open(`/viewer.html?${param}`, `book-${key}`);
};

/**
 * Which books are open in a window: the readers announce themselves on a channel
 */
const openKeys = new Set();
const _watchReaders = () => {
    if (typeof BroadcastChannel === "undefined") {
        return;
    }
    const channel = new BroadcastChannel("library-readers");
    channel.addEventListener("message", ({ data }) => {
        if (!data || typeof data.key !== "string") {
            return;
        }
        const before = openKeys.size;
        if (data.type === "open") {
            openKeys.add(data.key);
        } else if (data.type === "closed") {
            openKeys.delete(data.key);
        }
        if (openKeys.size !== before && typeof render === "function") {
            render();
        }
    });
    channel.postMessage({ type: "hello" });
};

// the status of the last failed load, to tell the visitor what to do
let loadStatus = 0;

const queryAllBooks = async() => {
    loadStatus = 0;
    if (Hosts.isHub) {
        const res = await Hosts.apiFetch("api/books");
        if (!res.ok) {
            loadStatus = res.status;
            throw new Error(`The server answered ${res.status}`);
        }
        const result = await res.json();
        books = Array.isArray(result) ? result : (result.body || []);

        return books;
    }
    const url = location.protocol + "//" + location.host + location.pathname + "?books=true";
    const res = await fetch(url);
    if (!res.ok) {
        throw new Error(`The server answered ${res.status}`);
    }
    const result = await res.json();
    books = result.body;

    return books;
};

const reload = async() => {
    try {
        await queryAllBooks();
        render();
    } catch (err) {
        console.error(err);
        renderLoadError();
    }
};

/**
 * Remove a book (the record only: the file is left where it is)
 */
const removeBook = (book) => {
    const { dialog, body } = _openDialog();
    const name = _name(book);
    const error = _el("p", undefined, { class: "dialog__error", role: "alert" });
    const remove = _button("Remove book", "btn btn--danger", async() => {
        remove.disabled = true;
        try {
            const res = await fetch(location.protocol + "//" + location.host + location.pathname + "?mode=remove", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(book.path ? { path: book.path } : { url: book.url })
            });
            if (!res.ok) {
                throw new Error(`The server answered ${res.status}`);
            }
            dialog.close();
            await reload();
        } catch (err) {
            error.textContent = `The book was not removed: ${err.message}.`;
            remove.disabled = false;
        }
    });
    body.append(
        _el("h2", `Remove “${name}”?`, { class: "dialog__title" }),
        _el("p", "This removes the book from the library. The file itself stays where it is.", { class: "dialog__text" }),
        error,
        _el("div", undefined, { class: "dialog__footer" })
    );
    const keep = _button("Keep book", "btn", () => { dialog.close(); });
    body.lastChild.append(keep, remove);
    // the safe choice has focus, so an accidental Enter keeps the book
    keep.focus();
};

/**
 * Edit a book's details by looking it up in Google Books and Open Library
 */

/**
 * File names often hold more than the title ("2020Jablonka-Lamb;Inheritance Systems...;Cambridge Elements;Book").
 * For the search, keep the longest of the ";"-separated parts, and drop a leading year.
 */
const _searchTitle = (text) => {
    const parts = text.split(";").map((p) => p.trim()).filter(Boolean);
    const words = (p) => p.split(/\s+/).length;
    const best = parts.length > 1 ? parts.reduce((a, b) => (words(b) > words(a) ? b : a)) : text;

    return best.replace(/^\(?\d{4}\)?[\s._-]+/, "").trim();
};

/**
 * Search Google Books. Never throws: a failure comes back as `problem`.
 */
const _searchGoogleBooks = async(terms) => {
    try {
        const res = await fetch(`https://www.googleapis.com/books/v1/volumes?maxResults=40&q=${encodeURIComponent(terms.join(" "))}`);
        if (!res.ok) {
            return { items: [], problem: res.status === 429
                ? "Google Books has reached its daily limit for searches."
                : `Google Books refused the search (error ${res.status}).` };
        }
        const json = await res.json();
        const items = ((json && json.items) || []).map((item) => ({ ...item, source: "Google Books" }));

        return { items, problem: "" };
    } catch (err) {
        return { items: [], problem: "Google Books could not be reached." };
    }
};

/**
 * How close a found title is to the searched one, from 0 to 1: the shared words over the words of the longer of the
 * two, articles left out. A subtitle does not count against a match (the part before ":" is compared too).
 */
const _titleCloseness = (wanted, title) => {
    const words = (text) => new Set(String(text || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "")
        .split(/[^\p{L}\p{N}]+/u).filter((w) => w && !["the", "a", "an", "le", "la", "les", "el", "der", "die", "das"].includes(w)));
    const want = words(wanted);
    if (!want.size) {
        return 0;
    }
    const score = (text) => {
        const have = words(text);
        let shared = 0;
        for (const w of want) {
            if (have.has(w)) {
                shared++;
            }
        }

        return have.size ? shared / Math.max(want.size, have.size) : 0;
    };

    return Math.max(score(title), score(String(title || "").split(":")[0]));
};

/**
 * Search Open Library (openlibrary.org) and give the matches the same shape as Google Books volumes.
 */
const _searchOpenLibrary = async(title, authors) => {
    if (!title && !authors) {
        return { items: [], problem: "" };
    }
    const base = { limit: "20", fields: "key,title,author_name,cover_i,number_of_pages_median,isbn,first_publish_year" };
    const ask = async(extra) => {
        const res = await fetch(`https://openlibrary.org/search.json?${new URLSearchParams({ ...base, ...extra })}`);
        if (!res.ok) {
            throw new Error(`Open Library refused the search (error ${res.status}).`);
        }
        const json = await res.json();

        return (json && json.docs) || [];
    };
    try {
        const strict = {};
        if (title) {
            strict.title = title;
        }
        if (authors) {
            strict.author = authors;
        }
        // the title field is strict (a subtitle Open Library does not have gives nothing), the general search is not:
        // both are asked at once, because Open Library can take several seconds per answer
        const [strictDocs, looseDocs] = await Promise.all([
            ask(strict),
            ask({ q: [title, authors].filter(Boolean).join(" ") }).catch(() => [])
        ]);
        // both lists together, the closest titles first (Open Library's own order puts word matches like
        // "Abstracts of ... Brain ..." before "Brain Abstracted")
        const seen = new Set();
        const docs = [...strictDocs, ...looseDocs]
            .filter((d) => d.title && !seen.has(d.key) && seen.add(d.key))
            .map((d, i) => ({ d, i, closeness: title ? _titleCloseness(title, d.title) : 0 }))
            .sort((a, b) => b.closeness - a.closeness || a.i - b.i)
            .slice(0, 20)
            .map((x) => x.d);
        const items = docs.filter((d) => d.title).map((d) => {
            const isbn = (d.isbn || []).find((x) => x.length === 13) || (d.isbn || []).find((x) => x.length === 10);
            const volumeInfo = { title: d.title, authors: d.author_name || [] };
            if (d.number_of_pages_median) {
                volumeInfo.pageCount = d.number_of_pages_median;
            }
            if (isbn) {
                volumeInfo.industryIdentifiers = [{ type: isbn.length === 13 ? "ISBN_13" : "ISBN_10", identifier: isbn }];
            }
            if (d.cover_i) {
                volumeInfo.imageLinks = { thumbnail: `https://covers.openlibrary.org/b/id/${d.cover_i}-M.jpg` };
            }

            return { volumeInfo, source: "Open Library", year: d.first_publish_year };
        });

        return { items, problem: "" };
    } catch (err) {
        return { items: [], problem: err.message.startsWith("Open Library refused") ? err.message : "Open Library could not be reached." };
    }
};

/**
 * Is the whole text one ISBN or one DOI? A small copy of `detect` in identifiers.js (server side), kept
 * here on purpose so that the page needs no module: keep the two in step.
 * @returns {{kind: "isbn"|"doi", value: string}|null} ISBN as ISBN-13
 */
const _detectIdentifier = (text) => {
    let s = String(text || "").trim();
    if (!s || s.length > 300) {
        return null;
    }
    const digits = s.replace(/^(?:urn:)?isbn(?:[-\s]?1[03])?\s*[:#]?\s*/i, "");
    if (/^[\d\-‐-―−\sXx]+$/.test(digits)) {
        const d = digits.replace(/[^\dXx]/g, "").toUpperCase();
        if (d.length === 13 && /^97[89]\d{12}$/.test(d)
            && (10 - (Array.from(d.slice(0, 12), (c, i) => Number(c) * (i % 2 ? 3 : 1)).reduce((a, b) => a + b, 0) % 10)) % 10 === Number(d[12])) {
            return { kind: "isbn", value: d };
        }
        if (d.length === 10 && /^\d{9}[\dX]$/.test(d)
            && Array.from(d, (c, i) => (10 - i) * (c === "X" ? 10 : Number(c))).reduce((a, b) => a + b, 0) % 11 === 0) {
            const base = `978${d.slice(0, 9)}`;
            const sum = Array.from(base, (c, i) => Number(c) * (i % 2 ? 3 : 1)).reduce((a, b) => a + b, 0);

            return { kind: "isbn", value: base + String((10 - (sum % 10)) % 10) };
        }
    }
    s = s.replace(/^(?:https?:\/\/(?:dx\.)?doi\.org\/|doi:?\s*)/i, "").replace(/%2f/gi, "/");
    if (/^10\.\d{4,9}\/\S+$/.test(s)) {
        const doi = s.replace(/[.,;:!?'"]+$/, "").toLowerCase();

        return /^10\.\d{4,9}\/.*[0-9a-z]/.test(doi) ? { kind: "doi", value: doi } : null;
    }

    return null;
};

// the order of the places where the server found an identifier, and how to say it
const _WHERE = { metadata: "in the file's metadata", filename: "in the file name", "first-pages": "on the first pages", "last-pages": "on the last pages, possibly a reference" };

const _idLabel = (kind, value) => (kind === "doi" ? `DOI ${value}` : `ISBN ${value}`);

// A lookup result (lookup.js) in the shape of a search result, so that it is listed and saved like the others
const _matchItem = (m, kind, value) => {
    const volumeInfo = { title: m.title, authors: m.authors || [], pageCount: m.pageCount, industryIdentifiers: m.industryIdentifiers, dimensions: m.dimensions };
    if (m.thumbnail) {
        volumeInfo.imageLinks = { thumbnail: m.thumbnail };
    }
    const where = [m.journal, m.volume ? `${m.volume}${m.issue ? `(${m.issue})` : ""}` : "", m.page ? `p. ${m.page}` : "", m.publisher, m.year].filter(Boolean)
        .join(", ");

    return {
        volumeInfo,
        fromId: true,
        note: `${m.source}, by ${_idLabel(kind, value)}`,
        details: where ? [where] : [],
        extra: { doi: m.doi, year: m.year, publisher: m.publisher, journal: m.journal }
    };
};

const _volumeResult = (item, index) => {
    const info = item.volumeInfo;
    const li = _el("li", undefined, { class: "result" });
    const label = _el("label", undefined, { class: "result__label" });
    const radio = _el("input", undefined, { type: "radio", name: "match", value: `${index}` });
    const cover = info.imageLinks && info.imageLinks.thumbnail
        ? _cover({ thumbnail: info.imageLinks.thumbnail, title: info.title })
        : _clothCover(info.title);
    const text = _el("div");
    text.append(
        _el("p", info.title || "Untitled", { class: "result__title" }),
        _el("p", _authorsText(info.authors) || "No authors listed", { class: "result__detail" })
    );
    if (info.pageCount) {
        text.append(_el("p", _pages(info.pageCount), { class: "result__detail" }));
    }
    for (const line of item.details || []) {
        text.append(_el("p", line, { class: "result__detail" }));
    }
    if (item.note || item.source) {
        text.append(_el("p", item.note || (item.year ? `${item.source}, first published ${item.year}` : item.source), { class: "result__detail" }));
    }
    label.append(radio, cover, text);
    li.appendChild(label);

    return li;
};

const updateBook = ({ title, authors, path, url, position, rotation }) => {
    const { dialog, body } = _openDialog({ wide: true });
    const authorsText = _authorsText(authors);
    const titleField = _field("Title", title || "", { placeholder: "A title, an ISBN or a DOI" });
    const authorsField = _field("Authors", authorsText);
    const results = _el("ul", undefined, { class: "results" });
    const status = _el("p", undefined, { class: "dialog__text", role: "status", "aria-live": "polite" });
    const error = _el("p", undefined, { class: "dialog__error", role: "alert" });
    const idsBox = _el("div", undefined, { class: "idfound", "aria-live": "polite" });
    const useMatch = _button("Use selected match", "btn btn--primary", async() => {});
    useMatch.disabled = true;
    let items = [];
    let foundIds = [];

    const render = () => {
        results.replaceChildren();
        items.forEach((item, i) => { results.appendChild(_volumeResult(item, i)); });
        results.hidden = !items.length;
        useMatch.disabled = !items.length;
        const first = results.querySelector("input");
        if (first) {
            first.checked = true;
        }
    };

    // Details of one ISBN or DOI (through the server: Crossref, Open Library, Google Books). The match goes first in the list.
    const lookupBy = async(kind, value) => {
        error.textContent = "";
        status.textContent = `Looking up ${_idLabel(kind, value)}…`;
        let answer;
        try {
            answer = await _postAdd("lookup", { [kind]: value });
        } catch (err) {
            status.textContent = "";
            error.textContent = `The lookup failed: ${err.message}.`;

            return 0;
        }
        if (!answer.match) {
            status.textContent = "";
            error.textContent = kind === "doi"
                ? `Crossref and doi.org have no record of ${_idLabel(kind, value)}.`
                : `Open Library and Google Books have no record of ${_idLabel(kind, value)}.`;

            return 0;
        }
        items = [_matchItem(answer.match, kind, value), ...items.filter((i) => !i.fromId)];
        render();
        status.textContent = `Found by ${_idLabel(kind, value)} in ${answer.match.source}. Check it, then use it.`;

        return 1;
    };

    let searchId = 0; // a newer search replaces the results of an older one that is still waiting
    const search = async() => {
        const mine = ++searchId;
        items = items.filter((i) => i.fromId);
        render();
        error.textContent = "";
        const typed = titleField.input.value.trim();
        // a pasted ISBN or DOI is looked up as such
        const pasted = _detectIdentifier(typed);
        if (pasted) {
            return lookupBy(pasted.kind, pasted.value);
        }
        status.textContent = "Searching Google Books and Open Library… (Open Library can take several seconds)";
        const terms = [];
        if (typed) {
            terms.push(`intitle:"${typed}"`);
        }
        if (authorsField.input.value.trim()) {
            terms.push(`inauthor:${authorsField.input.value.trim()}`);
        }
        if (!terms.length) {
            status.textContent = "Enter a title or an author to search, or paste an ISBN or a DOI.";

            return 0;
        }
        const run = async(titleText) => {
            const termsFor = [];
            if (titleText) {
                termsFor.push(`intitle:"${titleText}"`);
            }
            if (authorsField.input.value.trim()) {
                termsFor.push(`inauthor:${authorsField.input.value.trim()}`);
            }

            return Promise.all([_searchGoogleBooks(termsFor), _searchOpenLibrary(titleText, authorsField.input.value.trim())]);
        };
        // a file name often holds more than the title: search with the title part first, then with what was typed
        const cleaned = _searchTitle(typed);
        let used = cleaned || typed;
        let [google, openLibrary] = await run(used);
        if (!google.items.length && !openLibrary.items.length && used !== typed) {
            used = typed;
            [google, openLibrary] = await run(used);
        }
        if (mine !== searchId) {
            return 0;
        }
        const found = [...google.items, ...openLibrary.items];
        items = [...items, ...found];
        render();
        // a source that failed is reported, but the other one still gives its matches
        const problems = [google.problem, openLibrary.problem].filter(Boolean);
        if (!found.length) {
            status.textContent = "";
            const none = [];
            if (!google.problem) {
                none.push("No match in Google Books.");
            }
            if (!openLibrary.problem) {
                none.push("No match in Open Library.");
            }
            error.textContent = [...problems, ...none, "Change the title or authors and search again."].join(" ");

            return 0;
        }
        if (problems.length) {
            error.textContent = problems.join(" ");
        }
        status.textContent = `${found.length} matches (${google.items.length} Google Books, ${openLibrary.items.length} Open Library)${used === typed ? "" : `, searched for “${used}”`}. Pick the right edition.`;

        return found.length;
    };

    useMatch.addEventListener("click", async() => {
        const selected = results.querySelector("input:checked");
        if (!selected) {
            return;
        }
        const { volumeInfo, extra } = items[Number(selected.value)];
        const book = {
            path,
            url,
            title: volumeInfo.title,
            industryIdentifiers: volumeInfo.industryIdentifiers,
            authors: volumeInfo.authors,
            pageCount: volumeInfo.pageCount,
            dimensions: volumeInfo.dimensions,
            // keep the book's place in the VR room
            position,
            rotation
        };
        if (volumeInfo.imageLinks && volumeInfo.imageLinks.thumbnail) {
            book.thumbnail = volumeInfo.imageLinks.thumbnail;
        }
        // doi, year, publisher and journal come with matches found by an identifier
        for (const [key, value] of Object.entries(extra || {})) {
            if (value !== undefined && value !== null && value !== "") {
                book[key] = value;
            }
        }
        useMatch.disabled = true;
        try {
            const res = await fetch(location.protocol + "//" + location.host + location.pathname, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(book)
            });
            if (!res.ok) {
                throw new Error(`The server answered ${res.status}`);
            }
            dialog.close();
            await reload();
        } catch (err) {
            error.textContent = `The details were not saved: ${err.message}.`;
            useMatch.disabled = false;
        }
    });

    // The identifiers the server found in the file (local books only): each can be looked up with one click
    const showIds = (found) => {
        idsBox.replaceChildren();
        const order = Object.keys(_WHERE);
        foundIds = [
            ...(found.dois || []).map((value) => ({ kind: "doi", value })),
            ...(found.isbns || []).map((i) => ({ kind: "isbn", value: i.isbn13 }))
        ].map((x) => ({ ...x, where: (found.sources || {})[x.value] }))
            .sort((a, b) => order.indexOf(a.where) - order.indexOf(b.where));
        if (!foundIds.length) {
            if (found.problem) {
                idsBox.appendChild(_el("p", found.problem, { class: "dialog__text" }));
            }

            return;
        }
        idsBox.appendChild(_el("p", "Found in the file:", { class: "dialog__text" }));
        const list = _el("ul", undefined, { class: "idlist" });
        for (const id of foundIds) {
            const row = _el("li", undefined, { class: "idrow" });
            row.append(
                _el("span", _idLabel(id.kind, id.value), { class: "idrow__id" }),
                _el("span", _WHERE[id.where] || "", { class: "idrow__where" }),
                _button("Use", "btn", () => { lookupBy(id.kind, id.value); })
            );
            list.appendChild(row);
        }
        idsBox.appendChild(list);
    };

    const searchButton = _button("Search", "btn", search);
    const footer = _el("div", undefined, { class: "dialog__footer" });
    footer.append(_button("Cancel", "btn", () => { dialog.close(); }), useMatch);
    const fields = _el("div", undefined, { class: "fields" });
    fields.append(titleField.wrapper, authorsField.wrapper);
    body.append(
        _el("h2", "Edit details", { class: "dialog__title" }),
        _el("p", path || url, { class: "source" }),
        fields,
        searchButton,
        idsBox,
        status,
        error,
        results,
        footer
    );
    results.hidden = true;
    for (const input of [titleField.input, authorsField.input]) {
        input.addEventListener("keydown", (e) => {
            if (e.key === "Enter") {
                e.preventDefault();
                search();
            }
        });
    }
    // the title search and the reading of the file go on together; with no match by title, the first identifier is used
    const identified = path
        ? _postAdd("identify", { path }).then((found) => { showIds(found); })
            .catch(() => {})
        : Promise.resolve();
    const searched = (title || authorsText) ? search() : Promise.resolve(0);
    Promise.all([searched, identified]).then(([count]) => {
        if (!count && !items.length && foundIds.length) {
            lookupBy(foundIds[0].kind, foundIds[0].value);
        }
    });
    titleField.input.focus();
};

const importBook = () => {
    const { dialog, body } = _openDialog();
    const source = _field("File path or web address", "", { placeholder: "/Users/you/Documents/book.pdf" });
    const error = _el("p", undefined, { class: "dialog__error", role: "alert" });
    const submit = () => {
        const value = source.input.value.trim();
        if (!value) {
            error.textContent = "Enter the path of a file or a web address.";

            return;
        }
        dialog.close();
        const isUrl = /^https?:/i.test(value);
        updateBook(isUrl ? { title: "", authors: "", url: value } : { title: "", authors: "", path: value });
    };
    source.input.addEventListener("keydown", (e) => {
        if (e.key === "Enter") {
            e.preventDefault();
            submit();
        }
    });
    const footer = _el("div", undefined, { class: "dialog__footer" });
    footer.append(_button("Cancel", "btn", () => { dialog.close(); }), _button("Continue", "btn btn--primary", submit));
    body.append(
        _el("h2", "Import a book", { class: "dialog__title" }),
        _el("p", "Enter where the book is. Next you can pick its details from Google Books or Open Library.", { class: "dialog__text" }),
        source.wrapper,
        error,
        footer
    );
    source.input.focus();
};

/**
 * Invitations to this library through the hub (invitations.js): create, copy the link, delete
 */
const _copy = async(text, field) => {
    try {
        await navigator.clipboard.writeText(text);
        _say("Link copied.");
    } catch (err) {
        // no access to the clipboard: show the link, selected, to copy by hand
        field.value = text;
        field.hidden = false;
        field.select();
    }
};

const openInvitations = () => {
    const { dialog, body } = _openDialog({ wide: true });
    const info = _el("p", "Loading…", { class: "dialog__text" });
    const list = _el("ul", undefined, { class: "invites" });
    const name = _field("Name of the guest", "", { placeholder: "Ana", maxlength: "24" });
    const ownBox = _el("input", undefined, { type: "checkbox" });
    const own = _el("label", undefined, { class: "invites__own" });
    own.append(ownBox, _el("span", "For one of my own devices (can also write notes and change the room settings)"));
    const error = _el("p", undefined, { class: "dialog__error", role: "alert" });

    const send = async(payload) => {
        error.textContent = "";
        try {
            show(await _postAdd("invitations", payload));

            return true;
        } catch (err) {
            error.textContent = `That did not work: ${err.message}.`;

            return false;
        }
    };

    const row = (item) => {
        const li = _el("li", undefined, { class: "invite" });
        const kind = item.owner ? "mine" : (item.write ? "can write notes" : "guest");
        const detail = [kind, `created ${new Date(item.created).toLocaleDateString()}`, item.expired ? "expired" : "", item.kept ? "" : "link not kept"]
            .filter(Boolean).join(", ");
        const field = _el("input", undefined, { class: "field__input invite__link", type: "text", readonly: "", "aria-label": `Link of ${item.name}` });
        field.hidden = true;
        const actions = _el("span", undefined, { class: "invite__actions" });
        const ask = () => {
            actions.replaceChildren(
                _el("span", "Delete? The link stops working."),
                _button("Keep", "link", () => { actions.replaceChildren(...buttons); }),
                _button("Delete", "link invite__delete", () => { send({ action: "remove", id: item.id }); })
            );
        };
        const nameEl = _el("span", item.name || "(no name)", { class: "invite__name" });
        const detailEl = _el("span", detail, { class: "invite__detail" });
        // the name is edited in place of the row's text; Escape leaves the edit, not the dialog
        const edit = () => {
            const input = _el("input", undefined, { class: "field__input invite__edit", type: "text", maxlength: "24", "aria-label": `New name of ${item.name}` });
            input.value = item.name;
            const cancel = () => {
                input.replaceWith(nameEl);
                detailEl.hidden = false;
                actions.replaceChildren(...buttons);
            };
            const save = () => {
                if (!input.value.trim()) {
                    error.textContent = "Give the invitation a name.";

                    return;
                }
                send({ action: "rename", id: item.id, name: input.value });
            };
            input.addEventListener("keydown", (e) => {
                if (e.key === "Enter") {
                    e.preventDefault();
                    save();
                } else if (e.key === "Escape") {
                    e.preventDefault();
                    e.stopPropagation();
                    cancel();
                }
            });
            nameEl.replaceWith(input);
            detailEl.hidden = true;
            actions.replaceChildren(_button("Cancel", "link", cancel), _button("Save", "link", save));
            input.focus();
            input.select();
        };
        const buttons = [_button("Edit", "link", edit), _button("Delete", "link invite__delete", ask)];
        if (item.link && !item.expired) {
            buttons.unshift(_button("Copy link", "link", () => { _copy(item.link, field); }));
        }
        actions.append(...buttons);
        li.append(nameEl, detailEl, actions, field);

        return li;
    };

    function show(result) {
        if (!result.hub) {
            info.textContent = "This library is not connected to a hub, so invitations have no link yet. Set hubUrl in ~/.library/config.json and open the library again.";
        } else if (!result.connected) {
            info.textContent = `Guests cannot reach the library right now: not connected to ${result.hub}.`;
        } else {
            info.textContent = `Anyone with a link can see all the books through ${result.hub}, and move them while “Guests can edit” is on.`;
        }
        list.replaceChildren(...result.items.map(row));
    }

    const create = async() => {
        if (!name.input.value.trim()) {
            error.textContent = "Give the invitation a name.";

            return;
        }
        if (await send({ action: "add", name: name.input.value, own: ownBox.checked })) {
            name.input.value = "";
            ownBox.checked = false;
        }
    };
    name.input.addEventListener("keydown", (e) => {
        if (e.key === "Enter") {
            e.preventDefault();
            create();
        }
    });

    const footer = _el("div", undefined, { class: "dialog__footer" });
    footer.append(_button("Close", "btn", () => { dialog.close(); }), _button("Create invitation", "btn btn--primary", create));
    body.append(_el("h2", "Invitations", { class: "dialog__title" }), info, list, name.wrapper, own, error, footer);
    send({ action: "list" });
};

/**
 * Saved arrangements of the 3D room (layouts.js): save where everything is now, and load it again later
 */
const openArrangements = () => {
    const { dialog, body } = _openDialog({ wide: true });
    const list = _el("ul", undefined, { class: "invites" });
    const name = _field("Save the current arrangement as", "", { placeholder: "Tidy shelves", maxlength: "60" });
    const result = _el("p", "", { class: "dialog__text", role: "status" });
    const undo = _el("span");
    const error = _el("p", undefined, { class: "dialog__error", role: "alert" });
    let busy = false;

    const send = async(payload) => {
        if (busy) {
            return null;
        }
        busy = true;
        error.textContent = "";
        try {
            const answer = await _postAdd("arrangements", payload);
            show(answer);

            return answer;
        } catch (err) {
            error.textContent = `That did not work: ${err.message}.`;

            return null;
        } finally {
            busy = false;
        }
    };

    const load = async(payload, done) => {
        result.textContent = "";
        undo.replaceChildren();
        const answer = await send(payload);
        if (!answer) {
            return;
        }
        const { books: moved, sections, recreated, missingBooks, before } = answer.loaded;
        const gone = missingBooks ? ` Books in it that are no longer in the library: ${missingBooks}.` : "";
        result.textContent = `${done}: ${moved} ${moved === 1 ? "book" : "books"} and ${sections + recreated} section ${sections + recreated === 1 ? "header" : "headers"} put in place.${gone} Reload any open 3D room to see it. `;
        if (payload.action === "load") {
            undo.replaceChildren(_button("Undo", "link", () => { load({ action: "undo", id: before }, "Undone"); }));
        }
    };

    const row = (item) => {
        const li = _el("li", undefined, { class: "invite" });
        const detail = [
            `saved ${new Date(item.created).toLocaleDateString()}`,
            `${item.books} ${item.books === 1 ? "book" : "books"}`,
            item.changes ? `${item.changes} out of place` : "same as now"
        ].join(", ");
        const actions = _el("span", undefined, { class: "invite__actions" });
        const ask = (question, yes, className, fn) => () => {
            actions.replaceChildren(
                _el("span", question),
                _button("Cancel", "link", () => { actions.replaceChildren(...buttons); }),
                _button(yes, className, fn)
            );
        };
        const buttons = [
            _button("Load", "link", ask("Move everything back?", "Load", "link", () => { load({ action: "load", id: item.id }, "Loaded"); })),
            _button("Delete", "link invite__delete", ask("Delete it?", "Delete", "link invite__delete", () => { send({ action: "remove", id: item.id }); }))
        ];
        actions.append(...buttons);
        li.append(_el("span", item.name, { class: "invite__name" }), _el("span", detail, { class: "invite__detail" }), actions);

        return li;
    };

    function show(answer) {
        list.replaceChildren(...(answer.items.length ? answer.items.map(row) : [_el("li", "No saved arrangement yet.", { class: "invite invite__detail" })]));
    }

    const save = async() => {
        if (!name.input.value.trim()) {
            error.textContent = "Give the arrangement a name.";

            return;
        }
        if (await send({ action: "save", name: name.input.value })) {
            name.input.value = "";
            result.textContent = "";
            undo.replaceChildren();
        }
    };
    name.input.addEventListener("keydown", (e) => {
        if (e.key === "Enter") {
            e.preventDefault();
            save();
        }
    });

    const outcome = _el("div");
    outcome.append(result, undo);
    const footer = _el("div", undefined, { class: "dialog__footer" });
    footer.append(_button("Close", "btn", () => { dialog.close(); }), _button("Save arrangement", "btn btn--primary", save));
    body.append(
        _el("h2", "Arrangements", { class: "dialog__title" }),
        _el("p", "Where every book and section header is in the 3D room. Loading one does not add or remove books.", { class: "dialog__text" }),
        list, outcome, name.wrapper, error, footer
    );
    send({ action: "list" });
};

/**
 * Adding books: the files stay where they are (the server keeps their path and a bookmark)
 */
const _addUrl = (mode) => `${location.protocol}//${location.host}/?mode=${mode}`;

const _postAdd = async(mode, payload) => {
    const res = await fetch(_addUrl(mode), {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Library-Upload": "1" },
        body: JSON.stringify(payload || {})
    });
    let result = null;
    try {
        result = await res.json();
    } catch (err) {
        // no JSON: the status says what happened
    }
    if (!res.ok || !result || result.ok !== true) {
        throw new Error((result && result.error) || `The server answered ${res.status}`);
    }

    return result;
};

// Show the progress of an add (`start` returns the server's answer), then the result line by line
const _addDialog = (title, waiting, start) => {
    const { dialog, body } = _openDialog();
    const status = _el("p", waiting, { class: "dialog__text", role: "status", "aria-live": "polite" });
    const lines = _el("ul", undefined, { class: "addlines" });
    const error = _el("p", undefined, { class: "dialog__error", role: "alert" });
    const footer = _el("div", undefined, { class: "dialog__footer" });
    const close = _button("Close", "btn btn--primary", () => { dialog.close(); });
    close.disabled = true;
    footer.appendChild(close);
    body.append(_el("h2", title, { class: "dialog__title" }), status, error, lines, footer);

    const line = (kind, text, detail, action) => {
        const li = _el("li", undefined, { class: `addline addline--${kind}` });
        li.append(_el("span", text, { class: "addline__name" }));
        if (detail) {
            li.append(_el("span", ` ${detail}`, { class: "addline__detail" }));
        }
        if (action) {
            li.append(_button(action.label, "link", action.onPress));
        }
        lines.appendChild(li);
    };
    const name = (file) => String(file).split("/").pop();

    return start().then(async(result) => {
        if (result.cancelled) {
            status.textContent = "No file was chosen.";
        } else {
            status.textContent = `${result.added.length} added, ${result.skipped.length} skipped, ${result.refused.length} refused.`;
        }
        // the list is loaded again first: the details of an added book are edited from its list entry (it has the path)
        await reload();
        const stored = (added) => books.find((b) => b.path && b.path === added.path);
        for (const book of result.added) {
            const entry = stored(book);
            line("added", book.title, "added", entry && {
                label: "Find details",
                onPress: () => { dialog.close(); updateBook(entry); }
            });
        }
        for (const item of result.skipped) {
            line("skipped", name(item.path), `skipped: ${item.reason}`);
        }
        for (const item of result.refused) {
            line("refused", name(item.path), `refused: ${item.reason}`);
        }
        close.disabled = false;
        close.focus();
        // one book added and nothing else to report: go straight to its details
        const only = result.added.length === 1 && !result.skipped.length && !result.refused.length ? stored(result.added[0]) : null;
        if (only) {
            dialog.close();
            updateBook(only);
        }
    }).catch((err) => {
        status.textContent = "";
        error.textContent = `Books were not added: ${err.message}.`;
        close.disabled = false;
        close.focus();
    });
};

const addBooks = () => _addDialog(
    "Add books",
    "Choose the books in the file chooser. They stay where they are: the library keeps their location.",
    () => _postAdd("pick")
);

const addDropped = (paths) => _addDialog(
    "Add books",
    `Adding ${paths.length} ${paths.length === 1 ? "file" : "files"}…`,
    () => _postAdd("add", { paths })
);

// A text over the page while files are dragged on it
let _dropEl;
const _dropHint = (text) => {
    if (!_dropEl) {
        _dropEl = _el("div", "", { class: "drop", "aria-live": "polite" });
        _dropEl.appendChild(_el("p", "", { class: "drop__text" }));
        document.body.appendChild(_dropEl);
    }
    _dropEl.firstChild.textContent = text || "";
    _dropEl.classList.toggle("drop--on", Boolean(text));
};

/**
 * Drag and drop. In the desktop app (Tauri) the window gives the paths of the dropped files, and
 * they are added by reference. A browser gives a File without a path: nothing is uploaded or copied,
 * the page only says where to go.
 */
const _watchDrops = () => {
    if (Hosts.isHub) {
        return;
    }
    const tauri = window.__TAURI__ && window.__TAURI__.event;
    if (tauri && typeof tauri.listen === "function") {
        tauri.listen("tauri://drag-enter", () => { _dropHint("Drop the books to add them to the library"); });
        tauri.listen("tauri://drag-leave", () => { _dropHint(""); });
        tauri.listen("tauri://drag-drop", (event) => {
            _dropHint("");
            const paths = event && event.payload && Array.isArray(event.payload.paths) ? event.payload.paths : [];
            if (paths.length && !document.querySelector("dialog[open]")) {
                addDropped(paths);
            }
        });

        return;
    }
    const hasFiles = (e) => e.dataTransfer && Array.from(e.dataTransfer.types || []).includes("Files");
    let timer;
    const hint = () => { _dropHint("Drag and drop works in the desktop app; use the Add books button"); };
    document.addEventListener("dragover", (e) => {
        if (hasFiles(e)) {
            e.preventDefault();
            e.dataTransfer.dropEffect = "none";
            clearTimeout(timer);
            hint();
        }
    });
    document.addEventListener("dragleave", (e) => {
        if (!e.relatedTarget) {
            _dropHint("");
        }
    });
    document.addEventListener("drop", (e) => {
        if (hasFiles(e)) {
            e.preventDefault();
            hint();
            clearTimeout(timer);
            timer = setTimeout(() => { _dropHint(""); }, 4000);
        }
    });
};

/**
 * The list
 */
const _row = (book, terms) => {
    const authors = _authorsText(book.authors);
    const unmatched = Boolean(book.recordIncomplete) || !authors;
    const isOpen = openKeys.has(_key(book));
    const li = _el("li", undefined, { class: `book${unmatched ? " book--unmatched" : ""}${isOpen ? " book--open" : ""}` });

    li.appendChild(_cover(book));

    const text = _el("div", undefined, { class: "book__text" });
    const heading = _el("h2", undefined, { class: "book__title" });
    const open = _el("button", undefined, { type: "button", class: "book__open", title: Hosts.isHub ? undefined : (book.path || book.url) });
    open.appendChild(_highlight(_name(book), terms));
    open.addEventListener("click", () => { openBook(book); });
    heading.appendChild(open);
    text.appendChild(heading);
    const year = _year(book);
    if (authors) {
        const p = _el("p", undefined, { class: "book__authors" });
        p.appendChild(_highlight(authors, terms));
        if (year) {
            p.appendChild(document.createTextNode(` · ${year}`));
        }
        text.appendChild(p);
    } else {
        text.appendChild(_el("p", "Details not matched yet", { class: "book__authors book__authors--missing" }));
    }
    if (isOpen) {
        text.appendChild(_el("p", "Open in a window", { class: "book__tag" }));
    }
    li.appendChild(text);

    li.appendChild(_el("p", _format(book), { class: "book__format" }));
    li.appendChild(_el("p", book.pageCount ? _pages(book.pageCount) : "", { class: "book__pages" }));

    // a host is read-only through the hub
    if (!Hosts.isHub) {
        const actions = _el("div", undefined, { class: "book__actions" });
        actions.append(
            _button("Edit details", "link", () => { updateBook(book); }),
            _button("Remove", "link link--danger", () => { removeBook(book); })
        );
        li.appendChild(actions);
    }

    return li;
};

const _sorted = (list) => {
    const sorted = [...list];
    if (sortOrder === "title") {
        sorted.sort((a, b) => _compare(_name(a), _name(b)));
    } else if (sortOrder === "authors") {
        // books without authors go last
        sorted.sort((a, b) => {
            const [sa, sb] = [_surname(a.authors), _surname(b.authors)];
            if (!sa !== !sb) {
                return sa ? -1 : 1;
            }

            return _compare(sa, sb) || _compare(_name(a), _name(b));
        });
    } else if (sortOrder === "year") {
        // oldest first; books without a year go last
        sorted.sort((a, b) => {
            const [ya, yb] = [_year(a), _year(b)];
            if (!ya !== !yb) {
                return ya ? -1 : 1;
            }

            return ya - yb || _compare(_name(a), _name(b));
        });
    } else {
        // added: the newest first (a stable sort keeps the database order for books without a date)
        sorted.sort((a, b) => _addedAt(b) - _addedAt(a));
    }

    return sorted;
};

const _count = (shown) => {
    const total = books.length;
    const noun = total === 1 ? "book" : "books";

    return filter.trim() ? `${shown} of ${total} ${noun}` : `${total} ${noun}`;
};

const _notice = (title, text, button) => {
    const el = _el("div", undefined, { class: "notice" });
    el.append(_el("h2", title, { class: "notice__title" }), _el("p", text, { class: "notice__text" }));
    if (button) {
        el.appendChild(button);
    }

    return el;
};

const render = () => {
    const terms = _terms(filter);
    const shown = _sorted(books.filter((book) => _matches(book, terms)));

    countEl.textContent = _count(shown.length);
    for (const [name, el] of Object.entries(sortEls)) {
        el.setAttribute("aria-pressed", String(name === sortOrder));
    }

    listEl.replaceChildren();
    if (!books.length && Hosts.isHub) {
        listEl.appendChild(_notice("No books here", "This library has no books you can see."));
    } else if (!books.length) {
        listEl.appendChild(_notice(
            "No books yet",
            "Use Add books to choose files on this computer (they stay where they are), or import a book by its file path or web address.",
            _button("Import book", "btn btn--primary", importBook)
        ));
    } else if (!shown.length) {
        listEl.appendChild(_notice(
            "No book matches",
            `Nothing in the library matches “${filter.trim()}”. Check the spelling, or try fewer words.`
        ));
    } else {
        const fragment = document.createDocumentFragment();
        for (const book of shown) {
            fragment.appendChild(_row(book, terms));
        }
        const ul = _el("ul", undefined, { class: "books" });
        ul.appendChild(fragment);
        listEl.appendChild(ul);
    }
};

const renderLoadError = () => {
    countEl.textContent = "";
    if (Hosts.isHub) {
        const [title, text] = loadStatus ? Hosts.explain(loadStatus) : ["The library did not load", "The host could not be reached. Check your connection, then try again."];
        listEl.replaceChildren(_notice(title, text, _button("Try again", "btn", reload)));

        return;
    }
    listEl.replaceChildren(_notice(
        "The library did not load",
        "The server could not read the book list. Check that MongoDB is running, then try again.",
        _button("Try again", "btn", reload)
    ));
};

const setOrder = (newOrder) => {
    sortOrder = newOrder;
    const url = new URL(location.href);
    if (newOrder === "added") {
        url.searchParams.delete("order");
    } else {
        url.searchParams.set("order", newOrder);
    }
    history.replaceState(null, "", url);
    render();
};

const _buildPage = () => {
    pageEl = _el("main", undefined, { class: "page" });

    const masthead = _el("header", undefined, { class: "masthead" });
    countEl = _el("p", "", { class: "masthead__count", "aria-live": "polite" });
    masthead.append(_el("h1", "Library", { class: "masthead__name" }), countEl);
    if (Hosts.isHub) {
        // the way back to the other libraries; a host is read-only here, so there is no Import
        masthead.append(
            _el("a", "Open in 3D room", { class: "btn masthead__import", href: `${Hosts.base}/index.html` }),
            _el("a", "All libraries", { class: "btn", href: "/hosts" })
        );
    } else {
        masthead.append(
            _button("Add books", "btn btn--primary masthead__import", addBooks),
            _button("Import book", "btn", importBook),
            _button("Invitations", "btn", openInvitations),
            _button("Arrangements", "btn", openArrangements)
        );
    }

    const toolbar = _el("div", undefined, { class: "toolbar" });
    findEl = _el("input", undefined, {
        type: "search",
        class: "find",
        placeholder: "Find by title or author",
        "aria-label": "Find by title or author",
        autocomplete: "off",
        spellcheck: "false"
    });
    findEl.addEventListener("input", () => {
        filter = findEl.value;
        render();
    });
    const sort = _el("div", undefined, { class: "sort", role: "group", "aria-label": "Sort books by" });
    for (const [name, label] of [["added", "Added"], ["title", "Title"], ["authors", "Author"], ["year", "Year"]]) {
        const button = _button(label, "sort__option", () => { setOrder(name); });
        sortEls[name] = button;
        sort.appendChild(button);
    }
    toolbar.append(findEl, sort);

    listEl = _el("div");
    pageEl.append(masthead, toolbar, listEl);
    document.body.appendChild(pageEl);

    // "/" jumps to the find field, like most search-first pages
    document.addEventListener("keydown", (e) => {
        const typing = /^(input|textarea|select)$/i.test(document.activeElement.tagName);
        if (e.key === "/" && !typing && !document.querySelector("dialog[open]")) {
            e.preventDefault();
            findEl.focus();
        }
    });
};

const init = async(requestedOrder) => {
    if (["title", "authors", "year"].includes(requestedOrder)) {
        sortOrder = requestedOrder;
    }
    _buildPage();
    _watchReaders();
    _watchDrops();
    await reload();
};
