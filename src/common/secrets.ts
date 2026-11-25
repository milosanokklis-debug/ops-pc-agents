// Secrets for this repo only: Linux Secret Service (secret-tool) under service "ops-pc-agents",
// else 0600 files under <config>/secrets. OPS_PC_SECRET_STORE=auto|keychain|file forces one.
import type { Env } from "./paths.ts";

export const SERVICE = "ops-pc-agents";

export interface SecretStore {
  get(account: string): string | null;
  /** Stores the value and returns a description of where (never the value). */
  set(account: string, value: string): string;
  /** Where a secret for this account lives or would live. */
  where(account: string): string;
}

export function secretStore(env: Env): SecretStore {
  throw new Error("not implemented");
}
