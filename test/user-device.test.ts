import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { main } from "../src/cli.ts";
import { deliver } from "../src/common/deliver.ts";
import { deviceLane, loadPrivateKey, publicKeyOf, setDevice } from "../src/common/device.ts";
import { openStore } from "../src/common/store.ts";
import { startFakeHub, type FakeHub } from "./helpers/fake-hub.ts";
import { testEnv, captureIo } from "./helpers/env.ts";
import { task } from "./helpers/tasks.ts";

const hubs: FakeHub[] = [];
after(() => Promise.allSettled(hubs.map((h) => h.close())));

/** The host part as ops-controller's device_name() makes it. */
const HOST = hostname().split(".")[0].toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "") || "device";

async function run(env: Record<string, string | undefined>, ...args: string[]) {
  const io = captureIo(env);
  const rc = await main(args, io);
  return { rc, out: io.lines.join("\n"), err: io.errors.join("\n") };
}

test("AC-1.1 device init names the device ops-qol-agents:<user>@<host>, the user cleaned like ops-controller", async () => {
  const t = testEnv();
  const r = await run({ ...t.env, USER: "Milo S", LOGNAME: "other" }, "device", "init");
  assert.equal(r.rc, 0, r.err);
  assert.ok(r.out.split("\n").includes(`name: ops-qol-agents:milo-s@${HOST}`), r.out);

  const t2 = testEnv();
  const r2 = await run({ ...t2.env, USER: undefined, LOGNAME: "Work.User" }, "device", "init");
  assert.equal(r2.rc, 0, r2.err);
  assert.ok(r2.out.split("\n").includes(`name: ops-qol-agents:work.user@${HOST}`), r2.out);
  assert.match(r2.out, /"name": "ops-qol-agents:work\.user@/);
});

test("AC-1.2 device init --lane work keeps lane work in this user's config; the default is personal", async () => {
  const t = testEnv();
  const r = await run(t.env, "device", "init", "--lane", "work");
  assert.equal(r.rc, 0, r.err);
  assert.match(r.out, /^lane: work$/m);
  assert.match(r.out, /"lane": "work"/);
  const cfg = JSON.parse(readFileSync(join(t.env.OPS_PC_HOME!, "config", "config.json"), "utf8"));
  assert.equal(cfg.lane, "work");
  assert.equal(deviceLane(t.env), "work");
  assert.match((await run(t.env, "device", "show")).out, /^lane: work$/m);

  const t2 = testEnv();
  const r2 = await run(t2.env, "device", "init");
  assert.equal(r2.rc, 0, r2.err);
  assert.match(r2.out, /^lane: personal$/m);
  assert.equal(deviceLane(t2.env), "personal");

  const t3 = testEnv();
  const r3 = await run(t3.env, "device", "init", "--lane", "home");
  assert.equal(r3.rc, 2);
  assert.match(r3.err, /personal or work/);
  assert.equal(loadPrivateKey(t3.env), null, "a refused init stored a key");
});

test("AC-1.3 with lane work, every Task the outbox delivers carries lane work", async () => {
  const t = testEnv();
  assert.equal((await run(t.env, "device", "init", "--lane", "work")).rc, 0);
  const hub = await startFakeHub({ id: "dev-w", publicKey: await publicKeyOf(loadPrivateKey(t.env)!) });
  hubs.push(hub);
  setDevice(t.env, "dev-w", hub.url);
  const store = openStore(join(t.env.OPS_PC_HOME!, "state", "state.db"));
  try {
    store.queue("canvas", task({ source_id: "1:1" }));
    store.queue("gmail", task({ source: "gmail", source_id: "th-1", kind: "email" }));
    assert.equal((await deliver(store, "canvas", t.env)).delivered, 1);
    assert.equal((await deliver(store, "gmail", t.env)).delivered, 1);
  } finally {
    store.close();
  }
  assert.equal(hub.calls.length, 2);
  assert.deepEqual(hub.calls.map((c) => c.lane), ["work", "work"]);
});

test("AC-1.3 the concierge's capture_task uses the configured lane", async () => {
  const t = testEnv();
  assert.equal((await run(t.env, "device", "init", "--lane", "work")).rc, 0);
  const hub = await startFakeHub({ id: "dev-w", publicKey: await publicKeyOf(loadPrivateKey(t.env)!) });
  hubs.push(hub);
  setDevice(t.env, "dev-w", hub.url);
  const claudeDir = join(t.root, "claude");
  mkdirSync(claudeDir);
  writeFileSync(join(claudeDir, "reply-1.json"), JSON.stringify({ say: "OK.", actions: [{ name: "capture_task", args: { title: "Buy stamps" } }] }));
  const r = await run({ ...t.env, FAKE_CLAUDE_DIR: claudeDir }, "concierge", "ask", "--conversation", "c1", "add buy stamps");
  assert.equal(r.rc, 0, r.err);
  const up = hub.calls.find((c) => c.title === "Buy stamps");
  assert.ok(up, JSON.stringify(hub.requests));
  assert.equal(up.lane, "work");
});

test("AC-1.2 --lane=work is read like --lane work; --lane with no value exits 2", async () => {
  const t = testEnv();
  const r = await run(t.env, "device", "init", "--lane=work");
  assert.equal(r.rc, 0, r.err);
  assert.equal(deviceLane(t.env), "work");

  const t2 = testEnv();
  const r2 = await run(t2.env, "device", "init", "--lane");
  assert.equal(r2.rc, 2);
  assert.equal(loadPrivateKey(t2.env), null, "a refused init stored a key");
});

test("AC-1.2 an unknown lane in config.json is an error naming config.json, not a silent personal", async () => {
  const t = testEnv();
  mkdirSync(join(t.env.OPS_PC_HOME!, "config"), { recursive: true });
  writeFileSync(join(t.env.OPS_PC_HOME!, "config", "config.json"), JSON.stringify({ lane: "Work" }));
  assert.throws(() => deviceLane(t.env), /config\.json/);
});
