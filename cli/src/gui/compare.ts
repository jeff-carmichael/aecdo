import { existsSync } from "node:fs";
import { basename } from "node:path";
import { changeHow, changeLine } from "../commands/compare.js";
import { buildRefIndex } from "../commands/explore.js";
import { MarkupSession, type MarkupRequest } from "../commands/markups.js";
import { compareSets, compareSheets, sheetRef, type Change, type SetComparison, type SheetComparison, type SheetRef } from "../lib/compare.js";
import type { AssistantMarkups } from "../lib/assistant.js";
import { listSavedMarkups, markupCopyPath, markupSetSlug, type Markup } from "../lib/markup.js";
import { findSourcePdf, sourcePdfCandidates, type BBox } from "../lib/pdf-page.js";
import type { DrawingSet } from "../types.js";

export type CompareSideName = "a" | "b";

export interface CompareSide {
  name: string;
  file: string;
  sheets: SheetRef[];
  /** Whether its PDF was found; the app shows it at /compare/<side>.pdf. */
  pdf: boolean;
}

export interface CompareInfo extends SetComparison {
  a: CompareSide;
  b: CompareSide;
}

/** What the compare view shows, as the app reports it with each question. */
export interface CompareScreen {
  /** Sheet number shown on each side. */
  a?: string;
  b?: string;
  /** The selected change, numbered from 1 through every pair in order. */
  change?: number;
  overlay?: boolean;
  /** The part of the page in view on each side, in PDF points; left out when it's the whole page. */
  visibleA?: BBox;
  visibleB?: BBox;
}

/** Where the app should take the comparison: a change, or a sheet on either side, with a spot on it. */
export type CompareSpot = { change: number } | { side: CompareSideName; sheet: string; bbox?: BBox };

export interface CompareSource {
  data: DrawingSet;
  path: string;
  /** Its PDF and markups, when it's the set open in the app. */
  pdf?: string;
  markups?: MarkupSession;
}

interface Loaded {
  data: DrawingSet;
  path: string;
  pdf?: string;
}

export interface CompareHooks {
  /** B's clouds changed, so its page needs drawing again. */
  onMarkups?(): void;
  /** The assistant moved the comparison. */
  onShow?(spot: CompareSpot): void;
}

/** The markup set on B that "Cloud it on B" adds to. */
export const REVISION_SET = "Revisions";

/**
 * Two drawing sets side by side: A the older one, B the newer. Sheets are paired by number,
 * then title, and each pair lists what changed; any two sheets can also be paired by hand.
 */
export class GuiCompare {
  private result: SetComparison;
  private sides: Record<CompareSideName, Loaded>;
  private onB: MarkupSession;
  /** The set clouds go to: Revisions, until the assistant is asked for another. */
  private markupSet = REVISION_SET;
  /** What was on screen with the last question. */
  screen: CompareScreen = {};

  constructor(
    a: CompareSource,
    b: CompareSource,
    private hooks: CompareHooks = {}
  ) {
    const load = ({ data, path, pdf }: CompareSource): Loaded => ({ data, path, pdf: pdf ?? findSourcePdf(sourcePdfCandidates(path, data)) });
    this.sides = { a: load(a), b: load(b) };
    this.result = compareSets(a.data, b.data);
    this.onB =
      b.markups ??
      new MarkupSession(b.data, {
        locatePdf: () => ({ path: this.sides.b.pdf, looked: sourcePdfCandidates(b.path, b.data) }),
        target: () => ({ error: "Nothing is selected." }),
      });
  }

  get files(): [string, string] {
    return [this.sides.a.path, this.sides.b.path];
  }

  data(side: CompareSideName): DrawingSet {
    return this.sides[side].data;
  }

  /** The PDF to show: for B, the copy with its revision clouds once there is one. */
  pdfFile(side: CompareSideName): string | undefined {
    return (side === "b" ? this.markedCopy() : undefined) ?? this.sides[side].pdf;
  }

  private markedCopy(): string | undefined {
    const pdf = this.sides.b.pdf;
    const copy = pdf && markupCopyPath(pdf, markupSetSlug(this.markupSet));
    return copy && existsSync(copy) ? copy : undefined;
  }

  /** Every change with the pair it's in, in the order the app lists them. */
  private get changes(): { change: Change; pair: SheetComparison }[] {
    return this.result.pairs.flatMap((pair) => pair.changes.map((change) => ({ change, pair })));
  }

  private at(n: number): { change: Change; pair: SheetComparison } {
    const found = this.changes[n - 1];
    if (!found) throw new Error(`No change ${n}. There are ${this.changes.length}.`);
    return found;
  }

  info(): CompareInfo {
    const side = (s: Loaded): CompareSide => ({ name: basename(s.path).replace(/\.jsonld$/i, ""), file: basename(s.path), sheets: (s.data.sheets ?? []).map(sheetRef), pdf: Boolean(s.pdf) });
    return { a: side(this.sides.a), b: side(this.sides.b), ...this.result };
  }

  /**
   * Treats two sheets as versions of one another, e.g. one renumbered and renamed: they leave
   * any pair they were in, and their changes are listed first.
   */
  pair(sheetA: string, sheetB: string): CompareInfo {
    const sa = this.sides.a.data.sheets.find((s) => s.sheetNumber === sheetA);
    const sb = this.sides.b.data.sheets.find((s) => s.sheetNumber === sheetB);
    if (!sa) throw new Error(`No sheet "${sheetA}" in ${basename(this.sides.a.path)}.`);
    if (!sb) throw new Error(`No sheet "${sheetB}" in ${basename(this.sides.b.path)}.`);
    const r = this.result;
    const freed = r.pairs.filter((p) => p.a.sheetNumber === sheetA || p.b.sheetNumber === sheetB);
    const pairs: SheetComparison[] = [compareSheets(sa, sb, "hand"), ...r.pairs.filter((p) => !freed.includes(p))];
    const byPage = (x: SheetRef, y: SheetRef) => x.pageIndex - y.pageIndex;
    const onlyA = [...r.onlyA, ...freed.map((p) => p.a)].filter((s) => s.sheetNumber !== sheetA).sort(byPage);
    const onlyB = [...r.onlyB, ...freed.map((p) => p.b)].filter((s) => s.sheetNumber !== sheetB).sort(byPage);
    this.result = { pairs, onlyA, onlyB };
    return this.info();
  }

  // ── Clouds on B ──────────────────────────────────────────

  /** Where a change is on B's page; something removed is marked where it was. */
  private spotOnB({ change, pair }: { change: Change; pair: SheetComparison }): { bbox?: BBox; sheet: string } {
    return { bbox: change.b?.bbox ?? change.a?.bbox, sheet: pair.b.sheetNumber };
  }

  private cloudText(c: Change): string {
    return `${c.what}: ${changeHow(c)}`;
  }

  /** The changes already clouded on B, by number, with their markups' names. */
  async clouds(): Promise<Record<number, string>> {
    const copy = this.markedCopy();
    const marks = copy ? (await listSavedMarkups(copy)).filter((m) => m.kind === "cloud" && m.bbox) : [];
    const out: Record<number, string> = {};
    if (!marks.length) return out;
    this.changes.forEach((c, i) => {
      const { bbox } = this.spotOnB(c);
      if (!bbox) return;
      const [x, y] = [(bbox[0] + bbox[2]) / 2, (bbox[1] + bbox[3]) / 2];
      const text = this.cloudText(c.change);
      const mark = marks.find(({ pageIndex, text: t, bbox: b }) => pageIndex === c.pair.b.pageIndex && t === text && b && x >= b[0] && x <= b[2] && y >= b[1] && y <= b[3]);
      if (mark) out[i + 1] = mark.name;
    });
    return out;
  }

  /** Clouds change `n` on B's copy, or takes its cloud off again. */
  async cloud(n: number, on = true): Promise<string> {
    const found = this.at(n);
    const { bbox, sheet } = this.spotOnB(found);
    const name = (await this.clouds())[n];
    if (on === Boolean(name)) return on ? "That change is already clouded on B." : "That change has no cloud on B.";
    if (!on) {
      await this.inSet(() => this.onB.remove(name), true);
      return `Took the cloud off ${found.change.what}`;
    }
    if (!bbox) throw new Error("This change has no place on the page to cloud.");
    await this.addMarkup({ kind: "cloud", text: this.cloudText(found.change), bbox, sheet });
    return `Clouded ${found.change.what} on B, in ${basename(this.onB.outPath())}`;
  }

  private async addMarkup(req: MarkupRequest): Promise<Markup> {
    const place = req.bbox ? { bbox: req.bbox, sheet: req.sheet ?? this.screen.b } : this.screen.change ? this.spotOnB(this.at(this.screen.change)) : undefined;
    if (!place?.bbox) throw new Error("No change with a place on the page is selected. Navigate to one, or pass a bbox and B's sheet.");
    this.useSet(req.set ?? this.markupSet);
    const markup = await this.onB.add({ ...req, ...place, set: undefined });
    this.hooks.onMarkups?.();
    return markup;
  }

  private useSet(name: string) {
    const set = this.onB.useSet(name);
    this.markupSet = set.name;
    return set;
  }

  /** B's markups as the assistant works with them: in the revision set, around the selected change unless it says where. */
  readonly markups: AssistantMarkups = {
    add: (req) => this.addMarkup(req),
    useSet: (name) => {
      const set = this.useSet(name);
      this.hooks.onMarkups?.();
      return set;
    },
    describe: (m) => this.onB.describe(m),
    lines: () => this.inSet(() => this.onB.lines()),
    remove: (which) => this.inSet(() => this.onB.remove(which), true),
    edit: (n, text) => this.inSet(() => this.onB.edit(n, text), true),
    outPath: () => this.onB.outPath(),
  };

  private async inSet<T>(fn: () => Promise<T>, changes = false): Promise<T> {
    this.useSet(this.markupSet);
    const result = await fn();
    if (changes) this.hooks.onMarkups?.();
    return result;
  }

  // ── The assistant's view ─────────────────────────────────

  /** The comparison on screen, for the assistant: what's shown and selected first, then every change. */
  context(): Record<string, unknown> {
    const { a, b, change, overlay, visibleA, visibleB } = this.screen;
    const all = this.changes.map((c, i) => ({ number: i + 1, ...c }));
    const selected = change ? all[change - 1] : undefined;
    const shown = this.result.pairs.find((p) => p.a.sheetNumber === a && p.b.sheetNumber === b);
    const side = (s: CompareSideName, sheet?: string, visible?: BBox) => ({
      file: basename(this.sides[s].path),
      sheetShown: this.sides[s].data.sheets.map(sheetRef).find((r) => r.sheetNumber === sheet),
      ...(visible ? { zoomedInOn: visible } : {}),
    });
    const names = (sheets: SheetRef[]) => sheets.map((s) => `${s.sheetNumber} ${s.title}`);
    return {
      view: "comparison of two drawing sets",
      shownAs: overlay ? "overlay: red is only in A, blue only in B" : "side by side",
      A: side("a", a, visibleA),
      B: side("b", b, visibleB),
      ...(selected ? { selectedChange: { number: selected.number, ...selected.change } } : {}),
      ...(a && b && !shown ? { note: "The two sheets shown aren't matched to each other, so their changes aren't listed." } : {}),
      changesOnTheseSheets: all.filter((c) => c.pair === shown).map((c) => ({ number: c.number, ...c.change })),
      changesOnOtherSheets: all.filter((c) => c.pair !== shown).map((c) => `${c.number}. ${c.pair.b.sheetNumber}: ${changeLine(c.change)}`),
      sheetsOnlyInA: names(this.result.onlyA),
      sheetsOnlyInB: names(this.result.onlyB),
      sheetsWithNoChanges: this.result.pairs.filter((p) => !p.changes.length).map((p) => p.b.sheetNumber),
    };
  }

  /** Moves the comparison to a change number or a sheet number, as the assistant's navigate tool. */
  navigate(command: string): Record<string, unknown> {
    const sel = command.trim().toLowerCase();
    const n = /^\d+$/.test(sel) ? Number(sel) : 0;
    const is = (s: SheetRef) => s.sheetNumber.toLowerCase() === sel;
    const pair = this.result.pairs.find((p) => is(p.b) || is(p.a));
    if (n && this.changes[n - 1]) {
      const { pair: p } = this.at(n);
      this.screen = { overlay: this.screen.overlay, a: p.a.sheetNumber, b: p.b.sheetNumber, change: n };
      this.hooks.onShow?.({ change: n });
    } else if (pair) {
      this.screen = { overlay: this.screen.overlay, a: pair.a.sheetNumber, b: pair.b.sheetNumber };
      this.hooks.onShow?.({ side: "b", sheet: pair.b.sheetNumber });
    } else {
      const side = this.result.onlyB.some(is) ? "b" : this.result.onlyA.some(is) ? "a" : undefined;
      if (!side) return { ...this.context(), output: `No change or sheet "${command}" in this comparison.` };
      const sheet = this.sides[side].data.sheets.find((s) => is(s))!.sheetNumber;
      this.screen = { overlay: this.screen.overlay, a: this.screen.a, b: this.screen.b, [side]: sheet };
      this.hooks.onShow?.({ side, sheet });
    }
    return this.context();
  }

  /** Takes the app to what's selected again, zoomed in. */
  showSelected(): string {
    const { change, b } = this.screen;
    if (change) this.hooks.onShow?.({ change });
    return change ? `Showing change ${change}, outlined on both sheets.` : `The comparison is showing${b ? ` sheet ${b}` : ""}. Navigate to a change to zoom to it.`;
  }

  /** Where an id is: the change it's part of, else its sheet and box in B, or in A. */
  find(id: string): CompareSpot | undefined {
    const n = this.changes.findIndex(({ change }) => change.b?.id === id || change.a?.id === id);
    if (n >= 0) return { change: n + 1 };
    for (const side of ["b", "a"] as const) {
      const t = buildRefIndex(this.sides[side].data).get(id);
      if (!t) continue;
      const thing = t.item ?? t.layer ?? t.drawing ?? t.entry?.value;
      return { side, sheet: t.sheet.sheetNumber, ...(thing && "bbox" in thing && thing.bbox ? { bbox: thing.bbox } : {}) };
    }
    return undefined;
  }
}
