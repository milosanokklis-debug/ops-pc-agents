// A read-only Gmail client: thread list and thread metadata, GET only. There is no send, draft, label, archive
// or delete call here, and no way to pass a method.
import type { Env } from "../common/paths.ts";
import { endpoint } from "./oauth.ts";

export interface GmailMessage {
  id: string;
  /** Milliseconds since the epoch. */
  at: number;
  sent: boolean;
  from: string;
  subject: string;
  snippet: string;
}

export interface GmailThread {
  id: string;
  messages: GmailMessage[];
}

export class GmailError extends Error {
  status: number;
  constructor(message: string, status = 0) {
    super(message);
    this.status = status;
  }
}

const TIMEOUT_MS = 30_000;

/** Threads one run may read; more fails the run (the cursor stays) instead of dropping the rest. */
const DEFAULT_MAX_THREADS = 500;

/**
 * Fixed text for a 401/403, from allowlisted machine codes only (error reasons, status, WWW-Authenticate's
 * error code). The body's `message` is never used: it can quote request text.
 */
async function refusal(r: Response, label: string): Promise<string> {
  const again = `sign in again: email login ${label}`;
  if (r.status === 401) return `gmail 401: the access token was refused; ${again}`;
  const codes: unknown[] = [];
  try {
    const e = ((await r.json()) as { error?: { errors?: { reason?: unknown }[]; details?: { reason?: unknown }[]; status?: unknown } }).error;
    for (const x of [...(Array.isArray(e?.errors) ? e.errors : []), ...(Array.isArray(e?.details) ? e.details : [])]) codes.push(x?.reason);
    codes.push(e?.status);
  } catch {
    // no JSON body
  }
  const www = r.headers.get("www-authenticate") ?? "";
  if (/error="?insufficient_scope/i.test(www)) codes.push("insufficient_scope");
  const has = (...names: string[]) => codes.some((c) => typeof c === "string" && names.includes(c));
  if (has("ACCESS_TOKEN_SCOPE_INSUFFICIENT", "insufficientPermissions", "insufficient_scope")) return `gmail 403: the token lacks the gmail.readonly scope; ${again}`;
  if (has("accessNotConfigured", "SERVICE_DISABLED")) return "gmail 403: the Gmail API is not enabled for the Google client's project";
  if (has("rateLimitExceeded", "userRateLimitExceeded")) return "gmail 403: rate limited";
  const other = codes.find((c): c is string => typeof c === "string" && /^[A-Za-z_]{1,64}$/.test(c));
  return other ? `gmail 403 (${other})` : "gmail 403";
}

export function gmailClient(env: Env, token: string, fetchFn: typeof fetch, label = "<label>") {
  const max = Number(env.OPS_PC_EMAIL_MAX_THREADS) > 0 ? Number(env.OPS_PC_EMAIL_MAX_THREADS) : DEFAULT_MAX_THREADS;
  const base = endpoint(env, "OPS_PC_GMAIL_URL", "https://gmail.googleapis.com/gmail/v1").replace(/\/+$/, "");
  const get = async (path: string, params: [string, string][]): Promise<Record<string, unknown>> => {
    const u = new URL(base + path);
    for (const [k, v] of params) u.searchParams.append(k, v);
    let r: Response;
    try {
      r = await fetchFn(u, { headers: { authorization: `Bearer ${token}`, accept: "application/json" }, signal: AbortSignal.timeout(TIMEOUT_MS) });
    } catch {
      throw new GmailError("gmail unreachable");
    }
    // Error bodies are not passed on: they can quote request text.
    if (r.status === 401 || r.status === 403) throw new GmailError(await refusal(r, label), r.status);
    if (!r.ok) throw new GmailError(`gmail ${r.status}`, r.status);
    return (await r.json()) as Record<string, unknown>;
  };

  return {
    /** Thread ids matching a Gmail search, all pages. Throws when there are more than the cap. */
    async listThreads(q: string): Promise<string[]> {
      const ids: string[] = [];
      let page = "";
      do {
        const r = await get("/users/me/threads", [["q", q], ["maxResults", "100"], ...(page ? ([["pageToken", page]] as [string, string][]) : [])]);
        for (const t of (r.threads as { id?: unknown }[] | undefined) ?? []) if (typeof t.id === "string") ids.push(t.id);
        page = typeof r.nextPageToken === "string" ? r.nextPageToken : "";
      } while (page && ids.length <= max);
      if (ids.length > max) throw new GmailError(`more than ${max} threads since the last run; set OPS_PC_EMAIL_LOOKBACK_DAYS lower or OPS_PC_EMAIL_MAX_THREADS higher`);
      return ids;
    },
    /** A thread's messages with From and Subject only (format=metadata); null when it was deleted meanwhile. */
    async getThread(id: string): Promise<GmailThread | null> {
      let r: Record<string, unknown>;
      try {
        r = await get(`/users/me/threads/${encodeURIComponent(id)}`, [
          ["format", "metadata"],
          ["metadataHeaders", "From"],
          ["metadataHeaders", "Subject"],
        ]);
      } catch (e) {
        if (e instanceof GmailError && e.status === 404) return null;
        throw e;
      }
      const messages = ((r.messages as Record<string, unknown>[] | undefined) ?? []).map((m) => {
        const headers = ((m.payload as { headers?: { name?: string; value?: string }[] } | undefined)?.headers ?? []);
        const h = (n: string) => headers.find((x) => x.name?.toLowerCase() === n.toLowerCase())?.value ?? "";
        return {
          id: String(m.id ?? ""),
          at: Number(m.internalDate ?? 0),
          sent: Array.isArray(m.labelIds) && m.labelIds.includes("SENT"),
          from: h("From"),
          subject: h("Subject"),
          snippet: typeof m.snippet === "string" ? m.snippet : "",
        };
      });
      return { id, messages };
    },
  };
}
