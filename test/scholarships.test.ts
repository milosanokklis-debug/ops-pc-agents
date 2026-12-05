import { test, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../src/cli.ts";
import { loadPrivateKey, publicKeyOf, setDevice } from "../src/common/device.ts";
import { startFakeHub, type FakeHub } from "./helpers/fake-hub.ts";
import { testEnv, captureIo } from "./helpers/env.ts";

// Made-up scholarships and criteria.
const SAMPLE = "# Criteria\n- Undergraduate in Vermont\n- Computer science major\n";
const M1 = { name: "Example STEM Award", link: "https://scholarships.example.test/stem?utm_source=x", deadline: "2026-12-15", reason: "Open to Vermont CS undergraduates." };
const M2 = { name: "Sample Tech Grant", link: "https://grants.example.test/tech/", deadline: "2027-01-31T17:00:00Z", reason: "For computer science majors." };

const hubs: FakeHub[] = [];
after(() => Promise.allSettled(hubs.map((h) => h.close())));

async function setup(reply: unknown = { matches: [M1, M2] }) {
  const t = testEnv();
  await main(["device", "init"], captureIo(t.env));
  const hub = await startFakeHub({ id: "dev-1", publicKey: await publicKeyOf(loadPrivateKey(t.env)!) });
  hubs.push(hub);
  setDevice(t.env, "dev-1", hub.url);
  const claudeDir = join(t.root, "claude");
  mkdirSync(claudeDir);
  writeFileSync(join(claudeDir, "reply.json"), JSON.stringify(reply));
  const criteria = join(t.root, "criteria.md");
  writeFileSync(criteria, SAMPLE);
  const env = { ...t.env, FAKE_CLAUDE_DIR: claudeDir, OPS_PC_SCHOLARSHIP_CRITERIA: criteria, ANTHROPIC_API_KEY: "sk-should-not-pass" };
  return { hub, env, claudeDir };
}
const run = async (env: Record<string, string | undefined>, ...args: string[]) => {
  const io = captureIo(env);
  const rc = await main(["scholarships", ...args], io);
  return { rc, out: io.lines.join("\n"), err: io.errors.join("\n") };
};
const setReply = (dir: string, r: unknown) => writeFileSync(join(dir, "reply.json"), JSON.stringify(r));

test("AC-4.1 the repo's criteria.md is a template: run refuses, names the file and calls no model", async () => {
  const { env, claudeDir } = await setup();
  const r = await run({ ...env, OPS_PC_SCHOLARSHIP_CRITERIA: undefined }, "run");
  assert.equal(r.rc, 1);
  assert.match(r.err, /criteria\.md/);
  assert.match(r.err, /fill/i);
  assert.ok(!existsSync(join(claudeDir, "count")), "model was called");
  assert.match(readFileSync(join(import.meta.dirname, "..", "scholarships", "criteria.md"), "utf8"), /TEMPLATE/);
});

test("AC-4.2 matches become application tasks with link, deadline and a one-line reason", async () => {
  const { hub, env } = await setup();
  const r = await run(env, "run");
  assert.equal(r.rc, 0, r.err);
  assert.equal(hub.calls.length, 2);
  for (const t of hub.calls) {
    assert.equal(t.source, "scholarship");
    assert.equal(t.kind, "application");
    assert.equal(t.lane, "personal");
    assert.equal(t.status, "open");
    assert.match(t.source_id, /^[0-9a-f]{32}$/);
  }
  const a = hub.calls.find((t) => t.title === "Example STEM Award")!;
  assert.equal(a.url, "https://scholarships.example.test/stem");
  assert.equal(a.due_at, "2026-12-15T23:59:00.000Z");
  assert.equal(a.meta.reason, "Open to Vermont CS undergraduates.");
  const b = hub.calls.find((t) => t.title === "Sample Tech Grant")!;
  assert.equal(b.due_at, "2027-01-31T17:00:00.000Z");
  assert.equal(b.url, "https://grants.example.test/tech");
});

test("AC-4.3 a second run with the same links (tracking params, slash, case of host differ) sends nothing new", async () => {
  const { hub, env, claudeDir } = await setup();
  assert.equal((await run(env, "run")).rc, 0);
  setReply(claudeDir, { matches: [
    { ...M1, link: "https://Scholarships.Example.test/stem/?utm_campaign=y#top" },
    { ...M2, link: "https://grants.example.test/tech" },
    { name: "New Fund", link: "https://new.example.test/fund", deadline: null, reason: "New." },
  ] });
  const r = await run(env, "run");
  assert.equal(r.rc, 0, r.err);
  assert.equal(hub.calls.length, 3);
  assert.equal(hub.calls[2].title, "New Fund");
  assert.equal(hub.calls[2].due_at, null);
  // Known links are given to the model so it looks for new ones.
  assert.match(readFileSync(join(claudeDir, "stdin"), "utf8"), /scholarships\.example\.test\/stem/);
});

test("AC-4.4 a non-https link is dropped, a bad date becomes null, a long multi-line reason is cut to one line", async () => {
  const { hub, env } = await setup({ matches: [
    { name: "Plain", link: "http://plain.example.test/x", deadline: "2026-12-01", reason: "x" },
    { name: "Script", link: "javascript:alert(1)", deadline: null, reason: "x" },
    { name: "Odd date", link: "https://odd.example.test/a", deadline: "next spring", reason: "line one\nline two " + "z".repeat(400) },
  ] });
  assert.equal((await run(env, "run")).rc, 0);
  assert.equal(hub.calls.length, 1);
  const t = hub.calls[0];
  assert.equal(t.title, "Odd date");
  assert.equal(t.due_at, null);
  const reason = String(t.meta.reason);
  assert.ok(!reason.includes("\n"));
  assert.ok(reason.length <= 200, `reason ${reason.length}`);
  assert.match(reason, /^line one line two/);
});

test("AC-4.5 run --print prints matches and sends or stores nothing; status reads the outbox only", async () => {
  const { hub, env } = await setup();
  const p = await run(env, "run", "--print");
  assert.equal(p.rc, 0, p.err);
  assert.match(p.out, /Example STEM Award/);
  assert.equal(hub.requests.length, 0);
  const s0 = await run(env, "status");
  assert.match(s0.out, /no runs yet/);
  assert.equal((await run(env, "run")).rc, 0);
  await hub.close();
  const s = await run(env, "status");
  assert.equal(s.rc, 0);
  assert.match(s.out, /seen 2\s+new 2\s+delivered 2\s+pending 0/);
});

test("AC-4.6 the model gets only WebSearch and WebFetch, and no API key", async () => {
  const { env, claudeDir } = await setup();
  assert.equal((await run(env, "run")).rc, 0);
  const argv = readFileSync(join(claudeDir, "argv"), "utf8").split("\n");
  assert.equal(argv[argv.indexOf("--tools") + 1], "WebSearch,WebFetch");
  assert.equal(argv[argv.indexOf("--allowedTools") + 1], "WebSearch,WebFetch");
  assert.doesNotMatch(readFileSync(join(claudeDir, "env"), "utf8"), /ANTHROPIC_API_KEY/);
  assert.match(readFileSync(join(claudeDir, "stdin"), "utf8"), /Computer science major/);
});

const healthOf = (hub: FakeHub) => hub.reports.filter((r) => r.path === "/d/v1/feeds/health").map((r) => r.body as Record<string, unknown>);

test("AC-3.1 each run posts feed health; a failure keeps the last success and adds the error", async () => {
  const { hub, env } = await setup();
  assert.equal((await run(env, "run")).rc, 0);
  assert.equal((await run({ ...env, FAKE_CLAUDE_MODE: "exit" }, "run")).rc, 1);
  const [first, second] = healthOf(hub);
  assert.equal(healthOf(hub).length, 2);
  assert.equal(first.feed, "scholarships");
  assert.equal(first.items, 2);
  assert.ok(first.last_success_at);
  assert.equal(first.last_error_at, undefined);
  assert.equal(second.feed, "scholarships");
  assert.equal(second.last_success_at, first.last_success_at);
  assert.ok(Date.parse(String(second.last_error_at)) >= Date.parse(String(first.last_success_at)));
  assert.match(String(second.last_error), /claude -p failed/);
  assert.equal(second.items, 0);
});

test("AC-3.1 --print posts no feed health", async () => {
  const { hub, env } = await setup();
  assert.equal((await run(env, "run", "--print")).rc, 0);
  assert.equal(healthOf(hub).length, 0);
});

test("AC-4.2 the scholarships scout call is reported as role qol, agent qol:scholarships", async () => {
  const { hub, env } = await setup();
  assert.equal((await run(env, "run")).rc, 0);
  const runs = hub.reports.filter((r) => r.path === "/d/v1/runs").map((r) => r.body as Record<string, unknown>);
  assert.deepEqual(runs.map((r) => [r.role, r.agent]), [["qol", "qol:scholarships"]]);
});

test("done-when: a hub that answers 500 to reports leaves the scholarships run's exit code and output unchanged", async () => {
  const a = await setup();
  const ok = await run(a.env, "run");
  const b = await setup();
  b.hub.reportStatus = 500;
  const bad = await run(b.env, "run");
  assert.equal(bad.rc, ok.rc);
  assert.equal(bad.out, ok.out);
  assert.equal(b.hub.reports.length, 2);
});
