import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { secretStore } from "../src/common/secrets.ts";
import { testEnv } from "./helpers/env.ts";

const entry = (dir: string, service: string, account: string) => join(dir, "store", `service=${service};account=${account};`);

test("a keychain secret stored under the legacy ops-pc-agents service is found and copied to ops-qol-agents", () => {
  const t = testEnv();
  mkdirSync(join(t.secretDir, "store"), { recursive: true });
  writeFileSync(entry(t.secretDir, "ops-pc-agents", "x"), "legacy-value");
  assert.equal(secretStore(t.env).get("x"), "legacy-value");
  assert.equal(readFileSync(entry(t.secretDir, "ops-qol-agents", "x"), "utf8"), "legacy-value");
  assert.ok(existsSync(entry(t.secretDir, "ops-pc-agents", "x")), "the legacy entry is kept");
  assert.ok(t.secretCalls().every((c) => !c.includes("legacy-value")));
});

test("a secret under the new service is used without touching the legacy one", () => {
  const t = testEnv();
  mkdirSync(join(t.secretDir, "store"), { recursive: true });
  writeFileSync(entry(t.secretDir, "ops-qol-agents", "x"), "new-value");
  writeFileSync(entry(t.secretDir, "ops-pc-agents", "x"), "legacy-value");
  assert.equal(secretStore(t.env).get("x"), "new-value");
  assert.ok(t.secretCalls().every((c) => !c.includes("ops-pc-agents")), t.secretCalls().join("\n"));
});
