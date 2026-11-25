import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../src/cli.ts";
import { loadPrivateKey, publicKeyOf, setDevice } from "../src/common/device.ts";
import { secretStore } from "../src/common/secrets.ts";
import { saveMailbox } from "../src/email/mailboxes.ts";
import { startFakeHub, type FakeHub } from "./helpers/fake-hub.ts";
import { startFakeGoogle, CLIENT_ID, CLIENT_SECRET, type FakeGoogle } from "./helpers/fake-google.ts";
import { testEnv, captureIo } from "./helpers/env.ts";

// Made-up mail only.
const DAY = 86_400_000;
const closers: (() => Promise<void>)[] = [];
after(() => Promise.allSettled(closers.map((c) => c())));

interface Ctx {
  g: FakeGoogle;
  hub: FakeHub;
  claudeDir: string;
  env: Record<string, string | undefined>;
}

const INVITE = {
  threads: [
    { id: "t-inv", class: "invite", important: true, due_at: "2026-12-02T15:00:00Z", event: { start_at: "2026-12-02T15:00:00Z", end_at: "2026-12-02T16:00:00Z" } },
    { id: "t-msg", class: "reply_owed", important: false, due_at: null },
  ],
};

async function setup(reply: unknown = INVITE): Promise<Ctx> {
  const t = testEnv();
  await main(["device", "init"], captureIo(t.env));
  const hub = await startFakeHub({ id: "dev-1", publicKey: await publicKeyOf(loadPrivateKey(t.env)!) });
  let n = 0;
  hub.route = (m, p, b) => (m === "POST" && p === "/d/v1/proposals" ? [201, { id: `prop-${++n}`, state: "pending", ...(b as object) }] : null);
  setDevice(t.env, "dev-1", hub.url);
  const g = await startFakeGoogle();
  closers.push(hub.close, g.close);
  const now = Date.now();
  g.gmail = {
    school: [
      { id: "t-inv", messages: [{ id: "m1", at: now - DAY, from: "Club <club@example.test>", subject: "Club meeting Wednesday 10am" }] },
      { id: "t-msg", messages: [{ id: "m2", at: now - DAY, from: "Prof <prof@example.test>", subject: "Question" }] },
    ],
  };
  g.accounts.set("1//RT-school", "school");
  const claudeDir = join(t.root, "claude");
  mkdirSync(claudeDir);
  const env = { ...t.env, ...g.env, OPS_PC_GMAIL_URL: g.gmailUrl, FAKE_CLAUDE_DIR: claudeDir };
  const s = secretStore(env);
  s.set("google-client", JSON.stringify({ client_id: CLIENT_ID, client_secret: CLIENT_SECRET }));
  s.set("gmail:school", "1//RT-school");
  saveMailbox(env, { label: "school", address: "school@example.test" });
  writeFileSync(join(claudeDir, "reply.json"), JSON.stringify(reply));
  return { g, hub, claudeDir, env };
}

const run = async (env: Record<string, string | undefined>, ...args: string[]) => {
  const io = captureIo(env);
  const rc = await main(["email", ...args], io);
  return { rc, out: io.lines.join("\n"), err: io.errors.join("\n") };
};
const proposals = (c: Ctx) => c.hub.requests.filter((r) => r.method === "POST" && r.path === "/d/v1/proposals");

test("AC-2.1 an invite with an event time becomes one add proposal with the event and a link back", async () => {
  const c = await setup();
  const r = await run(c.env, "run");
  assert.equal(r.rc, 0, r.err);
  const p = proposals(c);
  assert.equal(p.length, 1);
  const body = p[0].body as { kind: string; title: string; detail: Record<string, unknown> };
  assert.equal(body.kind, "add");
  assert.equal(body.title, "Club meeting Wednesday 10am");
  assert.equal(body.detail.start_at, "2026-12-02T15:00:00.000Z");
  assert.equal(body.detail.end_at, "2026-12-02T16:00:00.000Z");
  assert.equal(body.detail.source, "gmail");
  assert.equal(body.detail.thread_id, "t-inv");
  assert.equal(body.detail.mailbox, "school");
  assert.match(String(body.detail.url), /^https:\/\/mail\.google\.com\/.*#all\/t-inv$/);
  // The invite's task still goes out as before.
  assert.ok(c.hub.tasks.has("gmail|t-inv"));
});

test("AC-2.2 a second run, with the invite thread listed again, sends no second proposal", async () => {
  const c = await setup();
  assert.equal((await run(c.env, "run")).rc, 0);
  c.g.gmail.school[0].messages.push({ id: "m3", at: Date.now() + 1000, from: "Club <club@example.test>", subject: "Re: Club meeting" });
  const r = await run(c.env, "run");
  assert.equal(r.rc, 0, r.err);
  assert.equal(proposals(c).length, 1);
});

test("AC-2.2 a proposal the hub refused once goes out on the next run, still only once", async () => {
  const c = await setup();
  const ok = c.hub.route;
  c.hub.route = () => [503, { error: "down", detail: "x" }];
  await run(c.env, "run");
  c.hub.route = ok;
  await run(c.env, "run");
  await run(c.env, "run");
  const accepted = proposals(c).length;
  assert.equal(accepted, 2, "one refused try, then one delivery, then none");
});

test("AC-2.3 run --print prints the proposal and sends nothing", async () => {
  const c = await setup();
  const r = await run(c.env, "run", "--print");
  assert.equal(r.rc, 0, r.err);
  assert.match(r.out, /proposal.*2026-12-02T15:00:00\.000Z.*Club meeting/);
  assert.equal(c.hub.requests.length, 0);
});

test("AC-2.4 an invite without an event start queues no proposal; its task is still delivered", async () => {
  const c = await setup({ threads: [{ ...INVITE.threads[0], event: null }, INVITE.threads[1]] });
  const r = await run(c.env, "run");
  assert.equal(r.rc, 0, r.err);
  assert.equal(proposals(c).length, 0);
  assert.ok(c.hub.tasks.has("gmail|t-inv"));
  const d = await setup({ threads: [{ ...INVITE.threads[0], event: { start_at: "not a date", end_at: null } }, INVITE.threads[1]] });
  assert.equal((await run(d.env, "run")).rc, 0);
  assert.equal(proposals(d).length, 0);
});

test("AC-2.2 the proposal key alone stops a repeat, even when the thread is read as new again", async () => {
  const c = await setup();
  assert.equal((await run(c.env, "run")).rc, 0);
  const { openStore } = await import("../src/common/store.ts");
  const s = openStore(join(c.env.OPS_PC_HOME!, "state", "state.db"));
  for (const [k] of s.listState("email", "known:")) s.setState("email", k, null);
  for (const [k] of s.listState("email", "cursor:")) s.setState("email", k, null);
  s.close();
  assert.equal((await run(c.env, "run")).rc, 0);
  assert.equal(proposals(c).length, 1);
});

test("AC-2.5 email status counts proposals still pending, with no mail text", async () => {
  const c = await setup();
  c.hub.route = () => [422, { error: "bad_body", detail: "Club meeting Wednesday 10am" }];
  await run(c.env, "run");
  const r = await run(c.env, "status");
  assert.match(r.out, /proposals pending 1/);
  assert.doesNotMatch(r.out + r.err, /Club meeting/);
});
