import { basename } from "node:path";
import { compareSets, compareSheets, sheetRef, type SetComparison, type SheetComparison, type SheetRef } from "../lib/compare.js";
import { findSourcePdf, sourcePdfCandidates } from "../lib/pdf-page.js";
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

interface Loaded {
  data: DrawingSet;
  path: string;
  pdf?: string;
}

/**
 * Two drawing sets side by side: A the older one, B the newer. Sheets are paired by number,
 * then title, and each pair lists what changed; any two sheets can also be paired by hand.
 */
export class GuiCompare {
  private result: SetComparison;
  private sides: Record<CompareSideName, Loaded>;

  constructor(a: { data: DrawingSet; path: string }, b: { data: DrawingSet; path: string }) {
    const pdf = (s: { data: DrawingSet; path: string }) => findSourcePdf(sourcePdfCandidates(s.path, s.data));
    this.sides = { a: { ...a, pdf: pdf(a) }, b: { ...b, pdf: pdf(b) } };
    this.result = compareSets(a.data, b.data);
  }

  get files(): [string, string] {
    return [this.sides.a.path, this.sides.b.path];
  }

  pdfFile(side: CompareSideName): string | undefined {
    return this.sides[side].pdf;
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
}
