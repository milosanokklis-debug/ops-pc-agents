// `ops-pc concierge ask [--print] [--conversation <id>] <text> | serve | status | setup-token`.
import { subscriptionToken, tokenFilePath } from "../common/model.ts";
import type { Io } from "../common/io.ts";
import { paths } from "../common/paths.ts";
import { openStore } from "../common/store.ts";
import { secretStore } from "../common/secrets.ts";
import { accessConfig } from "./access.ts";
import { ACCESS_ID, ACCESS_SECRET, AGENT, answer } from "./core.ts";
import { DEFAULT_PORT, startServer } from "./server.ts";

const USAGE = "usage: ops-pc concierge ask [--print] [--conversation <id>] <text> | serve | status | setup-token";

async function ask(args: string[], io: Io): Promise<number> {
  const rest = [...args];
  const print = rest.includes("--print");
  if (print) rest.splice(rest.indexOf("--print"), 1);
  let conversation = "cli";
  const i = rest.indexOf("--conversation");
  if (i >= 0) {
    if (i + 1 >= rest.length) {
      io.err(USAGE);
      return 2;
    }
    conversation = rest[i + 1];
    rest.splice(i, 2);
  }
  const text = rest.join(" ").trim();
  if (!text) {
    io.err(USAGE);
    return 2;
  }
  const r = await answer(io.env, conversation, text, io.fetch, { print });
  io.out(r.reply);
  return 0;
}

async function serve(io: Io): Promise<number> {
  try {
    accessConfig(io.env);
  } catch (e) {
    io.err(`refusing to start: ${(e as Error).message}`);
    return 1;
  }
  const s = await startServer(io.env, io.fetch);
  io.out(`concierge listening on ${s.url} (Access JWT required on every request)`);
  await new Promise<void>((resolve) => {
    for (const sig of ["SIGINT", "SIGTERM"] as const) process.once(sig, () => resolve());
  });
  await s.close();
  return 0;
}

/** Where the Claude token for `claude -p` comes from. Never the value. */
function claudeTokenLine(env: Io["env"]): string {
  try {
    const t = subscriptionToken(env);
    if (!t) return `not found (keyring, CLAUDE_CODE_OAUTH_TOKEN or ${tokenFilePath(env)})`;
    return t.source === "file" ? `file ${tokenFilePath(env)}` : t.source === "env" ? "env CLAUDE_CODE_OAUTH_TOKEN" : "keyring";
  } catch (e) {
    return (e as Error).message;
  }
}

function status(io: Io): number {
  const env = io.env;
  const store = openStore(paths(env).dbFile);
  try {
    const conversations = store.listState(AGENT, "conv:").length;
    const pending = store.pendingSends(AGENT);
    const s = secretStore(env);
    io.out("history: local (the hub's conversation routes are not used yet; phone and website do not share it)");
    io.out(`conversations: ${conversations}`);
    io.out(`sends pending: ${pending.length}${pending[0]?.last_error ? ` (last error: ${pending[0].last_error.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").slice(0, 200)})` : ""}`);
    io.out(`access token: ${s.get(ACCESS_ID) && s.get(ACCESS_SECRET) ? "set" : "not set (`ops-pc concierge setup-token`)"}`);
    io.out(`claude token: ${claudeTokenLine(env)}`);
    io.out(`access team: ${env.OPS_PC_ACCESS_TEAM || "not set (OPS_PC_ACCESS_TEAM)"}`);
    io.out(`access aud: ${env.OPS_PC_CONCIERGE_AUD || "not set (OPS_PC_CONCIERGE_AUD)"}`);
    io.out(`port: 127.0.0.1:${env.OPS_PC_CONCIERGE_PORT || DEFAULT_PORT}`);
    return 0;
  } finally {
    store.close();
  }
}

/** Reads the Access service token's client id and secret (two lines on stdin) into the secret store. */
async function setupToken(io: Io): Promise<number> {
  const [id, secret] = (await io.stdin()).split("\n").map((l) => l.trim()).filter(Boolean);
  if (!id || !secret) {
    io.err("usage: give the client id and the client secret on two lines of stdin, e.g. read -r ID; read -rs SECRET; printf '%s\\n%s\\n' \"$ID\" \"$SECRET\" | ops-pc concierge setup-token");
    return 2;
  }
  const s = secretStore(io.env);
  s.set(ACCESS_ID, id);
  const where = s.set(ACCESS_SECRET, secret);
  io.out(`Stored the Access service token in ${where.replace(ACCESS_SECRET, "access-client-*")}.`);
  return 0;
}

export async function conciergeCommand(args: string[], io: Io): Promise<number> {
  const [cmd, ...rest] = args;
  if (cmd === "ask") return ask(rest, io);
  if (cmd === "serve") return serve(io);
  if (cmd === "status") return status(io);
  if (cmd === "setup-token") return setupToken(io);
  io.err(USAGE);
  return 2;
}
