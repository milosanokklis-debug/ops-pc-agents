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

export function gmailClient(env: Env, token: string, fetchFn: typeof fetch) {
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

export type GmailClient = ReturnType<typeof gmailClient>;
