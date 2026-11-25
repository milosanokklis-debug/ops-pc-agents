import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../src/cli.ts";
import { loadPrivateKey, publicKeyOf, setDevice } from "../src/common/device.ts";
import { secretStore } from "../src/common/secrets.ts";
import { openStore } from "../src/common/store.ts";
import { saveMailbox } from "../src/email/mailboxes.ts";
import { startFakeHub, type FakeHub } from "./helpers/fake-hub.ts";
import { startFakeGoogle, CLIENT_ID, CLIENT_SECRET, type FakeGoogle } from "./helpers/fake-google.ts";
import { testEnv, captureIo, type TestEnv } from "./helpers/env.ts";

// Made-up mail only.
const HOUR = 3_600_000;
const closers: (() => Promise<void>)[] = [];
after(() => Promise.allSettled(closers.map((c) => c())));

interface Ctx {
  t: TestEnv;
  g: FakeGoogle;
  hub: FakeHub;
  env: Record<string, string | undefined>;
}

async function setup(opts: { sentBefore?: boolean } = {}): Promise<Ctx> {
  const t = testEnv();
  await main(["device", "init"], captureIo(t.env));
  const hub = await startFakeHub({ id: "dev-1", publicKey: await publicKeyOf(loadPrivateKey(t.env)!) });
  setDevice(t.env, "dev-1", hub.url);
  const g = await startFakeGoogle();
  closers.push(hub.close, g.close);
  const now = Date.now();
  g.gmail = {
    school: [
      {
        id: "t-a",
        messages: [
          ...(opts.sentBefore ? [{ id: "m0", at: now - 3 * HOUR, labels: ["SENT"], from: "Me <school@example.test>", subject: "Plan" }] : []),
          { id: "m1", at: now - 2 * HOUR, from: "Teacher <teacher@example.test>", subject: "Plan" },
        ],
      },
      { id: "t-b", messages: [{ id: "m2", at: now - HOUR, from: "Club <club@example.test>", subject: "Meet Tuesday?" }] },
    ],
    personal: [{ id: "t-c", messages: [{ id: "m3", at: now - HOUR, from: "Office <office@example.test>", subject: "Form" }] }],
  };
  g.accounts.set("1//RT-school", "school");
  g.accounts.set("1//RT-personal", "personal");
  const claudeDir = join(t.root, "claude");
  mkdirSync(claudeDir);
  writeFileSync(
    join(claudeDir, "reply.json"),
    JSON.stringify({
      threads: [
        { id: "t-a", class: "reply_owed", important: true, due_at: null },
        { id: "t-b", class: "invite", important: true, due_at: null },
        { id: "t-c", class: "deadline", important: false, due_at: null },
      ],
    }),
  );
  const env = { ...t.env, ...g.env, OPS_PC_GMAIL_URL: g.gmailUrl, FAKE_CLAUDE_DIR: claudeDir };
  const s = secretStore(env);
  s.set("google-client", JSON.stringify({ client_id: CLIENT_ID, client_secret: CLIENT_SECRET }));
  s.set("gmail:school", "1//RT-school");
  s.set("gmail:personal", "1//RT-personal");
  saveMailbox(env, { label: "school", address: "school@example.test" });
  saveMailbox(env, { label: "personal", address: "personal@example.test" });
  return { t, g, hub, env };
}

const run = async (env: Record<string, string | undefined>, ...args: string[]) => {
  const io = captureIo(env);
  const rc = await main(["email", ...args], io);
  return { rc, out: io.lines.join("\n"), err: io.errors.join("\n") };
};
const upserts = (c: Ctx, id: string) => c.hub.calls.filter((t) => t.source_id === id);
const threadGets = (c: Ctx, id: string) => c.g.gmailRequests.filter((r) => r.path === `/gmail/v1/users/me/threads/${id}`).length;

test("AC-10.1 a SENT message after the task was created marks it done once; it is not checked again", async () => {
  const c = await setup();
  assert.equal((await run(c.env, "run")).rc, 0);
  assert.equal(c.hub.tasks.get("gmail|t-a")?.status, "open");
  c.g.gmail.school[0].messages.push({ id: "m5", at: Date.now() + 1000, labels: ["SENT"], from: "Me <school@example.test>", subject: "Re: Plan" });
  const r = await run(c.env, "run");
  assert.equal(r.rc, 0, r.err);
  assert.equal(c.hub.tasks.get("gmail|t-a")?.status, "done");
  assert.equal(upserts(c, "t-a").length, 2);
  const done = upserts(c, "t-a")[1];
  assert.equal(done.title, "Plan");
  assert.equal(done.meta.class, "reply_owed");
  assert.equal(c.hub.tasks.get("gmail|t-b")?.status, "open", "a thread without a reply stays open");
  assert.equal(upserts(c, "t-b").length, 1, "open task re-upserted");

  const gets = threadGets(c, "t-a");
  c.g.gmail.school[0].messages.push({ id: "m6", at: Date.now() + 2000, labels: ["SENT"], from: "Me <school@example.test>", subject: "Re: Plan" });
  assert.equal((await run(c.env, "run")).rc, 0);
  assert.equal(upserts(c, "t-a").length, 2, "done task sent again");
  assert.equal(threadGets(c, "t-a"), gets, "done task checked again");
});

test("AC-10.2 a SENT message older than the task's creation queues nothing", async () => {
  const c = await setup({ sentBefore: true });
  assert.equal((await run(c.env, "run")).rc, 0);
  assert.equal(c.hub.tasks.get("gmail|t-a")?.status, "open");
  const r = await run(c.env, "run");
  assert.equal(r.rc, 0, r.err);
  assert.equal(upserts(c, "t-a").length, 1);
  assert.equal(c.hub.tasks.get("gmail|t-a")?.status, "open");
});

test("AC-10.3 email status shows per mailbox the last run, seen, delivered, pending and error without calling the hub", async () => {
  const c = await setup();
  setDevice(c.t.env, "dev-1", "http://127.0.0.1:9"); // hub unreachable
  assert.notEqual((await run(c.env, "run")).rc, 0);
  const before = c.hub.calls.length + c.hub.refused;
  const s = await run(c.env, "status");
  assert.equal(s.rc, 0, s.err);
  const lines = s.out.split("\n");
  const school = lines.find((l) => /\bschool\b/.test(l)) ?? "";
  const personal = lines.find((l) => /\bpersonal\b/.test(l)) ?? "";
  assert.match(school, /last run \d{4}-\d\d-\d\dT/);
  assert.match(school, /seen 2/);
  assert.match(school, /delivered 0/);
  assert.match(school, /pending 2/);
  assert.match(school, /error: delivery stopped: hub unreachable/);
  assert.match(personal, /seen 1/);
  assert.match(personal, /pending 1/);
  assert.equal(c.hub.calls.length + c.hub.refused, before, "status called the hub");

  setDevice(c.t.env, "dev-1", c.hub.url);
  assert.equal((await run(c.env, "run")).rc, 0);
  const s2 = (await run(c.env, "status")).out;
  for (const l of s2.split("\n").filter((x) => /school|personal/.test(x))) {
    assert.match(l, /pending 0/);
    assert.doesNotMatch(l, /error/);
  }
});

test("AC-10.1 an open task older than 30 days is no longer checked for replies", async () => {
  const c = await setup();
  assert.equal((await run(c.env, "run")).rc, 0);
  const s = openStore(join(c.t.env.OPS_PC_HOME!, "state", "state.db"));
  try {
    const key = "known:school:t-a";
    const k = JSON.parse(s.getState("email", key)!);
    s.setState("email", key, JSON.stringify({ ...k, created_at: new Date(Date.now() - 31 * 24 * HOUR).toISOString() }));
  } finally {
    s.close();
  }
  c.g.gmail.school[0].messages.push({ id: "m7", at: Date.now() + 1000, labels: ["SENT"], from: "Me <school@example.test>", subject: "Re: Plan" });
  const gets = threadGets(c, "t-a");
  assert.equal((await run(c.env, "run")).rc, 0);
  assert.equal(threadGets(c, "t-a"), gets, "old task checked");
  assert.equal(upserts(c, "t-a").length, 1);
  assert.ok(threadGets(c, "t-b") >= 2, "a recent open task is still checked");
});
