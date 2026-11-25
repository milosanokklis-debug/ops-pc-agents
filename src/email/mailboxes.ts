// The mailbox list (label and address): a 0600 JSON file in the config dir, outside the repo.
// Tokens are not here; each mailbox's refresh token is a secret under account gmail:<label>.
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { paths, type Env } from "../common/paths.ts";

export interface Mailbox {
  label: string;
  address: string;
}

export function mailboxesFile(env: Env): string {
  return join(paths(env).configDir, "mailboxes.json");
}

export function listMailboxes(env: Env): Mailbox[] {
  const f = mailboxesFile(env);
  if (!existsSync(f)) return [];
  let list: unknown;
  try {
    list = JSON.parse(readFileSync(f, "utf8"));
  } catch {
    list = null;
  }
  if (!Array.isArray(list)) throw new Error(`${f} is damaged: remove it and sign in again with ops-pc email login <label>`);
  return list.filter((m): m is Mailbox => typeof m?.label === "string" && typeof m?.address === "string");
}

/** Adds the mailbox, or replaces the one with the same label. */
export function saveMailbox(env: Env, m: Mailbox): void {
  const list = listMailboxes(env);
  const i = list.findIndex((x) => x.label === m.label);
  if (i >= 0) list[i] = m;
  else list.push(m);
  const dir = paths(env).configDir;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const f = mailboxesFile(env);
  const tmp = f + ".tmp";
  writeFileSync(tmp, JSON.stringify(list, null, 2) + "\n", { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, f);
}

/** Letters, digits, - and _; at most 32. Labels name keychain accounts and file-fallback files, so no : or /. */
export function validLabel(label: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/.test(label);
}
