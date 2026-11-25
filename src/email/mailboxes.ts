// The mailbox list (label and address), outside the repo (stub; step 8).
import type { Env } from "../common/paths.ts";

export interface Mailbox {
  label: string;
  address: string;
}

export function mailboxesFile(_env: Env): string {
  throw new Error("not built");
}

export function listMailboxes(_env: Env): Mailbox[] {
  return [];
}

export function saveMailbox(_env: Env, _m: Mailbox): void {
  throw new Error("not built");
}

export function validLabel(_label: string): boolean {
  return false;
}
