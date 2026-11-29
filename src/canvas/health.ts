// Feed health: a failed or zero-result Canvas run is reported to the hub as one important Task the website
// shows (controller A 2, 2026-11-25). One incident per run of failures: the first failure's time names it, later
// failures update it (reportFailure re-queues it; reportSignedOut does so only when it is new or its text changed), and the next good run upserts it done. A later failure opens a new incident, because the
// hub never reopens a done task by upsert (contract v2.1).
import type { TaskInput } from "@ops-hub/client";
import type { Store } from "../common/store.ts";

const AGENT = "canvas";
const INCIDENT = "health:incident";

interface Incident {
  since: string;
  runs_failed: number;
  last_error: string;
  last_failed_at: string;
}

function readIncident(store: Store): Incident | null {
  const raw = store.getState(AGENT, INCIDENT);
  try {
    return raw ? (JSON.parse(raw) as Incident) : null;
  } catch {
    return null;
  }
}

function task(i: Incident, status: "open" | "done"): TaskInput {
  return {
    source: "canvas",
    source_id: `feed-health:${i.since}`,
    lane: "personal",
    kind: "personal",
    title: `Canvas feed failed: ${i.last_error.slice(0, 120)}`,
    url: null,
    due_at: null,
    estimate_min: null,
    status,
    important: true,
    meta: { feed_health: true, error: i.last_error, runs_failed: i.runs_failed, since: i.since, last_failed_at: i.last_failed_at },
  };
}

/** Queues the open incident task for a failed run. `error` is this repo's fixed error text (no page content). */
export function reportFailure(store: Store, error: string, at = new Date().toISOString(), onlyIfChanged = false): void {
  const prev = readIncident(store);
  const i: Incident = { since: prev?.since ?? at, runs_failed: (prev?.runs_failed ?? 0) + 1, last_error: error, last_failed_at: at };
  store.setState(AGENT, INCIDENT, JSON.stringify(i));
  if (onlyIfChanged && prev && prev.last_error === error) return;
  store.queue(AGENT, task(i, "open"));
}

/** A signed-out run: updates the counters, but queues the hub task only for a new incident or a changed error. */
export function reportSignedOut(store: Store, error: string, at = new Date().toISOString()): void {
  reportFailure(store, error, at, true);
}

/** After a good read: queues the open incident as done and forgets it. No incident, nothing queued. */
export function reportRecovered(store: Store): void {
  const i = readIncident(store);
  if (!i) return;
  store.queue(AGENT, task(i, "done"));
  store.setState(AGENT, INCIDENT, null);
}
