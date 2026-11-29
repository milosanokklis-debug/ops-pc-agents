import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { TaskInput } from "@ops-hub/client";
import { openStore } from "../src/common/store.ts";
import { main } from "../src/cli.ts";
import { loadPrivateKey, publicKeyOf, setDevice } from "../src/common/device.ts";
import { startFakeCanvas } from "./helpers/fake-canvas.ts";
import { startFakeHub, type FakeHub } from "./helpers/fake-hub.ts";
import { readerChannel } from "./helpers/browser.ts";
import { testEnv, captureIo } from "./helpers/env.ts";

// Made-up course data.
const A = { id: 2001, course_id: 101, name: "Worksheet 1", due_at: "2026-10-31T23:59:00-04:00", html_url: "https://canvas.example.test/courses/101/assignments/2001",
  points_possible: 10, submission_types: ["online_upload"], workflow_state: "published", published: true };
const fc = await startFakeCanvas({
  cards: [{ id: "101", shortName: "Course A" }],
  groups: { "101": [{ id: 1, name: "Homework", assignments: [A] }] },
  submissions: { "101": [{ id: 9001, assignment_id: 2001, workflow_state: "unsubmitted", submitted_at: null, excused: null }] },
});
after(() => fc.close());
const hubs: FakeHub[] = [];
after(() => Promise.allSettled(hubs.map((h) => h.close())));

async function setup() {
  fc.mode = "signed-in";
  fc.data.cards = [{ id: "101", shortName: "Course A" }];
  const t = testEnv();
  await main(["device", "init"], captureIo(t.env));
  const hub = await startFakeHub({ id: "dev-1", publicKey: await publicKeyOf(loadPrivateKey(t.env)!) });
  hubs.push(hub);
  setDevice(t.env, "dev-1", hub.url);
  const claudeDir = join(t.root, "claude");
  mkdirSync(claudeDir);
  writeFileSync(join(claudeDir, "reply.json"), JSON.stringify({ estimates: [] }));
  const env = { ...t.env, OPS_PC_CANVAS_URL: fc.url, OPS_PC_BROWSER_CHANNEL: readerChannel(), OPS_PC_CANVAS_PROFILE: join(t.root, "profile"), OPS_PC_TZ: "America/New_York", FAKE_CLAUDE_DIR: claudeDir };
  return { hub, env };
}
const canvasRun = async (env: Record<string, string | undefined>) => {
  const io = captureIo(env);
  return { rc: await main(["canvas", "run"], io), err: io.errors.join("\n") };
};
const health = (hub: FakeHub): TaskInput[] => hub.calls.filter((c) => c.source_id.startsWith("feed-health:"));

test("AC-3.3 a signed-out run reports one open, important feed-health task; a repeat sends nothing new", async () => {
  const { hub, env } = await setup();
  fc.mode = "login";
  const r1 = await canvasRun(env);
  assert.equal(r1.rc, 0, r1.err);
  const h = health(hub);
  assert.equal(h.length, 1);
  const t = h[0];
  assert.equal(t.source, "canvas");
  assert.match(t.source_id, /^feed-health:\d{4}-\d\d-\d\dT/);
  assert.equal(t.kind, "personal");
  assert.equal(t.lane, "personal");
  assert.equal(t.important, true);
  assert.equal(t.status, "open");
  assert.match(t.title, /Canvas/);
  assert.equal(t.meta.feed_health, true);
  assert.match(String(t.meta.error), /sign/i);
  const r2 = await canvasRun(env);
  assert.equal(r2.rc, 0, r2.err);
  assert.equal(health(hub).length, 1, "a repeat of the same sign-in error sends nothing new to the hub");
  const store = openStore(join((env as Record<string, string | undefined>).OPS_PC_HOME!, "state", "state.db"));
  const inc = JSON.parse(store.getState("canvas", "health:incident")!);
  store.close();
  assert.equal(inc.runs_failed, 2);
  const io = captureIo(env);
  await main(["canvas", "status"], io);
  assert.match(io.lines.join("\n"), /signed out/);
});

test("AC-3.4 a good run closes the incident; the next failure opens a new one", async () => {
  const { hub, env } = await setup();
  fc.mode = "login";
  assert.equal((await canvasRun(env)).rc, 0);
  const first = health(hub)[0].source_id;
  fc.mode = "signed-in";
  const ok = await canvasRun(env);
  assert.equal(ok.rc, 0, ok.err);
  const closed = health(hub).at(-1)!;
  assert.equal(closed.source_id, first);
  assert.equal(closed.status, "done");
  assert.ok(hub.tasks.has("canvas|101:2001"));
  const before = health(hub).length;
  assert.equal((await canvasRun(env)).rc, 0);
  assert.equal(health(hub).length, before, "a good run with no incident sends no health task");
  await new Promise((r) => setTimeout(r, 1100));
  fc.mode = "login";
  assert.equal((await canvasRun(env)).rc, 0);
  const again = health(hub).at(-1)!;
  assert.equal(again.status, "open");
  assert.notEqual(again.source_id, first);
});

test("AC-3.5 a run with zero courses reports feed health like a failure", async () => {
  const { hub, env } = await setup();
  fc.data.cards = [];
  assert.notEqual((await canvasRun(env)).rc, 0);
  const h = health(hub);
  assert.equal(h.length, 1);
  assert.match(String(h[0].meta.error), /no courses/);
  fc.data.cards = [{ id: "101", shortName: "Course A" }];
});
