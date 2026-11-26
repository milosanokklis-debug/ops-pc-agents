// `ops-pc speech say [--print] <text> | engine <kokoro|elevenlabs> | setup-key | status`: one speak(text) with two
// engines. Kokoro is self-hosted (Kokoro-FastAPI, OpenAI-compatible POST /v1/audio/speech; tts.<domain> through the
// tunnel, or local). ElevenLabs is the hosted voice; its key lives in the secret store and is never printed.
// The engine is one setting in <config>/speech.json. Audio is saved under <state>/speech/.
import { mkdirSync, readFileSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Io } from "../common/io.ts";
import { paths, type Env } from "../common/paths.ts";
import { secretStore } from "../common/secrets.ts";
import { openStore } from "../common/store.ts";

export const ENGINES = ["kokoro", "elevenlabs"] as const;
export type Engine = (typeof ENGINES)[number];
const AGENT = "speech";
const KEY_ACCOUNT = "elevenlabs-api-key";
const KOKORO_URL = "http://127.0.0.1:8880";
const KOKORO_MODEL = "kokoro";
const KOKORO_VOICE = "af_heart";
const ELEVENLABS_URL = "https://api.elevenlabs.io";
const ELEVENLABS_MODEL = "eleven_multilingual_v2";
/** ElevenLabs' "Rachel" premade voice. */
const ELEVENLABS_VOICE = "21m00Tcm4TlvDq8ikWAM";
const MAX_TEXT = 5000;
const TIMEOUT_MS = 60_000;
const USAGE = "usage: ops-pc speech say [--print] <text> | engine <kokoro|elevenlabs> | setup-key | status";

const settingsFile = (env: Env) => join(paths(env).configDir, "speech.json");

export function engine(env: Env): Engine {
  const f = settingsFile(env);
  let e: string | undefined;
  try {
    e = existsSync(f) ? (JSON.parse(readFileSync(f, "utf8")) as { engine?: string }).engine : undefined;
  } catch {
    e = undefined; // a broken speech.json falls back to the default engine
  }
  return (ENGINES as readonly string[]).includes(e ?? "") ? (e as Engine) : "kokoro";
}

/** The website's names: `hosted` is the hosted voice (ElevenLabs). null for anything else. */
export function engineFromName(v: unknown): Engine | null {
  if (v === "hosted") return "elevenlabs";
  return typeof v === "string" && (ENGINES as readonly string[]).includes(v) ? (v as Engine) : null;
}

interface Request {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

function request(env: Env, e: Engine, text: string, key: string | null): Request {
  if (e === "kokoro") {
    const base = (env.OPS_PC_KOKORO_URL || KOKORO_URL).replace(/\/+$/, "");
    return { url: `${base}/v1/audio/speech`, headers: {}, body: { model: KOKORO_MODEL, input: text, voice: KOKORO_VOICE, response_format: "mp3" } };
  }
  const base = (env.OPS_PC_ELEVENLABS_URL || ELEVENLABS_URL).replace(/\/+$/, "");
  return { url: `${base}/v1/text-to-speech/${ELEVENLABS_VOICE}`, headers: key ? { "xi-api-key": key } : {}, body: { text, model_id: ELEVENLABS_MODEL } };
}

/** Speaks the text with the chosen engine and returns the saved audio file. Errors never carry the key. */
export async function speak(env: Env, text: string, f: typeof fetch = fetch, override?: Engine, prefix = ""): Promise<string> {
  const e = override ?? engine(env);
  const key = e === "elevenlabs" ? secretStore(env).get(KEY_ACCOUNT) : null;
  if (e === "elevenlabs" && !key) throw new Error("no ElevenLabs key: run `ops-pc speech setup-key`");
  const r = request(env, e, text, key);
  const store = openStore(paths(env).dbFile);
  const last = (v: Record<string, unknown>) => store.setState(AGENT, "last", JSON.stringify({ at: new Date().toISOString(), engine: e, ...v }));
  try {
    let res: Response;
    try {
      res = await f(r.url, {
        method: "POST",
        headers: { ...r.headers, "content-type": "application/json", accept: "audio/mpeg" },
        body: JSON.stringify(r.body),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch {
      last({ ok: false, error: "unreachable" });
      throw new Error(`${e} unreachable at ${new URL(r.url).origin}`);
    }
    if (!res.ok) {
      // The body may echo the request; only the status is kept.
      await res.body?.cancel();
      last({ ok: false, error: `http ${res.status}` });
      throw new Error(`${e} refused the request (http ${res.status})`);
    }
    const audio = Buffer.from(await res.arrayBuffer());
    const dir = join(paths(env).stateDir, "speech");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = join(dir, `${prefix}${new Date().toISOString().replace(/[:.]/g, "-")}-${e}.mp3`);
    writeFileSync(file, audio, { mode: 0o600 });
    last({ ok: true, file, bytes: audio.length });
    return file;
  } finally {
    store.close();
  }
}

export async function speechCommand(args: string[], io: Io): Promise<number> {
  const [cmd, ...rest] = args;
  if (cmd === "say") {
    const print = rest.includes("--print");
    const text = rest.filter((a) => a !== "--print").join(" ").trim();
    if (!text || text.length > MAX_TEXT) {
      io.err(`${USAGE} (text 1 to ${MAX_TEXT} characters)`);
      return 2;
    }
    if (print) {
      const e = engine(io.env);
      const r = request(io.env, e, text, null);
      io.out(`print only, nothing sent: ${e} POST ${r.url}`);
      io.out(JSON.stringify(r.body));
      return 0;
    }
    try {
      io.out(`saved ${await speak(io.env, text, io.fetch)}`);
      return 0;
    } catch (e) {
      io.err(`speech: ${(e as Error).message}`);
      return 1;
    }
  }
  if (cmd === "engine") {
    const e = rest[0];
    if (!(ENGINES as readonly string[]).includes(e ?? "")) {
      io.err(`usage: ops-pc speech engine <${ENGINES.join("|")}>`);
      return 2;
    }
    mkdirSync(paths(io.env).configDir, { recursive: true, mode: 0o700 });
    writeFileSync(settingsFile(io.env), JSON.stringify({ engine: e }) + "\n");
    io.out(`speech engine: ${e}`);
    return 0;
  }
  if (cmd === "setup-key") {
    const key = (await io.stdin()).trim();
    if (!key || /\s/.test(key)) {
      io.err("usage: give the ElevenLabs API key on stdin, e.g. read -rs K; printf '%s\\n' \"$K\" | ops-pc speech setup-key");
      return 2;
    }
    io.out(`Stored the ElevenLabs key in ${secretStore(io.env).set(KEY_ACCOUNT, key)}.`);
    return 0;
  }
  if (cmd === "status") {
    const store = openStore(paths(io.env).dbFile);
    try {
      const raw = store.getState(AGENT, "last");
      const l = raw ? (JSON.parse(raw) as { at: string; engine: string; ok: boolean; file?: string; error?: string }) : null;
      io.out(`engine: ${engine(io.env)}`);
      io.out(`elevenlabs key: ${secretStore(io.env).get(KEY_ACCOUNT) ? "set" : "not set (`ops-pc speech setup-key`)"}`);
      io.out(`last call: ${l ? `${l.at} ${l.engine} ${l.ok ? `ok ${l.file}` : `failed (${l.error})`}` : "none"}`);
      return 0;
    } finally {
      store.close();
    }
  }
  io.err(USAGE);
  return 2;
}
