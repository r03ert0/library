// preview_pages.js
// client-side code
// The pages of a book as canvases, for the preview window of the VR room (preview_vr.js).
//
// openBook(url, {onGrow}) resolves to
//   {count(), complete(), render(index, width, height) -> Promise<canvas that fits in width x height>, destroy()}
// The format is read from the file itself (not from its name: in the hub a book's address is only its id).
// pdf and djvu keep their pages; an epub has none, so its text and pictures are set on pages here.
// Nothing may depend on requestAnimationFrame: the page's own one is paused while a headset session runs.

const PDF_JS = "/viewer-pdf/build/pdf.js";
const DJVU_JS = "/viewer-djvu/djvu.js";
const ZIP_JS = "/viewer-epub/jszip.min.js";

const scripts = new Map();
const loadScript = (src) => {
  if (!scripts.has(src)) {
    scripts.set(src, new Promise((resolve, reject) => {
      const el = document.createElement("script");
      el.src = src;
      el.onload = resolve;
      el.onerror = () => {
        scripts.delete(src);
        el.remove();
        reject(new Error(`Could not load ${src}`));
      };
      document.head.appendChild(el);
    }));
  }

  return scripts.get(src);
};

const makeCanvas = (width, height) => {
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(width));
  canvas.height = Math.max(1, Math.round(height));

  return canvas;
};

const download = async (url) => {
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`The library answered ${res.status}`);
  }

  return res.arrayBuffer();
};

// the first bytes of the file, without downloading the rest
const firstBytes = async (url) => {
  const abort = new AbortController();
  const res = await fetch(url, {headers: {Range: "bytes=0-15"}, signal: abort.signal});
  if (!res.ok) {
    throw new Error(`The library answered ${res.status}`);
  }
  const {value} = await res.body.getReader().read();
  abort.abort(); // a server that ignores Range would send everything

  return String.fromCharCode(...(value || []).slice(0, 16));
};

/* ---------- pdf ---------- */

const openPdf = async (url) => {
  await loadScript(PDF_JS);
  const pdfjs = window["pdfjs-dist/build/pdf"] || window.pdfjsLib;
  pdfjs.GlobalWorkerOptions.workerSrc = "/viewer-pdf/build/pdf.worker.js";
  // only the parts of the file that the pages being looked at need
  const task = pdfjs.getDocument({
    url,
    rangeChunkSize: 1 << 18,
    disableAutoFetch: true,
    disableStream: true,
    cMapUrl: "/viewer-pdf/web/cmaps/",
    cMapPacked: true,
    standardFontDataUrl: "/viewer-pdf/web/standard_fonts/"
  });
  const doc = await task.promise;

  return {
    count: () => doc.numPages,
    complete: () => true,
    async render(index, width, height) {
      const page = await doc.getPage(index + 1);
      const size = page.getViewport({scale: 1});
      const viewport = page.getViewport({scale: Math.min(width / size.width, height / size.height)});
      const canvas = makeCanvas(viewport.width, viewport.height);
      // "print": pdf.js then goes on without waiting for requestAnimationFrame
      const task = page.render({canvasContext: canvas.getContext("2d"), viewport, intent: "print"});
      // a breath between two chunks of drawing, so that the headset keeps getting frames
      task.onContinue = (next) => setTimeout(next, 0);
      await task.promise;
      page.cleanup();

      return canvas;
    },
    destroy: () => task.destroy()
  };
};

/* ---------- djvu ---------- */

const openDjvu = async (url) => {
  await loadScript(DJVU_JS);
  const worker = new window.DjVu.Worker();
  let pages;
  try {
    await worker.createDocument(await download(url));
    pages = await worker.doc.getPagesQuantity().run();
  } catch(err) {
    worker.terminate();
    throw err;
  }

  return {
    count: () => pages,
    complete: () => true,
    async render(index, width, height) {
      const image = await worker.doc.getPage(index + 1).getImageData()
        .run();
      const full = makeCanvas(image.width, image.height);
      full.getContext("2d").putImageData(image, 0, 0);
      const scale = Math.min(width / image.width, height / image.height);
      const canvas = makeCanvas(image.width * scale, image.height * scale);
      canvas.getContext("2d").drawImage(full, 0, 0, canvas.width, canvas.height);

      return canvas;
    },
    destroy: () => worker.terminate()
  };
};

/* ---------- epub ---------- */

const PAGE = {width: 760, height: 1100, margin: 56};
const STYLES = {
  h1: {size: 46, weight: 700, gap: 34},
  h2: {size: 38, weight: 700, gap: 28},
  h3: {size: 32, weight: 700, gap: 22},
  p: {size: 28, weight: 400, gap: 16}
};
const SERIF = "\"Iowan Old Style\", Georgia, \"Noto Serif\", serif";
const BLOCKS = new Set(["p", "h1", "h2", "h3", "h4", "h5", "h6", "li", "blockquote", "figcaption", "pre", "dt", "dd", "tr", "div"]);

// "a/b/c.xhtml" + "../img/x.png" -> "a/img/x.png"
const resolvePath = (from, href) => {
  const parts = from.split("/").slice(0, -1);
  for (const part of decodeURIComponent(href.split("#")[0]).split("/")) {
    if (part === "..") {
      parts.pop();
    } else if (part !== "." && part !== "") {
      parts.push(part);
    }
  }

  return parts.join("/");
};

// the text blocks and pictures of a chapter, in reading order
const blocksOf = (body) => {
  const blocks = [];
  let text = "";
  let style = "p";
  const flush = () => {
    const clean = text.replace(/\s+/g, " ").trim();
    if (clean) {
      blocks.push({text: clean, style});
    }
    text = "";
    style = "p";
  };
  const walk = (node) => {
    if (node.nodeType === 3) {
      text += node.nodeValue;

      return;
    }
    if (node.nodeType !== 1) {
      return;
    }
    const tag = node.localName.toLowerCase();
    if (tag === "img" || tag === "image") {
      const src = node.getAttribute("src") || node.getAttribute("xlink:href") || node.getAttribute("href");
      if (src) {
        flush();
        blocks.push({image: src});
      }

      return;
    }
    if (tag === "script" || tag === "style") {
      return;
    }
    const block = BLOCKS.has(tag);
    if (block) {
      flush();
      if (/^h[1-6]$/.test(tag)) {
        style = `h${Math.min(3, Number(tag[1]))}`;
      }
    } else if (tag === "br") {
      text += " ";
    }
    node.childNodes.forEach(walk);
    if (block) {
      flush();
    }
  };
  walk(body);
  flush();

  return blocks;
};

const openEpub = async (url, {onGrow}) => {
  await loadScript(ZIP_JS);
  const zip = await window.JSZip.loadAsync(await download(url));
  const xml = async (name, type = "application/xml") => {
    const file = zip.file(name);
    if (!file) {
      return null;
    }

    return new DOMParser().parseFromString(await file.async("string"), type);
  };
  const container = await xml("META-INF/container.xml");
  const opfPath = container && container.getElementsByTagName("rootfile")[0].getAttribute("full-path");
  const opf = opfPath && await xml(opfPath);
  if (!opf) {
    throw new Error("Not an epub file");
  }
  const items = new Map([...opf.getElementsByTagNameNS("*", "item")].map((item) => [item.getAttribute("id"), item]));
  const chapters = [...opf.getElementsByTagNameNS("*", "itemref")]
    .map((ref) => items.get(ref.getAttribute("idref")))
    .filter(Boolean)
    .map((item) => resolvePath(opfPath, item.getAttribute("href")));

  // a page is a list of things to draw: lines of text and pictures
  const pages = [];
  let page = [];
  let y = PAGE.margin;
  let finished = false;
  let stopped = false;
  const width = PAGE.width - 2 * PAGE.margin;
  const height = PAGE.height - 2 * PAGE.margin;
  const measure = makeCanvas(1, 1).getContext("2d");
  const font = ({size, weight}) => `${weight} ${size}px ${SERIF}`;
  const turn = () => {
    if (page.length) {
      pages.push(page);
      page = [];
    }
    y = PAGE.margin;
  };
  const addLine = (text, style) => {
    const lineHeight = style.size * 1.45;
    if (y + lineHeight > PAGE.height - PAGE.margin) {
      turn();
    }
    page.push({text, style, y});
    y += lineHeight;
  };
  const addText = ({text, style: name}) => {
    const style = STYLES[name];
    measure.font = font(style);
    let line = "";
    for (const word of text.split(" ")) {
      const test = line ? `${line} ${word}` : word;
      if (measure.measureText(test).width <= width) {
        line = test;
        continue;
      }
      if (line) {
        addLine(line, style);
      }
      // a word wider than the page (an address, or a script written without spaces) is cut
      line = word;
      while (measure.measureText(line).width > width) {
        let n = line.length - 1;
        while (n > 1 && measure.measureText(line.slice(0, n)).width > width) {
          n -= 1;
        }
        addLine(line.slice(0, n), style);
        line = line.slice(n);
      }
    }
    if (line) {
      addLine(line, style);
    }
    y += style.gap;
  };
  const addImage = async (name) => {
    const file = zip.file(name);
    if (!file) {
      return;
    }
    const ext = name.split(".").pop()
      .toLowerCase();
    const type = {jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", gif: "image/gif", svg: "image/svg+xml", webp: "image/webp"}[ext];
    const src = URL.createObjectURL(new Blob([await file.async("arraybuffer")], {type}));
    const image = new Image();
    try {
      await new Promise((resolve, reject) => {
        image.onload = resolve;
        image.onerror = reject;
        image.src = src;
      });
    } catch(err) {
      return;
    } finally {
      URL.revokeObjectURL(src);
    }
    // small pictures (ornaments, inline symbols) are not worth a place in a preview
    if (image.width < 80 || image.height < 80) {
      return;
    }
    const scale = Math.min(1.5, width / image.width, height / image.height);
    const w = image.width * scale;
    const h = image.height * scale;
    if (y + h > PAGE.height - PAGE.margin) {
      turn();
    }
    page.push({image, x: (PAGE.width - w) / 2, y, w, h});
    y += h + STYLES.p.gap;
  };

  const addChapter = async (name) => {
    const source = await xml(name, "application/xhtml+xml");
    if (!source) {
      return;
    }
    let body = source.getElementsByTagName("body")[0];
    if (!body || source.getElementsByTagName("parsererror").length) {
      // not well formed: read it as the browser would read a web page
      body = (await xml(name, "text/html")).body;
    }
    for (const block of blocksOf(body)) {
      if (block.image) {
        await addImage(resolvePath(name, block.image));
      } else {
        addText(block);
      }
    }
    turn(); // a chapter starts on its own page
  };

  // one chapter at a time, so that the room stays alive; the first pages are shown while the rest is set
  let next = 0;
  const addNext = async () => {
    try {
      await addChapter(chapters[next]);
    } catch(err) {
      console.warn("Preview: chapter skipped", chapters[next], err.message);
    }
    next += 1;
    finished = next >= chapters.length;
  };
  while (!pages.length && next < chapters.length) {
    await addNext();
  }
  if (!pages.length) {
    throw new Error("No readable text in this book");
  }
  const rest = async () => {
    if (stopped || finished) {
      return;
    }
    await addNext();
    onGrow();
    setTimeout(rest, 30);
  };
  finished = next >= chapters.length;
  setTimeout(rest, 30);

  return {
    count: () => pages.length,
    complete: () => finished,
    async render(index, maxWidth, maxHeight) {
      const scale = Math.min(maxWidth / PAGE.width, maxHeight / PAGE.height);
      const canvas = makeCanvas(PAGE.width * scale, PAGE.height * scale);
      const g = canvas.getContext("2d");
      g.scale(scale, scale);
      g.fillStyle = "#fdfcf8";
      g.fillRect(0, 0, PAGE.width, PAGE.height);
      g.fillStyle = "#1a1a1a";
      g.textBaseline = "top";
      for (const item of pages[index]) {
        if (item.image) {
          g.drawImage(item.image, item.x, item.y, item.w, item.h);
        } else {
          g.font = font(item.style);
          g.fillText(item.text, PAGE.margin, item.y);
        }
      }

      return canvas;
    },
    destroy: () => { stopped = true; }
  };
};

export const openBook = async (url, {onGrow = () => {}} = {}) => {
  const head = await firstBytes(url);
  if (head.startsWith("%PDF")) {
    return openPdf(url);
  }
  if (head.startsWith("AT&TFORM")) {
    return openDjvu(url);
  }
  if (head.startsWith("PK")) {
    return openEpub(url, {onGrow});
  }
  // some pdfs have a few bytes before their header
  return openPdf(url);
};
