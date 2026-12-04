import { test } from "node:test";
import assert from "node:assert/strict";
import { statSync } from "node:fs";
import { join } from "node:path";
import { paths } from "../src/common/paths.ts";
import { openStore } from "../src/common/store.ts";
import { tempDir } from "./helpers/tmp.ts";
import { task } from "./helpers/tasks.ts";

test("AC-2.1 default paths follow XDG, OPS_PC_HOME overrides both", () => {
  const p = paths({ HOME: "/home/u" });
  assert.equal(p.stateDir, "/home/u/.local/share/ops-qol-agents");
  assert.equal(p.configDir, "/home/u/.config/ops-qol-agents");
  assert.equal(p.dbFile, "/home/u/.local/share/ops-qol-agents/state.db");
  const x = paths({ HOME: "/home/u", XDG_DATA_HOME: "/d", XDG_CONFIG_HOME: "/c" });
  assert.equal(x.stateDir, "/d/ops-qol-agents");
  assert.equal(x.configDir, "/c/ops-qol-agents");
  const o = paths({ HOME: "/home/u", XDG_DATA_HOME: "/d", OPS_PC_HOME: "/o" });
  assert.equal(o.stateDir, "/o/state");
  assert.equal(o.configDir, "/o/config");
  assert.equal(o.dbFile, "/o/state/state.db");
});

test("AC-2.2 queuing the same task twice keeps one row with the newer body", () => {
  const s = openStore(join(tempDir(), "s", "state.db"));
  s.queue("canvas", task({ title: "old" }));
  s.queue("canvas", task({ title: "new" }));
  const rows = s.pending("canvas");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].body.title, "new");
  s.close();
});

test("AC-2.3 a delivered row queued again is pending again with the new body", () => {
  const s = openStore(join(tempDir(), "s", "state.db"));
  s.queue("canvas", task());
  const [r] = s.pending("canvas");
  s.markDelivered(r.source, r.source_id, r.version);
  assert.equal(s.pending("canvas").length, 0);
  s.queue("canvas", task({ status: "done" }));
  const again = s.pending("canvas");
  assert.equal(again.length, 1);
  assert.equal(again[0].body.status, "done");
  assert.equal(again[0].delivered_at, null);
});

test("AC-2.3 markDelivered with a stale version leaves the newer body pending", () => {
  const s = openStore(join(tempDir(), "s", "state.db"));
  s.queue("canvas", task({ title: "v1" }));
  const [r] = s.pending("canvas");
  s.queue("canvas", task({ title: "v2" }));
  s.markDelivered(r.source, r.source_id, r.version);
  const rows = s.pending("canvas");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].body.title, "v2");
});

test("AC-2.4 last run per scope comes back with the agent's pending count", () => {
  const s = openStore(join(tempDir(), "s", "state.db"));
  s.queue("canvas", task({ source_id: "1:1" }));
  s.queue("canvas", task({ source_id: "1:2" }));
  s.queue("email", task({ source: "gmail", source_id: "t1", kind: "email" }));
  s.recordRun({ agent: "canvas", scope: "canvas", started_at: "2026-11-25T01:00:00Z", finished_at: "2026-11-25T01:01:00Z", seen: 5, delivered: 0, error: "hub down" });
  s.recordRun({ agent: "canvas", scope: "canvas", started_at: "2026-11-25T02:00:00Z", finished_at: "2026-11-25T02:01:00Z", seen: 7, delivered: 3, error: null });
  const runs = s.lastRuns("canvas");
  assert.equal(runs.length, 1);
  assert.deepEqual(runs[0], { agent: "canvas", scope: "canvas", started_at: "2026-11-25T02:00:00Z", finished_at: "2026-11-25T02:01:00Z", seen: 7, delivered: 3, error: null, pending: 2 });
  assert.deepEqual(s.lastRuns("scholarships"), []);
});

test("AC-2.4 markError keeps the row pending and records the error", () => {
  const s = openStore(join(tempDir(), "s", "state.db"));
  s.queue("canvas", task());
  s.markError("canvas", "101:2001", "422 bad body");
  const [r] = s.pending("canvas");
  assert.equal(r.last_error, "422 bad body");
});

test("AC-2.4 per-agent state is stored and cleared", () => {
  const s = openStore(join(tempDir(), "s", "state.db"));
  assert.equal(s.getState("email", "cursor:school"), null);
  s.setState("email", "cursor:school", "1700000000");
  assert.equal(s.getState("email", "cursor:school"), "1700000000");
  assert.equal(s.getState("canvas", "cursor:school"), null);
  s.setState("email", "cursor:school", null);
  assert.equal(s.getState("email", "cursor:school"), null);
});

test("AC-2.5 the state dir is 0700 and the db file 0600", () => {
  const dir = join(tempDir(), "state");
  const s = openStore(join(dir, "state.db"));
  s.queue("canvas", task());
  s.close();
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  assert.equal(statSync(join(dir, "state.db")).mode & 0o777, 0o600);
});
