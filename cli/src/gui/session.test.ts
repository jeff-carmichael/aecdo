import { test } from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GuiSession, type ChatBridge, type BridgeHooks, type GuiEvent } from "./session.js";
import type { AssistantOutput, Mention } from "../commands/explore.js";
import type { DrawingSet } from "../types.js";

const examples = new URL("../../../examples/", import.meta.url);
const read = (url: URL) => JSON.parse(readFileSync(url, "utf-8")) as DrawingSet;
const maple = read(new URL("../../../test/fixtures/maple-grove-library.jsonld", import.meta.url));
const house = read(new URL("sample-drawing-package-1and2family.jsonld", examples));

function session(data = maple, file = "/work/maple-grove-library.jsonld", bridge?: (out: AssistantOutput, hooks: BridgeHooks) => ChatBridge) {
  const events: GuiEvent[] = [];
  const s = new GuiSession(data, file, { emit: (e) => events.push(e), confirm: () => Promise.resolve(true), bridge });
  return { s, events };
}

test("boot lists every sheet and says when the PDF is missing", async () => {
  const { s } = session();
  const boot = await s.boot();
  assert.equal(boot.sheets.length, maple.sheets.length);
  assert.deepEqual(boot.sheets[0], { n: "G001", t: "Cover Sheet", p: 0 });
  assert.equal(boot.groups, undefined, "19 sheets are listed flat");
  assert.equal(boot.pdf.available, false);
  assert.ok(boot.pdf.missing?.some((l) => l.includes("Can't find the source PDF")));
  assert.ok(!boot.pdf.missing?.some((l) => /view/.test(l)), "no typed-command advice");
  assert.equal(boot.state.kind, "sheets");
});

test("moving around returns the place with breadcrumbs and where each row is on the page", () => {
  const { s } = session();
  const sheet = s.openSheet("A101");
  assert.equal(sheet.kind, "sheet");
  assert.equal(sheet.sheet?.sheetNumber, "A101");
  assert.deepEqual(sheet.crumbs.map((c) => c.label), ["Sheets", "A101"]);
  const firstRow = sheet.sections[0].rows[0];
  assert.equal(firstRow.command, "1");
  assert.equal(firstRow.box?.pageIndex, sheet.sheet?.pageIndex);
  assert.equal(firstRow.box?.bbox.length, 4);

  const item = s.command(["1", "1", "1"]);
  assert.equal(item.kind, "item");
  assert.ok(item.fields && item.fields.length > 0);
  assert.ok(item.target?.bbox, "the item is outlined");
  assert.deepEqual(item.crumbs.at(-2)?.commands, ["up"]);
  assert.deepEqual(item.crumbs[1].commands, ["up", "up", "up"]);

  const back = s.command(["back"]);
  assert.equal(back.kind, "layer");
  assert.ok(back.seq > sheet.seq, "each move bumps seq");
});

test("a command that goes nowhere says why", () => {
  const { s } = session();
  s.openSheet("A101");
  const r = s.command(["99"]);
  assert.equal(r.kind, "sheet");
  assert.match(r.message ?? "", /No entry "99"/);
});

test("following a link says how to come back, and openId opens anything by its @id", () => {
  const { s } = session();
  const withRef = maple.sheets.flatMap((sh) => (sh.drawings ?? []).map((d) => ({ sh, d }))).find(({ d }) => d.references?.length);
  assert.ok(withRef, "the demo set has a drawing with references");
  s.openSheet(withRef.sh.sheetNumber);
  const i = withRef.sh.drawings!.indexOf(withRef.d) + 1;
  s.command([String(i)]);
  const jumped = s.command(["r1"]);
  assert.match(jumped.message ?? "", /Press ← to come back/);

  const door = maple.sheets.find((sh) => sh.sheetNumber === "A601")!;
  const table = door.tables![0];
  const opened = s.openId(table["@id"]);
  assert.equal(opened.kind, "entry");
  assert.ok(opened.table && opened.table.length > 1, "tables come as rows");
  assert.equal(opened.copy?.what, "table");
  assert.equal(opened.copy?.text.split("\n")[0], opened.table[0].join("\t"), "tables copy as tab-separated rows");
  const note = maple.sheets.flatMap((sh) => sh.notes ?? [])[0];
  assert.deepEqual(s.openId(note["@id"]).copy, { what: "note", text: note.content });
  assert.match(s.openId("urn:uuid:nope").message ?? "", /Nothing with id/);
});

test("preview shows a sheet without moving, and find matches sheet numbers and title words", () => {
  const { s } = session();
  const p = s.preview("A601");
  assert.equal(p?.kind, "preview");
  assert.equal(p?.sheet?.sheetNumber, "A601");
  assert.equal(s.state().kind, "sheets", "previewing doesn't move");
  assert.deepEqual(s.find("a6"), ["A601"]);
  assert.ok(s.find("door").includes("A601"));
  assert.equal(s.preview("nope"), undefined);
});

test("big sets come in groups", async () => {
  const sheets = Array.from({ length: 40 }, (_, i) => ({ ...maple.sheets[i % maple.sheets.length], sheetNumber: `${i % 2 ? "A" : "S"}${100 + i}`, pageIndex: i }));
  const { s } = session({ ...maple, sheets });
  const boot = await s.boot();
  assert.deepEqual(boot.groups?.map((g) => g.prefix), ["S", "A"], "in the order they first appear");
  assert.equal(boot.sheets.filter((x) => x.g === 0).length, 20);
});

test("markups: added from the selection go straight into a copy the pane shows", async () => {
  const dir = mkdtempSync(join(tmpdir(), "aecdo-gui-"));
  copyFileSync(new URL("sample-drawing-package-1and2family.pdf", examples), join(dir, "sample-drawing-package-1and2family.pdf"));
  const { s, events } = session(house, join(dir, "sample-drawing-package-1and2family.jsonld"));
  const before = await s.pdfInfo();
  assert.equal(before.available, true);
  s.openSheet("2");
  s.command(["1", "1", "1"]);
  assert.match(await s.addMarkup({ kind: "cloud", text: "Check egress window" }), /^Added cloud/);
  assert.ok(events.some((e) => e.type === "markups"));
  assert.ok(events.some((e) => e.type === "pdf"), "the pane reloads");
  const after = await s.pdfInfo();
  assert.equal(after.savedCopy, true);
  assert.ok(after.version > before.version);
  assert.match(s.pdfFile() ?? "", /-markups\.pdf$/);

  const info = await s.markupsInfo();
  assert.equal(info.file, "sample-drawing-package-1and2family-markups.pdf");
  assert.equal(info.markups.length, 1);
  assert.equal(info.markups[0].sheetNumber, "2");
  assert.match(info.markups[0].describe, /Check egress window/);

  assert.match(await s.markupsAction("delete", { index: 1 }), /^Deleted cloud 2/);
  assert.equal((await s.markupsInfo()).markups.length, 0);
  assert.equal(await s.markupsAction("undo"), "Undone.");
  assert.equal((await s.markupsInfo()).markups.length, 1);
  await assert.rejects(s.markupsAction("explode"), /Unknown markups action/);

  // Picked on the PDF by its name: edit its text, then delete it.
  const [picked] = (await s.markupsInfo()).markups;
  assert.equal(picked.kind, "cloud");
  assert.equal(picked.text, "Check egress window");
  assert.equal(picked.pageIndex, 1);
  assert.equal(picked.bbox?.length, 4, "where it is, for picking it with the mouse");
  const reloads = events.filter((e) => e.type === "pdf").length;
  assert.match(await s.markupsAction("edit", { markup: picked.name, text: "Check egress window size" }), /^Edited cloud 2: Check egress window size/);
  assert.ok(events.filter((e) => e.type === "pdf").length > reloads, "the pane reloads");
  assert.equal((await s.markupsInfo()).markups[0].text, "Check egress window size");
  await assert.rejects(s.markupsAction("edit", { text: "x" }), /Which markup/);
  const at = (await s.markupsInfo()).markups[0].bbox!;
  assert.match(await s.markupsAction("move", { markup: picked.name, by: [30, 20] }), /^Moved cloud 2: Check egress window size/);
  assert.deepEqual((await s.markupsInfo()).markups[0].bbox!.map(Math.round), at.map((v, i) => Math.round(v + (i % 2 ? 20 : 30))), "dragged on the PDF");
  await assert.rejects(s.markupsAction("move", { markup: picked.name, tip: [1, 1] }), /Only a callout/);
  assert.equal(await s.markupsAction("undo"), "Undone.");
  assert.deepEqual((await s.markupsInfo()).markups[0].bbox, at);
  assert.match(await s.markupsAction("delete", { markup: picked.name }), /^Deleted cloud 2/);
  assert.equal(await s.markupsAction("undo"), "Undone.");
  assert.equal(await s.markupsAction("undo"), "Undone.");
  assert.equal((await s.markupsInfo()).markups[0].text, "Check egress window");

  const copy = s.pdfFile();
  assert.equal(await s.markupsAction("original"), "Showing the original PDF");
  assert.equal(s.pdfFile(), join(dir, "sample-drawing-package-1and2family.pdf"));
  assert.equal((await s.pdfInfo()).original, true);
  assert.equal((await s.markupsInfo()).original, true);
  await s.markupsAction("set", { name: "Markups" });
  assert.equal(s.pdfFile(), copy, "picking the set again shows its copy");
  await s.markupsAction("original");
  await s.addMarkup({ kind: "note", text: "More" });
  assert.equal(s.pdfFile(), copy, "a new markup shows the copy it went to");
  assert.equal((await s.markupsInfo()).original, undefined);
});

test("picking another PDF", async () => {
  const dir = mkdtempSync(join(tmpdir(), "aecdo-gui-"));
  copyFileSync(new URL("sample-drawing-package-1and2family.pdf", examples), join(dir, "plans.pdf"));
  const { s } = session(house, join(dir, "set.jsonld"));
  const before = await s.pdfInfo();
  assert.equal(before.available, false);
  assert.deepEqual(before.choices, ["plans.pdf"]);
  const after = await s.setPdf("plans.pdf");
  assert.equal(after.available, true);
  assert.ok(after.version > before.version);
  await assert.rejects(s.setPdf("missing.pdf"), /Can't find/);
});

test("the PDF is flagged when it isn't the one the set was made from", async () => {
  const dir = mkdtempSync(join(tmpdir(), "aecdo-gui-"));
  const pdf = new URL("sample-drawing-package-1and2family.pdf", examples);
  copyFileSync(pdf, join(dir, "plans.pdf"));
  const hash = createHash("sha256").update(readFileSync(pdf)).digest("hex");
  assert.equal((await session({ ...house, sourcePdfSha256: hash }, join(dir, "plans.jsonld")).s.pdfInfo()).mismatch, undefined);
  assert.equal((await session(house, join(dir, "plans.jsonld")).s.pdfInfo()).mismatch, undefined, "no hash, no warning");
  assert.equal((await session({ ...house, sourcePdfSha256: "0".repeat(64) }, join(dir, "plans.jsonld")).s.pdfInfo()).mismatch, true);
});

/** Stands in for the assistant: echoes the question, moves the view, and shows the page. */
function fakeBridge(out: AssistantOutput, hooks: BridgeHooks): ChatBridge {
  return {
    active: undefined,
    setUp: () => Promise.resolve(["chatgpt", "claude"]),
    describe: (name) => Promise.resolve({ label: name === "claude" ? "Claude" : "ChatGPT", detail: `${name}-model via test`, others: [] }),
    run: async (m: Mention) => {
      hooks.onTool("navigate", { command: "A101" });
      hooks.view.navigate("top");
      out.write(`(${m.assistant?.name}) `);
      out.write(`you asked: ${m.text}`);
      out.print("  done");
      const shown = await hooks.showPage();
      out.print(shown);
      if (!(await out.confirm("Allow the assistant to edit notes.md? [y/N] "))) out.print("declined");
    },
  };
}

test("chat threads are separate conversations that start with the first model set up", async () => {
  const { s, events } = session(maple, "/work/maple-grove-library.jsonld", fakeBridge);
  const a = await s.newThread();
  assert.equal(a.model, "chatgpt");
  const b = await s.newThread("claude");
  assert.notEqual(a.id, b.id);

  await s.send(a.id, "what is on this sheet?");
  const [ta, tb] = s.threadList();
  assert.equal(ta.title, "what is on this sheet?");
  assert.deepEqual(
    ta.entries.map((e) => e.role),
    ["user", "tool", "assistant", "status", "status"]
  );
  assert.equal(ta.entries[2].text, "(chatgpt) you asked: what is on this sheet?");
  assert.equal(ta.entries[3].text, "done");
  assert.match(ta.entries[4].text, /Open a sheet first/);
  assert.equal(tb.entries.length, 0, "the other chat is untouched");
  assert.ok(events.some((e) => e.type === "state"), "the assistant's moves update the app");
  assert.ok(events.some((e) => e.type === "chat" && e.op === "thread" && !e.info.busy));

  await s.send(b.id, "@chatgpt");
  assert.equal(s.threadList()[1].model, "chatgpt");
  assert.match(s.threadList()[1].entries[0].text, /now go to ChatGPT/);

  assert.equal(await s.closeThread(a.id), undefined);
  assert.deepEqual(s.threadList().map((t) => t.id), [b.id]);
  await assert.rejects(s.send("t99", "hi"), /No chat/);
});

test("each question carries what's on screen: the sheet on the PDF, the picked row, and the markups there", async () => {
  const dir = mkdtempSync(join(tmpdir(), "aecdo-gui-"));
  copyFileSync(new URL("sample-drawing-package-1and2family.pdf", examples), join(dir, "sample-drawing-package-1and2family.pdf"));
  const seen: Record<string, unknown>[] = [];
  const { s } = session(house, join(dir, "sample-drawing-package-1and2family.jsonld"), (out, hooks) => ({
    ...fakeBridge(out, hooks),
    run: async () => void seen.push((await hooks.view.context()) as Record<string, unknown>),
  }));
  const { id } = await s.newThread();
  const previewed = house.sheets[2];
  await s.addMarkup({ kind: "cloud", text: "Check this wall", bbox: [100, 100, 200, 200], sheet: previewed.sheetNumber });
  await s.send(id, "what's this?", { page: previewed.pageIndex, visible: [50, 50, 300, 300] });
  const first = seen[0] as { view: string; onScreen: { sheet: string; zoomedInOn: number[]; markups: { text: string }[] }; previewedSheet: unknown };
  assert.equal(first.view, "sheet list");
  assert.equal(first.onScreen.sheet, `${previewed.sheetNumber} ${previewed.title}`);
  assert.deepEqual(first.onScreen.zoomedInOn, [50, 50, 300, 300]);
  assert.deepEqual(first.onScreen.markups.map((m) => m.text), ["Check this wall"]);
  assert.equal(first.previewedSheet, previewed, "a sheet only previewed comes with its data");

  s.openSheet(previewed.sheetNumber);
  await s.send(id, "and now?", { page: previewed.pageIndex, row: { label: "Floor plan", id: "urn:uuid:1" } });
  assert.equal(seen[1].view, "sheet");
  assert.equal(seen[1].previewedSheet, undefined);
  assert.deepEqual((seen[1].onScreen as { pickedRow: unknown }).pickedRow, { label: "Floor plan", id: "urn:uuid:1" });
});

test("there is always a chat open: one starts with the set, and closing the last opens a fresh one", async () => {
  const { s } = session(maple, "/work/maple-grove-library.jsonld", fakeBridge);
  const [first] = await s.openThreads();
  assert.equal(first.entries.length, 0);
  assert.deepEqual((await s.openThreads()).map((t) => t.id), [first.id], "no second empty chat");

  await s.send(first.id, "@claude");
  const fresh = await s.closeThread(first.id);
  assert.ok(fresh && fresh.id !== first.id);
  assert.equal(fresh.model, "claude", "keeps the closed chat's model");
  assert.equal(fresh.entries.length, 0);
  assert.deepEqual(s.threadList().map((t) => t.id), [fresh.id]);
});

test("show_page in the app zooms the PDF pane instead of opening a viewer", async () => {
  const dir = mkdtempSync(join(tmpdir(), "aecdo-gui-"));
  copyFileSync(new URL("sample-drawing-package-1and2family.pdf", examples), join(dir, "sample-drawing-package-1and2family.pdf"));
  let hooks: BridgeHooks | undefined;
  const { s, events } = session(house, join(dir, "sample-drawing-package-1and2family.jsonld"), (out, h) => {
    hooks = h;
    return fakeBridge(out, h);
  });
  await s.newThread();
  s.openSheet("2");
  s.command(["1"]);
  const shown = await hooks!.showPage();
  assert.match(shown, /zoomed to drawing Upper Floor Plan outlined in red, in the PDF pane/);
  assert.ok(events.some((e) => e.type === "focus"));
});

test("chats are saved per set as JSONL and pick up where they left off", async () => {
  const chatsDir = mkdtempSync(join(tmpdir(), "aecdo-chats-"));
  const file = "/work/maple-grove-library.jsonld";
  /** A model that remembers: it says how many earlier messages it was given and saves the new ones. */
  const remembering = (out: AssistantOutput, hooks: BridgeHooks): ChatBridge => ({
    ...fakeBridge(out, hooks),
    run: (m: Mention) => {
      const name = m.assistant!.name;
      const before = hooks.conversation?.messages(name)?.length ?? 0;
      out.write(`I had ${before} messages before.`);
      hooks.conversation?.save(name, { role: "user", content: m.text, timestamp: 1 });
      hooks.conversation?.save(name, { role: "assistant", content: [{ type: "text", text: "ok" }] } as never);
      return Promise.resolve();
    },
  });
  const open = () => new GuiSession(maple, file, { emit: () => undefined, confirm: () => Promise.resolve(true), bridge: remembering, chatsDir });

  const first = open();
  const empty = await first.newThread();
  assert.deepEqual(await first.pastChats(), [], "a chat with no question isn't saved");
  await first.send(empty.id, "@claude");
  await first.send(empty.id, "where is door 209B?");
  await first.chatsSaved();

  const [dir] = readdirSync(chatsDir);
  assert.equal(dir, "-work-maple-grove-library-jsonld", "one folder per set, named after its path");
  const lines = readFileSync(join(chatsDir, dir, `${empty.id}.jsonl`), "utf-8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
  assert.deepEqual(lines.slice(0, 3).map((l) => l.type), ["chat", "title", "model"]);
  assert.ok(lines.every((l) => l.sessionId === empty.id && typeof l.timestamp === "string"));
  assert.ok(lines.some((l) => l.type === "message" && l.model === "claude"));

  const second = open();
  const past = await second.pastChats();
  assert.equal(past.length, 1);
  assert.equal(past[0].title, "where is door 209B?");
  assert.equal(past[0].model, "claude");
  assert.equal(past[0].questions, 1);
  assert.equal(past[0].open, false);

  const t = await second.resumeThread(past[0].id);
  assert.deepEqual(t.entries.map((e) => e.role), ["status", "user", "assistant"]);
  assert.equal(t.entries[2].text, "I had 0 messages before.");
  await second.send(t.id, "and 105A?");
  assert.equal(second.threadList()[0].entries.at(-1)?.text, "I had 2 messages before.", "the model gets its side of the chat back");
  assert.equal((await second.pastChats())[0].open, true);
  await second.chatsSaved();

  const third = open();
  const again = await third.resumeThread(past[0].id);
  assert.equal(again.entries.filter((e) => e.role === "user").length, 2);
  assert.equal(again.title, "where is door 209B?");
  await assert.rejects(third.resumeThread("../../etc/passwd"), /isn't saved/);

  const other = new GuiSession(maple, "/work/other.jsonld", { emit: () => undefined, confirm: () => Promise.resolve(true), bridge: remembering, chatsDir });
  assert.deepEqual(await other.pastChats(), [], "another set has its own chats");
});

test("a chat is titled with its question, then with the model's few words", async () => {
  let name!: (title: string | undefined) => void;
  const asked: string[] = [];
  const naming = (out: AssistantOutput, hooks: BridgeHooks): ChatBridge => ({
    ...fakeBridge(out, hooks),
    title: (model, question) => {
      asked.push(`${model}: ${question}`);
      return new Promise((r) => (name = r));
    },
  });
  const { s, events } = session(maple, "/work/maple-grove-library.jsonld", naming);
  const t = await s.newThread("claude");
  await s.send(t.id, "where is door 209B on the second floor plan?");
  assert.equal(s.threadList()[0].title, "where is door 209B on the second floor …");
  name("Door 209B location");
  await new Promise((r) => setImmediate(r));
  assert.equal(s.threadList()[0].title, "Door 209B location");
  assert.ok(events.some((e) => e.type === "chat" && e.op === "thread" && e.info.title === "Door 209B location"));
  await s.send(t.id, "and 105A?");
  assert.deepEqual(asked, ["claude: where is door 209B on the second floor plan?"], "only the first question names the chat");

  const u = await s.newThread("claude");
  await s.send(u.id, "roof drains");
  name(undefined);
  await new Promise((r) => setImmediate(r));
  assert.equal(s.threadList()[1].title, "roof drains", "the question stays when naming fails");
});
