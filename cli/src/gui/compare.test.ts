import { test } from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GuiCompare, type CompareSpot } from "./compare.js";
import { GuiSession, type BridgeHooks } from "./session.js";
import type { DrawingSet } from "../types.js";

const examples = new URL("../../../examples/", import.meta.url);
const house = JSON.parse(readFileSync(new URL("sample-drawing-package-1and2family.jsonld", examples), "utf-8")) as DrawingSet;

/** The sample house as A, and a revision as B with one item renamed and one taken out. */
function setup() {
  const dir = mkdtempSync(join(tmpdir(), "aecdo-compare-"));
  for (const f of ["rev1.pdf", "rev2.pdf"]) copyFileSync(new URL("sample-drawing-package-1and2family.pdf", examples), join(dir, f));
  const next = structuredClone(house);
  const layer = next.sheets.flatMap((s) => (s.drawings ?? []).flatMap((d) => d.layers)).find((l) => (l.items ?? []).filter((i) => i.bbox).length > 3)!;
  const items = layer.items!;
  const changed = items[0];
  changed.data = { ...changed.data, Finish: "Oak" };
  const [removed] = items.splice(2, 1);
  const shown: (CompareSpot | "markups")[] = [];
  const a = { data: house, path: join(dir, "rev1.jsonld") };
  const b = { data: next, path: join(dir, "rev2.jsonld") };
  const compare = new GuiCompare(a, b, { onMarkups: () => shown.push("markups"), onShow: (s) => shown.push(s) });
  const changes = compare.info().pairs.flatMap((p) => p.changes);
  const number = (id: string) => changes.findIndex((c) => c.b?.id === id || c.a?.id === id) + 1;
  return { dir, a, b, compare, shown, changed, removed, n: { changed: number(changed["@id"]), removed: number(removed["@id"]) } };
}

test("clouds a change on a copy of B and takes the cloud off again", async () => {
  const { dir, compare, shown, n } = setup();
  const before = statSync(join(dir, "rev2.pdf")).size;
  assert.equal(compare.pdfFile("b"), join(dir, "rev2.pdf"));
  assert.match(await compare.cloud(n.changed), /^Clouded .* on B, in rev2-markups-revisions\.pdf$/);
  assert.deepEqual(shown, ["markups"]);
  assert.equal(compare.pdfFile("b"), join(dir, "rev2-markups-revisions.pdf"), "B shows the copy with the cloud");
  assert.deepEqual(Object.keys(await compare.clouds()), [String(n.changed)]);
  assert.match(await compare.cloud(n.changed), /already clouded/);

  await compare.cloud(n.removed);
  const lines = (await compare.markups.lines()).join("\n");
  assert.match(lines, /Finish \(none\) → Oak/);
  assert.match(lines, /removed/, "something taken out is clouded where it was");

  await compare.cloud(n.changed, false);
  assert.deepEqual(Object.keys(await compare.clouds()), [String(n.removed)]);
  assert.equal(statSync(join(dir, "rev2.pdf")).size, before, "the original isn't changed");
  assert.ok(!existsSync(join(dir, "rev1-markups-revisions.pdf")));
  await assert.rejects(compare.cloud(999), /No change 999/);
});

test("the assistant sees the comparison, moves it, and marks up the selected change on B", async () => {
  const { a, b, compare, shown, changed, removed, n } = setup();
  let hooks: BridgeHooks | undefined;
  let comparing: GuiCompare | undefined = compare;
  const answers: unknown[] = [];
  const s = new GuiSession(a.data, a.path, {
    emit: () => undefined,
    confirm: () => Promise.resolve(true),
    comparing: () => comparing,
    bridge: (_out, h) => {
      hooks = h;
      return {
        active: undefined,
        setUp: () => Promise.resolve(["claude"]),
        describe: () => Promise.resolve({ label: "Claude", detail: "test", others: [] }),
        run: async () => {
          answers.push(await h.view.context());
          await h.markups.add({ kind: "note", text: "Confirm the finish" });
        },
      };
    },
  });
  const sheet = compare.info().pairs.find((p) => p.changes.some((c) => c.b?.id === changed["@id"]))!.b.sheetNumber;
  const { id } = await s.newThread();
  await s.send(id, "why did this change?", { compare: { a: sheet, b: sheet, change: n.changed } });
  const seen = answers[0] as { view: string; B: { file: string; sheetShown: { sheetNumber: string } }; selectedChange: { number: number; b: { id: string } }; changesOnTheseSheets: unknown[] };
  assert.equal(seen.view, "comparison of two drawing sets");
  assert.equal(seen.B.file, "rev2.jsonld");
  assert.equal(seen.B.sheetShown.sheetNumber, sheet);
  assert.equal(seen.selectedChange.number, n.changed);
  assert.equal(seen.selectedChange.b.id, changed["@id"]);
  assert.ok(seen.changesOnTheseSheets.length >= 2);
  assert.match((await compare.markups.lines()).join("\n"), /Confirm the finish/, "the note went on B's copy");

  assert.equal(hooks!.view.compared!("B"), b.data);
  const moved = hooks!.view.navigate(String(n.removed)) as { selectedChange: { a: { id: string } } };
  assert.equal(moved.selectedChange.a.id, removed["@id"]);
  assert.deepEqual(shown.at(-1), { change: n.removed });
  assert.match((hooks!.view.navigate("Z9") as { output: string }).output, /No change or sheet "Z9"/);

  // The comparison closed: the next question is about the open set again, whatever the app has.
  comparing = undefined;
  await assert.rejects(s.send(id, "and here?"), /Nothing is selected/);
  assert.equal((answers[1] as { view: string }).view, "sheet list");
});

test("finds what a link in the chat names: a change, or a place in B or A", () => {
  const { compare, changed, removed, n } = setup();
  assert.deepEqual(compare.find(changed["@id"]), { change: n.changed });
  assert.deepEqual(compare.find(removed["@id"]), { change: n.removed });
  const drawing = house.sheets.flatMap((s) => (s.drawings ?? []).map((d) => ({ s, d }))).find(({ d }) => d.bbox)!;
  assert.deepEqual(compare.find(drawing.d["@id"]), { side: "b", sheet: drawing.s.sheetNumber, bbox: drawing.d.bbox });
  assert.equal(compare.find("urn:uuid:nope"), undefined);
});
