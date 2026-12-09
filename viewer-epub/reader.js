// reader.js
// client-side code
// Drives epub.js for the reader shell (../viewer.js). The shell sets
// data-theme on <html>, then calls reader.start(settings) and reader.apply().

const params = new URLSearchParams(document.location.search.substring(1));
// the whole query after "file=" is the book url (it has its own "?" and "&")
const bookUrl = document.location.search.replace("?file=", "");

const FACES = {
  serif: "\"Iowan Old Style\", \"Palatino Linotype\", Palatino, \"Book Antiqua\", Georgia, serif",
  sans: "\"Avenir Next\", \"Helvetica Neue\", \"Segoe UI\", system-ui, sans-serif"
};
const BASE_PX = 20; // text size at 100%
const MEASURE_EM = 33; // column width in em: about 66 characters of a serif face at 20px
const PAD_X = 20;
const PAD_Y = 28;

const reader = {
  book: null,
  rendition: null,
  settings: {size: 100, face: "serif"},
  toc: [],
  docs: [],
  locationsReady: false,
  metadata: null,
  error: null,
  started: false,
  onrelocated: null,
  onlocations: null,
  onContent: null
};
window.reader = reader;

const cssVar = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

const fontPx = () => BASE_PX * reader.settings.size / 100;

const columnSize = () => {
  const width = Math.max(240, Math.min(window.innerWidth - 2 * PAD_X, Math.round(fontPx() * MEASURE_EM)));
  const height = Math.max(200, window.innerHeight - 2 * PAD_Y);

  return {width, height};
};

const flattenToc = (items, level, out) => {
  items.forEach((item) => {
    out.push({label: (item.label || "").trim(), href: item.href, level});
    if (item.subitems && item.subitems.length) {
      flattenToc(item.subitems, level + 1, out);
    }
  });

  return out;
};

const registerStyles = () => {
  const text = cssVar("--text");
  const soft = cssVar("--text-soft");
  const face = FACES[reader.settings.face];
  const px = fontPx();
  const {width, height} = columnSize();
  const narrow = width < 440;
  const rules = {
    "html": {
      "-webkit-text-size-adjust": "none !important",
      // same colour scheme as the page around it, or the browser paints the frame opaque
      "color-scheme": `${getComputedStyle(document.documentElement).colorScheme} !important`,
      "background": "transparent !important"
    },
    "body": {
      "margin": "0 !important",
      "padding": "0 !important",
      "background": "transparent !important",
      "color": `${text} !important`,
      "font-family": `${face} !important`,
      "font-size": `${px}px !important`,
      "line-height": "1.55 !important",
      // calm ragged edge on a wide column; hyphenate only when the column is narrow
      "hyphens": narrow ? "auto" : "manual",
      "-webkit-hyphens": narrow ? "auto" : "manual",
      "text-rendering": "optimizeLegibility",
      "-webkit-font-smoothing": "antialiased"
    },
    "p, li, dd, blockquote, td, div, span, em, strong, i, b": {
      "color": `${text} !important`,
      "font-family": "inherit"
    },
    "p, li, dd, td, th, div": {
      "font-size": "inherit !important"
    },
    "p, li, dd, blockquote, div": {
      "line-height": "1.55 !important",
      "text-align": "left !important",
      "orphans": "2",
      "widows": "2"
    },
    "h1, h2, h3, h4, h5, h6": {
      "color": `${text} !important`,
      "font-family": `${FACES.serif} !important`,
      "line-height": "1.2 !important",
      "hyphens": "manual",
      "text-align": "left !important",
      "break-after": "avoid"
    },
    "a, a:visited": {
      "color": `${text} !important`,
      "text-decoration-color": `${soft} !important`,
      "text-underline-offset": "0.18em"
    },
    "img, svg, image, video": {
      "max-width": "100% !important",
      "max-height": `${Math.round(height * 0.92)}px !important`,
      "height": "auto !important",
      "object-fit": "contain"
    },
    "::selection": {
      "background": "rgba(246, 221, 107, 0.55)"
    },
    "pre, code": {
      "font-size": "0.88em !important",
      "white-space": "pre-wrap !important",
      "color": `${text} !important`
    }
  };
  reader.rendition.themes.register("reader", rules);
  reader.rendition.themes.select("reader");
};

reader.apply = () => {
  if (!reader.rendition) {
    return;
  }
  document.body.style.background = cssVar("--page");
  registerStyles();
  const {width, height} = columnSize();
  const el = document.querySelector("#viewer");
  el.style.width = `${width}px`;
  el.style.height = `${height}px`;
  el.style.marginTop = `${PAD_Y}px`;
  if (reader.rendition.manager) {
    reader.rendition.resize(width, height);
  }
};

// where the reader is: chapter label, position as a fraction when known
reader.info = () => {
  const loc = reader.rendition && reader.rendition.currentLocation();
  if (!loc || !loc.start) {
    return null;
  }
  const href = (loc.start.href || "").split("#")[0];
  let label = "";
  reader.toc.forEach((item) => {
    if (item.href.split("#")[0] === href) {
      label = item.label;
    }
  });
  let fraction = null;
  if (reader.locationsReady) {
    fraction = reader.book.locations.percentageFromCfi(loc.start.cfi);
  }
  const spine = reader.book.spine;
  const index = spine && spine.items ? spine.items.findIndex((it) => it.href === loc.start.href) : -1;

  return {
    cfi: loc.start.cfi,
    href,
    label,
    fraction,
    section: index + 1,
    sections: spine && spine.items ? spine.items.length : 0,
    atStart: Boolean(loc.atStart),
    atEnd: Boolean(loc.atEnd)
  };
};

// apply new text settings and stay at the same place
reader.reflow = async () => {
  const info = reader.info();
  reader.apply();
  if (info && info.cfi) {
    await reader.rendition.display(info.cfi);
  }
};

// is the bookmarked cfi inside the page on screen?
reader.isBookmarkVisible = (cfi) => {
  try {
    const loc = reader.rendition.currentLocation();
    const compare = new ePub.CFI();

    return compare.compare(cfi, loc.start.cfi) >= 0 && compare.compare(cfi, loc.end.cfi) <= 0;
  } catch(err) {
    return false;
  }
};

reader.next = () => reader.rendition.next();
reader.prev = () => reader.rendition.prev();

// target: a cfi string, an href, or a number 0..1 (needs locations)
reader.display = (target) => {
  if (typeof target === "number") {
    if (!reader.locationsReady) {
      return Promise.resolve();
    }
    target = reader.book.locations.cfiFromPercentage(Math.min(Math.max(target, 0), 0.9999));
  }

  return reader.rendition.display(target);
};

reader.cfiToFraction = (cfi) => {
  if (!reader.locationsReady) {
    return null;
  }
  try {
    return reader.book.locations.percentageFromCfi(cfi);
  } catch(err) {
    return null;
  }
};

// section label for a cfi, used to describe a bookmark before locations exist
reader.cfiToLabel = (cfi) => {
  try {
    const item = reader.book.spine.get(cfi);
    const href = item ? item.href : "";
    let label = "";
    reader.toc.forEach((t) => {
      if (t.href.split("#")[0] === href) {
        label = t.label;
      }
    });

    return label;
  } catch(err) {
    return "";
  }
};

const loadLocations = () => {
  const key = `reader.locations:${bookUrl}`;
  let cached = null;
  try {
    cached = localStorage.getItem(key);
  } catch(err) {
    cached = null;
  }
  const done = () => {
    reader.locationsReady = true;
    if (reader.onlocations) {
      reader.onlocations();
    }
  };
  if (cached) {
    reader.book.locations.load(cached);
    done();

    return;
  }
  reader.book.locations.generate(1600).then(() => {
    try {
      localStorage.setItem(key, reader.book.locations.save());
    } catch(err) {
      // storage full or blocked: positions are recomputed next time
    }
    done();
  }).catch((err) => console.log("locations:", err));
};

// settings: {size, face, location}. Resolves once the first page is shown.
reader.start = async (settings) => {
  if (reader.started) {
    return;
  }
  reader.started = true;
  Object.assign(reader.settings, settings || {});
  try {
    reader.book = new ePub.Book(bookUrl, {openAs: "epub"});
    const {width, height} = columnSize();
    reader.rendition = reader.book.renderTo("viewer", {
      flow: "paginated",
      spread: "none",
      minSpreadWidth: 100000,
      width,
      height,
      allowScriptedContent: false
    });
    reader.rendition.hooks.content.register((contents) => {
      const doc = contents.document;
      if (reader.metadata && reader.metadata.language && !doc.documentElement.getAttribute("lang")) {
        doc.documentElement.setAttribute("lang", reader.metadata.language);
      }
      reader.docs.push(doc);
      if (reader.onContent) {
        reader.onContent(doc);
      }
    });
    reader.rendition.on("relocated", () => {
      if (reader.onrelocated) {
        reader.onrelocated();
      }
    });
    reader.book.loaded.metadata.then((m) => {
      reader.metadata = m;
    });
    reader.book.loaded.navigation.then((nav) => {
      reader.toc = flattenToc(nav.toc || [], 0, []);
      if (reader.onrelocated) {
        reader.onrelocated();
      }
    });
    reader.apply();
    await reader.rendition.display(settings && settings.location ? settings.location : undefined);
    reader.book.ready.then(loadLocations);
  } catch(err) {
    reader.error = err;
    throw err;
  }
};

window.addEventListener("resize", () => reader.apply());

// opened on its own (not inside the shell): just show the book
if (window.parent === window) {
  reader.start({});
}
