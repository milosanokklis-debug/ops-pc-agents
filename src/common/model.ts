// Model work through Claude Code headless (`claude -p`), the way new_ai_setup starts its agents.
// Never the Claude API: API keys are removed from the child's env; the subscription token from the
// keychain (secret-tool service claude-code, account oauth-token) is passed to the child only.
// The child gets no tools, no MCP servers and no project settings: its input (mail, pages) is untrusted.
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { paths, type Env } from "./paths.ts";

export class ModelError extends Error {}

export interface ModelCall<T> {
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
}

const DEFAULT_MODEL = "sonnet";
const DEFAULT_TIMEOUT_MS = 300_000;

function subscriptionToken(env: Env): string | null {
  const r = spawnSync("secret-tool", ["lookup", "service", "claude-code", "account", "oauth-token"], {
    env: env as NodeJS.ProcessEnv,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    timeout: 5000,
  });
  return !r.error && r.status === 0 && r.stdout.trim() ? r.stdout.trim() : null;
}

function childEnv(env: Env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env)) {
    // No API keys, endpoints or other providers: the child uses the Claude subscription login only.
    if (v !== undefined && !k.startsWith("ANTHROPIC_") && !k.startsWith("CLAUDE_CODE_USE_")) out[k] = v;
  }
  const token = subscriptionToken(env);
  if (token) out.CLAUDE_CODE_OAUTH_TOKEN = token;
  return out;
}

export async function runModel<T>(call: ModelCall<T>, env: Env): Promise<T> {
  const bin = env.OPS_PC_CLAUDE_BIN || "claude";
  const args = [
    "-p",
    "--model", call.model || env.OPS_PC_MODEL || DEFAULT_MODEL,
    "--output-format", "json",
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

  const stdout = await new Promise<string>((resolve, reject) => {
    const child = spawn(bin, args, { env: childEnv(env), cwd, stdio: ["pipe", "pipe", "ignore"], timeout });
    const chunks: Buffer[] = [];
    child.stdout.on("data", (c: Buffer) => chunks.push(c));
    child.on("error", (e) => reject(new ModelError(`could not start ${bin}: ${(e as NodeJS.ErrnoException).code ?? "error"}`)));
    child.on("close", (code, signal) => {
      if (code === 0) resolve(Buffer.concat(chunks).toString("utf8"));
      else reject(new ModelError(`${bin} -p failed (${signal ? `signal ${signal}` : `exit ${code}`})`));
    });
    child.stdin.on("error", () => {});
    child.stdin.end(call.prompt);
  });

  let parsed: { is_error?: boolean; subtype?: string; structured_output?: unknown };
  try {
    parsed = JSON.parse(stdout);
  } catch {
    throw new ModelError(`${bin} -p printed no JSON result`);
  }
  if (typeof parsed !== "object" || parsed === null) throw new ModelError(`${bin} -p printed no JSON result object`);
  if (parsed.is_error || parsed.structured_output === undefined) {
    throw new ModelError(`${bin} -p returned no structured output (${parsed.subtype ?? "unknown"})`);
  }
  try {
    return call.validate(parsed.structured_output);
  } catch {
    // The validator's message may quote model output (and so mail or page text): never pass it on.
    throw new ModelError("model output failed validation");
  }
}
