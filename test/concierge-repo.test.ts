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
    if (method === "GET" && path === "/d/v1/quick/today") return [200, { text: "", items: [] }];
    if (method === "GET" && path === "/d/v1/quick/next") return [200, { text: "next", items: [] }];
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


test("AC-2.2 a bare repo name gets the first OPS_PC_GITHUB_OWNERS account and is sent as owner/name", async () => {
  const { t, hub, env, claudeDir } = await setup();
  setAccessToken(t.env);
  const e = { ...env, OPS_PC_GITHUB_OWNERS: "work-org, milosanokklis-debug" };
  reply(claudeDir, 1, "Ready.", [{ name: "create_job", args: { repo: "api", path: ".", title: "Fix it", prompt: "Do it." } }]);
  await ask(e, "c1", "start a job");
  await ask(e, "c1", "yes");
  const jobs = hub.requests.filter((q) => q.path === "/v1/jobs");
  assert.equal(jobs.length, 1);
  assert.equal((jobs[0].body as { repo: string }).repo, "work-org/api");
});

test("AC-2.3 an allowed owner/name is sent as given; a foreign owner is refused", async () => {
  const { t, hub, env, claudeDir } = await setup();
  setAccessToken(t.env);
  const e = { ...env, OPS_PC_GITHUB_OWNERS: "work-org, milosanokklis-debug" };
  reply(claudeDir, 1, "Ready.", [{ name: "create_job", args: { repo: "work-org/api", path: ".", title: "Fix it", prompt: "Do it." } }]);
  await ask(e, "c1", "start a job");
  await ask(e, "c1", "yes");
  assert.equal((hub.requests.filter((q) => q.path === "/v1/jobs")[0].body as { repo: string }).repo, "work-org/api");
  reply(claudeDir, 2, "Ready.", [{ name: "create_job", args: { repo: "evil/api", path: ".", title: "Fix it", prompt: "Do it." } }]);
  const r = await ask(e, "c2", "start a job");
  assert.match(r.out, /not one of your GitHub accounts/);
  assert.equal(hub.requests.filter((q) => q.path === "/v1/jobs").length, 1);
});

test("AC-2.4 an OPS_PC_GITHUB_OWNERS with no usable entry falls back to the default account for both forms", async () => {
  const { t, hub, env, claudeDir } = await setup();
  setAccessToken(t.env);
  const e = { ...env, OPS_PC_GITHUB_OWNERS: " , " };
  reply(claudeDir, 1, "Ready.", [{ name: "create_job", args: { repo: "milosanokklis-debug/api", path: ".", title: "Fix it", prompt: "Do it." } }]);
  const r = await ask(e, "c1", "start a job");
  assert.match(r.out, /\(milosanokklis-debug\/api, /);
  await ask(e, "c1", "yes");
  assert.equal((hub.requests.filter((q) => q.path === "/v1/jobs")[0].body as { repo: string }).repo, "milosanokklis-debug/api");
});
