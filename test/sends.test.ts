import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { main } from "../src/cli.ts";
import { loadPrivateKey, publicKeyOf, setDevice } from "../src/common/device.ts";
import { openStore, type Store } from "../src/common/store.ts";
import { deliverSends } from "../src/common/sends.ts";
import { testEnv, captureIo, type TestEnv } from "./helpers/env.ts";
import { startFakeHub, type FakeHub } from "./helpers/fake-hub.ts";

async function setup(): Promise<{ t: TestEnv; hub: FakeHub; store: Store }> {
  const t = testEnv();
  await main(["device", "init"], captureIo(t.env));
  const hub = await startFakeHub({ id: "dev-1", publicKey: await publicKeyOf(loadPrivateKey(t.env)!) });
  setDevice(t.env, "dev-1", hub.url);
  const store = openStore(join(t.env.OPS_PC_HOME!, "state", "state.db"));
  return { t, hub, store };
}

test("AC-1.1 queueing the same key twice keeps one pending send", async () => {
  const { hub, store } = await setup();
  store.queueSend("email", "proposal:school:t1", "POST", "/proposals", { kind: "add", title: "A" });
  store.queueSend("email", "proposal:school:t1", "POST", "/proposals", { kind: "add", title: "A2" });
  const p = store.pendingSends("email");
  assert.equal(p.length, 1);
  assert.equal(p[0].key, "proposal:school:t1");
  assert.deepEqual(p[0].body, { kind: "add", title: "A2" });
  assert.equal(store.pendingSends("canvas").length, 0);
  await hub.close();
});

test("AC-1.2 a 2xx delivers the send once and keeps the response", async () => {
  const { t, hub, store } = await setup();
  hub.route = (m, p, b) => (m === "POST" && p === "/d/v1/proposals" ? [201, { id: "prop-1", ...(b as object), state: "pending" }] : null);
  store.queueSend("email", "proposal:school:t1", "POST", "/proposals", { kind: "add", title: "Club meeting" });
  const r = await deliverSends(store, "email", t.env);
  assert.deepEqual(r, { delivered: 1, pending: 0, error: null });
  assert.equal(hub.refused, 0);
  assert.deepEqual(hub.requests.map((x) => `${x.method} ${x.path}`), ["POST /d/v1/proposals"]);
  assert.deepEqual(hub.requests[0].body, { kind: "add", title: "Club meeting" });
  const s = store.getSend("proposal:school:t1")!;
  assert.ok(s.delivered_at);
  assert.equal((s.response as { id: string }).id, "prop-1");
  const r2 = await deliverSends(store, "email", t.env);
  assert.deepEqual(r2, { delivered: 0, pending: 0, error: null });
  assert.equal(hub.requests.length, 1);
  await hub.close();
});

test("AC-1.3 a 500 leaves the send pending with its error and stops delivery", async () => {
  const { t, hub, store } = await setup();
  hub.route = () => [500, { error: "boom", detail: "down" }];
  store.queueSend("email", "a", "POST", "/proposals", { kind: "add", title: "A" });
  store.queueSend("email", "b", "POST", "/proposals", { kind: "add", title: "B" });
  const r = await deliverSends(store, "email", t.env);
  assert.equal(r.delivered, 0);
  assert.equal(r.pending, 2);
  assert.match(r.error ?? "", /hub 500/);
  assert.equal(hub.requests.length, 1);
  assert.match(store.getSend("a")!.last_error ?? "", /500/);
  assert.equal(store.getSend("a")!.delivered_at, null);
  await hub.close();
});
