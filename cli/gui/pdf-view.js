// The PDF pane: PDF.js renders the page once to fit, CSS transforms make zoom and pan instant,
// and a second canvas re-renders just the visible part sharply once the view settles.

const SVG = "http://www.w3.org/2000/svg";
const BASE_PIXELS = 12_000_000;
const PAGE_CACHE = 8;
const MAX_ZOOM = 40;

/** @type {Promise<any> | undefined} */
let pdfjsLoading;

/** Loads PDF.js on first use; the import starts as soon as the app does. */
export function loadPdfjs() {
  // A variable, so type-checking doesn't try to resolve the server path.
  const url = "../pdfjs/pdf.min.mjs";
  pdfjsLoading ??= import(url).then((lib) => {
    lib.GlobalWorkerOptions.workerSrc = new URL("../pdfjs/pdf.worker.min.mjs", import.meta.url).href;
    return lib;
  });
  return pdfjsLoading;
}

/**
 * @typedef {[number, number, number, number]} BBox
 * @typedef {{ bbox: BBox, pageIndex: number, id?: string, kind?: string, label?: string, command?: string }} Box
 * @typedef {{ s: number, tx: number, ty: number }} View
 * @typedef {{ name: string, kind: string, text: string, pageIndex: number, bbox?: BBox, tip?: [number, number] }} PdfMarkup
 * @typedef {{ by: [number, number] } | { tip: [number, number] }} MarkupMove
 */

export class PdfView {
  /**
   * @param {HTMLElement} stage
   * @param {{ onBoxClick?: (box: Box) => void, onMarkupClick?: (markup: PdfMarkup | undefined) => void, onMarkupMove?: (markup: PdfMarkup, move: MarkupMove) => void, onRect?: (bbox: BBox, pageIndex: number) => void, onStatus?: (text: string) => void, onZoom?: (scale: number) => void, onView?: (view: View) => void }} hooks
   *   `onMarkupClick` gets the markup clicked, or undefined for a click off every markup while one is selected;
   *   `onMarkupMove` gets the selected markup dragged somewhere else, or a callout's arrow tip dragged;
   *   `onView` hears every pan and zoom, so another view can follow it
   */
  constructor(stage, hooks = {}) {
    this.stage = stage;
    this.hooks = hooks;
    /** @type {any} */
    this.doc = undefined;
    this.docKey = "";
    this.pageIndex = -1;
    this.size = { w: 0, h: 0 };
    /** @type {View} */
    this.view = { s: 1, tx: 0, ty: 0 };
    /** @type {Map<number, { page: any, canvas: HTMLCanvasElement, scale: number }>} */
    this.cache = new Map();
    /** @type {any} PDF.js loading task of the open document; destroying it frees the document */
    this.loading = undefined;
    /** @type {Box[]} */
    this.boxes = [];
    /** @type {Box | undefined} */
    this.target = undefined;
    /** @type {Box | undefined} */
    this.hover = undefined;
    /** @type {PdfMarkup[]} the markups in the file shown, so they can be picked with the mouse */
    this.markups = [];
    /** @type {string | undefined} name of the selected markup */
    this.selectedMarkup = undefined;
    /** @type {{ el: HTMLTextAreaElement, bbox: BBox, pageIndex: number } | undefined} */
    this.editor = undefined;
    /** @type {{ name: string, by?: [number, number], tip?: [number, number] } | undefined} where the selected markup is being dragged to */
    this.moving = undefined;
    this.renderToken = 0;
    /** @type {View | undefined} the view last told to `onView` */
    this.emitted = undefined;
    /** @type {any} */
    this.baseTask = undefined;
    /** @type {any} */
    this.detailTask = undefined;
    this.detailTimer = 0;
    this.anim = 0;

    this.page = el("div", "pdf-page");
    this.page.hidden = true;
    this.base = /** @type {HTMLCanvasElement} */ (el("canvas", "pdf-base"));
    this.svg = document.createElementNS(SVG, "svg");
    this.svg.classList.add("pdf-overlay");
    this.page.append(this.base);
    // The boxes sit above the sharp re-render, in their own layer that moves with the page.
    this.over = el("div", "pdf-over");
    this.over.append(this.svg);
    this.detail = /** @type {HTMLCanvasElement} */ (el("canvas", "pdf-detail"));
    this.detailView = /** @type {View | undefined} */ (undefined);
    this.band = el("div", "pdf-band");
    this.band.hidden = true;
    this.spinner = el("div", "pdf-spinner");
    this.spinner.hidden = true;
    stage.append(this.page, this.detail, this.over, this.band, this.spinner);
    this.listen();
    new ResizeObserver(() => this.resized()).observe(stage);
  }

  get dpr() {
    return window.devicePixelRatio || 1;
  }

  get stageSize() {
    return { w: this.stage.clientWidth || 1, h: this.stage.clientHeight || 1 };
  }

  /**
   * Opens a PDF. PDF.js fetches only the byte ranges it needs, so a 1000-page set opens fast.
   * @param {string} url
   * @param {string} key changes when the file changes
   */
  async open(url, key) {
    if (this.docKey === key && this.doc) return;
    const pdfjs = await loadPdfjs();
    const root = new URL("../pdfjs/", import.meta.url).href;
    const task = pdfjs.getDocument({
      url,
      disableAutoFetch: true,
      disableStream: true,
      rangeChunkSize: 262144,
      standardFontDataUrl: `${root}standard_fonts/`,
      wasmUrl: `${root}wasm/`,
      cMapUrl: `${root}cmaps/`,
      cMapPacked: true,
      isEvalSupported: false,
      enableXfa: false,
    });
    await this.useDoc(task.promise, key, task);
  }

  /**
   * Shows a document: one PDF.js opened, or anything with `numPages` and `getPage(n)` whose pages
   * can `getViewport` and `render` like PDF.js pages (the compare overlay draws two pages as one).
   * @param {Promise<any>} doc
   * @param {string} key changes when the document changes
   * @param {any} [task] PDF.js loading task, destroyed when another document replaces it
   */
  async useDoc(doc, key, task) {
    if (this.docKey === key && this.doc) return;
    const old = this.loading;
    this.docKey = key;
    this.cache.clear();
    this.loading = task;
    this.doc = await doc;
    // A sharp re-render still waiting to start would draw from the document let go here.
    this.cancelDetail();
    if (old !== task) void old?.destroy();
    // Same page in the new file (e.g. after adding a markup): stay where the view was.
    const index = this.pageIndex;
    const view = this.view;
    this.pageIndex = -1;
    if (index >= 0 && index < this.doc.numPages) {
      await this.show(index, "fit");
      this.applyView(view, false);
    }
  }

  /** Lets go of the document, e.g. when the compare view closes. */
  clear() {
    this.cancelDetail();
    this.baseTask?.cancel();
    void this.loading?.destroy();
    this.loading = undefined;
    this.doc = undefined;
    this.docKey = "";
    this.cache.clear();
    this.pageIndex = -1;
    this.page.hidden = true;
  }

  get pageCount() {
    return this.doc?.numPages ?? 0;
  }

  /**
   * Shows a page (0-based). `fit` decides the view: "fit" the whole page, "target" zoom to the
   * red box, "keep" stay where the view is (same page only).
   * @param {number} pageIndex
   * @param {"fit" | "target" | "keep"} fit
   */
  async show(pageIndex, fit = "fit") {
    if (!this.doc) return;
    const token = ++this.renderToken;
    if (pageIndex === this.pageIndex) {
      if (fit === "target") this.zoomToTarget(true);
      else if (fit === "fit") this.fit(true);
      return;
    }
    if (pageIndex < 0 || pageIndex >= this.doc.numPages) {
      this.hooks.onStatus?.(`The PDF has no page ${pageIndex + 1}.`);
      return;
    }
    this.cancelDetail();
    this.baseTask?.cancel();
    let entry = this.cache.get(pageIndex);
    if (!entry) {
      this.spinner.hidden = false;
      const page = await this.doc.getPage(pageIndex + 1);
      if (token !== this.renderToken) return;
      const vp = page.getViewport({ scale: 1 });
      const canvas = /** @type {HTMLCanvasElement} */ (el("canvas", "pdf-base"));
      entry = { page, canvas, scale: 0 };
      this.size = { w: vp.width, h: vp.height };
      this.swapBase(entry.canvas, pageIndex);
      this.applyView(fit === "target" && this.target ? this.targetView() : this.fitView(), false);
      const ok = await this.renderBase(entry, token);
      this.spinner.hidden = true;
      if (!ok) return;
      this.remember(pageIndex, entry);
    } else {
      const vp = entry.page.getViewport({ scale: 1 });
      this.size = { w: vp.width, h: vp.height };
      this.cache.delete(pageIndex);
      this.cache.set(pageIndex, entry);
      this.swapBase(entry.canvas, pageIndex);
      this.applyView(fit === "target" && this.target ? this.targetView() : this.fitView(), false);
      if (entry.scale < this.baseScale() * 0.8) void this.renderBase(entry, token);
    }
    this.scheduleDetail();
  }

  /**
   * @param {HTMLCanvasElement} canvas
   * @param {number} pageIndex
   */
  swapBase(canvas, pageIndex) {
    if (this.pageIndex >= 0 && pageIndex !== this.pageIndex) {
      this.selectedMarkup = undefined;
      this.closeEditor();
    }
    this.base.replaceWith(canvas);
    this.base = canvas;
    this.page.hidden = false;
    this.pageIndex = pageIndex;
    this.page.style.width = this.over.style.width = `${this.size.w}px`;
    this.page.style.height = this.over.style.height = `${this.size.h}px`;
    canvas.style.width = `${this.size.w}px`;
    canvas.style.height = `${this.size.h}px`;
    this.svg.setAttribute("viewBox", `0 0 ${this.size.w} ${this.size.h}`);
    this.svg.setAttribute("width", String(this.size.w));
    this.svg.setAttribute("height", String(this.size.h));
    this.drawOverlay();
  }

  /** @param {number} pageIndex @param {{ page: any, canvas: HTMLCanvasElement, scale: number }} entry */
  remember(pageIndex, entry) {
    this.cache.set(pageIndex, entry);
    while (this.cache.size > PAGE_CACHE) {
      const oldest = this.cache.keys().next().value;
      if (oldest === undefined || oldest === this.pageIndex) break;
      const gone = this.cache.get(oldest);
      gone?.page.cleanup();
      this.cache.delete(oldest);
    }
  }

  /** Sharp at "fit" on this screen, without building a huge bitmap. */
  baseScale() {
    const { w, h } = this.stageSize;
    const fit = Math.min(w / this.size.w, h / this.size.h);
    const want = fit * this.dpr * 1.25;
    const cap = Math.sqrt(BASE_PIXELS / (this.size.w * this.size.h));
    return Math.max(0.1, Math.min(want, cap));
  }

  /**
   * @param {{ page: any, canvas: HTMLCanvasElement, scale: number }} entry
   * @param {number} token
   */
  async renderBase(entry, token) {
    const scale = this.baseScale();
    const vp = entry.page.getViewport({ scale });
    const canvas = document.createElement("canvas");
    canvas.width = Math.ceil(vp.width);
    canvas.height = Math.ceil(vp.height);
    const task = entry.page.render({ canvasContext: canvas.getContext("2d", { alpha: false }), viewport: vp, background: "#fff" });
    this.baseTask = task;
    try {
      await task.promise;
    } catch {
      return false;
    }
    if (this.baseTask === task) this.baseTask = undefined;
    // Draw the finished bitmap into the canvas on screen, so it never flashes blank.
    entry.canvas.width = canvas.width;
    entry.canvas.height = canvas.height;
    entry.canvas.getContext("2d")?.drawImage(canvas, 0, 0);
    entry.scale = scale;
    return token === this.renderToken || this.base === entry.canvas;
  }

  // ── View ───────────────────────────────────────────────

  fitView() {
    const { w, h } = this.stageSize;
    const s = Math.min(w / this.size.w, h / this.size.h) * 0.97;
    return { s, tx: (w - this.size.w * s) / 2, ty: (h - this.size.h * s) / 2 };
  }

  /** @param {BBox} [bbox] */
  targetView(bbox = this.target?.bbox) {
    if (!bbox) return this.fitView();
    const { w, h } = this.stageSize;
    const bw = Math.max(bbox[2] - bbox[0], 12);
    const bh = Math.max(bbox[3] - bbox[1], 12);
    const fit = this.fitView().s;
    const s = Math.min(MAX_ZOOM, Math.max(fit, Math.min(w / (bw * 1.8), h / (bh * 1.8))));
    const cx = (bbox[0] + bbox[2]) / 2;
    const cy = (bbox[1] + bbox[3]) / 2;
    return { s, tx: w / 2 - cx * s, ty: h / 2 - cy * s };
  }

  /**
   * @param {View} v
   * @param {boolean} animate
   */
  applyView(v, animate) {
    cancelAnimationFrame(this.anim);
    // The view was made for the pane as it is now, so a resize still to be reported mustn't shift it again.
    if (this.stage.clientWidth) this.lastStage = this.stageSize;
    if (!animate) {
      this.view = v;
      this.paint();
      return;
    }
    const from = this.view;
    const start = performance.now();
    const ms = 180;
    const stepper = (/** @type {number} */ now) => {
      const t = Math.min(1, (now - start) / ms);
      const e = 1 - Math.pow(1 - t, 3);
      const s = Math.exp(Math.log(from.s) + (Math.log(v.s) - Math.log(from.s)) * e);
      // Interpolate the page point at the stage center, so the motion reads as one zoom.
      const { w, h } = this.stageSize;
      const c0 = { x: (w / 2 - from.tx) / from.s, y: (h / 2 - from.ty) / from.s };
      const c1 = { x: (w / 2 - v.tx) / v.s, y: (h / 2 - v.ty) / v.s };
      const cx = c0.x + (c1.x - c0.x) * e;
      const cy = c0.y + (c1.y - c0.y) * e;
      this.view = { s, tx: w / 2 - cx * s, ty: h / 2 - cy * s };
      this.paint();
      if (t < 1) this.anim = requestAnimationFrame(stepper);
      else {
        this.view = v;
        this.paint();
      }
    };
    this.anim = requestAnimationFrame(stepper);
  }

  /** @param {boolean} [follow] false when the pane resized: the view only kept its center, so `onView` doesn't hear it */
  paint(follow = true) {
    const { s, tx, ty } = this.view;
    this.page.style.transform = this.over.style.transform = `translate(${tx}px, ${ty}px) scale(${s})`;
    const d = this.detailView;
    if (d && !this.detail.hidden) {
      const k = s / d.s;
      this.detail.style.transform = `translate(${tx - d.tx * k}px, ${ty - d.ty * k}px) scale(${k})`;
    }
    this.hooks.onZoom?.(s);
    // Only real moves: a sharp re-render repaints the same view, which mustn't stop a view that follows this one.
    const e = this.emitted;
    if (!e || e.s !== s || e.tx !== tx || e.ty !== ty) {
      this.emitted = { s, tx, ty };
      if (follow) this.hooks.onView?.(this.emitted);
    }
    this.placeEditor();
    this.scheduleDetail();
  }

  fit(animate = true) {
    this.applyView(this.fitView(), animate);
  }

  zoomToTarget(animate = true) {
    if (this.target?.bbox && this.target.pageIndex === this.pageIndex) this.applyView(this.targetView(), animate);
    else this.fit(animate);
  }

  /**
   * @param {number} factor
   * @param {number} [cx] stage x to zoom around
   * @param {number} [cy]
   */
  zoomBy(factor, cx, cy) {
    const { w, h } = this.stageSize;
    const x = cx ?? w / 2;
    const y = cy ?? h / 2;
    const v = this.view;
    const min = this.fitView().s * 0.5;
    const s = Math.min(MAX_ZOOM, Math.max(min, v.s * factor));
    const k = s / v.s;
    this.applyView({ s, tx: x - (x - v.tx) * k, ty: y - (y - v.ty) * k }, false);
  }

  /** @param {number} dx @param {number} dy */
  pan(dx, dy) {
    const v = this.view;
    this.applyView({ s: v.s, tx: v.tx + dx, ty: v.ty + dy }, false);
  }

  resized() {
    if (this.pageIndex < 0 || !this.stage.clientWidth) return;
    const prev = this.lastStage;
    const now = this.stageSize;
    this.lastStage = now;
    if (prev) {
      // Keep the same page point in the middle of the pane.
      const v = this.view;
      this.view = { s: v.s, tx: v.tx + (now.w - prev.w) / 2, ty: v.ty + (now.h - prev.h) / 2 };
      this.paint(false);
    }
    const entry = this.cache.get(this.pageIndex);
    if (entry && entry.scale < this.baseScale() * 0.8) void this.renderBase(entry, this.renderToken);
  }

  // ── Sharp re-render of what's on screen ────────────────

  cancelDetail() {
    clearTimeout(this.detailTimer);
    this.detailTask?.cancel();
    this.detailTask = undefined;
    this.detail.hidden = true;
    this.detailView = undefined;
  }

  scheduleDetail() {
    clearTimeout(this.detailTimer);
    this.detailTask?.cancel();
    this.detailTask = undefined;
    const entry = this.cache.get(this.pageIndex);
    if (!entry) return;
    if (this.view.s * this.dpr <= entry.scale * 1.1) {
      this.detail.hidden = true;
      this.detailView = undefined;
      return;
    }
    this.detailTimer = window.setTimeout(() => void this.renderDetail(entry), 110);
  }

  /** @param {{ page: any }} entry */
  async renderDetail(entry) {
    const { w, h } = this.stageSize;
    const dpr = this.dpr;
    const v = { ...this.view };
    const vp = entry.page.getViewport({ scale: v.s * dpr });
    const canvas = document.createElement("canvas");
    canvas.width = Math.ceil(w * dpr);
    canvas.height = Math.ceil(h * dpr);
    const task = entry.page.render({
      canvasContext: canvas.getContext("2d", { alpha: false }),
      viewport: vp,
      transform: [1, 0, 0, 1, v.tx * dpr, v.ty * dpr],
      background: "#fff",
    });
    this.detailTask = task;
    try {
      await task.promise;
    } catch {
      return;
    }
    if (this.detailTask !== task || this.cache.get(this.pageIndex) !== entry) return;
    this.detailTask = undefined;
    this.detail.width = canvas.width;
    this.detail.height = canvas.height;
    this.detail.style.width = `${w}px`;
    this.detail.style.height = `${h}px`;
    this.detail.getContext("2d")?.drawImage(canvas, 0, 0);
    this.detailView = v;
    this.detail.hidden = false;
    // Clip to the page so the white background doesn't spill past its edges.
    const x0 = Math.max(0, v.tx);
    const y0 = Math.max(0, v.ty);
    const x1 = Math.min(w, v.tx + this.size.w * v.s);
    const y1 = Math.min(h, v.ty + this.size.h * v.s);
    this.detail.style.clipPath = `inset(${y0}px ${w - x1}px ${h - y1}px ${x0}px)`;
    this.paint();
  }

  // ── Boxes ──────────────────────────────────────────────

  /**
   * @param {{ boxes?: Box[], target?: Box }} o
   */
  setOverlay(o) {
    if (o.boxes) this.boxes = o.boxes;
    if ("target" in o) this.target = o.target;
    this.drawOverlay();
  }

  /** @param {Box | undefined} box the row selected in a list, outlined in the accent color */
  setHover(box) {
    this.hover = box;
    this.drawOverlay();
  }

  drawOverlay() {
    const svg = this.svg;
    svg.textContent = "";
    const page = this.pageIndex;
    const rect = (/** @type {BBox} */ b, /** @type {string} */ cls) => {
      const r = document.createElementNS(SVG, "rect");
      r.setAttribute("x", String(b[0]));
      r.setAttribute("y", String(b[1]));
      r.setAttribute("width", String(Math.max(1, b[2] - b[0])));
      r.setAttribute("height", String(Math.max(1, b[3] - b[1])));
      r.setAttribute("class", cls);
      r.setAttribute("vector-effect", "non-scaling-stroke");
      svg.append(r);
      return r;
    };
    for (const b of this.boxes) {
      if (b.pageIndex !== page) continue;
      if (this.target?.id && b.id === this.target.id) continue;
      const r = rect(b.bbox, `box kind-${b.kind ?? "other"}`);
      r.dataset.index = String(this.boxes.indexOf(b));
      if (b.label) {
        const t = document.createElementNS(SVG, "title");
        t.textContent = b.label;
        r.append(t);
      }
    }
    if (this.target?.bbox && this.target.pageIndex === page) rect(this.target.bbox, "target");
    if (this.hover?.bbox && this.hover.pageIndex === page && this.hover.id !== this.target?.id) rect(this.hover.bbox, "hover");
    for (const m of this.markups) {
      if (m.pageIndex !== page || !m.bbox) continue;
      const pad = 2;
      const selected = m.name === this.selectedMarkup;
      const r = rect([m.bbox[0] - pad, m.bbox[1] - pad, m.bbox[2] + pad, m.bbox[3] + pad], `markup kind-${m.kind}${selected ? " selected" : ""}`);
      const t = document.createElementNS(SVG, "title");
      t.textContent = selected ? `${m.text}\n\nDrag to move, click to edit the text, Delete to remove it` : `${m.text}\n\nClick to select`;
      r.append(t);
      if (selected) this.drawMoving(m, rect);
    }
  }

  /**
   * The selected markup's drag handles and, while it's dragged, where it will go: a callout's arrow
   * tip gets a round handle, and its arrow is drawn to where the text box or tip is going.
   * @param {PdfMarkup} m
   * @param {(b: BBox, cls: string) => SVGRectElement} rect
   */
  drawMoving(m, rect) {
    if (!m.bbox) return;
    const mv = this.moving?.name === m.name ? this.moving : undefined;
    const [dx, dy] = mv?.by ?? [0, 0];
    const box = /** @type {BBox} */ ([m.bbox[0] + dx, m.bbox[1] + dy, m.bbox[2] + dx, m.bbox[3] + dy]);
    if (mv?.by) rect([box[0] - 2, box[1] - 2, box[2] + 2, box[3] + 2], "markup-ghost");
    const tip = mv?.tip ?? m.tip;
    if (m.kind !== "callout" || !tip) return;
    if (mv) {
      const end = [Math.min(Math.max(tip[0], box[0]), box[2]), Math.min(Math.max(tip[1], box[1]), box[3])];
      const line = document.createElementNS(SVG, "line");
      line.setAttribute("x1", String(tip[0]));
      line.setAttribute("y1", String(tip[1]));
      line.setAttribute("x2", String(end[0]));
      line.setAttribute("y2", String(end[1]));
      line.setAttribute("class", "markup-ghost");
      line.setAttribute("vector-effect", "non-scaling-stroke");
      this.svg.append(line);
    }
    const handle = document.createElementNS(SVG, "circle");
    handle.setAttribute("cx", String(tip[0]));
    handle.setAttribute("cy", String(tip[1]));
    handle.setAttribute("r", String(5 / this.view.s));
    handle.setAttribute("class", "markup-tip");
    handle.setAttribute("vector-effect", "non-scaling-stroke");
    const t = document.createElementNS(SVG, "title");
    t.textContent = "Drag to point the arrow somewhere else";
    handle.append(t);
    this.svg.append(handle);
  }

  /** Whether a page point is on the selected callout's arrow tip handle. */
  onTipHandle(/** @type {number} */ x, /** @type {number} */ y) {
    const m = this.selected;
    return !!(m?.kind === "callout" && m.tip && m.pageIndex === this.pageIndex && Math.hypot(x - m.tip[0], y - m.tip[1]) <= 8 / this.view.s);
  }

  // ── Markups ────────────────────────────────────────────

  /** @param {PdfMarkup[]} markups */
  setMarkups(markups) {
    this.markups = markups;
    if (this.selectedMarkup && !markups.some((m) => m.name === this.selectedMarkup)) this.selectedMarkup = undefined;
    this.drawOverlay();
  }

  /** @param {string | undefined} name */
  selectMarkup(name) {
    this.selectedMarkup = name;
    this.drawOverlay();
  }

  get selected() {
    return this.markups.find((m) => m.name === this.selectedMarkup);
  }

  /**
   * The markup under a page point. A cloud is picked on its outline, so what's inside it can still be
   * clicked; a callout on its text box; a note on its icon. The smallest wins.
   * @param {number} x @param {number} y
   */
  markupAt(x, y) {
    const near = 6 / this.view.s;
    const arc = Math.min(48, Math.max(10, Math.min(this.size.w, this.size.h) / 45));
    let best;
    let bestArea = Infinity;
    for (const m of this.markups) {
      if (m.pageIndex !== this.pageIndex || !m.bbox) continue;
      const [x0, y0, x1, y1] = m.bbox;
      if (x < x0 - near || x > x1 + near || y < y0 - near || y > y1 + near) continue;
      if (m.kind === "cloud" && Math.min(x - x0, x1 - x, y - y0, y1 - y) > arc * 0.8 + near) continue;
      const area = (x1 - x0) * (y1 - y0);
      if (area < bestArea) {
        best = m;
        bestArea = area;
      }
    }
    return best;
  }

  /**
   * Opens a text box over a markup to change its text. Enter (or clicking away) calls `done` with the
   * text, Esc with undefined; Shift+Enter starts a new line.
   * @param {PdfMarkup} m
   * @param {(text: string | undefined) => void} done
   */
  editMarkup(m, done) {
    this.closeEditor();
    if (!m.bbox) return;
    const el = /** @type {HTMLTextAreaElement} */ (document.createElement("textarea"));
    el.className = "markup-editor";
    el.value = m.text;
    el.rows = Math.min(6, Math.max(2, m.text.split("\n").length + 1));
    el.setAttribute("aria-label", "Markup text");
    let finished = false;
    const finish = (/** @type {string | undefined} */ text) => {
      if (finished) return;
      finished = true;
      this.closeEditor();
      done(text);
    };
    el.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        finish(el.value);
      } else if (e.key === "Escape") {
        e.preventDefault();
        finish(undefined);
      }
    });
    el.addEventListener("blur", () => finish(el.value));
    el.addEventListener("pointerdown", (e) => e.stopPropagation());
    el.addEventListener("wheel", (e) => e.stopPropagation());
    this.editor = { el, bbox: m.bbox, pageIndex: m.pageIndex };
    this.stage.append(el);
    this.placeEditor();
    el.focus();
    el.select();
  }

  get editing() {
    return !!this.editor;
  }

  closeEditor() {
    const ed = this.editor;
    this.editor = undefined;
    ed?.el.remove();
  }

  /** Keeps the text box just under its markup as the page pans and zooms. */
  placeEditor() {
    const ed = this.editor;
    if (!ed) return;
    const { s, tx, ty } = this.view;
    const { w, h } = this.stageSize;
    const width = Math.min(w - 16, Math.max(240, (ed.bbox[2] - ed.bbox[0]) * s));
    const left = Math.min(Math.max(8, ed.bbox[0] * s + tx), w - width - 8);
    const below = ed.bbox[3] * s + ty + 6;
    const height = ed.el.offsetHeight || 60;
    const top = below + height > h - 8 ? Math.max(8, ed.bbox[1] * s + ty - height - 6) : below;
    Object.assign(ed.el.style, { left: `${left}px`, top: `${top}px`, width: `${width}px` });
    ed.el.hidden = ed.pageIndex !== this.pageIndex;
  }

  /** Briefly pulses the red box, e.g. when the assistant points at something. */
  flash() {
    const t = this.svg.querySelector(".target");
    if (!t) return;
    t.classList.remove("flash");
    void (/** @type {SVGElement} */ (t).getBoundingClientRect());
    t.classList.add("flash");
  }

  // ── Mouse ──────────────────────────────────────────────

  /** @param {number} x @param {number} y stage coordinates → page points */
  toPage(x, y) {
    const v = this.view;
    return { x: (x - v.tx) / v.s, y: (y - v.ty) / v.s };
  }

  /** The part of the page in view, in PDF points, or undefined when all of it is. @returns {[number, number, number, number] | undefined} */
  visible() {
    if (!this.doc || this.pageIndex < 0) return undefined;
    const size = this.size;
    const p = this.toPage(0, 0);
    const q = this.toPage(this.stageSize.w, this.stageSize.h);
    const box = [Math.max(0, p.x), Math.max(0, p.y), Math.min(size.w, q.x), Math.min(size.h, q.y)].map(Math.round);
    const whole = box[0] <= 1 && box[1] <= 1 && box[2] >= size.w - 1 && box[3] >= size.h - 1;
    return whole || box[0] >= box[2] || box[1] >= box[3] ? undefined : /** @type {[number, number, number, number]} */ (box);
  }

  listen() {
    const stage = this.stage;
    stage.addEventListener(
      "wheel",
      (e) => {
        e.preventDefault();
        const r = stage.getBoundingClientRect();
        const x = e.clientX - r.left;
        const y = e.clientY - r.top;
        const lines = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 400 : 1;
        const dy = e.deltaY * lines;
        const dx = e.deltaX * lines;
        // A pinch or Ctrl+wheel zooms; so does a mouse wheel click. Two-finger scrolling pans.
        const notch = e.deltaMode !== 0 || (dx === 0 && Math.abs(dy) >= 50 && Number.isInteger(dy));
        if (e.ctrlKey || e.metaKey || notch) this.zoomBy(Math.exp(-dy * (e.ctrlKey ? 0.01 : 0.0025)), x, y);
        else this.pan(-dx, -dy);
      },
      { passive: false }
    );

    /** @type {{ x: number, y: number, tx: number, ty: number, moved: boolean, band: boolean, markup?: "move" | "tip" } | undefined} */
    let drag;
    stage.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      stage.setPointerCapture(e.pointerId);
      drag = { x: e.clientX, y: e.clientY, tx: this.view.tx, ty: this.view.ty, moved: false, band: e.shiftKey };
      const sel = this.selected;
      if (e.shiftKey || !sel) return;
      const r = stage.getBoundingClientRect();
      const p = this.toPage(e.clientX - r.left, e.clientY - r.top);
      if (this.onTipHandle(p.x, p.y)) drag.markup = "tip";
      else if (this.markupAt(p.x, p.y) === sel) drag.markup = "move";
    });
    stage.addEventListener("pointermove", (e) => {
      if (!drag) return;
      const dx = e.clientX - drag.x;
      const dy = e.clientY - drag.y;
      if (!drag.moved && Math.hypot(dx, dy) < 4) return;
      drag.moved = true;
      const sel = this.selected;
      if (drag.markup && sel?.bbox) {
        const r = stage.getBoundingClientRect();
        const p = this.toPage(e.clientX - r.left, e.clientY - r.top);
        if (drag.markup === "tip") {
          this.moving = { name: sel.name, tip: [clamp(p.x, 0, this.size.w), clamp(p.y, 0, this.size.h)] };
        } else {
          const [x0, y0, x1, y1] = sel.bbox;
          const by = /** @type {[number, number]} */ ([clamp(dx / this.view.s, -x0, this.size.w - x1), clamp(dy / this.view.s, -y0, this.size.h - y1)]);
          this.moving = { name: sel.name, by };
        }
        stage.classList.add("moving-markup");
        this.drawOverlay();
        return;
      }
      if (drag.band) {
        const r = stage.getBoundingClientRect();
        const x0 = Math.min(drag.x, e.clientX) - r.left;
        const y0 = Math.min(drag.y, e.clientY) - r.top;
        Object.assign(this.band.style, { left: `${x0}px`, top: `${y0}px`, width: `${Math.abs(dx)}px`, height: `${Math.abs(dy)}px` });
        this.band.hidden = false;
        return;
      }
      stage.classList.add("panning");
      this.applyView({ s: this.view.s, tx: drag.tx + dx, ty: drag.ty + dy }, false);
    });
    const end = (/** @type {PointerEvent} */ e) => {
      const d = drag;
      drag = undefined;
      stage.classList.remove("panning");
      if (!d) return;
      const mv = this.moving;
      if (mv) {
        this.moving = undefined;
        stage.classList.remove("moving-markup");
        const m = this.markups.find((x) => x.name === mv.name);
        if (m) {
          // Show it where it was dropped until the reloaded PDF draws it there.
          if (mv.by && m.bbox) {
            const [dx, dy] = mv.by;
            m.bbox = [m.bbox[0] + dx, m.bbox[1] + dy, m.bbox[2] + dx, m.bbox[3] + dy];
          }
          if (mv.tip) m.tip = mv.tip;
          this.hooks.onMarkupMove?.(m, mv.tip ? { tip: round(mv.tip) } : { by: round(mv.by ?? [0, 0]) });
        }
        this.drawOverlay();
        return;
      }
      const r = stage.getBoundingClientRect();
      if (d.band && d.moved) {
        this.band.hidden = true;
        const a = this.toPage(d.x - r.left, d.y - r.top);
        const b = this.toPage(e.clientX - r.left, e.clientY - r.top);
        const bbox = /** @type {BBox} */ ([Math.min(a.x, b.x), Math.min(a.y, b.y), Math.max(a.x, b.x), Math.max(a.y, b.y)].map((n) => Math.round(n * 10) / 10));
        this.hooks.onRect?.(bbox, this.pageIndex);
        return;
      }
      if (d.moved) return;
      const p = this.toPage(e.clientX - r.left, e.clientY - r.top);
      const m = this.markupAt(p.x, p.y);
      if (m || this.selectedMarkup) this.hooks.onMarkupClick?.(m);
      if (m) return;
      const hit = this.boxAt(p.x, p.y);
      if (hit) this.hooks.onBoxClick?.(hit);
    };
    stage.addEventListener("pointerup", end);
    stage.addEventListener("pointercancel", () => {
      drag = undefined;
      this.band.hidden = true;
      if (this.moving) {
        this.moving = undefined;
        stage.classList.remove("moving-markup");
        this.drawOverlay();
      }
    });
    stage.addEventListener("dblclick", (e) => {
      const r = stage.getBoundingClientRect();
      const p = this.toPage(e.clientX - r.left, e.clientY - r.top);
      if (this.markupAt(p.x, p.y)) return;
      this.zoomBy(e.shiftKey ? 0.5 : 2, e.clientX - r.left, e.clientY - r.top);
    });
  }

  /** The smallest box under a page point, so a tag inside a drawing wins over the drawing. */
  boxAt(/** @type {number} */ x, /** @type {number} */ y) {
    let best;
    let bestArea = Infinity;
    for (const b of this.boxes) {
      if (b.pageIndex !== this.pageIndex) continue;
      const [x0, y0, x1, y1] = b.bbox;
      if (x < x0 || x > x1 || y < y0 || y > y1) continue;
      const area = (x1 - x0) * (y1 - y0);
      if (area < bestArea) {
        best = b;
        bestArea = area;
      }
    }
    return best;
  }
}

function clamp(/** @type {number} */ v, /** @type {number} */ lo, /** @type {number} */ hi) {
  return Math.min(Math.max(v, lo), Math.max(lo, hi));
}

/** @param {[number, number]} p */
function round(p) {
  return /** @type {[number, number]} */ (p.map((v) => Math.round(v * 10) / 10));
}

/**
 * @param {string} tag
 * @param {string} cls
 */
function el(tag, cls) {
  const e = document.createElement(tag);
  e.className = cls;
  return e;
}
