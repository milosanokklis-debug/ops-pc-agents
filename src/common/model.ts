// Model work through Claude Code headless (`claude -p`), the way new_ai_setup starts its agents.
// Never the Claude API: API keys are removed from the child's env; the subscription token from the
// keychain (secret-tool service claude-code, account oauth-token), else CLAUDE_CODE_OAUTH_TOKEN, else the 0600
// file ~/.config/ops/claude-token, is passed to the child only (env, never argv).
// The child gets no tools, no MCP servers and no project settings: its input (mail, pages) is untrusted.
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { paths, type Env } from "./paths.ts";
import { reportRun, type Feed, type RunReport } from "./report.ts";

export class ModelError extends Error {}

export interface ModelCall<T> {
  /** The feed the call is for; its run is reported to the hub as agent `qol:<feed>`. */
  feed: Feed;
  /** Sent on stdin, never in argv. */
  prompt: string;
  /** JSON Schema for --json-schema. */
  schema: object;
  /** Checks structured_output; throws on anything unexpected. Its message is dropped. */
  validate: (out: unknown) => T;
  model?: string;
  /** Tools the child may use (default none). Only read-only web tools are ever passed. */
  tools?: ("WebSearch" | "WebFetch")[];
  timeoutMs?: number;
  /** Images the model sees with the prompt (base64). When set, the call uses stream-json in and out, since plain-text
   *  stdin cannot carry them; structured_output then comes on the stream's final "result" line. */
  images?: ModelImage[];
}

export type ImageMime = "image/png" | "image/jpeg" | "image/gif" | "image/webp";
export interface ModelImage {
  mime: ImageMime;
  /** Base64 bytes. Never logged. */
  data: string;
}

const DEFAULT_MODEL = "sonnet";
const DEFAULT_TIMEOUT_MS = 300_000;

function keyringTimeout(env: Env): number {
  const n = Number(env.OPS_PC_KEYRING_TIMEOUT_MS);
  return Number.isFinite(n) && n > 0 && n <= 60_000 ? n : 5000;
}

export type TokenSource = "keyring" | "env" | "file";

/** Where the no-keyring token file lives: ${XDG_CONFIG_HOME:-~/.config}/ops/claude-token (ops-controller's setup.sh writes it). */
export function tokenFilePath(env: Env): string {
  const xdg = env.XDG_CONFIG_HOME && isAbsolute(env.XDG_CONFIG_HOME) ? env.XDG_CONFIG_HOME : "";
  return join(xdg || join(env.HOME || env.USERPROFILE || ".", ".config"), "ops", "claude-token");
}

/** The subscription token and where it came from: keyring, then CLAUDE_CODE_OAUTH_TOKEN, then the 0600 file. Never logs the value. */
export function subscriptionToken(env: Env): { token: string; source: TokenSource } | null {
  const r = spawnSync("secret-tool", ["lookup", "service", "claude-code", "account", "oauth-token"], {
    env: env as NodeJS.ProcessEnv,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    timeout: keyringTimeout(env),
  });
  if (!r.error && r.status === 0 && r.stdout.trim()) return { token: r.stdout.trim(), source: "keyring" };
  if (env.CLAUDE_CODE_OAUTH_TOKEN?.trim()) return { token: env.CLAUDE_CODE_OAUTH_TOKEN.trim(), source: "env" };
  const f = tokenFilePath(env);
  let st;
  try {
    st = statSync(f);
  } catch {
    return null;
  }
  if (!st.isFile()) return null;
  if (st.mode & 0o077) throw new ModelError(`${f} is readable by group or others; run: chmod 600 ${f}`);
  let token: string;
  try {
    token = readFileSync(f, "utf8").trim();
  } catch {
    throw new ModelError(`could not read ${f}`);
  }
  if (!token) throw new ModelError(`${f} is empty`);
  return { token, source: "file" };
}

function childEnv(env: Env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env)) {
    // No API keys, endpoints or other providers: the child uses the Claude subscription login only.
    if (v !== undefined && !k.startsWith("ANTHROPIC_") && !k.startsWith("CLAUDE_CODE_USE_")) out[k] = v;
  }
  const found = subscriptionToken(env);
  if (found) out.CLAUDE_CODE_OAUTH_TOKEN = found.token;
  return out;
}

/** One stream-json user message: the prompt as a text block, then each image as a base64 image block. */
function userMessage(prompt: string, images: ModelImage[]): string {
  const content = [{ type: "text", text: prompt }, ...images.map((i) => ({ type: "image", source: { type: "base64", media_type: i.mime, data: i.data } }))];
  return JSON.stringify({ type: "user", message: { role: "user", content } }) + "\n";
}

/** The last {"type":"result"} line of a stream-json run (the other lines are progress events). */
function resultLine(stdout: string): string {
  const lines = stdout.split("\n").filter((l) => l.trim());
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      if ((JSON.parse(lines[i]) as { type?: unknown })?.type === "result") return lines[i];
    } catch {
      // not a JSON line
    }
  }
  return "";
}

/** The fields of the CLI's JSON result this module reads. */
interface CliResult {
  is_error?: boolean;
  subtype?: string;
  structured_output?: unknown;
  usage?: { input_tokens?: unknown; output_tokens?: unknown; cache_read_input_tokens?: unknown; cache_creation_input_tokens?: unknown };
  total_cost_usd?: unknown;
  num_turns?: unknown;
  duration_ms?: unknown;
  modelUsage?: unknown;
}

const count = (v: unknown) => (Number.isInteger(v) && (v as number) >= 0 ? (v as number) : undefined);

/** Counts, cost and the real model id of one run; a field the CLI left out or sent malformed is left out. */
function runReport(startedAt: string, alias: string, r: CliResult | null, done: boolean): RunReport {
  const u = r?.usage ?? {};
  const cost = r?.total_cost_usd;
  const ids = r?.modelUsage && typeof r.modelUsage === "object" ? Object.keys(r.modelUsage) : [];
  return {
    started_at: startedAt,
    ended_at: new Date().toISOString(),
    outcome: done ? "done" : "error",
    model: ids[0] ?? alias,
    input_tokens: count(u.input_tokens),
    output_tokens: count(u.output_tokens),
    cache_read_tokens: count(u.cache_read_input_tokens),
    cache_write_tokens: count(u.cache_creation_input_tokens),
    cost_usd: typeof cost === "number" && Number.isFinite(cost) && cost >= 0 ? cost : undefined,
    num_turns: count(r?.num_turns),
    duration_ms: count(r?.duration_ms),
  };
}

export async function runModel<T>(call: ModelCall<T>, env: Env): Promise<T> {
  const bin = env.OPS_PC_CLAUDE_BIN || "claude";
  const stream = !!call.images?.length;
  const model = call.model || env.OPS_PC_MODEL || DEFAULT_MODEL;
  const args = [
    "-p",
    "--model", model,
    ...(stream ? ["--input-format", "stream-json", "--output-format", "stream-json", "--verbose"] : ["--output-format", "json"]),
    "--json-schema", JSON.stringify(call.schema),
    "--no-session-persistence",
    "--setting-sources", "user",
    "--strict-mcp-config",
    "--disable-slash-commands",
    "--tools", (call.tools ?? []).join(","),
    ...(call.tools?.length ? ["--allowedTools", call.tools.join(",")] : []),
    "--permission-mode", "dontAsk",
  ];
  const cwd = paths(env).stateDir;
  mkdirSync(cwd, { recursive: true, mode: 0o700 });
  const timeout = call.timeoutMs || Number(env.OPS_PC_MODEL_TIMEOUT_MS) || DEFAULT_TIMEOUT_MS;

  const startedAt = new Date().toISOString();
  let started = false;
  let result: CliResult | null = null;
  let done = false;
  try {
    const stdout = await new Promise<string>((resolve, reject) => {
      const child = spawn(bin, args, { env: childEnv(env), cwd, stdio: ["pipe", "pipe", "ignore"], timeout });
      child.on("spawn", () => (started = true));
      const chunks: Buffer[] = [];
      child.stdout.on("data", (c: Buffer) => chunks.push(c));
      child.on("error", (e) => reject(new ModelError(`could not start ${bin}: ${(e as NodeJS.ErrnoException).code ?? "error"}`)));
      child.on("close", (code, signal) => {
        if (code === 0) resolve(Buffer.concat(chunks).toString("utf8"));
        else reject(new ModelError(`${bin} -p failed (${signal ? `signal ${signal}` : `exit ${code}`})`));
      });
      child.stdin.on("error", () => {});
      child.stdin.end(stream ? userMessage(call.prompt, call.images!) : call.prompt);
    });

    let parsed: CliResult;
    try {
      parsed = JSON.parse(stream ? resultLine(stdout) : stdout);
    } catch {
      throw new ModelError(`${bin} -p printed no JSON result`);
    }
    if (typeof parsed !== "object" || parsed === null) throw new ModelError(`${bin} -p printed no JSON result object`);
    result = parsed;
    if (parsed.is_error || parsed.structured_output === undefined) {
      throw new ModelError(`${bin} -p returned no structured output (${parsed.subtype ?? "unknown"})`);
    }
    done = true;
    try {
      return call.validate(parsed.structured_output);
    } catch {
      // The validator's message may quote model output (and so mail or page text): never pass it on.
      throw new ModelError("model output failed validation");
    }
  } finally {
    if (started) await reportRun(env, call.feed, runReport(startedAt, model, result, done));
  }
}
