import { test, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../src/cli.ts";
import { loadPrivateKey, publicKeyOf, setDevice } from "../src/common/device.ts";
import { openStore } from "../src/common/store.ts";
import { startFakeCanvas } from "./helpers/fake-canvas.ts";
import { startFakeHub, type FakeHub } from "./helpers/fake-hub.ts";
import { readerChannel } from "./helpers/browser.ts";
import { testEnv, captureIo, type TestEnv } from "./helpers/env.ts";

// Made-up course data.
const A = (id: number, name: string, due: string | null) => ({
  id, course_id: 101, name, due_at: due, html_url: `https://canvas.example.test/courses/101/assignments/${id}`,
  points_possible: 10, submission_types: ["online_upload"], workflow_state: "published", published: true,
});
const fc = await startFakeCanvas({
  cards: [{ id: "101", shortName: "Course A" }],
  groups: { "101": [{ id: 1, name: "Homework", assignments: [A(2001, "Worksheet 1", "2026-10-31T23:59:00-04:00")] }] },
  submissions: { "101": [{ id: 9001, assignment_id: 2001, workflow_state: "unsubmitted", submitted_at: null, excused: null }] },
});
after(() => fc.close());
// Hubs of failed tests are closed here too, so a failure never hangs the file.
const hubs: FakeHub[] = [];
after(() => Promise.allSettled(hubs.map((h) => h.close())));

interface Ctx { t: TestEnv; hub: FakeHub; claudeDir: string; env: Record<string, string | undefined> }

async function setup(estimates: unknown = { estimates: [{ id: "101:2001", minutes: 30 }] }): Promise<Ctx> {
  fc.mode = "signed-in";
  const t = testEnv();
  await main(["device", "init"], captureIo(t.env));
  const hub = await startFakeHub({ id: "dev-1", publicKey: await publicKeyOf(loadPrivateKey(t.env)!) });
  setDevice(t.env, "dev-1", hub.url);
  hubs.push(hub);
  const claudeDir = join(t.root, "claude");
  mkdirSync(claudeDir);
  writeFileSync(join(claudeDir, "reply.json"), JSON.stringify(estimates));
  const env = {
    ...t.env,
    OPS_PC_CANVAS_URL: fc.url,
    OPS_PC_BROWSER_CHANNEL: readerChannel(),
    OPS_PC_CANVAS_PROFILE: join(t.root, "profile"),
    OPS_PC_TZ: "America/New_York",
    FAKE_CLAUDE_DIR: claudeDir,
  };
  return { t, hub, claudeDir, env };
}

const run = async (env: Record<string, string | undefined>, ...args: string[]) => {
  const io = captureIo(env);
  const rc = await main(["canvas", ...args], io);
  return { rc, out: io.lines.join("\n"), err: io.errors.join("\n") };
};
const pending = (c: Ctx) => {
  const f = join(c.t.env.OPS_PC_HOME!, "state", "state.db");
  if (!existsSync(f)) return 0;
  const s = openStore(f);
  const n = s.pending("canvas").length;
  s.close();
  return n;
};

test("AC-7.1 run --print prints each Task and the counts, writes no outbox row and calls no hub", async () => {
  const c = await setup();
  await c.hub.close(); // hub switched off
  const r = await run(c.env, "run", "--print");
  assert.equal(r.rc, 0, r.err);
  assert.match(r.out, /Course A: Worksheet 1/);
  assert.match(r.out, /101:2001/);
  assert.match(r.out, /2026-11-01T03:59:00\.000Z/);
  assert.match(r.out, /open/);
  assert.match(r.out, /courses 1, assignments 1, tasks 1, unparsed 0/);
  assert.equal(pending(c), 0);
  assert.equal(c.hub.calls.length, 0);
});

test("AC-7.2 run twice: the hub holds each task once and status shows seen and delivered", async () => {
  const c = await setup();
  assert.equal((await run(c.env, "run")).rc, 0);
  const r2 = await run(c.env, "run");
  assert.equal(r2.rc, 0, r2.err);
  assert.deepEqual([...c.hub.tasks.keys()], ["canvas|101:2001"]);
  const t = c.hub.tasks.get("canvas|101:2001")!;
  assert.equal(t.title, "Course A: Worksheet 1");
  assert.equal(t.estimate_min, 30);
  const s = await run(c.env, "status");
  assert.equal(s.rc, 0, s.err);
  assert.match(s.out, /seen 1/);
  assert.match(s.out, /delivered 1/);
  assert.match(s.out, /pending 0/);
  await c.hub.close();
});

test("AC-7.3 a sign-in page: exit 0 with a signed-out line, no assignment queued or delivered, one hub call, status shows it", async () => {
  const c = await setup();
  fc.mode = "login";
  const r = await run(c.env, "run");
  fc.mode = "signed-in";
  assert.equal(r.rc, 0, r.err);
  assert.match(r.err, /signed out/);
  assert.equal(pending(c), 0);
  // pc-agents-more AC-3.3: only the feed-health task goes to the hub.
  assert.deepEqual(c.hub.calls.map((t) => t.source_id.split(":")[0]), ["feed-health"]);
  const s = await run(c.env, "status");
  assert.match(s.out, /signed out/);
  await c.hub.close();
});

test("AC-7.3 signed out with the hub down: rc 1 and the task stays pending; a later run with the hub up delivers it and exits 0", async () => {
  const c = await setup();
  fc.mode = "login";
  c.hub.respond = () => 500;
  const r1 = await run(c.env, "run");
  assert.equal(r1.rc, 1);
  assert.equal(pending(c), 1);
  c.hub.respond = () => null;
  const r2 = await run(c.env, "run");
  fc.mode = "signed-in";
  assert.equal(r2.rc, 0, r2.err);
  assert.equal(pending(c), 0);
  assert.deepEqual(c.hub.calls.map((t) => t.source_id.split(":")[0]), ["feed-health"]);
  await c.hub.close();
});

test("AC-7.3 canvas probe signed out still exits 1", async () => {
  const c = await setup();
  fc.mode = "login";
  const r = await run(c.env, "probe");
  fc.mode = "signed-in";
  assert.equal(r.rc, 1);
  await c.hub.close();
});

test("AC-7.4 the model fails: estimate_min is null for new tasks and an earlier cached estimate is kept", async () => {
  const c = await setup();
  assert.equal((await run(c.env, "run")).rc, 0);
  const saved = fc.data.groups["101"];
  const savedSubs = fc.data.submissions!["101"];
  fc.data.groups["101"] = [{ id: 1, name: "Homework", assignments: [A(2001, "Worksheet 1", null), A(2002, "Worksheet 2", null)] }];
  fc.data.submissions!["101"] = [...savedSubs, { id: 9002, assignment_id: 2002, workflow_state: "unsubmitted", submitted_at: null, excused: null }];
  try {
    const r = await run({ ...c.env, FAKE_CLAUDE_MODE: "exit" }, "run");
    assert.equal(r.rc, 0, r.err);
  } finally {
    fc.data.groups["101"] = saved;
    fc.data.submissions!["101"] = savedSubs;
  }
  assert.equal(c.hub.tasks.get("canvas|101:2001")?.estimate_min, 30, "cached estimate kept");
  assert.equal(c.hub.tasks.get("canvas|101:2002")?.estimate_min, null, "new task without an estimate");
  await c.hub.close();
});

test("AC-7.5 the hub is down: the outbox holds the tasks and status shows them pending; the next run delivers", async () => {
  const c = await setup();
  setDevice(c.t.env, "dev-1", "http://127.0.0.1:9");
  await run(c.env, "run");
  assert.equal(pending(c), 1);
  assert.match((await run(c.env, "status")).out, /pending 1/);
  setDevice(c.t.env, "dev-1", c.hub.url);
  const r = await run(c.env, "run");
  assert.equal(r.rc, 0, r.err);
  assert.equal(pending(c), 0);
  assert.ok(c.hub.tasks.has("canvas|101:2001"));
  await c.hub.close();
});

test("AC-3.2 a canvas run posts feed health for canvas with its task count", async () => {
  const c = await setup();
  assert.equal((await run(c.env, "run")).rc, 0);
  const h = c.hub.reports.filter((r) => r.path === "/d/v1/feeds/health").map((r) => r.body as Record<string, unknown>);
  assert.equal(h.length, 1);
  assert.equal(h[0].feed, "canvas");
  assert.equal(h[0].items, 1);
  assert.ok(h[0].last_success_at);
  await c.hub.close();
});

test("AC-4.2 the canvas estimate call is reported as role qol, agent qol:canvas", async () => {
  const c = await setup();
  assert.equal((await run(c.env, "run")).rc, 0);
  const runs = c.hub.reports.filter((r) => r.path === "/d/v1/runs").map((r) => r.body as Record<string, unknown>);
  assert.deepEqual(runs.map((r) => [r.role, r.agent]), [["qol", "qol:canvas"]]);
  await c.hub.close();
});

test("AC-3.2 a canvas delivery error reaches feed health without the hub's detail", async () => {
  const c = await setup();
  c.hub.respond = () => 500;
  assert.equal((await run(c.env, "run")).rc, 1);
  const h = c.hub.reports.filter((r) => r.path === "/d/v1/feeds/health").map((r) => r.body as Record<string, unknown>);
  assert.equal(h.length, 1);
  assert.equal(h[0].last_error, "delivery stopped: hub 500 forced");
  await c.hub.close();
});

const canvasHealth = (c: Ctx) => c.hub.reports.filter((r) => r.path === "/d/v1/feeds/health").map((r) => r.body as Record<string, unknown>);

test("AC-3.2 a signed-out canvas run posts health with the signed-out error", async () => {
  const c = await setup();
  fc.mode = "login";
  const r = await run(c.env, "run");
  fc.mode = "signed-in";
  assert.equal(r.rc, 0, r.err);
  const h = canvasHealth(c);
  assert.equal(h.length, 1);
  assert.match(String(h[0].last_error), /signed out/);
  assert.equal(h[0].items, 0);
  await c.hub.close();
});

test("AC-3.2 a canvas run that cannot read Canvas posts health with the read error", async () => {
  const c = await setup();
  await run(c.env, "run").catch(() => null);
  await run({ ...c.env, OPS_PC_CANVAS_URL: "http://127.0.0.1:9" }, "run").catch(() => null);
  const h = canvasHealth(c);
  assert.equal(h.length, 2);
  assert.ok(h[1].last_success_at);
  assert.ok(h[1].last_error_at);
  assert.match(String(h[1].last_error), /Canvas/);
  await c.hub.close();
});

test("done-when: a hub that answers 500 to reports leaves the canvas run's exit code and output unchanged", async () => {
  const a = await setup();
  const ok = await run(a.env, "run");
  const b = await setup();
  b.hub.reportStatus = 500;
  const bad = await run(b.env, "run");
  assert.equal(bad.rc, ok.rc);
  assert.equal(bad.out, ok.out);
  assert.equal(b.hub.reports.length, 2);
  await a.hub.close();
  await b.hub.close();
});
