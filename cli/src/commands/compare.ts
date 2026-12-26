import { basename } from "node:path";
import { output } from "../lib/output.js";
import { compareSets, type Change, type SetComparison, type SheetRef } from "../lib/compare.js";
import type { CommandOptions, DrawingSet } from "../types.js";

const MARK: Record<Change["kind"], string> = { added: "+", removed: "-", changed: "~", moved: ">" };

/** How a thing changed: `Dimensions 10'-0" x 11'-0" → 11'-6" x 11'-0"`, `moved 3'-0" right`, or `added`. */
export function changeHow(c: Change): string {
  return [
    ...(c.fields ?? []).map((f) => `${f.name} ${f.before ?? "(none)"} → ${f.after ?? "(none)"}`),
    ...(c.moved ? [`moved ${c.moved}`] : []),
    ...(c.kind === "added" || c.kind === "removed" ? [c.kind + (c.note ? ` (${c.note})` : "")] : []),
  ].join("; ");
}

/** One line per change: `~ Kitchen (Main Floor Plan · Rooms): Dimensions 10'-0" x 11'-0" → 11'-6" x 11'-0"`. */
export function changeLine(c: Change): string {
  return `${MARK[c.kind]} ${c.what}${c.where ? ` (${c.where})` : ""}: ${changeHow(c)}`;
}

const sheetName = (s: SheetRef) => `${s.sheetNumber} ${s.title}`;

export function formatComparison(r: SetComparison, nameA: string, nameB: string): string[] {
  const lines: string[] = [];
  const changed = r.pairs.filter((p) => p.changes.length);
  for (const p of changed) {
    const head = p.a.sheetNumber === p.b.sheetNumber ? sheetName(p.b) : `${sheetName(p.a)} → ${sheetName(p.b)}`;
    lines.push(`${head}: ${p.changes.length} change${p.changes.length === 1 ? "" : "s"}`);
    for (const c of p.changes) lines.push(`  ${changeLine(c)}`);
    lines.push("");
  }
  if (r.onlyA.length) lines.push(`Only in ${nameA}: ${r.onlyA.map(sheetName).join(", ")}`);
  if (r.onlyB.length) lines.push(`Only in ${nameB}: ${r.onlyB.map(sheetName).join(", ")}`);
  const same = r.pairs.filter((p) => !p.changes.length);
  if (same.length) lines.push(`No changes: ${same.map((p) => p.b.sheetNumber).join(", ")}`);
  if (!r.pairs.length) lines.push("No sheets match by number or title.");
  while (lines.at(-1) === "") lines.pop();
  return lines;
}

/** `aecdo compare <a> <b>`: what changed from set a to set b, sheet by sheet. */
export async function compare(a: DrawingSet, b: DrawingSet, files: [string, string], opts: CommandOptions = {}): Promise<void> {
  const result = compareSets(a, b);
  if (opts.format === "json") return output(result, opts);
  await output(formatComparison(result, basename(files[0]), basename(files[1])).join("\n"), opts);
}
