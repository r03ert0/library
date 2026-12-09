// viewer.js
// client-side code
// Reader shell: one chrome (title, position, bookmark, themes) around three
// vendored viewers that live in an iframe: pdf.js, DjVu.js and epub.js.
// Each format has a small adapter with the same interface (see "adapters").

const $ = (selector) => document.querySelector(selector);
const app = $("#app");
const frame = $("#viewer");

/* ---------- small helpers ---------- */

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const waitFor = async (test, {timeout = 30000, step = 100, what = "viewer"} = {}) => {
  const start = Date.now();
  for (;;) {
    let value;
    try {
      value = test();
    } catch(err) {
      value = null;
    }
    if (value) {
      return value;
    }
    if (Date.now() - start > timeout) {
      throw new Error(`Timeout waiting for ${what}`);
    }
    await sleep(step);
  }
};

const frameLoaded = () => new Promise((resolve) => frame.addEventListener("load", resolve, {once: true}));

const prefs = (() => {
  let stored = {};
  try {
    stored = JSON.parse(localStorage.getItem("reader.prefs") || "{}") || {};
  } catch(err) {
    stored = {};
  }

  return {
    get: (key, fallback) => (key in stored ? stored[key] : fallback),
    set: (key, value) => {
      stored[key] = value;
      try {
        localStorage.setItem("reader.prefs", JSON.stringify(stored));
      } catch(err) {
        // storage blocked: preferences last for this visit only
      }
    }
  };
})();

/* ---------- state ---------- */

// book: {path | url, ext, title, authors, _id, bookmark, notes} (the last four come from the database)
const state = {
  book: null,
  adapter: null,
  ready: false,
  infoReceived: false,
  canWrite: false,
  offered: false,
  pendingBookmark: null
};

let socket = null;

/* ---------- toast (replaces alert) ---------- */

let toastTimer = null;
const toast = (message, {error = false, action = null, ms = 3200} = {}) => {
  const el = $("#toast");
  el.textContent = "";
  el.append(message);
  if (action) {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = action.label;
    button.addEventListener("click", () => {
      el.classList.remove("is-on");
      action.run();
    });
    el.append(button);
  }
  el.classList.toggle("is-error", error);
  el.classList.add("is-on");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove("is-on"), action ? Math.max(ms, 8000) : ms);
};

/* ---------- screens ---------- */

const setState = (name) => {
  app.dataset.state = name;
  frame.hidden = name === "waiting" || name === "problem";
};

const showProblem = (title, text, detail) => {
  $("#problemTitle").textContent = title;
  $("#problemText").textContent = text;
  $("#problemPath").textContent = detail || "";
  setState("problem");
  document.title = "Could not open the book";
};

const fileName = (pathOrUrl) => {
  let name = pathOrUrl || "";
  try {
    name = decodeURIComponent(name);
  } catch(err) {
    // keep the raw name
  }
  name = name.split("?")[0].split("/").pop();

  return name.replace(/\.(pdf|djvu|epub)$/i, "").replace(/;Book$/i, "")
    .replace(/^\d{4}(?=\D)/, "")
    .replace(/;/g, ", ");
};

const showTitle = () => {
  const book = state.book;
  const title = book.title || fileName(book.path || book.url) || "Untitled";
  $("#bookTitle").textContent = title;
  $("#bookAuthors").textContent = book.authors || "";
  $("#loadingTitle").textContent = title;
  $("#loadingAuthors").textContent = book.authors || "";
  const cover = $("#loadingCover");
  if (book.coverUrl && cover.getAttribute("src") !== book.coverUrl) {
    cover.hidden = true;
    cover.onload = () => {
      cover.hidden = false;
    };
    cover.onerror = () => {
      cover.hidden = true;
    };
    cover.src = book.coverUrl;
  }
  document.title = title;
};

/* ---------- chrome visibility ---------- */

let hideTimer = null;
const panels = () => [$("#displayPanel"), $("#contentsPanel"), $("#notesPanel")];
const panelOpen = () => panels().some((p) => !p.hidden);

const closePanels = () => {
  panels().forEach((p) => {
    p.hidden = true;
  });
  $("#displayBtn").setAttribute("aria-expanded", "false");
  $("#contentsBtn").setAttribute("aria-expanded", "false");
  $("#notesBtn").setAttribute("aria-expanded", "false");
  noteUI.signature = "";
  renderNotes();
};

const armHide = () => {
  clearTimeout(hideTimer);
  hideTimer = setTimeout(() => {
    const chrome = [$("#top"), $("#dock")];
    const busy = panelOpen() || chrome.some((c) => c.matches(":hover") || c.matches(":focus-within:has(:focus-visible)"));
    if (busy) {
      armHide();

      return;
    }
    app.dataset.chrome = "off";
  }, 4500);
};

const showChrome = () => {
  if (app.dataset.state !== "reading") {
    return;
  }
  app.dataset.chrome = "on";
  armHide();
};

const hideChrome = () => {
  closePanels();
  app.dataset.chrome = "off";
};

const toggleChrome = () => {
  if (app.dataset.chrome === "on") {
    hideChrome();
  } else {
    showChrome();
  }
};

/* ---------- theme ---------- */

const THEME_COLORS = {day: "#e4e9ed", sepia: "#d9ccb0", night: "#0c1017"};

const applyTheme = (name) => {
  const theme = THEME_COLORS[name] ? name : "day";
  document.documentElement.dataset.theme = theme;
  $("meta[name=theme-color]").content = THEME_COLORS[theme];
  document.querySelectorAll("[data-theme-choice]").forEach((b) => {
    b.setAttribute("aria-checked", String(b.dataset.themeChoice === theme));
  });
  prefs.set("theme", theme);
  if (state.adapter) {
    state.adapter.theme(theme);
  }
};

/* ---------- bookmark and position ---------- */

const bookmarkValue = () => {
  const raw = state.book && state.book.bookmark;
  if (raw === undefined || raw === null || raw === "") {
    return null;
  }

  return state.adapter ? state.adapter.parseBookmark(String(raw)) : null;
};

const describeBookmark = () => {
  const value = bookmarkValue();

  return value === null ? "" : state.adapter.describe(value);
};

const render = () => {
  const a = state.adapter;
  if (!a || !state.ready) {
    return;
  }
  const s = a.status();
  const pct = s.fraction === null ? "" : `${Math.round(s.fraction * 100)}%`;

  $("#ledgerLeft").textContent = s.label;
  $("#ledgerRight").textContent = pct;
  $("#where").textContent = pct ? `${s.label}, ${pct}` : s.label;
  $("#ledgerFill").style.width = s.fraction === null ? "0" : `${s.fraction * 100}%`;

  const scrub = $("#scrub");
  scrub.min = String(s.scrub.min);
  scrub.max = String(s.scrub.max);
  scrub.disabled = !s.scrub.enabled;
  if (document.activeElement !== scrub) {
    scrub.value = String(s.scrub.value);
  }
  scrub.setAttribute("aria-valuetext", s.label);

  // bookmark: tick on the rail, ribbon, and the "go to" button
  const mark = bookmarkValue();
  const markFraction = mark === null ? null : a.fractionOf(mark);
  const here = mark !== null && a.isAt(mark);
  const tick = $("#scrubTick");
  const ledgerTick = $("#ledgerTick");
  tick.hidden = ledgerTick.hidden = markFraction === null;
  if (markFraction !== null) {
    $(".scrub").style.setProperty("--f", String(markFraction));
    ledgerTick.style.left = `${markFraction * 100}%`;
  }

  const ribbon = $("#ribbon");
  ribbon.setAttribute("aria-pressed", String(here));
  ribbon.setAttribute("aria-label", here
    ? "Bookmark is on this page"
    : (mark === null ? "Set bookmark here" : `Move bookmark here, from ${describeBookmark()}`));
  $("#ribbonLabel").textContent = ribbon.getAttribute("aria-label");

  const go = $("#goto");
  if (mark === null) {
    go.disabled = true;
    $("#gotoLabel").textContent = "No bookmark yet";
  } else if (here) {
    go.disabled = true;
    $("#gotoLabel").textContent = "You are at the bookmark";
  } else {
    go.disabled = false;
    $("#gotoLabel").textContent = `Go to bookmark, ${describeBookmark()}`;
  }

  // view and zoom
  const fit = $("#fit");
  fit.hidden = !a.views;
  if (a.views) {
    $("#viewA").textContent = a.views[0].label;
    $("#viewB").textContent = a.views[1].label;
    $("#viewA").setAttribute("aria-pressed", String(s.view === a.views[0].id));
    $("#viewB").setAttribute("aria-pressed", String(s.view === a.views[1].id));
    $("#zoomLabel").textContent = s.zoom;
  }
  if (a.kind === "epub") {
    $("#sizeValue").textContent = `${a.size()}%`;
  }
  renderNotes();
};

const currentIdKnown = () => state.book && state.book._id;

const READ_ONLY_TEXT = "This invitation is read-only: bookmarks and notes are not saved.";

// what the hub or the host said, in a sentence (the body is {error})
const hostError = async (res) => {
  let message = "";
  try {
    message = String((await res.json()).error || "");
  } catch(err) {
    message = "";
  }
  if (res.status === 403 && /read-only/.test(message)) {
    return READ_ONLY_TEXT;
  }
  if (res.status === 429) {
    return "Too many changes in a short time. Wait a minute and try again.";
  }
  if (res.status === 401 || res.status === 403) {
    return "This invitation does not allow that.";
  }

  return message || `The library answered with error ${res.status}.`;
};

// shared library: the bookmark goes through the hub (Authorization header) and the screen follows the answer
const saveBookmarkToHost = async (value, previous) => {
  const a = state.adapter;
  try {
    const res = await Hosts.post(`api/book/${encodeURIComponent(state.book._id)}/bookmark`, {page: String(value)});
    if (!res.ok) {
      throw new Error(await hostError(res));
    }
    const rec = await res.json();
    state.book.bookmark = rec.bookmark;
    render();
    const wasAt = previous === null ? "" : `, moved from ${a.describe(previous)}`;
    toast(`Bookmark set at ${a.describe(a.parseBookmark(String(rec.bookmark)))}${wasAt}`);
  } catch(err) {
    toast(`The bookmark was not saved. ${err.message}`, {error: true});
  }
};

const saveBookmark = () => {
  const a = state.adapter;
  if (!a || !state.ready) {
    return;
  }
  if (Hosts.isHub && !state.canWrite) {
    toast(READ_ONLY_TEXT, {error: true});

    return;
  }
  if (!currentIdKnown()) {
    toast(state.infoReceived
      ? "This book is not in your library, so its bookmark cannot be saved."
      : "Still connecting to the library. Try again in a moment.", {error: true});

    return;
  }
  const value = a.position();
  if (value === null || value === undefined || /\s/.test(String(value))) {
    toast("The current position cannot be saved as a bookmark.", {error: true});

    return;
  }
  const previous = bookmarkValue();
  if (previous !== null && a.isAt(previous)) {
    toast("The bookmark is already on this page.");

    return;
  }
  if (Hosts.isHub) {
    saveBookmarkToHost(value, previous);

    return;
  }
  if (!socket || socket.readyState !== 1) {
    toast("Not connected to the library. The bookmark was not saved.", {error: true});

    return;
  }
  state.pendingBookmark = String(value);
  socket.send(`bookmark ${state.book._id} ${value}`);
  state.book.bookmark = String(value);
  render();
  setTimeout(requestInfo, 400);
  const wasAt = previous === null ? "" : `, moved from ${a.describe(previous)}`;
  const label = `Bookmark set at ${a.describe(a.parseBookmark(String(value)))}${wasAt}`;
  toast(label);
  // the server does not answer a bookmark message: ask for the record and compare
  clearTimeout(saveBookmark.check);
  saveBookmark.check = setTimeout(() => {
    if (state.pendingBookmark !== null) {
      state.pendingBookmark = null;
      toast("The bookmark could not be confirmed. Check the connection and try again.", {error: true});
    }
  }, 4000);
};

const goToBookmark = () => {
  const mark = bookmarkValue();
  if (mark === null) {
    toast("There is no bookmark in this book yet. Press the ribbon to set one.");

    return;
  }
  state.adapter.goto(mark);
  hideChromeSoon();
};

const hideChromeSoon = () => setTimeout(() => {
  if (!panelOpen()) {
    app.dataset.chrome = "off";
  }
}, 500);

const offerBookmark = () => {
  if (state.offered || !state.ready || !state.infoReceived) {
    return;
  }
  const mark = bookmarkValue();
  if (mark === null) {
    return;
  }
  state.offered = true;
  if (state.adapter.isAt(mark)) {
    return;
  }
  // a book opened at its start resumes at the bookmark; one opened elsewhere (the viewer remembers
  // its last page) is left where it is and the bookmark is offered
  const a = state.adapter;
  const atStart = a.kind === "epub" ? a.info().atStart : a.page() === 1;
  if (atStart) {
    a.goto(mark);
    toast(`Opened at your bookmark, ${a.describe(mark)}.`, {
      action: {label: "Go to the start", run: () => a.first()}
    });
  } else {
    toast(`You left a bookmark at ${a.describe(mark)}.`, {
      action: {label: "Go to bookmark", run: goToBookmark}
    });
  }
};

/* ---------- input: taps, swipes, keys (also forwarded from inside the frames) ---------- */

// position of a point of a document inside the shell window (frames can be nested)
const toShell = (doc, x, y) => {
  let win = doc.defaultView;
  let px = x;
  let py = y;
  while (win && win !== window && win.frameElement) {
    const rect = win.frameElement.getBoundingClientRect();
    px += rect.left;
    py += rect.top;
    win = win.parent;
  }

  return {x: px, y: py};
};

const turn = (direction) => {
  if (!state.adapter || !state.ready) {
    return;
  }
  if (direction > 0) {
    state.adapter.next();
  } else {
    state.adapter.prev();
  }
};

const clearSelection = (doc) => {
  const sel = doc.defaultView.getSelection && doc.defaultView.getSelection();
  if (sel && !sel.isCollapsed) {
    sel.removeAllRanges();

    return true;
  }

  return false;
};

const onTap = (doc, x, y) => {
  if (panelOpen()) {
    closePanels();

    return;
  }
  const rect = $("#stage").getBoundingClientRect();
  const p = toShell(doc, x, y);
  const f = (p.x - rect.left) / rect.width;
  if (f < 0.35) {
    turn(-1);
  } else if (f > 0.65) {
    turn(1);
  } else {
    toggleChrome();
  }
};

const attachInput = (doc) => {
  if (!doc || doc.readerInput) {
    return;
  }
  doc.readerInput = true;
  const win = doc.defaultView;
  let start = null;

  doc.addEventListener("touchstart", (e) => {
    if (e.touches.length !== 1) {
      start = null;

      return;
    }
    const t = e.touches[0];
    start = {x: t.clientX, y: t.clientY, time: Date.now(), link: Boolean(e.target.closest && e.target.closest("a[href], button, input, select, textarea"))};
  }, {passive: true});

  doc.addEventListener("touchend", (e) => {
    if (!start || e.changedTouches.length !== 1) {
      return;
    }
    const t = e.changedTouches[0];
    const dx = t.clientX - start.x;
    const dy = t.clientY - start.y;
    const dt = Date.now() - start.time;
    const s = start;
    start = null;
    if (Math.abs(dx) > 48 && Math.abs(dx) > 1.6 * Math.abs(dy) && dt < 800) {
      if (state.adapter && state.adapter.canSwipe()) {
        clearSelection(doc);
        turn(dx < 0 ? 1 : -1);
        e.preventDefault();
      }

      return;
    }
    if (Math.abs(dx) < 10 && Math.abs(dy) < 10 && dt < 500 && !s.link) {
      if (clearSelection(doc)) {
        return;
      }
      e.preventDefault(); // no synthetic click, no word selection from a quick second tap
      onTap(doc, t.clientX, t.clientY);
    }
  }, {passive: false});

  let lastMove = 0;
  doc.addEventListener("mousemove", (e) => {
    const now = Date.now();
    if (now - lastMove < 120) {
      return;
    }
    lastMove = now;
    const p = toShell(doc, e.clientX, e.clientY);
    if (p.y < 70 || p.y > window.innerHeight - 110) {
      showChrome();
    }
  }, {passive: true});

  win.addEventListener("keydown", onKey, true);
};

const onKey = (e) => {
  if (!state.ready || e.metaKey || e.ctrlKey || e.altKey) {
    return;
  }
  const typing = e.target && (e.target.tagName === "TEXTAREA" || (e.target.tagName === "INPUT" && e.target.type === "text"));
  if (typing && e.key !== "Escape") {
    return;
  }
  const a = state.adapter;
  const inRange = e.target && e.target.tagName === "INPUT";
  const onControl = e.target && e.target.closest && e.target.closest("button, a, [role=radio]");
  const paged = a.isPaged();
  let handled = true;

  switch (e.key) {
  case "ArrowRight":
    if (inRange) {
      return;
    }
    turn(1);
    break;
  case "ArrowLeft":
    if (inRange) {
      return;
    }
    turn(-1);
    break;
  case "PageDown":
    if (!paged) {
      return;
    }
    turn(1);
    break;
  case "PageUp":
    if (!paged) {
      return;
    }
    turn(-1);
    break;
  case "ArrowDown":
    if (inRange || !paged) {
      return;
    }
    turn(1);
    break;
  case "ArrowUp":
    if (inRange || !paged) {
      return;
    }
    turn(-1);
    break;
  case " ":
    if (onControl || inRange || !paged) {
      return;
    }
    turn(e.shiftKey ? -1 : 1);
    break;
  case "Home":
    if (inRange) {
      return;
    }
    a.first();
    break;
  case "End":
    if (inRange) {
      return;
    }
    a.last();
    break;
  case "+":
  case "=":
    a.zoom(1);
    break;
  case "-":
  case "_":
    a.zoom(-1);
    break;
  case "b":
  case "B":
    saveBookmark();
    break;
  case "g":
  case "G":
    goToBookmark();
    break;
  case "n":
  case "N":
    openNotes();
    break;
  case "Escape":
    if (panelOpen()) {
      closePanels();
    } else {
      toggleChrome();
    }
    break;
  default:
    handled = false;
  }
  if (handled) {
    e.preventDefault();
    e.stopImmediatePropagation();
  }
};

/* ---------- adapters ---------- */
// An adapter wraps one viewer. Common interface:
//   load(url) -> Promise      show the book; resolves when the first page is up
//   status() -> {label, fraction, scrub, view, zoom}
//   next() prev() first() last() goto(value) zoom(dir) setView(id) theme(name)
//   position() -> value to save   parseBookmark(string) -> value | null
//   describe(value) -> text       fractionOf(value) -> 0..1 | null    isAt(value)
//   isPaged() canSwipe()   onchange: set by the shell

const injectSkin = (doc) => {
  ["/viewer-theme.css", "/viewer-frame.css"].forEach((href) => {
    const link = doc.createElement("link");
    link.rel = "stylesheet";
    link.href = href;
    doc.head.appendChild(link);
  });
  doc.documentElement.dataset.theme = document.documentElement.dataset.theme;
};

const clamp = (n, lo, hi) => Math.min(Math.max(n, lo), hi);

const pageAdapterBase = {
  views: [{id: "page", label: "Page"}, {id: "width", label: "Width"}],
  parseBookmark(raw) {
    const n = Number(raw);

    return Number.isInteger(n) && n >= 1 && n <= (this.total() || Infinity) ? n : null;
  },
  describe: (n) => `page ${n}`,
  fractionOf(n) {
    return this.total() > 1 ? (n - 1) / (this.total() - 1) : 0;
  },
  isAt(n) {
    return this.page() === n;
  },
  position() {
    return this.page();
  },
  first() {
    this.goto(1);
  },
  last() {
    this.goto(this.total());
  },
  next() {
    this.goto(Math.min(this.page() + 1, this.total()));
  },
  prev() {
    this.goto(Math.max(this.page() - 1, 1));
  },
  scrubTo(value) {
    this.goto(Number(value));
  },
  scrubPreview(value) {
    return `Page ${value} of ${this.total()}`;
  },
  baseStatus() {
    const page = this.page();
    const total = this.total();

    return {
      label: `Page ${page} of ${total}`,
      fraction: total > 1 ? (page - 1) / (total - 1) : 1,
      scrub: {min: 1, max: total, value: page, enabled: total > 1}
    };
  },
  theme(name) {
    if (frame.contentDocument) {
      frame.contentDocument.documentElement.dataset.theme = name;
    }
  }
};

const pdfAdapter = Object.assign(Object.create(pageAdapterBase), {
  kind: "pdf",
  app: null,
  async load(url) {
    const loaded = frameLoaded();
    frame.src = `/viewer-pdf/web/viewer.html?file=${url}`;
    await loaded;
    const win = frame.contentWindow;
    injectSkin(frame.contentDocument);
    this.app = await waitFor(() => win.PDFViewerApplication && win.PDFViewerApplication.initialized && win.PDFViewerApplication, {what: "pdf.js"});
    const A = this.app;
    await new Promise((resolve, reject) => {
      if (A.pdfViewer.pagesCount) {
        resolve();

        return;
      }
      A.eventBus.on("pagesinit", resolve);
      const poll = setInterval(() => {
        const err = frame.contentDocument.querySelector("#errorWrapper");
        if (err && !err.hasAttribute("hidden")) {
          clearInterval(poll);
          reject(new Error("pdf.js could not read the file"));
        }
      }, 300);
      setTimeout(() => {
        clearInterval(poll);
        reject(new Error("Timeout opening the PDF"));
      }, 60000);
    });
    // pdf.js applies its own default zoom a moment after "pagesinit": set ours until it sticks
    const wanted = prefs.get("pdfView", window.innerWidth < 1000 ? "width" : "page");
    const target = wanted === "page" ? "page-fit" : "page-width";
    for (let i = 0; i < 12; i += 1) {
      this.setView(wanted, true);
      await sleep(150);
      if (A.pdfViewer.currentScaleValue === target && i > 1) {
        break;
      }
    }
    A.eventBus.on("pagechanging", () => this.onchange && this.onchange());
    A.eventBus.on("scalechange", () => this.onchange && this.onchange());
    attachInput(frame.contentDocument);
  },
  total() {
    return this.app.pagesCount;
  },
  // the outline (bookmarks) of the file, when it has one
  async contents() {
    const outline = await this.app.pdfDocument.getOutline().catch(() => null);
    const out = [];
    const walk = (items, level) => {
      items.forEach((item) => {
        if (out.length >= 3000) {
          return;
        }
        if (item.dest) {
          out.push({label: item.title, level, go: () => this.app.pdfLinkService.goToDestination(item.dest)});
        }
        if (item.items && item.items.length) {
          walk(item.items, item.dest ? level + 1 : level);
        }
      });
    };
    walk(outline || [], 0);

    return out;
  },
  page() {
    return this.app.pdfViewer.currentPageNumber;
  },
  goto(n) {
    this.app.pdfViewer.currentPageNumber = clamp(n, 1, this.total());
  },
  // this pdf.js has no single-page scroll mode: "Page" is page-fit with snapping (see viewer-frame.css)
  isPaged() {
    return this.view() === "page";
  },
  canSwipe() {
    return this.isPaged();
  },
  view() {
    const v = this.app.pdfViewer.currentScaleValue;

    return v === "page-fit" ? "page" : (v === "page-width" ? "width" : null);
  },
  setView(id, quiet) {
    const v = this.app.pdfViewer;
    const page = this.page();
    frame.contentDocument.documentElement.classList.toggle("reader-paged", id === "page");
    v.currentScaleValue = id === "page" ? "page-fit" : "page-width";
    v.currentPageNumber = page;
    prefs.set("pdfView", id);
    if (!quiet && this.onchange) {
      this.onchange();
    }
  },
  zoom(dir) {
    const v = this.app.pdfViewer;
    v.currentScale = clamp(v.currentScale * (dir > 0 ? 1.2 : 1 / 1.2), 0.25, 5);
  },
  status() {
    return Object.assign(this.baseStatus(), {
      view: this.view(),
      zoom: `${Math.round(this.app.pdfViewer.currentScale * 100)}%`
    });
  }
});

const djvuAdapter = Object.assign(Object.create(pageAdapterBase), {
  kind: "djvu",
  viewer: null,
  mode: "page",
  async load(url) {
    const loaded = frameLoaded();
    frame.src = `/viewer-djvu/index.html?file=${url}`;
    await loaded;
    const win = frame.contentWindow;
    injectSkin(frame.contentDocument);
    this.viewer = await waitFor(() => win.ViewerInstance && win.ViewerInstance.store && win.ViewerInstance, {what: "DjVu.js"});
    const store = this.viewer.store;
    await waitFor(() => {
      const s = store.getState();
      if (s.error) {
        throw new Error("DjVu.js reported an error");
      }

      return !s.isLoading && s.pagesQuantity > 0 && frame.contentDocument.querySelector("[class*=ImageBlock] canvas");
    }, {timeout: 60000, what: "the DjVu pages"}).catch((err) => {
      throw err;
    });
    this.mode = prefs.get("djvuView", "page");
    await sleep(150);
    this.setView(this.mode, true);
    let last = "";
    store.subscribe(() => {
      const s = store.getState();
      const key = `${this.viewer.getPageNumber()}|${s.userScale}|${s.viewMode}`;
      if (key !== last) {
        const pageChanged = key.split("|")[0] !== last.split("|")[0];
        last = key;
        if (pageChanged && this.mode !== "custom") {
          setTimeout(() => this.fit(), 120);
        }
        if (this.onchange) {
          this.onchange();
        }
      }
    });
    frame.contentWindow.addEventListener("resize", () => {
      if (this.mode !== "custom") {
        this.fit();
      }
    });
    attachInput(frame.contentDocument);
  },
  total() {
    return this.viewer.store.getState().pagesQuantity;
  },
  page() {
    return this.viewer.getPageNumber();
  },
  // the bookmarks of the file (DjVu.js keeps them in its state as {description, url: "#page", children})
  async contents() {
    const tree = this.viewer.store.getState().contents;
    const out = [];
    const walk = (items, level) => {
      (Array.isArray(items) ? items : []).forEach((item) => {
        const page = /^#(\d+)$/.test(item.url || "") ? Number(item.url.slice(1)) : null;
        if (page !== null && out.length < 3000) {
          out.push({label: item.description, level, go: () => this.goto(page)});
        }
        walk(item.children, page !== null ? level + 1 : level);
      });
    };
    walk(tree, 0);

    return out;
  },
  goto(n) {
    this.viewer.configure({pageNumber: clamp(n, 1, this.total())});
  },
  isPaged() {
    return this.viewer.store.getState().viewMode === "single";
  },
  canSwipe() {
    return this.isPaged() && this.mode === "page";
  },
  scale() {
    return this.viewer.store.getState().userScale;
  },
  // DjVu.js scales are relative to the page's natural size: measure it, then fit
  fit() {
    const doc = frame.contentDocument;
    const canvas = doc && doc.querySelector("[class*=ImageBlock] canvas");
    if (!canvas) {
      return;
    }
    const rect = canvas.getBoundingClientRect();
    const scale = this.scale();
    if (!rect.width || !scale) {
      return;
    }
    const nw = rect.width / scale;
    const nh = rect.height / scale;
    const w = frame.contentWindow.innerWidth - 32;
    const h = frame.contentWindow.innerHeight - 40;
    const target = this.mode === "page" ? Math.min(w / nw, h / nh) : w / nw;
    if (Math.abs(target - scale) > 0.005) {
      this.viewer.configure({pageScale: Number(target.toFixed(3))});
    }
  },
  setView(id, quiet) {
    this.mode = id;
    this.viewer.configure({viewMode: id === "page" ? "single" : "continuous"});
    prefs.set("djvuView", id);
    setTimeout(() => this.fit(), 200);
    if (!quiet && this.onchange) {
      this.onchange();
    }
  },
  zoom(dir) {
    this.mode = "custom";
    this.viewer.configure({pageScale: Number(clamp(this.scale() * (dir > 0 ? 1.2 : 1 / 1.2), 0.2, 6).toFixed(3))});
  },
  status() {
    return Object.assign(this.baseStatus(), {
      view: this.mode === "custom" ? null : this.mode,
      zoom: `${Math.round(this.scale() * 100)}%`
    });
  }
});

const epubAdapter = {
  kind: "epub",
  views: null,
  reader: null,
  async load(url) {
    const loaded = frameLoaded();
    frame.src = `/viewer-epub/index.html?file=${url}`;
    await loaded;
    const win = frame.contentWindow;
    frame.contentDocument.documentElement.dataset.theme = document.documentElement.dataset.theme;
    this.reader = await waitFor(() => win.reader, {what: "epub reader"});
    const r = this.reader;
    r.onContent = (doc) => attachInput(doc);
    r.onrelocated = () => this.onchange && this.onchange();
    r.onlocations = () => this.onchange && this.onchange();
    await r.start({size: prefs.get("epubSize", 100), face: prefs.get("epubFace", "serif")});
    attachInput(frame.contentDocument);
    r.docs.forEach(attachInput);
    // metadata is the fallback title when the database has none
    r.book.loaded.metadata.then((m) => {
      if (!state.book.title && m && m.title) {
        state.book.title = m.title;
      }
      if (!state.book.authors && m && m.creator) {
        state.book.authors = m.creator;
      }
      showTitle();
    });
  },
  size() {
    return this.reader.settings.size;
  },
  info() {
    return this.reader.info() || {cfi: null, label: "", fraction: null, section: 0, sections: 0, atStart: true, atEnd: false};
  },
  total() {
    return 1000;
  },
  async contents() {
    const current = this.info().href;

    return this.reader.toc.map((item) => ({
      label: item.label,
      level: item.level ? 1 : 0,
      current: item.href.split("#")[0] === current,
      go: () => this.reader.display(item.href)
    }));
  },
  parseBookmark(raw) {
    return raw.startsWith("epubcfi(") ? raw : null;
  },
  position() {
    return this.info().cfi;
  },
  fractionOf(cfi) {
    return this.reader.cfiToFraction(cfi);
  },
  describe(cfi) {
    const f = this.reader.cfiToFraction(cfi);
    const label = this.reader.cfiToLabel(cfi);
    if (label && f !== null) {
      return `${label}, ${Math.round(f * 100)}%`;
    }

    return label || (f !== null ? `${Math.round(f * 100)}%` : "a saved place");
  },
  isAt(cfi) {
    return this.reader.isBookmarkVisible(cfi);
  },
  isPaged() {
    return true;
  },
  canSwipe() {
    return true;
  },
  goto(cfi) {
    return this.reader.display(cfi);
  },
  next() {
    this.reader.next();
  },
  prev() {
    this.reader.prev();
  },
  first() {
    const first = this.reader.book.spine.first();
    if (first) {
      this.reader.display(first.href);
    }
  },
  last() {
    if (!this.reader.locationsReady) {
      toast("Positions are still being calculated. Try again in a moment.");

      return;
    }
    this.reader.display(1);
  },
  scrubTo(value) {
    this.reader.display(Number(value) / 1000);
  },
  scrubPreview(value) {
    return `${Math.round(Number(value) / 10)}%`;
  },
  setSize(size) {
    const next = clamp(size, 70, 200);
    this.reader.settings.size = next;
    prefs.set("epubSize", next);
    this.reflow();
  },
  setFace(face) {
    this.reader.settings.face = face;
    prefs.set("epubFace", face);
    this.reflow();
  },
  reflow() {
    return this.reader.reflow().then(() => this.onchange && this.onchange());
  },
  zoom(dir) {
    this.setSize(this.size() + (dir > 0 ? 10 : -10));
  },
  theme(name) {
    if (frame.contentDocument) {
      frame.contentDocument.documentElement.dataset.theme = name;
      this.reader.apply();
    }
  },
  status() {
    const i = this.info();
    const f = i.fraction;
    const label = i.label || (i.sections ? `Section ${i.section} of ${i.sections}` : "");
    const ready = this.reader.locationsReady;

    return {
      label,
      fraction: f === null ? (i.sections ? Math.max(i.section - 1, 0) / i.sections : null) : f,
      scrub: {min: 0, max: 1000, value: f === null ? 0 : Math.round(f * 1000), enabled: ready},
      view: null,
      zoom: ""
    };
  }
};

const ADAPTERS = {pdf: pdfAdapter, djvu: djvuAdapter, epub: epubAdapter};

/* ---------- opening a book ---------- */

const requestInfo = () => {
  if (!socket || socket.readyState !== 1 || !state.book) {
    return;
  }
  if (state.book.path) {
    socket.send(`info path ${state.book.path}`);
  } else if (state.book.url) {
    socket.send(`info url ${state.book.url}`);
  }
};

let infoWaiters = [];
const infoArrived = () => (state.infoReceived ? Promise.resolve() : new Promise((resolve) => {
  infoWaiters.push(resolve);
  setTimeout(resolve, 2500);
}));

// what went wrong, in words that say what to do (status is the HTTP status of the preflight)
const explainStatus = async (status) => {
  const book = state.book;
  const where = book.path || book.url || "";
  if (Hosts.isHub) {
    const [title, text] = Hosts.explain(status);

    return [title, text, ""];
  }
  if (status === 404) {
    if (book.url) {
      return ["The web address did not answer", "The library could not download this book. Check your internet connection and that the address still works.", where];
    }
    await infoArrived();
    if (state.infoReceived && !book._id) {
      return ["This book is not in your library", "The server opens only books that are listed in the library. Add the book to the library, then open it again.", where];
    }

    return ["The file is not available", "The library lists this book but cannot read the file. If your books are on an external drive, connect it and wait until it is mounted, then try again.", where];
  }
  if (status === 400) {
    return ["This format cannot be opened", "The reader opens PDF, DjVu and EPUB files only.", where];
  }

  return ["The library server could not read the book", `The server answered with error ${status}. Try again, and restart the library if it keeps happening.`, where];
};

// On a host the address names only the book's id: the record says what it is
const EXT_OF_TYPE = {"application/pdf": "pdf", "application/epub+zip": "epub", "image/vnd.djvu": "djvu", "image/x-djvu": "djvu"};
const resolveHostBook = async () => {
  const book = state.book;
  try {
    const res = await Hosts.apiFetch(`api/book/${encodeURIComponent(book._id)}`);
    if (!res.ok) {
      const [title, text] = Hosts.explain(res.status);
      showProblem(title, text, "");

      return false;
    }
    const rec = await res.json();
    book.title = rec.title || book.title;
    book.authors = Array.isArray(rec.authors) ? rec.authors.join(", ") : (rec.authors || book.authors);
    const named = String(rec.format || rec.ext || "").toLowerCase();
    book.ext = /^(pdf|djvu|epub)$/.test(named) ? named : ((String(rec.filename || rec.title || "").match(/\.(pdf|djvu|epub)$/i) || [])[1] || "").toLowerCase();
  } catch(err) {
    showProblem("The library did not answer", "Check your connection and that the computer that holds these books is on. Then try again.");

    return false;
  }
  if (!book.ext) {
    // last resort: what the file says it is
    try {
      const probe = await fetch(book.fileUrl, {headers: {Range: "bytes=0-0"}});
      book.ext = EXT_OF_TYPE[(probe.headers.get("content-type") || "").split(";")[0].trim()] || "";
    } catch(err) {
      // the preflight below reports it
    }
  }
  showTitle();

  return true;
};

const openBook = async () => {
  await Hosts.ready;
  const book = state.book;
  if (book.hub && !book.ext && !await resolveHostBook()) {
    return;
  }
  const adapter = ADAPTERS[book.ext];
  if (!adapter) {
    showProblem("This format cannot be opened", "The reader opens PDF, DjVu and EPUB files only.", book.path || book.url);

    return;
  }
  showTitle();
  setState("loading");
  $("#loadingText").textContent = "Fetching the file from the library.";

  // check the file first: the viewers show poor errors for a missing file
  try {
    // through a host: a one-byte GET (the relay serves reads, not HEAD)
    const head = Hosts.isHub ? await fetch(book.fileUrl, {headers: {Range: "bytes=0-0"}}) : await fetch(book.fileUrl, {method: "HEAD"});
    if (!head.ok) {
      const [title, text, detail] = await explainStatus(head.status);
      showProblem(title, text, detail);

      return;
    }
  } catch(err) {
    showProblem("The library server did not answer", "Check that the library app is running on this computer, and that this device is on the same network. Then try again.");

    return;
  }

  $("#loadingText").textContent = "Preparing the pages.";
  state.adapter = adapter;
  app.dataset.kind = book.ext;
  adapter.onchange = render;
  try {
    await adapter.load(book.fileUrl);
  } catch(err) {
    console.log("Could not open the book:", err.message);
    showProblem("The file was found but could not be read", "It may be damaged, or not a valid " + book.ext.toUpperCase() + " file. Open it in another app to check, or replace the file.", book.path || book.url);

    return;
  }
  state.ready = true;
  setState("reading");
  applyTheme(prefs.get("theme", "day"));
  buildContents();
  render();
  showChrome();
  offerBookmark();
  // pull the keyboard into the page, not into a viewer toolbar
  document.activeElement && document.activeElement.blur && document.activeElement.blur();
  frame.contentWindow.focus();
};

// The book is named by `?path=<path>` or `?url=<address>` (decoded once, as usual).
// Older links (and the VR room) use `?file=<origin>/viewer.html?mode=read&path=<escaped path>`.
const bookKey = (book) => book.path || book.url || book.key;
const handoffKey = (key) => `book:${key}`;

const parseHostBookFromURL = () => {
  const id = new URLSearchParams(document.location.search).get("file");
  if (!id) {
    return null;
  }
  const book = {hub: true, _id: id, ext: "", key: `${Hosts.hostId}:${id}`, fileUrl: Hosts.urls.file(id)};
  try {
    const known = JSON.parse(localStorage.getItem(handoffKey(book.key)) || "null");
    if (known && Date.now() - known.t < 60000) {
      book.title = known.title || undefined;
      book.authors = known.authors || undefined;
      book.coverUrl = known.cover ? Hosts.urls.cover(id) : undefined;
    }
  } catch(err) {
    // no hand-off: the title arrives with the record
  }

  return book;
};

const parseBookFromURL = () => {
  if (Hosts.isHub) {
    return parseHostBookFromURL();
  }
  const params = new URLSearchParams(document.location.search);
  let kind = null;
  let value = "";
  let raw = "";
  if (params.get("path") || params.get("url")) {
    kind = params.get("path") ? "path" : "url";
    value = params.get(kind);
    raw = escape(value);
  } else {
    const file = document.location.search.substring(1).replace("file=", "");
    if (file.match("&path=")) {
      kind = "path";
    } else if (file.match("&url=")) {
      kind = "url";
    }
    if (!kind) {
      return null;
    }
    raw = file.split("&").pop().replace(`${kind}=`, "");
    value = unescape(raw);
  }
  const ext = (value.match(/\.(pdf|djvu|epub)(?:[?#]|$)/i) || [])[1];
  const book = {ext: ext ? ext.toLowerCase() : "", fileUrl: `${location.origin}/viewer.html?mode=read&${kind}=${raw}`};
  book[kind] = value;
  // what the list already knows (title, authors, cover), left in localStorage just before the window opened
  try {
    const known = JSON.parse(localStorage.getItem(handoffKey(value)) || "null");
    if (known && Date.now() - known.t < 60000) {
      book.title = known.title || undefined;
      book.authors = known.authors || undefined;
      book.coverUrl = known.cover ? `${location.origin}/?mode=cover&${kind}=${raw}` : undefined;
    }
  } catch(err) {
    // no hand-off: the title arrives with the record
  }

  return book;
};

/* ---------- epub contents ---------- */

// The contents panel, from the book's own table of contents (an epub's, a pdf's outline, a djvu's bookmarks).
// The button is shown only when the book has one.
const buildContents = async () => {
  const a = state.adapter;
  const button = $("#contentsBtn");
  const list = $("#toc");
  let items = [];
  if (a && typeof a.contents === "function") {
    try {
      items = await a.contents();
    } catch(err) {
      console.log("No table of contents:", err.message);
    }
  }
  if (a !== state.adapter) {
    return; // another book was opened meanwhile
  }
  items = (items || []).filter((item) => item.label && item.label.trim());
  button.hidden = items.length === 0;
  list.textContent = "";
  items.forEach((item) => {
    const li = document.createElement("li");
    li.style.setProperty("--level", String(Math.min(item.level, 4)));
    li.className = item.level ? "toc--sub" : "";
    const b = document.createElement("button");
    b.type = "button";
    b.textContent = item.label.trim();
    if (item.current) {
      b.setAttribute("aria-current", "true");
    }
    b.addEventListener("click", () => {
      item.go();
      closePanels();
      hideChromeSoon();
    });
    li.append(b);
    list.append(li);
  });
};

/* ---------- notes ---------- */
// A note is {id, at, mark, text, created, modified}. `at` is null for the whole book, otherwise a position
// in the same form as the bookmark. The mark says what the note does; the first two are in the book's
// voice (what it says, what a part does in its argument), the others in the reader's.

const NOTE_MARKS = [
  {id: "says", glyph: "=", name: "Says", voice: "book", hint: "What the book says, in my words"},
  {id: "role", glyph: "§", name: "Role", voice: "book", hint: "What this part does in the argument"},
  {id: "question", glyph: "?", name: "Question", voice: "mine", hint: "Something to look up or check"},
  {id: "agree", glyph: "!", name: "Agree", voice: "mine", hint: "A strong point"},
  {id: "disagree", glyph: "✗", name: "Disagree", voice: "mine", hint: "A weak point or a contradiction"},
  {id: "link", glyph: "→", name: "Connects", voice: "mine", hint: "Connects to another book, or to my own life"},
  {id: "idea", glyph: "*", name: "My idea", voice: "mine", hint: "A new idea the book triggered"}
];
const markById = (id) => NOTE_MARKS.find((m) => m.id === id) || NOTE_MARKS[NOTE_MARKS.length - 1];
const SUMMARY_OUTLINE = "Thesis:\n\nStructure:\n\nVerdict:\n\nOpen questions:\n";

const noteUI = {
  scope: "page", // page | book | all
  filter: new Set(),
  mark: prefs.get("noteMark", "idea"),
  anchor: "here", // here | book | keep
  editing: null, // id of the note being edited
  busy: false,
  signature: "",
  seq: 0,
  waiting: new Map()
};

const allNotes = () => (state.book && Array.isArray(state.book.notes) ? state.book.notes : []);

// position of a note in the adapter's terms, or null for the whole book / a position that no longer exists
const notePosition = (note) => {
  if (note.at === null || note.at === undefined || !state.adapter) {
    return null;
  }

  return state.adapter.parseBookmark(String(note.at));
};

const isWholeBook = (note) => note.at === null || note.at === undefined;
const isHere = (note) => {
  const p = notePosition(note);

  return p !== null && state.adapter.isAt(p);
};

// "p. 12" for pages; the chapter for an epub (never a percentage)
const placeText = (position) => {
  const a = state.adapter;
  if (a.kind === "epub") {
    const label = a.reader.cfiToLabel(position);

    return label || "A place in the text";
  }

  return `p. ${position}`;
};

const placeLabel = (note) => {
  if (isWholeBook(note)) {
    return "Whole book";
  }
  const p = notePosition(note);

  return p === null ? "A place in the book" : placeText(p);
};

const sortedNotes = (list) => {
  const a = state.adapter;
  const key = (n) => {
    if (isWholeBook(n)) {
      return -1;
    }
    const p = notePosition(n);
    const f = p === null ? null : a.fractionOf(p);

    return f === null ? 2 : f;
  };

  return list.map((n) => ({n, k: key(n)}))
    .sort((x, y) => x.k - y.k || x.n.created - y.n.created)
    .map((x) => x.n);
};

const noteDate = (ms) => {
  const d = new Date(ms);
  const sameYear = d.getFullYear() === new Date().getFullYear();

  return d.toLocaleDateString(undefined, sameYear ? {day: "numeric", month: "short"} : {day: "numeric", month: "short", year: "numeric"});
};

const glyphEl = (mark) => {
  const g = document.createElement("span");
  g.className = "glyph";
  g.dataset.voice = mark.voice;
  g.dataset.g = mark.glyph;
  g.setAttribute("aria-hidden", "true");
  g.textContent = mark.glyph;

  return g;
};

/* --- talking to the server --- */

const noteCall = (op, input) => new Promise((resolve, reject) => {
  if (Hosts.isHub && !state.canWrite) {
    reject(new Error(READ_ONLY_TEXT));

    return;
  }
  if (!state.book || !state.book._id) {
    reject(new Error("This book is not in your library, so it cannot hold notes."));

    return;
  }
  if (Hosts.isHub) {
    // shared library: through the hub, which relays it to the host; the answer carries all the notes
    Hosts.post(`api/book/${encodeURIComponent(state.book._id)}/note`, {action: op, ...input})
      .then(async (res) => {
        if (!res.ok) {
          throw new Error(await hostError(res));
        }
        const rec = await res.json();
        if (state.book && state.book._id === rec._id) {
          state.book.notes = rec.notes;
          noteUI.signature = "";
          renderNotes();
        }
        resolve(rec.notes);
      })
      .catch((err) => reject(new Error(err.message || "The library did not answer. Nothing was saved.")));

    return;
  }
  if (!socket || socket.readyState !== 1) {
    reject(new Error("Not connected to the library. Nothing was saved."));

    return;
  }
  const id = `n${++noteUI.seq}`;
  const timer = setTimeout(() => {
    noteUI.waiting.delete(id);
    reject(new Error("The library did not answer. Nothing was saved."));
  }, 6000);
  noteUI.waiting.set(id, {resolve, reject, timer});
  socket.send(`note ${id} ${state.book._id} ${op} ${JSON.stringify(input)}`);
});

const onNotesMessage = (data) => {
  const waiter = noteUI.waiting.get(data.callbackId);
  if (waiter) {
    noteUI.waiting.delete(data.callbackId);
    clearTimeout(waiter.timer);
  }
  if (data.error) {
    if (waiter) {
      waiter.reject(new Error(data.error));
    }

    return;
  }
  if (state.book && state.book._id === data._id) {
    state.book.notes = data.notes;
    noteUI.signature = "";
    renderNotes();
  }
  if (waiter) {
    waiter.resolve(data.notes);
  }
};

/* --- what shows outside the panel: badge, marks in the margin, dots on the ledger --- */

const renderNotes = () => {
  const a = state.adapter;
  if (!a || !state.ready) {
    return;
  }
  const notes = allNotes();
  const here = notes.filter(isHere);
  const open = !$("#notesPanel").hidden;
  const signature = [notes.length, notes.map((n) => n.id + n.modified).join(), here.map((n) => n.id).join(), open, noteUI.scope,
    [...noteUI.filter].join(), noteUI.editing, a.kind, String(a.position())].join("|");
  if (signature === noteUI.signature) {
    return;
  }
  noteUI.signature = signature;

  const badge = $("#notesBadge");
  badge.hidden = notes.length === 0;
  badge.textContent = String(notes.length);
  $("#notesBtn").setAttribute("aria-label", notes.length ? `Notes, ${notes.length} in this book` : "Notes");

  // marks in the margin: up to four marks, then a count
  const margin = $("#margin");
  margin.textContent = "";
  margin.hidden = here.length === 0;
  if (here.length) {
    sortedNotes(here).slice(0, 4).forEach((n) => margin.append(glyphEl(markById(n.mark))));
    if (here.length > 4) {
      const more = document.createElement("span");
      more.className = "margin__more";
      more.textContent = `+${here.length - 4}`;
      margin.append(more);
    }
    margin.setAttribute("aria-label", `${here.length} ${here.length === 1 ? "note" : "notes"} on this page. Open the notes.`);
  }

  // dots along the ledger: one per place, with a count when several notes share it
  const dots = $("#ledgerNotes");
  dots.textContent = "";
  const places = new Map();
  notes.forEach((n) => {
    const p = notePosition(n);
    const f = p === null ? null : a.fractionOf(p);
    if (f === null) {
      return;
    }
    const key = String(n.at);
    const place = places.get(key) || {f, p, list: []};
    place.list.push(n);
    places.set(key, place);
  });
  places.forEach((place) => {
    const dot = document.createElement("button");
    dot.type = "button";
    dot.tabIndex = -1;
    dot.className = "ledger__note";
    dot.dataset.voice = place.list.some((n) => markById(n.mark).voice === "mine") ? "mine" : "book";
    if (place.list.length > 1) {
      dot.dataset.count = String(place.list.length);
    }
    dot.style.left = `${place.f * 100}%`;
    dot.title = `${place.list.length} ${place.list.length === 1 ? "note" : "notes"}, ${placeText(place.p)}`;
    dot.addEventListener("click", (e) => {
      e.stopPropagation();
      a.goto(place.p);
    });
    dots.append(dot);
  });

  if (open) {
    renderNotePanel();
  }
};

/* --- the panel --- */

const filteredNotes = () => allNotes().filter((n) => noteUI.filter.size === 0 || noteUI.filter.has(n.mark));

const scopedNotes = () => {
  const list = filteredNotes();
  if (noteUI.scope === "page") {
    return list.filter(isHere);
  }
  if (noteUI.scope === "book") {
    return list.filter(isWholeBook);
  }

  return list;
};

const hereLabel = () => {
  const a = state.adapter;
  const value = a.position();
  if (value === null || value === undefined) {
    return "This page";
  }

  return placeText(a.parseBookmark(String(value)));
};

const buildMarkPickers = () => {
  const box = $("#noteMarks");
  box.textContent = "";
  [["book", "The book says"], ["mine", "I think"]].forEach(([voice, caption]) => {
    const group = document.createElement("div");
    group.className = "marks__group";
    group.setAttribute("role", "radiogroup");
    group.setAttribute("aria-label", caption);
    const cap = document.createElement("span");
    cap.className = "marks__caption";
    cap.setAttribute("aria-hidden", "true");
    cap.textContent = caption;
    group.append(cap);
    NOTE_MARKS.filter((m) => m.voice === voice).forEach((m) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "mark";
      b.dataset.mark = m.id;
      b.setAttribute("role", "radio");
      b.title = m.hint;
      b.setAttribute("aria-label", `${m.name}: ${m.hint}`);
      const name = document.createElement("span");
      name.className = "mark__name";
      name.textContent = m.name;
      b.append(glyphEl(m), name);
      b.addEventListener("click", () => {
        noteUI.mark = m.id;
        prefs.set("noteMark", m.id);
        syncForm();
      });
      group.append(b);
    });
    box.append(group);
  });

  const filter = $("#noteFilter");
  filter.textContent = "";
  NOTE_MARKS.forEach((m) => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "mark";
    b.dataset.mark = m.id;
    b.title = `Only show: ${m.name}. ${m.hint}`;
    b.setAttribute("aria-label", `Only show ${m.name}`);
    b.setAttribute("aria-pressed", "false");
    const count = document.createElement("span");
    count.className = "count";
    b.append(glyphEl(m), count);
    b.addEventListener("click", () => {
      if (noteUI.filter.has(m.id)) {
        noteUI.filter.delete(m.id);
      } else {
        noteUI.filter.add(m.id);
      }
      noteUI.signature = "";
      renderNotes();
    });
    filter.append(b);
  });
};

const syncForm = () => {
  document.querySelectorAll("#noteMarks .mark").forEach((b) => {
    b.setAttribute("aria-checked", String(b.dataset.mark === noteUI.mark));
  });
  const editing = noteUI.editing ? allNotes().find((n) => n.id === noteUI.editing) : null;
  const keep = $("#noteAnchor [data-anchor=keep]");
  const here = $("#noteAnchor [data-anchor=here]");
  const keepable = Boolean(editing) && !isWholeBook(editing) && !isHere(editing);
  keep.hidden = !keepable;
  if (keepable) {
    keep.textContent = placeLabel(editing);
  } else if (noteUI.anchor === "keep") {
    noteUI.anchor = "here";
  }
  here.textContent = keepable ? `Here, ${hereLabel()}` : `Here, ${hereLabel()}`;
  document.querySelectorAll("#noteAnchor .seg").forEach((b) => {
    b.setAttribute("aria-checked", String(b.dataset.anchor === noteUI.anchor));
  });
  $("#noteFormTitle").textContent = editing ? "Edit note" : "New note";
  $("#noteSave").textContent = editing ? "Save" : "Add";
  $("#noteCancel").hidden = !editing;
  const text = $("#noteText");
  $("#noteForm").dataset.open = String(Boolean(editing) || text.value.trim() !== "");
  $("#noteOutline").hidden = !(noteUI.anchor === "book" && text.value.trim() === "");
  text.placeholder = noteUI.anchor === "book"
    ? "A note on the whole book: thesis, structure, verdict"
    : "Write a note";
};

const noteAnchorValue = () => {
  if (noteUI.anchor === "book") {
    return null;
  }
  if (noteUI.anchor === "keep") {
    const editing = allNotes().find((n) => n.id === noteUI.editing);

    return editing ? editing.at : null;
  }
  const value = state.adapter.position();

  return value === null || value === undefined ? null : String(value);
};

const showNoteError = (message) => {
  const el = $("#noteError");
  el.hidden = !message;
  el.textContent = message || "";
};

const resetForm = () => {
  noteUI.editing = null;
  noteUI.anchor = noteUI.scope === "book" ? "book" : "here";
  $("#noteText").value = "";
  $("#noteText").style.height = "";
  showNoteError("");
  syncForm();
};

const startEdit = (note) => {
  noteUI.editing = note.id;
  noteUI.anchor = isWholeBook(note) ? "book" : (isHere(note) ? "here" : "keep");
  noteUI.mark = note.mark;
  $("#noteText").value = note.text;
  showNoteError("");
  noteUI.signature = "";
  syncForm();
  renderNotes();
  $("#noteText").focus();
};

const submitNote = async (event) => {
  event.preventDefault();
  if (noteUI.busy) {
    return;
  }
  const text = $("#noteText").value;
  if (text.trim() === "") {
    showNoteError("Write something first.");
    $("#noteText").focus();

    return;
  }
  const at = noteAnchorValue();
  if (noteUI.anchor !== "book" && at !== null && /\s/.test(at)) {
    showNoteError("This place cannot hold a note. Attach it to the whole book instead.");

    return;
  }
  noteUI.busy = true;
  $("#noteSave").disabled = true;
  showNoteError("");
  const editing = noteUI.editing;
  try {
    if (editing) {
      await noteCall("edit", {id: editing, at, mark: noteUI.mark, text});
    } else {
      await noteCall("add", {at, mark: noteUI.mark, text});
    }
    toast(editing ? "Note saved." : "Note added.");
    if (!editing && at !== null && noteUI.scope === "book") {
      noteUI.scope = "page";
      syncScope();
    }
    if (!editing && at === null && noteUI.scope === "page") {
      noteUI.scope = "book";
      syncScope();
    }
    resetForm();
  } catch(err) {
    showNoteError(err.message);
  } finally {
    noteUI.busy = false;
    $("#noteSave").disabled = false;
    noteUI.signature = "";
    renderNotes();
  }
};

const deleteNote = async (note) => {
  try {
    await noteCall("remove", {id: note.id});
  } catch(err) {
    toast(err.message, {error: true});

    return;
  }
  if (noteUI.editing === note.id) {
    resetForm();
  }
  toast("Note deleted.", {
    action: {
      label: "Undo",
      run: () => {
        noteCall("add", {id: note.id, created: note.created, at: note.at === undefined ? null : note.at, mark: note.mark, text: note.text})
          .catch((err) => toast(err.message, {error: true}));
      }
    }
  });
};

const noteItem = (note) => {
  const mark = markById(note.mark);
  const li = document.createElement("li");
  li.className = "note";
  li.dataset.voice = mark.voice;
  li.dataset.editing = String(noteUI.editing === note.id);

  const main = document.createElement("div");
  main.className = "note__main";
  const meta = document.createElement("p");
  meta.className = "note__meta";
  const where = document.createElement("button");
  where.type = "button";
  where.className = "note__where";
  where.textContent = placeLabel(note);
  const position = notePosition(note);
  if (position === null || state.adapter.isAt(position)) {
    where.disabled = true;
  } else {
    where.title = "Go to this place";
    where.addEventListener("click", () => {
      state.adapter.goto(position);
    });
  }
  const kind = document.createElement("span");
  kind.textContent = `${mark.name}, ${mark.voice === "book" ? "from the book" : "mine"}, ${noteDate(note.created)}`;
  meta.append(where, kind);

  const text = document.createElement("p");
  text.className = "note__text";
  text.textContent = note.text;

  const actions = document.createElement("div");
  actions.className = "note__actions";
  const edit = document.createElement("button");
  edit.type = "button";
  edit.textContent = "Edit";
  edit.addEventListener("click", () => startEdit(note));
  const del = document.createElement("button");
  del.type = "button";
  del.textContent = "Delete";
  del.addEventListener("click", () => deleteNote(note));
  actions.append(edit, del);

  main.append(meta, text, actions);
  li.append(glyphEl(mark), main);

  return li;
};

const syncScope = () => {
  const notes = filteredNotes();
  const counts = {page: notes.filter(isHere).length, book: notes.filter(isWholeBook).length, all: notes.length};
  const labels = {page: "This page", book: "Whole book", all: "All"};
  document.querySelectorAll("#noteScope .seg").forEach((b) => {
    const scope = b.dataset.scope;
    b.setAttribute("aria-checked", String(scope === noteUI.scope));
    b.textContent = labels[scope];
    const count = document.createElement("b");
    count.textContent = String(counts[scope]);
    b.append(count);
  });
};

const EMPTY_TEXT = {
  page: "No notes on this page yet. Write the first one above.",
  book: "No notes on the whole book yet. When you finish, say what the thesis is, how the book is built, what you make of it and what stays open.",
  all: "No notes in this book yet."
};

const renderNotePanel = () => {
  syncForm();
  syncScope();
  const all = allNotes();
  document.querySelectorAll("#noteFilter .mark").forEach((b) => {
    const n = all.filter((x) => x.mark === b.dataset.mark).length;
    b.setAttribute("aria-pressed", String(noteUI.filter.has(b.dataset.mark)));
    b.dataset.empty = String(n === 0);
    b.querySelector(".count").textContent = String(n);
    b.setAttribute("aria-label", `Only show ${markById(b.dataset.mark).name}, ${n} in this book`);
  });
  const state_ = $("#noteFilterState");
  state_.hidden = noteUI.filter.size === 0;
  if (noteUI.filter.size) {
    $("#noteFilterText").textContent = `Showing only ${[...noteUI.filter].map((id) => markById(id).name).join(", ")}`;
  }
  const list = $("#noteList");
  list.textContent = "";
  const shown = sortedNotes(scopedNotes());
  shown.forEach((n) => list.append(noteItem(n)));
  const empty = $("#noteEmpty");
  empty.hidden = shown.length > 0;
  if (shown.length === 0) {
    empty.textContent = noteUI.filter.size ? "No notes with these marks here. Press a mark again to stop filtering." : EMPTY_TEXT[noteUI.scope];
  }
};

const notesAsMarkdown = () => {
  const book = state.book;
  const lines = [`# Notes on ${book.title || fileName(book.path || book.url) || "Untitled"}`];
  if (book.authors) {
    lines.push("", book.authors);
  }
  let heading = null;
  sortedNotes(filteredNotes()).forEach((n) => {
    const place = placeLabel(n);
    if (place !== heading) {
      heading = place;
      lines.push("", `## ${place}`, "");
    }
    const mark = markById(n.mark);
    const body = n.text.trim().split("\n").join("\n  ");
    lines.push(`- ${mark.glyph} **${mark.name}**: ${body}`);
  });

  return `${lines.join("\n")}\n`;
};

const copyText = async (text) => {
  try {
    await navigator.clipboard.writeText(text);

    return true;
  } catch(err) {
    const area = document.createElement("textarea");
    area.value = text;
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.append(area);
    area.select();
    const ok = document.execCommand("copy");
    area.remove();

    return ok;
  }
};

const copyNotes = async () => {
  if (filteredNotes().length === 0) {
    toast("There are no notes to copy.");

    return;
  }
  const n = filteredNotes().length;
  const ok = await copyText(notesAsMarkdown());
  toast(ok ? `Copied ${n} ${n === 1 ? "note" : "notes"} as Markdown.` : "Could not copy to the clipboard.", {error: !ok});
};

const openNotes = ({focus = true} = {}) => {
  if (!state.ready) {
    return;
  }
  if ($("#notesPanel").hidden) {
    noteUI.scope = isHere({at: state.adapter.position()}) || allNotes().some(isHere) ? "page" : (allNotes().length ? "all" : "page");
    noteUI.anchor = "here";
    togglePanel($("#notesPanel"), $("#notesBtn"));
    noteUI.signature = "";
    renderNotes();
  }
  if (focus) {
    $("#noteText").focus();
  }
};

const wireNotes = () => {
  buildMarkPickers();
  $("#noteForm").addEventListener("submit", submitNote);
  $("#noteText").addEventListener("input", () => {
    const t = $("#noteText");
    t.style.height = "auto";
    t.style.height = `${Math.min(t.scrollHeight + 2, window.innerHeight * 0.4)}px`;
    syncForm();
  });
  $("#noteFilterClear").addEventListener("click", () => {
    noteUI.filter.clear();
    noteUI.signature = "";
    renderNotes();
  });
  $("#noteText").addEventListener("keydown", (e) => {
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
      submitNote(e);
    }
  });
  $("#noteCancel").addEventListener("click", resetForm);
  $("#noteOutline").addEventListener("click", () => {
    $("#noteText").value = SUMMARY_OUTLINE;
    syncForm();
    $("#noteText").focus();
    $("#noteText").setSelectionRange(7, 7);
  });
  document.querySelectorAll("#noteAnchor .seg").forEach((b) => {
    b.addEventListener("click", () => {
      noteUI.anchor = b.dataset.anchor;
      syncForm();
    });
  });
  document.querySelectorAll("#noteScope .seg").forEach((b) => {
    b.addEventListener("click", () => {
      noteUI.scope = b.dataset.scope;
      if (!noteUI.editing) {
        noteUI.anchor = noteUI.scope === "book" ? "book" : "here";
      }
      noteUI.signature = "";
      renderNotes();
    });
  });
  $("#notesBtn").addEventListener("click", () => {
    if ($("#notesPanel").hidden) {
      openNotes({focus: false});
    } else {
      closePanels();
    }
  });
  $("#margin").addEventListener("click", () => {
    noteUI.scope = "page";
    openNotes({focus: false});
  });
  $("#notesCopy").addEventListener("click", copyNotes);
};

/* ---------- websocket ---------- */

const setConnection = (name, text) => {
  $("#connection").dataset.connection = name;
  $("#connectionText").textContent = text;
};

const liveServerSocket = async () => {
  const ws = await waitFor(() => window.LiveServerWebsocket, {timeout: 10000, step: 100, what: "the live server socket"});

  return ws;
};

const openFromMessage = (data) => {
  // path and url arrive already escaped once by the sender; a url is escaped again for the query string
  let query;
  if (data.path) {
    query = `path=${encodeURIComponent(unescape(data.path))}`;
  } else if (data.url) {
    query = `url=${encodeURIComponent(data.url)}`;
  } else {
    console.log("WARNING: open message without a path or a url");

    return;
  }
  location.assign(`${location.origin}/viewer.html?${query}`);
};

const onSocketMessage = (msg) => {
  if (msg.data === "connected") {
    return;
  }
  let data;
  try {
    data = JSON.parse(msg.data);
  } catch(err) {
    console.log("socket message:", msg.data);

    return;
  }
  switch(data.type) {
  case "echo":
    console.log(data);
    break;
  case "open":
    openFromMessage(data);
    break;
  case "info":
    onInfo(data);
    break;
  case "notes":
    onNotesMessage(data);
    break;
  default:
    console.log("Unknown message:", data);
  }
};

const onInfo = (data) => {
  state.infoReceived = true;
  infoWaiters.forEach((resolve) => resolve());
  infoWaiters = [];
  if (!state.book || data.data === null || typeof data.data !== "object") {
    return;
  }
  const rec = data.data;
  state.book._id = rec._id;
  state.book.title = rec.title || state.book.title;
  state.book.authors = rec.authors || state.book.authors;
  state.book.notes = Array.isArray(rec.notes) ? rec.notes : [];
  noteUI.signature = "";
  if (state.pendingBookmark !== null) {
    if (String(rec.bookmark) === state.pendingBookmark) {
      state.pendingBookmark = null;
      clearTimeout(saveBookmark.check);
      state.book.bookmark = rec.bookmark;
    } else {
      // the write may not have landed yet: ask again, and keep the local value meanwhile
      setTimeout(requestInfo, 700);
    }
  } else {
    state.book.bookmark = rec.bookmark;
  }
  showTitle();
  render();
  offerBookmark();
};

const initSocket = async () => {
  try {
    socket = await liveServerSocket();
  } catch(err) {
    setConnection("lost", "Cannot reach the library server. Books chosen in the VR room will not arrive.");

    return;
  }
  const update = () => {
    if (socket.readyState === 1) {
      setConnection("connected", "Connected to the library");
    } else {
      setConnection("lost", "Connection to the library lost. Reload this page when the server is back.");
      if (state.ready) {
        toast("Connection to the library lost. Bookmarks cannot be saved.", {error: true});
      }
    }
  };
  socket.addEventListener("open", update);
  socket.addEventListener("close", update);
  socket.addEventListener("error", update);
  update();
  socket.send(`echo ${JSON.stringify({msg: "Got socket"})}`);

  const originalOnmessageFn = socket.onmessage;
  socket.onmessage = (msg) => {
    if (originalOnmessageFn) {
      originalOnmessageFn(msg);
    }
    onSocketMessage(msg);
  };
  requestInfo();
};

/* ---------- wiring ---------- */

const LIST_URL = Hosts.isHub ? Hosts.urls.list() : "/list.html";

const goBack = () => {
  if (window.opener && !window.opener.closed) {
    window.close();
    // some webviews refuse to close a window: fall through to the list
    setTimeout(() => location.assign(LIST_URL), 250);

    return;
  }
  location.assign(LIST_URL);
};

const togglePanel = (panel, button) => {
  const willOpen = panel.hidden;
  closePanels();
  panel.hidden = !willOpen;
  button.setAttribute("aria-expanded", String(willOpen));
  if (willOpen) {
    showChrome();
    const first = panel.querySelector("button");
    if (first) {
      first.focus({preventScroll: true});
    }
  }
};

const wire = () => {
  wireNotes();
  $("#back").addEventListener("click", goBack);
  $("#ribbon").addEventListener("click", saveBookmark);
  $("#goto").addEventListener("click", goToBookmark);
  $("#prev").addEventListener("click", () => turn(-1));
  $("#next").addEventListener("click", () => turn(1));
  $("#zoomIn").addEventListener("click", () => state.adapter.zoom(1));
  $("#zoomOut").addEventListener("click", () => state.adapter.zoom(-1));
  $("#viewA").addEventListener("click", () => state.adapter.setView(state.adapter.views[0].id));
  $("#viewB").addEventListener("click", () => state.adapter.setView(state.adapter.views[1].id));
  $("#displayBtn").addEventListener("click", () => togglePanel($("#displayPanel"), $("#displayBtn")));
  $("#contentsBtn").addEventListener("click", async () => {
    if ($("#contentsPanel").hidden) {
      await buildContents(); // refreshed on opening, to mark the current section
    }
    togglePanel($("#contentsPanel"), $("#contentsBtn"));
  });
  $("#problemRetry").addEventListener("click", () => location.reload());
  // in a window opened from the list the way out is to close it; in a tab, go back to the list
  if (window.opener && !window.opener.closed) {
    const link = $("#problemBack");
    link.textContent = "Close window";
    link.removeAttribute("href");
    link.setAttribute("role", "button");
    link.tabIndex = 0;
    link.addEventListener("click", goBack);
    link.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        goBack();
      }
    });
  }
  $("#ledger").addEventListener("click", toggleChrome);

  const scrub = $("#scrub");
  scrub.addEventListener("input", () => {
    if (state.adapter) {
      $("#where").textContent = state.adapter.scrubPreview(scrub.value);
    }
  });
  scrub.addEventListener("change", () => state.adapter && state.adapter.scrubTo(scrub.value));

  document.querySelectorAll("[data-theme-choice]").forEach((b) => {
    b.addEventListener("click", () => applyTheme(b.dataset.themeChoice));
  });
  document.querySelectorAll("[data-face-choice]").forEach((b) => {
    b.addEventListener("click", () => {
      state.adapter.setFace(b.dataset.faceChoice);
      document.querySelectorAll("[data-face-choice]").forEach((o) => {
        o.setAttribute("aria-checked", String(o === b));
      });
    });
  });
  $("#sizeUp").addEventListener("click", () => state.adapter.setSize(state.adapter.size() + 10));
  $("#sizeDown").addEventListener("click", () => state.adapter.setSize(state.adapter.size() - 10));

  // chrome stays up while it is used, and appears with keyboard focus
  [$("#top"), $("#dock"), $("#displayPanel"), $("#contentsPanel"), $("#notesPanel")].forEach((el) => {
    el.addEventListener("focusin", showChrome);
    el.addEventListener("pointerdown", showChrome);
  });
  document.addEventListener("mousemove", (e) => {
    if (e.clientY < 70 || e.clientY > window.innerHeight - 110) {
      showChrome();
    }
  }, {passive: true});
  document.addEventListener("keydown", onKey);
  window.addEventListener("resize", () => state.adapter && state.ready && render());

  applyTheme(prefs.get("theme", window.matchMedia("(prefers-color-scheme: dark)").matches ? "night" : "day"));
  const face = prefs.get("epubFace", "serif");
  document.querySelectorAll("[data-face-choice]").forEach((o) => {
    o.setAttribute("aria-checked", String(o.dataset.faceChoice === face));
  });
};

// shared library: the notes and bookmark of the book (any valid token may read them), and whether this token may write
const loadHostInfo = async () => {
  const book = state.book;
  try {
    const [res, who] = await Promise.all([Hosts.apiFetch(`api/book/${encodeURIComponent(book._id)}/info`), Hosts.whoami()]);
    state.canWrite = who.write;
    if (res.ok) {
      const rec = await res.json();
      if (state.book === book && rec._id === book._id) {
        book.notes = Array.isArray(rec.notes) ? rec.notes : [];
        book.bookmark = rec.bookmark;
        noteUI.signature = "";
      }
    }
  } catch(err) {
    // the book still opens, without its notes
  }
  state.infoReceived = true;
  infoWaiters.forEach((resolve) => resolve());
  infoWaiters = [];
  render();
  offerBookmark();
};

// tell the list which book this window shows, so that it can mark it as open
const announceOpen = () => {
  if (typeof BroadcastChannel === "undefined" || !state.book || !bookKey(state.book)) {
    return;
  }
  const channel = new BroadcastChannel("library-readers");
  const key = bookKey(state.book);
  const say = (type) => channel.postMessage({type, key});
  say("open");
  channel.addEventListener("message", ({data}) => {
    if (data && data.type === "hello") {
      say("open");
    }
  });
  window.addEventListener("pagehide", () => say("closed"));
};

const init = () => {
  if (Hosts.isHub) {
    document.querySelectorAll('a[href="/list.html"]').forEach((link) => link.setAttribute("href", LIST_URL));
  }
  wire();
  state.book = parseBookFromURL();
  announceOpen();
  if (state.book) {
    openBook();
  } else {
    setState("waiting");
    document.title = "Waiting for a book";
  }
  if (Hosts.isHub) {
    // the live socket belongs to a local server; a host is read through its api only
    if (state.book) {
      loadHostInfo();
    }
    setConnection("connected", "Reading from a shared library");
    // the 3D room of this visitor (same token) can ask this page to open a book
    Hosts.events.onState((up) => {
      if (up) {
        setConnection("connected", state.book ? "Connected: a book chosen in the 3D room will open here" : "Connected: waiting for a book from the 3D room");
      } else {
        setConnection("connected", "Reading from a shared library");
      }
    });
    Hosts.events.on(({bookId}) => {
      location.assign(Hosts.urls.viewer(bookId));
    });
    Hosts.events.connect();
  } else {
    initSocket();
  }
};

init();
