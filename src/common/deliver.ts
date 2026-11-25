// Sends the outbox to POST /d/v1/tasks/upsert. A row is delivered only when the hub accepts it.
import type { Store } from "./store.ts";
import type { Env } from "./paths.ts";

export interface DeliverResult {
  delivered: number;
  pending: number;
  /** Set when delivery stopped early (hub down, bad proof, not set up). */
  error: string | null;
}

export async function deliver(store: Store, agent: string, env: Env, f: typeof fetch = fetch): Promise<DeliverResult> {
  throw new Error("not implemented");
}
