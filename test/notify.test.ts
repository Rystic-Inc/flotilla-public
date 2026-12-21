import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CheckIns, Outage, glanceFleet, glanceOf, type Glance } from "../src/checkin.ts";
import { defaultConfig } from "../src/config.ts";
import { CoordinatorStore } from "../src/coordinator.ts";
import { NOTIFY_LIMIT, Notifier, SLACK_MANIFEST, notifierFor, notifyFooter, notifyTool, slackCreateAppUrl, slackSender, slackWhoIs } from "../src/notify.ts";
import { serveUi } from "../src/ui/server.ts";
import { WorkStore } from "../src/work.ts";
import { normalizeEvent, type AgentEvent } from "../src/boat.ts";
import type { BoatInfo, Fleet } from "../src/fleet.ts";
import { waitAny } from "../src/tools.ts";

/** Slack's Web API and a webhook, recording what was posted. */
function fakeSlack(opts: { lookup?: Record<string, string> } = {}) {
  const posts: { url: string; auth: string | null; body: any }[] = [];
  const fetchImpl = (async (url: string | URL, init: RequestInit = {}) => {
    const u = new URL(String(url));
    const auth = new Headers(init.headers).get("authorization");
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    posts.push({ url: u.origin + u.pathname, auth, body });
    const json = (d: unknown) => new Response(JSON.stringify(d));
    if (u.hostname === "hooks.slack.com") return new Response("ok");
    if (auth !== "Bearer xoxb-good") return json({ ok: false, error: "invalid_auth" });
    if (u.pathname === "/api/chat.postMessage") return json({ ok: true, ts: "1" });
    if (u.pathname === "/api/auth.test") return json({ ok: true, team: "Acme" });
    if (u.pathname === "/api/users.lookupByEmail") {
      const id = opts.lookup?.[u.searchParams.get("email") ?? ""];
      return json(id ? { ok: true, user: { id, name: "alex", real_name: "Alex M" } } : { ok: false, error: "users_not_found" });
    }
    return json({ ok: false, error: "unknown_method" });
  }) as typeof fetch;
  return { posts, fetchImpl };
}

const env = () => ({ TOK: "xoxb-good", HOOK: "https://hooks.slack.com/services/T/B/x" });

test("a bot token sends the person a direct message; a webhook posts where it was made", async () => {
  const s = fakeSlack();
  await slackSender({ botToken: { fromEnv: "TOK" }, user: "U1" }, env, s.fetchImpl)("hello");
  await slackSender({ webhookUrl: { fromEnv: "HOOK" } }, env, s.fetchImpl)("hi");
  assert.deepEqual(s.posts[0], { url: "https://slack.com/api/chat.postMessage", auth: "Bearer xoxb-good", body: { channel: "U1", text: "hello", unfurl_links: false, unfurl_media: false } });
  assert.deepEqual(s.posts[1].body, { text: "hi" });
  assert.equal(s.posts[1].url, "https://hooks.slack.com/services/T/B/x");
});

test("Slack's refusal is the error, with the scope an app lacks", async () => {
  const s = fakeSlack();
  await assert.rejects(slackSender({ botToken: { fromEnv: "BAD" }, user: "U1" }, () => ({ BAD: "xoxb-bad" }), s.fetchImpl)("x"), /chat\.postMessage: invalid_auth/);
  await assert.rejects(slackSender({ botToken: { fromEnv: "TOK" } }, env, s.fetchImpl)("x"), /no user or channel/);
});

test("the notifier marks its messages, drops a repeat and caps a burst", async () => {
  const got: string[] = [];
  let now = 0;
  const n = new Notifier(async (t) => void got.push(t), () => now);
  n.footer = notifyFooter("http://127.0.0.1:4517");
  assert.deepEqual(await n.send("api-cache needs a merge approval"), { sent: true });
  assert.match(got[0], /^:rotating_light: \*Flotilla needs you\*\napi-cache needs a merge approval\nWork tree: http:\/\/127\.0\.0\.1:4517\/tree · Board: http:\/\/127\.0\.0\.1:4517$/);
  assert.equal((await n.send("  api-cache needs a  merge approval ")).sent, false);
  for (let i = 1; i < NOTIFY_LIMIT; i++) assert.equal((await n.send(`news ${i}`)).sent, true);
  const capped = await n.send("one too many");
  assert.equal(capped.sent, false);
  assert.match((capped as { why: string }).why, /tell the person in your reply/);
  now += 61 * 60_000;
  assert.equal((await n.send("api-cache needs a merge approval")).sent, true);
});

test("notify_person is the coordinator's tool for it, and there is none without Slack", async () => {
  assert.equal(notifierFor({ envFiles: [] }), undefined);
  assert.equal(notifierFor({ envFiles: [], slack: { user: "U1" } }), undefined);
  const s = fakeSlack();
  process.env.FLOTILLA_TEST_TOK = "xoxb-good";
  const n = notifierFor({ envFiles: [], slack: { botToken: { fromEnv: "FLOTILLA_TEST_TOK" }, user: "U9" } }, s.fetchImpl)!;
  const t = notifyTool(n);
  assert.equal(t.name, "notify_person");
  assert.deepEqual(await t.run({} as Fleet, { text: "pr-101 wants a sign-in" }), { sent: "to the person on Slack" });
  assert.equal(s.posts[0].body.channel, "U9");
  assert.deepEqual(await t.run({} as Fleet, { text: "pr-101 wants a sign-in" }), { sent: false, why: "the same message was sent within the hour" });
  delete process.env.FLOTILLA_TEST_TOK;
});

test("setup finds the person by email, and the app it asks for can send them direct messages", async () => {
  const s = fakeSlack({ lookup: { "alex@acme.dev": "U42" } });
  assert.deepEqual(await slackWhoIs("xoxb-good", "alex@acme.dev", s.fetchImpl), { user: "U42", name: "Alex M", team: "Acme" });
  await assert.rejects(slackWhoIs("xoxb-good", "nobody@acme.dev", s.fetchImpl), /no one in Acme has the email nobody@acme\.dev/);
  assert.deepEqual(SLACK_MANIFEST.oauth_config.scopes.bot.sort(), ["chat:write", "im:write", "users:read", "users:read.email"]);
  const url = new URL(slackCreateAppUrl());
  assert.equal(url.searchParams.get("new_app"), "1");
  assert.deepEqual(JSON.parse(url.searchParams.get("manifest_json")!), SLACK_MANIFEST);
});

const ev = {
  prompt: (id: string, text = "go", error?: string): AgentEvent => ({ kind: "prompt", id, at: 0, text, ...(error ? { error } : {}) }),
  response: (id: string, text = "", tools: { name: string; input: unknown; result?: string }[] = []): AgentEvent => ({ kind: "response", id, at: 0, text, tools }),
  done: (status = "completed"): AgentEvent => ({ kind: "done", status }),
  error: (message: string): AgentEvent => ({ kind: "error", message }),
};

test("a glance tells a working boat from an idle one and a failed turn", () => {
  assert.deepEqual(glanceOf("a", [ev.prompt("1"), ev.response("2")]), { name: "a", events: 2, working: true, failed: false, status: "working" });
  assert.deepEqual(glanceOf("b", [ev.prompt("1"), ev.done()]), { name: "b", events: 2, working: false, failed: false, status: "done" });
  assert.deepEqual(glanceOf("c", [ev.prompt("1"), ev.done("failed")]), { name: "c", events: 2, working: false, failed: true, status: "failed" });
  assert.deepEqual(glanceOf("d", []), { name: "d", events: 0, working: false, failed: false });
});

test("a glance extracts plain-language status, reason, PR links, created files and passing tests", () => {
  // Done with PR links in both response and tool output, created files, and tests that failed then passed.
  const done = glanceOf("fix-tests", [
    ev.prompt("p1", "Fix parser tests"),
    ev.response("r1", "", [
      { name: "Write", input: { file_path: "test/edge.test.ts" }, result: "ok" },
      { name: "Write", input: { file_path: "docs/notes.md" }, result: "ok" },
      { name: "Write", input: { file_path: "test/edge.test.ts" }, result: "ok" },
      { name: "Bash", input: { command: "npm test" }, result: "ℹ pass 21\nℹ fail 3" },
      { name: "Bash", input: { command: "npm test" }, result: "ℹ pass 24\nℹ fail 0" },
      { name: "Bash", input: { command: "gh pr create" }, result: "Created https://github.com/Rystic-Inc/flotilla/pull/41" },
    ]),
    ev.response("r2", "Fixed CRLF parsing and opened https://github.com/Rystic-Inc/flotilla/pull/41.", []),
    ev.done(),
  ]);
  assert.equal(done.status, "done");
  assert.equal(done.reason, "Fixed CRLF parsing and opened PR #41.");
  assert.deepEqual(done.prs, [{ url: "https://github.com/Rystic-Inc/flotilla/pull/41", label: "PR #41" }]);
  assert.equal(done.filesCreated, 2);
  assert.equal(done.testsPassed, true);

  // Tests that passed then later failed are not reported as passing.
  const regressed = glanceOf("reg", [
    ev.prompt("p1"),
    ev.response("r1", "Still failing on edge case.", [
      { name: "Bash", input: { command: "npm test" }, result: "ℹ pass 10\nℹ fail 0" },
      { name: "Bash", input: { command: "npm test" }, result: "ℹ pass 9\nℹ fail 1" },
    ]),
    ev.done(),
  ]);
  assert.equal(regressed.testsPassed, undefined);

  // Needs you when the agent asks a question or waits for approval (ignoring URL query strings).
  const asks = glanceOf("docs", [
    ev.prompt("p1"),
    ev.response("r1", "Opened https://github.com/Rystic-Inc/flotilla/pull/42. Waiting for your approval to merge its pull request — should I merge it?"),
    ev.done(),
  ]);
  assert.equal(asks.status, "needs_you");
  assert.equal(asks.reason, "Waiting for your approval to merge its pull request — should I merge it?");
  assert.equal(asks.prs, undefined, "prose alone cannot prove who opened a PR");

  // A URL query string alone does not trigger Needs you.
  const urlOnly = glanceOf("link", [ev.prompt("p1"), ev.response("r1", "Checked https://example.com/docs?v=1 and finished."), ev.done()]);
  assert.equal(urlOnly.status, "done");

  // Needs you when the coordinator called notify_person about this boat, even while working.
  const notified = glanceOf("auth", [ev.prompt("p1"), ev.response("r1", "Need your 2FA code to continue.")], { notified: true });
  assert.equal(notified.status, "needs_you");
  assert.equal(notified.reason, "Need your 2FA code to continue.");

  // Failed turns pull the error message as the reason.
  const failed = glanceOf("img", [ev.prompt("p1"), ev.error("Snapshot builder timed out after 300s")]);
  assert.equal(failed.status, "failed");
  assert.equal(failed.reason, "Snapshot builder timed out after 300s");
});

test("PR badges distinguish creation results from searches, views, comments and URLs echoed in the command", () => {
  const url = (n: number) => "https://github.com/o/r/pull/" + n;
  const shell = (command: string, content: string, error = false) => ({
    name: "Bash", input: { command }, result: JSON.stringify({ command, content, error, pending: false }),
  });
  const g = glanceOf("worker", [ev.prompt("p"), ev.response("r", "Checked " + url(1), [
    shell("gh pr list --json url", JSON.stringify(Array.from({ length: 17 }, (_, i) => ({ url: url(i + 1) })))),
    shell("gh pr view 18 --json url", JSON.stringify({ url: url(18) })),
    shell("gh api repos/o/r/issues/19/comments -f body=done", url(19) + "#issuecomment-123"),
    shell("gh api repos/o/r/pulls/20", url(20)),
    shell("gh pr create", "Already exists\n" + url(21), true),
    shell("echo gh pr create", url(22)),
    shell("gh pr create --dry-run", url(25)),
    shell("gh pr create && gh pr view 26", url(26)),
    shell("gh pr create", url(27) + "\n" + url(28)),
    shell("set -e\ngh pr create --body 'See " + url(23) + "'\ngit status", url(30) + "\nclean"),
    shell("gh api repos/o/r/pulls -X POST -f title=fix --jq '[.number,.html_url,.state]'", '[31,"' + url(31) + '","open"]'),
    { name: "exec_command", input: { cmd: "gh pr create --draft" }, result: url(30) },
    { name: "Bash", input: "gh api --method POST /repos/o/r/pulls", result: JSON.stringify({ html_url: url(32), body: url(24) }) },
    { name: "mcp__github__create_pull_request", input: {}, result: JSON.stringify({ html_url: "https://github.com/o/other/pull/32" }) },
  ])]);
  assert.deepEqual(g.prs, [
    { url: url(30), label: "PR #30" }, { url: url(31), label: "PR #31" },
    { url: url(32), label: "r#32" }, { url: "https://github.com/o/other/pull/32", label: "other#32" },
  ]);
});

test("/api/boats includes each boat's glance and marks boats mentioned in notify_person as needs_you", async () => {
  const dir = mkdtempSync(join(tmpdir(), "flotilla-glance-"));
  const store = new CoordinatorStore(dir);
  store.save({
    info: { id: "c1", name: "Release", named: true, createdAt: 1 },
    memory: {},
    log: [
      { seq: 1, kind: "user", text: "Check boats" },
      { seq: 2, kind: "tool", name: "notify_person", input: { text: "alpha needs your approval to merge PR #7" } },
    ],
  });
  const work = new WorkStore(join(dir, "work.json"));
  const [item] = work.add([{ title: "Release", coordinator: "c1" }]);
  const repo = "Rystic-Inc/flotilla";
  work.update(item.id, {
    prs: [7, 8, 9].map((number) => ({ repo, number, state: "open", branch: "topic", head: "sha" + number, url: "https://github.com/" + repo + "/pull/" + number })),
    boatBranches: [
      { repo, boat: "alpha", sandboxId: "1", branch: "topic", heads: ["sha7"] },
      { repo, boat: "alpha", sandboxId: "old", branch: "topic", heads: ["sha8"] },
      { repo, boat: "beta", sandboxId: "2", branch: "different", heads: ["sha9"] },
    ],
  });
  let alphaId = "1";
  const histories: Record<string, AgentEvent[]> = {
    alpha: [ev.prompt("p1"), ev.response("r1", "Read https://github.com/Rystic-Inc/flotilla/pull/8."), ev.done()],
    beta: [ev.prompt("p2"), ev.response("r2", "All checks green.", [{ name: "Bash", input: { command: "npm test" }, result: "ℹ pass 5\nℹ fail 0" }]), ev.done()],
  };
  const fleet = {
    config: defaultConfig(),
    accountProblem: () => undefined,
    catalog: async () => [],
    list: async () => [
      { id: alphaId, name: "alpha", state: "idle", harness: "claude", accounts: [], coordinator: "c1", item: item.id },
      { id: "2", name: "beta", state: "idle", harness: "claude", accounts: [], coordinator: "c1", item: item.id },
    ],
    history: async (name: string) => histories[name] ?? [],
  } as unknown as Fleet;
  const ui = await serveUi(fleet, { port: 0, saveConfig: () => {}, coordinators: dir, work });
  try {
    const list = (await (await fetch(`${ui.url}/api/boats`)).json()) as any[];
    const alpha = list.find((b) => b.name === "alpha");
    const beta = list.find((b) => b.name === "beta");
    assert.equal(alpha.glance.status, "needs_you");
    assert.deepEqual(alpha.glance.prs, [{ url: "https://github.com/Rystic-Inc/flotilla/pull/7", label: "PR #7" }]);
    assert.equal(beta.glance.status, "done");
    assert.equal(beta.glance.prs, undefined);
    assert.equal(beta.glance.testsPassed, true);
    assert.equal(alpha.glance.prHints, undefined);
    alphaId = "replacement";
    histories.alpha = [ev.response("new", "New boat", [{ name: "Bash", input: "gh pr create", result: "https://github.com/o/r/pull/10" }])];
    const next = (await (await fetch(ui.url + "/api/boats")).json()) as any[];
    assert.deepEqual(next[0].glance.prs, [{ url: "https://github.com/o/r/pull/10", label: "PR #10" }]);
  } finally {
    await ui.close();
  }
});

test("a check-in looks only at boats that moved, finished, or went quiet mid-turn, and none runs when nothing did", () => {
  const c = new CheckIns();
  const min = 60_000;
  const g = (name: string, events: number, working: boolean, failed = false, extra: Partial<Glance> = {}): Glance => ({ name, events, working, failed, ...extra });
  assert.equal(c.plan([], 10, 0), undefined);

  const first = c.plan([g("alpha", 4, true), g("beta", 2, false, false, { status: "done", reason: "Opened PR #16 and all tests pass." })], 10, 0)!;
  assert.match(
    first.text,
    /^\[check-in\] The page's 10-minute look at the fleet\. Since the last check-in:\n- alpha: working \(4 new events in all\)\n- beta: finished: Opened PR #16 and all tests pass\. \(2 new events in all\)/,
  );
  assert.match(first.text, /fleet_read/);
  assert.match(first.text, /Do not launch or stop boats/);
  // Not sent, so not remembered: the next look sees the same news.
  assert.ok(c.plan([g("alpha", 4, true), g("beta", 2, false, false, { status: "done", reason: "Opened PR #16 and all tests pass." })], 10, 0));
  first.commit();

  const second = c.plan([g("alpha", 9, false, true, { status: "failed", reason: "Out of memory" }), g("beta", 2, false, false, { status: "done", reason: "Opened PR #16 and all tests pass." })], 10, 0)!;
  assert.match(second.text, /- alpha: failed: Out of memory \(5 new events\)\nNothing new on: beta\./);
  second.commit();
  assert.equal(c.plan([g("alpha", 9, false, true, { status: "failed", reason: "Out of memory" }), g("beta", 2, false, false, { status: "done", reason: "Opened PR #16 and all tests pass." })], 10, 0), undefined);

  const resumed = c.plan([g("alpha", 9, false, false, { status: "done" }), g("beta", 3, true)], 10, 0)!;
  resumed.commit();
  // Quiet is measured in time since the boat last did something, not in looks.
  assert.equal(c.plan([g("alpha", 9, false, false, { status: "done" }), g("beta", 3, true)], 10, 9 * min), undefined);
  const quiet = c.plan([g("alpha", 9, false, false, { status: "done" }), g("beta", 3, true)], 10, 10 * min)!;
  assert.match(quiet.text, /- beta: working, mid-turn with nothing new for 10 minutes; it may be stuck or waiting\nNothing new on: alpha\./);
  quiet.commit();
  // A stall is reported once, not every ten minutes.
  assert.equal(c.plan([g("alpha", 9, false, false, { status: "done" }), g("beta", 3, true)], 10, 20 * min), undefined);
  // A status transition without new events (e.g. working -> stopped or working -> done) is reported once.
  const stopped = c.plan([g("alpha", 9, false, false, { status: "done" }), g("beta", 3, false, false, { status: "stopped" })], 10, 20 * min)!;
  assert.match(stopped.text, /- beta: stopped\nNothing new on: alpha\./);
  stopped.commit();
  assert.equal(c.plan([g("alpha", 9, false, false, { status: "done" }), g("beta", 3, false, false, { status: "stopped" })], 10, 20 * min), undefined);
  // A boat that is gone is forgotten; one that is new is news.
  assert.match(c.plan([g("gamma", 1, true)], 10, 20 * min)!.text, /- gamma: working \(1 new event in all\)/);
});

test("news between check-ins is only what cannot wait: a boat that ended, failed, needs you or went quiet", () => {
  const c = new CheckIns();
  const min = 60_000;
  const g = (name: string, events: number, working: boolean, extra: Partial<Glance> = {}): Glance => ({ name, events, working, failed: false, ...extra });
  const done = g("beta", 5, false, { status: "done", reason: "Opened PR #16." });
  c.plan([g("alpha", 4, true), g("beta", 2, true)], 10, 0)!.commit();
  // Progress alone is not news.
  assert.equal(c.news([g("alpha", 6, true), g("beta", 2, true)], 10, 1 * min), undefined);
  const n = c.news([g("alpha", 7, true), done], 10, 2 * min)!;
  assert.match(n.steerText, /^\[check-in\] News from your boats while you work\. This is the page's timer, not the person\.\n- beta: finished: Opened PR #16\. \(3 new events\)\n\n/);
  assert.doesNotMatch(n.steerText, /alpha/);
  assert.match(n.wakeText, /^\[check-in\] News from your boats\. This is the page's timer, not the person\.\n- beta: finished: Opened PR #16\./);
  assert.match(n.wakeText, /Do not launch or stop boats/);
  // Not sent, so not remembered.
  assert.ok(c.news([g("alpha", 7, true), done], 10, 2 * min));
  n.commit();
  assert.equal(c.news([g("alpha", 7, true), done], 10, 3 * min), undefined);
  // The next full check-in counts alpha's events from where it was last told them, and does not repeat beta.
  const full = c.plan([g("alpha", 7, true), done], 10, 4 * min)!;
  assert.match(full.text, /- alpha: working \(3 new events\)\nNothing new on: beta\./);
  full.commit();
  // Quiet mid-turn for the check-in interval is news, once.
  assert.equal(c.news([g("alpha", 7, true), done], 10, 11 * min), undefined);
  const stalled = c.news([g("alpha", 7, true), done], 10, 12 * min)!;
  assert.match(stalled.steerText, /- alpha: working, mid-turn with nothing new for 10 minutes/);
  stalled.commit();
  assert.equal(c.news([g("alpha", 7, true), done], 10, 30 * min), undefined);
});

test("news needs a boat seen before: a restarted page does not call every finished boat news", () => {
  const c = new CheckIns();
  const g = (name: string, events: number, working: boolean, extra: Partial<Glance> = {}): Glance => ({ name, events, working, failed: false, ...extra });
  assert.equal(c.news([g("old", 9, false, { status: "done", reason: "Merged." })], 10, 0), undefined);
  // A boat first seen working that then ends is news, even before a full check-in has looked at it.
  assert.equal(c.news([g("fresh", 1, true)], 10, 60_000), undefined);
  assert.match(c.news([g("fresh", 4, false, { status: "failed", reason: "Out of memory" })], 10, 120_000)!.steerText, /- fresh: failed: Out of memory/);
  // Fast looks skip boats last seen not working, and look at ones not seen yet.
  assert.deepEqual([c.watching("old"), c.watching("fresh"), c.watching("never")], [false, false, true]);
});

test("a turn end the coordinator saw through a wait is not news again; the boat's next turn is", () => {
  const c = new CheckIns();
  const g = (name: string, events: number, working: boolean, extra: Partial<Glance> = {}): Glance => ({ name, events, working, failed: false, ...extra });
  c.plan([g("alpha", 2, true, { promptId: "p1" })], 10, 0)!.commit();
  c.acknowledge("alpha", "p1");
  const ended = g("alpha", 4, false, { status: "done", reason: "Done.", promptId: "p1" });
  assert.equal(c.news([ended], 10, 60_000), undefined);
  assert.equal(c.plan([ended], 10, 120_000), undefined);
  const next = g("alpha", 7, false, { status: "done", reason: "Done again.", promptId: "p2" });
  assert.match(c.news([next], 10, 180_000)!.steerText, /- alpha: finished: Done again\. \(3 new events\)/);
});

test("an outage is logged when it starts and when it ends, not at every look", () => {
  const lines: string[] = [];
  let t = 0;
  const o = new Outage((l) => lines.push(l), () => t);
  assert.equal(o.ok(), false, "nothing to recover from");
  o.fail(new Error("fetch failed"));
  t = 60_000;
  o.fail(new Error("fetch failed"));
  assert.equal(o.down, true);
  t = 43 * 60_000;
  assert.equal(o.ok(), true, "recovered");
  assert.equal(o.ok(), false);
  assert.equal(o.down, false);
  assert.deepEqual(lines, ["check-in: Boat is unreachable (fetch failed); retrying every 30 seconds", "check-in: Boat is reachable again after 43 minutes"]);
});

/** Boats whose turns a test ends by hand; each turn's prompt id is p-<name>. */
function turnFleet(turns: Record<string, { done: boolean; status?: string; text?: string; coordinator?: string }>) {
  const boats: BoatInfo[] = Object.entries(turns).map(([name, t]) => ({ id: `bx_${name}`, name, state: "running", harness: "claude", accounts: [], coordinator: t.coordinator ?? "me" }));
  const text = (name: string) => turns[name].text ?? `${name} is on it`;
  return {
    list: async () => boats,
    history: async (name: string): Promise<AgentEvent[]> => [
      { kind: "prompt", id: "e1", at: 0, text: "go", taskId: `p-${name}` },
      { kind: "response", id: "e2", at: 1, text: text(name), tools: [] },
      ...(turns[name].done ? [{ kind: "done" as const, status: turns[name].status ?? "finished" }] : []),
    ],
    boat: {
      promptStatus: async (id: string, promptId: string) => {
        const t = turns[id.slice(3)];
        return { promptId, conversationId: "c", status: t.done ? (t.status ?? "finished") : "running", done: t.done };
      },
    },
    lastResponse: async (name: string) => text(name),
    turnError: async () => undefined,
  } as unknown as Fleet;
}

test("fleet_wait_any returns the first of the coordinator's boats to end, and which still work", async () => {
  const turns: Record<string, { done: boolean; status?: string; text?: string; coordinator?: string }> = {
    alpha: { done: false },
    beta: { done: false },
    gamma: { done: true, text: "Opened PR #3" },
    theirs: { done: false, coordinator: "other" },
  };
  const acks: string[] = [];
  setTimeout(() => Object.assign(turns.beta, { done: true, text: "All tests pass" }), 30);
  const r = await waitAny(turnFleet(turns), undefined, { coordinator: "me", timeoutMs: 5000, pollMs: 10, acknowledge: (b, p) => acks.push(`${b}:${p}`) });
  assert.deepEqual(r.ended.map((e) => [e.name, e.status, e.text]), [["beta", "finished", "All tests pass"]]);
  assert.deepEqual(r.still_working, ["alpha"]);
  assert.deepEqual(r.not_running.map((n) => [n.name, n.status]), [["gamma", "done"]]);
  assert.deepEqual(acks.sort(), ["beta:p-beta", "gamma:p-gamma"]);
});

test("fleet_wait_any ends when told to and at its time limit, and says when nothing is running", async () => {
  const f = turnFleet({ alpha: { done: false }, beta: { done: true } });
  const stop = new AbortController();
  setTimeout(() => stop.abort("page"), 20);
  const told = await waitAny(f, ["alpha"], { timeoutMs: 5000, pollMs: 10, signal: stop.signal });
  assert.deepEqual([told.ended, told.still_working], [[], ["alpha"]]);
  assert.match(told.note!, /news from your boats arrived/);
  const late = await waitAny(f, ["alpha"], { timeoutMs: 30, pollMs: 10 });
  assert.match(late.note!, /wait again/);
  const none = await waitAny(f, ["beta"], { timeoutMs: 1000, pollMs: 10 });
  assert.deepEqual([none.ended, none.still_working, none.not_running.map((n) => n.name)], [[], [], ["beta"]]);
  assert.match(none.note!, /None of these boats has a turn running/);
  await assert.rejects(waitAny(f, ["nope"], { timeoutMs: 1000 }), /no boat named nope/);
});

test("turn-end events across claude, codex, pi, and antigravity mark finished boats as done, not working", async () => {
  // 1. Boat's persisted GET /events format (no trailing `done` event — status lives on the `prompt` event),
  //    which is what antigravity (gemini-4-neon) and all harnesses return after finishing.
  const persistedAgy = [
    normalizeEvent({ id: "e1", type: "prompt", taskId: "p1", timestamp: 1, data: { prompt: "Ship #16", status: "finished" } }),
    normalizeEvent({ id: "e2", type: "response", timestamp: 2, data: { content: "", tools: [{ use: { name: "bash", input: { command: "npm test" } }, result: "pass 10 fail 0" }] } }),
    normalizeEvent({ id: "e3", type: "response", timestamp: 3, data: { content: "All tests pass and PR #16 is open.", tools: [] } }),
  ];
  const agyGlance = glanceOf("p106-byok-code", persistedAgy, { state: "running" });
  assert.equal(agyGlance.working, false);
  assert.equal(agyGlance.failed, false);
  assert.equal(agyGlance.status, "done");
  assert.equal(agyGlance.reason, "All tests pass and PR #16 is open.");

  // Check-in reports the finished boat once as "finished: <one-line result>", never as "working", and skips it next time.
  const checkIns = new CheckIns();
  const plan = checkIns.plan([agyGlance], 10)!;
  assert.match(plan.text, /- p106-byok-code: finished: All tests pass and PR #16 is open\. \(3 new events in all\)/);
  assert.doesNotMatch(plan.text, /working/);
  plan.commit();
  assert.equal(checkIns.plan([agyGlance], 10), undefined);

  // Persisted prompt failure followed by a response still reports failed, not working.
  const persistedFail = [
    normalizeEvent({ id: "e1", type: "prompt", taskId: "p2", timestamp: 1, data: { prompt: "Run build", status: "failed", error: "Model quota exceeded" } }),
    normalizeEvent({ id: "e2", type: "response", timestamp: 2, data: { content: "Stopping due to error.", tools: [] } }),
  ];
  const failGlance = glanceOf("broken", persistedFail);
  assert.equal(failGlance.working, false);
  assert.equal(failGlance.failed, true);
  assert.equal(failGlance.status, "failed");
  assert.equal(failGlance.reason, "Model quota exceeded");

  // 2. Harness-specific turn-end raw event types normalized from /events.
  const harnessCases: [string, Record<string, any>, "done" | "failed"][] = [
    ["claude-result", { id: "d1", type: "result", timestamp: 3, data: { subtype: "success" } }, "done"],
    ["claude-result-err", { id: "d2", type: "result", timestamp: 3, data: { is_error: true, error: "rate limit" } }, "failed"],
    ["claude-msg-stop", { id: "d3", type: "message_stop", timestamp: 3, data: {} }, "done"],
    ["codex-turn-completed", { id: "d4", type: "turn.completed", timestamp: 3, data: {} }, "done"],
    ["codex-turn-failed", { id: "d5", type: "turn.failed", timestamp: 3, data: {} }, "failed"],
    ["codex-task-complete", { id: "d6", type: "task_complete", timestamp: 3, data: {} }, "done"],
    ["pi-turn-end", { id: "d7", type: "turn_end", timestamp: 3, data: {} }, "done"],
    ["pi-agent-end", { id: "d8", type: "agent_end", timestamp: 3, data: {} }, "done"],
    ["antigravity-done", { id: "d9", type: "done", timestamp: 3, data: { status: "finished" } }, "done"],
    ["antigravity-completed", { id: "d10", type: "completed", timestamp: 3, data: {} }, "done"],
    ["antigravity-error", { id: "d11", type: "error", timestamp: 3, data: { message: "CLI crashed" } }, "failed"],
  ];
  for (const [label, endRaw, expectedStatus] of harnessCases) {
    const events = [
      normalizeEvent({ id: "p", type: "prompt", taskId: "t1", timestamp: 1, data: { prompt: "work" } }),
      normalizeEvent({ id: "r", type: "response", timestamp: 2, data: { content: "Final report." } }),
      normalizeEvent(endRaw),
    ];
    const g = glanceOf(label, events);
    assert.equal(g.working, false, `${label} should not be working`);
    assert.equal(g.status, expectedStatus, `${label} status`);
  }

  // 3. Stopped / archived sandboxes report "stopped", never "working".
  const stoppedGlance = glanceOf("old", [ev.prompt("p1"), ev.response("r1", "Midway")], { state: "stopped" });
  assert.equal(stoppedGlance.working, false);
  assert.equal(stoppedGlance.status, "stopped");

  // 4. When /events leaves prompt.status non-terminal, glanceFleet consults Boat's promptStatus API.
  const fleet = {
    list: async () => [
      { id: "bx_agy", name: "p106-byok-code", state: "running", harness: "antigravity", accounts: [] },
      { id: "bx_live", name: "still-busy", state: "running", harness: "claude", accounts: [] },
    ],
    history: async (name: string) =>
      name === "p106-byok-code"
        ? [
            normalizeEvent({ id: "e1", type: "prompt", taskId: "p_done", timestamp: 1, data: { prompt: "Ship it", status: "running" } }),
            normalizeEvent({ id: "e2", type: "response", timestamp: 2, data: { content: "Finished and pushed branch." } }),
          ]
        : [
            normalizeEvent({ id: "e1", type: "prompt", taskId: "p_busy", timestamp: 1, data: { prompt: "Keep going", status: "running" } }),
            normalizeEvent({ id: "e2", type: "response", timestamp: 2, data: { content: "Running tests..." } }),
          ],
    boat: {
      promptStatus: async (_id: string, promptId: string) =>
        promptId === "p_done"
          ? { promptId, conversationId: "c1", status: "finished", done: true }
          : { promptId, conversationId: "c2", status: "running", done: false },
    },
  } as unknown as Fleet;
  const glances = await glanceFleet(fleet);
  const finished = glances.find((x) => x.name === "p106-byok-code")!;
  const busy = glances.find((x) => x.name === "still-busy")!;
  assert.equal(finished.working, false);
  assert.equal(finished.status, "done");
  assert.equal(finished.reason, "Finished and pushed branch.");
  assert.equal(busy.working, true);
  assert.equal(busy.status, "working");
});

test("a glance keeps the last message up to 300 characters as latest, beside the short reason", () => {
  const long = "First line of the update.\n\n" + "word ".repeat(100);
  const g = glanceOf("a", [ev.prompt("1"), ev.response("1", long), ev.done()]);
  assert.ok(g.reason!.length <= 111, g.reason);
  assert.ok(g.latest!.startsWith("First line of the update. word word"));
  assert.ok(g.latest!.length > 200 && g.latest!.length <= 301, String(g.latest!.length));
  assert.equal(glanceOf("b", [ev.prompt("1"), ev.response("1", "Short.")]).latest, "Short.");
});
