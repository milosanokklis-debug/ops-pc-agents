import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { main } from "../src/cli.ts";
import { deliver } from "../src/common/deliver.ts";
import { loadPrivateKey, publicKeyOf, setDevice } from "../src/common/device.ts";
import { openStore, type Store } from "../src/common/store.ts";
import { testEnv, captureIo, type TestEnv } from "./helpers/env.ts";
import { startFakeHub, type FakeHub } from "./helpers/fake-hub.ts";
import { task } from "./helpers/tasks.ts";

async function setup(): Promise<{ t: TestEnv; hub: FakeHub; store: Store }> {
  const t = testEnv();
  await main(["device", "init"], captureIo(t.env));
  const hub = await startFakeHub({ id: "dev-1", publicKey: await publicKeyOf(loadPrivateKey(t.env)!) });
  setDevice(t.env, "dev-1", hub.url);
  const store = openStore(join(t.env.OPS_PC_HOME!, "state", "state.db"));
  for (const id of ["1:1", "1:2", "1:3"]) store.queue("canvas", task({ source_id: id }));
  return { t, hub, store };
}

test("AC-3.4 three pending rows arrive as signed upserts the hub verifies, and are marked delivered", async () => {
  const { t, hub, store } = await setup();
  const r = await deliver(store, "canvas", t.env);
  assert.deepEqual(r, { delivered: 3, pending: 0, error: null });
  assert.equal(hub.refused, 0);
  assert.deepEqual([...hub.tasks.keys()].sort(), ["canvas|1:1", "canvas|1:2", "canvas|1:3"]);
  assert.equal(store.pending("canvas").length, 0);
  await hub.close();
});

test("AC-3.5 a 500 or an unreachable hub marks nothing delivered; the next delivery sends them", async () => {
  const { t, hub, store } = await setup();
  hub.respond = () => 500;
  const r1 = await deliver(store, "canvas", t.env);
  assert.equal(r1.delivered, 0);
  assert.equal(r1.pending, 3);
  assert.ok(r1.error);
  assert.equal(store.pending("canvas").length, 3);

  const url = hub.url;
  await hub.close();
  const r2 = await deliver(store, "canvas", t.env);
  assert.equal(r2.delivered, 0);
  assert.equal(r2.pending, 3);
  assert.ok(r2.error);

  const hub2 = await startFakeHub({ id: "dev-1", publicKey: await publicKeyOf(loadPrivateKey(t.env)!) });
  setDevice(t.env, "dev-1", hub2.url);
  assert.notEqual(hub2.url, url);
  const r3 = await deliver(store, "canvas", t.env);
  assert.deepEqual(r3, { delivered: 3, pending: 0, error: null });
  assert.equal(hub2.tasks.size, 3);
  await hub2.close();
});

test("AC-3.6 a 422 for one row keeps it pending with its error; the others are delivered", async () => {
  const { t, hub, store } = await setup();
  hub.respond = (b) => (b.source_id === "1:2" ? 422 : null);
  const r = await deliver(store, "canvas", t.env);
  assert.equal(r.delivered, 2);
  assert.equal(r.pending, 1);
  const [left] = store.pending("canvas");
  assert.equal(left.source_id, "1:2");
  assert.match(left.last_error ?? "", /422/);
  await hub.close();
});

test("AC-3.7 without a key, or without a device id, delivery says what to run and marks nothing", async () => {
  const t = testEnv();
  const store = openStore(join(t.env.OPS_PC_HOME!, "state", "state.db"));
  store.queue("canvas", task());
  setDevice(t.env, "dev-1", "http://127.0.0.1:9");
  const noKey = await deliver(store, "canvas", t.env);
  assert.equal(noKey.delivered, 0);
  assert.match(noKey.error ?? "", /device init/);
  assert.equal(store.pending("canvas").length, 1);

  const t2 = testEnv();
  await main(["device", "init"], captureIo(t2.env));
  const s2 = openStore(join(t2.env.OPS_PC_HOME!, "state", "state.db"));
  s2.queue("canvas", task());
  const noId = await deliver(s2, "canvas", t2.env);
  assert.equal(noId.delivered, 0);
  assert.match(noId.error ?? "", /device set/);
  assert.equal(s2.pending("canvas").length, 1);
});
