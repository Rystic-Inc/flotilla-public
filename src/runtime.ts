// Agent execution is separate from Boat's sandbox, files, network and billing APIs.
// Identifiers here are opaque runtime identifiers; callers must not infer task
// completion from a launch receipt or successful message enqueue.
import { BoatClient, BoatError, type AgentEvent, type ConversationInfo, type PromptRequest, type PromptRun } from "./boat.ts";

export type RuntimeTellResult = { how: "steered" } | ({ how: "prompted" | "queued"; reset?: true } & PromptRun);

export interface AgentRuntime {
  readonly kind: string;
  readonly supportsConversationReset: boolean;
  tell?(worker: string, message: string, conversation?: string): Promise<RuntimeTellResult>;
  taskResult?(worker: string, prompt: string): Promise<{ text: string; error?: string }>;
  isTransientError?(error: unknown): boolean;
  prompt(worker: string, request: PromptRequest): Promise<PromptRun>;
  promptStatus(worker: string, prompt: string): Promise<PromptRun>;
  steer(worker: string, message: string, conversation?: string): Promise<unknown>;
  isIdleError(error: unknown): boolean;
  interrupt(worker: string, conversation?: string): Promise<void>;
  conversations(worker: string): Promise<ConversationInfo[]>;
  recentEvents(worker: string, conversation?: string, limit?: number): Promise<AgentEvent[]>;
  latestPrompt(worker: string, conversation?: string, pages?: number): Promise<Extract<AgentEvent, { kind: "prompt" }> | undefined>;
  events(worker: string, conversation?: string): Promise<AgentEvent[]>;
  stream(worker: string, options?: { promptId?: string; conversation?: string; cursor?: string; signal?: AbortSignal }): AsyncIterable<AgentEvent>;
  /** Confirm runtime cleanup before the containing sandbox is deleted. */
  release(worker: string): Promise<void>;
}

/** The existing Boat agent server. Sandbox provisioning remains in Fleet. */
export class BoatAgentRuntime implements AgentRuntime {
  readonly kind = "boat";
  readonly supportsConversationReset = true;
  private readonly boat: BoatClient;
  constructor(boat: BoatClient) { this.boat = boat; }
  prompt(worker: string, request: PromptRequest) { return this.boat.prompt(worker, request); }
  promptStatus(worker: string, prompt: string) { return this.boat.promptStatus(worker, prompt); }
  steer(worker: string, message: string, conversation?: string) { return this.boat.steer(worker, message, conversation); }
  isIdleError(error: unknown) { return error instanceof BoatError && error.status === 409; }
  interrupt(worker: string, conversation?: string) { return this.boat.interrupt(worker, conversation); }
  conversations(worker: string) { return this.boat.conversations(worker); }
  recentEvents(worker: string, conversation?: string, limit?: number) { return this.boat.recentEvents(worker, conversation, limit); }
  latestPrompt(worker: string, conversation?: string, pages?: number) { return this.boat.latestPrompt(worker, conversation, pages); }
  events(worker: string, conversation?: string) { return this.boat.events(worker, conversation); }
  stream(worker: string, options?: Parameters<BoatClient["stream"]>[1]) { return this.boat.stream(worker, options); }
  // Boat owns its integrated agent's lifetime; deleting the sandbox ends it.
  async release(_worker: string): Promise<void> {}
}
