// A fake Google sign-in: an auth endpoint that "signs the user in" by redirecting to redirect_uri, and a token
// endpoint that checks the client, the code, PKCE and the redirect like Google does. All values are sentinels.
import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

export const CLIENT_ID = "SENTINEL-CLIENT-ID.apps.googleusercontent.com";
export const CLIENT_SECRET = "GOCSPX-SENTINEL-CLIENT-SECRET";
export const CODE = "4/SENTINEL-AUTH-CODE";
export const REFRESH_TOKEN = "1//SENTINEL-REFRESH-TOKEN";
export const ACCESS_TOKEN = "ya29.SENTINEL-ACCESS-TOKEN";
export const REFRESHED_TOKEN = "ya29.SENTINEL-REFRESHED-TOKEN";
export const SENTINELS = [CLIENT_SECRET, CODE, REFRESH_TOKEN, ACCESS_TOKEN, REFRESHED_TOKEN];
export const GRANTED_SCOPE = "openid https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/gmail.readonly";

export interface FakeGoogleOptions {
  /** The address the id_token names. */
  email?: string;
  /** Redirect back with this state instead of the one asked for. */
  state?: string;
  /** Redirect back with ?error=<this> instead of a code. */
  error?: string;
  /** Leave refresh_token out of the code exchange. */
  noRefresh?: boolean;
  /** The granted scope string. */
  scope?: string;
}

/** A made-up Gmail message: only the fields the intake reads. */
export interface FakeMessage {
  id: string;
  /** Milliseconds since the epoch, as Gmail's internalDate. */
  at: number;
  /** SENT for a message the mailbox owner sent. */
  labels?: string[];
  from: string;
  subject: string;
  snippet?: string;
}

export interface FakeThread {
  id: string;
  messages: FakeMessage[];
}

export interface GmailRequest {
  method: string;
  path: string;
  q: string | null;
  mailbox: string | null;
}

export interface FakeGoogle {
  url: string;
  env: { OPS_PC_GOOGLE_AUTH_URL: string; OPS_PC_GOOGLE_TOKEN_URL: string };
  opts: FakeGoogleOptions;
  authRequests: URLSearchParams[];
  tokenRequests: URLSearchParams[];
  /** Refresh tokens Google no longer accepts. */
  revoked: Set<string>;
  /** Extra refresh tokens and the mailbox each one signs in (its access token is "ya29.AT-<mailbox>"). */
  accounts: Map<string, string>;
  /** Answer Gmail with this status and body (and WWW-Authenticate), for one mailbox or all. */
  gmailRefusal?: { mailbox?: string; status: number; body: unknown; wwwAuthenticate?: string };
  /** The scope string a refresh response reports; the full grant when unset. */
  refreshScope?: string;
  /** Threads per mailbox name. */
  gmail: Record<string, FakeThread[]>;
  gmailRequests: GmailRequest[];
  /** Base URL for OPS_PC_GMAIL_URL. */
  gmailUrl: string;
  close(): Promise<void>;
}

const b64url = (b: Buffer | string) => Buffer.from(b).toString("base64url");

export async function startFakeGoogle(opts: FakeGoogleOptions = {}): Promise<FakeGoogle> {
  const g: FakeGoogle = {
    url: "",
    env: { OPS_PC_GOOGLE_AUTH_URL: "", OPS_PC_GOOGLE_TOKEN_URL: "" },
    opts,
    authRequests: [],
    tokenRequests: [],
    revoked: new Set(),
    accounts: new Map(),
    gmail: {},
    gmailRequests: [],
    gmailUrl: "",
    close: async () => {},
  };
  const server: Server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const u = new URL(req.url ?? "/", "http://x");
    const json = (status: number, obj: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(obj));
    };
    if (req.method === "GET" && u.pathname === "/auth") {
      g.authRequests.push(u.searchParams);
      const back = new URL(u.searchParams.get("redirect_uri") ?? "http://invalid.test/");
      if (g.opts.error) back.searchParams.set("error", g.opts.error);
      else back.searchParams.set("code", CODE);
      back.searchParams.set("state", g.opts.state ?? u.searchParams.get("state") ?? "");
      res.writeHead(302, { location: back.toString() });
      res.end();
      return;
    }
    if (req.method === "POST" && u.pathname === "/token") {
      const p = new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
      g.tokenRequests.push(p);
      if (p.get("client_id") !== CLIENT_ID || p.get("client_secret") !== CLIENT_SECRET) return json(401, { error: "invalid_client" });
      if (p.get("grant_type") === "authorization_code") {
        const auth = g.authRequests.at(-1);
        const verifier = p.get("code_verifier") ?? "";
        const ok =
          auth &&
          p.get("code") === CODE &&
          p.get("redirect_uri") === auth.get("redirect_uri") &&
          b64url(createHash("sha256").update(verifier).digest()) === auth.get("code_challenge");
        if (!ok) return json(400, { error: "invalid_grant", error_description: "SENTINEL-DESCRIPTION " + CODE });
        const idToken = [b64url('{"alg":"none"}'), b64url(JSON.stringify({ sub: "1234", email: g.opts.email ?? "school@example.test", email_verified: true })), ""].join(".");
        return json(200, {
          access_token: ACCESS_TOKEN,
          expires_in: 3599,
          token_type: "Bearer",
          scope: g.opts.scope ?? GRANTED_SCOPE,
          id_token: idToken,
          ...(g.opts.noRefresh ? {} : { refresh_token: REFRESH_TOKEN }),
        });
      }
      if (p.get("grant_type") === "refresh_token") {
        const rt = p.get("refresh_token") ?? "";
        const account = g.accounts.get(rt);
        if (account && !g.revoked.has(rt)) return json(200, { access_token: `ya29.AT-${account}`, expires_in: 3599, token_type: "Bearer", scope: g.refreshScope ?? GRANTED_SCOPE });
        if (rt !== REFRESH_TOKEN || g.revoked.has(rt)) return json(400, { error: "invalid_grant", error_description: "SENTINEL-DESCRIPTION " + rt });
        return json(200, { access_token: REFRESHED_TOKEN, expires_in: 3599, token_type: "Bearer", scope: GRANTED_SCOPE });
      }
      return json(400, { error: "unsupported_grant_type" });
    }
    if (u.pathname.startsWith("/gmail/v1/")) {
      const auth = String(req.headers.authorization ?? "");
      const mailbox = auth.startsWith("Bearer ya29.AT-") ? auth.slice("Bearer ya29.AT-".length) : null;
      g.gmailRequests.push({ method: req.method ?? "", path: u.pathname, q: u.searchParams.get("q"), mailbox });
      if (req.method !== "GET") return json(405, { error: { code: 405, message: "read only fake" } });
      if (!mailbox || !(mailbox in g.gmail)) return json(401, { error: { code: 401, message: "bad token" } });
      const refusal = g.gmailRefusal;
      if (refusal && (!refusal.mailbox || refusal.mailbox === mailbox)) {
        res.writeHead(refusal.status, { "content-type": "application/json", ...(refusal.wwwAuthenticate ? { "www-authenticate": refusal.wwwAuthenticate } : {}) });
        return res.end(typeof refusal.body === "string" ? refusal.body : JSON.stringify(refusal.body));
      }
      const threads = g.gmail[mailbox];
      if (u.pathname === "/gmail/v1/users/me/threads") {
        const after = Number(/after:(\d+)/.exec(u.searchParams.get("q") ?? "")?.[1] ?? 0) * 1000;
        const hits = threads.filter((t) => t.messages.some((m) => m.at > after));
        // Two per page, so paging is exercised.
        const start = Number(u.searchParams.get("pageToken") ?? 0);
        const page = hits.slice(start, start + 2);
        const next = start + 2 < hits.length ? String(start + 2) : undefined;
        return json(200, { threads: page.map((t) => ({ id: t.id, historyId: "1" })), resultSizeEstimate: hits.length, ...(next ? { nextPageToken: next } : {}) });
      }
      const m = /^\/gmail\/v1\/users\/me\/threads\/([^/]+)$/.exec(u.pathname);
      const t = m && threads.find((x) => x.id === m[1]);
      if (!t) return json(404, { error: { code: 404, message: "not found" } });
      return json(200, {
        id: t.id,
        historyId: "1",
        messages: t.messages.map((x) => ({
          id: x.id,
          threadId: t.id,
          labelIds: x.labels ?? ["INBOX"],
          snippet: x.snippet ?? "",
          internalDate: String(x.at),
          payload: { headers: [{ name: "From", value: x.from }, { name: "Subject", value: x.subject }] },
        })),
      });
    }
    json(404, { error: "not_found" });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  g.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  g.env = { OPS_PC_GOOGLE_AUTH_URL: g.url + "/auth", OPS_PC_GOOGLE_TOKEN_URL: g.url + "/token" };
  g.gmailUrl = g.url + "/gmail/v1";
  g.close = () =>
    new Promise((r) => {
      server.closeAllConnections();
      server.close(() => r());
    });
  return g;
}

/** A port nothing listens on right now. */
export async function freePort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  const port = (s.address() as AddressInfo).port;
  await new Promise((r) => s.close(r));
  return port;
}
