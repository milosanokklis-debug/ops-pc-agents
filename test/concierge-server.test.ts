import { test, after } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../src/cli.ts";
import { loadPrivateKey, publicKeyOf, setDevice } from "../src/common/device.ts";
import { startFakeHub, type FakeHub } from "./helpers/fake-hub.ts";
import { testEnv, captureIo } from "./helpers/env.ts";

const TEAM = "exampleteam";
const ISS = `https://${TEAM}.cloudflareaccess.com`;
const CERTS = `${ISS}/cdn-cgi/access/certs`;
const AUD = "aud-0123456789abcdef";

const closers: (() => Promise<void>)[] = [];
after(() => Promise.allSettled(closers.map((c) => c())));

const b64u = (b: ArrayBuffer | Uint8Array | string) =>
  Buffer.from(typeof b === "string" ? b : b instanceof Uint8Array ? b : new Uint8Array(b)).toString("base64url");

async function rsaKey(kid: string) {
  const pair = (await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const jwk = { ...(await crypto.subtle.exportKey("jwk", pair.publicKey)), kid, alg: "RS256", use: "sig" };
  return { kid, privateKey: pair.privateKey, jwk };
}
type Key = Awaited<ReturnType<typeof rsaKey>>;

async function jwt(key: Key, claims: Record<string, unknown>, header: Record<string, unknown> = {}) {
  const now = Math.floor(Date.now() / 1000);
  const h = b64u(JSON.stringify({ alg: "RS256", kid: key.kid, typ: "JWT", ...header }));
  const p = b64u(JSON.stringify({ iss: ISS, aud: [AUD], exp: now + 300, iat: now, email: "owner@example.test", ...claims }));
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key.privateKey, new TextEncoder().encode(`${h}.${p}`));
  return `${h}.${p}.${b64u(sig)}`;
}

async function setup() {
  const t = testEnv();
  await main(["device", "init"], captureIo(t.env));
  const hub: FakeHub = await startFakeHub({ id: "dev-1", publicKey: await publicKeyOf(loadPrivateKey(t.env)!) });
  closers.push(() => hub.close());
  setDevice(t.env, "dev-1", hub.url);
  hub.route = (method, path) => {
    if (method === "GET" && path === "/d/v1/quick/today") return [200, { text: "", items: [{ type: "task", id: "t-a", title: "Read chapter 4", due_at: null }] }];
    if (method === "POST" && path === "/d/v1/proposals") return [200, { id: "p-1" }];
    return null;
  };
  const claudeDir = join(t.root, "claude");
  mkdirSync(claudeDir);
  writeFileSync(join(claudeDir, "reply.json"), JSON.stringify({ say: "Here is today.", actions: [{ name: "query_tasks", args: { which: "today" } }] }));
  const sysbin = join(t.root, "sysbin");
  mkdirSync(sysbin);
  const sysLog = join(t.root, "systemctl.log");
  writeFileSync(join(sysbin, "systemctl"), `#!/usr/bin/env bash\necho "$*" >> ${sysLog}\n`);
  chmodSync(join(sysbin, "systemctl"), 0o755);
  const key = await rsaKey("k1");
  let certsFetched = 0;
  // Cloudflare's certs endpoint is answered here; everything else (the fake hub) goes to the real fetch.
  const f: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url === CERTS) {
      certsFetched++;
      return new Response(JSON.stringify({ keys: [key.jwk] }), { headers: { "content-type": "application/json" } });
    }
    return globalThis.fetch(input, init);
  };
  const env: Record<string, string | undefined> = {
    ...t.env,
    PATH: `${sysbin}:${t.env.PATH}`,
    FAKE_CLAUDE_DIR: claudeDir,
    OPS_PC_ACCESS_TEAM: TEAM,
    OPS_PC_CONCIERGE_AUD: AUD,
  };
  return { t, hub, env, f, key, claudeDir, sysLog, certsFetched: () => certsFetched };
}

const modelCalls = (dir: string) => (existsSync(join(dir, "count")) ? Number(readFileSync(join(dir, "count"), "utf8")) : 0);

type ServerModule = typeof import("../src/concierge/server.ts");
async function serverModule(): Promise<ServerModule> {
  const m = await import("../src/concierge/server.ts").catch(() => null);
  assert.ok(m, "src/concierge/server.ts is missing");
  return m;
}

async function serve(env: Record<string, string | undefined>, f: typeof fetch) {
  const { startServer } = await serverModule();
  const s = await startServer(env, f, 0);
  closers.push(() => s.close());
  return s;
}

const post = (url: string, path: string, body: unknown, token?: string) =>
  fetch(url + path, {
    method: "POST",
    headers: { "content-type": "application/json", ...(token ? { "cf-access-jwt-assertion": token } : {}) },
    body: JSON.stringify(body),
  });

test("AC-6.1 no token, a bad signature, wrong aud, wrong iss or an expired token get 401 and no model call", async () => {
  const s0 = await setup();
  const s = await serve(s0.env, s0.f);
  const other = await rsaKey("k1"); // same kid, different key: the signature does not verify
  const now = Math.floor(Date.now() / 1000);
  const good = await jwt(s0.key, {});
  const [h, p] = good.split(".");
  const bad: [string, string | undefined][] = [
    ["none", undefined],
    ["garbage", "not.a.jwt"],
    ["bad signature", await jwt(other, {})],
    ["tampered payload", `${h}.${b64u(JSON.stringify({ iss: ISS, aud: [AUD], exp: now + 9999, email: "x@example.test" }))}.${good.split(".")[2]}`],
    ["wrong aud", await jwt(s0.key, { aud: ["someone-else"] })],
    ["wrong iss", await jwt(s0.key, { iss: "https://evil.cloudflareaccess.com" })],
    ["expired", await jwt(s0.key, { exp: now - 10 })],
    ["no exp", await jwt(s0.key, { exp: undefined })],
    ["alg none", `${b64u(JSON.stringify({ alg: "none", kid: "k1" }))}.${p}.`],
    ["alg HS256", await jwt(s0.key, {}, { alg: "HS256" })],
    ["unknown kid", await jwt(s0.key, {}, { kid: "k9" })],
  ];
  for (const [name, token] of bad) {
    const r = await post(s.url, "/message", { conversation_id: "c1", text: "What needs to be done today?" }, token);
    assert.equal(r.status, 401, name);
  }
  assert.equal(modelCalls(s0.claudeDir), 0);
  assert.equal(s0.hub.requests.length, 0);
});

test("AC-6.2 a valid token gets 200 with the reply", async () => {
  const s0 = await setup();
  const s = await serve(s0.env, s0.f);
  const r = await post(s.url, "/message", { conversation_id: "c1", text: "What needs to be done today?" }, await jwt(s0.key, {}));
  assert.equal(r.status, 200);
  const body = (await r.json()) as { reply: string };
  assert.match(body.reply, /Read chapter 4/);
  assert.match(body.reply, /Here is today\./);
  // A second request reuses the cached keys.
  const r2 = await post(s.url, "/message", { conversation_id: "c1", text: "and now?" }, await jwt(s0.key, { aud: AUD }));
  assert.equal(r2.status, 200);
  assert.equal(s0.certsFetched(), 1);
});

test("AC-6.2 a valid token with a bad body gets 400 and no model call", async () => {
  const s0 = await setup();
  const s = await serve(s0.env, s0.f);
  const token = await jwt(s0.key, {});
  for (const body of [{}, { conversation_id: "../x", text: "hi" }, { conversation_id: "c1", text: "" }, { conversation_id: "c1", text: "x".repeat(20_000) }]) {
    const r = await post(s.url, "/message", body, token);
    assert.equal(r.status, 400, JSON.stringify(body).slice(0, 80));
  }
  assert.equal(modelCalls(s0.claudeDir), 0);
});

test("AC-6.3 concierge serve refuses to start without OPS_PC_ACCESS_TEAM or OPS_PC_CONCIERGE_AUD", async () => {
  const s0 = await setup();
  for (const unset of ["OPS_PC_ACCESS_TEAM", "OPS_PC_CONCIERGE_AUD"]) {
    const io = captureIo({ ...s0.env, [unset]: undefined, OPS_PC_CONCIERGE_PORT: "0" });
    const rc = await main(["concierge", "serve"], io);
    assert.equal(rc, 1, unset);
    assert.match(io.errors.join("\n"), new RegExp(unset));
  }
  const { startServer } = await serverModule();
  await assert.rejects(() => startServer({ ...s0.env, OPS_PC_CONCIERGE_AUD: "" }, s0.f, 0), /OPS_PC_CONCIERGE_AUD/);
});

test("AC-6.4 the server listens on 127.0.0.1 only", async () => {
  const s0 = await setup();
  const s = await serve(s0.env, s0.f);
  assert.equal(s.address, "127.0.0.1");
  assert.match(s.url, /^http:\/\/127\.0\.0\.1:\d+$/);
});

test("AC-6.6 POST /run/email with a valid token starts the email feed; without one, 401", async () => {
  const s0 = await setup();
  const s = await serve(s0.env, s0.f);
  const no = await post(s.url, "/run/email", {});
  assert.equal(no.status, 401);
  assert.ok(!existsSync(s0.sysLog), "systemctl ran without a token");
  const ok = await post(s.url, "/run/email", {}, await jwt(s0.key, {}));
  assert.equal(ok.status, 200);
  assert.match(readFileSync(s0.sysLog, "utf8"), /--user start .*ops-pc-email\.service/);
  assert.equal((await post(s.url, "/nope", {}, await jwt(s0.key, {}))).status, 404);
});

test("AC-6.5 concierge ask --print reads but changes nothing in the hub, and keeps no history", async () => {
  const s0 = await setup();
  writeFileSync(join(s0.claudeDir, "reply.json"), JSON.stringify({ say: "OK.", actions: [
    { name: "query_tasks", args: { which: "today" } },
    { name: "propose_calendar_change", args: { kind: "add", title: "Gym at 6" } },
    { name: "run_email_now", args: {} },
  ] }));
  const io = captureIo(s0.env, { fetch: s0.f });
  const rc = await main(["concierge", "ask", "--print", "--conversation", "p1", "plan my day"], io);
  assert.equal(rc, 0, io.errors.join("\n"));
  const out = io.lines.join("\n");
  assert.match(out, /Read chapter 4/);
  assert.match(out, /print/i);
  assert.deepEqual(s0.hub.requests.map((q) => q.method), ["GET"]);
  assert.ok(!existsSync(s0.sysLog), "print mode started the email feed");
  writeFileSync(join(s0.claudeDir, "reply.json"), JSON.stringify({ say: "Hi.", actions: [] }));
  assert.equal(await main(["concierge", "ask", "--conversation", "p1", "again"], captureIo(s0.env, { fetch: s0.f })), 0);
  assert.doesNotMatch(readFileSync(join(s0.claudeDir, "stdin"), "utf8"), /plan my day/);
});

test("AC-6.5 concierge status needs no hub and says history is local", async () => {
  const s0 = await setup();
  await s0.hub.close();
  const io = captureIo(s0.env);
  const rc = await main(["concierge", "status"], io);
  assert.equal(rc, 0, io.errors.join("\n"));
  const out = io.lines.join("\n");
  assert.match(out, /history: local/i);
  assert.match(out, /access token: not set/i);
  assert.match(out, new RegExp(AUD));
});

test("AC-6.7 concierge setup-token stores the service token from stdin and never prints it", async () => {
  const s0 = await setup();
  const id = "1234abcd.access";
  const secret = "s3cr3t-value-xyz";
  const io = captureIo(s0.env, { stdin: async () => `${id}\n${secret}\n` });
  const rc = await main(["concierge", "setup-token"], io);
  assert.equal(rc, 0, io.errors.join("\n"));
  const all = [...io.lines, ...io.errors].join("\n");
  assert.doesNotMatch(all, /s3cr3t-value-xyz/);
  assert.doesNotMatch(all, /1234abcd/);
  const st = captureIo(s0.env);
  await main(["concierge", "status"], st);
  assert.match(st.lines.join("\n"), /access token: set/i);
  assert.doesNotMatch(st.lines.join("\n"), /s3cr3t/);
  const bad = captureIo(s0.env, { stdin: async () => "only-one-line\n" });
  assert.equal(await main(["concierge", "setup-token"], bad), 2);
});

async function fakeKokoro(status = 200) {
  const { createServer } = await import("node:http");
  const audio = Buffer.from("ID3-fake-audio");
  let hits = 0;
  const server = createServer((req, res) => {
    req.resume();
    hits++;
    res.writeHead(status, { "content-type": status === 200 ? "audio/mpeg" : "application/json" });
    res.end(status === 200 ? audio : "{}");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  closers.push(() => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }));
  const port = (server.address() as { port: number }).port;
  return { url: `http://127.0.0.1:${port}`, audio, hits: () => hits };
}

test("POST /speak: no token 401; a valid token gets the audio bytes and type; bad text 400", async () => {
  const s0 = await setup();
  const k = await fakeKokoro();
  const s = await serve({ ...s0.env, OPS_PC_KOKORO_URL: k.url }, s0.f);
  assert.equal((await post(s.url, "/speak", { text: "hi" })).status, 401);
  assert.equal(k.hits(), 0);
  const token = await jwt(s0.key, {});
  const r = await post(s.url, "/speak", { text: "Which repo?" }, token);
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("content-type"), "audio/mpeg");
  assert.deepEqual(Buffer.from(await r.arrayBuffer()), k.audio);
  const { paths } = await import("../src/common/paths.ts");
  const spoken = join(paths(s0.env).stateDir, "speech");
  assert.deepEqual(existsSync(spoken) ? (await import("node:fs")).readdirSync(spoken) : [], [], "the audio file is removed after the reply");
  for (const body of [{}, { text: "" }, { text: "x".repeat(6000) }]) assert.equal((await post(s.url, "/speak", body, token)).status, 400);
});

test("POST /speak: the engine failing gives 503 speech_unavailable", async () => {
  const s0 = await setup();
  const k = await fakeKokoro(500);
  const s = await serve({ ...s0.env, OPS_PC_KOKORO_URL: k.url }, s0.f);
  const r = await post(s.url, "/speak", { text: "hi" }, await jwt(s0.key, {}));
  assert.equal(r.status, 503);
  assert.deepEqual(await r.json(), { error: "speech_unavailable" });
});

test("POST /message: a repeated message_id returns the stored reply and does not run the model again", async () => {
  const s0 = await setup();
  const s = await serve(s0.env, s0.f);
  const token = await jwt(s0.key, {});
  const body = { conversation_id: "c1", message_id: "m-1", text: "What needs to be done today?" };
  const a = await post(s.url, "/message", body, token);
  const first = (await a.json()) as { reply: string };
  assert.equal(modelCalls(s0.claudeDir), 1);
  const b = await post(s.url, "/message", body, token);
  assert.equal(b.status, 200);
  assert.deepEqual(await b.json(), first);
  assert.equal(modelCalls(s0.claudeDir), 1);
  await post(s.url, "/message", { ...body, message_id: "m-2" }, token);
  assert.equal(modelCalls(s0.claudeDir), 2);
  assert.equal((await post(s.url, "/message", { ...body, message_id: "../x" }, token)).status, 400);
});

test("POST /speak: concurrent calls each get the audio of their own text and nothing is left on disk", async () => {
  const s0 = await setup();
  const { createServer } = await import("node:http");
  const { readdirSync } = await import("node:fs");
  let inflight = 0;
  let maxInflight = 0;
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    inflight++;
    maxInflight = Math.max(maxInflight, inflight);
    await new Promise((r) => setTimeout(r, 20));
    inflight--;
    res.writeHead(200, { "content-type": "audio/mpeg" });
    res.end(`audio:${(JSON.parse(Buffer.concat(chunks).toString()) as { input: string }).input}`);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  closers.push(() => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }));
  const s = await serve({ ...s0.env, OPS_PC_KOKORO_URL: `http://127.0.0.1:${(server.address() as { port: number }).port}` }, s0.f);
  const token = await jwt(s0.key, {});
  const rs = await Promise.all([1, 2, 3, 4].map((i) => post(s.url, "/speak", { text: `line ${i}` }, token)));
  for (const [i, r] of rs.entries()) {
    assert.equal(r.status, 200);
    assert.equal(Buffer.from(await r.arrayBuffer()).toString(), `audio:line ${i + 1}`);
  }
  assert.equal(maxInflight, 1, "speech runs one at a time");
  const { paths } = await import("../src/common/paths.ts");
  const dir = join(paths(s0.env).stateDir, "speech");
  assert.deepEqual(existsSync(dir) ? readdirSync(dir) : [], []);
});

test("POST /speak: speech_engine picks the engine for that call; unknown is 400; the PC setting is the default", async () => {
  const s0 = await setup();
  const k = await fakeKokoro();
  const seen: string[] = [];
  const { createServer } = await import("node:http");
  const eleven = createServer((req, res) => {
    req.resume();
    seen.push(String(req.headers["xi-api-key"]));
    res.writeHead(200, { "content-type": "audio/mpeg" });
    res.end("eleven-audio");
  });
  await new Promise<void>((r) => eleven.listen(0, "127.0.0.1", r));
  closers.push(() => new Promise<void>((r) => { eleven.closeAllConnections(); eleven.close(() => r()); }));
  const { secretStore } = await import("../src/common/secrets.ts");
  const { paths } = await import("../src/common/paths.ts");
  mkdirSync(paths(s0.env).configDir, { recursive: true });
  const env = { ...s0.env, OPS_PC_KOKORO_URL: k.url, OPS_PC_ELEVENLABS_URL: `http://127.0.0.1:${(eleven.address() as { port: number }).port}` };
  secretStore(env).set("elevenlabs-api-key", "k-123");
  const s = await serve(env, s0.f);
  const token = await jwt(s0.key, {});
  const say = async (body: Record<string, unknown>) => post(s.url, "/speak", { text: "hi", ...body }, token);
  assert.equal(Buffer.from(await (await say({})).arrayBuffer()).toString(), k.audio.toString(), "default is kokoro");
  assert.equal(Buffer.from(await (await say({ speech_engine: "hosted" })).arrayBuffer()).toString(), "eleven-audio");
  assert.equal(Buffer.from(await (await say({ speech_engine: "elevenlabs" })).arrayBuffer()).toString(), "eleven-audio");
  assert.equal(Buffer.from(await (await say({ speech_engine: "kokoro" })).arrayBuffer()).toString(), k.audio.toString());
  assert.deepEqual(seen, ["k-123", "k-123"]);
  // An explicit engine beats the PC setting.
  writeFileSync(join(paths(env).configDir, "speech.json"), JSON.stringify({ engine: "elevenlabs" }));
  assert.equal(Buffer.from(await (await say({})).arrayBuffer()).toString(), "eleven-audio", "PC setting is the default");
  assert.equal(Buffer.from(await (await say({ speech_engine: "kokoro" })).arrayBuffer()).toString(), k.audio.toString(), "explicit beats the setting");
  seen.length = 0;
  for (const bad of ["nope", 5, null, ""]) assert.equal((await say({ speech_engine: bad })).status, 400, String(bad));
});

test("concierge startup clears leftover audio in <state>/speech", async () => {
  const s0 = await setup();
  const { paths } = await import("../src/common/paths.ts");
  const dir = join(paths(s0.env).stateDir, "speech");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "concierge-old.mp3"), "x");
  writeFileSync(join(dir, "mine.mp3"), "x"); // saved by `ops-pc speech say`
  await serve(s0.env, s0.f);
  assert.equal(existsSync(join(dir, "concierge-old.mp3")), false);
  assert.equal(existsSync(join(dir, "mine.mp3")), true);
});

function captureStderr() {
  const orig = process.stderr.write.bind(process.stderr);
  const lines: string[] = [];
  process.stderr.write = ((chunk: string | Uint8Array) => {
    lines.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
  return { lines, restore: () => { process.stderr.write = orig; } };
}

test("AC-2.1 a failing model gives 502 model_failed and a stderr line with the reason, never the token", async () => {
  const s0 = await setup();
  const dir = join(s0.t.env.HOME!, ".config", "ops");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "claude-token"), "sk-ant-oat01-SECRETSECRETSECRET1234567890\n", { mode: 0o600 });
  const s = await serve({ ...s0.env, FAKE_CLAUDE_MODE: "exit" }, s0.f);
  const cap = captureStderr();
  let r: Response;
  try {
    r = await post(s.url, "/message", { conversation_id: "c1", text: "hello" }, await jwt(s0.key, {}));
  } finally {
    cap.restore();
  }
  assert.equal(r.status, 502);
  assert.deepEqual(await r.json(), { error: "model_failed" });
  const log = cap.lines.join("");
  assert.match(log, /concierge: model failed: .*exit 3/);
  assert.ok(!log.includes("SECRETSECRET"), log);
});

test("AC-2.1 the loose-permission error reaches the log", async () => {
  const s0 = await setup();
  const f = join(s0.t.env.HOME!, ".config", "ops", "claude-token");
  mkdirSync(join(s0.t.env.HOME!, ".config", "ops"), { recursive: true });
  writeFileSync(f, "x\n", { mode: 0o644 });
  const s = await serve(s0.env, s0.f);
  const cap = captureStderr();
  try {
    await post(s.url, "/message", { conversation_id: "c1", text: "hello" }, await jwt(s0.key, {}));
  } finally {
    cap.restore();
  }
  assert.match(cap.lines.join(""), /concierge: model failed: .*chmod 600/);
});

test("AC-2.2 concierge status says where the Claude token comes from, never the value", async () => {
  const s0 = await setup();
  let io = captureIo(s0.env);
  assert.equal(await main(["concierge", "status"], io), 0, io.errors.join("\n"));
  assert.match(io.lines.join("\n"), /claude token: not found/i);

  const f = join(s0.t.env.HOME!, ".config", "ops", "claude-token");
  mkdirSync(join(s0.t.env.HOME!, ".config", "ops"), { recursive: true });
  writeFileSync(f, "file-token-VALUE\n", { mode: 0o600 });
  io = captureIo(s0.env);
  assert.equal(await main(["concierge", "status"], io), 0, io.errors.join("\n"));
  const out = io.lines.join("\n");
  assert.ok(out.includes(`claude token: file ${f}`), out);
  assert.ok(!out.includes("file-token-VALUE"));

  chmodSync(f, 0o644);
  io = captureIo(s0.env);
  await main(["concierge", "status"], io);
  assert.match(io.lines.join("\n"), /claude token: .*chmod 600/);
});

// Made-up image bytes: a real PNG signature, then filler.
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const png = (bytes: number) => Buffer.concat([PNG_SIG, Buffer.alloc(bytes - PNG_SIG.length, 7)]);
const FILE_ID = "0123456789abcdef0123456789abcdef";
const file = (bytes: Buffer, over: Record<string, unknown> = {}) => ({ id: FILE_ID, name: "screen.png", mime: "image/png", size: bytes.length, data: bytes.toString("base64"), ...over });

for (const [label, bytes] of [["3 MB", 3 * 1024 * 1024], ["5 MB", 5 * 1024 * 1024]] as const)
test(`POST /message: a ${label} PNG inline is accepted and reaches the model's stdin`, async () => {
  const s0 = await setup();
  const s = await serve(s0.env, s0.f);
  const img = png(bytes);
  const res = await post(s.url, "/message", { conversation_id: "c1", text: "look", attachments: [file(img)] }, await jwt(s0.key, {}));
  assert.equal(res.status, 200, await res.clone().text());
  assert.equal(modelCalls(s0.claudeDir), 1);
  assert.ok(readFileSync(join(s0.claudeDir, "stdin"), "utf8").includes(img.toString("base64")));
});

test("POST /message: bad attachments get 400 and no model call", async () => {
  const s0 = await setup();
  const s = await serve(s0.env, s0.f);
  const token = await jwt(s0.key, {});
  const big = png(5 * 1024 * 1024 + 1);
  const pdf = Buffer.from("%PDF-1.7 made up");
  const bad: [string, unknown][] = [
    ["over 5 MB", [file(big)]],
    ["non-image data", [file(pdf, { name: "a.pdf", mime: "application/pdf" })]],
    ["png mime, not png bytes", [file(pdf)]],
    ["not base64", [file(png(100), { data: "!!!not base64!!!" })]],
    ["size differs from data", [file(png(100), { size: 99 })]],
    ["bad id", [file(png(100), { id: "../etc/passwd" })]],
    ["uppercase id", [file(png(100), { id: FILE_ID.toUpperCase() })]],
    ["five images", Array.from({ length: 5 }, (_, i) => file(png(100), { id: FILE_ID.slice(0, 31) + i }))],
    ["not a list", { id: FILE_ID }],
  ];
  for (const [why, attachments] of bad) {
    const res = await post(s.url, "/message", { conversation_id: "c1", text: "look", attachments }, token);
    assert.equal(res.status, 400, why);
  }
  assert.equal(modelCalls(s0.claudeDir), 0);
});

test("POST /message: a non-image file without data is accepted as metadata", async () => {
  const s0 = await setup();
  const s = await serve(s0.env, s0.f);
  const res = await post(s.url, "/message", { conversation_id: "c1", text: "see the pdf", attachments: [{ id: FILE_ID, name: "a.pdf", mime: "application/pdf", size: 1234 }] }, await jwt(s0.key, {}));
  assert.equal(res.status, 200);
  assert.ok(!readFileSync(join(s0.claudeDir, "argv"), "utf8").includes("stream-json"));
});

test("POST /speak and /run/email keep the 64 KB body limit", async () => {
  const s0 = await setup();
  const s = await serve(s0.env, s0.f);
  const token = await jwt(s0.key, {});
  for (const path of ["/speak", "/run/email"]) {
    const res = await post(s.url, path, { text: "x".repeat(1024 * 1024) }, token);
    assert.equal(res.status, 400, path);
  }
});

// ---- Work Mode conversation ids over HTTP ----
const WORK_ID = "work:milosanokklis-debug/ops-qol-agents";

test("POST /message accepts the real Work Mode id, stores history under it and replays a repeated message_id", async () => {
  const s0 = await setup();
  const s = await serve(s0.env, s0.f);
  const token = await jwt(s0.key, {});
  const body = { conversation_id: WORK_ID, message_id: "m-w1", text: "[project: milosanokklis-debug/ops-qol-agents · lane: work]\nWhat needs doing?" };
  const r = await post(s.url, "/message", body, token);
  assert.equal(r.status, 200);
  assert.match(((await r.json()) as { reply: string }).reply, /Here is today\./);
  assert.equal(modelCalls(s0.claudeDir), 1);
  const { openStore } = await import("../src/common/store.ts");
  const { paths } = await import("../src/common/paths.ts");
  const store = openStore(paths(s0.env).dbFile);
  try {
    const turns = JSON.parse(store.getState("concierge", `conv:${WORK_ID}`) ?? "[]") as { role: string }[];
    assert.equal(turns.length, 2);
  } finally {
    store.close();
  }
  const again = await post(s.url, "/message", body, token);
  assert.equal(again.status, 200);
  assert.equal(modelCalls(s0.claudeDir), 1, "a replayed message_id called the model again");
  for (const id of ["personal", "personal:abc"]) assert.equal((await post(s.url, "/message", { conversation_id: id, text: "hi" }, token)).status, 200, id);
});

test("bad Work Mode ids get 400 with no model call and one scrubbed 'rejected 400' stderr line", async () => {
  const s0 = await setup();
  const s = await serve(s0.env, s0.f);
  const token = await jwt(s0.key, {});
  const before = modelCalls(s0.claudeDir);
  const ids = ["work:../x", "work:a/../b", "work:a/b/c", "work:/b", "work:a b/c", "personal:../x", "../x"];
  const orig = process.stderr.write;
  let err = "";
  process.stderr.write = ((c: string | Uint8Array) => { err += String(c); return true; }) as typeof process.stderr.write;
  try {
    for (const id of ids) assert.equal((await post(s.url, "/message", { conversation_id: id, text: "SECRET-MESSAGE-TEXT" }, token)).status, 400, id);
  } finally {
    process.stderr.write = orig;
  }
  assert.equal(modelCalls(s0.claudeDir), before);
  const lines = err.split("\n").filter((l) => l.includes("rejected 400"));
  assert.equal(lines.length, ids.length, err);
  assert.ok(lines.every((l) => l.startsWith("concierge: rejected 400 /message ")));
  assert.doesNotMatch(err, /SECRET-MESSAGE-TEXT/);
});
