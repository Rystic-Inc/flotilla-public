// A coordinator's chat as the page draws it. Opening a long chat sends its whole history at once (thousands of events):
// they are drawn together once a frame, with one scroll, one read of the boats list and one of the coordinators,
// not one of each per event. The page's own chat code (src/ui/index.html) runs here on a small stand-in for the DOM.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

const PAGE = readFileSync(new URL("../src/ui/index.html", import.meta.url), "utf8");
const START = PAGE.indexOf("function frameQueue(");
const CODE = PAGE.slice(START, PAGE.indexOf("const ALLOWED_IMAGE_TYPES", START));

class FakeText {
  data: string;
  appends = 0;
  parent: FakeEl | null = null;
  constructor(data: string) { this.data = data; }
  get textContent() { return this.data; }
  appendData(s: string) { this.data += s; this.appends++; }
}
class FakeEl {
  tag: string;
  children: (FakeEl | FakeText)[] = [];
  parent: FakeEl | null = null;
  className = "";
  dataset: Record<string, string> = {};
  hidden = false;
  disabled = false;
  placeholder = "";
  /** How often its whole text was set, as `textContent +=` does for each piece of a turn's words. */
  textWrites = 0;
  [prop: string]: unknown;
  constructor(tag: string) { this.tag = tag; }
  get childNodes() { return this.children; }
  get textContent(): string { return this.children.map((c) => c.textContent).join(""); }
  set textContent(v: string) { this.textWrites++; this.replaceChildren(...(v ? [v] : [])); }
  append(...nodes: (FakeEl | FakeText | string)[]) {
    for (const n of nodes) {
      const node = typeof n === "string" ? new FakeText(n) : n;
      node.parent?.children.splice(node.parent.children.indexOf(node), 1);
      node.parent = this;
      this.children.push(node);
    }
  }
  appendChild<T extends FakeEl | FakeText>(n: T): T { this.append(n); return n; }
  replaceChildren(...nodes: (FakeEl | FakeText | string)[]) { for (const c of this.children) c.parent = null; this.children = []; this.append(...nodes); }
  remove() { this.parent?.children.splice(this.parent.children.indexOf(this), 1); this.parent = null; }
  setAttribute() {}
  querySelector(sel: string): FakeEl | null {
    assert.equal(sel, "[data-ph]");
    return this.find((e) => Boolean(e.dataset.ph));
  }
  find(pred: (e: FakeEl) => boolean): FakeEl | null {
    for (const c of this.children) if (c instanceof FakeEl) { const hit = pred(c) ? c : c.find(pred); if (hit) return hit; }
    return null;
  }
}
/** The chat pane: each read of its height is a layout of the whole chat, and each scroll is counted. */
class FakeChat extends FakeEl {
  layouts = 0;
  scrolls = 0;
  #top = 0;
  get scrollHeight() { this.layouts++; return 1000 + this.children.length; }
  get clientHeight() { return 500; }
  get scrollTop() { return this.#top; }
  set scrollTop(v: number) { this.scrolls++; this.#top = v; }
}
class FakeSource {
  url: string;
  closed = false;
  onmessage?: (m: { data: string }) => void;
  constructor(url: string) { this.url = url; sources.push(this); }
  close() { this.closed = true; }
}
let sources: FakeSource[] = [];

type Ev = { seq: number; kind: string; [k: string]: unknown };

/** The page's chat with stand-ins for the rest of the page: frames and timers run only when the test says so. */
function chatPage(opts: { showSteps?: boolean } = {}) {
  const chat = new FakeChat("div");
  const ids: Record<string, FakeEl> = { chat, ask: new FakeEl("textarea"), coordBusy: new FakeEl("div"), coordAccount: new FakeEl("select") };
  const calls = { loadBoats: 0, loadCoords: 0, loadChip: 0, loadUsage: 0, renderTabs: 0 };
  const frames = new Map<number, () => void>(), timers = new Map<number, () => void>();
  let handle = 0;
  const coords = [{ id: "c1", busy: false }, { id: "c2", busy: false }];
  const el = (tag: string, cls?: string | null, text?: string) => {
    const e = new FakeEl(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  };
  const errors: unknown[] = [];
  sources = [];
  const ctx: Record<string, any> = {
    $: (id: string) => ids[id] ?? assert.fail(`#${id} has no stand-in`),
    el,
    txt: (text?: string) => el("div", "txt", text),
    who: (text: string) => el("div", "who", text),
    cap: (kind: string) => el("span", `cap ${kind}`),
    plural: (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`,
    document: { createTextNode: (s: string) => new FakeText(s) },
    history: { replaceState() {} },
    remember() {},
    coordOf: (id: string) => coords.find((c) => c.id === id),
    showCoordAccount() {},
    renderBoats() {},
    renderTabs: () => void calls.renderTabs++,
    loadBoats: () => void calls.loadBoats++,
    loadCoords: () => void calls.loadCoords++,
    loadChip: () => void calls.loadChip++,
    loadUsage: () => void calls.loadUsage++,
    reportError: (e: unknown) => void errors.push(e),
    view: "chat",
    current: null,
    showSteps: Boolean(opts.showSteps),
    EventSource: FakeSource,
    requestAnimationFrame: (f: () => void) => (frames.set(++handle, f), handle),
    cancelAnimationFrame: (h: number) => void frames.delete(h),
    setTimeout: (f: () => void) => (timers.set(++handle, f), handle),
    clearTimeout: (h: number) => void timers.delete(h),
  };
  runInNewContext(`${CODE}\nthis.page = { openCoord, chatEvent, renderChat, chatLog: () => chatLog };`, ctx);
  const runAll = (m: Map<number, () => void>) => { const due = [...m.values()]; m.clear(); for (const f of due) f(); };
  return {
    ...(ctx.page as { openCoord(id: string): void; renderChat(): void; chatLog(): Ev[] }),
    ctx, ids, chat, calls, frames, timers, errors,
    /** Sends these events on a chat stream (the open one unless named), one message each, as the server does. */
    send: (events: Ev[], source = sources.at(-1)!) => { for (const e of events) source.onmessage?.({ data: JSON.stringify(e) }); },
    frame: () => runAll(frames),
    timer: () => runAll(timers),
    /** What the chat shows, one string per message. */
    shown: () => chat.children.map((c) => c.textContent),
  };
}

/** A long history: turns of words (each piece in two parts) and steps, opened and closed by busy events, and notes. */
function longHistory(turns: number) {
  const events: Ev[] = [];
  const add = (e: Omit<Ev, "seq">) => events.push({ seq: events.length + 1, ...e } as Ev);
  for (let t = 0; t < turns; t++) {
    add({ kind: "busy", busy: true });
    add({ kind: t % 2 ? "checkin" : "user", text: t % 2 ? `Check-in\nalpha: working ${t}\n\nLook over the boats.` : `Do part ${t}.` });
    for (let k = 0; k < 10; k++) {
      add({ kind: "text", text: `${k ? "" : "\n"}Step ${k} of turn ${t}: ` });
      add({ kind: "text", text: `read b${k}.` });
      add({ kind: "tool", name: t === 3 && k === 9 ? "goal_set" : "fleet_read", input: { boat: `b${k}` } });
    }
    add({ kind: "text", text: "\n\nDone." });
    add({ kind: "done" });
    add({ kind: "busy", busy: false });
    if (t % 10 === 0) add({ kind: "note", text: `Note ${t}` });
  }
  return events;
}

test("a long chat's history is drawn in one go a frame: one layout and scroll, one read of the boats and of the coordinators", () => {
  const p = chatPage();
  p.openCoord("c1");
  assert.equal(sources.length, 1);
  assert.equal(sources[0].url, "/api/coordinators/c1/stream");
  const before = { ...p.calls };
  const history = longHistory(120);
  assert.ok(history.length > 4000);
  p.send(history);

  // While the messages come in nothing is drawn, scrolled or asked for: one frame (and its timer) waits.
  assert.equal(p.chat.children.length, 1);
  assert.equal((p.chat.children[0] as FakeEl).dataset.ph, "1");
  assert.equal(p.chat.layouts + p.chat.scrolls, 0);
  assert.deepEqual(p.calls, before);
  assert.equal(p.frames.size, 1);
  assert.equal(p.timers.size, 1);

  p.frame();
  assert.equal(p.timers.size, 0, "the frame came, so its timer was cleared");
  assert.equal(p.chat.layouts, 1);
  assert.equal(p.chat.scrolls, 1);
  assert.equal(p.calls.loadBoats - before.loadBoats, 1);
  assert.equal(p.calls.loadCoords - before.loadCoords, 1);
  // The busy state as the last event left it (idle), shown once, and the usage chip read once.
  assert.equal(p.calls.renderTabs - before.renderTabs, 1);
  assert.equal(p.calls.loadChip - before.loadChip, 1);
  assert.equal(p.calls.loadUsage, 0);
  assert.equal(p.ids.coordBusy.hidden, true);
  assert.equal(p.ctx.coordOf("c1").busy, false);
  assert.deepEqual(p.errors, []);

  // Every event is in the log once, and the chat reads as it did when each event was drawn on its own.
  assert.equal(p.chatLog().length, history.length);
  const shown = p.shown();
  assert.equal(shown.length, 120 * 2 + 12);
  assert.equal(shown[0], "youDo part 0.");
  assert.equal(shown[2], "Note 0");
  assert.equal(shown[3], "check-inalpha: working 1");
  const turnWords = (t: number) => `${Array.from({ length: 10 }, (_, k) => `Step ${k} of turn ${t}: read b${k}.`).join("\n\n")}\n\nDone.`;
  const steps = Array.from({ length: 10 }, (_, k) => `→ fleet_read {"boat":"b${k}"}`).join("");
  assert.equal(shown[1], `${turnWords(0)}Read 10 boats${steps}`);
  assert.equal(shown.at(-1), `${turnWords(119)}Read 10 boats${steps}`);

  // Each run of words is one text node grown piece by piece, never set again whole.
  const words = p.chat.find((e) => e.className === "words")!;
  const spans = words.children.filter((c): c is FakeEl => c instanceof FakeEl);
  assert.equal(spans.length, 11);
  for (const span of spans) {
    assert.equal(span.textWrites, 0);
    assert.equal(span.children.length, 1);
  }
  assert.deepEqual(spans.map((s) => (s.children[0] as FakeText).appends), [2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 1]);

  // An event already drawn is not drawn again; a new one waits for the next frame.
  p.send(history.slice(-5));
  assert.equal(p.frames.size, 0);
  p.send([{ seq: history.length + 1, kind: "busy", busy: true }]);
  p.frame();
  assert.equal(p.chatLog().length, history.length + 1);
  assert.equal(p.ids.coordBusy.hidden, false);
  assert.equal(p.calls.loadBoats - before.loadBoats, 1, "a turn starting asks nothing of the boats list");
});

test("in Show steps the words grow in place too, and turning it off redraws what was drawn: what still waits comes after", () => {
  const p = chatPage({ showSteps: true });
  p.openCoord("c1");
  p.send([
    { seq: 1, kind: "busy", busy: true },
    { seq: 2, kind: "text", text: "Hello" },
    { seq: 3, kind: "text", text: ", world" },
    { seq: 4, kind: "tool", name: "fleet_list", input: {} },
  ]);
  p.frame();
  assert.deepEqual(p.shown(), ["Hello, world→ fleet_list {}"]);
  const span = (p.chat.children[0] as FakeEl).children[0] as FakeEl;
  assert.equal(span.textWrites, 0);
  assert.equal((span.children[0] as FakeText).appends, 2);

  // Two more come, and Show steps is turned off before their frame.
  p.send([{ seq: 5, kind: "text", text: "Again." }, { seq: 6, kind: "busy", busy: false }]);
  p.ctx.showSteps = false;
  p.renderChat();
  assert.deepEqual(p.shown(), ["Hello, worldChecked the fleet→ fleet_list {}"]);
  p.frame();
  assert.deepEqual(p.shown(), ["Hello, world\n\nAgain.Checked the fleet→ fleet_list {}"]);
  assert.deepEqual(Array.from(p.chatLog(), (e) => e.seq), [1, 2, 3, 4, 5, 6]);
});

test("what a closed stream left queued is dropped: another coordinator opened, or the last one closed, before the frame", () => {
  const p = chatPage();
  p.openCoord("c1");
  const first = sources[0];
  p.send([{ seq: 1, kind: "user", text: "For c1" }, { seq: 2, kind: "tool", name: "fleet_list", input: {} }, { seq: 3, kind: "note", text: "c1 note" }]);
  p.openCoord("c2");
  assert.equal(first.closed, true);
  const second = sources[1];
  assert.equal(second.url, "/api/coordinators/c2/stream");
  // A message still coming on the closed stream is ignored, and the new chat counts again from seq 1.
  p.send([{ seq: 4, kind: "user", text: "Late for c1" }], first);
  p.send([{ seq: 1, kind: "user", text: "For c2" }], second);
  const before = { ...p.calls };
  p.frame();
  assert.deepEqual(p.shown(), ["youFor c2"]);
  assert.deepEqual(Array.from(p.chatLog(), (e) => e.text), ["For c2"]);
  assert.deepEqual(p.calls, before, "nothing c1's events asked for is done");

  // The last coordinator closed (loadCoords closes the stream and opens none) while an event waited.
  p.send([{ seq: 2, kind: "note", text: "Queued" }], second);
  runInNewContext("chatSource?.close(); chatSource = null;", p.ctx);
  p.frame();
  assert.deepEqual(p.shown(), ["youFor c2"]);
  assert.equal(p.chatLog().length, 1);
  assert.deepEqual(p.calls, before);
});

test("a hidden tab draws no frames: the timer draws the queue, and the frame cancelled with it does not draw it again", () => {
  const p = chatPage();
  p.openCoord("c1");
  p.send([{ seq: 1, kind: "user", text: "Hi" }, { seq: 2, kind: "busy", busy: true }]);
  assert.equal(p.frames.size, 1);
  p.timer();
  assert.equal(p.frames.size, 0, "the timer cancelled the frame");
  assert.deepEqual(p.shown(), ["youHi"]);
  assert.equal(p.chat.scrolls, 1);
  // The next event waits for a frame and a timer of its own.
  p.send([{ seq: 3, kind: "text", text: "Working." }]);
  assert.equal(p.frames.size, 1);
  assert.equal(p.timers.size, 1);
  p.frame();
  assert.deepEqual(p.shown(), ["youHi", "Working."]);
  assert.equal(p.chat.scrolls, 2);
});

test("an event the chat cannot draw costs only itself, not the rest of its frame", () => {
  const p = chatPage();
  p.openCoord("c1");
  p.send([{ seq: 1, kind: "checkin" }, { seq: 2, kind: "user", text: "After it" }]);
  p.frame();
  assert.equal(p.errors.length, 1);
  assert.deepEqual(p.shown(), ["youAfter it"]);
  assert.equal(p.chat.scrolls, 1);
});

test("the chat stream's handler only queues: drawing, scrolling and reading the page again are left to the frame", () => {
  const start = CODE.indexOf("function chatEvent(");
  const chatEvent = CODE.slice(start, CODE.indexOf("\n}\n", start));
  assert.match(chatEvent, /chatQueue\.push\(/);
  assert.doesNotMatch(chatEvent, /scrollTop|appendChatEvent|loadBoats|loadCoords|renderTabs|showBusy/);
  assert.match(CODE, /requestAnimationFrame\(run\)/);
  assert.doesNotMatch(CODE, /textContent \+=/);
});
