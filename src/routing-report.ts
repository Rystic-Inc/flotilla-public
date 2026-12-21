// An offline, intent-to-treat comparison. Charge retries and recoveries to
// the original assignment. Never join usage by a reusable boat name.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { CONFIG_PATH, loadConfig } from "./config.ts";
import { expandHome } from "./env.ts";
import { Ledger, summarize, type BoatSummary } from "./usage/ledger.ts";
import { WorkStore, type WorkItem } from "./work.ts";

type Meter = Pick<BoatSummary, "id" | "item" | "cost" | "requests" | "lowerBound" | "unpriced" | "models" | "handoffs">;

export function trialReport(items: WorkItem[], meters: Meter[]) {
  const boats = new Map(meters.map((row) => [row.id, row]));
  const rows = items.flatMap((item) => {
    const initial = item.initialRouting;
    if (!initial) return [];
    const attempts = item.routingAttempts ?? [];
    const ids = new Set(attempts.flatMap((a) => a.sandboxId ? [a.sandboxId] : []));
    // Include subsequent launches with the same item label even if routing was disabled.
    for (const row of meters) if (row.item === item.id) ids.add(row.id);
    const usage = [...ids].flatMap((id) => boats.has(id) ? [boats.get(id)!] : []);
    const prs = item.prs?.length ? item.prs : item.pr ? [item.pr] : [];
    const merged = prs.some((pr) => pr.state === "merged") && !prs.some((pr) => pr.state === "open");
    const group = initial.arm ? "standalone-" + initial.arm
      : initial.delegationTrial ? "delegation-" + initial.delegationTrial
      : initial.mode === "shadow" ? "shadow" : initial.selected ?? initial.requested;
    return [{
      id: item.id, group, merged, attempts: attempts.length,
      recovery: attempts.some((a) => a.decision.recovery),
      fallback: attempts.some((a) => a.decision.fallback || a.decision.delegation === "unsupported"),
      models: [...new Set(usage.flatMap((b) => b.models))],
      handoffs: usage.flatMap((b) => b.handoffs ?? []),
      listUsd: usage.reduce((sum, b) => sum + b.cost, 0),
      incomplete: !ids.size || attempts.some((a) => !a.sandboxId) || usage.length !== ids.size ||
        usage.some((b) => b.lowerBound || b.unpriced.length > 0 || !b.requests),
    }];
  });
  const groups = [...new Set(rows.map((r) => r.group))].map((group) => {
    const members = rows.filter((r) => r.group === group);
    const listUsd = members.reduce((sum, r) => sum + r.listUsd, 0);
    const merged = members.filter((r) => r.merged).length;
    const incomplete = members.filter((r) => r.incomplete).length;
    return { group, items: members.length, merged, incomplete, listUsd,
      recoveries: members.filter((r) => r.recovery).length,
      usdPerMerge: merged && !incomplete ? listUsd / merged : null };
  });
  return { groups, rows };
}

export function localTrialReport(home?: string) {
  const path = (name: string) => home ? join(expandHome(home), name) : undefined;
  const config = path("config.json") ?? CONFIG_PATH;
  const items = new WorkStore(path("work.json")).list();
  const usage = new Ledger(path("usage.json")).all();
  return trialReport(items, summarize(usage, existsSync(config) ? loadConfig(config) : { accounts: {} }).boats);
}

export function renderTrialReport(report: ReturnType<typeof trialReport>): string {
  return [
    "Local routed work. Estimated model cost at list prices, including retries. A merge is a proxy for acceptance.",
    "Group\tItems\tMerged\tRecoveries\tIncomplete\tUSD\tUSD/merge",
    ...report.groups.map((r) => [r.group, r.items, r.merged, r.recoveries, r.incomplete, r.listUsd.toFixed(2), r.usdPerMerge?.toFixed(2) ?? "—"].join("\t")),
    ...(report.groups.length ? [] : ["No routed work items recorded."]),
  ].join("\n");
}
