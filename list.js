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
 * Edit a book's details by looking it up in Google Books
 */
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
    label.append(radio, cover, text);
    li.appendChild(label);

    return li;
};

const updateBook = ({ title, authors, path, url, position, rotation }) => {
    const { dialog, body } = _openDialog({ wide: true });
    const authorsText = _authorsText(authors);
    const titleField = _field("Title", title || "");
    const authorsField = _field("Authors", authorsText);
    const results = _el("ul", undefined, { class: "results" });
    const status = _el("p", undefined, { class: "dialog__text", role: "status" });
    const error = _el("p", undefined, { class: "dialog__error", role: "alert" });
    const useMatch = _button("Use selected match", "btn btn--primary", async() => {});
    useMatch.disabled = true;
    let items = [];

    const search = async() => {
        results.replaceChildren();
        results.hidden = true;
        useMatch.disabled = true;
        error.textContent = "";
        status.textContent = "Searching Google Books…";
        const terms = [];
        if (titleField.input.value.trim()) {
            terms.push(`intitle:"${titleField.input.value.trim()}"`);
        }
        if (authorsField.input.value.trim()) {
            terms.push(`inauthor:${authorsField.input.value.trim()}`);
        }
        if (!terms.length) {
            status.textContent = "Enter a title or an author to search.";

            return;
        }
        try {
            const res = await fetch(`https://www.googleapis.com/books/v1/volumes?maxResults=40&q=${encodeURIComponent(terms.join(" "))}`);
            if (!res.ok) {
                status.textContent = "";
                error.textContent = res.status === 429
                    ? "Google Books has reached its daily limit for searches. Try again later."
                    : `Google Books refused the search (error ${res.status}). Try again later.`;

                return;
            }
            const json = await res.json();
            items = (json && json.items) || [];
        } catch (err) {
            status.textContent = "";
            error.textContent = "Google Books could not be reached. Check your connection and search again.";

            return;
        }
        if (!items.length) {
            status.textContent = "No match in Google Books. Change the title or authors and search again.";

            return;
        }
        status.textContent = `${items.length} matches. Pick the right edition.`;
        items.forEach((item, i) => { results.appendChild(_volumeResult(item, i)); });
        results.hidden = false;
        results.querySelector("input").checked = true;
        useMatch.disabled = false;
    };

    useMatch.addEventListener("click", async() => {
        const selected = results.querySelector("input:checked");
        if (!selected) {
            return;
        }
        const { volumeInfo } = items[Number(selected.value)];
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

    const searchButton = _button("Search Google Books", "btn", search);
    const footer = _el("div", undefined, { class: "dialog__footer" });
    footer.append(_button("Cancel", "btn", () => { dialog.close(); }), useMatch);
    const fields = _el("div", undefined, { class: "fields" });
    fields.append(titleField.wrapper, authorsField.wrapper);
    body.append(
        _el("h2", "Edit details", { class: "dialog__title" }),
        _el("p", path || url, { class: "source" }),
        fields,
        searchButton,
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
    if (title || authorsText) {
        search();
    }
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
        _el("p", "Enter where the book is. Next you can pick its details from Google Books.", { class: "dialog__text" }),
        source.wrapper,
        error,
        footer
    );
    source.input.focus();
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

    const line = (kind, text, detail) => {
        const li = _el("li", undefined, { class: `addline addline--${kind}` });
        li.append(_el("span", text, { class: "addline__name" }));
        if (detail) {
            li.append(_el("span", ` ${detail}`, { class: "addline__detail" }));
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
        for (const book of result.added) {
            line("added", book.title, "added");
        }
        for (const item of result.skipped) {
            line("skipped", name(item.path), `skipped: ${item.reason}`);
        }
        for (const item of result.refused) {
            line("refused", name(item.path), `refused: ${item.reason}`);
        }
        close.disabled = false;
        close.focus();
        await reload();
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
    if (authors) {
        const p = _el("p", undefined, { class: "book__authors" });
        p.appendChild(_highlight(authors, terms));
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
            _button("Import book", "btn", importBook)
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
    for (const [name, label] of [["added", "Added"], ["title", "Title"], ["authors", "Author"]]) {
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
    if (requestedOrder === "title" || requestedOrder === "authors") {
        sortOrder = requestedOrder;
    }
    _buildPage();
    _watchReaders();
    _watchDrops();
    await reload();
};
