import { test, after, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { main } from "../src/cli.ts";
import { loadPrivateKey, publicKeyOf, setDevice } from "../src/common/device.ts";
import { reportFeedHealth, reportRun } from "../src/common/report.ts";
import { testEnv, captureIo, type TestEnv } from "./helpers/env.ts";
import { startFakeHub, type FakeHub } from "./helpers/fake-hub.ts";

// Hubs of failed tests are closed here too, so a failure never hangs the file.
const hubs: FakeHub[] = [];
after(() => Promise.allSettled(hubs.map((h) => h.close())));

async function setup(): Promise<{ t: TestEnv; hub: FakeHub }> {
  const t = testEnv();
  await main(["device", "init"], captureIo(t.env));
  const hub = await startFakeHub({ id: "dev-1", publicKey: await publicKeyOf(loadPrivateKey(t.env)!) });
  hubs.push(hub);
  setDevice(t.env, "dev-1", hub.url);
  return { t, hub };
}

function stderrLines(ctx: TestContext): string[] {
  const lines: string[] = [];
  ctx.mock.method(process.stderr, "write", (s: string | Uint8Array) => {
    lines.push(String(s));
    return true;
  });
  return lines;
}

const RUN = {
  started_at: "2026-12-05T10:00:00.000Z",
  ended_at: "2026-12-05T10:00:05.000Z",
  outcome: "done" as const,
  model: "claude-sonnet-4-5",
  input_tokens: 120,
  output_tokens: 30,
  cache_read_tokens: 7,
  cache_write_tokens: 3,
  cost_usd: 0.0123,
  num_turns: 1,
  duration_ms: 5000,
};

test("AC-1.1 reportRun posts one signed run with role qol and agent qol:<feed>", async () => {
  const { t, hub } = await setup();
  await reportRun(t.env, "scholarships", RUN);
  assert.equal(hub.refused, 0);
  const runs = hub.reports.filter((r) => r.path === "/d/v1/runs");
  assert.equal(runs.length, 1);
  const body = runs[0].body as Record<string, unknown>;
  assert.match(String(body.run_key), /^qol-scholarships-[0-9a-f-]{36}$/);
  const { run_key: _k, ...rest } = body;
  assert.deepEqual(rest, { role: "qol", agent: "qol:scholarships", ...RUN });
  await hub.close();
});

test("AC-1.2 reportFeedHealth posts one signed health row", async () => {
  const { t, hub } = await setup();
  const h = { last_success_at: RUN.ended_at, last_error_at: RUN.started_at, last_error: "hub 500", items: 4 };
  await reportFeedHealth(t.env, "email", h);
  const rows = hub.reports.filter((r) => r.path === "/d/v1/feeds/health");
  assert.deepEqual(rows.map((r) => r.body), [{ feed: "email", ...h }]);
  await hub.close();
});

test("AC-1.3 a hub 500 is logged once per call and never thrown", async (ctx) => {
  const { t, hub } = await setup();
  hub.reportStatus = 500;
  const lines = stderrLines(ctx);
  await reportRun(t.env, "canvas", RUN);
  await reportFeedHealth(t.env, "canvas", { items: 1 });
  ctx.mock.restoreAll();
  assert.deepEqual(lines, ["qol report: canvas 500\n", "qol report: canvas 500\n"]);
  await hub.close();
});

test("AC-1.3 an unreachable hub is logged once per call and never thrown", async (ctx) => {
  const { t, hub } = await setup();
  await hub.close();
  const lines = stderrLines(ctx);
  await reportRun(t.env, "email", RUN);
  await reportFeedHealth(t.env, "email", { items: 0 });
  ctx.mock.restoreAll();
  assert.deepEqual(lines, ["qol report: email unreachable\n", "qol report: email unreachable\n"]);
});

test("AC-1.4 without a device key or device id nothing is sent or logged", async (ctx) => {
  const t = testEnv();
  let calls = 0;
  const f = (async () => {
    calls++;
    return new Response("{}");
  }) as typeof fetch;
  const lines = stderrLines(ctx);
  setDevice(t.env, "dev-1", "http://127.0.0.1:9");
  await reportRun(t.env, "email", RUN, f);
  const t2 = testEnv();
  await main(["device", "init"], captureIo(t2.env));
  await reportFeedHealth(t2.env, "email", { items: 0 }, f);
  ctx.mock.restoreAll();
  assert.equal(calls, 0);
  assert.deepEqual(lines, []);
});
