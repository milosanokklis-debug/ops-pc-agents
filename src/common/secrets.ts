// Secrets for this repo only: Linux Secret Service (secret-tool) under service "ops-qol-agents",
// else 0600 files under <config>/secrets. OPS_PC_SECRET_STORE=auto|keychain|file forces one.
// An entry found only under the pre-rename service "ops-pc-agents" is copied to the new service
// on first read; the old entry is kept.
// Values go to secret-tool on stdin, never in argv, and are never printed.
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { paths, type Env } from "./paths.ts";

export const SERVICE = "ops-qol-agents";
export const LEGACY_SERVICE = "ops-pc-agents";

export interface SecretStore {
  get(account: string): string | null;
  /** Stores the value and returns a description of where (never the value). */
  set(account: string, value: string): string;
  /** Where a secret for this account lives or would live. */
  where(account: string): string;
}

function mode(env: Env): "auto" | "keychain" | "file" {
  const m = env.OPS_PC_SECRET_STORE || "auto";
  if (m !== "auto" && m !== "keychain" && m !== "file") throw new Error(`OPS_PC_SECRET_STORE must be auto, keychain or file, not ${m}`);
  return m;
}

export function secretStore(env: Env): SecretStore {
  const m = mode(env);
  const dir = join(paths(env).configDir, "secrets");
  const file = (account: string) => join(dir, account.replace(/[^A-Za-z0-9._-]/g, "_"));
  const keychainLabel = (account: string) => `Secret Service (service=${SERVICE} account=${account})`;
  const tool = (args: string[], input?: string) =>
    spawnSync("secret-tool", args, { env: env as NodeJS.ProcessEnv, input, encoding: "utf8", stdio: ["pipe", "pipe", "ignore"] });
  const lookupIn = (service: string, account: string) => {
    const r = tool(["lookup", "service", service, "account", account]);
    return !r.error && r.status === 0 && r.stdout.trim() ? r.stdout.trim() : null;
  };
  const store = (account: string, value: string) =>
    tool(["store", "--label", `ops-qol-agents ${account}`, "service", SERVICE, "account", account], value);
  const lookup = (account: string) => {
    const value = lookupIn(SERVICE, account);
    if (value !== null) return value;
    const legacy = lookupIn(LEGACY_SERVICE, account);
    if (legacy !== null) store(account, legacy);
    return legacy;
  };

  return {
    get(account) {
      if (m !== "file") {
        const value = lookup(account);
        if (value !== null) return value;
        if (m === "keychain") return null;
      }
      const f = file(account);
      return existsSync(f) ? readFileSync(f, "utf8").trim() || null : null;
    },
    set(account, value) {
      if (m !== "file") {
        const r = store(account, value);
        if (!r.error && r.status === 0) return keychainLabel(account);
        if (m === "keychain") throw new Error("secret-tool store failed");
        // A keychain entry would shadow a file written now (get reads the keychain first), so stop instead.
        if (lookup(account) !== null) {
          throw new Error(`secret-tool store failed and an older ${keychainLabel(account)} entry exists; unlock the keychain and retry`);
        }
      }
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      chmodSync(dir, 0o700);
      const f = file(account);
      writeFileSync(f, value + "\n", { mode: 0o600 });
      chmodSync(f, 0o600);
      return `file ${f} (mode 0600; no usable secret-tool)`;
    },
    where(account) {
      if (m !== "file") {
        if (lookup(account) !== null) return keychainLabel(account);
      }
      return `file ${file(account)}`;
    },
  };
}
