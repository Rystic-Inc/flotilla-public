// The proof report: one self-contained HTML file per run. The run's raw records are
// embedded as JSON; a small script draws the snapshot replay from them.
import { scrub } from "./env.ts";
import type { RunResult } from "./types.ts";

const esc = (s: unknown) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] as string);
const time = (ms: number | null | undefined) => (ms ? new Date(ms).toISOString().replace("T", " ").slice(0, 19) + "Z" : "–");
const clock = (ms: number | null | undefined) => (ms ? new Date(ms).toISOString().slice(11, 19) + "Z" : "–");
const usd = (n: number | null | undefined) => (n == null ? "unknown" : `$${n.toFixed(n < 1 ? 4 : 2)}`);

/** The one line a run is summed up by: on the ticket, in the report header, on the terminal. */
export function summaryLine(r: Pick<RunResult, "run" | "pass" | "reason" | "mismatches" | "timing" | "readability" | "spend" | "snapshots" | "truth" | "startedAt" | "endedAt" | "commit">): string {
  const lasting = r.mismatches.filter((m) => !m.inGrace).length;
  const late = r.timing.filter((t) => !t.ok).length;
  const right = r.readability.filter((a) => a.ok).length;
  const mins = Math.round((r.endedAt - r.startedAt) / 60000);
  return [
    `${r.run}: ${r.pass ? "PASS" : "FAIL"}`,
    r.pass ? null : `(${r.reason})`,
    `· ${lasting} mismatches over ${r.snapshots.length} snapshots`,
    `· ${r.timing.length - late}/${r.timing.length} events within 60s`,
    `· readability ${right}/${r.readability.length}`,
    `· ${r.truth.length} truth readings`,
    `· ${mins} min`,
    `· spend ${usd(r.spend.totalUsd)}`,
    `· flotilla ${r.commit.slice(0, 7)}`,
  ]
    .filter(Boolean)
    .join(" ");
}

export function renderReport(r: RunResult): string {
  return scrub(renderUnscrubbed(r));
}

function renderUnscrubbed(r: RunResult): string {
  const data = scrub(JSON.stringify(r)).replace(/</g, "\\u003c");
  const lastTruth = r.truth[r.truth.length - 1];
  const prs = new Map<number, { url: string; title: string; state: string; head: string }>();
  for (const t of r.truth) for (const p of t.github.prs) prs.set(p.number, p);
  const boxes = new Map<string, { name: string; state: string; role: string | null }>();
  for (const t of r.truth) for (const s of t.boat.sandboxes) boxes.set(s.id, s);
  const ghErrors = r.truth.filter((t) => t.github.error).length;
  const boatErrors = r.truth.filter((t) => t.boat.error).length;
  const lasting = r.mismatches.filter((m) => !m.inGrace);
  const byMessage = new Map<string, { n: number; first: number; key: string }>();
  for (const m of lasting) {
    const e = byMessage.get(m.message) ?? { n: 0, first: m.at, key: m.key };
    e.n++;
    byMessage.set(m.message, e);
  }

  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Tree check ${esc(r.run)}</title>
<style>
:root { --bg:#fff; --fg:#111; --soft:#666; --line:#ddd; --bad:#c00; --good:#070; --chip:#f4f4f4; }
@media (prefers-color-scheme: dark) { :root:not([data-theme="light"]) { --bg:#111; --fg:#eee; --soft:#999; --line:#333; --bad:#f55; --good:#5c5; --chip:#1c1c1c; } }
:root[data-theme="dark"] { --bg:#111; --fg:#eee; --soft:#999; --line:#333; --bad:#f55; --good:#5c5; --chip:#1c1c1c; }
* { box-sizing: border-box; }
body { margin:0; background:var(--bg); color:var(--fg); font:14px/1.45 system-ui, sans-serif; }
main { max-width:1100px; margin:0 auto; padding:24px 16px 64px; }
h1 { font-size:22px; margin:0 0 4px; } h2 { font-size:16px; margin:32px 0 8px; border-bottom:1px solid var(--line); padding-bottom:4px; }
.sub { color:var(--soft); margin:0 0 12px; }
.summary { font-family:ui-monospace, monospace; padding:10px 12px; border:2px solid var(--line); border-radius:6px; overflow-wrap:anywhere; }
.summary.fail { border-color:var(--bad); } .summary.pass { border-color:var(--good); }
table { border-collapse:collapse; width:100%; } th, td { text-align:left; padding:4px 8px; border-bottom:1px solid var(--line); vertical-align:top; overflow-wrap:anywhere; }
th { color:var(--soft); font-weight:600; font-size:12px; }
.scroll { overflow-x:auto; }
.ok { color:var(--good); } .bad { color:var(--bad); font-weight:600; }
code, pre { font-family:ui-monospace, monospace; font-size:12px; } pre { background:var(--chip); padding:10px; overflow:auto; max-height:420px; border-radius:4px; }
.replay { display:grid; grid-template-columns:1fr 1fr; gap:12px; }
@media (max-width:760px) { .replay { grid-template-columns:1fr; } }
.pane { border:1px solid var(--line); border-radius:6px; padding:10px; min-height:120px; }
.pane.badpane { outline:3px solid var(--bad); }
.pane h3 { margin:0 0 6px; font-size:13px; color:var(--soft); }
.item { display:flex; gap:6px; margin:3px 0; padding:2px 4px; border:1px solid transparent; border-radius:3px; }
.item.mis { outline:2px solid var(--bad); }
.box { border:1px solid var(--fg); padding:0 6px; border-radius:3px; font-size:12px; white-space:nowrap; }
.box.run { border-style:dashed; } .box.future { opacity:.5; } .box.wait { outline:2px solid var(--fg); outline-offset:1px; } .box.none { border-style:dotted; }
.box.person { background:var(--fg); color:var(--bg); }
.lvl1 { margin-left:0; font-weight:600; } .lvl2 { margin-left:12px; color:var(--soft); } .lvl3 { margin-left:24px; }
.controls { display:flex; gap:8px; align-items:center; flex-wrap:wrap; margin:8px 0; }
.controls input[type=range] { flex:1; min-width:160px; }
.mislist { color:var(--bad); margin:6px 0 0; padding-left:18px; }
video { width:100%; border:1px solid var(--line); border-radius:6px; }
.chip { background:var(--chip); padding:1px 6px; border-radius:10px; font-size:12px; }
</style></head>
<body><main>
<h1>Tree check: ${esc(r.run)}</h1>
<p class="sub">Run <code>${esc(r.id)}</code> on flotilla <code>${esc(r.ref)}</code> @ <code>${esc(r.commit.slice(0, 12))}</code>, ${esc(time(r.startedAt))} to ${esc(time(r.endedAt))}. Sample repo <a href="https://github.com/${esc(r.repo)}/tree/${esc(r.baseBranch)}">${esc(r.repo)}</a>, base branch <code>${esc(r.baseBranch)}</code>.</p>
${r.title ? `<p><strong>${esc(r.title)}</strong>${r.note ? `<br>${esc(r.note)}` : ""}</p>` : ""}
<p class="summary ${r.pass ? "pass" : "fail"}">${esc(r.summary)}</p>
${r.pass ? "" : `<p><span class="bad">Why it failed:</span> ${esc(r.reason)}</p>`}
${r.warnings.length ? `<ul>${r.warnings.map((w) => `<li>${esc(w)}</li>`).join("")}</ul>` : ""}

<h2>Spend</h2>
<table><tbody>
<tr><td>Model spend (flotilla's estimate for the coordinator and boats, at list prices)</td><td>${esc(usd(r.spend.flotillaModelUsd))}</td></tr>
<tr><td>Readability agent (Anthropic API usage)</td><td>${esc(usd(r.spend.readabilityUsd))}</td></tr>
<tr><td>Boat machine time (Boat API, every sandbox the run made)</td><td>${esc(usd(r.spend.boatMachineUsd))}</td></tr>
<tr><th>Total</th><th>${esc(usd(r.spend.totalUsd))}</th></tr>
</tbody></table>
${r.spend.notes.length ? `<ul>${r.spend.notes.map((n) => `<li>${esc(n)}</li>`).join("")}</ul>` : ""}

<h2>Checks</h2>
<table><tbody>
<tr><td>Accuracy</td><td class="${lasting.length ? "bad" : "ok"}">${lasting.length} mismatch(es) over ${r.snapshots.length} snapshots (${r.mismatches.length - lasting.length} more inside the 60 s window, left to timing)</td></tr>
<tr><td>Timing</td><td class="${r.timing.every((t) => t.ok) && r.timing.length ? "ok" : "bad"}">${r.timing.filter((t) => t.ok).length} of ${r.timing.length} events shown within 60 s</td></tr>
<tr><td>Readability</td><td class="${r.readability.length && r.readability.every((a) => a.ok) ? "ok" : "bad"}">${r.readability.length ? `${r.readability.filter((a) => a.ok).length} of ${r.readability.length} right` : esc(r.readabilityNote ?? "not run")}</td></tr>
<tr><td>Truth recorder</td><td>${r.truth.length} readings · GitHub ${ghErrors ? `<span class="bad">failed ${ghErrors}×</span>` : '<span class="ok">read every time</span>'} · Boat ${boatErrors ? `<span class="bad">failed ${boatErrors}×</span>` : '<span class="ok">read every time</span>'}</td></tr>
${r.launchKeys ? `<tr><td>Launch-scoped Boat keys</td><td class="${r.launchKeys.revoked < r.launchKeys.seen ? "bad" : "ok"}">${r.launchKeys.seen ? `${r.launchKeys.revoked} of ${r.launchKeys.seen} revoked at teardown` : "none minted"}</td></tr>` : ""}
${(r.checks ?? []).map((c) => `<tr><td>${esc(c.name)}</td><td class="${c.ok ? "ok" : "bad"}">${c.ok ? "pass" : "FAIL"}: ${esc(c.detail)}</td></tr>`).join("")}
<tr><td>Sandboxes left after teardown</td><td class="${r.leftoverSandboxes.length ? "bad" : "ok"}">${r.leftoverSandboxes.length ? esc(r.leftoverSandboxes.join(", ")) : "none"}</td></tr>
</tbody></table>
${byMessage.size ? `<p>Mismatches, grouped:</p><div class="scroll"><table><thead><tr><th>First seen</th><th>Snapshots</th><th>Mismatch</th></tr></thead><tbody>${[...byMessage]
    .slice(0, 50)
    .map(([m, e]) => `<tr><td>${esc(clock(e.first))}</td><td>${e.n}</td><td class="bad">${esc(m)}</td></tr>`)
    .join("")}</tbody></table></div>` : ""}

<h2>Snapshot replay</h2>
<p class="sub">Flotilla's <code>/api/tree</code> on the left, GitHub and Boat at the same moment on the right. Mismatches are outlined in red.</p>
<div class="controls"><button id="prev">◀</button><input type="range" id="slider" min="0" value="0"><button id="next">▶</button><span id="when" class="chip"></span></div>
<div class="replay"><div class="pane" id="tree"></div><div class="pane" id="truth"></div></div>
<ul class="mislist" id="mis"></ul>

<h2>Events</h2>
<div class="scroll"><table><thead><tr><th>Time (UTC)</th><th>Kind</th><th>Detail</th></tr></thead><tbody>
${r.events.map((e) => `<tr><td>${esc(clock(e.at))}</td><td>${esc(e.kind)}${e.ok === false ? ' <span class="bad">failed</span>' : ""}</td><td>${esc(e.detail)}</td></tr>`).join("")}
</tbody></table></div>
<p>Timing (each event GitHub or Boat recorded, and the first snapshot that showed it):</p>
<div class="scroll"><table><thead><tr><th>Event</th><th>Recorded</th><th>Shown</th><th>Lag</th></tr></thead><tbody>
${r.timing.length ? r.timing.map((t) => `<tr><td>${esc(t.event)}</td><td>${esc(clock(t.truthAt))}</td><td>${esc(clock(t.seenAt))}</td><td class="${t.ok ? "ok" : "bad"}">${t.lagSeconds == null ? esc(t.why ?? "–") : `${t.lagSeconds}s`}${!t.ok && t.lagSeconds != null ? ` (${esc(t.why ?? "")})` : ""}</td></tr>`).join("") : '<tr><td colspan="4">No events recorded.</td></tr>'}
</tbody></table></div>

<h2>Readability</h2>
${r.readability.length ? `<div class="scroll"><table><thead><tr><th>Question</th><th>Expected (from the driver's script and the truth)</th><th>Answer</th><th></th></tr></thead><tbody>${r.readability
    .map((a) => `<tr><td>${esc(a.question)}</td><td>${esc(a.expected)}</td><td><code>${esc(a.answer)}</code></td><td class="${a.ok ? "ok" : "bad"}">${a.ok ? "right" : "wrong"}</td></tr>`)
    .join("")}</tbody></table></div>` : `<p class="bad">${esc(r.readabilityNote ?? "Not run.")}</p>`}

<h2>Links</h2>
<p>Pull requests:</p>
<ul>${prs.size ? [...prs].map(([n, p]) => `<li><a href="${esc(p.url)}">#${n}</a> ${esc(p.title)} <span class="chip">${esc(lastTruth?.github.prs.find((x) => x.number === n)?.state ?? p.state)}</span> <code>${esc(p.head)}</code></li>`).join("") : "<li>None.</li>"}</ul>
<p>Sandboxes (Boat ids; <a href="https://boat.dev/dashboard">Boat dashboard</a>):</p>
<ul>${boxes.size ? [...boxes].map(([id, s]) => `<li><code>${esc(id)}</code> ${esc(s.name)}${s.role ? ` <span class="chip">${esc(s.role)}</span>` : ""}</li>`).join("") : "<li>None.</li>"}</ul>

<h2>Screen recording of the live /tree page</h2>
${r.recording?.dataUri ? `<video controls muted src="${r.recording.dataUri}"></video>` : ""}
<p class="sub">${esc(r.recording?.note ?? "No recording.")}${r.recording?.file ? ` File: <code>${esc(r.recording.file)}</code>` : ""}</p>

<h2>Rerun</h2>
<pre>${esc(r.rerun)}</pre>

<h2>Raw JSON</h2>
<details><summary>The run's whole record (events, truth readings, snapshots, checks)</summary><pre id="raw"></pre></details>
<script id="data" type="application/json">${data}</script>
<script>
(function () {
  var R = JSON.parse(document.getElementById("data").textContent);
  document.getElementById("raw").textContent = JSON.stringify(R, null, 2);
  var S = R.snapshots, slider = document.getElementById("slider");
  slider.max = Math.max(0, S.length - 1);
  function el(tag, cls, text) { var e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }
  function truthAt(at) { var b = null; R.truth.forEach(function (t) { if (t.at <= at && (!b || t.at > b.at)) b = t; }); return b; }
  function iso(ms) { return new Date(ms).toISOString().replace("T", " ").slice(0, 19) + "Z"; }
  function owners(body) { if (!body) return null; if (Array.isArray(body.owners)) return body.owners; if (body.tree && Array.isArray(body.tree.owners)) return body.tree.owners; return null; }
  function show(i) {
    var s = S[i]; if (!s) { document.getElementById("tree").textContent = "No snapshots."; return; }
    slider.value = i;
    document.getElementById("when").textContent = (i + 1) + " / " + S.length + " · " + iso(s.at);
    var mis = R.mismatches.filter(function (m) { return m.at === s.at; });
    var badPrs = {}; var runBad = false, treeBad = false;
    mis.forEach(function (m) { if (m.key.indexOf("pr:") === 0) badPrs[m.key.slice(3)] = 1; if (m.key === "boat:running") runBad = true; if (m.key === "tree") treeBad = true; });
    var tp = document.getElementById("tree"); tp.innerHTML = ""; tp.className = "pane" + (treeBad ? " badpane" : "");
    tp.appendChild(el("h3", "", "flotilla /api/tree (HTTP " + s.status + ")"));
    var os = owners(s.body);
    if (!os) tp.appendChild(el("p", "bad", s.error || "no tree"));
    else (os || []).forEach(function (o) {
      tp.appendChild(el("div", "lvl1", (o.label || o.id || "agent") + ((o.goals || []).length ? " — goal: " + o.goals.map(function (g) { return g.label + (g.cls === "goalmet" ? " ✓" : ""); }).join(", ") : "")));
      (o.branches || []).forEach(function (b) {
        tp.appendChild(el("div", "lvl2", b.label || "(branch)"));
        (b.items || []).forEach(function (it) {
          var row = el("div", "item lvl3"); row.title = it.t || "";
          var m = /#(\\d+)/.exec((it.r || "") + " " + (it.t || ""));
          if ((m && badPrs[m[1]]) || (runBad && it.s === "now" && (it.rc === "run" || it.r === "running"))) row.className += " mis";
          row.appendChild(el("span", "chip", it.s)); row.appendChild(el("span", "box " + (it.lc || ""), it.l)); if (it.r) row.appendChild(el("span", "box " + (it.rc || ""), it.r));
          tp.appendChild(row);
        });
      });
    });
    var t = truthAt(s.at), up = document.getElementById("truth"); up.innerHTML = "";
    up.className = "pane" + (runBad ? " badpane" : "");
    up.appendChild(el("h3", "", "GitHub and Boat" + (t ? " at " + iso(t.at) : " (no reading yet)")));
    if (t) {
      up.appendChild(el("div", "lvl1", "Pull requests" + (t.github.error ? " — read failed: " + t.github.error : "")));
      if (!t.github.prs.length && !t.github.error) up.appendChild(el("div", "lvl3", "none yet"));
      t.github.prs.forEach(function (p) { var row = el("div", "item lvl3" + (badPrs[p.number] ? " mis" : "")); row.appendChild(el("span", "chip", p.state)); row.appendChild(el("span", "box", "#" + p.number)); row.appendChild(el("span", "", p.head)); up.appendChild(row); });
      up.appendChild(el("div", "lvl1", "Sandboxes" + (t.boat.error ? " — read failed: " + t.boat.error : "")));
      if (!t.boat.sandboxes.length && !t.boat.error) up.appendChild(el("div", "lvl3", "none"));
      t.boat.sandboxes.forEach(function (b) { var row = el("div", "item lvl3"); row.appendChild(el("span", "chip", b.state + (b.agent ? " · " + b.agent : ""))); row.appendChild(el("span", "box", b.name)); if (b.role) row.appendChild(el("span", "", b.role)); up.appendChild(row); });
    }
    var ml = document.getElementById("mis"); ml.innerHTML = "";
    mis.forEach(function (m) { ml.appendChild(el("li", "", m.message + (m.inGrace ? " (inside the 60 s window)" : ""))); });
  }
  slider.addEventListener("input", function () { show(Number(slider.value)); });
  document.getElementById("prev").onclick = function () { show(Math.max(0, Number(slider.value) - 1)); };
  document.getElementById("next").onclick = function () { show(Math.min(S.length - 1, Number(slider.value) + 1)); };
  show(0);
})();
</script>
</main></body></html>
`;
}
