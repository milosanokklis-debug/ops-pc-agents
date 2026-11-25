// Delivers the send outbox: hub calls other than task upserts, signed with the device key under /d/v1.
// Same rules as task delivery: a refused body (4xx other than 401/403) stays pending and the rest go on;
// a network error, 5xx, 401 or 403 stops delivery so the rows go out on the next run.
import { HubError, signRequest, importPrivateKey } from "@ops-hub/client";
import type { Store } from "./store.ts";
import type { Env } from "./paths.ts";
import { hubSettings, loadPrivateKey } from "./device.ts";
import type { DeliverResult } from "./deliver.ts";

/** One signed device call. Throws HubError on a non-2xx answer; 204 returns null. */
export async function deviceCall(env: Env, method: string, path: string, body?: unknown, f: typeof fetch = fetch): Promise<unknown> {
  const key = loadPrivateKey(env);
  if (!key) throw new Error("no device key: run `ops-pc device init`");
  const { url, deviceId } = hubSettings(env);
  if (!deviceId) throw new Error("no device id: register the key, then run `ops-pc device set <id>`");
  const full = `/d/v1${path}`;
  const text = body === undefined ? "" : JSON.stringify(body);
  const headers = await signRequest({ deviceId, privateKey: await importPrivateKey(key), method, path: full, body: text });
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await f(url.replace(/\/+$/, "") + full, { method, headers, body: body === undefined ? undefined : text });
  if (res.status === 204) return null;
  const raw = await res.text();
  let parsed: unknown = null;
  try {
    parsed = raw ? JSON.parse(raw) : null;
  } catch {
    if (res.ok) throw new HubError(res.status, "bad_response", "expected JSON");
  }
  if (!res.ok) {
    const b = (parsed ?? {}) as { error?: string; detail?: string };
    throw new HubError(res.status, b.error ?? "http_error", b.detail ?? res.statusText);
  }
  return parsed;
}

export async function deliverSends(store: Store, agent: string, env: Env, f: typeof fetch = fetch): Promise<DeliverResult> {
  const rows = store.pendingSends(agent);
  const left = () => store.pendingSends(agent).length;
  let delivered = 0;
  for (const r of rows) {
    try {
      const response = await deviceCall(env, r.method, r.path, r.body, f);
      store.markSendDelivered(r.key, r.version, response);
      delivered++;
    } catch (e) {
      const msg = e instanceof HubError ? `hub ${e.status} ${e.error}: ${e.detail}` : `hub unreachable: ${(e as Error).message}`;
      store.markSendError(r.key, msg);
      const refusedBody = e instanceof HubError && e.status >= 400 && e.status < 500 && e.status !== 401 && e.status !== 403;
      if (!refusedBody) return { delivered, pending: left(), error: msg };
    }
  }
  const pending = left();
  return { delivered, pending, error: pending ? `${pending} call(s) refused by the hub; see status` : null };
}
