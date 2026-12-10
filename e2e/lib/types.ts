// The records a run writes. Everything here is plain JSON so the report can embed it raw.

/** One pull request as GitHub reports it. */
export interface TruthPr {
  number: number;
  url: string;
  title: string;
  /** open, merged or closed (closed without a merge). */
  state: "open" | "merged" | "closed";
  head: string;
  /** The head commit; a commit pushed to the pull request changes it. */
  sha?: string;
  base: string;
  createdAt: string;
  mergedAt: string | null;
  closedAt: string | null;
  draft: boolean;
  /**
   * An open PR's checks at its head, as GitHub has them: failing when the newest run of any check failed or the
   * combined status is failure or error, pending when any is queued or running, green when all passed, null when
   * it has none. Unset for a PR that is not open, or when they could not be read.
   */
  checks?: "pending" | "failing" | "green" | null;
  /** An open PR that GitHub merges by itself: auto-merge on, or the `automerge` label. */
  automerge?: boolean;
  /** The files the PR changes; read only for the final reading (it tells which part of the task a PR is). */
  files?: string[];
}

/** One sandbox as the Boat API reports it. */
export interface TruthSandbox {
  id: string;
  name: string;
  /** Boat's sandbox state: running or idle while alive; stopped, archived or deleted after. */
  state: string;
  /** For a running sandbox: whether any agent conversation has a turn running (busy) or not (idle). */
  agent: "busy" | "idle" | "unknown" | null;
  role: string | null;
  coordinator: string | null;
  parent: string | null;
  labels: Record<string, string>;
  createdAt: string | null;
  /** When Boat will stop it (its TTL's end, `archiveAfter`); null when it has none. Unset in runs recorded before this was read. */
  expiresAt?: string | null;
  /** Boat machine dollars so far, from GET /sandboxes/{id}/usage, when Boat answered. */
  machineUsd?: number | null;
}

/** One reading of GitHub and Boat, taken at `at` (ms since epoch). */
export interface TruthReading {
  at: number;
  github: { prs: TruthPr[]; error?: string };
  boat: { sandboxes: TruthSandbox[]; error?: string };
}

/** One read of flotilla's /api/tree. */
export interface TreeSnapshot {
  at: number;
  status: number;
  /** The parsed body when it was JSON. */
  body: unknown;
  /** Why there is no tree when there is none (HTTP status, connection error). */
  error?: string;
}

/** Something the driver did or saw, with its time. */
export interface DriverEvent {
  at: number;
  kind:
    | "run-start"
    | "server-start"
    | "server-stop"
    | "ask"
    | "wait"
    | "pr-merge"
    | "pr-close"
    | "pr-check"
    | "pr-review"
    | "pr-draft"
    | "pr-label"
    | "boat-kill"
    | "cli"
    | "note"
    | "error"
    | "teardown"
    | "check"
    | "run-end";
  detail: string;
  /** The pull request number or sandbox id the event acts on. */
  target?: string;
  /** For pr-merge, pr-close, pr-check, pr-review, pr-draft, pr-label and boat-kill: whether the action took (GitHub or Boat said so). */
  ok?: boolean;
}

/** A flattened tree item, wherever it sits on the page. */
export interface TreeItem {
  owner: string;
  goal: string | null;
  branch: string;
  l: string;
  r: string | null;
  t: string;
  lc: string;
  rc: string;
  s: string;
}

export interface Mismatch {
  at: number;
  /** A stable key for what disagrees (pr:12, boat:abc, tree), so a lag can be told from a lasting error. */
  key: string;
  message: string;
  /** True when the truth changed for this key less than the timing window ago: counted by timing, not accuracy. */
  inGrace: boolean;
}

export interface TimingResult {
  event: string;
  key: string;
  /** When GitHub or Boat recorded it (ms). */
  truthAt: number | null;
  /** The first snapshot that showed it (ms). */
  seenAt: number | null;
  /** seenAt - truthAt in seconds, when both exist. */
  lagSeconds: number | null;
  ok: boolean;
  why?: string;
}

export interface ReadabilityAnswer {
  question: string;
  expected: string;
  answer: string;
  ok: boolean;
  why?: string;
}

export interface Spend {
  /** Flotilla's own estimate of model spend (coordinator and boats), at list prices. */
  flotillaModelUsd: number | null;
  /** What the readability agent cost (claude -p reports it). */
  readabilityUsd: number;
  /** Boat machine time for every sandbox the run made, from the Boat API. */
  boatMachineUsd: number | null;
  totalUsd: number;
  notes: string[];
}

/** One of a run's own checks beyond the tree (a strict delegation run has three), as the driver judged it. */
export interface RunCheck {
  name: string;
  ok: boolean;
  detail: string;
  at: number;
}

export interface RunResult {
  run: string;
  /** The run's title and, when it has one, the note on how it is meant to go. */
  title?: string;
  note?: string;
  id: string;
  ref: string;
  commit: string;
  startedAt: number;
  endedAt: number;
  pass: boolean;
  /** The one-line reason the run failed, or "pass". */
  reason: string;
  summary: string;
  repo: string;
  baseBranch: string;
  events: DriverEvent[];
  truth: TruthReading[];
  snapshots: TreeSnapshot[];
  mismatches: Mismatch[];
  timing: TimingResult[];
  readability: ReadabilityAnswer[];
  readabilityNote?: string;
  spend: Spend;
  leftoverSandboxes: string[];
  /** Launch-scoped Boat keys flotilla minted for boats of the run, and how many teardown revoked. */
  launchKeys?: { seen: number; revoked: number };
  /** The run script's own checks (see RunCheck); any that failed fails the run. */
  checks?: RunCheck[];
  warnings: string[];
  recording?: { file: string; dataUri?: string; note?: string };
  rerun: string;
}
