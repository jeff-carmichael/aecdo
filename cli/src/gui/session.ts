import type { AgentTool } from "@earendil-works/pi-agent-core";
import { basename, dirname } from "node:path";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { Explorer, PdfLocator, AssistantBridge, findSheetRows, parseMention, notSetUpMessage, sheetEntries, buildRefIndex, groupSheets, SHEET_GROUP_THRESHOLD, type ScreenModel, type ViewTarget, type AssistantOutput } from "../commands/explore.js";
import { MarkupSession, SUGGESTED_SETS, type HistoryEntry, type MarkupRequest, type MarkupSet } from "../commands/markups.js";
import { fieldName, plainValue } from "../commands/page.js";
import { parseTable } from "../lib/table.js";
import { formatDelimited } from "../lib/spreadsheet.js";
import { checkSourcePdf } from "../lib/source-pdf.js";
import { findSourcePdf, sourcePdfCandidates, unionBBox, type BBox } from "../lib/pdf-page.js";
import { listPdfs } from "../lib/files.js";
import { ASSISTANTS, type AssistantName } from "../lib/llm.js";
import { MARKUP_KINDS, type Markup, type MarkupKind } from "../lib/markup.js";
import type { AssistantMarkups, AssistantView } from "../lib/assistant.js";
import type { DrawingSet, Sheet } from "../types.js";
import type { CompareScreen, CompareSpot, GuiCompare } from "./compare.js";
import type { UpdateState } from "./updates.js";
import { ChatStore, type ChatEntry, type ChatRecord, type SavedChat, type SavedChatSummary } from "./chat-history.js";
import type { ConversationLog } from "../commands/explore.js";

export type { ChatEntry, ChatRole } from "./chat-history.js";

/** Something on the page a row or box points at. */
export interface PageBox {
  bbox: BBox;
  pageIndex: number;
  id?: string;
  kind?: string;
}

export interface GuiRow {
  label: string;
  note?: string;
  command: string;
  box?: PageBox;
}

export interface GuiSection {
  heading?: string;
  note?: string;
  rows: GuiRow[];
}

/** One level of the breadcrumb; `command` goes there. */
export interface Crumb {
  label: string;
  commands: string[];
}

/** What the app shows for the current place. */
export interface GuiState {
  location: string;
  kind: string;
  canGoBack: boolean;
  details: boolean;
  title: string;
  subtitle: string;
  crumbs: Crumb[];
  /** Free text lines (notes, images, empty sheets). */
  body?: string[];
  /** Field name and value for an item. */
  fields?: [string, string][];
  /** Header row first. */
  table?: string[][];
  /** What the Copy button puts on the clipboard: a note's text, or a table as tab-separated rows for spreadsheets. */
  copy?: { what: "note" | "table"; text: string };
  sections: GuiSection[];
  sheet?: { sheetNumber: string; title: string; pageIndex: number };
  /** What the PDF pane outlines in red. */
  target?: { pageIndex: number; label: string; bbox?: BBox; id?: string };
  /** A complaint or note from the last command, e.g. "Jumped to …". */
  message?: string;
  /** Bumped whenever the place changes, so the app can ignore stale replies. */
  seq: number;
}

export interface SheetIndexEntry {
  /** Sheet number */
  n: string;
  /** Title */
  t: string;
  /** Page index */
  p: number;
  /** Group index, when the set is big enough to group */
  g?: number;
}

export interface PdfInfo {
  available: boolean;
  name?: string;
  /** Changes when the file to show changes (a PDF picked, a markup added). */
  version: number;
  /** True when showing a markup set's copy (<name>-markups.pdf or <name>-markups-<set>.pdf). */
  savedCopy?: boolean;
  /** True when the original PDF was picked to view, though the current set has a copy. */
  original?: boolean;
  /** The markup set new markups go to. */
  markupSet?: string;
  /** True when the set's `sourcePdfSha256` says this isn't the PDF it was made from. */
  mismatch?: boolean;
  /** Why the PDF wasn't found, and PDFs in the folder to pick from. */
  missing?: string[];
  choices?: string[];
}

export interface BootInfo {
  file: string;
  path: string;
  title: string;
  sheets: SheetIndexEntry[];
  groups?: { prefix: string; name: string; count: number }[];
  pdf: PdfInfo;
  state: GuiState;
  mentions: { name: AssistantName; label: string; words: string[] }[];
  markupKinds: readonly MarkupKind[];
}

export interface ThreadInfo {
  id: string;
  title: string;
  model: AssistantName;
  modelLabel: string;
  busy: boolean;
  entries: ChatEntry[];
}

/** Events the app hears about over the event stream. */
export type GuiEvent =
  | { type: "state" }
  | { type: "focus" }
  | { type: "markups" }
  | { type: "pdf" }
  | { type: "compare"; show?: CompareSpot }
  | { type: "toast"; text: string; level?: "info" | "warn" }
  | { type: "chat"; thread: string; op: "entry"; entry: ChatEntry }
  | { type: "chat"; thread: string; op: "delta"; text: string }
  | { type: "chat"; thread: string; op: "thread"; info: Omit<ThreadInfo, "entries"> }
  | { type: "confirm"; id: string; question: string; thread?: string }
  | { type: "prompt"; id: string; kind: "text" | "secret" | "select"; message: string; placeholder?: string; options?: { id: string; label: string; description?: string }[] }
  | { type: "prompt-cancel"; id: string }
  | { type: "auth"; text: string; url?: string; code?: string }
  | { type: "settings" }
  | { type: "update"; update: UpdateState }
  | { type: "process"; file: string; status?: string; done?: string; error?: string };

/** What the app shows when a question is sent, beyond the open place that the session knows. */
export interface Screen {
  /** The PDF page showing, which can be a sheet that's only previewed from the sheet list. */
  page?: number;
  /** The part of it in view, in PDF points; left out when it's the whole page. */
  visible?: BBox;
  /** The row picked in the contents list. */
  row?: { label: string; id?: string };
  /** Set while two sets are compared, instead of the rest. */
  compare?: CompareScreen;
}

export interface GuiSessionOptions {
  pdf?: string;
  emit: (event: GuiEvent) => void;
  confirm: (question: string, thread?: string) => Promise<boolean>;
  /** Makes the assistant for a chat thread; tests pass a fake. */
  bridge?: (out: AssistantOutput, hooks: BridgeHooks) => ChatBridge;
  /** Where chats are saved, one folder per set (the app uses ~/.aecdo/projects); unset, chats aren't saved. */
  chatsDir?: string;
  /** Tools from the connectors on in the folder, checked before each question. */
  serverTools?: () => Promise<{ tools: AgentTool[]; problems: string[] }>;
  /** The comparison shown over this set, if there is one. */
  comparing?: () => GuiCompare | undefined;
}

/** A saved chat as the app's list shows it. */
export interface PastChat extends SavedChatSummary {
  modelLabel: string;
  open: boolean;
}

/** What a chat thread needs from the assistant (AssistantBridge in the app). */
export type ChatBridge = Pick<AssistantBridge, "run" | "setUp" | "describe" | "active"> & Partial<Pick<AssistantBridge, "reload" | "title">>;

export interface BridgeHooks {
  /** What's on screen with the question being answered, and how to move it. */
  view: AssistantView;
  markups: AssistantMarkups;
  onTool: (name: string, args: unknown) => void;
  showPage: () => Promise<string>;
  /** Each model's side of the chat, saved with it. */
  conversation?: ConversationLog;
}

const MAX_ENTRY_CHARS = 200_000;

class ChatThread {
  entries: ChatEntry[] = [];
  busy = false;
  title = "New chat";
  /** What was on screen with the latest question, and the comparison it was about, kept until its answer is done. */
  screen: Screen = {};
  comparing?: GuiCompare;

  readonly bridge: ChatBridge;
  private saved = 0;
  /** Whether the chat has a file yet: it's started with the first question. */
  private started = false;
  private messages: SavedChat["messages"] = {};

  constructor(
    readonly id: string,
    public model: AssistantName,
    makeBridge: (thread: ChatThread) => ChatBridge,
    private store?: ChatStore,
    from?: SavedChat
  ) {
    if (from) {
      this.entries = from.entries;
      this.title = from.title;
      this.messages = from.messages;
      this.saved = from.entries.length;
      this.started = true;
    }
    this.bridge = makeBridge(this);
  }

  readonly conversation: ConversationLog = {
    messages: (name) => this.messages[name],
    save: (name, message) => this.record({ type: "message", model: name, message }),
  };

  private record(...records: ChatRecord[]): void {
    if (!this.store || !this.started) return;
    this.store.append(this.id, records).catch(() => undefined);
  }

  /** Adds a line to the chat; the one before it is finished, so it's saved. */
  add(entry: ChatEntry): void {
    this.entries.push(entry);
    this.save(false);
  }

  /** Saves the finished lines; `all` once the answer is done. */
  save(all = true): void {
    const end = this.entries.length - (all ? 0 : 1);
    if (!this.started || end <= this.saved) return;
    this.record(...this.entries.slice(this.saved, end).map((e): ChatRecord => ({ type: "entry", role: e.role, text: e.text })));
    this.saved = end;
  }

  /** Starts the chat's file with what's in the chat so far. */
  start(): void {
    if (this.started || !this.store) return;
    this.started = true;
    this.record({ type: "chat", set: this.store.setPath }, { type: "title", title: this.title }, { type: "model", model: this.model });
  }

  setModel(model: AssistantName): void {
    if (model === this.model) return;
    this.model = model;
    this.record({ type: "model", model });
  }

  setTitle(title: string): void {
    this.title = title;
    this.record({ type: "title", title });
  }

  info(): Omit<ThreadInfo, "entries"> {
    return { id: this.id, title: this.title, model: this.model, modelLabel: ASSISTANTS[this.model].label, busy: this.busy };
  }
}

/** Markups that tell the app when the copy changes, so the PDF pane reloads it. */
class GuiMarkups extends MarkupSession {
  onChange: () => void = () => undefined;

  override async add(req: MarkupRequest): Promise<Markup> {
    const m = await super.add(req);
    this.onChange();
    return m;
  }

  override async remove(which?: number | string): Promise<string> {
    const r = await super.remove(which);
    this.onChange();
    return r;
  }

  override async edit(which: number | string, text: string): Promise<string> {
    const r = await super.edit(which, text);
    this.onChange();
    return r;
  }

  override async move(which: number | string, to: { by?: [number, number]; tip?: [number, number] }): Promise<string> {
    const r = await super.move(which, to);
    this.onChange();
    return r;
  }

  override async undo(): Promise<string> {
    const r = await super.undo();
    this.onChange();
    return r;
  }

  override useSet(name: string): MarkupSet {
    const before = this.outPath();
    const set = super.useSet(name);
    if (this.outPath() !== before) this.onChange();
    return set;
  }

  override async renameSet(name: string): Promise<string> {
    const r = await super.renameSet(name);
    this.onChange();
    return r;
  }

  override async restore(step: number): Promise<string> {
    const r = await super.restore(step);
    this.onChange();
    return r;
  }
}

export interface MarkupsInfo {
  file?: string;
  set?: string;
  sets: MarkupSet[];
  /** The pane shows the original PDF, picked in its version menu. */
  original?: boolean;
  suggested: string[];
  markups: { name: string; kind: string; text: string; describe: string; sheetNumber: string; pageIndex: number; bbox?: BBox; tip?: [number, number] }[];
  history: HistoryEntry[];
  historyNote?: string;
  error?: string;
}

function toolNote(name: string, args: unknown): string {
  const a = (args ?? {}) as Record<string, unknown>;
  const s = (k: string) => (typeof a[k] === "string" ? (a[k]) : "");
  switch (name) {
    case "navigate":
      return `Moving to ${s("command")}`;
    case "read_sheet":
      return `Reading ${s("sheet")}`;
    case "list_sheets":
      return s("filter") ? `Looking for sheets matching "${s("filter")}"` : "Listing sheets";
    case "show_page":
      return "Showing it on the PDF";
    case "add_markup":
      return `Adding a ${s("kind") || "markup"}`;
    case "list_markups":
      return "Checking markups";
    case "use_markup_set":
      return `Switching to the ${s("name")} markups`;
    case "remove_markup":
      return "Removing a markup";
    case "edit_markup":
      return "Editing a markup";
    case "append_note":
      return `Writing to ${s("file") || "notes.md"}`;
    default: {
      const at = name.indexOf("__");
      if (at > 0) {
        const first = Object.values(a).find((v) => typeof v === "string");
        return `Asking ${name.slice(0, at)}: ${name.slice(at + 2).replace(/_/g, " ")}${first ? ` "${String(first).slice(0, 80)}"` : ""}`;
      }
      return s("file") ? `${name.replace(/_/g, " ")} ${s("file")}` : name.replace(/_/g, " ");
    }
  }
}

/** One open drawing set in the app: navigation, the PDF, markups, and chat threads. */
export class GuiSession {
  readonly explorer: Explorer;
  readonly markups: GuiMarkups;
  private locator: PdfLocator;
  private log: string[] = [];
  private pdfPath?: string;
  /** The original PDF was picked in the pane's version menu. */
  private showOriginal = false;
  private pdfVersion = 1;
  private refIndex?: ReturnType<typeof buildRefIndex>;
  private threads = new Map<string, ChatThread>();
  private chats?: ChatStore;
  private seq = 0;
  private defaultModel?: Promise<AssistantName>;

  constructor(
    readonly data: DrawingSet,
    readonly filePath: string,
    private opts: GuiSessionOptions
  ) {
    this.explorer = new Explorer(data, (line = "") => this.log.push(line), { fileName: basename(filePath) });
    this.locator = new PdfLocator(data, filePath, opts.pdf);
    if (opts.chatsDir) this.chats = new ChatStore(opts.chatsDir, filePath);
    this.pdfPath = findSourcePdf(sourcePdfCandidates(filePath, data, opts.pdf));
    this.markups = new GuiMarkups(data, {
      locatePdf: () => ({ path: this.pdfPath, looked: sourcePdfCandidates(filePath, data, opts.pdf) }),
      target: () => this.explorer.viewTarget(),
    });
    this.markups.onChange = () => {
      this.showOriginal = false;
      this.markupsChanged();
    };
  }

  /** The set's PDF as it came, without markups. */
  get sourcePdf(): string | undefined {
    return this.pdfPath;
  }

  get sheets(): Sheet[] {
    return this.data.sheets ?? [];
  }

  async boot(): Promise<BootInfo> {
    const sheets = this.sheets;
    const groups = sheets.length > SHEET_GROUP_THRESHOLD ? groupSheets(sheets) : [];
    const groupOf = new Map<Sheet, number>();
    groups.forEach((g, i) => g.sheets.forEach((s) => groupOf.set(s, i)));
    return {
      file: basename(this.filePath),
      path: this.filePath,
      title: this.explorer.sheetPane().title,
      sheets: sheets.map((s) => ({ n: s.sheetNumber, t: s.title, p: s.pageIndex, ...(groupOf.has(s) ? { g: groupOf.get(s) } : {}) })),
      ...(groups.length > 1 ? { groups: groups.map((g) => ({ prefix: g.prefix, name: g.name ?? "Other", count: g.sheets.length })) } : {}),
      pdf: await this.pdfInfo(),
      state: this.state(),
      mentions: Object.values(ASSISTANTS).map((a) => ({ name: a.name, label: a.label, words: a.mentions })),
      markupKinds: MARKUP_KINDS,
    };
  }

  /** The PDF the pane shows: the copy with markups when there is one, else the source. */
  pdfFile(): string | undefined {
    if (!this.pdfPath) return undefined;
    return (this.showOriginal ? undefined : this.markups.savedCopy()) ?? this.pdfPath;
  }

  async pdfInfo(): Promise<PdfInfo> {
    const file = this.pdfFile();
    if (file) {
      const check = await checkSourcePdf(this.data, file).catch(() => ({ matches: undefined }));
      return {
        available: true,
        name: basename(file),
        version: this.pdfVersion,
        markupSet: this.markups.setName(),
        ...(file !== this.pdfPath ? { savedCopy: true } : {}),
        ...(this.showOriginal ? { original: true } : {}),
        ...(check.matches === false ? { mismatch: true } : {}),
      };
    }
    let choices: string[] = [];
    if (!this.filePath.startsWith("job:")) {
      try {
        choices = await listPdfs(dirname(this.filePath));
      } catch {
        // an unreadable folder just means nothing to pick from
      }
    }
    const missing = this.locator.missingPdfLines();
    return { available: false, version: this.pdfVersion, missing, choices };
  }

  /** Uses another PDF for this set; a bare name is looked up next to the .jsonld. */
  async setPdf(path: string): Promise<PdfInfo> {
    const found = findSourcePdf(sourcePdfCandidates(this.filePath, this.data, path));
    if (!found || !existsSync(found)) throw new Error(`Can't find "${path}".`);
    this.pdfPath = found;
    this.markups.forgetSets();
    this.showOriginal = false;
    this.pdfVersion++;
    return this.pdfInfo();
  }

  private markupsChanged(): void {
    this.opts.emit({ type: "markups" });
    this.pdfChanged();
  }

  private pdfChanged(): void {
    this.pdfVersion++;
    this.opts.emit({ type: "pdf" });
  }

  /** Runs navigation commands ("3", "up", "back", "r1", "A101", …) in order. */
  command(commands: string[]): GuiState {
    return this.move(() => {
      for (const c of commands) this.explorer.handle(c);
    });
  }

  openSheet(sheetNumber: string): GuiState {
    const sheet = this.sheets.find((s) => s.sheetNumber === sheetNumber);
    if (!sheet) return { ...this.state(), message: `No sheet "${sheetNumber}".` };
    return this.move(() => this.explorer.openSheetFromAnywhere(sheet));
  }

  openId(id: string): GuiState {
    return this.move(() => {
      if (!this.explorer.openById(id)) this.log.push(`Nothing with id ${id} in this file.`);
    });
  }

  private move(fn: () => void): GuiState {
    const before = this.explorer.view;
    this.log = [];
    fn();
    const lines = this.log.map((l) => l.trim()).filter(Boolean);
    this.log = [];
    let message: string | undefined;
    if (this.explorer.view !== before) {
      this.seq++;
      message = lines.find((l) => l.startsWith("Jumped to"))?.replace(/ "back" returns\.$/, " Press ← to come back.");
    } else {
      message = lines[0];
    }
    return { ...this.state(), ...(message ? { message } : {}) };
  }

  /** "/" in the sheet list: the sheet numbers that match, best first. */
  find(query: string): string[] {
    return findSheetRows(this.explorer.allSheetRows(), query).map((r) => r.label);
  }

  /** A sheet's contents without opening it, for moving through the sheet list. */
  preview(sheetNumber: string): GuiState | undefined {
    const sheet = this.sheets.find((s) => s.sheetNumber === sheetNumber);
    if (!sheet) return undefined;
    const model = this.explorer.screenModel(sheet);
    return {
      ...this.fromModel(model),
      location: sheet.sheetNumber,
      kind: "preview",
      canGoBack: this.explorer.canGoBack,
      details: this.explorer.showingDetails,
      crumbs: [],
      sections: this.decorate(model.sections, { kind: "sheet", sheet }),
      sheet: { sheetNumber: sheet.sheetNumber, title: sheet.title, pageIndex: sheet.pageIndex },
      target: { pageIndex: sheet.pageIndex, label: `sheet ${sheet.sheetNumber}` },
      seq: this.seq,
    };
  }

  state(): GuiState {
    const e = this.explorer;
    const v = e.view;
    const model = e.screenModel();
    const target = e.viewTarget();
    const state: GuiState = {
      ...this.fromModel(model),
      location: e.location(),
      kind: v.kind,
      canGoBack: e.canGoBack,
      details: e.showingDetails,
      crumbs: this.crumbs(),
      sections: this.decorate(model.sections, v),
      seq: this.seq,
    };
    if (!("error" in target)) {
      const t: ViewTarget = target;
      state.sheet = { sheetNumber: t.sheet.sheetNumber, title: t.sheet.title, pageIndex: t.sheet.pageIndex };
      state.target = { pageIndex: t.sheet.pageIndex, label: t.label, ...(t.bbox ? { bbox: t.bbox } : {}), ...(t.id ? { id: t.id } : {}) };
    }
    if (v.kind === "item") {
      const fields = Object.entries(v.item.data).filter(([k]) => k !== "label").map(([k, value]): [string, string] => [fieldName(k), plainValue(value)]);
      if (e.showingDetails) {
        fields.push(["Id", v.item["@id"]], ["Type", v.item.itemType]);
        if (v.item.bbox) fields.push(["Bbox", `[${v.item.bbox.join(", ")}]`]);
      }
      state.fields = fields;
      state.body = fields.length ? undefined : ["Nothing else was read for this item."];
    } else if (v.kind === "entry" && v.entry.kind === "table") {
      state.table = parseTable(v.entry.value.content);
      state.body = e.showingDetails ? [`id    ${v.entry.value["@id"]}`] : undefined;
      state.copy = { what: "table", text: formatDelimited(state.table, "\t") };
    } else if (v.kind === "entry" && v.entry.kind === "note") {
      state.copy = { what: "note", text: v.entry.value.content };
    }
    return state;
  }

  private fromModel(m: ScreenModel): Pick<GuiState, "title" | "subtitle" | "body"> {
    return { title: m.title, subtitle: m.subtitle, ...(m.body ? { body: m.body } : {}) };
  }

  /** The path to here, each part a way back up to it. */
  private crumbs(): Crumb[] {
    const v = this.explorer.view;
    if (v.kind === "sheets") return [];
    const parts = v.kind === "group" ? [] : this.explorer.location().split(" › ");
    const crumbs: Crumb[] = [{ label: "Sheets", commands: ["top"] }];
    parts.forEach((label, i) => crumbs.push({ label, commands: Array<string>(parts.length - 1 - i).fill("up") }));
    return crumbs;
  }

  /** Adds where each row is on the page, so moving through a list can outline it on the PDF. */
  private decorate(sections: ScreenModel["sections"], v: Explorer["view"]): GuiSection[] {
    const boxFor = this.rowBoxes(v);
    return sections.map((s) => ({
      ...(s.heading ? { heading: s.heading } : {}),
      ...(s.note ? { note: s.note } : {}),
      rows: s.rows.map((r) => {
        const box = boxFor(r.command);
        return { label: r.label, ...(r.note ? { note: r.note } : {}), command: r.command, ...(box ? { box } : {}) };
      }),
    }));
  }

  private rowBoxes(v: Explorer["view"]): (command: string) => PageBox | undefined {
    const at = (bbox: BBox | undefined, pageIndex: number, id?: string, kind?: string): PageBox | undefined =>
      bbox ? { bbox, pageIndex, ...(id ? { id } : {}), ...(kind ? { kind } : {}) } : undefined;
    const byNumber = (command: string) => (/^\d+$/.test(command) ? Number(command) - 1 : -1);
    const refs = (ids: string[]) => (command: string) => {
      const m = /^r(\d+)$/.exec(command);
      const id = m ? ids[Number(m[1]) - 1] : undefined;
      if (!id) return undefined;
      this.refIndex ??= buildRefIndex(this.data);
      const t = this.refIndex.get(id);
      if (!t) return undefined;
      const thing = t.item ?? t.layer ?? t.drawing ?? t.entry?.value;
      const bbox = thing && "bbox" in thing ? thing.bbox : undefined;
      return at(bbox, t.sheet.pageIndex, id, "link");
    };
    switch (v.kind) {
      case "sheet":
      case "entry": {
        const entries = sheetEntries(v.sheet);
        return (c) => {
          const e = entries[byNumber(c)];
          return e ? at(e.value.bbox, v.sheet.pageIndex, e.value["@id"], e.kind) : undefined;
        };
      }
      case "drawing": {
        const layers = v.drawing.layers;
        const linked = refs(v.drawing.references ?? []);
        return (c) => {
          const l = layers[byNumber(c)];
          if (l) return at(l.bbox ?? unionBBox((l.items ?? []).map((i) => i.bbox)), v.sheet.pageIndex, l["@id"], "layer");
          return linked(c);
        };
      }
      case "layer":
      case "item": {
        const items = v.layer.items ?? [];
        const linked = v.kind === "item" ? refs(v.item.references ?? []) : () => undefined;
        return (c) => {
          const it = items[byNumber(c)];
          if (it) return at(it.bbox, v.sheet.pageIndex, it["@id"], it.itemType);
          return linked(c);
        };
      }
      default:
        return () => undefined;
    }
  }

  // ── Markups ──────────────────────────────────────────────

  async markupsInfo(): Promise<MarkupsInfo> {
    const empty = { sets: [], suggested: SUGGESTED_SETS, markups: [], history: [] };
    try {
      const markups = (await this.markups.list()).map(({ name, kind, text, describe, sheetNumber, pageIndex, bbox, tip }) => ({ name, kind, text, describe, sheetNumber, pageIndex, ...(bbox ? { bbox } : {}), ...(tip ? { tip } : {}) }));
      const history = await this.markups.history();
      return {
        ...empty,
        file: basename(this.markups.outPath()),
        set: this.markups.setName(),
        sets: this.markups.sets(),
        ...(this.showOriginal ? { original: true } : {}),
        markups,
        history: history.steps,
        ...(history.note ? { historyNote: history.note } : {}),
      };
    } catch (err) {
      return { ...empty, error: (err as Error).message };
    }
  }

  /**
   * "undo"; "delete" the markup named `markup`, or number `index` (1-based; every markup when both
   * are left out); "edit" one of them to say `text`; "move" one `by` [dx, dy], or a callout's arrow to `tip`; "set" to switch to (or
   * start) the set called `name`; "original" to show the source PDF until a set is picked or a
   * markup changes; "rename" the current set to `name`; "restore" history `step`.
   */
  async markupsAction(action: string, opts: { index?: number; markup?: string; name?: string; step?: number; text?: string; by?: [number, number]; tip?: [number, number] } = {}): Promise<string> {
    switch (action) {
      case "undo":
        return this.markups.undo();
      case "delete":
        return this.markups.remove(opts.markup ?? opts.index);
      case "edit": {
        const which = opts.markup ?? opts.index;
        if (which === undefined) throw new Error("Which markup?");
        return this.markups.edit(which, opts.text ?? "");
      }
      case "move": {
        const which = opts.markup ?? opts.index;
        if (which === undefined) throw new Error("Which markup?");
        return this.markups.move(which, { ...(opts.by ? { by: opts.by } : {}), ...(opts.tip ? { tip: opts.tip } : {}) });
      }
      case "original":
        if (!this.showOriginal) {
          this.showOriginal = true;
          this.markupsChanged();
        }
        return "Showing the original PDF";
      case "set": {
        const wasOriginal = this.showOriginal;
        const before = this.markups.outPath();
        const set = this.markups.useSet(opts.name ?? "");
        if (wasOriginal && this.markups.outPath() === before) this.markups.onChange();
        return set.exists ? `Showing ${set.name}` : `Started ${set.name}. Markups you add now go to ${set.file}`;
      }
      case "rename":
        return this.markups.renameSet(opts.name ?? "");
      case "restore":
        if (opts.step === undefined) throw new Error("Which step?");
        return this.markups.restore(opts.step);
      default:
        throw new Error(`Unknown markups action "${action}"`);
    }
  }

  async addMarkup(req: MarkupRequest): Promise<string> {
    const m = await this.markups.add(req);
    return `Added ${this.markups.describe(m)}`;
  }

  // ── Chat threads ─────────────────────────────────────────

  private makeBridge(thread: () => ChatThread): ChatBridge {
    const emitEntry = (entry: ChatEntry) => this.opts.emit({ type: "chat", thread: thread().id, op: "entry", entry });
    const out: AssistantOutput = {
      write: (text) => {
        const t = thread();
        const last = t.entries.at(-1);
        if (last?.role === "assistant" && last.text.length < MAX_ENTRY_CHARS) last.text += text;
        else t.add({ role: "assistant", text });
        this.opts.emit({ type: "chat", thread: t.id, op: "delta", text });
      },
      print: (line = "") => {
        const text = line.trim();
        if (!text) return;
        const entry: ChatEntry = { role: "status", text };
        thread().add(entry);
        emitEntry(entry);
      },
      confirm: (q) => this.opts.confirm(q.replace(/\s*\[y\/N\]\s*$/i, ""), thread().id),
    };
    const hooks: BridgeHooks = {
      view: {
        context: () => thread().comparing?.context() ?? this.screenContext(thread().screen),
        navigate: (command) => {
          const { comparing } = thread();
          if (comparing) return comparing.navigate(command);
          const result = this.explorer.navigate(command);
          this.seq++;
          this.opts.emit({ type: "state" });
          return result;
        },
        compared: (side) => thread().comparing?.data(side === "A" ? "a" : "b"),
      },
      markups: this.assistantMarkups(() => thread().comparing?.markups ?? this.markups),
      onTool: (name, args) => {
        const entry: ChatEntry = { role: "tool", text: toolNote(name, args) };
        thread().add(entry);
        emitEntry(entry);
      },
      showPage: () => Promise.resolve(thread().comparing?.showSelected() ?? this.showPage()),
    };
    // Bound lazily: the probes that only ask what's set up have no thread.
    const conversation: ConversationLog = {
      messages: (name) => thread().conversation.messages(name),
      save: (name, message) => thread().conversation.save(name, message),
    };
    if (this.opts.bridge) return this.opts.bridge(out, { ...hooks, conversation });
    return new AssistantBridge({
      data: this.data,
      filePath: this.filePath,
      out,
      ...hooks,
      conversation,
      serverTools: this.opts.serverTools,
    });
  }

  /** The markups of what's on screen: the open set's, or B's while comparing. */
  private assistantMarkups(on: () => AssistantMarkups): AssistantMarkups {
    return {
      add: (req) => on().add(req),
      useSet: (name) => on().useSet(name),
      describe: (m) => on().describe(m),
      lines: () => on().lines(),
      remove: (n) => on().remove(n),
      edit: (n, text) => on().edit(n, text),
      outPath: () => on().outPath(),
    };
  }

  /** The open place, plus what the PDF pane shows of it. */
  private async screenContext(screen: Screen): Promise<Record<string, unknown>> {
    const context = this.explorer.context();
    const target = this.explorer.viewTarget();
    const sheet = this.sheets.find((s) => s.pageIndex === screen.page);
    const file = this.pdfFile();
    const pageMarkups = sheet && file && file !== this.pdfPath ? (await this.markups.list()).filter((m) => m.pageIndex === sheet.pageIndex) : [];
    const onScreen = {
      ...(sheet && file ? { pdf: basename(file), sheet: `${sheet.sheetNumber} ${sheet.title}` } : {}),
      ...(screen.visible ? { zoomedInOn: screen.visible } : {}),
      ...(screen.row ? { pickedRow: screen.row } : {}),
      ...(pageMarkups.length ? { markups: pageMarkups.map((m) => ({ kind: m.kind, text: m.text, ...(m.bbox ? { bbox: m.bbox } : {}) })) } : {}),
    };
    const previewed = sheet && ("error" in target || target.sheet !== sheet) ? { previewedSheet: sheet } : {};
    return { ...(Object.keys(onScreen).length ? { onScreen } : {}), ...context, ...previewed };
  }

  private showPage(): string {
    const t = this.explorer.viewTarget();
    if ("error" in t) return t.error;
    if (!this.pdfPath) return this.locator.missingPdfLines().join("\n");
    this.opts.emit({ type: "focus" });
    const what = t.bbox ? `, zoomed to ${t.label} outlined in red` : "";
    return `Showing sheet ${t.sheet.sheetNumber} (PDF page ${t.sheet.pageIndex + 1})${what}, in the PDF pane.`;
  }

  /** The model new threads start with: the first one set up. */
  private firstModel(): Promise<AssistantName> {
    this.defaultModel ??= this.makeBridge(() => {
      throw new Error("not a thread");
    })
      .setUp()
      .then((names) => names[0] ?? "claude");
    return this.defaultModel;
  }

  async assistants(): Promise<{ name: AssistantName; label: string; detail: string }[]> {
    const probe = this.makeBridge(() => {
      throw new Error("not a thread");
    });
    const names = Object.keys(ASSISTANTS) as AssistantName[];
    return Promise.all(names.map(async (name) => ({ name, ...(await probe.describe(name)) }))).then((list) =>
      list.map(({ name, label, detail }) => ({ name, label, detail: detail ?? "" }))
    );
  }

  async newThread(model?: AssistantName): Promise<ThreadInfo> {
    const id = randomUUID();
    const thread = new ChatThread(id, model ?? (await this.firstModel()), (t) => this.makeBridge(() => t), this.chats);
    this.threads.set(id, thread);
    return { ...thread.info(), entries: thread.entries };
  }

  /** This set's saved chats, most recent first. */
  async pastChats(): Promise<PastChat[]> {
    const list = (await this.chats?.list()) ?? [];
    return list.map((c) => ({ ...c, modelLabel: ASSISTANTS[c.model].label, open: this.threads.has(c.id) }));
  }

  /** Opens a saved chat again, with what each model said, so it carries on where it stopped. */
  async resumeThread(id: string): Promise<ThreadInfo> {
    const open = this.threads.get(id);
    if (open) return { ...open.info(), entries: open.entries };
    const saved = await this.chats?.load(id);
    if (!saved) throw new Error("That chat isn't saved anymore.");
    const thread = new ChatThread(id, saved.model, (t) => this.makeBridge(() => t), this.chats, saved);
    this.threads.set(id, thread);
    return { ...thread.info(), entries: thread.entries };
  }

  threadList(): ThreadInfo[] {
    return [...this.threads.values()].map((t) => ({ ...t.info(), entries: t.entries }));
  }

  /** The open chats, starting an empty one when there are none, so the Ask AI panel always has a tab. */
  async openThreads(): Promise<ThreadInfo[]> {
    if (!this.threads.size) await this.newThread();
    return this.threadList();
  }

  /** Closes a chat; closing the last one opens a fresh one with the same model, which it returns. */
  async closeThread(id: string): Promise<ThreadInfo | undefined> {
    const t = this.threads.get(id);
    t?.bridge.active?.abort();
    t?.save();
    this.threads.delete(id);
    if (!this.threads.size) return this.newThread(t?.model);
  }

  stop(id: string): void {
    this.threads.get(id)?.bridge.active?.abort();
  }

  /** Sends a message in a thread, about what's on `screen`; "@gemini" alone switches the thread's model. Resolves when the answer is done. */
  async send(id: string, text: string, screen: Screen = {}): Promise<void> {
    const t = this.threads.get(id);
    if (!t) throw new Error(`No chat ${id}`);
    if (t.busy) throw new Error("Still answering; press Esc to stop it first.");
    const trimmed = text.trim();
    if (!trimmed) return;
    const mention = parseMention(trimmed.startsWith("@") ? trimmed : `@${t.model} ${trimmed}`)!;
    const emitThread = () => this.opts.emit({ type: "chat", thread: t.id, op: "thread", info: t.info() });
    const say = (entry: ChatEntry) => {
      t.add(entry);
      this.opts.emit({ type: "chat", thread: t.id, op: "entry", entry });
    };

    if (mention.assistant) t.setModel(mention.assistant.name);
    if (mention.assistant && !mention.text) {
      const ai = await t.bridge.describe(mention.assistant.name);
      emitThread();
      say({ role: "status", text: ai.detail === "not set up" ? notSetUpMessage(mention.assistant) : `Questions in this chat now go to ${ai.label}${ai.detail ? ` (${ai.detail})` : ""}.` });
      t.save();
      return;
    }

    t.screen = screen;
    t.comparing = screen.compare ? this.opts.comparing?.() : undefined;
    if (t.comparing && screen.compare) t.comparing.screen = screen.compare;
    t.start();
    say({ role: "user", text: trimmed });
    if (t.title === "New chat" && mention.text) this.nameThread(t, mention.text, emitThread);
    t.busy = true;
    emitThread();
    try {
      await t.bridge.run(mention);
    } finally {
      t.busy = false;
      t.save();
      emitThread();
    }
  }

  /** Titles a chat with its first question at once, then with the few words the model suggests, if it does. */
  private nameThread(t: ChatThread, question: string, emitThread: () => void): void {
    const fallback = question.length > 40 ? `${question.slice(0, 39)}…` : question;
    t.setTitle(fallback);
    void t.bridge.title?.(t.model, question).then((title) => {
      if (!title || t.title !== fallback) return;
      t.setTitle(title);
      emitThread();
    });
  }

  /** After the AI settings change: new questions and chats use what's set up now. */
  aiSettingsChanged(): void {
    this.defaultModel = undefined;
    for (const t of this.threads.values()) t.bridge.reload?.();
  }

  /** Stops every answer in progress, e.g. before closing. */
  stopAll(): void {
    for (const t of this.threads.values()) {
      t.bridge.active?.abort();
      t.save();
    }
  }

  /** Waits until every chat line so far is on disk. */
  async chatsSaved(): Promise<void> {
    await this.chats?.flushed();
  }
}
