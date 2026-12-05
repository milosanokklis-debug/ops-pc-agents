import { test, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, mkdirSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { runModel, ModelError } from "../src/common/model.ts";
import { main } from "../src/cli.ts";
import { loadPrivateKey, publicKeyOf, setDevice } from "../src/common/device.ts";
import { testEnv, captureIo } from "./helpers/env.ts";
import { startFakeHub, type FakeHub } from "./helpers/fake-hub.ts";

const SCHEMA = { type: "object", properties: { n: { type: "integer" } }, required: ["n"] };
const PROMPT = "PROMPT-MARKER estimate the made-up worksheet";
const validate = (o: unknown) => {
  const n = (o as { n?: unknown }).n;
  if (typeof n !== "number") throw new Error("n is not a number");
  return n;
};

function setup(mode = "ok", reply: unknown = { n: 42 }) {
  const t = testEnv();
  const dir = join(t.root, "claude");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "reply.json"), JSON.stringify(reply));
  const env = { ...t.env, FAKE_CLAUDE_DIR: dir, FAKE_CLAUDE_MODE: mode };
  return { t, dir, env };
}

test("AC-4.1 the child gets headless JSON flags and the prompt on stdin; structured_output comes back", async () => {
  const { dir, env } = setup();
  assert.equal(await runModel({ feed: "email", prompt: PROMPT, schema: SCHEMA, validate }, env), 42);
  const argv = readFileSync(join(dir, "argv"), "utf8").trim().split("\n");
  for (const flag of ["-p", "--no-session-persistence", "--strict-mcp-config"]) assert.ok(argv.includes(flag), flag);
  assert.equal(argv[argv.indexOf("--output-format") + 1], "json");
  assert.deepEqual(JSON.parse(argv[argv.indexOf("--json-schema") + 1]), SCHEMA);
  assert.equal(argv[argv.indexOf("--tools") + 1], "");
  assert.ok(argv.includes("--model"));
  for (const flag of ["--disable-slash-commands"]) assert.ok(argv.includes(flag), flag);
  assert.equal(argv[argv.indexOf("--setting-sources") + 1], "user");
  assert.equal(argv[argv.indexOf("--permission-mode") + 1], "dontAsk");
  assert.ok(!argv.some((a) => a.includes("PROMPT-MARKER")), "prompt in argv");
  assert.equal(readFileSync(join(dir, "stdin"), "utf8"), PROMPT);
});

test("AC-4.2 API keys in the parent env never reach the child", async () => {
  const { dir, env } = setup();
  await runModel({ feed: "email", prompt: PROMPT, schema: SCHEMA, validate }, { ...env, ANTHROPIC_API_KEY: "sk-parent", ANTHROPIC_AUTH_TOKEN: "tok-parent" });
  const childEnv = readFileSync(join(dir, "env"), "utf8");
  assert.ok(!/^ANTHROPIC_API_KEY=/m.test(childEnv));
  assert.ok(!/^ANTHROPIC_AUTH_TOKEN=/m.test(childEnv));
});

test("AC-4.2 other provider and endpoint switches never reach the child", async () => {
  const { dir, env } = setup();
  await runModel({ feed: "email", prompt: PROMPT, schema: SCHEMA, validate }, { ...env, ANTHROPIC_BASE_URL: "http://x.test", CLAUDE_CODE_USE_BEDROCK: "1", CLAUDE_CODE_USE_VERTEX: "1" });
  const childEnv = readFileSync(join(dir, "env"), "utf8");
  assert.ok(!/^ANTHROPIC_/m.test(childEnv), "ANTHROPIC_* in child env");
  assert.ok(!/^CLAUDE_CODE_USE_/m.test(childEnv), "CLAUDE_CODE_USE_* in child env");
});

test("AC-4.3 the keychain subscription token goes to the child only", async () => {
  const { t, dir, env } = setup();
  mkdirSync(join(t.secretDir, "store"), { recursive: true });
  writeFileSync(join(t.secretDir, "store", "service=claude-code;account=oauth-token;"), "fake-oauth-token");
  const before = process.env.CLAUDE_CODE_OAUTH_TOKEN;
  await runModel({ feed: "email", prompt: PROMPT, schema: SCHEMA, validate }, env);
  assert.match(readFileSync(join(dir, "env"), "utf8"), /^CLAUDE_CODE_OAUTH_TOKEN=fake-oauth-token$/m);
  assert.equal(process.env.CLAUDE_CODE_OAUTH_TOKEN, before);
  assert.equal((env as Record<string, string | undefined>).CLAUDE_CODE_OAUTH_TOKEN, undefined);
});

test("AC-4.3 without a keychain token the child env has none set by us", async () => {
  const { dir, env } = setup();
  await runModel({ feed: "email", prompt: PROMPT, schema: SCHEMA, validate }, env);
  assert.ok(!/^CLAUDE_CODE_OAUTH_TOKEN=/m.test(readFileSync(join(dir, "env"), "utf8")));
});

for (const [mode, reply] of [["exit", { n: 1 }], ["nonjson", { n: 1 }], ["null", { n: 1 }], ["is_error", { n: 1 }], ["ok", { n: "nope" }]] as const) {
  test(`AC-4.4 ${mode === "ok" ? "invalid output" : mode} throws a ModelError without the prompt`, async () => {
    const { env } = setup(mode, reply);
    await assert.rejects(runModel({ feed: "email", prompt: PROMPT, schema: SCHEMA, validate }, env), (e: unknown) => {
      assert.ok(e instanceof ModelError, String(e));
      assert.ok(!(e as Error).message.includes("PROMPT-MARKER"), (e as Error).message);
      return true;
    });
  });
}

test("AC-4.4 a validator that quotes its input does not leak it into the ModelError", async () => {
  const { env } = setup("ok", { n: "PROMPT-MARKER echoed back" });
  const quoting = (o: unknown) => {
    throw new Error(`bad value ${JSON.stringify(o)} for ${PROMPT}`);
  };
  await assert.rejects(runModel({ feed: "email", prompt: PROMPT, schema: SCHEMA, validate: quoting }, env), (e: unknown) => {
    assert.ok(e instanceof ModelError);
    assert.ok(!(e as Error).message.includes("PROMPT-MARKER"), (e as Error).message);
    return true;
  });
});

const TOKEN_FILE_VALUE = "file-oauth-token-VALUE";
function tokenFile(t: { env: Record<string, string | undefined> }, mode: number) {
  const dir = join(t.env.HOME!, ".config", "ops");
  mkdirSync(dir, { recursive: true });
  const f = join(dir, "claude-token");
  writeFileSync(f, TOKEN_FILE_VALUE + "\n");
  chmodSync(f, mode);
  return f;
}

test("AC-1.1 secret-tool exits 1 and a 0600 token file: the child gets the file token in env, not argv", async () => {
  const { t, dir, env } = setup();
  tokenFile(t, 0o600);
  await runModel({ feed: "email", prompt: PROMPT, schema: SCHEMA, validate }, env);
  assert.match(readFileSync(join(dir, "env"), "utf8"), new RegExp(`^CLAUDE_CODE_OAUTH_TOKEN=${TOKEN_FILE_VALUE}$`, "m"));
  assert.ok(!readFileSync(join(dir, "argv"), "utf8").includes(TOKEN_FILE_VALUE));
});

test("AC-1.1 XDG_CONFIG_HOME moves the token file", async () => {
  const { t, dir, env } = setup();
  const xdg = join(t.root, "xdg");
  mkdirSync(join(xdg, "ops"), { recursive: true });
  writeFileSync(join(xdg, "ops", "claude-token"), "xdg-token\n", { mode: 0o600 });
  await runModel({ feed: "email", prompt: PROMPT, schema: SCHEMA, validate }, { ...env, XDG_CONFIG_HOME: xdg });
  assert.match(readFileSync(join(dir, "env"), "utf8"), /^CLAUDE_CODE_OAUTH_TOKEN=xdg-token$/m);
});

test("AC-1.2 a secret-tool that hangs does not block: the file token is used after the timeout", async () => {
  const { t, dir, env } = setup();
  tokenFile(t, 0o600);
  const hang = join(t.root, "hangbin");
  mkdirSync(hang);
  writeFileSync(join(hang, "secret-tool"), "#!/usr/bin/env bash\nexec sleep 30\n", { mode: 0o755 });
  const started = Date.now();
  await runModel({ feed: "email", prompt: PROMPT, schema: SCHEMA, validate }, { ...env, PATH: `${hang}:${t.env.PATH}`, OPS_PC_KEYRING_TIMEOUT_MS: "300" });
  assert.ok(Date.now() - started < 10_000);
  assert.match(readFileSync(join(dir, "env"), "utf8"), new RegExp(`^CLAUDE_CODE_OAUTH_TOKEN=${TOKEN_FILE_VALUE}$`, "m"));
});

test("AC-1.3 a token file readable by group or others is refused with a clear error and no token is used", async () => {
  const { t, dir, env } = setup();
  const f = tokenFile(t, 0o644);
  await assert.rejects(runModel({ feed: "email", prompt: PROMPT, schema: SCHEMA, validate }, env), (e: unknown) => {
    assert.ok(e instanceof ModelError, String(e));
    const m = (e as Error).message;
    assert.ok(m.includes(f) && /chmod 600/.test(m), m);
    assert.ok(!m.includes(TOKEN_FILE_VALUE));
    return true;
  });
  let childEnv = "";
  try { childEnv = readFileSync(join(dir, "env"), "utf8"); } catch { /* child never started */ }
  assert.ok(!childEnv.includes(TOKEN_FILE_VALUE));
});

test("AC-1.4 the env token is used when there is no keyring token; the keyring beats env and file", async () => {
  const a = setup();
  await runModel({ feed: "email", prompt: PROMPT, schema: SCHEMA, validate }, { ...a.env, CLAUDE_CODE_OAUTH_TOKEN: "env-token" });
  assert.match(readFileSync(join(a.dir, "env"), "utf8"), /^CLAUDE_CODE_OAUTH_TOKEN=env-token$/m);

  const b = setup();
  tokenFile(b.t, 0o600);
  await runModel({ feed: "email", prompt: PROMPT, schema: SCHEMA, validate }, { ...b.env, CLAUDE_CODE_OAUTH_TOKEN: "env-token" });
  assert.match(readFileSync(join(b.dir, "env"), "utf8"), /^CLAUDE_CODE_OAUTH_TOKEN=env-token$/m, "env beats file");

  const c = setup();
  tokenFile(c.t, 0o600);
  mkdirSync(join(c.t.secretDir, "store"), { recursive: true });
  writeFileSync(join(c.t.secretDir, "store", "service=claude-code;account=oauth-token;"), "keyring-token");
  await runModel({ feed: "email", prompt: PROMPT, schema: SCHEMA, validate }, { ...c.env, CLAUDE_CODE_OAUTH_TOKEN: "env-token" });
  assert.match(readFileSync(join(c.dir, "env"), "utf8"), /^CLAUDE_CODE_OAUTH_TOKEN=keyring-token$/m);
});

// A 1x1 PNG, base64 (made up for the test).
const PNG_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";

test("images: stream-json in and out, one user message with a text block and a base64 image block", async () => {
  const { dir, env } = setup();
  assert.equal(await runModel({ feed: "email", prompt: PROMPT, schema: SCHEMA, validate, images: [{ mime: "image/png", data: PNG_B64 }] }, env), 42);
  const argv = readFileSync(join(dir, "argv"), "utf8").trim().split("\n");
  assert.equal(argv[argv.indexOf("--input-format") + 1], "stream-json");
  assert.equal(argv[argv.indexOf("--output-format") + 1], "stream-json");
  assert.ok(argv.includes("--verbose"));
  assert.deepEqual(JSON.parse(argv[argv.indexOf("--json-schema") + 1]), SCHEMA);
  assert.ok(!argv.some((a) => a.includes(PNG_B64)), "image in argv");
  const lines = readFileSync(join(dir, "stdin"), "utf8").trim().split("\n");
  assert.equal(lines.length, 1);
  assert.deepEqual(JSON.parse(lines[0]), {
    type: "user",
    message: { role: "user", content: [{ type: "text", text: PROMPT }, { type: "image", source: { type: "base64", media_type: "image/png", data: PNG_B64 } }] },
  });
});

test("images: a stream with no result line or an error result is a ModelError", async () => {
  for (const mode of ["nonjson", "is_error"]) {
    const { env } = setup(mode);
    await assert.rejects(runModel({ feed: "email", prompt: PROMPT, schema: SCHEMA, validate, images: [{ mime: "image/png", data: PNG_B64 }] }, env), ModelError);
  }
});

test("no images (or an empty list): argv keeps --output-format json and no stream flags", async () => {
  const { dir, env } = setup();
  await runModel({ feed: "email", prompt: PROMPT, schema: SCHEMA, validate, images: [] }, env);
  const argv = readFileSync(join(dir, "argv"), "utf8").trim().split("\n");
  assert.equal(argv[argv.indexOf("--output-format") + 1], "json");
  assert.ok(!argv.includes("--input-format") && !argv.includes("--verbose"));
  assert.equal(readFileSync(join(dir, "stdin"), "utf8"), PROMPT);
});

const hubs: FakeHub[] = [];
after(() => Promise.allSettled(hubs.map((h) => h.close())));

async function withHub(env: Record<string, string | undefined>): Promise<FakeHub> {
  await main(["device", "init"], captureIo(env));
  const hub = await startFakeHub({ id: "dev-1", publicKey: await publicKeyOf(loadPrivateKey(env)!) });
  hubs.push(hub);
  setDevice(env, "dev-1", hub.url);
  return hub;
}

const runsOf = (hub: FakeHub) => hub.reports.filter((r) => r.path === "/d/v1/runs").map((r) => r.body as Record<string, unknown>);

test("AC-2.1 a successful call posts one qol run with the CLI's tokens, cost and real model id", async () => {
  const { env } = setup();
  const hub = await withHub(env);
  assert.equal(await runModel({ feed: "email", prompt: PROMPT, schema: SCHEMA, validate }, env), 42);
  const runs = runsOf(hub);
  assert.equal(runs.length, 1);
  const r = runs[0];
  assert.equal(r.role, "qol");
  assert.equal(r.agent, "qol:email");
  assert.equal(r.outcome, "done");
  assert.equal(r.model, "claude-sonnet-fake-1");
  assert.equal(r.input_tokens, 120);
  assert.equal(r.output_tokens, 30);
  assert.equal(r.cache_read_tokens, 7);
  assert.equal(r.cache_write_tokens, 3);
  assert.equal(r.cost_usd, 0.0123);
  assert.equal(r.num_turns, 2);
  assert.equal(r.duration_ms, 4321);
  assert.ok(Date.parse(String(r.started_at)) <= Date.parse(String(r.ended_at)));
  assert.ok(!JSON.stringify(r).includes("PROMPT-MARKER"), "prompt text in the report");
  await hub.close();
});

test("AC-2.2 a failed child still throws ModelError and posts one error run with the alias as model", async () => {
  const { env } = setup("exit");
  const hub = await withHub(env);
  await assert.rejects(runModel({ feed: "email", prompt: PROMPT, schema: SCHEMA, validate, model: "haiku" }, env), ModelError);
  const runs = runsOf(hub);
  assert.equal(runs.length, 1);
  assert.equal(runs[0].outcome, "error");
  assert.equal(runs[0].agent, "qol:email");
  assert.equal(runs[0].model, "haiku");
  assert.equal(runs[0].input_tokens, undefined);
  await hub.close();
});

test("AC-2.3 a hub that answers 500 leaves the result unchanged", async (ctx) => {
  const { env } = setup();
  const hub = await withHub(env);
  hub.reportStatus = 500;
  ctx.mock.method(process.stderr, "write", () => true);
  assert.equal(await runModel({ feed: "email", prompt: PROMPT, schema: SCHEMA, validate }, env), 42);
  ctx.mock.restoreAll();
  assert.equal(runsOf(hub).length, 1);
  await hub.close();
});

test("AC-2.4 a child that never started posts no run", async () => {
  const { env } = setup();
  const hub = await withHub(env);
  await assert.rejects(runModel({ feed: "email", prompt: PROMPT, schema: SCHEMA, validate, timeoutMs: 500 }, { ...env, OPS_PC_CLAUDE_BIN: "/nonexistent/claude" }), ModelError);
  assert.equal(runsOf(hub).length, 0);
  await hub.close();
});

test("AC-2.1 negative, fractional or non-number usage fields are left out of the run", async () => {
  const { env } = setup("bad_usage");
  const hub = await withHub(env);
  assert.equal(await runModel({ feed: "email", prompt: PROMPT, schema: SCHEMA, validate, model: "sonnet" }, env), 42);
  const [r] = runsOf(hub);
  const { run_key: _k, started_at: _s, ended_at: _e, ...rest } = r;
  assert.deepEqual(rest, { role: "qol", agent: "qol:email", outcome: "done", model: "sonnet" });
  await hub.close();
});
