// The local store: one SQLite file holding the outbox, run history and small per-agent state.
import type { TaskInput } from "@ops-hub/client";

export interface OutboxRow {
  source: string;
  source_id: string;
  agent: string;
  body: TaskInput;
  /** Bumped on every queue(); markDelivered only clears the version it sent. */
  version: number;
  queued_at: string;
  delivered_at: string | null;
  last_error: string | null;
}

export interface RunRecord {
  agent: string;
  /** What the run covered: "canvas", or a mailbox label for email. */
  scope: string;
  started_at: string;
  finished_at: string;
  seen: number;
  delivered: number;
  error: string | null;
}

export interface LastRun extends RunRecord {
  pending: number;
}

export interface Store {
  queue(agent: string, task: TaskInput): void;
  pending(agent?: string): OutboxRow[];
  markDelivered(source: string, source_id: string, version: number): void;
  markError(source: string, source_id: string, error: string): void;
  recordRun(r: RunRecord): void;
  /** The latest run per scope for the agent, each with the agent's pending outbox count. */
  lastRuns(agent: string): LastRun[];
  getState(agent: string, key: string): string | null;
  setState(agent: string, key: string, value: string | null): void;
  close(): void;
}

export function openStore(dbFile: string): Store {
  throw new Error("not implemented");
}
