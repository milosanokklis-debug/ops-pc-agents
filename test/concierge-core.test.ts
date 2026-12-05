import { test, after } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../src/cli.ts";
import { loadPrivateKey, publicKeyOf, setDevice } from "../src/common/device.ts";
import { secretStore } from "../src/common/secrets.ts";
import { startFakeHub, type FakeHub } from "./helpers/fake-hub.ts";
import { startFakePerson } from "./helpers/fake-person.ts";
import { testEnv, captureIo } from "./helpers/env.ts";

// Made-up tasks and calendar blocks.
const TODAY = {
  text: "2 tasks and 1 block today",
  items: [
    { type: "task", id: "t-a", title: "Read chapter 4", due_at: "2026-11-25T23:59:00Z" },
    { type: "block", id: "b-1", title: "Study block", start_at: "2026-11-25T14:00:00Z", end_at: "2026-11-25T15:00:00Z" },
    { type: "task", id: "t-b", title: "Lab report draft", due_at: null },
  ],
};

const hubs: FakeHub[] = [];
const closers: (() => Promise<void>)[] = [];
after(() => Promise.allSettled([...hubs.map((h) => h.close()), ...closers.map((c) => c())]));

async function setup() {
  const t = testEnv();
  await main(["device", "init"], captureIo(t.env));
  const hub = await startFakeHub({ id: "dev-1", publicKey: await publicKeyOf(loadPrivateKey(t.env)!) });
  hubs.push(hub);
  setDevice(t.env, "dev-1", hub.url);
  hub.route = (method, path) => {
    if (method === "GET" && path === "/d/v1/quick/today") return [200, TODAY];
    if (method === "GET" && path === "/d/v1/quick/next") return [200, { text: "next", items: [TODAY.items[0]] }];
    if (method === "GET" && path.startsWith("/d/v1/tasks?")) return [200, []];
    if (method === "GET" && path.startsWith("/d/v1/schedule?")) return [200, { blocks: [] }];
    if (method === "POST" && /^\/d\/v1\/tasks\/[^/]+\/progress$/.test(path)) return [200, { id: path.split("/")[4], status: "done" }];
    if (method === "POST" && path === "/d/v1/proposals") return [200, { id: "p-1", state: "pending" }];
    if (method === "POST" && path === "/v1/jobs") return [200, { id: "j-1", state: "draft", flow: "v3" }];
    if (method === "POST" && path === "/v1/jobs/j-1/submit") return [200, { id: "j-1", state: "qualifying", flow: "v3" }];
    if (method === "POST" && path.startsWith("/v1/questions/")) return [200, { id: "j-2" }];
    return null;
  };
  // Person-only routes (/v1) are served apart here; in production OPS_PC_PERSON_URL is unset and they use the hub URL.
  const person = await startFakePerson(hub);
  closers.push(() => person.close());
  const claudeDir = join(t.root, "claude");
  mkdirSync(claudeDir);
  const env: Record<string, string | undefined> = { ...t.env, FAKE_CLAUDE_DIR: claudeDir, ANTHROPIC_API_KEY: "sk-should-not-pass", OPS_PC_PERSON_URL: person.url };
  return { t, hub, env, claudeDir };
}

/** Writes the stub model's answer for call n (1-based). */
const reply = (dir: string, n: number, say: string, actions: unknown[] = []) =>
  writeFileSync(join(dir, `reply-${n}.json`), JSON.stringify({ say, actions }));
const calls = (dir: string) => (existsSync(join(dir, "count")) ? Number(readFileSync(join(dir, "count"), "utf8")) : 0);
const stdin = (dir: string, n: number) => readFileSync(join(dir, `stdin-${n}`), "utf8");
const argv = (dir: string, n: number) => readFileSync(join(dir, `argv-${n}`), "utf8").split("\n");
const flag = (dir: string, n: number, name: string) => {
  const a = argv(dir, n);
  return a[a.indexOf(name) + 1];
};

async function ask(env: Record<string, string | undefined>, conversation: string, text: string) {
  const io = captureIo(env);
  const rc = await main(["concierge", "ask", "--conversation", conversation, text], io);
  return { rc, out: io.lines.join("\n"), err: io.errors.join("\n") };
}
function setAccessToken(env: Record<string, string | undefined>) {
  const s = secretStore(env);
  s.set("access-client-id", "test-client-id.access");
  s.set("access-client-secret", "test-client-secret");
}

test("AC-5.1 'What needs to be done today?' runs quick today and the reply lists the hub's open tasks", async () => {
  const { hub, env, claudeDir } = await setup();
  reply(claudeDir, 1, "Here is your day.", [{ name: "query_tasks", args: { which: "today" } }]);
  const r = await ask(env, "c1", "What needs to be done today?");
  assert.equal(r.rc, 0, r.err);
  assert.deepEqual(hub.requests.map((q) => `${q.method} ${q.path}`), ["GET /d/v1/quick/today"]);
  // The titles come from the fake hub, not from the stub's text.
  assert.match(r.out, /Read chapter 4/);
  assert.match(r.out, /Lab report draft/);
  assert.match(r.out, /Here is your day\./);
  assert.match(stdin(claudeDir, 1), /What needs to be done today\?/);
});

test("AC-5.2 'mark the first one done' marks the first task listed in the previous turn", async () => {
  const { hub, env, claudeDir } = await setup();
  reply(claudeDir, 1, "Today:", [{ name: "query_tasks", args: { which: "today" } }]);
  assert.equal((await ask(env, "c1", "What needs to be done today?")).rc, 0);
  reply(claudeDir, 2, "Marked it done.", [{ name: "mark_progress", args: { task: "#1", answer: "done" } }]);
  const r = await ask(env, "c1", "mark the first one done");
  assert.equal(r.rc, 0, r.err);
  // The stub names only "#1": the id t-a is known from turn 1's hub answer alone.
  const progress = hub.requests.filter((q) => q.path.endsWith("/progress"));
  assert.deepEqual(progress, [{ method: "POST", path: "/d/v1/tasks/t-a/progress", body: { answer: "done" } }]);
  assert.match(stdin(claudeDir, 2), /Read chapter 4/);
  assert.match(r.out, /Marked it done\./);
});

test("AC-5.2 a task reference that the last listing does not hold is refused, with no hub call", async () => {
  const { hub, env, claudeDir } = await setup();
  reply(claudeDir, 1, "Done.", [{ name: "mark_progress", args: { task: "#1", answer: "done" } }]);
  const r = await ask(env, "c1", "mark the first one done");
  assert.equal(r.rc, 0, r.err);
  assert.equal(hub.requests.length, 0);
  assert.match(r.out, /not|no list/i);
});

test("AC-5.3 each action goes to its hub route", async () => {
  const { t, hub, env, claudeDir } = await setup();
  setAccessToken(t.env);
  const cases: { action: unknown; method: string; path: RegExp; person?: boolean }[] = [
    { action: { name: "query_tasks", args: { which: "next" } }, method: "GET", path: /^\/d\/v1\/quick\/next$/ },
    { action: { name: "query_tasks", args: { which: "open" } }, method: "GET", path: /^\/d\/v1\/tasks\?status=open$/ },
    { action: { name: "query_calendar", args: { from: "2026-11-25", to: "2026-11-27" } }, method: "GET", path: /^\/d\/v1\/schedule\?from=2026-11-25&to=2026-11-27$/ },
    { action: { name: "capture_task", args: { title: "Buy stamps", due_at: "2026-11-27" } }, method: "POST", path: /^\/d\/v1\/tasks\/upsert$/ },
    { action: { name: "propose_calendar_change", args: { kind: "move", title: "Move the study block to 4pm" } }, method: "POST", path: /^\/d\/v1\/proposals$/ },
    { action: { name: "answer_question", args: { question_id: "q-1", answer: "Use the standard library." } }, method: "POST", path: /^\/v1\/questions\/q-1\/answer$/, person: true },
  ];
  let n = 0;
  for (const c of cases) {
    n++;
    reply(claudeDir, n, "OK.", [c.action]);
    const before = hub.requests.length;
    const r = await ask(env, `c${n}`, "do it");
    assert.equal(r.rc, 0, r.err);
    const got = hub.requests.slice(before);
    assert.equal(got.length, 1, `${JSON.stringify(c.action)}: ${JSON.stringify(got)}`);
    assert.equal(got[0].method, c.method);
    assert.match(got[0].path, c.path);
    assert.equal(!!(got[0] as { person?: boolean }).person, !!c.person);
  }
  const upsert = hub.calls.find((x) => x.title === "Buy stamps")!;
  assert.equal(upsert.source, "manual");
  assert.equal(upsert.status, "open");
  const answer = hub.requests.find((q) => q.path === "/v1/questions/q-1/answer")!;
  assert.deepEqual(answer.body, { answer: "Use the standard library." });
  // The concierge model itself gets no tools.
  assert.equal(flag(claudeDir, 1, "--tools"), "");
});

test("AC-5.3 an unknown action or bad arguments are refused and nothing reaches the hub", async () => {
  const { hub, env, claudeDir } = await setup();
  reply(claudeDir, 1, "Sure.", [{ name: "delete_everything", args: {} }]);
  let r = await ask(env, "c1", "wipe it");
  assert.equal(r.rc, 0, r.err);
  assert.match(r.out, /delete_everything/);
  assert.match(r.out, /can't|cannot|not allowed|refused/i);
  reply(claudeDir, 2, "Sure.", [{ name: "query_tasks", args: { which: "../../admin" } }]);
  r = await ask(env, "c1", "list");
  assert.equal(r.rc, 0, r.err);
  assert.match(r.out, /can't|cannot|not allowed|refused/i);
  assert.equal(hub.requests.length, 0);
});

test("AC-5.3 a person-only action without the Access service token says it is not set up and sends nothing", async () => {
  const { hub, env, claudeDir } = await setup();
  reply(claudeDir, 1, "OK.", [{ name: "answer_question", args: { question_id: "q-1", answer: "yes" } }]);
  const r = await ask(env, "c1", "answer it");
  assert.equal(r.rc, 0, r.err);
  assert.match(r.out, /not set up/i);
  assert.equal(hub.requests.length, 0);
  assert.equal(hub.refused, 0);
});

test("AC-5.4 create_job is held and runs only on an exact yes/confirm in the same conversation", async () => {
  const { t, hub, env, claudeDir } = await setup();
  setAccessToken(t.env);
  const job = { name: "create_job", args: { repo: "ops-hub", path: ".", title: "Fix the flaky test", prompt: "Make test X stable." } };
  const jobs = () => hub.requests.filter((q) => q.path === "/v1/jobs");

  reply(claudeDir, 1, "I can start that job.", [job]);
  let r = await ask(env, "c1", "start a job to fix the flaky test");
  assert.equal(r.rc, 0, r.err);
  assert.equal(jobs().length, 0, "job ran on the model's word");
  assert.match(r.out, /Fix the flaky test/);
  assert.match(r.out, /yes|confirm/i);

  // A yes in another conversation does nothing to c1's held job.
  reply(claudeDir, 2, "Yes to what?");
  r = await ask(env, "c2", "yes");
  assert.equal(jobs().length, 0);

  // "yes please" is not exactly yes: the hold is dropped and the model answers it.
  reply(claudeDir, 3, "Okay.");
  r = await ask(env, "c1", "yes please");
  assert.equal(jobs().length, 0);
  reply(claudeDir, 4, "Yes to what?");
  r = await ask(env, "c1", "yes");
  assert.equal(jobs().length, 0, "the hold survived another message");

  // Held again, then confirmed: runs once, without asking the model.
  reply(claudeDir, 5, "I can start that job.", [job]);
  await ask(env, "c1", "start a job to fix the flaky test");
  const modelCalls = calls(claudeDir);
  r = await ask(env, "c1", " Confirm ");
  assert.equal(r.rc, 0, r.err);
  assert.equal(calls(claudeDir), modelCalls, "the confirm turn called the model");
  assert.equal(jobs().length, 1);
  const body = jobs()[0].body as Record<string, unknown>;
  assert.equal(body.title, "Fix the flaky test");
  assert.equal(body.repo, "milosanokklis-debug/ops-hub"); // AC-2.2 a bare name gets the default owner
  assert.equal(body.lane, "personal");
  assert.equal(typeof body.idempotency_key, "string");
  assert.ok((body.idempotency_key as string).length > 0);
  assert.equal((jobs()[0] as { person?: boolean }).person, true);
  assert.match(r.out, /j-1|started|created/i);
  // Confirming again does not run it twice.
  reply(claudeDir, 6, "Yes to what?");
  await ask(env, "c1", "yes");
  assert.equal(jobs().length, 1);
});

test("AC-5.6 run_email_now starts the email feed through systemd and says so", async () => {
  const { t, hub, env, claudeDir } = await setup();
  const bin = join(t.root, "sysbin");
  mkdirSync(bin);
  const log = join(t.root, "systemctl.log");
  writeFileSync(join(bin, "systemctl"), `#!/usr/bin/env bash\necho "$*" >> ${log}\n`);
  chmodSync(join(bin, "systemctl"), 0o755);
  reply(claudeDir, 1, "Checking your email now.", [{ name: "run_email_now", args: {} }]);
  const r = await ask({ ...env, PATH: `${bin}:${env.PATH}` }, "c1", "check my email now");
  assert.equal(r.rc, 0, r.err);
  const line = readFileSync(log, "utf8").trim();
  assert.match(line, /^--user start\b/);
  assert.match(line, /\bops-pc-email\.service$/);
  assert.match(r.out, /email/i);
  assert.equal(hub.requests.length, 0);
});

test("AC-5.7 the concierge model is sonnet by default and never haiku", async () => {
  const { env, claudeDir } = await setup();
  reply(claudeDir, 1, "Hi.");
  await ask(env, "c1", "hi");
  assert.equal(flag(claudeDir, 1, "--model"), "sonnet");
  reply(claudeDir, 2, "Hi.");
  await ask({ ...env, OPS_PC_MODEL: "haiku" }, "c1", "hi");
  assert.equal(flag(claudeDir, 2, "--model"), "sonnet");
  reply(claudeDir, 3, "Hi.");
  await ask({ ...env, OPS_PC_CONCIERGE_MODEL: "claude-haiku-4-5" }, "c1", "hi");
  assert.equal(flag(claudeDir, 3, "--model"), "sonnet");
  reply(claudeDir, 4, "Hi.");
  await ask({ ...env, OPS_PC_CONCIERGE_MODEL: "opus" }, "c1", "hi");
  assert.equal(flag(claudeDir, 4, "--model"), "opus");
  const childEnv = readFileSync(join(claudeDir, "env"), "utf8");
  assert.doesNotMatch(childEnv, /ANTHROPIC_API_KEY/);
});

test("AC-5.5 turn 1 is given to the model on turn 2; another conversation sees none of it", async () => {
  const { env, claudeDir } = await setup();
  reply(claudeDir, 1, "Noted the zebra plan.");
  assert.equal((await ask(env, "conv-a", "remember the zebra plan")).rc, 0);
  reply(claudeDir, 2, "Yes.");
  assert.equal((await ask(env, "conv-a", "what did I say?")).rc, 0);
  const second = stdin(claudeDir, 2);
  assert.match(second, /remember the zebra plan/);
  assert.match(second, /Noted the zebra plan\./);
  reply(claudeDir, 3, "No idea.");
  assert.equal((await ask(env, "conv-b", "what did I say?")).rc, 0);
  assert.doesNotMatch(stdin(claudeDir, 3), /zebra/);
});

test("AC-5.5 a conversation id outside [A-Za-z0-9_-]{1,64} is refused before any model call", async () => {
  const { env, claudeDir } = await setup();
  for (const bad of ["../x", "", "a".repeat(65), "a b"]) {
    const r = await ask(env, bad, "hi");
    assert.notEqual(r.rc, 0, bad);
    assert.match(r.err, /conversation/i);
  }
  assert.equal(calls(claudeDir), 0);
});

for (const [form, given] of [
  ["name", "personal-planner"],
  ["owner/name", "milosanokklis-debug/personal-planner"],
  ["GitHub URL", "https://github.com/milosanokklis-debug/personal-planner.git"],
  ["GitHub URL without .git", "https://github.com/milosanokklis-debug/personal-planner"],
] as const) {
  test(`AC-2.1 create_job accepts the repo as ${form} and sends owner/name`, async () => {
    const { t, hub, env, claudeDir } = await setup();
    setAccessToken(t.env);
    reply(claudeDir, 1, "Ready.", [{ name: "create_job", args: { repo: given, path: ".", title: "Fix it", prompt: "Do it." } }]);
    let r = await ask(env, "c1", "start a job");
    assert.equal(r.rc, 0, r.err);
    assert.match(r.out, /\(milosanokklis-debug\/personal-planner, /);
    r = await ask(env, "c1", "yes");
    const jobs = hub.requests.filter((q) => q.path === "/v1/jobs");
    assert.equal(jobs.length, 1);
    assert.equal((jobs[0].body as { repo: string }).repo, "milosanokklis-debug/personal-planner");
  });
}

test("AC-7.2 create_job refuses an owner that is not the owner's account, with a clear message and no hold", async () => {
  const { t, hub, env, claudeDir } = await setup();
  setAccessToken(t.env);
  let n = 0;
  for (const bad of ["someone-else/personal-planner", "https://github.com/someone-else/personal-planner.git", "a/b/c", "https://example.com/milosanokklis-debug/x"]) {
    reply(claudeDir, ++n, "Ready.", [{ name: "create_job", args: { repo: bad, path: ".", title: "Fix it", prompt: "Do it." } }]);
    const r = await ask(env, "c" + bad.length, "start a job");
    assert.match(r.out, /repo|account|owner/i, bad);
    assert.doesNotMatch(r.out, /Job ready/, bad);
  }
  assert.equal(hub.requests.filter((q) => q.path === "/v1/jobs").length, 0);
});

test("AC-7.2 OPS_PC_GITHUB_OWNERS lists the accounts that are allowed", async () => {
  const { t, env, claudeDir } = await setup();
  setAccessToken(t.env);
  reply(claudeDir, 1, "Ready.", [{ name: "create_job", args: { repo: "work-org/api", path: ".", title: "Fix it", prompt: "Do it." } }]);
  const r = await ask({ ...env, OPS_PC_GITHUB_OWNERS: "work-org, milosanokklis-debug" }, "c1", "start a job");
  assert.match(r.out, /\(work-org\/api, /); // AC-2.3 an allowed owner is kept
});

/** Runs fn while collecting what is written to stderr. */
async function stderrOf(fn: () => Promise<void>): Promise<string> {
  const orig = process.stderr.write;
  let out = "";
  process.stderr.write = ((c: string | Uint8Array) => { out += String(c); return true; }) as typeof process.stderr.write;
  try { await fn(); } finally { process.stderr.write = orig; }
  return out;
}
async function confirmJob(env: Record<string, string | undefined>, claudeDir: string, args: Record<string, unknown> = {}) {
  reply(claudeDir, 1, "I can start that job.", [{ name: "create_job", args: { repo: "ops-hub", path: ".", title: "Fix the flaky test", prompt: "Secret-ish prompt text.", ...args } }]);
  await ask(env, "c1", "start a job");
  let r!: Awaited<ReturnType<typeof ask>>;
  const err = await stderrOf(async () => { r = await ask(env, "c1", "yes"); });
  return { r, err };
}

test("AC-1.1 a confirmed create_job sends flow v3 and submits it, so it lands in qualifying", async () => {
  const { t, hub, env, claudeDir } = await setup();
  setAccessToken(t.env);
  const { r } = await confirmJob(env, claudeDir);
  const reqs = hub.requests.filter((q) => q.path.startsWith("/v1/jobs"));
  assert.equal((reqs[0].body as Record<string, unknown>).flow, "v3");
  assert.equal(reqs[1]?.path, "/v1/jobs/j-1/submit");
  assert.equal(reqs[1]?.method, "POST");
  assert.match(r.out, /j-1/);
  assert.match(r.out, /qualif|queued|picked up|started/i);
});

test("AC-1.2 every create_job outcome is logged to stderr without the prompt or secrets", async () => {
  const { t, hub, env, claudeDir } = await setup();
  setAccessToken(t.env);
  const { err } = await confirmJob(env, claudeDir, { lane: "work" });
  assert.match(err, /create_job/);
  assert.match(err, /j-1/);
  assert.match(err, /ops-hub/);
  assert.match(err, /work/);
  assert.doesNotMatch(err, /Secret-ish|test-client-secret/);

  const t2 = await setup();
  setAccessToken(t2.t.env);
  t2.hub.route = (m, p) => (m === "POST" && p === "/v1/jobs" ? [409, { error: "conflict", detail: "busy" }] : null);
  const bad = await confirmJob(t2.env, t2.claudeDir);
  assert.match(bad.err, /create_job/);
  assert.match(bad.err, /409/);
  assert.doesNotMatch(bad.err, /Secret-ish/);
  void hub;
});

test("AC-1.3 a hub refusal is told to the owner clearly and the job is not claimed as started", async () => {
  const { t, hub, env, claudeDir } = await setup();
  setAccessToken(t.env);
  hub.route = (m, p) => (m === "POST" && p === "/v1/jobs" ? [400, { error: "bad_request", detail: "repo unknown" }] : null);
  const { r } = await confirmJob(env, claudeDir);
  assert.match(r.out, /Could not create job/i);
  assert.match(r.out, /400/);
  assert.doesNotMatch(r.out, /Job started/);
});

test("AC-1.4 when submit fails the owner is told the job exists as a draft and is not running", async () => {
  const { t, hub, env, claudeDir } = await setup();
  setAccessToken(t.env);
  hub.route = (m, p) => (m === "POST" && p === "/v1/jobs" ? [200, { id: "j-9", state: "draft", flow: "v3" }] : m === "POST" && p === "/v1/jobs/j-9/submit" ? [409, { error: "bad_state", detail: "no" }] : null);
  const { r, err } = await confirmJob(env, claudeDir);
  assert.match(r.out, /j-9/);
  assert.match(r.out, /draft/i);
  assert.match(r.out, /not (started|running|submitted)/i);
  assert.match(err, /j-9/);
});

// ---- Files from the website chat (made-up ids and bytes) ----
const SHOT = { id: "a".repeat(32), name: "screenshot.png", mime: "image/png", size: 8 };
const SHOT_DATA = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString("base64");
const DOC = { id: "b".repeat(32), name: "notes.pdf", mime: "application/pdf", size: 2048 };
const core = () => import("../src/concierge/core.ts");

test("an image the owner sent reaches the model as an image block, and the files list is in the prompt", async () => {
  const { env, claudeDir } = await setup();
  reply(claudeDir, 1, "I see a screenshot.");
  const { answer, ATTACHMENTS_HELP } = await core();
  const r = await answer(env, "c1", "what is this?", fetch, { files: [{ ...SHOT, data: SHOT_DATA }, DOC] });
  assert.match(r.reply, /I see a screenshot\./);
  assert.equal(flag(claudeDir, 1, "--input-format"), "stream-json");
  const msg = JSON.parse(stdin(claudeDir, 1));
  const [text, image, ...rest] = msg.message.content;
  assert.deepEqual(image, { type: "image", source: { type: "base64", media_type: "image/png", data: SHOT_DATA } });
  assert.equal(rest.length, 0, "the pdf has no image block");
  assert.match(text.text, new RegExp(`Files the owner sent[^]*${SHOT.id} screenshot\\.png \\(image/png, 8 B\\)[^]*${DOC.id} notes\\.pdf \\(application/pdf, 2 KB\\)`));
  assert.ok(text.text.includes(ATTACHMENTS_HELP));
  assert.match(text.text, /attach_file: \{job_id, attachment_id\}/);
  // The next turn has no images, so it uses the plain JSON call; the files list stays in the prompt.
  reply(claudeDir, 2, "ok");
  await answer(env, "c1", "and now?", fetch);
  assert.equal(flag(claudeDir, 2, "--output-format"), "json");
  assert.match(stdin(claudeDir, 2), new RegExp(SHOT.id));
});

test("when the model fails with an image, it is asked again without it and the owner is told", async () => {
  const { env, claudeDir } = await setup();
  reply(claudeDir, 2, "Answered from the name.");
  const { answer } = await core();
  const r = await answer({ ...env, FAKE_CLAUDE_MODE: "fail_stream" }, "c1", "look", fetch, { files: [{ ...SHOT, data: SHOT_DATA }] });
  assert.equal(calls(claudeDir), 2);
  assert.equal(flag(claudeDir, 2, "--output-format"), "json");
  assert.match(r.reply, /could not view the image/);
  assert.match(r.reply, /Answered from the name\./);
});

test("create_job with attachments: held with the ids and footer; yes creates it and returns attach plus one line per file", async () => {
  const { t, hub, env, claudeDir } = await setup();
  setAccessToken(t.env);
  const { answer, ATTACHMENTS_FOOTER } = await core();
  reply(claudeDir, 1, "Ready.", [{ name: "create_job", args: { repo: "personal-planner", path: ".", title: "Fix the chat bug", prompt: "See the screenshot.", attachments: [SHOT.id, DOC.id] } }]);
  const held = await answer(env, "c1", "make a job with these", fetch, { files: [{ ...SHOT, data: SHOT_DATA }, DOC] });
  assert.equal(held.attach, undefined);
  assert.ok(held.reply.includes(`> ${ATTACHMENTS_FOOTER} screenshot.png (${SHOT.id}), notes.pdf (${DOC.id})`), held.reply);
  assert.equal(hub.requests.filter((q) => q.path === "/v1/jobs").length, 0);
  const done = await answer(env, "c1", "yes", fetch);
  const sent = hub.requests.find((q) => q.path === "/v1/jobs")!.body as { prompt: string };
  assert.ok(sent.prompt.endsWith(`\n\n${ATTACHMENTS_FOOTER} screenshot.png (${SHOT.id}), notes.pdf (${DOC.id})`));
  assert.deepEqual(done.attach, [{ attachment_id: SHOT.id, job_id: "j-1" }, { attachment_id: DOC.id, job_id: "j-1" }]);
  assert.ok(done.reply.includes('Attached screenshot.png to job "Fix the chat bug" (j-1).'));
  assert.ok(done.reply.includes('Attached notes.pdf to job "Fix the chat bug" (j-1).'));
});

test("attach_file links a sent file to an existing job (looked up on the hub) with one line", async () => {
  const { t, hub, env, claudeDir } = await setup();
  setAccessToken(t.env);
  const route = hub.route;
  hub.route = (m, p, b) => (m === "GET" && p === "/v1/jobs" ? [200, [{ id: "j-9", title: "Planner \u202ebug", state: "qualifying" }]] : route(m, p, b));
  const { answer } = await core();
  reply(claudeDir, 1, "Done.", [{ name: "attach_file", args: { job_id: "j-9", attachment_id: SHOT.id } }]);
  const r = await answer(env, "c1", "attach this to j-9", fetch, { files: [{ ...SHOT, data: SHOT_DATA }] });
  assert.deepEqual(r.attach, [{ attachment_id: SHOT.id, job_id: "j-9" }]);
  assert.ok(r.reply.includes('Attached screenshot.png to job "Planner bug" (j-9).'), r.reply);
  // An unknown job is refused and links nothing.
  reply(claudeDir, 2, "Done.", [{ name: "attach_file", args: { job_id: "j-404", attachment_id: SHOT.id } }]);
  const r2 = await answer(env, "c1", "attach it to j-404", fetch);
  assert.equal(r2.attach, undefined);
  assert.match(r2.reply, /Refused attach_file: job j-404 was not found/);
});

test("a file id the owner never sent is refused for attach_file and create_job", async () => {
  const { t, hub, env, claudeDir } = await setup();
  setAccessToken(t.env);
  const { answer } = await core();
  const never = "c".repeat(32);
  reply(claudeDir, 1, "Done.", [
    { name: "attach_file", args: { job_id: "j-1", attachment_id: never } },
    { name: "create_job", args: { repo: "ops-hub", path: ".", title: "X", prompt: "Y", attachments: [never] } },
  ]);
  const r = await answer(env, "c1", "attach", fetch, { files: [SHOT] });
  assert.equal(r.attach, undefined);
  assert.equal((r.reply.match(/is not a file the owner sent/g) ?? []).length, 2, r.reply);
  assert.equal(hub.requests.length, 0);
  // and nothing was held
  reply(claudeDir, 2, "Nothing held.");
  assert.equal((await answer(env, "c1", "yes", fetch)).attach, undefined);
  assert.equal(calls(claudeDir), 2);
});

test("a replayed message_id returns the same attach without running again", async () => {
  const { t, hub, env, claudeDir } = await setup();
  setAccessToken(t.env);
  const route = hub.route;
  hub.route = (m, p, b) => (m === "GET" && p === "/v1/jobs" ? [200, [{ id: "j-9", title: "T" }]] : route(m, p, b));
  const { answerOnce } = await core();
  reply(claudeDir, 1, "Done.", [{ name: "attach_file", args: { job_id: "j-9", attachment_id: SHOT.id } }]);
  const first = await answerOnce(env, "c1", "m-1", "attach", fetch, [SHOT]);
  const again = await answerOnce(env, "c1", "m-1", "attach", fetch, [SHOT]);
  assert.deepEqual(again, first);
  assert.deepEqual(first.attach, [{ attachment_id: SHOT.id, job_id: "j-9" }]);
  assert.equal(calls(claudeDir), 1);
});

test("the prompt names attachments and nothing says they are unfinished", async () => {
  const { ATTACHMENTS_HELP } = await core();
  assert.match(ATTACHMENTS_HELP, /Attachments work/);
  const phrase = ["still", "being", "built"].join(" ");
  const { spawnSync } = await import("node:child_process");
  const g = spawnSync("git", ["grep", "-il", phrase, "--", "."], { encoding: "utf8", cwd: join(import.meta.dirname, "..") });
  assert.equal(g.status, 1, `found in: ${g.stdout}`); // git grep exits 1 when nothing matches
});

// ---- Work Mode scope: conversation ids, tag line, lane and repo ----
type CoreMod = typeof import("../src/concierge/core.ts");
const WORK_TAG = "[project: o/r · lane: work]";
const OWNERS = { OPS_PC_GITHUB_OWNERS: "o, milosanokklis-debug" };
const jobBody = (hub: FakeHub) => hub.requests.find((q) => q.method === "POST" && q.path === "/v1/jobs")?.body as { lane: string; repo: string; path: string } | undefined;
const cj = (args: Record<string, unknown> = {}) => ({ name: "create_job", args: { title: "Fix it", prompt: "Do it.", ...args } });

test("parseConversation accepts legacy, work: and personal: ids and refuses everything else", async () => {
  const { parseConversation } = (await import("../src/concierge/core.ts")) as CoreMod;
  const ok: [string, unknown][] = [
    ["c1", { id: "c1" }],
    ["personal", { id: "personal", lane: "personal" }],
    ["personal:c1", { id: "personal:c1", lane: "personal" }],
    ["work:milosanokklis-debug/ops-qol-agents", { id: "work:milosanokklis-debug/ops-qol-agents", lane: "work", repo: "milosanokklis-debug/ops-qol-agents" }],
    ["work:my_org/my.repo", { id: "work:my_org/my.repo", lane: "work", repo: "my_org/my.repo" }],
  ];
  for (const [id, want] of ok) assert.deepEqual(parseConversation(id), want, id);
  const bad = ["work:../x", "work:a/../b", "work:a/b/c", "work:a/..", "work:/b", "work:a/", "work:a b/c", "work:a/b\n", "work:a\\b/c", "work:.../x",
    "personal:../x", "../x", "", "work:a%2fb/c", "work:a/b​", "work:", `work:o/${"x".repeat(199)}`, "x".repeat(65), "work:a/b\u0000"];
  for (const id of bad) assert.equal(parseConversation(id), null, JSON.stringify(id));
  assert.ok(parseConversation(`work:o/${"x".repeat(198)}`), "a 200-char project is fine");
});

test("question_id and job_id stay strict: a work: id is not an id", async () => {
  const { t, hub, env, claudeDir } = await setup();
  setAccessToken(t.env);
  reply(claudeDir, 1, "x", [
    { name: "answer_question", args: { question_id: "work:a/b", answer: "ok" } },
    { name: "attach_file", args: { job_id: "work:a/b", attachment_id: "f" } },
  ]);
  const r = await ask(env, "c1", "go");
  assert.match(r.out, /question_id is not an id/);
  assert.equal(hub.requests.filter((q) => q.path.startsWith("/v1/questions")).length, 0);
});

test("a work:o/r conversation makes a work job for o/r without lane or repo from the model", async () => {
  const { t, hub, env, claudeDir } = await setup();
  setAccessToken(t.env);
  const e = { ...env, ...OWNERS };
  reply(claudeDir, 1, "Ready.", [cj()]);
  const held = await ask(e, "work:o/r", "do the thing");
  assert.match(held.out, /Job ready: Fix it \(o\/r, \./);
  assert.doesNotMatch(held.out, /this thread is for/);
  assert.equal(jobBody(hub), undefined);
  assert.match(stdin(claudeDir, 1), /lane work and repo o\/r/);
  assert.equal((await ask(e, "work:o/r", "yes")).rc, 0);
  assert.deepEqual([jobBody(hub)?.lane, jobBody(hub)?.repo, jobBody(hub)?.path], ["work", "o/r", "."]);
});

test("scope wins over the model's lane and repo, and the confirmation says so", async () => {
  const { t, hub, env, claudeDir } = await setup();
  setAccessToken(t.env);
  const e = { ...env, ...OWNERS };
  reply(claudeDir, 1, "Ready.", [cj({ lane: "personal", repo: "ops-hub", path: "." })]);
  const held = await ask(e, "work:o/r", "do the thing");
  assert.match(held.out, /this thread is for o\/r; use the personal thread for other repos/);
  await ask(e, "work:o/r", "yes");
  assert.deepEqual([jobBody(hub)?.lane, jobBody(hub)?.repo], ["work", "o/r"]);
});

test("the tag line sets lane and repo in a plain conversation; no scope keeps lane personal", async () => {
  const { t, hub, env, claudeDir } = await setup();
  setAccessToken(t.env);
  const e = { ...env, ...OWNERS };
  reply(claudeDir, 1, "Ready.", [cj()]);
  await ask(e, "c1", `${WORK_TAG}\ndo the thing`);
  await ask(e, "c1", `${WORK_TAG}\nyes`);
  assert.deepEqual([jobBody(hub)?.lane, jobBody(hub)?.repo], ["work", "o/r"]);

  const t2 = await setup();
  setAccessToken(t2.t.env);
  reply(t2.claudeDir, 1, "Ready.", [cj({ repo: "ops-hub", path: "." })]);
  await ask(t2.env, "c1", "do the thing");
  await ask(t2.env, "c1", "yes");
  assert.deepEqual([jobBody(t2.hub)?.lane, jobBody(t2.hub)?.repo], ["personal", "milosanokklis-debug/ops-hub"]);
});

test("the conversation id wins over a disagreeing tag, with one stderr line", async () => {
  const { t, hub, env, claudeDir } = await setup();
  setAccessToken(t.env);
  const e = { ...env, ...OWNERS };
  reply(claudeDir, 1, "Ready.", [cj()]);
  const err = await stderrOf(async () => { await ask(e, "work:o/r", "[project: o/other · lane: work]\ndo it"); });
  assert.equal(err.split("\n").filter((l) => /scope/.test(l)).length, 1, err);
  await ask(e, "work:o/r", "yes");
  assert.equal(jobBody(hub)?.repo, "o/r");
});

test("a scope owner outside OPS_PC_GITHUB_OWNERS is refused naming the setting, and nothing is held", async () => {
  const { t, hub, env, claudeDir } = await setup();
  setAccessToken(t.env);
  reply(claudeDir, 1, "Ready.", [cj()]);
  const r = await ask(env, "work:stranger/r", "do it");
  assert.match(r.out, /stranger/);
  assert.match(r.out, /OPS_PC_GITHUB_OWNERS/);
  assert.doesNotMatch(r.out, /Job ready/);
  reply(claudeDir, 2, "Yes to what?");
  await ask(env, "work:stranger/r", "yes");
  assert.equal(jobBody(hub), undefined);
});

test("a Work Mode yes (tag line + yes) confirms; 'yes please' does not; personal tag works too", async () => {
  const { t, hub, env, claudeDir } = await setup();
  setAccessToken(t.env);
  const e = { ...env, ...OWNERS };
  reply(claudeDir, 1, "Ready.", [cj()]);
  await ask(e, "work:o/r", `${WORK_TAG}\ndo it`);
  reply(claudeDir, 2, "ok");
  await ask(e, "work:o/r", `${WORK_TAG}\nyes please`);
  assert.equal(jobBody(hub), undefined);

  reply(claudeDir, 3, "Ready.", [cj()]);
  await ask(e, "work:o/r", `${WORK_TAG}\ndo it`);
  const n = calls(claudeDir);
  await ask(e, "work:o/r", `${WORK_TAG}\nyes`);
  assert.equal(calls(claudeDir), n, "confirm called the model");
  assert.equal(jobBody(hub)?.lane, "work");

  const p = await setup();
  setAccessToken(p.t.env);
  reply(p.claudeDir, 1, "Ready.", [cj({ repo: "ops-hub", path: "." })]);
  await ask(p.env, "personal", "[lane: personal]\ndo it");
  await ask(p.env, "personal", "[lane: personal]\nyes");
  assert.equal(jobBody(p.hub)?.lane, "personal");
});

test("no repo known: the guess is the most common repo of the lane's jobs, marked; an empty list asks a question", async () => {
  const { t, hub, env, claudeDir } = await setup();
  setAccessToken(t.env);
  const e = { ...env, ...OWNERS };
  const base = hub.route;
  hub.route = (m, p, b) => (m === "GET" && p === "/v1/jobs"
    ? [200, [
        { id: "a", lane: "work", repo: "o/x", title: "t" }, { id: "b", lane: "personal", repo: "milosanokklis-debug/p", title: "t" },
        { id: "c", lane: "work", repo: "o/y", title: "t" }, { id: "d", lane: "work", repo: "o/y", title: "t" },
        { id: "e", lane: "work", repo: "evil/z", title: "t" }, { id: "f", lane: "work", repo: "evil/z", title: "t" }, { id: "g", lane: "work", repo: "evil/z", title: "t" },
      ]]
    : base(m, p, b));
  reply(claudeDir, 1, "Ready.", [cj({ lane: "work" })]);
  const held = await ask(e, "c1", "do it");
  assert.match(held.out, /\(o\/y, /);
  assert.match(held.out, /best guess from your recent work jobs; say the repo if it is wrong/);
  await ask(e, "c1", "yes");
  assert.deepEqual([jobBody(hub)?.lane, jobBody(hub)?.repo], ["work", "o/y"]);

  const t2 = await setup();
  setAccessToken(t2.t.env);
  t2.hub.route = (m, p) => (m === "GET" && p === "/v1/jobs" ? [200, []] : null);
  reply(t2.claudeDir, 1, "Ready.", [cj()]);
  const q = await ask(t2.env, "c1", "do it");
  assert.match(q.out, /Which repo should this job use\? Known personal repos:/);
  assert.doesNotMatch(q.out, /Job ready/);
  reply(t2.claudeDir, 2, "?");
  await ask(t2.env, "c1", "yes");
  assert.equal(jobBody(t2.hub), undefined);
});

const reportsOf = (hub: FakeHub, path: string) => hub.reports.filter((r) => r.path === path).map((r) => r.body as Record<string, unknown>);

test("AC-4.1 a turn that called the model posts a qol:concierge run and concierge health; a failed one adds the error", async () => {
  const { hub, env, claudeDir } = await setup();
  reply(claudeDir, 1, "Hi.");
  const { answer } = await core();
  await answer(env, "c1", "hello", fetch);
  await assert.rejects(answer({ ...env, FAKE_CLAUDE_MODE: "exit" }, "c1", "again", fetch));
  const runs = reportsOf(hub, "/d/v1/runs");
  assert.deepEqual(runs.map((r) => [r.role, r.agent, r.outcome]), [["qol", "qol:concierge", "done"], ["qol", "qol:concierge", "error"]]);
  const [ok, failed] = reportsOf(hub, "/d/v1/feeds/health");
  assert.equal(reportsOf(hub, "/d/v1/feeds/health").length, 2);
  assert.equal(ok.feed, "concierge");
  assert.ok(ok.last_success_at);
  assert.equal(ok.items, undefined);
  assert.equal(failed.feed, "concierge");
  assert.equal(failed.last_success_at, ok.last_success_at);
  assert.ok(failed.last_error_at);
  assert.match(String(failed.last_error), /claude -p failed/);
});

test("AC-4.1 a --print turn posts no concierge health", async () => {
  const { hub, env, claudeDir } = await setup();
  reply(claudeDir, 1, "Hi.");
  const { answer } = await core();
  await answer(env, "c1", "hello", fetch, { print: true });
  assert.equal(reportsOf(hub, "/d/v1/feeds/health").length, 0);
});

test("done-when: a hub that answers 500 to reports leaves the concierge reply unchanged", async () => {
  const a = await setup();
  reply(a.claudeDir, 1, "Hi.");
  const b = await setup();
  reply(b.claudeDir, 1, "Hi.");
  b.hub.reportStatus = 500;
  const { answer } = await core();
  const ok = await answer(a.env, "c1", "hello", fetch);
  const bad = await answer(b.env, "c1", "hello", fetch);
  assert.deepEqual(bad, ok);
  assert.equal(b.hub.reports.length, 2);
});
