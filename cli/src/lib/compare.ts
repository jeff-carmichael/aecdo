import type { Drawing, DrawingSet, Item, Layer, Note, Sheet, Table } from "../types.js";
import { fieldName, itemName, plainValue } from "../commands/page.js";
import { parseTable } from "./table.js";
import type { BBox } from "./pdf-page.js";

export interface SheetRef {
  sheetNumber: string;
  title: string;
  pageIndex: number;
}

/** Where a change is on one side's page, so the app can outline it. */
export interface Spot {
  id?: string;
  bbox?: BBox;
}

export interface FieldChange {
  name: string;
  before?: string;
  after?: string;
}

export type ChangeKind = "added" | "removed" | "changed" | "moved";

export interface Change {
  kind: ChangeKind;
  /** The thing that changed: "Kitchen", "Door Schedule: 105A", "Note". */
  what: string;
  /** Where it is on the sheet: "Main Floor Plan · Rooms". */
  where: string;
  fields?: FieldChange[];
  /** How far it moved, e.g. "about 1'-3\" up". */
  moved?: string;
  /** A short extra, e.g. "4 items". */
  note?: string;
  a?: Spot;
  b?: Spot;
}

export type PairedBy = "number" | "title" | "hand";

export interface SheetComparison {
  a: SheetRef;
  b: SheetRef;
  by: PairedBy;
  changes: Change[];
}

export interface SetComparison {
  pairs: SheetComparison[];
  onlyA: SheetRef[];
  onlyB: SheetRef[];
}

/** Below this, in PDF points, a box that shifted counts as the same place: extraction never draws boxes exactly the same. */
const MOVE_MIN = 9;

export function sheetRef(s: Sheet): SheetRef {
  return { sheetNumber: s.sheetNumber, title: s.title, pageIndex: s.pageIndex };
}

const norm = (s: string | undefined) => (s ?? "").trim().toLowerCase().replace(/\s+/g, " ");

/**
 * Pairs the sheets of two versions of a set: by sheet number first, then by title for sheets
 * that were renumbered. A title only pairs when exactly one sheet on each side has it.
 */
export function matchSheets(a: Sheet[], b: Sheet[]): { pairs: [Sheet, Sheet, PairedBy][]; onlyA: Sheet[]; onlyB: Sheet[] } {
  const pairs: [Sheet, Sheet, PairedBy][] = [];
  const left = new Set(b);
  const byNumber = new Map<string, Sheet>();
  for (const s of b) if (!byNumber.has(norm(s.sheetNumber))) byNumber.set(norm(s.sheetNumber), s);
  const rest: Sheet[] = [];
  for (const s of a) {
    const m = byNumber.get(norm(s.sheetNumber));
    if (m && left.has(m)) {
      pairs.push([s, m, "number"]);
      left.delete(m);
    } else rest.push(s);
  }
  const countTitles = (list: Iterable<Sheet>) => {
    const n = new Map<string, number>();
    for (const s of list) n.set(norm(s.title), (n.get(norm(s.title)) ?? 0) + 1);
    return n;
  };
  const titlesA = countTitles(rest);
  const titlesB = countTitles(left);
  const onlyA: Sheet[] = [];
  for (const s of rest) {
    const t = norm(s.title);
    const m = t && titlesA.get(t) === 1 && titlesB.get(t) === 1 ? [...left].find((x) => norm(x.title) === t) : undefined;
    if (m) {
      pairs.push([s, m, "title"]);
      left.delete(m);
    } else onlyA.push(s);
  }
  pairs.sort((x, y) => x[0].pageIndex - y[0].pageIndex);
  return { pairs, onlyA, onlyB: b.filter((s) => left.has(s)) };
}

/** Compares two drawing sets: every pair of sheets, and the sheets only one of them has. */
export function compareSets(a: DrawingSet, b: DrawingSet): SetComparison {
  const m = matchSheets(a.sheets ?? [], b.sheets ?? []);
  return {
    pairs: m.pairs.map(([sa, sb, by]) => compareSheets(sa, sb, by)),
    onlyA: m.onlyA.map(sheetRef),
    onlyB: m.onlyB.map(sheetRef),
  };
}

/** What changed from sheet `a` to sheet `b`: drawings, layers, items, table rows, and notes. */
export function compareSheets(a: Sheet, b: Sheet, by: PairedBy = "number"): SheetComparison {
  const changes: Change[] = [];
  if (norm(a.title) !== norm(b.title)) changes.push({ kind: "changed", what: "Sheet title", where: "", fields: [{ name: "Title", before: a.title, after: b.title }] });
  compareDrawings(a.drawings ?? [], b.drawings ?? [], changes);
  compareTables(a.tables ?? [], b.tables ?? [], changes);
  compareNotes(a.notes ?? [], b.notes ?? [], changes);
  return { a: sheetRef(a), b: sheetRef(b), by, changes };
}

const drawingName = (d: Drawing) => d.label ?? d.title ?? "Untitled drawing";
const tableName = (t: Table) => t.label ?? t.title ?? "Untitled table";
const spot = (x: { "@id": string; bbox?: BBox }): Spot => ({ id: x["@id"], ...(x.bbox ? { bbox: x.bbox } : {}) });

/** Pairs two lists by a name, in order for repeated names; returns the pairs and what's left on each side. */
function pairByName<T>(a: T[], b: T[], name: (x: T) => string): { pairs: [T, T][]; onlyA: T[]; onlyB: T[] } {
  const pool = new Map<string, T[]>();
  for (const x of b) {
    const k = norm(name(x));
    pool.set(k, [...(pool.get(k) ?? []), x]);
  }
  const pairs: [T, T][] = [];
  const onlyA: T[] = [];
  for (const x of a) {
    const m = pool.get(norm(name(x)))?.shift();
    if (m) pairs.push([x, m]);
    else onlyA.push(x);
  }
  const used = new Set(pairs.map((p) => p[1]));
  return { pairs, onlyA, onlyB: b.filter((x) => !used.has(x)) };
}

function compareDrawings(a: Drawing[], b: Drawing[], out: Change[]): void {
  const m = pairByName(a, b, drawingName);
  // A drawing that was renamed: pair what's left in order when one of each kind remains.
  for (const da of [...m.onlyA]) {
    const same = m.onlyB.filter((d) => d.drawingType === da.drawingType);
    const alone = m.onlyA.filter((d) => d.drawingType === da.drawingType).length === 1;
    if (same.length === 1 && alone) {
      m.pairs.push([da, same[0]]);
      m.onlyA.splice(m.onlyA.indexOf(da), 1);
      m.onlyB.splice(m.onlyB.indexOf(same[0]), 1);
    }
  }
  for (const [da, db] of m.pairs) {
    const where = drawingName(db);
    const fields: FieldChange[] = [];
    if (norm(drawingName(da)) !== norm(drawingName(db))) fields.push({ name: "Name", before: drawingName(da), after: drawingName(db) });
    if (norm(da.scale) !== norm(db.scale)) fields.push({ name: "Scale", before: da.scale, after: db.scale });
    if (norm(da.drawingType) !== norm(db.drawingType)) fields.push({ name: "Type", before: da.drawingType, after: db.drawingType });
    if (fields.length) out.push({ kind: "changed", what: drawingName(db), where: "Drawing", fields, a: spot(da), b: spot(db) });
    compareLayers(da, db, where, out);
  }
  for (const d of m.onlyA) out.push({ kind: "removed", what: drawingName(d), where: "Drawing", note: countNote(d.layers), a: spot(d) });
  for (const d of m.onlyB) out.push({ kind: "added", what: drawingName(d), where: "Drawing", note: countNote(d.layers), b: spot(d) });
}

function countNote(layers: Layer[] = []): string {
  const n = layers.reduce((sum, l) => sum + (l.items?.length ?? 0), 0);
  return `${n} item${n === 1 ? "" : "s"}`;
}

function compareLayers(da: Drawing, db: Drawing, drawing: string, out: Change[]): void {
  const m = pairByName(da.layers ?? [], db.layers ?? [], (l) => l.name);
  for (const [la, lb] of m.pairs) compareItems(la.items ?? [], lb.items ?? [], `${drawing} · ${lb.name}`, db.scale, out);
  for (const l of m.onlyA) out.push({ kind: "removed", what: `${l.name} layer`, where: drawing, note: countNote([l]), a: spot(l) });
  for (const l of m.onlyB) out.push({ kind: "added", what: `${l.name} layer`, where: drawing, note: countNote([l]), b: spot(l) });
}

const center = (b: BBox) => [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2] as const;
const distance = (a?: BBox, b?: BBox) => (a && b ? Math.hypot(center(a)[0] - center(b)[0], center(a)[1] - center(b)[1]) : 0);

/**
 * Pairs items by name, and among items of the same name (several "Door 3068"), the nearest ones.
 * Then an item left on each side in about the same place is one item renamed, e.g. a door tag
 * whose mark changed.
 */
function pairItems(a: Item[], b: Item[]): { pairs: [Item, Item][]; onlyA: Item[]; onlyB: Item[] } {
  const groups = new Map<string, { a: Item[]; b: Item[] }>();
  const group = (k: string) => groups.get(k) ?? groups.set(k, { a: [], b: [] }).get(k)!;
  for (const x of a) group(norm(itemName(x))).a.push(x);
  for (const x of b) group(norm(itemName(x))).b.push(x);
  const pairs: [Item, Item][] = [];
  const onlyA: Item[] = [];
  const onlyB: Item[] = [];
  for (const g of groups.values()) {
    // Closest pairs first across the whole group, so an earlier item can't take a later one's match.
    const byDistance = g.a.flatMap((x) => g.b.map((y) => ({ x, y, d: distance(x.bbox, y.bbox) }))).sort((p, q) => p.d - q.d);
    const takenA = new Set<Item>();
    const takenB = new Set<Item>();
    for (const { x, y } of byDistance) {
      if (takenA.has(x) || takenB.has(y)) continue;
      pairs.push([x, y]);
      takenA.add(x);
      takenB.add(y);
    }
    onlyA.push(...g.a.filter((x) => !takenA.has(x)));
    onlyB.push(...g.b.filter((y) => !takenB.has(y)));
  }
  for (const x of [...onlyA]) {
    const box = x.bbox;
    if (!box) continue;
    const reach = Math.max(MOVE_MIN, Math.min(box[2] - box[0], box[3] - box[1]) * 0.5);
    const candidates = onlyB.filter((y) => y.bbox && distance(box, y.bbox) <= reach).sort((p, q) => distance(box, p.bbox) - distance(box, q.bbox));
    if (!candidates.length) continue;
    pairs.push([x, candidates[0]]);
    onlyA.splice(onlyA.indexOf(x), 1);
    onlyB.splice(onlyB.indexOf(candidates[0]), 1);
  }
  return { pairs, onlyA, onlyB };
}

function compareItems(a: Item[], b: Item[], where: string, scale: string | undefined, out: Change[]): void {
  const m = pairItems(a, b);
  for (const [ia, ib] of m.pairs) {
    const fields = compareData(ia.data, ib.data);
    if (itemName(ia) !== itemName(ib)) fields.unshift({ name: "Name", before: itemName(ia), after: itemName(ib) });
    const moved = movedText(ia.bbox, ib.bbox, scale);
    if (!fields.length && !moved) continue;
    out.push({ kind: fields.length ? "changed" : "moved", what: itemName(ib), where, ...(fields.length ? { fields } : {}), ...(moved ? { moved } : {}), a: spot(ia), b: spot(ib) });
  }
  for (const x of m.onlyA) out.push({ kind: "removed", what: itemName(x), where, a: spot(x) });
  for (const x of m.onlyB) out.push({ kind: "added", what: itemName(x), where, b: spot(x) });
}

function compareData(a: Record<string, unknown>, b: Record<string, unknown>): FieldChange[] {
  const keys = [...new Set([...Object.keys(a ?? {}), ...Object.keys(b ?? {})])].filter((k) => k !== "label");
  const fields: FieldChange[] = [];
  for (const k of keys) {
    const before = a?.[k] === undefined ? undefined : plainValue(a[k]);
    const after = b?.[k] === undefined ? undefined : plainValue(b[k]);
    if (before !== after) fields.push({ name: fieldName(k), ...(before !== undefined ? { before } : {}), ...(after !== undefined ? { after } : {}) });
  }
  return fields;
}

/** Inches on paper per real foot, from a scale like `1/4" = 1'-0"` or `1" = 20'`. */
export function inchesPerFoot(scale: string | undefined): number | undefined {
  if (!scale) return undefined;
  const s = scale.replace(/[″”]/g, '"').replace(/[′’]/g, "'");
  const arch = /(\d+(?:\.\d+)?)?[\s-]*(?:(\d+)\s*\/\s*(\d+))?\s*"\s*=\s*1\s*'\s*-?\s*0?\s*"?/.exec(s);
  if (arch && (arch[1] || arch[2])) {
    const whole = arch[1] ? Number(arch[1]) : 0;
    const frac = arch[2] ? Number(arch[2]) / Number(arch[3]) : 0;
    // "1-1/2"" is whole + fraction; "1/4"" has only the fraction.
    const inches = whole + frac;
    if (inches > 0) return inches;
  }
  const eng = /1\s*"\s*=\s*(\d+(?:\.\d+)?)\s*'/.exec(s);
  if (eng) return 1 / Number(eng[1]);
  return undefined;
}

/** `15` inches → `1'-3"`. */
export function feetInches(inches: number): string {
  const total = Math.round(inches);
  const ft = Math.floor(total / 12);
  const inch = total % 12;
  return ft ? `${ft}'-${inch}"` : `${inch}"`;
}

/** How far a box moved, in real units when the drawing's scale is known, or undefined if it stayed put. */
export function movedText(a: BBox | undefined, b: BBox | undefined, scale?: string): string | undefined {
  if (!a || !b) return undefined;
  const size = Math.min(a[2] - a[0], a[3] - a[1], b[2] - b[0], b[3] - b[1]);
  const d = distance(a, b);
  if (d < Math.max(MOVE_MIN, size * 0.1)) return undefined;
  const [ax, ay] = center(a);
  const [bx, by] = center(b);
  const dx = bx - ax;
  const dy = by - ay;
  const dir = Math.abs(dx) > Math.abs(dy) * 2 ? (dx > 0 ? "right" : "left") : Math.abs(dy) > Math.abs(dx) * 2 ? (dy > 0 ? "down" : "up") : `${dy > 0 ? "down" : "up"} and ${dx > 0 ? "right" : "left"}`;
  const ipf = inchesPerFoot(scale);
  return ipf ? `about ${feetInches(((d / 72) * 12) / ipf)} ${dir}` : dir;
}

function compareTables(a: Table[], b: Table[], out: Change[]): void {
  const m = pairByName(a, b, tableName);
  for (const [ta, tb] of m.pairs) {
    if (ta.content === tb.content) continue;
    compareRows(parseTable(ta.content), parseTable(tb.content), tableName(tb), spot(ta), spot(tb), out);
  }
  for (const t of m.onlyA) out.push({ kind: "removed", what: tableName(t), where: "Table", a: spot(t) });
  for (const t of m.onlyB) out.push({ kind: "added", what: tableName(t), where: "Table", b: spot(t) });
}

/** Rows keyed by their first cell (a door mark, a room number), the first row being the column names. */
function compareRows(a: string[][], b: string[][], table: string, sa: Spot, sb: Spot, out: Change[]): void {
  const header = b[0] ?? a[0] ?? [];
  const rowsA = a.slice(1);
  const rowsB = b.slice(1);
  const m = pairByName(rowsA, rowsB, (r) => r[0] ?? "");
  const col = (i: number) => header[i] || `Column ${i + 1}`;
  const where = "Table";
  for (const [ra, rb] of m.pairs) {
    const fields: FieldChange[] = [];
    for (let i = 1; i < Math.max(ra.length, rb.length); i++) {
      if ((ra[i] ?? "") !== (rb[i] ?? "")) fields.push({ name: col(i), ...(ra[i] ? { before: ra[i] } : {}), ...(rb[i] ? { after: rb[i] } : {}) });
    }
    if (fields.length) out.push({ kind: "changed", what: `${table}: ${rb[0]}`, where, fields, a: sa, b: sb });
  }
  for (const r of m.onlyA) out.push({ kind: "removed", what: `${table}: ${r[0] ?? ""}`, where, note: r.slice(1).filter(Boolean).join(" · "), a: sa });
  for (const r of m.onlyB) out.push({ kind: "added", what: `${table}: ${r[0] ?? ""}`, where, note: r.slice(1).filter(Boolean).join(" · "), b: sb });
  if (norm(a[0]?.join("|")) !== norm(b[0]?.join("|")) && a.length && b.length) {
    out.push({ kind: "changed", what: `${table}: columns`, where, fields: [{ name: "Columns", before: a[0].join(", "), after: b[0].join(", ") }], a: sa, b: sb });
  }
}

const words = (s: string) => new Set(norm(s).split(/[^a-z0-9]+/).filter(Boolean));

function similarity(a: string, b: string): number {
  const wa = words(a);
  const wb = words(b);
  if (!wa.size || !wb.size) return 0;
  let both = 0;
  for (const w of wa) if (wb.has(w)) both++;
  return both / (wa.size + wb.size - both);
}

const noteName = (n: Note) => {
  const t = n.content.trim().replace(/\s+/g, " ");
  return t.length > 48 ? `${t.slice(0, 47)}…` : t;
};

function compareNotes(a: Note[], b: Note[], out: Change[]): void {
  const m = pairByName(a, b, (n) => n.content);
  // Notes that were reworded: pair each with its most similar note, if they share most of their words.
  const edits: [number, Note, Note][] = [];
  for (const na of m.onlyA) for (const nb of m.onlyB) edits.push([similarity(na.content, nb.content), na, nb]);
  edits.sort((x, y) => y[0] - x[0]);
  const used = new Set<Note>();
  for (const [score, na, nb] of edits) {
    if (score < 0.5) break;
    if (used.has(na) || used.has(nb)) continue;
    used.add(na).add(nb);
    out.push({ kind: "changed", what: noteName(nb), where: "Note", fields: [{ name: "Text", before: na.content, after: nb.content }], a: spot(na), b: spot(nb) });
  }
  for (const n of m.onlyA) if (!used.has(n)) out.push({ kind: "removed", what: noteName(n), where: "Note", a: spot(n) });
  for (const n of m.onlyB) if (!used.has(n)) out.push({ kind: "added", what: noteName(n), where: "Note", b: spot(n) });
}
