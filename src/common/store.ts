// The local store: one SQLite file holding the outbox, run history and small per-agent state.
import { chmodSync, closeSync, existsSync, mkdirSync, openSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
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
  /** State entries whose key starts with the prefix, as [key, value], by key. */
  listState(agent: string, prefix: string): [string, string][];
  close(): void;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS outbox (
  source TEXT NOT NULL, source_id TEXT NOT NULL, agent TEXT NOT NULL, body TEXT NOT NULL,
  version INTEGER NOT NULL, queued_at TEXT NOT NULL, delivered_at TEXT, last_error TEXT,
  PRIMARY KEY (source, source_id));
CREATE TABLE IF NOT EXISTS runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT, agent TEXT NOT NULL, scope TEXT NOT NULL,
  started_at TEXT NOT NULL, finished_at TEXT NOT NULL, seen INTEGER NOT NULL, delivered INTEGER NOT NULL, error TEXT);
CREATE TABLE IF NOT EXISTS state (
  agent TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (agent, key));
`;

type Raw = Omit<OutboxRow, "body"> & { body: string };

export function openStore(dbFile: string): Store {
  const dir = dirname(dbFile);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  if (!existsSync(dbFile)) closeSync(openSync(dbFile, "a", 0o600));
  chmodSync(dbFile, 0o600);
  const db = new DatabaseSync(dbFile);
  db.exec("PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;");
  db.exec(SCHEMA);
  const now = () => new Date().toISOString();
  const row = (r: Raw): OutboxRow => ({ ...r, body: JSON.parse(r.body) as TaskInput });

  return {
    queue(agent, t) {
      db.prepare(
        `INSERT INTO outbox (source, source_id, agent, body, version, queued_at, delivered_at, last_error)
         VALUES (?, ?, ?, ?, 1, ?, NULL, NULL)
         ON CONFLICT (source, source_id) DO UPDATE SET agent=excluded.agent, body=excluded.body,
           version=outbox.version+1, queued_at=excluded.queued_at, delivered_at=NULL, last_error=NULL`,
      ).run(t.source, t.source_id, agent, JSON.stringify(t), now());
    },
    pending(agent) {
      const sql = "SELECT * FROM outbox WHERE delivered_at IS NULL" + (agent ? " AND agent=?" : "") + " ORDER BY queued_at, source, source_id";
      const rows = (agent ? db.prepare(sql).all(agent) : db.prepare(sql).all()) as unknown as Raw[];
      return rows.map(row);
    },
    markDelivered(source, source_id, version) {
      db.prepare("UPDATE outbox SET delivered_at=?, last_error=NULL WHERE source=? AND source_id=? AND version=?").run(now(), source, source_id, version);
    },
    markError(source, source_id, error) {
      db.prepare("UPDATE outbox SET last_error=? WHERE source=? AND source_id=?").run(error, source, source_id);
    },
    recordRun(r) {
      db.prepare("INSERT INTO runs (agent, scope, started_at, finished_at, seen, delivered, error) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
        r.agent, r.scope, r.started_at, r.finished_at, r.seen, r.delivered, r.error,
      );
    },
    lastRuns(agent) {
      const pending = (db.prepare("SELECT COUNT(*) AS n FROM outbox WHERE agent=? AND delivered_at IS NULL").get(agent) as { n: number }).n;
      const runs = db
        .prepare(
          `SELECT agent, scope, started_at, finished_at, seen, delivered, error FROM runs
           WHERE id IN (SELECT MAX(id) FROM runs WHERE agent=? GROUP BY scope) ORDER BY scope`,
        )
        .all(agent) as unknown as RunRecord[];
      return runs.map((r) => ({ ...r, pending }));
    },
    getState(agent, key) {
      const r = db.prepare("SELECT value FROM state WHERE agent=? AND key=?").get(agent, key) as { value: string } | undefined;
      return r ? r.value : null;
    },
    setState(agent, key, value) {
      if (value === null) db.prepare("DELETE FROM state WHERE agent=? AND key=?").run(agent, key);
      else db.prepare("INSERT INTO state (agent, key, value) VALUES (?, ?, ?) ON CONFLICT (agent, key) DO UPDATE SET value=excluded.value").run(agent, key, value);
    },
    listState(agent, prefix) {
      const rows = db
        .prepare("SELECT key, value FROM state WHERE agent=? AND substr(key, 1, ?)=? ORDER BY key")
        .all(agent, prefix.length, prefix) as { key: string; value: string }[];
      return rows.map((r) => [r.key, r.value]);
    },
    close() {
      db.close();
    },
  };
}
