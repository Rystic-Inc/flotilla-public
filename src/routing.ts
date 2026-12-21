// The coordinator supplies the assessment. No task strings, model calls or quota
// counters participate in choosing a type. Preview, launch and replay share this rule.
import { createHash } from "node:crypto";
import { z } from "zod";
import { accountsFor, isServiceAccount, planLaunch, type Catalog, type LaunchAsk, type LaunchPlan } from "./catalog.ts";
import type { Config } from "./config.ts";

export const boatTypeSchema = z.enum(["auto", "senior", "scientist", "worker"]);
export type BoatType = Exclude<z.infer<typeof boatTypeSchema>, "auto">;
const mode = z.enum(["off", "shadow", "trial", "auto"]);
const field = z.string().trim().min(1).max(1500);
export const assessmentSchema = z.strictObject({
  deliverable: z.enum(["implementation", "run", "documentation", "plan", "deep_research", "other"]),
  documentation: z.boolean().optional().describe("True if writing or updating documentation is required, even with code"),
  approach: field.optional(), scope: field.optional(), check: field.optional(),
  risk: z.enum(["low", "high", "unknown"]).optional(),
  openDecision: z.boolean().optional().describe("True if a diagnosis, design or integration choice remains"),
  rationale: field.optional(),
});
export type Assessment = z.infer<typeof assessmentSchema>;
export const launchRouting = z.object({ boatType: boatTypeSchema.optional(), assessment: assessmentSchema.optional(), escalate: z.boolean().optional() });
export function parseRoutingLaunch(input: unknown) {
  return launchRouting.parse(input);
}

const value = z.string().trim().min(1).max(200).regex(/^[^\x00-\x1f\x7f]+$/);
const preset = z.strictObject({ agent: value, model: value, effort: value.optional(), account: value.optional() });
type Preset = z.infer<typeof preset>;
const policy = z.strictObject({
  mode, workerTrialPercent: z.number().int().min(0).max(100),
  seniorDelegation: z.strictObject({ mode, maxConcurrentWorkers: z.literal(1) }),
});
const settings = z.strictObject({
  boatTypes: z.strictObject({ senior: preset, worker: preset, scientist: preset }),
  routing: policy,
});
export type RoutingSettings = z.infer<typeof settings>;
export interface RoutingConfig {
  boatTypes?: Partial<Record<BoatType, Partial<Preset>>>;
  routing?: Partial<Omit<RoutingSettings["routing"], "seniorDelegation">> & {
    seniorDelegation?: Partial<RoutingSettings["routing"]["seniorDelegation"]>;
  };
}
export function parseRoutingSettings(input: unknown): RoutingSettings {
  return settings.parse(input);
}

export function routingSettings(config: RoutingConfig): RoutingSettings {
  const { boatTypes: types, routing } = config;
  const defaults = (type: BoatType, agent: string, model: string) => ({
    agent, model, ...(!types?.[type]?.model ? { effort: "xhigh" } : {}), ...types?.[type],
  });
  return parseRoutingSettings({
    boatTypes: {
      senior: defaults("senior", "codex", "gpt-6.3-astra"),
      worker: defaults("worker", "codex", "gpt-6.2-sol"),
      scientist: defaults("scientist", "claude", "claude-fable-5-2"),
    },
    routing: {
      mode: "off", workerTrialPercent: 50, ...routing,
      seniorDelegation: { mode: "off", maxConcurrentWorkers: 1, ...routing?.seniorDelegation },
    },
  });
}

/** Only send the allowlisted settings, never a second copy of credentials. */
export function routingSyncScript(config: Config): string {
  const data = Buffer.from(JSON.stringify(routingSettings(config))).toString("base64");
  return `set -e; test -f ~/.flotilla/routing-v1.ready; tmp=$(mktemp ~/.flotilla/routing.XXXXXX); echo '${data}' | base64 -d > "$tmp"; mv "$tmp" ~/.flotilla/routing.json`;
}

export function classify(a?: Assessment): { type: BoatType; reason: string } {
  if (!a) return { type: "senior", reason: "No assessment" };
  if (a.documentation || a.deliverable === "documentation") return { type: "senior", reason: "Senior owns documentation" };
  if (a.deliverable === "plan") return { type: "scientist", reason: "Substantive planning" };
  if (a.deliverable === "deep_research") return { type: "scientist", reason: "Deep research" };
  if ((a.deliverable === "implementation" || a.deliverable === "run") &&
      a.documentation === false && a.risk === "low" && a.openDecision === false &&
      a.approach?.trim() && a.scope?.trim() && a.check?.trim()) {
    return { type: "worker", reason: "Defined scope, approach and check" };
  }
  return { type: "senior", reason: "Judgment, risk or missing details" };
}

export interface RoutingDecision {
  version: 1;
  mode: RoutingSettings["routing"]["mode"];
  requested: BoatType | "auto" | "custom";
  suggested?: BoatType;
  selected?: BoatType;
  reason: string;
  arm?: "worker" | "control";
  delegationTrial?: "active" | "control";
  delegation?: "shadow" | "active" | "control" | "unsupported";
  model?: string;
  effort?: string;
  assessment?: Assessment;
  /** Keep the chosen preset pinned on retries. Credentials are always revalidated. */
  binding?: Preset;
  /** A custom launch has no type. Retain its selectors across automatic retries. */
  custom?: LaunchPlan;
  recovery?: boolean;
  fallback?: boolean;
}

export interface RoutingAsk extends LaunchAsk {
  name: string;
  item?: string;
  boatType?: BoatType | "auto";
  assessment?: Assessment;
  role?: string;
  escalate?: boolean;
  trialByName?: boolean;
}
type Ready = (name: string) => boolean;
type WorkerRole = { mode: "active" | "shadow"; model: string; effort?: string };
export interface RoutedPlan {
  plan: LaunchPlan;
  routing?: RoutingDecision;
  workerRole?: WorkerRole;
}

/** A type must use the intended preset/account. The generic planner can
 * legitimately pick another default for custom launches, which we avoid here. */
export function planBoatType(type: BoatType, config: Config, catalog: Catalog, ready: Ready,
                             accounts?: string[], choice = routingSettings(config).boatTypes[type]): LaunchPlan {
  const agent = config.agents[choice.agent];
  if (!agent || !Object.hasOwn(config.agents, choice.agent)) throw new Error(`Unknown ${type} preset: ${choice.agent}`);
  const requested = accounts ?? [];
  const services = (names: string[]) => names.filter((n) => config.accounts[n] && isServiceAccount(config.accounts[n]));
  const models = (names: string[]) => names.filter((n) => !config.accounts[n] || !isServiceAccount(config.accounts[n]));
  const specified = models(requested);
  if (choice.account && specified.some((n) => n !== choice.account)) throw new Error(`Account conflicts with the ${type} setting`);
  const pinned = choice.account ? [choice.account] : specified.length ? specified : models(agent.accounts);
  const plan = planLaunch({
    agent: choice.agent, model: choice.model, effort: choice.effort,
    accounts: [...new Set([...pinned, ...services(agent.accounts), ...services(requested)])],
  }, config, catalog, ready);
  const model = catalog.find((h) => h.id === plan.harness)?.models.find((m) => m.id === plan.model);
  if (!model) throw new Error(`${type} model ${choice.model} is unavailable on ${plan.harness}`);
  if (!pinned.some((name) => accountsFor(model, config).includes(name)) || !plan.accounts.every(ready)) {
    throw new Error(`No authorized, ready account for ${type} on ${plan.model}`);
  }
  return plan;
}

// Split the two experiments independently. The work id stays stable across
// relaunches. Ad-hoc launches without an item use the original boat name.
function trial(key: string, salt: string, percent: number): boolean {
  const bucket = createHash("sha256").update(salt + "\n" + key).digest().readUInt32BE(0);
  return bucket / 2 ** 32 < percent / 100;
}

export function resolveLaunch(ask: RoutingAsk, config: Config, catalog: Catalog, ready: Ready, prior?: RoutingDecision): RoutedPlan {
  const legacy = () => planLaunch(ask, config, catalog, ready);
  if (ask.role === "coordinator") return { plan: legacy() };
  const { boatType, assessment } = parseRoutingLaunch(ask);
  const { boatTypes, routing: policy } = routingSettings(config);
  const { mode } = policy;
  const explicit = boatType && boatType !== "auto" ? boatType : undefined;
  const selector = ask.model || ask.harness || ask.agent || ask.effort;
  if (explicit && selector) throw new Error("Choose a boat type or a custom agent, model, harness or effort");
  if (ask.escalate && (!prior || prior.selected !== "worker" || selector || explicit)) {
    throw new Error("Escalation requires an existing Worker assignment and no other selector");
  }
  if (mode === "off" && !explicit && !ask.escalate) {
    if (boatType === "auto" && !selector) throw new Error("Automatic routing is off. Select a type or a custom model.");
    return { plan: legacy() };
  }
  const { type: suggested, reason } = classify(assessment);
  const key = ask.trialByName ? ask.name : ask.item ?? ask.name;
  const decision: RoutingDecision = { version: 1, mode, requested: boatType ?? "auto", suggested, reason, ...(assessment ? { assessment } : {}) };
  if (!selector && !explicit && !ask.escalate && prior?.custom) {
    const custom = prior.custom;
    const plan = planLaunch({ ...custom, accounts: [...new Set([...custom.accounts, ...(ask.accounts ?? [])])] }, config, catalog, ready);
    return { plan, routing: prior };
  }
  if (!explicit && !ask.escalate && (selector || mode === "shadow")) {
    if (mode !== "shadow" && boatType === "auto") throw new Error("Auto routing cannot be combined with a custom model, agent, harness or effort");
    if (!selector) throw new Error("Shadow routing needs the original agent, model or harness");
    const plan = legacy();
    if (mode !== "shadow") Object.assign(decision, { requested: "custom", reason: "Explicit launch settings", custom: plan });
    return { plan, routing: { ...decision, model: plan.model, effort: plan.effort } };
  }
  const escalate = ask.escalate || (prior?.selected === "worker" && assessment && suggested !== "worker" && !explicit);
  const reuse = !escalate && !explicit && prior?.selected && prior.binding ? prior : undefined;
  let selected = explicit ?? suggested;
  if (escalate) {
    selected = "senior";
    decision.recovery = true;
    decision.arm = prior?.arm;
    decision.reason = "Worker escalated to Senior";
  } else if (explicit) {
    decision.reason = "Explicit boat type";
  } else if (reuse) {
    selected = reuse.selected!;
    Object.assign(decision, reuse);
  } else if (mode === "trial" && suggested === "worker") {
    decision.arm = trial(key, "worker", policy.workerTrialPercent) ? "worker" : "control";
    if (decision.arm === "control") selected = "senior";
  }
  let binding = reuse?.binding ?? boatTypes[selected];
  let plan: LaunchPlan;
  try {
    plan = planBoatType(selected, config, catalog, ready, ask.accounts, binding);
  } catch (err) {
    if (explicit || reuse || selected === "senior" || (ask.accounts ?? []).some((n) => !isServiceAccount(config.accounts[n]))) throw err;
    decision.reason = `${selected} unavailable, using Senior`;
    decision.fallback = true;
    selected = "senior";
    binding = boatTypes.senior;
    plan = planBoatType(selected, config, catalog, ready, ask.accounts, binding);
  }
  decision.selected = selected;
  const chosenModel = catalog.find((h) => h.id === plan.harness)!.models.find((m) => m.id === plan.model)!;
  decision.binding = { ...binding, model: chosenModel.id, effort: plan.effort,
    account: plan.accounts.find((name) => accountsFor(chosenModel, config).includes(name)) };
  decision.model = plan.model;
  decision.effort = plan.effort;
  const delegation = policy.seniorDelegation.mode;
  const result: RoutedPlan = { plan, routing: decision };
  // Never contaminate a standalone Worker control, a failed Worker recovery,
  // an explicit model pin or a documentation-only task with another subagent.
  if (mode === "off" || mode === "shadow" || selected !== "senior" || delegation === "off" ||
      decision.arm || decision.suggested === "worker" || decision.recovery || decision.assessment?.deliverable === "documentation") {
    delete decision.delegation;
    return result;
  }
  if (delegation === "trial") decision.delegationTrial ??= trial(key, "senior-delegation", 50) ? "active" : "control";
  if (decision.delegationTrial === "control") {
    decision.delegation = "control";
    return result;
  }
  try {
    const worker = planBoatType("worker", config, catalog, ready);
    if (plan.harness !== "codex" || worker.harness !== "codex" ||
        !worker.model || !/^[A-Za-z0-9][A-Za-z0-9._:/-]*$/.test(worker.model) ||
        !worker.effort || !/^[a-z]+$/.test(worker.effort) ||
        !worker.accounts.every((n) => plan.accounts.includes(n))) {
      decision.delegation = "unsupported";
    } else {
      decision.delegation = delegation === "shadow" ? "shadow" : "active";
      result.workerRole = { mode: decision.delegation, model: worker.model, effort: worker.effort };
    }
  } catch {
    decision.delegation = "unsupported";
  }
  return result;
}

// This is display metadata only. Keep task text, account bindings and
// assessments out of Boat labels, even when the input came from a work item.
const display = z.object({
  version: z.literal(1), mode, requested: z.enum(["auto", "custom", "senior", "scientist", "worker"]),
  suggested: boatTypeSchema.exclude(["auto"]).optional(), selected: boatTypeSchema.exclude(["auto"]).optional(),
  reason: z.string().max(100), arm: z.enum(["control", "worker"]).optional(),
  delegation: z.enum(["shadow", "active", "unsupported", "control"]).optional(),
});
export function displayRouting(d: RoutingDecision): RoutingDecision {
  return { ...display.parse(d), ...(d.model ? { model: d.model } : {}), ...(d.effort ? { effort: d.effort } : {}) };
}
export function routingLabel(d: RoutingDecision): string {
  return JSON.stringify(display.parse(d));
}
export function readRoutingLabel(raw?: string): RoutingDecision | undefined {
  if (!raw) return;
  try { return display.parse(JSON.parse(raw)); } catch { return; }
}
