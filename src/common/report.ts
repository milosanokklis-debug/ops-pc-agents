// Best-effort reports to the hub: each claude run (POST /d/v1/runs) and each feed's health (POST /d/v1/feeds/health).
// A report never throws, never retries and waits at most 5 s; a failure is one stderr line without any body.
// The vendored client 0.2.0 has no call for these routes, so the request is signed here like its deviceClient does.
import { importPrivateKey, signRequest } from "@ops-hub/client";
import type { Env } from "./paths.ts";
import { hubSettings, loadPrivateKey } from "./device.ts";

export type Feed = "canvas" | "email" | "scholarships" | "concierge";

export interface RunReport {
  started_at: string;
  ended_at: string;
  outcome: "done" | "error";
  model?: string;
  input_tokens?: number;
  output_tokens?: number;
  cache_read_tokens?: number;
  cache_write_tokens?: number;
  cost_usd?: number;
  num_turns?: number;
  duration_ms?: number;
}

export interface FeedHealth {
  last_success_at?: string;
  last_error_at?: string;
  last_error?: string;
  items?: number;
}

const TIMEOUT_MS = 5000;

async function post(env: Env, feed: Feed, path: string, body: object, f: typeof fetch): Promise<void> {
  try {
    const { url, deviceId } = hubSettings(env);
    if (!deviceId) return;
    const key = loadPrivateKey(env);
    if (!key) return;
    const text = JSON.stringify(body);
    const headers = await signRequest({ deviceId, privateKey: await importPrivateKey(key), method: "POST", path, body: text });
    headers["content-type"] = "application/json";
    const r = await f(url.replace(/\/+$/, "") + path, { method: "POST", headers, body: text, signal: AbortSignal.timeout(TIMEOUT_MS) });
    await r.body?.cancel();
    if (!r.ok) process.stderr.write(`qol report: ${feed} ${r.status}\n`);
  } catch {
    process.stderr.write(`qol report: ${feed} unreachable\n`);
  }
}

export function reportRun(env: Env, feed: Feed, run: RunReport, f: typeof fetch = fetch): Promise<void> {
  return post(env, feed, "/d/v1/runs", { run_key: `qol-${feed}-${crypto.randomUUID()}`, role: "qol", agent: `qol:${feed}`, ...run }, f);
}

export function reportFeedHealth(env: Env, feed: Feed, h: FeedHealth, f: typeof fetch = fetch): Promise<void> {
  return post(env, feed, "/d/v1/feeds/health", { feed, ...h }, f);
}
