// Google sign-in per mailbox, with the planner's OAuth client (pasted once by `email setup-client`).
// Same flow as the planner's account link: authorization code with the client secret plus PKCE (S256), a random
// state compared in constant time, the address from the id_token the token endpoint returns, and the granted scope
// checked. The refresh token goes to the keychain (account gmail:<label>); nothing secret is ever printed.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { spawn } from "node:child_process";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Env } from "../common/paths.ts";
import type { Io } from "../common/io.ts";
import { secretStore } from "../common/secrets.ts";
import { saveMailbox, validLabel } from "./mailboxes.ts";

export const SCOPES = ["openid", "email", "https://www.googleapis.com/auth/gmail.readonly"];
export const DEFAULT_REDIRECT = "http://localhost:8740/oauth2callback";
const GMAIL_READONLY = SCOPES[2];
const CLIENT_ACCOUNT = "google-client";
const LOOPBACK = ["localhost", "127.0.0.1", "[::1]"];

export interface GoogleSettings {
  authUrl: string;
  tokenUrl: string;
  redirectUri: string;
  timeoutMs: number;
}

export class SignInAgainError extends Error {}

export function googleSettings(env: Env): GoogleSettings {
  const redirectUri = env.OPS_PC_OAUTH_REDIRECT || DEFAULT_REDIRECT;
  let u: URL;
  try {
    u = new URL(redirectUri);
  } catch {
    throw new Error("OPS_PC_OAUTH_REDIRECT must be a URL like http://localhost:8740/oauth2callback");
  }
  if (u.protocol !== "http:" || !LOOPBACK.includes(u.hostname) || !u.port) {
    throw new Error("OPS_PC_OAUTH_REDIRECT must be http on localhost, 127.0.0.1 or [::1] with a port");
  }
  const secs = Number(env.OPS_PC_OAUTH_TIMEOUT_SEC || 300);
  return {
    authUrl: endpoint(env, "OPS_PC_GOOGLE_AUTH_URL", "https://accounts.google.com/o/oauth2/v2/auth"),
    tokenUrl: endpoint(env, "OPS_PC_GOOGLE_TOKEN_URL", "https://oauth2.googleapis.com/token"),
    redirectUri,
    timeoutMs: (Number.isFinite(secs) && secs > 0 ? secs : 300) * 1000,
  };
}

/** The code and client secret go to these: https only, plain http only on loopback (tests). */
export function endpoint(env: Env, key: string, fallback: string): string {
  const v = env[key];
  if (!v) return fallback;
  let u: URL | null = null;
  try {
    u = new URL(v);
  } catch {
    // reported below
  }
  if (!u || !(u.protocol === "https:" || (u.protocol === "http:" && ["127.0.0.1", "[::1]", "localhost"].includes(u.hostname)))) {
    throw new Error(`${key} must be an https URL`);
  }
  return v;
}

const TOKEN_TIMEOUT_MS = 30_000;

interface Client {
  client_id: string;
  client_secret: string;
}

/** Takes two lines (id, secret) or Google's downloaded client JSON. Returns where it was stored. */
export function setupClient(env: Env, input: string): string {
  let c: Partial<Client> = {};
  const text = input.trim();
  if (text.startsWith("{")) {
    try {
      const j = JSON.parse(text) as { web?: Partial<Client>; installed?: Partial<Client> } & Partial<Client>;
      const o = j.web ?? j.installed ?? j;
      c = { client_id: o.client_id, client_secret: o.client_secret };
    } catch {
      throw new Error("the input looks like JSON but does not parse");
    }
  } else {
    const [id, secret] = text.split(/\r?\n/).map((l) => l.trim());
    c = { client_id: id, client_secret: secret };
  }
  if (!c.client_id || !c.client_secret || /\s/.test(c.client_id + c.client_secret)) {
    throw new Error("give the client id on the first line and the client secret on the second (or the client JSON)");
  }
  return secretStore(env).set(CLIENT_ACCOUNT, JSON.stringify({ client_id: c.client_id, client_secret: c.client_secret }));
}

function loadClient(env: Env): Client {
  const raw = secretStore(env).get(CLIENT_ACCOUNT);
  if (!raw) throw new Error("no Google client stored: run ops-pc email setup-client first");
  let c: Client;
  try {
    c = JSON.parse(raw) as Client;
  } catch {
    // A parse error would quote the stored text.
    throw new Error("the stored Google client is damaged: run ops-pc email setup-client again");
  }
  if (!c?.client_id || !c.client_secret) throw new Error("the stored Google client is damaged: run ops-pc email setup-client again");
  return c;
}

/** Posts a form to the token endpoint. Errors carry only Google's error code (never tokens or descriptions). */
async function tokenRequest(fetchFn: typeof fetch, url: string, form: Record<string, string>): Promise<Record<string, unknown>> {
  const r = await fetchFn(url, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: new URLSearchParams(form).toString(),
    signal: AbortSignal.timeout(TOKEN_TIMEOUT_MS),
  });
  let body: Record<string, unknown> = {};
  try {
    body = (await r.json()) as Record<string, unknown>;
  } catch {
    // not JSON
  }
  if (!r.ok) {
    const code = typeof body.error === "string" && /^[a-z_]{1,40}$/.test(body.error) ? body.error : `HTTP ${r.status}`;
    throw new TokenError(code);
  }
  return body;
}

export class TokenError extends Error {
  code: string;
  constructor(code: string) {
    super(`token endpoint refused: ${code}`);
    this.code = code;
  }
}

const b64url = (b: Buffer) => b.toString("base64url");

function emailFromIdToken(idToken: unknown): string | null {
  if (typeof idToken !== "string") return null;
  try {
    const claims = JSON.parse(Buffer.from(idToken.split(".")[1] ?? "", "base64url").toString("utf8")) as { email?: unknown };
    return typeof claims.email === "string" && /^[^\s@]+@[^\s@]+$/.test(claims.email) ? claims.email : null;
  } catch {
    return null;
  }
}

const safeEq = (a: string, b: string) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

interface Callback {
  params: URLSearchParams;
  res: ServerResponse;
}

/**
 * Listens on the redirect's loopback host and port. Resolves with the first request to its path that carries
 * the expected state; any other request is refused and the wait goes on (a stray request cannot end the sign-in).
 */
async function listen(redirect: URL, state: string): Promise<{ next: Promise<Callback>; close: () => Promise<void> }> {
  let resolve!: (c: Callback) => void;
  let settled = false;
  const next = new Promise<Callback>((r) => (resolve = r));
  const handler = (req: IncomingMessage, res: ServerResponse) => {
    const u = new URL(req.url ?? "/", "http://loopback");
    if (req.method !== "GET" || u.pathname !== redirect.pathname) {
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("not found");
      return;
    }
    const got = u.searchParams.get("state") ?? "";
    if (settled || !got || !safeEq(got, state)) {
      void answer(res, 400, "ops-pc: this sign-in link does not match the one ops-pc started; nothing stored");
      return;
    }
    settled = true;
    resolve({ params: u.searchParams, res });
  };
  const hosts = redirect.hostname === "localhost" ? ["127.0.0.1", "::1"] : [redirect.hostname.replace(/^\[|\]$/g, "")];
  const servers: Server[] = [];
  for (const [i, host] of hosts.entries()) {
    const s = createServer(handler);
    try {
      await new Promise<void>((ok, fail) => {
        s.once("error", fail);
        s.listen(Number(redirect.port), host, () => ok());
      });
      servers.push(s);
    } catch (e) {
      // ::1 may be missing on this machine (then the browser falls back to 127.0.0.1); anything else is fatal.
      const code = (e as NodeJS.ErrnoException).code;
      if (i === 0 || (code !== "EADDRNOTAVAIL" && code !== "EAFNOSUPPORT")) {
        await Promise.all(servers.map((x) => new Promise((r) => x.close(r))));
        throw new Error(`cannot listen on ${redirect.host}: ${(e as NodeJS.ErrnoException).code ?? "error"}`);
      }
    }
  }
  const close = async () => {
    await Promise.all(
      servers.map(
        (s) =>
          new Promise((r) => {
            s.closeAllConnections();
            s.close(r);
          }),
      ),
    );
  };
  return { next, close };
}

/** Resolves once the response has gone out, so closing the listener does not cut it short. */
function answer(res: ServerResponse, status: number, text: string): Promise<void> {
  return new Promise((r) => {
    res.writeHead(status, { "content-type": "text/plain; charset=utf-8", connection: "close" });
    res.end(text + "\n", () => r());
  });
}

function openBrowser(env: Env, url: string) {
  if (env.OPS_PC_NO_BROWSER) return;
  try {
    const p = spawn("xdg-open", [url], { stdio: "ignore", detached: true, env: env as NodeJS.ProcessEnv });
    p.on("error", () => {});
    p.unref();
  } catch {
    // no browser opener: the printed URL is enough
  }
}

/** `email login <label>`: returns the exit code. */
export async function login(label: string, io: Io): Promise<number> {
  if (!validLabel(label)) {
    io.err("usage: ops-pc email login <label> (letters, digits, - and _, up to 32)");
    return 2;
  }
  const s = googleSettings(io.env);
  const client = loadClient(io.env);
  const redirect = new URL(s.redirectUri);
  const state = b64url(randomBytes(32));
  const verifier = b64url(randomBytes(32));
  const challenge = b64url(createHash("sha256").update(verifier).digest());
  const auth = new URL(s.authUrl);
  for (const [k, v] of Object.entries({
    client_id: client.client_id,
    response_type: "code",
    redirect_uri: s.redirectUri,
    scope: SCOPES.join(" "),
    access_type: "offline",
    prompt: "consent",
    include_granted_scopes: "false",
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
  })) {
    auth.searchParams.set(k, v);
  }

  const server = await listen(redirect, state);
  let timer: NodeJS.Timeout | undefined;
  try {
    io.out(`Sign in to the mailbox "${label}" in your browser. If it does not open, open this URL:`);
    io.out(auth.toString());
    openBrowser(io.env, auth.toString());
    const timeout = new Promise<null>((r) => (timer = setTimeout(() => r(null), s.timeoutMs)));
    const cb = await Promise.race([server.next, timeout]);
    if (!cb) {
      io.err(`sign-in timed out after ${Math.round(s.timeoutMs / 1000)}s; nothing stored`);
      return 1;
    }
    const fail = async (status: number, msg: string) => {
      await answer(cb.res, status, `ops-pc: ${msg}`);
      io.err(msg);
      return 1;
    };
    const error = cb.params.get("error");
    if (error) return fail(400, `Google sign-in failed: ${/^[a-z_]{1,40}$/.test(error) ? error : "error"}; nothing stored`);
    const code = cb.params.get("code");
    if (!code) return fail(400, "Google sent no code; nothing stored");

    let t: Record<string, unknown>;
    try {
      t = await tokenRequest(io.fetch, s.tokenUrl, {
        grant_type: "authorization_code",
        code,
        client_id: client.client_id,
        client_secret: client.client_secret,
        redirect_uri: s.redirectUri,
        code_verifier: verifier,
      });
    } catch (e) {
      return fail(502, `${e instanceof TokenError ? e.message : "token exchange failed"}; nothing stored`);
    }
    const granted = new Set(typeof t.scope === "string" ? t.scope.split(" ") : []);
    if (!granted.has(GMAIL_READONLY)) return fail(403, "Google did not grant gmail.readonly (tick it on the consent screen); nothing stored");
    if (typeof t.refresh_token !== "string" || !t.refresh_token) return fail(502, "Google sent no refresh token; nothing stored");
    const address = emailFromIdToken(t.id_token);
    if (!address) return fail(502, "Google sent no email address; nothing stored");

    // Mailbox first: a mailbox without a token asks to sign in again; a token without a mailbox is never used.
    let where: string;
    try {
      saveMailbox(io.env, { label, address });
      where = secretStore(io.env).set(`gmail:${label}`, t.refresh_token);
    } catch {
      return fail(500, `could not store the sign-in for "${label}"; run ops-pc email login ${label} again`);
    }
    await answer(cb.res, 200, "ops-pc: signed in. You can close this tab.");
    io.out(`Signed in "${label}" as ${address}. Refresh token stored in ${where}.`);
    return 0;
  } finally {
    clearTimeout(timer);
    await server.close();
  }
}

/** A fresh access token for the mailbox. SignInAgainError when there is no token or Google refuses it. */
export async function accessToken(env: Env, label: string, fetchFn: typeof fetch): Promise<string> {
  const again = () => new SignInAgainError(`sign in again: email login ${label}`);
  const refresh = secretStore(env).get(`gmail:${label}`);
  if (!refresh) throw again();
  const s = googleSettings(env);
  const client = loadClient(env);
  let t: Record<string, unknown>;
  try {
    t = await tokenRequest(fetchFn, s.tokenUrl, {
      grant_type: "refresh_token",
      refresh_token: refresh,
      client_id: client.client_id,
      client_secret: client.client_secret,
    });
  } catch (e) {
    if (e instanceof TokenError && e.code === "invalid_grant") throw again();
    throw e instanceof TokenError ? e : new Error("token refresh failed: network error");
  }
  if (typeof t.access_token !== "string" || !t.access_token) throw new Error("token refresh failed: no access token");
  // A refresh response may list the granted scopes; one without gmail.readonly would only fail later as a bare 403.
  if (typeof t.scope === "string" && !t.scope.split(/\s+/).includes(GMAIL_READONLY)) {
    throw new SignInAgainError(`token for ${label} lacks gmail.readonly; sign in again: email login ${label}`);
  }
  return t.access_token;
}
