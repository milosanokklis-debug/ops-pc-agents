// Google sign-in per mailbox (stub; step 8).
import type { Env } from "../common/paths.ts";
import type { Io } from "../common/io.ts";

export const SCOPES = ["openid", "email", "https://www.googleapis.com/auth/gmail.readonly"];
export const DEFAULT_REDIRECT = "http://localhost:8740/oauth2callback";

export interface GoogleSettings {
  authUrl: string;
  tokenUrl: string;
  redirectUri: string;
  timeoutMs: number;
}

export class SignInAgainError extends Error {}

export function googleSettings(_env: Env): GoogleSettings {
  throw new Error("not built");
}

export function setupClient(_env: Env, _input: string): string {
  throw new Error("not built");
}

export async function login(_label: string, _io: Io): Promise<number> {
  throw new Error("not built");
}

export async function accessToken(_env: Env, _label: string, _fetch: typeof fetch): Promise<string> {
  throw new Error("not built");
}
