// Comparing two drawing sets: the changes sheet by sheet on the left, and both PDFs side by side
// (pan and zoom locked together) or overlaid, red for only in A and blue for only in B.

import { VirtualList } from "./list.js";
import { PdfView } from "./pdf-view.js";

/**
 * @typedef {[number, number, number, number]} BBox
 * @typedef {{ sheetNumber: string, title: string, pageIndex: number }} SheetRef
 * @typedef {{ name: string, before?: string, after?: string }} FieldChange
 * @typedef {{ kind: "added" | "removed" | "changed" | "moved", what: string, where: string, fields?: FieldChange[], moved?: string, note?: string, a?: { bbox?: BBox }, b?: { bbox?: BBox } }} Change
 * @typedef {{ a: SheetRef, b: SheetRef, by: "number" | "title" | "hand", changes: Change[] }} Pair
 * @typedef {{ name: string, file: string, sheets: SheetRef[], pdf: boolean }} Side
 * @typedef {{ a: Side, b: Side, pairs: Pair[], onlyA: SheetRef[], onlyB: SheetRef[] }} CompareInfo
 * @typedef {{ heading?: boolean, label?: string, count?: string, change?: Change, n?: number, pair?: Pair, sheet?: SheetRef, side?: "a" | "b", dup?: boolean }} Row
 * @typedef {{
 *   api: (path: string, body?: unknown) => Promise<any>,
 *   toast: (text: string, level?: "warn" | "info") => void,
 *   message: (text: string) => void,
 *   onShow: (title: string, crumbs: string) => void,
 *   onClose: () => void,
 * }} CompareDeps
 */

const MARK = { added: "+", removed: "−", changed: "~", moved: "↗" };
const KIND = { added: "Added", removed: "Removed", changed: "Changed", moved: "Moved" };

/** @param {string} s */
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c] ?? c);
const $ = (/** @type {string} */ id) => /** @type {HTMLElement} */ (document.getElementById(id));
/** @param {SheetRef} s */
const sheetName = (s) => `${s.sheetNumber} ${s.title}`;

/** Points around a change to keep in view, so a small tag is shown with what's near it. */
const CONTEXT = 240;

/** The box around both sides' boxes, at least `min` across. @param {(BBox | undefined)[]} boxes */
function union(boxes, min = 0) {
  const b = /** @type {BBox[]} */ (boxes.filter(Boolean));
  if (!b.length) return undefined;
  const [x0, y0, x1, y1] = [Math.min(...b.map((x) => x[0])), Math.min(...b.map((x) => x[1])), Math.max(...b.map((x) => x[2])), Math.max(...b.map((x) => x[3]))];
  const padX = Math.max(0, min - (x1 - x0)) / 2;
  const padY = Math.max(0, min - (y1 - y0)) / 2;
  return /** @type {BBox} */ ([x0 - padX, y0 - padY, x1 + padX, y1 + padY]);
}

/** One line on how a thing changed: its first field, how far it moved, or what was added. */
function howText(/** @type {Change} */ c) {
  if (c.kind === "added" || c.kind === "removed") return [c.kind, c.note].filter(Boolean).join(" · ");
  const f = c.fields?.[0];
  const first = f ? `${f.name} ${esc(f.before ?? "—")} → <b>${esc(f.after ?? "—")}</b>` : "";
  const more = (c.fields?.length ?? 0) > 1 ? ` <span class="more">+${(c.fields?.length ?? 0) - 1} more</span>` : "";
  const moved = c.moved ? `moved ${esc(c.moved)}` : "";
  return [first + more, moved].filter(Boolean).join(" · ");
}

/**
 * A page drawn from two pages: dark in both stays dark, only in A turns red, only in B blue.
 * @param {any} pa
 * @param {any} pb
 */
function overlayPage(pa, pb) {
  return {
    getViewport: (/** @type {any} */ o) => pa.getViewport(o),
    cleanup() {},
    render(/** @type {any} */ p) {
      const out = p.canvasContext.canvas;
      /** @type {any[]} */
      const tasks = [];
      const draw = (/** @type {any} */ page) => {
        const c = document.createElement("canvas");
        c.width = out.width;
        c.height = out.height;
        const ctx = /** @type {CanvasRenderingContext2D} */ (c.getContext("2d", { alpha: false, willReadFrequently: true }));
        const task = page.render({ canvasContext: ctx, viewport: page.getViewport({ scale: p.viewport.scale }), transform: p.transform, background: "#fff" });
        tasks.push(task);
        return task.promise.then(() => ctx.getImageData(0, 0, c.width, c.height));
      };
      const promise = Promise.all([draw(pa), draw(pb)]).then(([a, b]) => {
        const img = p.canvasContext.createImageData(out.width, out.height);
        const da = a.data;
        const db = b.data;
        const o = img.data;
        for (let i = 0; i < o.length; i += 4) {
          const la = da[i] * 0.3 + da[i + 1] * 0.59 + da[i + 2] * 0.11;
          const lb = db[i] * 0.3 + db[i + 1] * 0.59 + db[i + 2] * 0.11;
          o[i] = lb;
          o[i + 1] = Math.min(la, lb);
          o[i + 2] = la;
          o[i + 3] = 255;
        }
        p.canvasContext.putImageData(img, 0, 0);
      });
      return { promise, cancel: () => tasks.forEach((t) => t.cancel()) };
    },
  };
}

export class CompareView {
  /** @param {CompareDeps} deps */
  constructor(deps) {
    this.deps = deps;
    this.active = false;
    /** @type {CompareInfo | undefined} */
    this.info = undefined;
    /**
     * The sheets shown, and the change picked (`n` is its number among all changes, as the server counts them).
     * `spot` is a place to outline that isn't a change, from a link in the chat.
     * @type {{ a?: SheetRef, b?: SheetRef, pair?: Pair, change?: Change, n?: number, spot?: { a?: { bbox?: BBox }, b?: { bbox?: BBox } } }}
     */
    this.cur = {};
    /** Changes clouded on B, by number. @type {Set<number>} */
    this.clouded = new Set();
    this.clouding = false;
    /** One redraw of B at a time. @type {Promise<void>} */
    this.refreshing = Promise.resolve();
    this.locked = true;
    this.overlay = false;
    this.syncing = false;
    this.noteDismissed = false;
    this.seq = 0;
    /** Bumped on every move, so a slow page render doesn't zoom to a change already left behind. */
    this.renderToken = 0;
    const follow = (/** @type {"a" | "b"} */ from) => (/** @type {any} */ v) => {
      if (!this.locked || this.syncing || this.overlay) return;
      this.syncing = true;
      (from === "a" ? this.pdfB : this.pdfA).applyView(v, false);
      this.syncing = false;
    };
    const zoom = (/** @type {number} */ s) => ($("cmp-zoom").textContent = `${Math.round((s * 100 * 72) / 96)}%`);
    this.pdfA = new PdfView($("cmp-stage-a"), { onView: follow("a"), onZoom: zoom, onStatus: deps.message });
    this.pdfB = new PdfView($("cmp-stage-b"), { onView: follow("b"), onStatus: deps.message });
    this.pdfO = new PdfView($("cmp-stage-o"), { onZoom: zoom, onStatus: deps.message });
    this.list = new VirtualList($("cmp-list"), {
      rowHeight: 44,
      render: (row, _i, el) => this.renderRow(row, el),
      onSelect: (row) => this.pick(row),
      onOpen: (row) => this.pick(row),
    });
    this.wire();
  }

  wire() {
    $("cmp-lock").addEventListener("click", () => this.setLocked(!this.locked));
    $("cmp-pair").addEventListener("click", () => void this.pairShown());
    $("cmp-prev").addEventListener("click", () => this.step(-1));
    $("cmp-next").addEventListener("click", () => this.step(1));
    $("cmp-zoom-in").addEventListener("click", () => this.zoomBy(1.25));
    $("cmp-zoom-out").addEventListener("click", () => this.zoomBy(0.8));
    $("cmp-fit").addEventListener("click", () => this.fit());
    $("cmp-close").addEventListener("click", () => void this.close());
    $("cmp-cloud").addEventListener("click", () => void this.toggleCloud());
    $("cmp-note-ok").addEventListener("click", () => {
      this.noteDismissed = true;
      $("cmp-note").hidden = true;
    });
    for (const b of document.querySelectorAll("#cmp-mode button")) {
      b.addEventListener("click", () => this.setOverlay(/** @type {HTMLElement} */ (b).dataset.mode === "overlay"));
    }
    for (const side of /** @type {const} */ (["a", "b"])) {
      $(`cmp-sheet-${side}`).addEventListener("change", (e) => {
        const select = /** @type {HTMLSelectElement} */ (e.target);
        const ref = this.info?.[side].sheets.find((s) => s.sheetNumber === select.value);
        select.blur();
        if (ref) this.chooseSheet(side, ref);
      });
    }
  }

  /** Compares two sets in the folder, A the older; shows the result over the open set. */
  async start(/** @type {string} */ a, /** @type {string} */ b) {
    const info = await this.deps.api("api/compare", { a, b });
    this.clouded = await this.loadClouds();
    this.active = true;
    this.seq++;
    this.noteDismissed = false;
    this.overlay = false;
    this.cur = {};
    document.getElementById("app")?.classList.add("comparing");
    $("compare").hidden = false;
    this.locked = info.pairs.length > 0;
    for (const side of /** @type {const} */ (["a", "b"])) {
      $(`cmp-set-${side}`).textContent = info[side].name;
      $(`cmp-missing-${side}`).hidden = info[side].pdf;
      $(`cmp-missing-${side}`).textContent = `No PDF found next to ${info[side].file}.`;
      if (!info[side].pdf) this.pdf(side).clear();
    }
    this.show(info);
    await Promise.all(
      /** @type {const} */ (["a", "b"]).map((side) =>
        info[side].pdf ? this.openPdf(side) : undefined
      )
    );
    const first = this.list.selectedRow;
    if (!info.pairs.length) this.chooseBoth(info.a.sheets[0], info.b.sheets[0]);
    else if (first) this.pick(first);
  }

  async close() {
    if (!this.active) return;
    this.active = false;
    document.getElementById("app")?.classList.remove("comparing");
    $("compare").hidden = true;
    for (const v of [this.pdfA, this.pdfB, this.pdfO]) v.clear();
    this.info = undefined;
    await this.deps.api("api/compare/close", {}).catch(() => undefined);
    this.deps.onClose();
  }

  /** @param {"a" | "b"} side */
  async openPdf(side) {
    try {
      await this.pdf(side).open(`compare/${side}.pdf?v=${this.seq}`, `compare-${side}-${this.seq}`);
    } catch (err) {
      this.deps.toast(`Couldn't open ${this.info?.[side].file}'s PDF: ${/** @type {Error} */ (err).message}`, "warn");
    }
  }

  /** @param {"a" | "b"} side */
  pdf(side) {
    return side === "a" ? this.pdfA : this.pdfB;
  }

  /** @param {CompareInfo} info */
  show(info) {
    this.info = info;
    const changed = info.pairs.filter((p) => p.changes.length);
    const count = changed.reduce((n, p) => n + p.changes.length, 0);
    const none = !info.pairs.length;
    this.deps.onShow("Compare", `<span class="crumb"><b class="side-a">A</b> ${esc(info.a.name)}</span><span class="sep">${none ? "↔" : "→"}</span><span class="crumb"><b class="side-b">B</b> ${esc(info.b.name)}</span>`);
    $("cmp-kicker").textContent = none ? "Sheets" : "Changes";
    $("cmp-heading").textContent = none ? "No matching sheets" : count ? `${count} change${count === 1 ? "" : "s"} on ${changed.length} sheet${changed.length === 1 ? "" : "s"}` : "No changes found";
    const extra = [
      info.onlyB.length ? `${info.onlyB.length} only in B` : "",
      info.onlyA.length ? `${info.onlyA.length} only in A` : "",
      info.pairs.length - changed.length ? `${info.pairs.length - changed.length} unchanged` : "",
    ].filter(Boolean);
    $("cmp-sub").textContent = none ? "Pick any sheet on each side" : extra.join(" · ");
    $("cmp-note").hidden = !none || this.noteDismissed;
    for (const side of /** @type {const} */ (["a", "b"])) {
      $(`cmp-sheet-${side}`).innerHTML = info[side].sheets.map((s) => `<option value="${esc(s.sheetNumber)}">${esc(sheetName(s))}</option>`).join("");
    }
    this.list.setRows(this.rows(info));
    this.renderBar();
  }

  /** @param {CompareInfo} info @returns {Row[]} */
  rows(info) {
    /** @type {Row[]} */
    const rows = [];
    if (!info.pairs.length) {
      rows.push({ heading: true, label: `A  ${info.a.name}` }, ...info.a.sheets.map((sheet) => ({ sheet, side: /** @type {const} */ ("a") })));
      rows.push({ heading: true, label: `B  ${info.b.name}` }, ...info.b.sheets.map((sheet) => ({ sheet, side: /** @type {const} */ ("b") })));
      return rows;
    }
    let n = 0;
    for (const pair of info.pairs) {
      if (!pair.changes.length) continue;
      const head = pair.a.sheetNumber === pair.b.sheetNumber ? sheetName(pair.b) : `${pair.a.sheetNumber} → ${sheetName(pair.b)}`;
      rows.push({ heading: true, label: head + (pair.by === "hand" ? "  (paired by you)" : ""), count: String(pair.changes.length) });
      /** @type {Map<string, number>} */
      const seen = new Map();
      for (const c of pair.changes) seen.set(c.what, (seen.get(c.what) ?? 0) + 1);
      for (const change of pair.changes) rows.push({ change, n: ++n, pair, ...((seen.get(change.what) ?? 0) > 1 ? { dup: true } : {}) });
    }
    if (info.onlyB.length) rows.push({ heading: true, label: "Only in B", count: String(info.onlyB.length) }, ...info.onlyB.map((sheet) => ({ sheet, side: /** @type {const} */ ("b") })));
    if (info.onlyA.length) rows.push({ heading: true, label: "Only in A", count: String(info.onlyA.length) }, ...info.onlyA.map((sheet) => ({ sheet, side: /** @type {const} */ ("a") })));
    const same = info.pairs.filter((p) => !p.changes.length);
    if (same.length) rows.push({ heading: true, label: "No changes", count: String(same.length) }, ...same.map((pair) => ({ pair })));
    return rows;
  }

  /** @param {Row} row @param {HTMLElement} el */
  renderRow(row, el) {
    el.title = "";
    if (row.heading) {
      el.innerHTML = `<span class="label">${esc(row.label ?? "")}</span>${row.count ? `<span class="note">${esc(row.count)}</span>` : ""}`;
      return;
    }
    if (row.change) {
      const c = row.change;
      el.title = c.where;
      // Two changes with one name (a tree on two plans): say which drawing each is on.
      const on = row.dup && c.where ? ` <span class="where">on ${esc(c.where.split(" · ")[0])}</span>` : "";
      el.innerHTML = `<span class="mk ${c.kind}">${MARK[c.kind]}</span><span class="chg"><span class="what">${esc(c.what)}${on}</span><span class="how">${howText(c)}</span></span>${row.n && this.clouded.has(row.n) ? '<span class="clouded" title="Clouded on B">☁</span>' : ""}`;
      return;
    }
    const s = row.sheet ?? row.pair?.b;
    if (!s) return;
    const shownOn = row.side && this.cur[row.side]?.sheetNumber === s.sheetNumber && !this.cur.pair ? `<span class="pill side-${row.side}">${row.side.toUpperCase()}</span>` : "";
    const mark = row.side && this.info?.pairs.length ? `<span class="mk added">${row.side === "b" ? "+" : "−"}</span>` : row.pair ? '<span class="mk"></span>' : "";
    el.innerHTML = `${mark}<span class="num">${esc(s.sheetNumber)}</span><span class="label">${esc(s.title)}</span>${shownOn}`;
  }

  /** @param {Row} row */
  pick(row) {
    if (row.change && row.pair) return void this.showPair(row.pair, row.change, row.n);
    if (row.pair) return void this.showPair(row.pair);
    if (row.sheet && row.side) this.chooseSheet(row.side, row.sheet);
  }

  /** @param {"a" | "b"} side @param {SheetRef} ref */
  chooseSheet(side, ref) {
    const pair = this.info?.pairs.find((p) => p[side].sheetNumber === ref.sheetNumber);
    if (pair) return void this.showPair(pair);
    this.cur = { ...this.cur, [side]: ref, pair: undefined, change: undefined, n: undefined, spot: undefined };
    void this.render(side);
  }

  /** @param {SheetRef | undefined} a @param {SheetRef | undefined} b */
  chooseBoth(a, b) {
    this.cur = { a, b };
    void this.render();
  }

  /** @param {Pair} pair @param {Change} [change] @param {number} [n] */
  async showPair(pair, change, n) {
    this.cur = { a: pair.a, b: pair.b, pair, change, n };
    await this.render();
  }

  /**
   * Shows the current sheets (or just one side) and the change, zoomed to it.
   * @param {"a" | "b"} [only]
   */
  async render(only) {
    const { a, b } = this.cur;
    const token = ++this.renderToken;
    this.list.refresh();
    this.renderDetail();
    this.renderBar();
    for (const side of /** @type {const} */ (["a", "b"])) {
      const ref = this.cur[side];
      if (ref) /** @type {HTMLSelectElement} */ ($(`cmp-sheet-${side}`)).value = ref.sheetNumber;
    }
    const target = (/** @type {"a" | "b"} */ side) => {
      const ref = this.cur[side];
      const bbox = this.place?.[side]?.bbox;
      return ref && bbox ? { pageIndex: ref.pageIndex, bbox, label: this.cur.change?.what } : undefined;
    };
    const sides = /** @type {const} */ (["a", "b"]).filter((s) => !only || s === only);
    await Promise.all(sides.map(async (side) => {
      const view = this.pdf(side);
      const ref = this.cur[side];
      view.setOverlay({ boxes: [], target: target(side) });
      if (ref && view.doc) await view.show(ref.pageIndex, "keep");
    }));
    if (token !== this.renderToken || !this.active) return;
    if (this.overlay) await this.showOverlay();
    if (token !== this.renderToken) return;
    if (only && !this.locked) return this.pdf(only).fit(true);
    if (a || b) this.zoomToChange();
  }

  /** What to outline and zoom to: the change picked, or the spot a link named. */
  get place() {
    return this.cur.change ?? this.cur.spot;
  }

  /** Zooms both sides to the change, or fits the page when there's nothing to point at. */
  zoomToChange(animate = true) {
    const { a, b } = this.cur;
    const place = this.place;
    const box = union([place?.a?.bbox, place?.b?.bbox], CONTEXT);
    if (this.overlay) {
      this.pdfO.applyView(box ? this.pdfO.targetView(box) : this.pdfO.fitView(), animate);
      return;
    }
    if (this.locked) {
      const lead = a && this.pdfA.doc ? this.pdfA : this.pdfB;
      lead.applyView(box ? lead.targetView(box) : lead.fitView(), animate);
      return;
    }
    for (const side of /** @type {const} */ (["a", "b"])) {
      const bbox = place?.[side]?.bbox;
      const v = this.pdf(side);
      if ((side === "a" ? a : b) && v.doc) v.applyView(bbox ? v.targetView(bbox) : v.fitView(), animate);
    }
  }

  renderDetail() {
    const el = $("cmp-detail-text");
    const { change, pair } = this.cur;
    $("cmp-detail").hidden = !pair;
    this.renderCloud();
    if (!pair) return;
    if (!change) {
      el.innerHTML = `<div class="kicker">No changes</div><h1>${esc(sheetName(pair.b))}</h1><div class="subtitle">${pair.a.sheetNumber === pair.b.sheetNumber ? "The data on this sheet is the same in both sets." : `Paired with ${esc(sheetName(pair.a))} in A.`}</div>`;
      return;
    }
    const where = [pair.b.sheetNumber + " " + pair.b.title, change.where].filter(Boolean).join(" · ");
    const fields = (change.fields ?? []).map(
      (f) => `<dt>${esc(f.name)}</dt><dd class="old">${esc(f.before ?? "—")}</dd><dd class="arrow">→</dd><dd class="new">${esc(f.after ?? "—")}</dd>`
    );
    if (change.moved) fields.push(`<dt>Position</dt><dd class="old">in A</dd><dd class="arrow">→</dd><dd class="new">moved ${esc(change.moved)}</dd>`);
    const note = change.kind === "added" ? `Only in B${change.note ? ` · ${esc(change.note)}` : ""}` : change.kind === "removed" ? `Only in A${change.note ? ` · ${esc(change.note)}` : ""}` : "";
    el.innerHTML = `<div class="kicker">${KIND[change.kind]} · ${esc(where)}</div><h1>${esc(change.what)}</h1>${fields.length ? `<dl class="diff">${fields.join("")}</dl>` : ""}${note ? `<div class="subtitle">${note}</div>` : ""}`;
  }

  /** Whether the change picked can be clouded: it has a place on the page, and B has a PDF. */
  get canCloud() {
    const { change, n } = this.cur;
    return Boolean(n && this.info?.b.pdf && (change?.b?.bbox || change?.a?.bbox));
  }

  renderCloud() {
    const btn = /** @type {HTMLButtonElement} */ ($("cmp-cloud"));
    const on = this.cur.n !== undefined && this.clouded.has(this.cur.n);
    btn.hidden = !this.canCloud;
    btn.disabled = this.clouding;
    btn.classList.toggle("primary", !on);
    btn.textContent = on ? "Remove cloud from B" : "Cloud it on B";
    btn.title = on ? "Take this change's cloud off B's copy (M)" : `Cloud this change on a copy of ${this.info?.b.name ?? "B"}'s PDF; the original isn't changed (M)`;
  }

  /** "Cloud it on B": marks the change on B's copy, or takes the mark off again. */
  async toggleCloud() {
    const { n } = this.cur;
    if (this.clouding) return;
    if (!n || !this.canCloud) return this.deps.message("Pick a change that has a place on the drawing to cloud it.");
    this.clouding = true;
    this.renderCloud();
    try {
      const r = await this.deps.api("api/compare/cloud", { change: n, on: !this.clouded.has(n) });
      this.deps.toast(`${r.message}.`);
    } catch (err) {
      this.deps.toast(/** @type {Error} */ (err).message, "warn");
    } finally {
      this.clouding = false;
      this.renderCloud();
    }
  }

  /** @returns {Promise<Set<number>>} */
  async loadClouds() {
    const names = await this.deps.api("api/compare/clouds").catch(() => ({}));
    return new Set(Object.keys(names).map(Number));
  }

  /** B's markups changed: draws its page again, where it was, and marks the clouded changes. */
  refreshB() {
    this.refreshing = this.refreshing.then(() => this.redrawB());
    return this.refreshing;
  }

  async redrawB() {
    if (!this.active) return;
    this.clouded = await this.loadClouds();
    this.list.refresh();
    this.renderCloud();
    this.seq++;
    this.syncing = true;
    this.pdfO.cancelDetail();
    await this.openPdf("b");
    this.syncing = false;
    if (this.locked && !this.overlay && this.pdfA.doc) this.pdfB.applyView(this.pdfA.view, false);
    if (this.overlay) await this.showOverlay();
  }

  /**
   * The assistant moved the comparison, or a link in the chat named a place in it.
   * @param {{ change?: number, side?: "a" | "b", sheet?: string, bbox?: BBox }} spot
   */
  async goTo({ change, side, sheet, bbox }) {
    if (change) {
      const i = this.list.rows.findIndex((r) => r.n === change);
      if (i === this.list.selected) return this.pick(this.list.rows[i]);
      if (i >= 0) return this.list.select(i);
    }
    const ref = side && this.info?.[side].sheets.find((s) => s.sheetNumber === sheet);
    if (!side || !ref) return;
    const pair = this.info?.pairs.find((p) => p[side].sheetNumber === sheet);
    const spot = bbox ? { [side]: { bbox } } : undefined;
    this.cur = pair ? { a: pair.a, b: pair.b, pair, spot } : { ...this.cur, [side]: ref, pair: undefined, change: undefined, n: undefined, spot };
    await this.render(pair ? undefined : side);
    if (spot) this.pdf(side).flash();
  }

  /** What's on screen, sent with each question to the AI. */
  screen() {
    const { a, b, n } = this.cur;
    const [va, vb] = this.overlay ? [this.pdfO, this.pdfO] : [this.pdfA, this.pdfB];
    return { a: a?.sheetNumber, b: b?.sheetNumber, change: n, overlay: this.overlay, visibleA: va.visible(), visibleB: vb.visible() };
  }

  renderBar() {
    const { a, b, pair } = this.cur;
    $("cmp-lock").classList.toggle("on", this.locked);
    $("cmp-lock").setAttribute("aria-pressed", String(this.locked));
    $("cmp-lock").textContent = this.locked ? "Locked together" : "Lock together";
    $("cmp-lock-note").textContent = this.overlay ? "" : this.locked ? "pan and zoom move both sides" : "each side pans and zooms on its own";
    $("cmp-lock").hidden = this.overlay;
    $("cmp-pair").hidden = !(a && b) || Boolean(pair && pair.a.sheetNumber === a.sheetNumber && pair.b.sheetNumber === b.sheetNumber);
    const changes = this.list.rows.filter((r) => r.change);
    const at = changes.indexOf(this.list.selectedRow);
    $("cmp-steps").hidden = !changes.length;
    $("cmp-pos").textContent = at >= 0 ? `${at + 1} of ${changes.length}` : `${changes.length}`;
    for (const btn of document.querySelectorAll("#cmp-mode button")) {
      const on = (/** @type {HTMLElement} */ (btn).dataset.mode === "overlay") === this.overlay;
      btn.classList.toggle("on", on);
      btn.setAttribute("aria-pressed", String(on));
    }
    $("compare").classList.toggle("overlaid", this.overlay);
  }

  /** @param {boolean} on */
  setLocked(on) {
    this.locked = on;
    if (on && this.pdfA.doc && this.pdfB.doc) {
      this.syncing = true;
      this.pdfB.applyView(this.pdfA.view, true);
      this.syncing = false;
    }
    this.renderBar();
  }

  /** @param {boolean} on */
  setOverlay(on) {
    if (on === this.overlay) return;
    const { a, b } = this.cur;
    if (on && !(a && b && this.pdfA.doc && this.pdfB.doc)) return this.deps.message("Pick a sheet on each side, with both PDFs found, to overlay them.");
    const from = on ? this.pdfA : this.pdfO;
    const center = from.toPage(from.stageSize.w / 2, from.stageSize.h / 2);
    const scale = from.view.s;
    this.overlay = on;
    this.renderBar();
    // Its pages belong to the two PDFs, so it doesn't outlive a new copy of B.
    if (!on) this.pdfO.clear();
    // Same place and zoom in the wider or narrower pane: keep the page point in the middle.
    const keep = (/** @type {PdfView} */ to) => {
      const { w, h } = to.stageSize;
      to.applyView({ s: scale, tx: w / 2 - center.x * scale, ty: h / 2 - center.y * scale }, false);
    };
    if (on) void this.showOverlay().then(() => keep(this.pdfO));
    else requestAnimationFrame(() => [this.pdfA, ...(this.locked ? [] : [this.pdfB])].forEach(keep));
  }

  /** Draws the two current pages as one, in the overlay pane. */
  async showOverlay() {
    const { a, b } = this.cur;
    if (!a || !b || !this.pdfA.doc || !this.pdfB.doc) return;
    const docA = this.pdfA.doc;
    const docB = this.pdfB.doc;
    const doc = { numPages: 1, getPage: async () => overlayPage(await docA.getPage(a.pageIndex + 1), await docB.getPage(b.pageIndex + 1)) };
    $("cmp-overlay-what").textContent = a.sheetNumber === b.sheetNumber ? `${sheetName(b)}, overlaid` : `${a.sheetNumber} and ${b.sheetNumber}, overlaid`;
    await this.pdfO.useDoc(Promise.resolve(doc), `overlay-${this.seq}-${a.pageIndex}-${b.pageIndex}`);
    const bbox = union([this.place?.a?.bbox, this.place?.b?.bbox]);
    this.pdfO.setOverlay({ boxes: [], target: bbox ? { pageIndex: 0, bbox } : undefined });
    await this.pdfO.show(0, "keep");
  }

  /** "Compare these two sheets": treat the sheets shown as versions of each other. */
  async pairShown() {
    const { a, b } = this.cur;
    if (!a || !b) return;
    try {
      const info = await this.deps.api("api/compare/pair", { a: a.sheetNumber, b: b.sheetNumber });
      this.clouded = await this.loadClouds();
      this.show(info);
      this.locked = true;
      const i = this.list.rows.findIndex((r) => r.pair?.a.sheetNumber === a.sheetNumber && r.pair.b.sheetNumber === b.sheetNumber);
      if (i >= 0) this.list.select(i);
      else {
        const pair = info.pairs.find((/** @type {Pair} */ p) => p.a.sheetNumber === a.sheetNumber && p.b.sheetNumber === b.sheetNumber);
        if (pair) void this.showPair(pair);
      }
      this.deps.message(`Comparing ${a.sheetNumber} with ${b.sheetNumber}.`);
    } catch (err) {
      this.deps.toast(/** @type {Error} */ (err).message, "warn");
    }
  }

  /** Moves to the next or previous change in the list. */
  step(/** @type {number} */ dir) {
    const rows = this.list.rows;
    for (let i = this.list.selected + dir; i >= 0 && i < rows.length; i += dir) {
      if (rows[i].change) return this.list.select(i);
    }
  }

  views() {
    return this.overlay ? [this.pdfO] : this.locked ? [this.pdfA] : [this.pdfA, this.pdfB];
  }

  /** @param {number} f */
  zoomBy(f) {
    for (const v of this.views()) if (v.doc) v.zoomBy(f);
  }

  fit() {
    for (const v of this.views()) if (v.doc) v.fit(true);
  }

  /** @param {number} dx @param {number} dy */
  pan(dx, dy) {
    for (const v of this.views()) if (v.doc) v.pan(dx, dy);
  }

  /**
   * Keys while comparing.
   * @param {KeyboardEvent} e
   * @returns {boolean} whether the key was used
   */
  key(e) {
    const k = e.key;
    if (e.shiftKey && k.startsWith("Arrow")) {
      const step = 120;
      this.pan(k === "ArrowLeft" ? step : k === "ArrowRight" ? -step : 0, k === "ArrowUp" ? step : k === "ArrowDown" ? -step : 0);
      return true;
    }
    switch (k) {
      case "ArrowDown":
      case "j":
        this.list.move(1);
        return true;
      case "ArrowUp":
      case "k":
        this.list.move(-1);
        return true;
      case "PageDown":
      case "PageUp":
        this.list.page(k === "PageUp" ? -1 : 1);
        return true;
      case "Home":
        this.list.home();
        return true;
      case "End":
        this.list.end();
        return true;
      case "n":
      case "]":
        this.step(1);
        return true;
      case "N":
      case "[":
        this.step(-1);
        return true;
      case "o":
        this.setOverlay(!this.overlay);
        return true;
      case "l":
        if (!this.overlay) this.setLocked(!this.locked);
        return true;
      case "p":
        if (!$("cmp-pair").hidden) void this.pairShown();
        return true;
      case "M":
        void this.toggleCloud();
        return true;
      case "z":
      case "Enter":
        this.zoomToChange();
        return true;
      case "f":
      case "0":
        this.fit();
        return true;
      case "+":
      case "=":
        this.zoomBy(1.25);
        return true;
      case "-":
      case "_":
        this.zoomBy(0.8);
        return true;
      case "Escape":
        void this.close();
        return true;
    }
    return false;
  }
}
