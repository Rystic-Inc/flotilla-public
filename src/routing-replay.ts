// Offline only. Reconstruct initial requests from tool inputs, never from
// results, follow-ups, usage or shell commands. Keep briefs out of reports.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { expandHome } from "./env.ts";
import { assessmentSchema, boatTypeSchema, classify, type BoatType } from "./routing.ts";

const annotation = z.strictObject({
  assessment: assessmentSchema.optional(),
  // Explicit false replays policy in place of an old operational model choice.
  manual: z.boolean().optional(),
  expected: boatTypeSchema.exclude(["auto"]).optional(),
});
const inputRows = z.array(annotation.extend({ id: z.string().trim().min(1).regex(/^[^\x00-\x1f\x7f]+$/), task: z.string().optional() }));
const labels = z.record(z.string(), annotation);
type ReplayCase = z.infer<typeof inputRows>[number];

interface ReplayOptions {
  home?: string;
  input?: string;
  annotations?: string;
  briefs?: boolean;
}

interface ReplayRow {
  id: string;
  type: BoatType | "manual";
  reason: string;
  source: "annotation" | "input" | "recorded" | "unassessed";
  expected?: BoatType;
}

interface Omissions {
  invalidLogs: number;
  invalidLaunches: number;
  duplicates: number;
  missingTasks: number;
  invalidAssessments: number;
  unmatchedAnnotations: number;
}

export interface ReplayReport {
  entries: number;
  omissions: Omissions;
  counts: Record<BoatType | "manual", number>;
  unassessed: number;
  evaluation: { compared: number; agreements: number; unsafeWorker: number; missedWorker: number; alwaysSeniorAgreements: number };
  rows: ReplayRow[];
  briefs?: { id: string; task: string }[];
}

function json(path: string): unknown {
  const raw = readFileSync(expandHome(path), "utf8");
  try {
    return JSON.parse(raw);
  } catch {
    // A parser error can otherwise echo fragments of a private prompt.
    throw new Error("Invalid JSON in " + path);
  }
}

function object(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function present(v: unknown): v is string {
  return typeof v === "string" && v.trim() !== "";
}

// Never use mutable work.assessment, later routing attempts, or the chosen model.
function initialAssignments(path: string) {
  const assignments = new Map<string, Record<string, unknown>>();
  if (!existsSync(path)) return assignments;
  const work = json(path);
  if (!object(work) || !Array.isArray(work.items)) throw new Error("Expected items in " + path);
  for (const item of work.items) {
    if (object(item) && present(item.id) && object(item.initialRouting)) assignments.set(item.id, item.initialRouting);
  }
  return assignments;
}

function archive(home: string | undefined, report: ReplayReport): ReplayCase[] {
  const dir = expandHome(home ? join(home, "coordinators") : process.env.FLOTILLA_COORDINATORS ?? "~/.config/flotilla/coordinators");
  const work = expandHome(home ? join(home, "work.json") : process.env.FLOTILLA_WORK ?? join(dir, "..", "work.json"));
  const assignments = initialAssignments(work);
  const first = new Map<string, ReplayCase | undefined>();
  const omitted = report.omissions;
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".json")).sort()) {
    const coordinator = file.slice(0, -5);
    let state;
    try {
      state = json(join(dir, file));
    } catch {
      omitted.invalidLogs++;
      continue;
    }
    if (!object(state) || !Array.isArray(state.log)) {
      omitted.invalidLogs++;
      continue;
    }
    for (const event of state.log) {
      if (!object(event) || event.kind !== "tool" || !present(event.name)) continue;
      const tool = event.name.replace(/^(?:mcp__flotilla__|flotilla[.:/])/, "");
      if (tool !== "fleet_launch" && tool !== "fleet_launch_many") continue;
      const launches = tool === "fleet_launch" ? [event.input] : object(event.input) && event.input.boats;
      if (!Array.isArray(launches)) {
        omitted.invalidLaunches++;
        continue;
      }
      for (const launch of launches) {
        report.entries++;
        if (!object(launch) || !present(launch.name)) {
          omitted.invalidLaunches++;
          continue;
        }
        const item = present(launch.item) ? launch.item : undefined;
        const key = item ? "item:" + item : JSON.stringify([coordinator, launch.name]);
        if (first.has(key)) omitted.duplicates++;
        else first.set(key, undefined);
        if (first.get(key) || !present(launch.task)) continue;
        // Hash the original UTF-8 bytes, including any leading or trailing whitespace.
        const id = createHash("sha256").update([coordinator, launch.name, launch.task].join("\n")).digest("hex").slice(0, 24);
        const initial = item ? assignments.get(item) : undefined;
        // Shadow retains the old selectors, but still asks for an automatic suggestion.
        const shadow = initial?.mode === "shadow" && initial.requested === "auto";
        const manual = [launch.boat_type, launch.boatType, initial?.requested].some((t) => present(t) && t !== "auto")
          || (!shadow && [launch.agent, launch.harness, launch.model, launch.effort].some(present));
        const assessed = annotation.shape.assessment.safeParse(initial?.assessment ?? launch.assessment);
        if (!assessed.success) omitted.invalidAssessments++;
        first.set(key, { id, task: launch.task, manual, assessment: assessed.data });
      }
    }
  }
  const rows = [...first.values()].filter((row) => row !== undefined);
  omitted.missingTasks = first.size - rows.length;
  return rows;
}

export function replayRouting(options: ReplayOptions = {}): ReplayReport {
  const { input, home, annotations, briefs } = options;
  if (input && home) throw new Error("Choose either --input or --home");
  const report: ReplayReport = {
    entries: 0,
    omissions: { invalidLogs: 0, invalidLaunches: 0, duplicates: 0, missingTasks: 0, invalidAssessments: 0, unmatchedAnnotations: 0 },
    counts: { worker: 0, senior: 0, scientist: 0, manual: 0 },
    unassessed: 0,
    evaluation: { compared: 0, agreements: 0, unsafeWorker: 0, missedWorker: 0, alwaysSeniorAgreements: 0 },
    rows: [],
    ...(briefs ? { briefs: [] } : {}),
  };
  const cases = input ? inputRows.parse(json(input)) : archive(home, report);
  if (input) report.entries = cases.length;
  const notes = new Map(Object.entries(annotations ? labels.parse(json(annotations)) : {}));
  const seen = new Set<string>();
  for (const row of cases) {
    if (seen.has(row.id)) throw new Error("Duplicate replay ID, cannot match annotations uniquely");
    seen.add(row.id);
    if (present(row.task)) report.briefs?.push({ id: row.id, task: row.task });
    const note = notes.get(row.id);
    notes.delete(row.id);
    const assessment = note?.assessment ?? row.assessment;
    const manual = note?.manual ?? row.manual;
    const expected = note?.expected ?? row.expected;
    let source: ReplayRow["source"] = input ? "input" : "recorded";
    if (note?.assessment || note?.manual) source = "annotation";
    if (!manual && !assessment) source = "unassessed";
    const decision = manual
      ? { type: "manual" as const, reason: note?.manual ? "Annotated override" : "Explicit launch choice" }
      : classify(assessment);
    const { type, reason } = decision;
    report.counts[type]++;
    if (!manual && !assessment) report.unassessed++;
    report.rows.push({ id: row.id, type, reason, source, ...(expected && { expected }) });
    if (expected && type !== "manual") {
      const e = report.evaluation;
      e.compared++;
      if (expected === type) e.agreements++;
      if (expected === "senior") e.alwaysSeniorAgreements++;
      if (type === "worker" && expected !== "worker") e.unsafeWorker++;
      if (type !== "worker" && expected === "worker") e.missedWorker++;
    }
  }
  report.omissions.unmatchedAnnotations = notes.size;
  return report;
}

export function renderReplay(report: ReplayReport): string {
  const { counts: c, evaluation: e, omissions: o } = report;
  return [
    `${report.entries} entries, ${report.rows.length} decisions (${report.unassessed} defaulted without an assessment)`,
    `Worker ${c.worker}, Senior ${c.senior}, Scientist ${c.scientist}, manual ${c.manual}`,
    `Omissions: ${o.duplicates} repeated entries, ${o.missingTasks} items without tasks, ${o.invalidLaunches} invalid launches, ${o.invalidLogs} unreadable logs, ${o.invalidAssessments} invalid assessments, ${o.unmatchedAnnotations} unmatched annotations`,
    e.compared
      ? `Agreement with supplied labels ${e.agreements}/${e.compared} (always Senior ${e.alwaysSeniorAgreements}/${e.compared}), unsafe Worker ${e.unsafeWorker}, missed Worker ${e.missedWorker}`
      : "No automatic decisions with comparison labels.",
    ...report.rows.map((r) => [r.id, r.type, r.source, r.reason, ...(r.expected ? ["expected " + r.expected] : [])].join("\t")),
  ].join("\n");
}
