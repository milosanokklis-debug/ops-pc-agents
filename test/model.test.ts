import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { runModel, ModelError } from "../src/common/model.ts";
import { testEnv } from "./helpers/env.ts";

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
  assert.equal(await runModel({ prompt: PROMPT, schema: SCHEMA, validate }, env), 42);
  const argv = readFileSync(join(dir, "argv"), "utf8").trim().split("\n");
  for (const flag of ["-p", "--no-session-persistence", "--strict-mcp-config"]) assert.ok(argv.includes(flag), flag);
  assert.equal(argv[argv.indexOf("--output-format") + 1], "json");
  assert.deepEqual(JSON.parse(argv[argv.indexOf("--json-schema") + 1]), SCHEMA);
  assert.equal(argv[argv.indexOf("--tools") + 1], "");
  assert.ok(argv.includes("--model"));
  assert.ok(!argv.some((a) => a.includes("PROMPT-MARKER")), "prompt in argv");
  assert.equal(readFileSync(join(dir, "stdin"), "utf8"), PROMPT);
});

test("AC-4.2 API keys in the parent env never reach the child", async () => {
  const { dir, env } = setup();
  await runModel({ prompt: PROMPT, schema: SCHEMA, validate }, { ...env, ANTHROPIC_API_KEY: "sk-parent", ANTHROPIC_AUTH_TOKEN: "tok-parent" });
  const childEnv = readFileSync(join(dir, "env"), "utf8");
  assert.ok(!/^ANTHROPIC_API_KEY=/m.test(childEnv));
  assert.ok(!/^ANTHROPIC_AUTH_TOKEN=/m.test(childEnv));
});

test("AC-4.3 the keychain subscription token goes to the child only", async () => {
  const { t, dir, env } = setup();
  mkdirSync(join(t.secretDir, "store"), { recursive: true });
  writeFileSync(join(t.secretDir, "store", "service=claude-code;account=oauth-token;"), "fake-oauth-token");
  const before = process.env.CLAUDE_CODE_OAUTH_TOKEN;
  await runModel({ prompt: PROMPT, schema: SCHEMA, validate }, env);
  assert.match(readFileSync(join(dir, "env"), "utf8"), /^CLAUDE_CODE_OAUTH_TOKEN=fake-oauth-token$/m);
  assert.equal(process.env.CLAUDE_CODE_OAUTH_TOKEN, before);
  assert.equal((env as Record<string, string | undefined>).CLAUDE_CODE_OAUTH_TOKEN, undefined);
});

test("AC-4.3 without a keychain token the child env has none set by us", async () => {
  const { dir, env } = setup();
  await runModel({ prompt: PROMPT, schema: SCHEMA, validate }, env);
  assert.ok(!/^CLAUDE_CODE_OAUTH_TOKEN=/m.test(readFileSync(join(dir, "env"), "utf8")));
});

for (const [mode, reply] of [["exit", null], ["nonjson", null], ["is_error", null], ["ok", { n: "nope" }]] as const) {
  test(`AC-4.4 ${mode === "ok" ? "invalid output" : mode} throws a ModelError without the prompt`, async () => {
    const { env } = setup(mode, reply ?? { n: 1 });
    await assert.rejects(runModel({ prompt: PROMPT, schema: SCHEMA, validate }, env), (e: unknown) => {
      assert.ok(e instanceof ModelError, String(e));
      assert.ok(!(e as Error).message.includes("PROMPT-MARKER"), (e as Error).message);
      return true;
    });
  });
}
