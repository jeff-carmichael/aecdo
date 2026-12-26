import { randomUUID } from "node:crypto";
import { closeSync, existsSync, openSync, readSync, readdirSync, statSync } from "node:fs";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join } from "node:path";
import type { PDFArray, PDFDocument, PDFFont, PDFObject, PDFPage, PDFRef, PDFDict, PDFContext } from "pdf-lib";
import { sha256 } from "./hash.js";
import { bboxToUserSpace, displaySize, userRectToBBox, userToDisplay, type BBox, type Box } from "./pdf-page.js";

type PdfLib = typeof import("pdf-lib");

export const MARKUP_KINDS = ["cloud", "callout", "note"] as const;
export type MarkupKind = (typeof MARKUP_KINDS)[number];

/** A markup to add to the PDF. Coordinates are like bbox: PDF points from the top-left of the page as displayed. */
export interface Markup {
  id: string;
  kind: MarkupKind;
  pageIndex: number;
  sheetNumber: string;
  /** What the markup is about: the cloud's outline, the callout's target, or where the note is pinned. */
  bbox: BBox;
  text: string;
  /** Human-readable target, e.g. "item Door 209B". */
  label?: string;
  /** The AECDO `@id` of the target, stored in the annotation so it can be traced back. */
  itemId?: string;
  /** Where the callout's text box or the note's icon goes (top-left corner); placed automatically when absent. */
  at?: [number, number];
  /** The markup set's name, kept on the annotation and in its subject; left out for the default set. */
  set?: string;
}

export interface SavedMarkup {
  pageIndex: number;
  kind: MarkupKind | "other";
  text: string;
  name: string;
  /** Where it is on the page as displayed, like bbox: the cloud, the callout's text box, or the note's icon. */
  bbox?: BBox;
  /** Where a callout's arrow points, on the page as displayed. */
  tip?: [number, number];
  itemId?: string;
  set?: string;
}

export const MARKUP_AUTHOR = "aecdo assistant";
export const MARKUP_NAME_PREFIX = "aecdo-";
const ITEM_KEY = "AECDO_Item";
const SET_KEY = "AECDO_Set";
/** Keys in a copy's document info (Acrobat: File → Properties → Custom), so the app and people can tell which version a PDF is without trusting its file name. */
const INFO_SET = "AECDOMarkupSet";
const INFO_SOURCE = "AECDOSourcePDF";
const INFO_SOURCE_SHA = "AECDOSourceSHA256";
const SUBJECTS: Record<MarkupKind, string> = { cloud: "Cloud", callout: "Callout", note: "Note" };
/** "Code review: Cloud", so Bluebeam's and Acrobat's markup lists can sort and filter by set. */
const subject = (kind: MarkupKind, set?: string) => (set ? `${set}: ${SUBJECTS[kind]}` : SUBJECTS[kind]);

export function newMarkupId(): string {
  return `${MARKUP_NAME_PREFIX}${randomUUID()}`;
}

/** The default set's name; its file is `<name>-markups.pdf`. */
export const DEFAULT_MARKUP_SET = "Markups";

/** "Code review" → "code-review"; "" for the default set. */
export function markupSetSlug(name: string): string {
  const slug = name
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
  return slug === DEFAULT_MARKUP_SET.toLowerCase() ? "" : slug;
}

/** `plans.pdf` → `plans-markups.pdf`, or `plans-markups-<slug>.pdf` for a named set, next to it. */
export function markupCopyPath(pdfPath: string, slug = ""): string {
  const ext = extname(pdfPath) || ".pdf";
  return join(dirname(pdfPath), `${basename(pdfPath, extname(pdfPath))}-markups${slug ? `-${slug}` : ""}${ext}`);
}

/** The markup set copies of `pdfPath` in its folder, by slug ("" for the default set). */
export function markupSetFiles(pdfPath: string): { slug: string; path: string; mtimeMs: number }[] {
  const dir = dirname(pdfPath);
  const ext = extname(pdfPath) || ".pdf";
  const prefix = `${basename(pdfPath, extname(pdfPath))}-markups`.toLowerCase();
  const out: { slug: string; path: string; mtimeMs: number }[] = [];
  for (const file of readdirSync(dir)) {
    const lower = file.toLowerCase();
    if (!lower.startsWith(prefix) || !lower.endsWith(ext.toLowerCase())) continue;
    const rest = file.slice(prefix.length, file.length - ext.length);
    if (rest && (!rest.startsWith("-") || markupSetSlug(rest.slice(1)) !== rest.slice(1))) continue;
    const path = join(dir, file);
    try {
      const st = statSync(path);
      if (st.isFile()) out.push({ slug: rest.slice(1), path, mtimeMs: st.mtimeMs });
    } catch {
      // gone since readdir
    }
  }
  return out;
}

type Matrix = [number, number, number, number, number, number];

/**
 * Maps "display-up" coordinates (x right, y up, from the bottom-left of the page as displayed) into
 * the page's user space. Drawing appearances in display-up space keeps text upright on rotated sheets.
 */
export function displayUpToUser(crop: Box, rotation: number): Matrix {
  const { x, y, width: w, height: h } = crop;
  switch (normalizeRotation(rotation)) {
    case 90:
      return [0, 1, -1, 0, x + w, y];
    case 180:
      return [-1, 0, 0, -1, x + w, y + h];
    case 270:
      return [0, -1, 1, 0, x, y + h];
    default:
      return [1, 0, 0, 1, x, y];
  }
}

function normalizeRotation(rotation: number): number {
  return ((Math.round(rotation / 90) * 90) % 360 + 360) % 360;
}

function apply(m: Matrix, px: number, py: number): [number, number] {
  return [m[0] * px + m[2] * py + m[4], m[1] * px + m[3] * py + m[5]];
}

const n = (v: number) => (Math.round(v * 100) / 100).toString();

/** How far each scallop bulges out, as a fraction of its width. */
const CLOUD_BULGE = 0.35;

/** A scalloped outline around a rectangle, as path operators, arcs bulging outward. */
export function cloudPath(x0: number, y0: number, x1: number, y1: number, arc: number): string {
  const pts: [number, number][] = [];
  const edge = (ax: number, ay: number, bx: number, by: number) => {
    const count = Math.max(1, Math.round(Math.hypot(bx - ax, by - ay) / arc));
    for (let i = 0; i < count; i++) pts.push([ax + ((bx - ax) * i) / count, ay + ((by - ay) * i) / count]);
  };
  edge(x0, y0, x1, y0);
  edge(x1, y0, x1, y1);
  edge(x1, y1, x0, y1);
  edge(x0, y1, x0, y0);
  pts.push(pts[0]);
  const ops = [`${n(pts[0][0])} ${n(pts[0][1])} m`];
  for (let i = 0; i < pts.length - 1; i++) {
    const [ax, ay] = pts[i];
    const [bx, by] = pts[i + 1];
    // Counter-clockwise path, so (dy, -dx) points outward. Both handles lean out to make a round bump.
    const len = Math.hypot(bx - ax, by - ay) || 1;
    const ox = ((by - ay) / len) * len * CLOUD_BULGE * (4 / 3);
    const oy = (-(bx - ax) / len) * len * CLOUD_BULGE * (4 / 3);
    ops.push(`${n(ax + ox)} ${n(ay + oy)} ${n(bx + ox)} ${n(by + oy)} ${n(bx)} ${n(by)} c`);
  }
  return ops.join("\n");
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(Math.max(v, lo), Math.max(lo, hi));
}

interface PageGeometry {
  crop: Box;
  rotation: number;
  width: number;
  height: number;
  /** Shorter side of the page, used to size markups so they look the same on letter and ARCH E. */
  scale: number;
  toUser: Matrix;
}

function geometry(page: PDFPage): PageGeometry {
  const crop = page.getCropBox();
  const rotation = normalizeRotation(page.getRotation().angle);
  const { width, height } = displaySize(crop, rotation);
  return { crop, rotation, width, height, scale: Math.min(width, height), toUser: displayUpToUser(crop, rotation) };
}

/** Display box (top-left, y down) → annotation /Rect in user space. */
function userRect(g: PageGeometry, b: BBox): [number, number, number, number] {
  const r = bboxToUserSpace(b, g.crop, g.rotation);
  return [r.x, r.y, r.x + r.width, r.y + r.height];
}

function pad(b: BBox, by: number): BBox {
  return [b[0] - by, b[1] - by, b[2] + by, b[3] + by];
}

function wrap(text: string, font: PDFFont, size: number, maxWidth: number): string[] {
  const lines: string[] = [];
  for (const para of text.split(/\r?\n/)) {
    let line = "";
    for (const word of para.split(/\s+/).filter(Boolean)) {
      const next = line ? `${line} ${word}` : word;
      if (line && font.widthOfTextAtSize(next, size) > maxWidth) {
        lines.push(line);
        line = word;
      } else {
        line = next;
      }
    }
    lines.push(line);
  }
  return lines;
}

/** Standard 14 fonts only cover WinAnsi; anything else becomes "?" rather than failing the save. */
function encodable(font: PDFFont, text: string): string {
  let out = "";
  for (const ch of text.replace(/[‘’]/g, "'").replace(/[“”]/g, '"')) {
    try {
      font.encodeText(ch);
      out += ch;
    } catch {
      out += "?";
    }
  }
  return out;
}

interface Built {
  dict: Record<string, unknown>;
  ap: string;
  rect: [number, number, number, number];
  /** Values that must be PDF strings; ctx.obj would turn plain strings into names. */
  strings?: Record<string, string>;
  fonts?: boolean;
  /** The appearance is already in user space rather than display-up space. */
  userSpace?: boolean;
}

function buildCloud(g: PageGeometry, m: Markup): Built {
  const stroke = Math.max(1.5, g.scale / 600);
  const arc = clamp(g.scale / 45, 10, 48);
  const outline = pad(m.bbox, arc * 0.25 + stroke);
  const [x0, v0, x1, v1] = outline;
  const y0 = g.height - v1;
  const y1 = g.height - v0;
  const rect = userRect(g, pad(outline, arc * CLOUD_BULGE + stroke + 1));
  const corners = [apply(g.toUser, x0, y0), apply(g.toUser, x1, y0), apply(g.toUser, x1, y1), apply(g.toUser, x0, y1)].flat();
  return {
    rect,
    dict: { Subtype: "Polygon", Vertices: corners, BE: { S: "C", I: 1 }, IT: "PolygonCloud", C: [1, 0, 0], BS: { W: stroke, S: "S" } },
    ap: `1 0 0 RG ${n(stroke)} w 1 J 1 j\n${cloudPath(x0, y0, x1, y1, arc)}\nS`,
  };
}

function buildNote(g: PageGeometry, m: Markup): Built {
  const size = clamp(g.scale / 70, 16, 36);
  const [left, top] = m.at ?? [m.bbox[2], m.bbox[1] - size];
  const v = clamp(top, 0, g.height - size);
  // Viewers draw note icons upright from the top-left corner of /Rect (NoRotate), so the icon is
  // drawn in plain user space with that corner on the spot it should mark.
  const [x, top0] = apply(g.toUser, clamp(left, 0, g.width - size), g.height - v);
  const y = top0 - size;
  const line = (f: number) => `${n(x + size * 0.2)} ${n(y + size * f)} m ${n(x + size * 0.8)} ${n(y + size * f)} l`;
  return {
    rect: [x, y, x + size, top0],
    userSpace: true,
    dict: { Subtype: "Text", Name: "Comment", Open: false, C: [1, 0.82, 0], F: 28 },
    ap: [
      `1 0.82 0 rg 0.35 0.25 0 RG ${n(size / 24)} w`,
      `${n(x + 0.5)} ${n(y + 0.5)} ${n(size - 1)} ${n(size - 1)} re B`,
      `${n(size / 16)} w ${line(0.7)} ${line(0.5)} ${line(0.3)} S`,
    ].join("\n"),
  };
}

function buildCallout(g: PageGeometry, m: Markup, font: PDFFont): Built {
  const size = Math.round(clamp(g.scale / 120, 8, 24));
  const inset = size * 0.4;
  const leading = size * 1.2;
  const stroke = Math.max(1, g.scale / 900);
  const lines = wrap(encodable(font, m.text), font, size, size * 24);
  const w = Math.max(...lines.map((l) => font.widthOfTextAtSize(l, size))) + inset * 2;
  const h = lines.length * leading + inset * 2;
  const gap = size * 3;
  const [bx0, bv0, bx1, bv1] = m.bbox;

  let left: number;
  let top: number;
  if (m.at) {
    [left, top] = m.at;
  } else {
    left = bx1 + gap + w <= g.width ? bx1 + gap : bx0 - gap - w;
    top = bv0 - gap - h >= 0 ? bv0 - gap - h : bv1 + gap;
  }
  left = clamp(left, 0, g.width - w);
  top = clamp(top, 0, g.height - h);
  const box: BBox = [left, top, left + w, top + h];

  // Leader from the nearest point of the target to the nearest point of the text box.
  const cx = (box[0] + box[2]) / 2;
  const cv = (box[1] + box[3]) / 2;
  const tip: [number, number] = [clamp(cx, bx0, bx1), clamp(cv, bv0, bv1)];
  const end: [number, number] = [clamp(tip[0], box[0], box[2]), clamp(tip[1], box[1], box[3])];
  const up = (p: [number, number]): [number, number] => [p[0], g.height - p[1]];
  const [tx, ty] = up(tip);
  const [ex, ey] = up(end);
  const hasLeader = Math.hypot(ex - tx, ey - ty) > 1;

  const ops = [`1 1 1 rg 1 0 0 RG ${n(stroke)} w`, `${n(box[0])} ${n(g.height - box[3])} ${n(w)} ${n(h)} re B`];
  if (hasLeader) {
    const len = Math.hypot(ex - tx, ey - ty);
    const ux = (ex - tx) / len;
    const uy = (ey - ty) / len;
    const head = size * 0.8;
    const side = (s: number): string => `${n(tx + head * (ux * 0.87 - uy * 0.5 * s))} ${n(ty + head * (uy * 0.87 + ux * 0.5 * s))}`;
    ops.push(`${n(tx)} ${n(ty)} m ${n(ex)} ${n(ey)} l S`, `${side(1)} m ${n(tx)} ${n(ty)} l ${side(-1)} l S`);
  }
  ops.push("BT 0 0 0 rg", `/Helv ${size} Tf ${n(leading)} TL`, `${n(box[0] + inset)} ${n(g.height - box[1] - inset - size)} Td`);
  lines.forEach((l, i) => ops.push(`${i ? "T* " : ""}${font.encodeText(l).toString()} Tj`));
  ops.push("ET");

  const span = [Math.min(box[0], tip[0]), Math.min(box[1], tip[1]), Math.max(box[2], tip[0]), Math.max(box[3], tip[1])] as BBox;
  const rect = userRect(g, pad(span, size));
  const inner = userRect(g, box);
  const line = hasLeader ? [...apply(g.toUser, tx, ty), ...apply(g.toUser, ex, ey)] : undefined;
  return {
    rect,
    fonts: true,
    strings: { DA: `0 0 0 rg /Helv ${size} Tf`, DS: `font: Helvetica ${size}pt; color: #000000` },
    dict: {
      Subtype: "FreeText",
      IT: "FreeTextCallout",
      Q: 0,
      ...(line ? { CL: line, LE: "OpenArrow" } : {}),
      RD: [inner[0] - rect[0], inner[1] - rect[1], rect[2] - inner[2], rect[3] - inner[3]],
      BS: { W: stroke, S: "S" },
      ...(g.rotation ? { Rotate: g.rotation } : {}),
    },
    ap: ops.join("\n"),
  };
}

/** One markup as a PDF annotation dictionary with its own appearance, not yet on the page. */
function markupAnnotation(lib: PdfLib, doc: PDFDocument, page: PDFPage, markup: Markup, font: PDFFont, now: Date, created?: PDFObject): PDFDict {
  const { PDFName, PDFString, PDFHexString } = lib;
  const ctx = doc.context;
  const g = geometry(page);
  const built =
    markup.kind === "cloud" ? buildCloud(g, markup) : markup.kind === "note" ? buildNote(g, markup) : buildCallout(g, markup, font);

  const m = g.toUser;
  const ap = ctx.flateStream(built.userSpace ? built.ap : `q ${m.map(n).join(" ")} cm\n${built.ap}\nQ`, {
    Type: "XObject",
    Subtype: "Form",
    BBox: built.rect,
    ...(built.fonts ? { Resources: { Font: { Helv: font.ref } } } : {}),
  });
  const date = PDFString.fromDate(now);
  const dict = ctx.obj({
    Type: "Annot",
    Rect: built.rect,
    F: 4,
    ...built.dict,
  });
  dict.set(PDFName.of("T"), PDFHexString.fromText(MARKUP_AUTHOR));
  dict.set(PDFName.of("Subj"), PDFHexString.fromText(subject(markup.kind, markup.set)));
  dict.set(PDFName.of("Contents"), PDFHexString.fromText(markup.text));
  dict.set(PDFName.of("NM"), PDFString.of(markup.id));
  dict.set(PDFName.of("M"), date);
  dict.set(PDFName.of("CreationDate"), created ?? date);
  dict.set(PDFName.of("P"), page.ref);
  dict.set(PDFName.of("AP"), ctx.obj({ N: ctx.register(ap) }));
  for (const [key, value] of Object.entries(built.strings ?? {})) dict.set(PDFName.of(key), PDFString.of(value));
  if (markup.itemId) dict.set(PDFName.of(ITEM_KEY), PDFString.of(markup.itemId));
  if (markup.set) dict.set(PDFName.of(SET_KEY), PDFHexString.fromText(markup.set));
  return dict;
}

/** Adds one markup to `page` as a PDF annotation with its own appearance, returning the annotation's ref. */
export function addMarkupAnnotation(lib: PdfLib, doc: PDFDocument, page: PDFPage, markup: Markup, font: PDFFont, now = new Date()): PDFRef {
  const ctx = doc.context;
  const ref = ctx.register(markupAnnotation(lib, doc, page, markup, font, now));
  let annots = page.node.lookup(lib.PDFName.of("Annots"));
  if (!(annots instanceof lib.PDFArray)) {
    annots = ctx.obj([]);
    page.node.set(lib.PDFName.of("Annots"), annots);
  }
  (annots as PDFArray).push(ref);
  return ref;
}

/** Page size as displayed, in points, so tools can check a bbox before saving. */
export async function pdfPageSizes(pdfPath: string): Promise<{ width: number; height: number }[]> {
  const doc = await loadPdf(await import("pdf-lib"), await readFile(pdfPath), pdfPath);
  return doc.getPages().map((p) => {
    const g = geometry(p);
    return { width: g.width, height: g.height };
  });
}

async function loadPdf(lib: PdfLib, bytes: Uint8Array, path: string): Promise<PDFDocument> {
  try {
    return await lib.PDFDocument.load(bytes, { updateMetadata: false });
  } catch (err) {
    if (err instanceof lib.EncryptedPDFError) {
      throw new Error(`${basename(path)} is encrypted or password-protected, so aecdo can't add markups to it.`, { cause: err });
    }
    throw err;
  }
}

interface Tail {
  startxref: number;
  xrefStream: boolean;
  size: number;
}

const latin1 = (bytes: Uint8Array, from = 0, to = bytes.length) => Buffer.from(bytes.buffer, bytes.byteOffset + from, to - from).toString("latin1");

function readTail(bytes: Uint8Array): Tail {
  const tail = latin1(bytes, Math.max(0, bytes.length - 2048));
  const at = tail.lastIndexOf("startxref");
  const m = at >= 0 ? /startxref\s+(\d+)/.exec(tail.slice(at)) : null;
  if (!m) throw new Error("the PDF has no startxref, so it can't be updated in place");
  const startxref = Number(m[1]);
  if (startxref >= bytes.length) throw new Error("the PDF's startxref points past the end of the file");
  const section = latin1(bytes, startxref);
  const xrefStream = !/^\s*xref\b/.test(section.slice(0, 32));
  const size = /\/Size\s+(\d+)/.exec(section);
  if (!size) throw new Error("couldn't read the PDF's trailer");
  return { startxref, xrefStream, size: Number(size[1]) };
}

/** Prepares a loaded document for an incremental update: new objects must not reuse numbers held by object streams. */
function reserveObjectNumbers(ctx: PDFContext, tail: Tail): number {
  ctx.largestObjectNumber = Math.max(ctx.largestObjectNumber, tail.size - 1);
  return ctx.largestObjectNumber + 1;
}

function runs(nums: number[]): [number, number][] {
  const out: [number, number][] = [];
  for (const num of nums) {
    const last = out.at(-1);
    if (last && last[0] + last[1] === num) last[1]++;
    else out.push([num, 1]);
  }
  return out;
}

function objectBytes(obj: { sizeInBytes(): number; copyBytesInto(b: Uint8Array, o: number): number }): Uint8Array {
  const buf = new Uint8Array(obj.sizeInBytes());
  obj.copyBytesInto(buf, 0);
  return buf;
}

/**
 * Appends changed and new objects to the original bytes as a PDF incremental update, leaving every
 * original byte (and so any digital signature) as it was.
 */
export function incrementalUpdate(
  lib: PdfLib,
  original: Uint8Array,
  doc: PDFDocument,
  tail: Tail,
  firstNew: number,
  changed: PDFRef[],
  note?: RevisionNote
): Uint8Array {
  const ctx = doc.context;
  const touched = new Set(changed.map((r) => r.objectNumber));
  const objects = ctx
    .enumerateIndirectObjects()
    .filter(([ref]) => ref.objectNumber >= firstNew || touched.has(ref.objectNumber))
    .sort(([a], [b]) => a.objectNumber - b.objectNumber);

  const chunks: Uint8Array[] = [];
  const last = original[original.length - 1];
  let offset = original.length;
  if (last !== 0x0a && last !== 0x0d) {
    chunks.push(Buffer.from("\n"));
    offset++;
  }
  if (note) {
    const line = Buffer.from(revisionComment(note), "latin1");
    chunks.push(line);
    offset += line.length;
  }
  const entries: { num: number; gen: number; offset: number }[] = [];
  for (const [ref, obj] of objects) {
    const chunk = Buffer.concat([Buffer.from(`${ref.objectNumber} ${ref.generationNumber} obj\n`), objectBytes(obj), Buffer.from("\nendobj\n")]);
    entries.push({ num: ref.objectNumber, gen: ref.generationNumber, offset });
    chunks.push(chunk);
    offset += chunk.length;
  }

  const { Root, Info, ID } = ctx.trailerInfo;
  if (!Root) throw new Error("the PDF has no document catalog");
  if (tail.xrefStream) {
    const xrefNum = ctx.largestObjectNumber + 1;
    entries.push({ num: xrefNum, gen: 0, offset });
    const rows = new Uint8Array(entries.length * 7);
    entries.forEach((e, i) => {
      rows.set([1, (e.offset >>> 24) & 255, (e.offset >>> 16) & 255, (e.offset >>> 8) & 255, e.offset & 255, (e.gen >> 8) & 255, e.gen & 255], i * 7);
    });
    const stream = ctx.flateStream(rows, {
      Type: "XRef",
      Size: xrefNum + 1,
      W: [1, 4, 2],
      Index: runs(entries.map((e) => e.num)).flat(),
      Prev: tail.startxref,
    });
    stream.dict.set(lib.PDFName.of("Root"), Root);
    if (Info) stream.dict.set(lib.PDFName.of("Info"), Info);
    if (ID) stream.dict.set(lib.PDFName.of("ID"), ID);
    chunks.push(Buffer.concat([Buffer.from(`${xrefNum} 0 obj\n`), objectBytes(stream), Buffer.from(`\nendobj\nstartxref\n${offset}\n%%EOF\n`)]));
  } else {
    const byNum = new Map(entries.map((e) => [e.num, e]));
    let xref = "xref\n";
    for (const [start, count] of runs(entries.map((e) => e.num))) {
      xref += `${start} ${count}\n`;
      for (let num = start; num < start + count; num++) {
        const e = byNum.get(num)!;
        xref += `${String(e.offset).padStart(10, "0")} ${String(e.gen).padStart(5, "0")} n\r\n`;
      }
    }
    const trailer = ctx.obj({ Size: ctx.largestObjectNumber + 1, Prev: tail.startxref });
    trailer.set(lib.PDFName.of("Root"), Root);
    if (Info) trailer.set(lib.PDFName.of("Info"), Info);
    if (ID) trailer.set(lib.PDFName.of("ID"), ID);
    chunks.push(Buffer.concat([Buffer.from(xref + "trailer\n"), objectBytes(trailer), Buffer.from(`\nstartxref\n${offset}\n%%EOF\n`)]));
  }
  return Buffer.concat([original, ...chunks]);
}

/** What one change did, written as a PDF comment at the start of its incremental update. */
export interface RevisionNote {
  op: "add" | "edit" | "move" | "delete" | "restore" | "rename";
  /** The set's name after the change. */
  set: string;
  text: string;
  /** ISO time. */
  time: string;
}

/** One version of a markup copy: the file's first `end` bytes. */
export interface HistoryStep extends Partial<RevisionNote> {
  end: number;
  /** A save by another program (e.g. Bluebeam), with no note of ours. */
  outside?: boolean;
}

const REVISION_TAG = "%aecdo-rev ";

/** A comment line that stays printable ASCII and never contains "%%EOF". */
function revisionComment(note: RevisionNote): string {
  const json = JSON.stringify(note).replace(/[^\x20-\x7e]|%/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
  return `${REVISION_TAG}${json}\n`;
}

function indexesOf(bytes: Buffer, needle: string, from = 0): number[] {
  const out: number[] = [];
  for (let i = bytes.indexOf(needle, from, "latin1"); i >= 0; i = bytes.indexOf(needle, i + needle.length, "latin1")) out.push(i);
  return out;
}

/**
 * The versions of a markup copy aecdo wrote, oldest first, read from the notes on its incremental
 * updates. `start` is where the first one begins (the file before it), undefined when there are none,
 * e.g. after another program re-saved the whole file.
 */
export function markupHistory(data: Uint8Array): { start?: number; steps: HistoryStep[] } {
  const bytes = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  const tags = indexesOf(bytes, REVISION_TAG);
  if (tags.length === 0) return { steps: [] };
  const steps: HistoryStep[] = [];
  let t = 0;
  for (const eof of indexesOf(bytes, "%%EOF", tags[0])) {
    let note: RevisionNote | undefined;
    for (; t < tags.length && tags[t] < eof; t++) {
      const lineEnd = bytes.indexOf("\n", tags[t], "latin1");
      try {
        note = JSON.parse(latin1(bytes, tags[t] + REVISION_TAG.length, lineEnd < 0 ? eof : lineEnd)) as RevisionNote;
      } catch {
        note = undefined;
      }
    }
    steps.push(note ? { ...note, end: eof + 5 } : { outside: true, end: eof + 5 });
  }
  return { start: tags[0], steps };
}

/** Records how to undo one save. */
export interface SaveRecord {
  path: string;
  count: number;
  /** Size before the save; undefined when the save created the file. */
  sizeBefore?: number;
  sizeAfter: number;
  sha256: string;
  /** True when the update was written as a full rewrite because the incremental one didn't load back. */
  rewritten?: boolean;
}

export interface SaveOptions {
  /** The PDF to start from when `outPath` doesn't exist yet. */
  sourcePdf: string;
  outPath: string;
  markups: Markup[];
  now?: Date;
  note?: RevisionNote;
}

/** Writes to a temp file and renames it over the target, so a failure never leaves a half-written PDF. */
async function replaceFile(path: string, bytes: Uint8Array): Promise<void> {
  const tmp = `${path}.aecdo-tmp`;
  await writeFile(tmp, bytes);
  try {
    await rename(tmp, path);
  } catch (err) {
    await rm(tmp, { force: true });
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "EBUSY" || code === "EPERM" || code === "EACCES") {
      throw new Error(`${basename(path)} is open in another program or read-only. Close it (e.g. in Bluebeam or Acrobat) and try again.`, { cause: err });
    }
    throw err;
  }
}

async function update(
  path: string,
  base: Uint8Array,
  edit: (lib: PdfLib, doc: PDFDocument) => PDFRef[] | Promise<PDFRef[]>,
  allowRewrite: boolean,
  note?: RevisionNote
): Promise<{ bytes: Uint8Array; rewritten: boolean }> {
  const lib = await import("pdf-lib");
  const doc = await loadPdf(lib, base, path);
  const tail = readTail(base);
  const firstNew = reserveObjectNumbers(doc.context, tail);
  const changed = await edit(lib, doc);
  if (note) changed.push(stampInfo(lib, doc, { [INFO_SET]: note.set }));
  const bytes = incrementalUpdate(lib, base, doc, tail, firstNew, changed, note);
  try {
    const check = await lib.PDFDocument.load(bytes, { updateMetadata: false });
    if (check.getPageCount() !== doc.getPageCount()) throw new Error("page count changed");
    if (changed.some((ref) => !check.context.lookup(ref))) throw new Error("an updated object is missing");
    return { bytes, rewritten: false };
  } catch (err) {
    if (!allowRewrite) throw new Error(`couldn't append to this PDF's structure (${(err as Error).message})`, { cause: err });
    return { bytes: await doc.save({ useObjectStreams: false }), rewritten: true };
  }
}

/** Sets text entries in the document info dictionary, making one if the PDF has none; returns its ref. */
function stampInfo(lib: PdfLib, doc: PDFDocument, entries: Record<string, string>): PDFRef {
  const ctx = doc.context;
  const raw = ctx.trailerInfo.Info;
  let ref = raw instanceof lib.PDFRef ? raw : undefined;
  let dict = ref ? ctx.lookupMaybe(ref, lib.PDFDict) : raw instanceof lib.PDFDict ? raw : undefined;
  if (!dict) {
    dict = ctx.obj({});
    ref = undefined;
  }
  for (const [key, value] of Object.entries(entries)) dict.set(lib.PDFName.of(key), lib.PDFHexString.fromText(value));
  if (!ref) {
    ref = ctx.register(dict);
    ctx.trailerInfo.Info = ref;
  }
  return ref;
}

/** What a markup copy's document info says about it; empty for a PDF aecdo hasn't marked up. */
export interface MarkupCopyInfo {
  /** The markup set it holds. */
  set?: string;
  /** The file name of the original PDF it was copied from. */
  source?: string;
  /** The SHA-256 of the original PDF it was copied from; copies from older versions lack it. */
  sourceSha256?: string;
}

const TAIL_BYTES = 64 * 1024;

/**
 * Reads the set and source that aecdo writes into a copy's document info. Our updates append the info
 * at the end, so this reads only the file's last 64 KB; a copy another program re-saved is searched whole.
 */
export function readMarkupCopyInfo(path: string): MarkupCopyInfo {
  const fd = openSync(path, "r");
  let text: string;
  try {
    const size = statSync(path).size;
    const read = (from: number) => {
      const buf = Buffer.alloc(size - from);
      readSync(fd, buf, 0, buf.length, from);
      return buf.toString("latin1");
    };
    text = read(Math.max(0, size - TAIL_BYTES));
    if (!text.includes(`/${INFO_SET}`) && size > TAIL_BYTES) text = read(0);
  } finally {
    closeSync(fd);
  }
  const value = (key: string) => {
    const at = text.lastIndexOf(`/${key}`);
    if (at < 0) return undefined;
    const m = /^\s*(?:<([0-9A-Fa-f\s]*)>|\(((?:\\.|[^\\)])*)\))/.exec(text.slice(at + key.length + 1, at + key.length + 1 + 1024));
    if (!m) return undefined;
    if (m[2] !== undefined) return m[2].replace(/\\(.)/g, "$1");
    const bytes = Buffer.from(m[1].replace(/\s/g, ""), "hex");
    if (bytes[0] === 0xfe && bytes[1] === 0xff && bytes.length % 2 === 0) return bytes.subarray(2).swap16().toString("utf16le");
    return bytes.toString("latin1");
  };
  const set = value(INFO_SET);
  const source = value(INFO_SOURCE);
  const sourceSha256 = value(INFO_SOURCE_SHA);
  return { ...(set ? { set } : {}), ...(source ? { source } : {}), ...(sourceSha256 ? { sourceSha256 } : {}) };
}

function annotsRef(lib: PdfLib, page: PDFPage): PDFRef {
  const raw = page.node.get(lib.PDFName.of("Annots"));
  return raw instanceof lib.PDFRef ? raw : page.ref;
}

/**
 * Adds markups to `outPath`, starting from `sourcePdf` when it doesn't exist yet. The original bytes are
 * kept and the markups appended as an incremental update.
 */
export async function saveMarkups(opts: SaveOptions): Promise<SaveRecord> {
  if (opts.markups.length === 0) throw new Error("There are no markups to save.");
  const exists = existsSync(opts.outPath);
  const base = await readFile(exists ? opts.outPath : opts.sourcePdf);
  const inPlace = exists || opts.outPath === opts.sourcePdf;
  const { bytes, rewritten } = await update(
    opts.outPath,
    base,
    async (lib, doc) => {
      const pages = doc.getPages();
      const font = await doc.embedFont(lib.StandardFonts.Helvetica);
      await font.embed();
      const changed: PDFRef[] = [];
      for (const markup of opts.markups) {
        const page = pages[markup.pageIndex];
        if (!page) throw new Error(`Page index ${markup.pageIndex} is out of range; the PDF has ${pages.length} pages.`);
        const before = annotsRef(lib, page);
        addMarkupAnnotation(lib, doc, page, markup, font, opts.now);
        changed.push(before, annotsRef(lib, page));
      }
      if (!exists) changed.push(stampInfo(lib, doc, { [INFO_SOURCE]: basename(opts.sourcePdf), [INFO_SOURCE_SHA]: sha256(base) }));
      return changed;
    },
    !inPlace,
    opts.note
  );
  await replaceFile(opts.outPath, bytes);
  return {
    path: opts.outPath,
    count: opts.markups.length,
    sizeBefore: exists ? base.length : undefined,
    sizeAfter: bytes.length,
    sha256: sha256(bytes),
    rewritten,
  };
}

/** Takes back a save if the file is still exactly what it wrote. */
export async function undoSave(record: SaveRecord): Promise<void> {
  if (!existsSync(record.path)) throw new Error(`${basename(record.path)} no longer exists.`);
  const bytes = await readFile(record.path);
  if (bytes.length !== record.sizeAfter || sha256(bytes) !== record.sha256) {
    throw new Error(`${basename(record.path)} has changed since the markups were saved (maybe edited in Bluebeam or Acrobat). Delete the markups from the Markups panel instead.`);
  }
  if (record.sizeBefore === undefined) {
    await rm(record.path);
    return;
  }
  if (record.rewritten) throw new Error("This change rewrote the file, so it can't be undone exactly. Delete the markups from the Markups panel instead.");
  await replaceFile(record.path, bytes.subarray(0, record.sizeBefore));
}

function annotName(lib: PdfLib, dict: PDFDict): string | undefined {
  const nm = dict.lookup(lib.PDFName.of("NM"));
  return nm instanceof lib.PDFString || nm instanceof lib.PDFHexString ? nm.decodeText() : undefined;
}

function annotText(lib: PdfLib, dict: PDFDict, key: string): string | undefined {
  const v = dict.lookup(lib.PDFName.of(key));
  return v instanceof lib.PDFString || v instanceof lib.PDFHexString ? v.decodeText() : undefined;
}

const KIND_BY_SUBTYPE: Record<string, MarkupKind> = { Polygon: "cloud", FreeText: "callout", Text: "note" };

/** The markups aecdo saved into a PDF earlier (matched by their `aecdo-` name). */
export async function listSavedMarkups(pdfPath: string): Promise<SavedMarkup[]> {
  const lib = await import("pdf-lib");
  const doc = await loadPdf(lib, await readFile(pdfPath), pdfPath);
  const out: SavedMarkup[] = [];
  doc.getPages().forEach((page, pageIndex) => {
    const annots = page.node.lookup(lib.PDFName.of("Annots"));
    if (!(annots instanceof lib.PDFArray)) return;
    for (let i = 0; i < annots.size(); i++) {
      const dict = annots.lookup(i);
      if (!(dict instanceof lib.PDFDict)) continue;
      const name = annotName(lib, dict);
      if (!name?.startsWith(MARKUP_NAME_PREFIX)) continue;
      const subtype = dict.lookup(lib.PDFName.of("Subtype"));
      const kind = subtype instanceof lib.PDFName ? KIND_BY_SUBTYPE[subtype.decodeText()] : undefined;
      const set = annotText(lib, dict, SET_KEY);
      const bbox = markupBox(lib, page, dict);
      const tip = kind === "callout" ? calloutTip(lib, page, dict) : undefined;
      out.push({ pageIndex, kind: kind ?? "other", text: annotText(lib, dict, "Contents") ?? "", name, itemId: annotText(lib, dict, ITEM_KEY), ...(set ? { set } : {}), ...(bbox ? { bbox } : {}), ...(tip ? { tip } : {}) });
    }
  });
  return out;
}

function numbers(lib: PdfLib, dict: PDFDict, key: string, length: number): number[] | undefined {
  const arr = dict.lookup(lib.PDFName.of(key));
  if (!(arr instanceof lib.PDFArray) || arr.size() < length) return undefined;
  const out = arr.asArray().slice(0, length).map((v) => (v instanceof lib.PDFNumber ? v.asNumber() : NaN));
  return out.every(Number.isFinite) ? out : undefined;
}

/** A callout's text box (its /Rect less /RD) in user space; the whole /Rect for anything else. */
function innerRect(lib: PdfLib, dict: PDFDict): [number, number, number, number] | undefined {
  const rect = numbers(lib, dict, "Rect", 4);
  if (!rect) return undefined;
  const [x0, y0, x1, y1] = [Math.min(rect[0], rect[2]), Math.min(rect[1], rect[3]), Math.max(rect[0], rect[2]), Math.max(rect[1], rect[3])];
  const rd = numbers(lib, dict, "RD", 4);
  return rd ? [x0 + rd[0], y0 + rd[1], x1 - rd[2], y1 - rd[3]] : [x0, y0, x1, y1];
}

/** Where a markup shows on the page as displayed, for picking it with the mouse. */
function markupBox(lib: PdfLib, page: PDFPage, dict: PDFDict): BBox | undefined {
  const rect = innerRect(lib, dict);
  if (!rect) return undefined;
  const g = geometry(page);
  return userRectToBBox(rect, g.crop, g.rotation).map((v) => Math.round(v * 10) / 10) as BBox;
}

/** Where a callout's leader starts (its arrow tip), on the page as displayed. */
function calloutTip(lib: PdfLib, page: PDFPage, dict: PDFDict): [number, number] | undefined {
  const cl = numbers(lib, dict, "CL", 2);
  if (!cl) return undefined;
  const g = geometry(page);
  return userToDisplay(cl[0], cl[1], g.crop, g.rotation).map((v) => Math.round(v * 10) / 10) as [number, number];
}

/** The annotation named `name` and where it sits in its page's /Annots. */
function findMarkup(lib: PdfLib, doc: PDFDocument, name: string) {
  for (const [pageIndex, page] of doc.getPages().entries()) {
    const entries = pageAnnots(lib, page);
    const index = entries.findIndex((e) => e.ours && e.dict instanceof lib.PDFDict && annotName(lib, e.dict) === name);
    if (index >= 0) return { pageIndex, page, entries, index, dict: entries[index].dict as PDFDict };
  }
  return undefined;
}

/** What to change about a markup: its text, where it sits (moved `by` [dx, dy] in points on the page as displayed, y down), or where a callout's arrow points. */
export interface MarkupChange {
  text?: string;
  by?: [number, number];
  tip?: [number, number];
}

/**
 * Changes aecdo's markup `name`, as an incremental update. The changed markup is a new object in the
 * page's list, so going back in the history brings back the old one. A callout is drawn again: around
 * its new text, at its new place, and pointing at its new tip; what isn't changed stays where it was,
 * so moving the text box leaves the arrow pointing at the same spot. A move is kept on the page.
 */
export async function changeSavedMarkup(pdfPath: string, name: string, change: MarkupChange, note?: RevisionNote, now = new Date()): Promise<SaveRecord> {
  const base = await readFile(pdfPath);
  const { bytes, rewritten } = await update(
    pdfPath,
    base,
    async (lib, doc) => {
      const found = findMarkup(lib, doc, name);
      if (!found) throw new Error("That markup isn't in the file any more.");
      const { page, entries, index, dict } = found;
      const subtype = dict.lookup(lib.PDFName.of("Subtype"));
      const kind = subtype instanceof lib.PDFName ? KIND_BY_SUBTYPE[subtype.decodeText()] : undefined;
      const g = geometry(page);
      const inner = innerRect(lib, dict);
      if (!inner && (kind === "callout" || change.by)) throw new Error("That markup has no position in the file.");
      const box = inner ? userRectToBBox(inner, g.crop, g.rotation) : undefined;
      const [dx, dy] = change.by && box ? [clamp(change.by[0], -box[0], g.width - box[2]), clamp(change.by[1], -box[1], g.height - box[3])] : [0, 0];
      let next: PDFDict;
      if (kind === "callout" && box) {
        const cl = numbers(lib, dict, "CL", 2);
        const tip = change.tip ? ([clamp(change.tip[0], 0, g.width), clamp(change.tip[1], 0, g.height)] as const) : cl ? userToDisplay(cl[0], cl[1], g.crop, g.rotation) : undefined;
        const set = annotText(lib, dict, SET_KEY);
        const itemId = annotText(lib, dict, ITEM_KEY);
        const font = await doc.embedFont(lib.StandardFonts.Helvetica);
        await font.embed();
        const moved: BBox = [box[0] + dx, box[1] + dy, box[2] + dx, box[3] + dy];
        const markup: Markup = {
          id: name,
          kind,
          pageIndex: found.pageIndex,
          sheetNumber: "",
          bbox: tip ? [tip[0], tip[1], tip[0], tip[1]] : moved,
          text: change.text ?? annotText(lib, dict, "Contents") ?? "",
          at: [moved[0], moved[1]],
          ...(set ? { set } : {}),
          ...(itemId ? { itemId } : {}),
        };
        next = markupAnnotation(lib, doc, page, markup, font, now, dict.get(lib.PDFName.of("CreationDate")));
      } else {
        next = dict.clone(doc.context);
        if (change.text !== undefined) next.set(lib.PDFName.of("Contents"), lib.PDFHexString.fromText(change.text));
        if (dx || dy) shiftAnnotation(lib, doc, next, g, dx, dy);
        next.set(lib.PDFName.of("M"), lib.PDFString.fromDate(now));
      }
      const raw = entries.map((e) => e.raw);
      raw[index] = doc.context.register(next);
      return [setAnnots(lib, doc, page, raw)];
    },
    false,
    note
  );
  await replaceFile(pdfPath, bytes);
  return { path: pdfPath, count: 1, sizeBefore: base.length, sizeAfter: bytes.length, sha256: sha256(bytes), rewritten };
}

/**
 * Moves an annotation (a copy, so the old one stays in the history) by [dx, dy] on the page as
 * displayed: its /Rect, its points, and its appearance, which gets a new copy shifted by /Matrix.
 */
function shiftAnnotation(lib: PdfLib, doc: PDFDocument, dict: PDFDict, g: PageGeometry, dx: number, dy: number): void {
  const m = g.toUser;
  const ux = m[0] * dx - m[2] * dy;
  const uy = m[1] * dx - m[3] * dy;
  const ctx = doc.context;
  for (const key of ["Rect", "Vertices", "CL"]) {
    const arr = dict.lookup(lib.PDFName.of(key));
    if (!(arr instanceof lib.PDFArray)) continue;
    const values = arr.asArray().map((v, i) => (v instanceof lib.PDFNumber ? v.asNumber() + (i % 2 ? uy : ux) : NaN));
    if (values.every(Number.isFinite)) dict.set(lib.PDFName.of(key), ctx.obj(values));
  }
  const ap = dict.lookup(lib.PDFName.of("AP"));
  const normal = ap instanceof lib.PDFDict ? ap.lookup(lib.PDFName.of("N")) : undefined;
  if (!(normal instanceof lib.PDFRawStream)) {
    // An appearance we can't shift: drop it, and the viewer draws one from the moved points.
    dict.delete(lib.PDFName.of("AP"));
    return;
  }
  const stream = normal.clone(ctx);
  const old = stream.dict.lookup(lib.PDFName.of("Matrix"));
  const matrix = old instanceof lib.PDFArray && old.size() === 6 ? old.asArray().map((v) => (v instanceof lib.PDFNumber ? v.asNumber() : 0)) : [1, 0, 0, 1, 0, 0];
  stream.dict.set(lib.PDFName.of("Matrix"), ctx.obj([matrix[0], matrix[1], matrix[2], matrix[3], matrix[4] + ux, matrix[5] + uy]));
  dict.set(lib.PDFName.of("AP"), ctx.obj({ N: ctx.register(stream) }));
}

/**
 * Removes aecdo's markups (only those in `names`, when given) and replies people attached to them,
 * leaving everyone else's. Written as an incremental update, like a save.
 */
export async function removeSavedMarkups(pdfPath: string, names?: ReadonlySet<string>, note?: RevisionNote): Promise<{ removed: number; record?: SaveRecord }> {
  const base = await readFile(pdfPath);
  let removed = 0;
  const { bytes, rewritten } = await update(
    pdfPath,
    base,
    (lib, doc) => {
      const changed: PDFRef[] = [];
      for (const page of doc.getPages()) {
        const entries = pageAnnots(lib, page);
        const ours = new Set<string>();
        for (const { dict, ours: ref } of entries) {
          if (ref && (!names || names.has(annotName(lib, dict as PDFDict) ?? ""))) ours.add(ref.tag);
        }
        if (ours.size === 0) continue;
        const keep = entries.filter(({ raw, dict }) => {
          if (raw instanceof lib.PDFRef && ours.has(raw.tag)) return false;
          if (!(dict instanceof lib.PDFDict)) return true;
          const parent = dict.get(lib.PDFName.of("IRT")) ?? dict.get(lib.PDFName.of("Parent"));
          return !(parent instanceof lib.PDFRef && ours.has(parent.tag));
        });
        removed += entries.length - keep.length;
        changed.push(setAnnots(lib, doc, page, keep.map((e) => e.raw)));
      }
      return changed;
    },
    false,
    note
  );
  if (removed === 0) return { removed };
  await replaceFile(pdfPath, bytes);
  return { removed, record: { path: pdfPath, count: removed, sizeBefore: base.length, sizeAfter: bytes.length, sha256: sha256(bytes), rewritten } };
}

function setAnnots(lib: PdfLib, doc: PDFDocument, page: PDFPage, entries: PDFObject[]): PDFRef {
  const ref = annotsRef(lib, page);
  const next = doc.context.obj(entries);
  if (ref === page.ref) page.node.set(lib.PDFName.of("Annots"), next);
  else doc.context.assign(ref, next);
  return ref;
}

/** Each page's annotations, with the refs of aecdo's own. */
function pageAnnots(lib: PdfLib, page: PDFPage): { raw: PDFObject; dict: PDFObject | undefined; ours?: PDFRef }[] {
  const annots = page.node.lookup(lib.PDFName.of("Annots"));
  if (!(annots instanceof lib.PDFArray)) return [];
  return annots.asArray().map((raw, i) => {
    const dict = annots.lookup(i);
    const name = dict instanceof lib.PDFDict ? annotName(lib, dict) : undefined;
    return { raw, dict, ...(name?.startsWith(MARKUP_NAME_PREFIX) && raw instanceof lib.PDFRef ? { ours: raw } : {}) };
  });
}

/**
 * Brings back aecdo's markups as they were in the file's first `end` bytes (a step from
 * markupHistory), as a new incremental update so nothing later is lost. Other people's markups stay.
 */
export async function restoreMarkups(pdfPath: string, end: number, note: RevisionNote): Promise<{ count: number; record?: SaveRecord }> {
  const lib = await import("pdf-lib");
  const base = await readFile(pdfPath);
  if (end <= 0 || end > base.length) throw new Error("That version isn't in the file any more.");
  const past = (await loadPdf(lib, base.subarray(0, end), pdfPath)).getPages().map((p) => pageAnnots(lib, p).flatMap((a) => (a.ours ? [a.ours] : [])));
  let count = 0;
  let changes = 0;
  const { bytes, rewritten } = await update(
    pdfPath,
    base,
    (lib, doc) => {
      const changed: PDFRef[] = [];
      doc.getPages().forEach((page, i) => {
        const want = (past[i] ?? []).filter((ref) => doc.context.lookup(ref));
        count += want.length;
        const now = pageAnnots(lib, page);
        const ours = now.flatMap((a) => (a.ours ? [a.ours.tag] : []));
        if (ours.length === want.length && want.every((ref, j) => ref.tag === ours[j])) return;
        const wanted = new Set(want.map((ref) => ref.tag));
        const dropped = new Set(ours.filter((tag) => !wanted.has(tag)));
        const keep = now.filter(({ dict, ours }) => {
          if (ours) return false;
          if (!(dict instanceof lib.PDFDict)) return true;
          const parent = dict.get(lib.PDFName.of("IRT")) ?? dict.get(lib.PDFName.of("Parent"));
          return !(parent instanceof lib.PDFRef && dropped.has(parent.tag));
        });
        changed.push(setAnnots(lib, doc, page, [...keep.map((a) => a.raw), ...want]));
      });
      changes = changed.length;
      return changed;
    },
    false,
    note
  );
  if (changes === 0) return { count };
  await replaceFile(pdfPath, bytes);
  return { count, record: { path: pdfPath, count, sizeBefore: base.length, sizeAfter: bytes.length, sha256: sha256(bytes), rewritten } };
}

/** Puts the set's new name on aecdo's markups in `pdfPath` (their subject, too), as an incremental update. */
export async function renameMarkups(pdfPath: string, set: string | undefined, note: RevisionNote): Promise<SaveRecord> {
  const base = await readFile(pdfPath);
  const { bytes, rewritten } = await update(
    pdfPath,
    base,
    (lib, doc) => {
      const changed: PDFRef[] = [];
      for (const page of doc.getPages()) {
        for (const { dict, ours } of pageAnnots(lib, page)) {
          if (!ours || !(dict instanceof lib.PDFDict)) continue;
          const subtype = dict.lookup(lib.PDFName.of("Subtype"));
          const kind = subtype instanceof lib.PDFName ? KIND_BY_SUBTYPE[subtype.decodeText()] : undefined;
          if (kind) dict.set(lib.PDFName.of("Subj"), lib.PDFHexString.fromText(subject(kind, set)));
          if (set) dict.set(lib.PDFName.of(SET_KEY), lib.PDFHexString.fromText(set));
          else dict.delete(lib.PDFName.of(SET_KEY));
          changed.push(ours);
        }
      }
      return changed;
    },
    false,
    note
  );
  await replaceFile(pdfPath, bytes);
  return { path: pdfPath, count: 0, sizeBefore: base.length, sizeAfter: bytes.length, sha256: sha256(bytes), rewritten };
}
