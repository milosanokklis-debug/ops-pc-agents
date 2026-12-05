import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { main } from "../src/cli.ts";
import { loadPrivateKey, publicKeyOf, setDevice } from "../src/common/device.ts";
import { openStore } from "../src/common/store.ts";
import { secretStore } from "../src/common/secrets.ts";
import { saveMailbox } from "../src/email/mailboxes.ts";
import { startFakeHub, type FakeHub } from "./helpers/fake-hub.ts";
import { startFakeGoogle, CLIENT_ID, CLIENT_SECRET, type FakeGoogle, type FakeThread } from "./helpers/fake-google.ts";
import { testEnv, captureIo, type TestEnv } from "./helpers/env.ts";

// Made-up mail; sentinels so a leak is easy to spot.
const DAY = 86_400_000;
const SUBJ = "SUBJ-SENTINEL question about homework";
const SENDER = "Teacher One <sender-sentinel@example.test>";
const SNIPPET = "SNIPPET-SENTINEL can you send it by Friday";
const LEAKS = ["SUBJ-SENTINEL", "sender-sentinel", "SNIPPET-SENTINEL"];

function threads(now = Date.now()): Record<string, FakeThread[]> {
  return {
    school: [
      { id: "t-s1", messages: [{ id: "m1", at: now - DAY, from: SENDER, subject: SUBJ, snippet: SNIPPET }] },
      { id: "t-s2", messages: [{ id: "m2", at: now - 2 * DAY, from: "News <news@example.test>", subject: "Weekly newsletter" }] },
      { id: "t-s3", messages: [{ id: "m3", at: now - 3 * DAY, from: "Club <club@example.test>", subject: "Meeting invite" }] },
      { id: "t-old", messages: [{ id: "m4", at: now - 10 * DAY, from: "Old <old@example.test>", subject: "Old thread" }] },
    ],
    personal: [{ id: "t-p1", messages: [{ id: "m5", at: now - DAY, from: "Office <office@example.test>", subject: "Form due" }] }],
  };
}

const REPLY = {
  threads: [
    { id: "t-s1", class: "reply_owed", important: true, due_at: null },
    { id: "t-s2", class: "ignore", important: false, due_at: null },
    { id: "t-s3", class: "invite", important: true, due_at: "2026-12-02T15:00:00Z" },
    { id: "t-p1", class: "deadline", important: false, due_at: "2026-12-05T05:00:00Z" },
  ],
};

const closers: (() => Promise<void>)[] = [];
after(() => Promise.allSettled(closers.map((c) => c())));

interface Ctx {
  t: TestEnv;
  g: FakeGoogle;
  hub: FakeHub;
  claudeDir: string;
  env: Record<string, string | undefined>;
}

async function setup(reply: unknown = REPLY): Promise<Ctx> {
  const t = testEnv();
  await main(["device", "init"], captureIo(t.env));
  const hub = await startFakeHub({ id: "dev-1", publicKey: await publicKeyOf(loadPrivateKey(t.env)!) });
  setDevice(t.env, "dev-1", hub.url);
  const g = await startFakeGoogle();
  closers.push(hub.close, g.close);
  g.gmail = threads();
  g.accounts.set("1//RT-school", "school");
  g.accounts.set("1//RT-personal", "personal");
  const claudeDir = join(t.root, "claude");
  mkdirSync(claudeDir);
  const env = { ...t.env, ...g.env, OPS_PC_GMAIL_URL: g.gmailUrl, FAKE_CLAUDE_DIR: claudeDir };
  const s = secretStore(env);
  s.set("google-client", JSON.stringify({ client_id: CLIENT_ID, client_secret: CLIENT_SECRET }));
  s.set("gmail:school", "1//RT-school");
  s.set("gmail:personal", "1//RT-personal");
  saveMailbox(env, { label: "school", address: "school@example.test" });
  saveMailbox(env, { label: "personal", address: "personal@example.test" });
  const c = { t, g, hub, claudeDir, env };
  setReply(c, reply);
  return c;
}

const setReply = (c: Ctx, reply: unknown) => writeFileSync(join(c.claudeDir, "reply.json"), JSON.stringify(reply));
const modelCalls = (c: Ctx) => (existsSync(join(c.claudeDir, "count")) ? Number(readFileSync(join(c.claudeDir, "count"), "utf8")) : 0);

const run = async (env: Record<string, string | undefined>, ...args: string[]) => {
  const io = captureIo(env);
  const rc = await main(["email", ...args], io);
  return { rc, out: io.lines.join("\n"), err: io.errors.join("\n") };
};

function db<T>(c: Ctx, f: (s: ReturnType<typeof openStore>) => T): T {
  const s = openStore(join(c.t.env.OPS_PC_HOME!, "state", "state.db"));
  try {
    return f(s);
  } finally {
    s.close();
  }
}

const listQueries = (c: Ctx, mailbox: string) =>
  c.g.gmailRequests.filter((r) => r.mailbox === mailbox && r.path === "/gmail/v1/users/me/threads").map((r) => r.q);
const afterOf = (q: string | null) => Number(/^after:(\d+)$/.exec(q ?? "")?.[1]);

test("AC-9.1 no cursor: Gmail is asked for after:<now-7d>; then after:<cursor>; OPS_PC_EMAIL_LOOKBACK_DAYS overrides", async () => {
  const c = await setup();
  const t0 = Math.floor(Date.now() / 1000);
  const r = await run(c.env, "run");
  assert.equal(r.rc, 0, r.err);
  const first = listQueries(c, "school")[0];
  assert.ok(Math.abs(afterOf(first) - (t0 - 7 * 86400)) <= 60, `first query ${first}`);
  const r2 = await run(c.env, "run");
  assert.equal(r2.rc, 0, r2.err);
  const second = listQueries(c, "school").at(-1);
  const cur = afterOf(second ?? null);
  // The cursor is the first run's start less a 60 s overlap (late-indexed mail is not lost).
  assert.ok(cur >= t0 - 65 && cur <= Math.floor(Date.now() / 1000) - 55, `second query ${second}`);

  const d = await setup();
  assert.equal((await run({ ...d.env, OPS_PC_EMAIL_LOOKBACK_DAYS: "2" }, "run")).rc, 0);
  assert.ok(Math.abs(afterOf(listQueries(d, "school")[0]) - (t0 - 2 * 86400)) <= 60);
});

test("AC-9.2 kept threads map to email Tasks; ignore makes none; invite sets meta.invite", async () => {
  const c = await setup();
  const r = await run(c.env, "run");
  assert.equal(r.rc, 0, r.err);
  assert.deepEqual([...c.hub.tasks.keys()].sort(), ["gmail|t-p1", "gmail|t-s1", "gmail|t-s3"]);
  const t = c.hub.tasks.get("gmail|t-s1")!;
  assert.equal(t.source, "gmail");
  assert.equal(t.source_id, "t-s1");
  assert.equal(t.kind, "email");
  assert.equal(t.lane, "personal");
  assert.equal(t.title, SUBJ);
  assert.equal(t.status, "open");
  assert.equal(t.due_at, null);
  assert.equal(t.important, true);
  assert.match(t.url ?? "", /^https:\/\/mail\.google\.com\/mail\/.*#all\/t-s1$/);
  assert.match(t.url ?? "", /authuser=school%40example\.test/);
  assert.deepEqual(t.meta, { sender: SENDER, mailbox: "school", class: "reply_owed" });
  const inv = c.hub.tasks.get("gmail|t-s3")!;
  assert.deepEqual(inv.meta, { sender: "Club <club@example.test>", mailbox: "school", class: "invite", invite: true });
  assert.equal(inv.due_at, "2026-12-02T15:00:00.000Z");
  const dl = c.hub.tasks.get("gmail|t-p1")!;
  assert.equal(dl.important, false);
  assert.equal(dl.due_at, "2026-12-05T05:00:00.000Z");
  assert.equal(dl.meta.mailbox, "personal");
  assert.equal(modelCalls(c), 2, "one model call per mailbox");
});

test("AC-9.3 a class outside the four fails that mailbox only: error in status, cursor kept, nothing queued from it", async () => {
  const c = await setup({ threads: REPLY.threads.map((x) => (x.id === "t-s1" ? { ...x, class: "urgent" } : x)) });
  const r = await run(c.env, "run");
  assert.equal(r.rc, 0, "one mailbox failed, the other delivered: the unit does not fail");
  assert.match(r.err, /email: 1 of 2 mailboxes failed: school/);
  assert.deepEqual([...c.hub.tasks.keys()], ["gmail|t-p1"], "the other mailbox still ran");
  const runs = db(c, (s) => s.lastRuns("email"));
  const school = runs.find((x) => x.scope === "school")!;
  assert.match(school.error ?? "", /classif/);
  assert.equal(runs.find((x) => x.scope === "personal")!.error, null);
  assert.equal(db(c, (s) => s.pending("email").length), 0);
  assert.match((await run(c.env, "status")).out, /school.*classif/);
  // Cursor did not move: the next run asks from the lookback again.
  setReply(c, REPLY);
  assert.equal((await run(c.env, "run")).rc, 0);
  const qs = listQueries(c, "school");
  assert.ok(Math.abs(afterOf(qs[1]) - afterOf(qs[0])) <= 60, `cursor moved: ${qs.join(" ")}`);
  assert.ok(c.hub.tasks.has("gmail|t-s1"));
});

test("AC-9.3 a missing class for a thread or a failed model call fails the mailbox and queues nothing", async () => {
  const c = await setup({ threads: REPLY.threads.filter((x) => x.id !== "t-s3") });
  assert.equal((await run(c.env, "run")).rc, 0, "personal delivered");
  assert.ok(!c.hub.tasks.has("gmail|t-s1"), "partial school run delivered");
  assert.ok(c.hub.tasks.has("gmail|t-p1"));

  const d = await setup();
  const r = await run({ ...d.env, FAKE_CLAUDE_MODE: "exit" }, "run");
  assert.notEqual(r.rc, 0);
  assert.equal(d.hub.calls.length, 0);
  assert.equal(db(d, (s) => s.pending("email").length), 0);
  const runs = db(d, (s) => s.lastRuns("email"));
  assert.equal(runs.length, 2);
  for (const x of runs) assert.match(x.error ?? "", /classif/);
});

test("AC-9.4 a thread already known is not upserted again and not sent to the model again", async () => {
  const c = await setup();
  assert.equal((await run(c.env, "run")).rc, 0);
  const calls = c.hub.calls.length;
  const models = modelCalls(c);
  // A new message lands in a known thread, so Gmail lists it again.
  c.g.gmail.school[0].messages.push({ id: "m9", at: Date.now() + 1000, from: SENDER, subject: "Re: " + SUBJ });
  const r = await run(c.env, "run");
  assert.equal(r.rc, 0, r.err);
  assert.equal(c.hub.calls.filter((t) => t.source_id === "t-s1").length, 1);
  assert.equal(c.hub.calls.length, calls);
  assert.equal(modelCalls(c), models, "known thread sent to the model");
});

test("AC-9.5 run --print prints kept threads with class and importance and changes no state", async () => {
  const c = await setup();
  await c.hub.close();
  const r = await run(c.env, "run", "--print");
  assert.equal(r.rc, 0, r.err);
  assert.match(r.out, new RegExp(`reply_owed.*important.*${SUBJ}`));
  assert.match(r.out, /invite.*Meeting invite/);
  assert.match(r.out, /deadline.*not important.*Form due/);
  assert.ok(!r.out.includes("Weekly newsletter"), "ignored thread printed");
  assert.equal(c.hub.calls.length, 0);
  const pend = existsSync(join(c.t.env.OPS_PC_HOME!, "state", "state.db")) ? db(c, (s) => s.pending("email").length) : 0;
  assert.equal(pend, 0);
  // No cursor and no known threads: a second --print asks from the lookback and prints the same threads.
  const r2 = await run(c.env, "run", "--print");
  assert.equal(r2.out, r.out);
  const qs = listQueries(c, "school");
  assert.ok(Math.abs(afterOf(qs[1]) - afterOf(qs[0])) <= 60);
});

test("AC-9.6 no subject, sender or snippet in status, the run record or error text", async () => {
  const c = await setup({ threads: REPLY.threads.map((x) => (x.id === "t-s1" ? { ...x, class: "urgent" } : x)) });
  const bad = await run(c.env, "run");
  const hubDown = await setup();
  setDevice(hubDown.t.env, "dev-1", "http://127.0.0.1:9");
  const down = await run(hubDown.env, "run");
  const noModel = await setup();
  const fail = await run({ ...noModel.env, FAKE_CLAUDE_MODE: "nonjson" }, "run");
  const texts: string[] = [];
  for (const [ctx, r] of [[c, bad], [hubDown, down], [noModel, fail]] as const) {
    texts.push(r.out, r.err, (await run(ctx.env, "status")).out);
    texts.push(JSON.stringify(db(ctx, (s) => s.lastRuns("email"))));
  }
  const all = texts.join("\n");
  for (const s of LEAKS) assert.ok(!all.includes(s), `leaked ${s}`);
  assert.match(all, /classif/);
});

test("AC-9.7 the Gmail client only issues GET requests", async () => {
  const c = await setup();
  assert.equal((await run(c.env, "run")).rc, 0);
  await run(c.env, "run", "--print");
  assert.ok(c.g.gmailRequests.length >= 6, `few requests: ${c.g.gmailRequests.length}`);
  assert.deepEqual([...new Set(c.g.gmailRequests.map((r) => r.method))], ["GET"]);
  const src = readFileSync(new URL("../src/email/gmail.ts", import.meta.url), "utf8");
  assert.doesNotMatch(src, /method\s*:\s*["'`](POST|PUT|PATCH|DELETE)/i);
  assert.doesNotMatch(src, /\/(send|drafts|modify|trash|batchModify|batchDelete)\b/);
});

test("AC-9.1 more threads than the cap: the mailbox fails, its cursor stays, nothing from it is queued", async () => {
  const c = await setup();
  const r = await run({ ...c.env, OPS_PC_EMAIL_MAX_THREADS: "2" }, "run");
  assert.equal(r.rc, 0, "personal still delivered");
  assert.match(r.err, /school: .*more than 2 threads/);
  assert.ok(![...c.hub.tasks.keys()].some((k) => k.startsWith("gmail|t-s")), "school tasks queued");
  assert.ok(c.hub.tasks.has("gmail|t-p1"), "the other mailbox still ran");
  assert.equal(db(c, (s) => s.getState("email", "cursor:school")), null);
  assert.match(db(c, (s) => s.lastRuns("email")).find((x) => x.scope === "school")!.error ?? "", /more than 2 threads/);
});

test("AC-9.3 a failure keeps an existing cursor exactly", async () => {
  const c = await setup();
  assert.equal((await run(c.env, "run")).rc, 0);
  const before = db(c, (s) => s.getState("email", "cursor:school"));
  assert.ok(before);
  c.g.gmail.school.push({ id: "t-s9", messages: [{ id: "m10", at: Date.now() + 1000, from: "x <x@example.test>", subject: "New" }] });
  // No class for t-s9 in the reply: the school run fails (personal is fine, so rc 0).
  assert.equal((await run(c.env, "run")).rc, 0);
  assert.equal(db(c, (s) => s.getState("email", "cursor:school")), before);
  c.g.revoked.add("1//RT-school");
  const r = await run(c.env, "run");
  assert.match(r.err, /school: sign in again: email login school/);
  assert.equal(db(c, (s) => s.getState("email", "cursor:school")), before);
});

test("AC-9.6 a hub refusal that echoes the task keeps status and the run record clean", async () => {
  const c = await setup();
  // A hub that refuses every task with a detail echoing its title, like a validation error can.
  const echo = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const ch of req) chunks.push(ch as Buffer);
    let title = "";
    try {
      title = String(JSON.parse(Buffer.concat(chunks).toString("utf8")).title);
    } catch {
      // not a task
    }
    res.writeHead(422, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "invalid", detail: `title: ${title}` }));
  });
  await new Promise<void>((r) => echo.listen(0, "127.0.0.1", r));
  closers.push(() => new Promise((r) => { echo.closeAllConnections(); echo.close(() => r()); }));
  setDevice(c.t.env, "dev-1", `http://127.0.0.1:${(echo.address() as AddressInfo).port}`);
  const r = await run(c.env, "run");
  assert.notEqual(r.rc, 0);
  const texts = [r.out, r.err, (await run(c.env, "status")).out, JSON.stringify(db(c, (s) => s.lastRuns("email")))].join("\n");
  for (const s of LEAKS) assert.ok(!texts.includes(s), `leaked ${s}`);
});

test("AC-9.5 run --print strips control characters from mail text", async () => {
  const c = await setup();
  c.g.gmail.school[0].messages[0].subject = "Hi\u001b]0;pwned\u0007 there\u001b[2J";
  const r = await run(c.env, "run", "--print");
  assert.equal(r.rc, 0, r.err);
  assert.doesNotMatch(r.out, /[\u0000-\u0008\u000b-\u001f\u007f]/);
  assert.match(r.out, /Hi.*there/);
});

// --- partial success and Gmail refusals ---

const personalRun = (c: Ctx) => db(c, (s) => s.lastRuns("email")).find((x) => x.scope === "personal")!;

test("AC-9.8 one mailbox refused with a 403: exit 0, the other delivered, the failed one named, its cursor unchanged", async () => {
  const c = await setup();
  assert.equal((await run(c.env, "run")).rc, 0);
  const before = db(c, (s) => s.getState("email", "cursor:personal"));
  c.g.gmailRefusal = { mailbox: "personal", status: 403, body: { error: { code: 403, message: "MSG-SENTINEL", errors: [{ reason: "insufficientPermissions", message: "MSG-SENTINEL" }], status: "PERMISSION_DENIED" } }, wwwAuthenticate: 'Bearer error="insufficient_scope", error_description="MSG-SENTINEL"' };
  c.g.gmail.school.push({ id: "t-s9", messages: [{ id: "m10", at: Date.now() + 1000, from: "x <x@example.test>", subject: "New" }] });
  setReply(c, { threads: [...REPLY.threads, { id: "t-s9", class: "deadline", important: false, due_at: null }] });
  const r = await run(c.env, "run");
  assert.equal(r.rc, 0, r.err);
  assert.ok(c.hub.tasks.has("gmail|t-s9"), "school delivered");
  assert.match(r.err, /personal: gmail 403: the token lacks the gmail\.readonly scope; sign in again: email login personal/);
  assert.match(r.err, /email: 1 of 2 mailboxes failed: personal/);
  assert.match((await run(c.env, "status")).out, /personal.*gmail\.readonly/);
  assert.equal(db(c, (s) => s.getState("email", "cursor:personal")), before);
  const all = [r.out, r.err, (await run(c.env, "status")).out, JSON.stringify(db(c, (s) => s.lastRuns("email")))].join("\n");
  assert.ok(!all.includes("MSG-SENTINEL"), "body message leaked");
  assert.ok(!all.includes("ya29"), "token leaked");
  assert.match(personalRun(c).error ?? "", /gmail\.readonly/);
});

test("AC-9.8 every mailbox failing exits 1", async () => {
  const c = await setup();
  c.g.gmailRefusal = { status: 403, body: { error: { code: 403, errors: [{ reason: "rateLimitExceeded" }] } } };
  const r = await run(c.env, "run");
  assert.equal(r.rc, 1);
  assert.match(r.err, /email: 2 of 2 mailboxes failed: school, personal/);
  assert.match(r.err, /gmail 403: rate limited/);
});

test("AC-9.8 --print uses the same rule", async () => {
  const c = await setup();
  c.g.gmailRefusal = { mailbox: "personal", status: 403, body: { error: { status: "PERMISSION_DENIED" } } };
  const r = await run(c.env, "run", "--print");
  assert.equal(r.rc, 0, r.err);
  assert.match(r.err, /1 of 2 mailboxes failed: personal/);
});

test("AC-9.9 accessNotConfigured and SERVICE_DISABLED name the disabled API", async () => {
  for (const body of [{ error: { errors: [{ reason: "accessNotConfigured", message: "MSG-SENTINEL" }] } }, { error: { details: [{ reason: "SERVICE_DISABLED" }] } }]) {
    const c = await setup();
    c.g.gmailRefusal = { status: 403, body };
    const r = await run(c.env, "run");
    assert.match(r.err, /personal: gmail 403: the Gmail API is not enabled for the Google client's project/);
    assert.ok(!r.err.includes("MSG-SENTINEL"));
  }
});

test("AC-9.9 an unknown reason is shown only when it is a plain code; anything else is a bare 403; a 401 names the login", async () => {
  const c = await setup();
  c.g.gmailRefusal = { status: 403, body: { error: { errors: [{ reason: "someNewReason" }] } } };
  assert.match((await run(c.env, "run")).err, /personal: gmail 403 \(someNewReason\)/);
  c.g.gmailRefusal = { status: 403, body: { error: { errors: [{ reason: "MSG-SENTINEL has spaces & text" }] } } };
  const r = await run(c.env, "run");
  assert.match(r.err, /personal: gmail 403$/m);
  assert.ok(!r.err.includes("MSG-SENTINEL"));
  c.g.gmailRefusal = { status: 403, body: "not json" };
  assert.match((await run(c.env, "run")).err, /personal: gmail 403$/m);
  c.g.gmailRefusal = { status: 401, body: { error: { message: "MSG-SENTINEL" } } };
  const r401 = await run(c.env, "run");
  assert.match(r401.err, /personal: gmail 401: the access token was refused; sign in again: email login personal/);
  assert.ok(!r401.err.includes("MSG-SENTINEL"));
});

test("AC-9.9 a refresh response without gmail.readonly is flagged before Gmail is called", async () => {
  const c = await setup();
  c.g.refreshScope = "openid email";
  const r = await run(c.env, "run");
  assert.equal(r.rc, 1);
  assert.match(r.err, /school: token for school lacks gmail\.readonly; sign in again: email login school/);
  assert.equal(c.g.gmailRequests.length, 0);
});

test("AC-3.2 an email run posts one feed health for email with the threads seen", async () => {
  const c = await setup();
  const r = await run(c.env, "run");
  assert.equal(r.rc, 0);
  const seen = [...r.out.matchAll(/threads (\d+)/g)].reduce((n, m) => n + Number(m[1]), 0);
  assert.ok(seen > 0);
  const h = c.hub.reports.filter((r) => r.path === "/d/v1/feeds/health").map((r) => r.body as Record<string, unknown>);
  assert.equal(h.length, 1);
  assert.equal(h[0].feed, "email");
  assert.equal(h[0].items, seen);
  assert.ok(h[0].last_success_at);
  assert.equal(h[0].last_error, undefined);
});

test("AC-3.2 an email run with a failed mailbox posts the failed-mailboxes line as the error", async () => {
  const c = await setup();
  c.g.gmailRefusal = { status: 403, body: { error: { code: 403, errors: [{ reason: "rateLimitExceeded" }] } } };
  assert.equal((await run(c.env, "run")).rc, 1);
  const h = c.hub.reports.filter((r) => r.path === "/d/v1/feeds/health").map((r) => r.body as Record<string, unknown>);
  assert.equal(h.length, 1);
  assert.equal(h[0].last_error, "2 of 2 mailboxes failed: school, personal");
  assert.ok(h[0].last_error_at);
  assert.equal(h[0].items, 0);
});

test("AC-4.2 the email classify calls are reported as role qol, agent qol:email", async () => {
  const c = await setup();
  assert.equal((await run(c.env, "run")).rc, 0);
  const runs = c.hub.reports.filter((r) => r.path === "/d/v1/runs").map((r) => r.body as Record<string, unknown>);
  assert.ok(runs.length > 0);
  for (const r of runs) assert.deepEqual([r.role, r.agent], ["qol", "qol:email"]);
});

test("done-when: a hub that answers 500 to reports leaves the email run's exit code and output unchanged", async () => {
  const a = await setup();
  const ok = await run(a.env, "run");
  const b = await setup();
  b.hub.reportStatus = 500;
  const bad = await run(b.env, "run");
  assert.equal(bad.rc, ok.rc);
  assert.equal(bad.out, ok.out);
  assert.ok(b.hub.reports.length >= 2);
});
