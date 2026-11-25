import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../src/cli.ts";
import { paths } from "../src/common/paths.ts";
import { secretStore } from "../src/common/secrets.ts";
import { testEnv, captureIo } from "./helpers/env.ts";

const AUDIO = Buffer.from("ID3-fake-audio-bytes");
const KEY = "el-test-key-9f8e7d";

interface Seen {
  method: string;
  path: string;
  headers: Record<string, string | string[] | undefined>;
  body: unknown;
}

const closers: (() => Promise<void>)[] = [];
after(() => Promise.allSettled(closers.map((c) => c())));

/** A fake TTS server: answers audio, or the forced status with a body that echoes the request headers. */
async function fakeTts(status = 200) {
  const seen: Seen[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString("utf8");
    seen.push({ method: req.method ?? "", path: req.url ?? "", headers: req.headers, body: raw ? JSON.parse(raw) : null });
    if (status !== 200) {
      res.writeHead(status, { "content-type": "application/json" });
      return res.end(JSON.stringify({ detail: `bad key ${String(req.headers["xi-api-key"])}` }));
    }
    res.writeHead(200, { "content-type": "audio/mpeg" });
    res.end(AUDIO);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  closers.push(() => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }));
  return { url, seen };
}

async function setup() {
  const t = testEnv();
  const kokoro = await fakeTts();
  const eleven = await fakeTts();
  const env: Record<string, string | undefined> = { ...t.env, OPS_PC_KOKORO_URL: kokoro.url, OPS_PC_ELEVENLABS_URL: eleven.url };
  return { t, env, kokoro, eleven };
}

async function run(env: Record<string, string | undefined>, args: string[], stdin = "") {
  const io = captureIo(env, { stdin: async () => stdin });
  const rc = await main(["speech", ...args], io);
  return { rc, out: io.lines.join("\n"), err: io.errors.join("\n") };
}

const audioFiles = (env: Record<string, string | undefined>) => {
  const d = join(paths(env).stateDir, "speech");
  return existsSync(d) ? readdirSync(d).map((f) => join(d, f)) : [];
};

test("AC-7.1 engine kokoro: speak('hi') posts to /v1/audio/speech and saves the audio", async () => {
  const { env, kokoro, eleven } = await setup();
  const r = await run(env, ["say", "hi"]);
  assert.equal(r.rc, 0, r.err);
  assert.equal(kokoro.seen.length, 1);
  const q = kokoro.seen[0];
  assert.equal(q.method, "POST");
  assert.equal(q.path, "/v1/audio/speech");
  const body = q.body as Record<string, unknown>;
  assert.equal(body.input, "hi");
  assert.equal(typeof body.model, "string");
  assert.equal(typeof body.voice, "string");
  assert.ok((body.model as string).length && (body.voice as string).length);
  assert.equal(eleven.seen.length, 0);
  const files = audioFiles(env);
  assert.equal(files.length, 1);
  assert.deepEqual(readFileSync(files[0]), AUDIO);
  assert.ok(r.out.includes(files[0]), r.out);
});

test("AC-7.2 `speech engine elevenlabs` sends the same speak('hi') to ElevenLabs with the stored key", async () => {
  const { env, kokoro, eleven } = await setup();
  secretStore(env).set("elevenlabs-api-key", KEY);
  assert.equal((await run(env, ["engine", "elevenlabs"])).rc, 0);
  const r = await run(env, ["say", "hi"]);
  assert.equal(r.rc, 0, r.err);
  assert.equal(kokoro.seen.length, 0);
  assert.equal(eleven.seen.length, 1);
  const q = eleven.seen[0];
  assert.equal(q.method, "POST");
  assert.match(q.path, /^\/v1\/text-to-speech\/[A-Za-z0-9]+$/);
  assert.equal(q.headers["xi-api-key"], KEY);
  assert.equal((q.body as Record<string, unknown>).text, "hi");
  assert.deepEqual(readFileSync(audioFiles(env)[0]), AUDIO);
  assert.doesNotMatch(r.out + r.err, new RegExp(KEY));
  // One setting switches back.
  assert.equal((await run(env, ["engine", "kokoro"])).rc, 0);
  assert.equal((await run(env, ["say", "hi"])).rc, 0);
  assert.equal(kokoro.seen.length, 1);
  assert.equal((await run(env, ["engine", "nope"])).rc, 2);
});

test("AC-7.3 elevenlabs with no key fails naming `speech setup-key`; a refused key is never printed", async () => {
  const { env, eleven } = await setup();
  await run(env, ["engine", "elevenlabs"]);
  let r = await run(env, ["say", "hi"]);
  assert.equal(r.rc, 1);
  assert.match(r.err, /speech setup-key/);
  assert.equal(eleven.seen.length, 0);

  const s = await run(env, ["setup-key"], `${KEY}\n`);
  assert.equal(s.rc, 0, s.err);
  assert.doesNotMatch(s.out + s.err, new RegExp(KEY));
  const refusing = await fakeTts(401);
  r = await run({ ...env, OPS_PC_ELEVENLABS_URL: refusing.url }, ["say", "hi"]);
  assert.equal(r.rc, 1);
  assert.equal(refusing.seen[0].headers["xi-api-key"], KEY);
  assert.match(r.err, /401/);
  assert.doesNotMatch(r.out + r.err, new RegExp(KEY));
  const st = await run(env, ["status"]);
  assert.doesNotMatch(st.out + st.err, new RegExp(KEY));
});

test("AC-7.4 `speech say --print` sends nothing; `speech status` shows the engine and the last call", async () => {
  const { env, kokoro } = await setup();
  let st = await run(env, ["status"]);
  assert.equal(st.rc, 0, st.err);
  assert.match(st.out, /engine: kokoro/);
  assert.match(st.out, /last call: none/);

  const p = await run(env, ["say", "--print", "hello there"]);
  assert.equal(p.rc, 0, p.err);
  assert.equal(kokoro.seen.length, 0);
  assert.equal(audioFiles(env).length, 0);
  assert.match(p.out, /kokoro/);
  assert.match(p.out, /hello there/);

  assert.equal((await run(env, ["say", "hi"])).rc, 0);
  st = await run(env, ["status"]);
  assert.match(st.out, /engine: kokoro/);
  assert.match(st.out, /last call: .*kokoro.*ok/);
});
