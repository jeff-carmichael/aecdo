import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { inflateSync } from "node:zlib";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { PDFArray, PDFDocument, PDFName, PDFDict, PDFHexString, PDFNumber, PDFRawStream, PDFString, degrees } from "pdf-lib";
import {
  displayUpToUser,
  changeSavedMarkup,
  listSavedMarkups,
  markupCopyPath,
  markupHistory,
  markupSetFiles,
  markupSetSlug,
  readMarkupCopyInfo,
  newMarkupId,
  removeSavedMarkups,
  renameMarkups,
  restoreMarkups,
  saveMarkups,
  undoSave,
  type Markup,
} from "./markup.js";
import { bboxToUserSpace, type BBox } from "./pdf-page.js";
import { sha256 } from "./hash.js";

const ROTATIONS = [0, 90, 180, 270];

async function sourcePdf(path: string, objectStreams: boolean, foreignAnnot = false): Promise<Buffer> {
  const doc = await PDFDocument.create();
  for (const r of ROTATIONS) {
    const page = r % 180 ? doc.addPage([1728, 2592]) : doc.addPage([2592, 1728]);
    page.setRotation(degrees(r));
  }
  if (foreignAnnot) {
    const page = doc.getPage(0);
    const annot = doc.context.register(
      doc.context.obj({ Type: "Annot", Subtype: "Square", Rect: [10, 10, 50, 50], NM: PDFString.of("someone-else"), C: [0, 0, 1] })
    );
    page.node.set(PDFName.of("Annots"), doc.context.obj([annot]));
  }
  const bytes = Buffer.from(await doc.save({ useObjectStreams: objectStreams }));
  await writeFile(path, bytes);
  return bytes;
}

function markup(kind: Markup["kind"], pageIndex: number, bbox: BBox = [800, 400, 1400, 900]): Markup {
  return { id: newMarkupId(), kind, pageIndex, sheetNumber: `A${pageIndex}`, bbox, text: `${kind} on page ${pageIndex}`, itemId: "urn:uuid:1" };
}

/** Follows the newest cross-reference section and checks each object it lists starts at its offset. */
function checkNewestXref(bytes: Buffer): number[] {
  const tail = bytes.subarray(bytes.length - 64).toString("latin1");
  const at = Number(/startxref\s+(\d+)\s+%%EOF\s*$/.exec(tail)![1]);
  const section = bytes.subarray(at).toString("latin1");
  const entries: { num: number; offset: number }[] = [];
  if (section.startsWith("xref")) {
    const lines = section.split(/\r?\n/);
    for (let i = 1; !lines[i].startsWith("trailer"); ) {
      const [start, count] = lines[i].split(" ").map(Number);
      for (let k = 0; k < count; k++) entries.push({ num: start + k, offset: Number(lines[i + 1 + k].slice(0, 10)) });
      i += count + 1;
    }
  } else {
    const dict = /<<([\s\S]*?)>>\s*stream\r?\n/.exec(section)!;
    const index = /\/Index \[([\d\s]+)\]/.exec(dict[1])![1].trim().split(/\s+/).map(Number);
    const length = Number(/\/Length (\d+)/.exec(dict[1])![1]);
    const start = at + dict.index + dict[0].length;
    const rows = inflateSync(bytes.subarray(start, start + length));
    let row = 0;
    for (let i = 0; i < index.length; i += 2) {
      for (let k = 0; k < index[i + 1]; k++, row++) entries.push({ num: index[i] + k, offset: rows.readUInt32BE(row * 7 + 1) });
    }
  }
  for (const e of entries) {
    assert.match(bytes.subarray(e.offset, e.offset + 20).toString("latin1"), new RegExp(`^${e.num} 0 obj`), `object ${e.num}`);
  }
  return entries.map((e) => e.num);
}

test("display-up drawing space lines up with bbox conversion on every rotation", () => {
  const crop = { x: 0, y: 0, width: 1728, height: 2592 };
  for (const r of ROTATIONS) {
    const display = r % 180 ? { w: 2592, h: 1728 } : { w: 1728, h: 2592 };
    const m = displayUpToUser(crop, r);
    const box = bboxToUserSpace([100, 200, 300, 260], crop, r);
    const corners = [
      [100, display.h - 200],
      [300, display.h - 260],
    ].map(([u, v]) => [m[0] * u + m[2] * v + m[4], m[1] * u + m[3] * v + m[5]]);
    assert.equal(Math.min(corners[0][0], corners[1][0]), box.x, `x at ${r}`);
    assert.equal(Math.min(corners[0][1], corners[1][1]), box.y, `y at ${r}`);
  }
});

test("names the copy next to the PDF", () => {
  assert.equal(markupCopyPath("/a/Plans Set.pdf"), join("/a", "Plans Set-markups.pdf"));
  assert.equal(markupCopyPath("/a/plans.PDF"), join("/a", "plans-markups.PDF"));
  assert.equal(markupCopyPath("/a/plans.pdf", "code-review"), join("/a", "plans-markups-code-review.pdf"));
  assert.equal(markupSetSlug("  Code Review! "), "code-review");
  assert.equal(markupSetSlug("Coordination – Électrique"), "coordination-electrique");
  assert.equal(markupSetSlug("markups"), "");
});

test("finds a PDF's markup sets next to it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "aecdo-markup-"));
  try {
    for (const f of ["plans.pdf", "plans-markups.pdf", "plans-markups-qa.pdf", "plans-markups-Bad Name.pdf", "plans-markups-qa.pdf.aecdo-tmp", "other-markups.pdf"]) {
      await writeFile(join(dir, f), "x");
    }
    assert.deepEqual(markupSetFiles(join(dir, "plans.pdf")).map((f) => f.slug).sort(), ["", "qa"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("each change notes itself in the file; restore brings back an earlier step as a new one", async () => {
  const dir = mkdtempSync(join(tmpdir(), "aecdo-markup-"));
  try {
    const src = join(dir, "plans.pdf");
    const original = await sourcePdf(src, true, true);
    const out = join(dir, "plans-markups-qa.pdf");
    const note = (op: "add" | "delete" | "restore" | "rename", text: string) => ({ op, set: "QA 100%", text, time: "2026-11-14T16:00:00.000Z" });
    const a = { ...markup("cloud", 0), set: "QA 100%" };
    const b = markup("note", 1);
    await saveMarkups({ sourcePdf: src, outPath: out, markups: [a], note: note("add", "Added a") });
    await saveMarkups({ sourcePdf: src, outPath: out, markups: [b], note: note("add", "Added b") });
    await removeSavedMarkups(out, undefined, note("delete", "Deleted all"));

    const history = markupHistory(await readFile(out));
    const start = history.start;
    let steps = history.steps;
    assert.equal(start, original.length + (original.at(-1) === 0x0a ? 0 : 1));
    assert.deepEqual(steps.map((s) => s.text), ["Added a", "Added b", "Deleted all"]);
    assert.equal(steps[0].set, "QA 100%", "the % survives the comment escaping");
    assert.equal((await readFile(out)).indexOf("%aecdo-rev"), start);
    assert.deepEqual(readMarkupCopyInfo(out), { set: "QA 100%", source: "plans.pdf", sourceSha256: sha256(original) }, "the copy says what it is");
    assert.deepEqual(readMarkupCopyInfo(src), {}, "the original isn't marked");
    const reread = await PDFDocument.load(await readFile(out), { updateMetadata: false });
    const info = reread.context.lookup(reread.context.trailerInfo.Info, PDFDict);
    assert.equal(info.lookup(PDFName.of("AECDOMarkupSet"), PDFHexString).decodeText(), "QA 100%", "other PDF tools read it as document info");

    const { count } = await restoreMarkups(out, steps[1].end, note("restore", "Went back to step 2"));
    assert.equal(count, 2);
    const saved = await listSavedMarkups(out);
    assert.deepEqual(saved.map((m) => m.name).sort(), [a.id, b.id].sort());
    assert.equal(saved.find((m) => m.name === a.id)?.set, "QA 100%");
    const doc = await PDFDocument.load(await readFile(out));
    const names = doc.getPage(0).node.Annots()!.asArray().map((ref) => doc.context.lookup(ref, PDFDict).get(PDFName.of("NM"))?.toString());
    assert.ok(names.includes("(someone-else)"), "other people's markups stay");

    // Another program appends a save of its own (here, one that only repeats the last startxref).
    const bytes = await readFile(out);
    const last = /startxref\s+(\d+)\s+%%EOF\s*$/.exec(bytes.subarray(bytes.length - 64).toString("latin1"))![1];
    await writeFile(out, Buffer.concat([bytes, Buffer.from(`startxref\n${last}\n%%EOF\n`)]));
    await renameMarkups(out, "Final QA – Révision", { ...note("rename", "Renamed"), set: "Final QA – Révision" });
    assert.deepEqual(readMarkupCopyInfo(out), { set: "Final QA – Révision", source: "plans.pdf", sourceSha256: sha256(original) });
    ({ steps } = markupHistory(await readFile(out)));
    assert.deepEqual(steps.map((s) => s.op ?? (s.outside ? "outside" : "")), ["add", "add", "delete", "restore", "outside", "rename"]);
    assert.equal((await listSavedMarkups(out)).find((m) => m.name === a.id)?.set, "Final QA – Révision");

    assert.equal((await restoreMarkups(out, start, note("restore", "Back to the start"))).count, 0);
    assert.equal((await listSavedMarkups(out)).length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

for (const objectStreams of [true, false]) {
  test(`appends markups without touching the original bytes (${objectStreams ? "xref stream" : "classic xref"})`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "aecdo-markup-"));
    try {
      const src = join(dir, "plans.pdf");
      const original = await sourcePdf(src, objectStreams);
      const out = markupCopyPath(src);
      const first = ROTATIONS.map((_, i) => [markup("cloud", i), markup("callout", i), markup("note", i)]).flat();

      const r1 = await saveMarkups({ sourcePdf: src, outPath: out, markups: first });
      assert.equal(r1.sizeBefore, undefined);
      assert.equal(r1.rewritten, false);
      const bytes1 = await readFile(out);
      assert.ok(bytes1.subarray(0, original.length).equals(original), "original bytes are a prefix");
      assert.ok((await readFile(src)).equals(original), "source PDF untouched");
      checkNewestXref(bytes1);

      const r2 = await saveMarkups({ sourcePdf: src, outPath: out, markups: [markup("cloud", 0, [10, 10, 100, 100])] });
      assert.equal(r2.sizeBefore, bytes1.length);
      const bytes2 = await readFile(out);
      assert.ok(bytes2.subarray(0, bytes1.length).equals(bytes1), "second save appends too");
      checkNewestXref(bytes2);

      const saved = await listSavedMarkups(out);
      assert.equal(saved.length, 13);
      assert.deepEqual(saved.filter((s) => s.pageIndex === 0).map((s) => s.kind), ["cloud", "callout", "note", "cloud"]);
      assert.equal(saved[0].text, "cloud on page 0");
      assert.equal(saved[0].itemId, "urn:uuid:1");

      const doc = await PDFDocument.load(bytes2);
      const page1 = doc.getPage(1);
      const annots = page1.node.Annots()!;
      const kinds = annots.asArray().map((ref) => doc.context.lookup(ref, PDFDict));
      const freeText = kinds.find((d) => d.get(PDFName.of("Subtype")) === PDFName.of("FreeText"))!;
      assert.equal((freeText.get(PDFName.of("Rotate")) as PDFNumber).asNumber(), 90, "callout text is kept upright");
      assert.ok(freeText.get(PDFName.of("AP")), "has its own appearance");
      const note = kinds.find((d) => d.get(PDFName.of("Subtype")) === PDFName.of("Text"))!;
      assert.equal((note.get(PDFName.of("F")) as PDFNumber).asNumber(), 28);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

test("undo deletes a copy the save created, and refuses once the file changed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "aecdo-markup-"));
  try {
    const src = join(dir, "plans.pdf");
    await sourcePdf(src, true);
    const out = markupCopyPath(src);
    const r1 = await saveMarkups({ sourcePdf: src, outPath: out, markups: [markup("cloud", 0)] });
    await undoSave(r1);
    assert.equal(existsSync(out), false);

    const r2 = await saveMarkups({ sourcePdf: src, outPath: src, markups: [markup("note", 0)] });
    await writeFile(src, Buffer.concat([await readFile(src), Buffer.from("\n% edited elsewhere\n")]));
    await assert.rejects(undoSave(r2), /has changed since/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("remove takes out aecdo's markups and replies to them, keeps other people's, and can be undone", async () => {
  const dir = mkdtempSync(join(tmpdir(), "aecdo-markup-"));
  try {
    const src = join(dir, "plans.pdf");
    await sourcePdf(src, false, true);
    const ours = markup("cloud", 0);
    await saveMarkups({ sourcePdf: src, outPath: src, markups: [ours, markup("callout", 2)] });

    // Someone replies to our cloud in Bluebeam.
    const doc = await PDFDocument.load(await readFile(src));
    const page = doc.getPage(0);
    const annots = page.node.Annots()!;
    const cloudRef = annots.asArray().find((ref) => doc.context.lookup(ref, PDFDict).get(PDFName.of("NM"))?.toString() === `(${ours.id})`)!;
    annots.push(doc.context.register(doc.context.obj({ Type: "Annot", Subtype: "Text", Rect: [0, 0, 20, 20], IRT: cloudRef })));
    await writeFile(src, await doc.save());

    const before = await readFile(src);
    const { removed, record } = await removeSavedMarkups(src);
    assert.equal(removed, 3);
    assert.equal((await listSavedMarkups(src)).length, 0);
    const after = await PDFDocument.load(await readFile(src));
    const left = after.getPage(0).node.Annots()!.asArray().map((ref) => after.context.lookup(ref, PDFDict).get(PDFName.of("NM"))?.toString());
    assert.deepEqual(left, ["(someone-else)"]);

    await undoSave(record!);
    assert.ok((await readFile(src)).equals(before));
    assert.equal((await removeSavedMarkups(join(dir, "plans.pdf"))).removed, 3);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("edit changes a markup's text as a new step; a callout's box stays put; history brings the old text back", async () => {
  const dir = mkdtempSync(join(tmpdir(), "aecdo-markup-"));
  try {
    const src = join(dir, "plans.pdf");
    await sourcePdf(src, true);
    const out = join(dir, "plans-markups.pdf");
    const marks = ROTATIONS.map((_, i) => markup(i % 2 ? "note" : "callout", i));
    marks.push(markup("cloud", 0, [100, 100, 300, 200]));
    const note = (text: string) => ({ op: "edit" as const, set: "Markups", text, time: "2026-12-03T00:00:00Z" });
    await saveMarkups({ sourcePdf: src, outPath: out, markups: marks, note: { ...note("added"), op: "add" } });
    const before = await listSavedMarkups(out);
    const cloud = before.find((m) => m.kind === "cloud")!;
    assert.ok(cloud.bbox![0] < 100 && cloud.bbox![2] > 300 && cloud.bbox![1] < 100 && cloud.bbox![3] > 200, "a cloud's box is around what it clouds");
    for (const m of before) {
      assert.ok(m.bbox, `${m.kind} on page ${m.pageIndex} has a box`);
      if (m.kind === "callout") assert.ok(m.bbox[2] <= 800 || m.bbox[0] >= 1400 || m.bbox[3] <= 400 || m.bbox[1] >= 900, "the callout's box is its text box, beside the target");
    }

    for (const m of before) {
      const record = await changeSavedMarkup(out, m.name, { text: `${m.text}, reworded with a much longer comment than before` }, note(`Edited ${m.name}`));
      assert.equal(record.path, out);
    }
    const after = await listSavedMarkups(out);
    assert.deepEqual(after.map((m) => m.name), before.map((m) => m.name), "same markups, same order");
    after.forEach((m, i) => {
      assert.equal(m.text, `${before[i].text}, reworded with a much longer comment than before`);
      if (m.kind === "callout") {
        assert.deepEqual(m.bbox!.slice(0, 2).map(Math.round), before[i].bbox!.slice(0, 2).map(Math.round), `callout on page ${m.pageIndex} keeps its corner`);
        assert.ok(m.bbox![2] - m.bbox![0] > before[i].bbox![2] - before[i].bbox![0] || m.bbox![3] - m.bbox![1] > before[i].bbox![3] - before[i].bbox![1], "and grows to fit");
      } else {
        assert.deepEqual(m.bbox, before[i].bbox);
      }
    });
    checkNewestXref(await readFile(out));
    await assert.rejects(changeSavedMarkup(out, "aecdo-gone", { text: "x" }), /isn't in the file/);

    const { steps } = markupHistory(await readFile(out));
    assert.equal(steps.length, 1 + before.length);
    assert.equal(steps[1].op, "edit");
    await restoreMarkups(out, steps[0].end, { ...note("back"), op: "restore" });
    assert.deepEqual((await listSavedMarkups(out)).map((m) => m.text), before.map((m) => m.text));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("move shifts a markup on every rotation as a new step; a callout's arrow keeps pointing at its target until the tip moves", async () => {
  const dir = mkdtempSync(join(tmpdir(), "aecdo-markup-"));
  try {
    const src = join(dir, "plans.pdf");
    await sourcePdf(src, true);
    const out = join(dir, "plans-markups.pdf");
    const marks = ROTATIONS.flatMap((_, i) => [markup("cloud", i, [100, 100, 300, 200]), markup("note", i), markup("callout", i)]);
    const note = (text: string) => ({ op: "move" as const, set: "Markups", text, time: "2026-12-26T00:00:00Z" });
    await saveMarkups({ sourcePdf: src, outPath: out, markups: marks, note: { ...note("added"), op: "add" } });
    const before = await listSavedMarkups(out);
    for (const m of before) await changeSavedMarkup(out, m.name, { by: [40, -25] }, note(`Moved ${m.name}`));
    const after = await listSavedMarkups(out);
    assert.deepEqual(after.map((m) => m.name), before.map((m) => m.name), "same markups, same order");
    after.forEach((m, i) => {
      const was = before[i];
      const where = `${m.kind} on page ${m.pageIndex}`;
      assert.deepEqual(m.bbox!.map(Math.round), was.bbox!.map((v, j) => Math.round(v + (j % 2 ? -25 : 40))), `${where} moved by the drag`);
      assert.equal(m.text, was.text);
      if (m.kind === "callout") assert.deepEqual(m.tip, was.tip, `${where} still points at its target`);
    });
    checkNewestXref(await readFile(out));

    // The appearance moves with the cloud, so viewers that don't redraw it show it in the new place.
    const doc = await PDFDocument.load(await readFile(out));
    const cloud = doc.getPage(1).node.lookup(PDFName.of("Annots"), PDFArray).asArray().map((r) => doc.context.lookup(r, PDFDict)).find((d) => d.get(PDFName.of("Subtype")) === PDFName.of("Polygon"))!;
    const ap = cloud.lookup(PDFName.of("AP"), PDFDict).lookup(PDFName.of("N")) as PDFRawStream;
    const matrix = ap.dict.lookup(PDFName.of("Matrix"), PDFArray).asArray().map((v) => (v as PDFNumber).asNumber());
    const rect = cloud.lookup(PDFName.of("Rect"), PDFArray).asArray().map((v) => (v as PDFNumber).asNumber());
    const bbox = ap.dict.lookup(PDFName.of("BBox"), PDFArray).asArray().map((v) => (v as PDFNumber).asNumber());
    assert.deepEqual([bbox[0] + matrix[4], bbox[1] + matrix[5]].map(Math.round), rect.slice(0, 2).map(Math.round), "appearance shifted onto the new /Rect");

    const callout = after.find((m) => m.kind === "callout" && m.pageIndex === 3)!;
    await changeSavedMarkup(out, callout.name, { tip: [100, 120] }, note("Pointed"));
    const pointed = (await listSavedMarkups(out)).find((m) => m.name === callout.name)!;
    assert.deepEqual(pointed.tip?.map(Math.round), [100, 120], "the arrow points at the new spot");
    assert.deepEqual(pointed.bbox!.slice(0, 2).map(Math.round), callout.bbox!.slice(0, 2).map(Math.round), "and the text box stays");

    const note0 = after.find((m) => m.kind === "note" && m.pageIndex === 0)!;
    await changeSavedMarkup(out, note0.name, { by: [-100000, 100000] }, note("Far"));
    const kept = (await listSavedMarkups(out)).find((m) => m.name === note0.name)!;
    assert.equal(Math.round(kept.bbox![0]), 0, "a move stays on the page");
    assert.equal(Math.round(kept.bbox![3]), 1728);

    const { steps } = markupHistory(await readFile(out));
    assert.equal(steps.at(-1)!.op, "move");
    await restoreMarkups(out, steps[0].end, { ...note("back"), op: "restore" });
    assert.deepEqual((await listSavedMarkups(out)).map((m) => m.bbox), before.map((m) => m.bbox), "history puts them back");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
