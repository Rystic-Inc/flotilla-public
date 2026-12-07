// Messaging as the rest of flotilla sees it: messages between agents, read
// live. `relay/mailbox.ts` implements it through Boat alone (the default), and
// `relay/relaycast.ts` implements it against a hosted Agent Relay server.
export interface RelayMessage {
  id: string;
  from: string;
  /** An agent name for a direct message, or `#channel`. */
  to: string;
  text: string;
  at: number;
}

export interface RelayHub {
  status(): Promise<{ up: boolean; mode?: "mailbox" | "relay"; url?: string; agents?: string[] }>;
  recent(): Promise<RelayMessage[]>;
  onMessage(fn: (message: RelayMessage) => void): () => void;
}
