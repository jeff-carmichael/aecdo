import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { compareSets, compareSheets, feetInches, inchesPerFoot, matchSheets, movedText } from "./compare.js";
import { formatComparison } from "../commands/compare.js";
import type { DrawingSet, Sheet } from "../types.js";

const fixture = new URL("../../../test/fixtures/maple-grove-library.jsonld", import.meta.url);
const load = (): DrawingSet => JSON.parse(readFileSync(fixture, "utf-8")) as DrawingSet;
const sheet = (set: DrawingSet, n: string) => set.sheets.find((s) => s.sheetNumber === n)!;

test("a set compared with itself has no changes", () => {
  const r = compareSets(load(), load());
  assert.equal(r.pairs.length, 19);
  assert.deepEqual(r.onlyA, []);
  assert.deepEqual(r.onlyB, []);
  assert.deepEqual(r.pairs.flatMap((p) => p.changes), []);
});

test("sheets pair by number, then by a title only one sheet on each side has", () => {
  const s = (sheetNumber: string, title: string, pageIndex = 0) => ({ sheetNumber, title, pageIndex }) as Sheet;
  const m = matchSheets([s("A1", "Plan"), s("A2", "Elevations"), s("A3", "Details"), s("A4", "Details")], [s("A1", "Plan"), s("A2.1", "elevations"), s("A9", "Details"), s("L1", "Landscape")]);
  assert.deepEqual(
    m.pairs.map(([a, b, by]) => `${a.sheetNumber}=${b.sheetNumber} ${by}`),
    ["A1=A1 number", "A2=A2.1 title"]
  );
  assert.deepEqual(m.onlyA.map((x) => x.sheetNumber), ["A3", "A4"]);
  assert.deepEqual(m.onlyB.map((x) => x.sheetNumber), ["A9", "L1"]);
});

test("lists items changed, moved, added, and removed", () => {
  const a = load();
  const b = load();
  const rooms = (set: DrawingSet) => sheet(set, "A101").drawings![0].layers.find((l) => l.name === "Rooms & Areas")!.items!;
  const lobby = rooms(b).find((i) => i.data.label === "102 Lobby")!;
  lobby.data.areaSF = 1100;
  lobby.data.dimensions = `44'-0" x 25'-0"`;
  const vest = rooms(b).find((i) => i.data.label === "101 Vestibule")!;
  vest.bbox = [vest.bbox![0], vest.bbox![1] - 24, vest.bbox![2], vest.bbox![3] - 24];
  const removed = rooms(b).splice(5, 1)[0];
  rooms(b).push({ "@id": "urn:uuid:new", "@type": "Item", itemType: "area", data: { label: "150 Maker Space" }, bbox: [1, 1, 50, 50] });
  const renamed = rooms(b).find((i) => i.data.label === "103 Circulation Desk")!;
  renamed.data.label = "103 Service Desk";
  renamed.data.roomName = "Service Desk";

  const r = compareSheets(sheet(a, "A101"), sheet(b, "A101"));
  const by = (what: string) => r.changes.find((c) => c.what === what);
  assert.deepEqual(by("102 Lobby")?.fields, [
    { name: "Area sf", before: "1000", after: "1100" },
    { name: "Dimensions", before: `40'-0" x 25'-0"`, after: `44'-0" x 25'-0"` },
  ]);
  assert.equal(by("101 Vestibule")?.kind, "moved");
  // 24 points at 1/8" = 1'-0" is 1/3 in on paper, 2'-8" real.
  assert.equal(by("101 Vestibule")?.moved, `about 2'-8" up`);
  assert.equal(by(String(removed.data.label))?.kind, "removed");
  assert.equal(by("150 Maker Space")?.kind, "added");
  assert.equal(by("150 Maker Space")?.where, "First Floor Plan · Rooms & Areas");
  assert.deepEqual(by("103 Service Desk")?.fields, [
    { name: "Name", before: "103 Circulation Desk", after: "103 Service Desk" },
    { name: "Room name", before: "Circulation Desk", after: "Service Desk" },
  ]);
  assert.equal(r.changes.length, 5);
});

test("a renamed item among repeats pairs by place, not with the other repeat", () => {
  const ex = (name: string) => JSON.parse(readFileSync(new URL(`../../../examples/${name}.jsonld`, import.meta.url), "utf-8")) as DrawingSet;
  const r = compareSets(ex("sample-drawing-package-1and2family"), ex("sample-drawing-package-1and2family-rev2"));
  const floors = r.pairs.find((p) => p.a.sheetNumber === "2")!;
  assert.deepEqual(
    floors.changes.map((c) => `${c.kind} ${c.what}`),
    ["changed Master bedroom", "moved Attic access", "removed A/C", "added CO alarm", "changed Window 5040", "added Revision Block: 1", `changed ${floors.changes.at(-1)!.what}`]
  );
  assert.deepEqual(floors.changes.find((c) => c.what === "Window 5040")?.fields?.[0], { name: "Name", before: "Window 6040", after: "Window 5040" });
  assert.equal(r.pairs.filter((p) => p.changes.length).length, 2);
});

test("lists schedule rows by their first cell, and reworded notes", () => {
  const a = load();
  const b = load();
  const doors = sheet(b, "A601").tables![0];
  doors.content = doors.content.replace(/^103A \|(.*)\| 4$/m, "103A |$1| 5").replace(/^101B .*\n/m, "");
  const note = sheet(b, "A101").notes![0];
  note.content = note.content.replace("face of stud", "face of finish");

  const t = compareSheets(sheet(a, "A601"), sheet(b, "A601")).changes;
  assert.deepEqual(
    t.map((c) => [c.kind, c.what, c.fields]),
    [
      ["changed", "Door Schedule: 103A", [{ name: "Hardware set", before: "4", after: "5" }]],
      ["removed", "Door Schedule: 101B", undefined],
    ]
  );
  const n = compareSheets(sheet(a, "A101"), sheet(b, "A101")).changes;
  assert.equal(n.length, 1);
  assert.equal(n[0].kind, "changed");
  assert.equal(n[0].where, "Note");
  assert.match(n[0].fields![0].after!, /face of finish/);
});

test("reads drawing scales and formats distances", () => {
  assert.equal(inchesPerFoot(`1/4" = 1'-0"`), 0.25);
  assert.equal(inchesPerFoot(`1-1/2" = 1'-0"`), 1.5);
  assert.equal(inchesPerFoot(`3" = 1'-0"`), 3);
  assert.equal(inchesPerFoot(`1" = 30'-0"`), 1 / 30);
  assert.equal(inchesPerFoot("NTS"), undefined);
  assert.equal(feetInches(15), `1'-3"`);
  assert.equal(feetInches(5), `5"`);
  assert.equal(movedText([0, 0, 100, 100], [3, 2, 103, 102]), undefined);
  assert.equal(movedText([0, 0, 10, 10], [40, 0, 50, 10]), "right");
});

test("the text report names each sheet and its changes", () => {
  const a = load();
  const b = load();
  sheet(b, "A101").title = "Level 1 Plan";
  b.sheets = b.sheets.filter((s) => s.sheetNumber !== "E601");
  const lines = formatComparison(compareSets(a, b), "rev1.jsonld", "rev2.jsonld");
  assert.equal(lines[0], "A101 Level 1 Plan: 1 change");
  assert.equal(lines[1], "  ~ Sheet title: Title First Floor Plan → Level 1 Plan");
  assert.ok(lines.includes("Only in rev1.jsonld: E601 Electrical Panel Schedules"));
  assert.match(lines.at(-1)!, /^No changes: G001, G002/);
});
