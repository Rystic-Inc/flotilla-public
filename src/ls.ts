// `flotilla ls`: the fleet as a table, the same from this machine and from a cloud home (`--remote`).
import { UNKNOWN_PERSON } from "./config.ts";
import type { BoatInfo } from "./fleet.ts";

/** The widest the `by` column grows; a longer person pushes the rest of its line along. */
const BY_MAX = 40;

/**
 * One line per boat: name, state, harness, model, accounts, who started it (`unknown` for a boat from before
 * the `flotilla.by` label) and the coordinator it works for, named from `names` (id → name) where known.
 */
export function boatTable(boats: Pick<BoatInfo, "name" | "state" | "harness" | "model" | "accounts" | "by" | "role" | "coordinator" | "sims" | "parent">[], names: Map<string, string>): string {
  if (!boats.length) return "";
  const byOf = (b: (typeof boats)[number]) => b.by?.trim() || UNKNOWN_PERSON;
  const byWidth = Math.min(BY_MAX, Math.max("by".length, ...boats.map((b) => byOf(b).length)));
  const whose = (b: (typeof boats)[number]) =>
    b.role === "coordinator" ? "cloud coordinator" : b.coordinator ? `${names.get(b.coordinator) ?? ""} (${b.coordinator})`.trim() : "none";
  const lines = [`${"boat".padEnd(20)} ${"state".padEnd(9)} ${"harness".padEnd(11)} ${"model".padEnd(28)} ${"accounts".padEnd(20)} ${"by".padEnd(byWidth)} coordinator`];
  for (const b of boats) {
    lines.push(
      `${b.name.padEnd(20)} ${b.state.padEnd(9)} ${b.harness.padEnd(11)} ${(b.model ?? "").padEnd(28)} ${b.accounts.join(",").padEnd(20)} ${byOf(b).padEnd(byWidth)} ${whose(b)}` +
        `${b.sims?.length ? `   sims: ${b.sims.join(",")}` : ""}${b.parent ? `   launched by ${b.parent}` : ""}`,
    );
  }
  return lines.join("\n") + "\n";
}
