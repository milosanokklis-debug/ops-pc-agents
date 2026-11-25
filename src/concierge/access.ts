// Cloudflare Access in front of the concierge: every request must carry Cf-Access-Jwt-Assertion, an RS256 JWT
// signed by the team's keys (https://<team>.cloudflareaccess.com/cdn-cgi/access/certs), with our application's aud,
// the team's issuer and a future exp. A person's login and a service token both arrive as this JWT.
// Anything else (missing, malformed, other alg, unknown kid, bad signature) is refused: fail closed.
import type { Env } from "../common/paths.ts";

export interface AccessConfig {
  team: string;
  aud: string;
  issuer: string;
  certsUrl: string;
}

/** Reads OPS_PC_ACCESS_TEAM and OPS_PC_CONCIERGE_AUD; throws naming the one that is missing or bad. */
export function accessConfig(env: Env): AccessConfig {
  const team = env.OPS_PC_ACCESS_TEAM?.trim();
  const aud = env.OPS_PC_CONCIERGE_AUD?.trim();
  if (!team) throw new Error("OPS_PC_ACCESS_TEAM is not set (the Cloudflare Zero Trust team name)");
  if (!/^[a-z0-9-]{1,63}$/i.test(team)) throw new Error("OPS_PC_ACCESS_TEAM must be the team name only, e.g. myteam");
  if (!aud) throw new Error("OPS_PC_CONCIERGE_AUD is not set (the Access application's AUD tag)");
  const issuer = `https://${team}.cloudflareaccess.com`;
  return { team, aud, issuer, certsUrl: `${issuer}/cdn-cgi/access/certs` };
}

const KEYS_MAX_AGE_MS = 3_600_000;
/** Keys not refreshed for this long are dropped, so a revoked key is not trusted through a long certs outage. */
const KEYS_STALE_MS = 24 * 3_600_000;
const CERTS_TIMEOUT_MS = 5000;
/** An unknown kid refetches the keys (Cloudflare rotates them), at most this often. */
const REFETCH_MIN_MS = 60_000;
const SKEW_S = 60;

const decode = (part: string): Record<string, unknown> | null => {
  try {
    const v = JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
    return v && typeof v === "object" && !Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
};

/** Returns a checker: the JWT's claims when it is valid, else null. */
export function accessVerifier(cfg: AccessConfig, f: typeof fetch = fetch) {
  let keys = new Map<string, CryptoKey>();
  let fetchedAt = 0;
  let triedAt = 0;
  let inflight: Promise<void> | null = null;

  async function refresh(): Promise<void> {
    const res = await f(cfg.certsUrl, { signal: AbortSignal.timeout(CERTS_TIMEOUT_MS) });
    if (!res.ok) throw new Error(`certs ${res.status}`);
    const body = (await res.json()) as { keys?: (JsonWebKey & { kid?: string })[] };
    const next = new Map<string, CryptoKey>();
    for (const k of body.keys ?? []) {
      if (k.kty !== "RSA" || typeof k.kid !== "string") continue;
      next.set(k.kid, await crypto.subtle.importKey("jwk", { kty: k.kty, n: k.n, e: k.e }, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]));
    }
    keys = next;
    fetchedAt = Date.now();
  }

  async function keyFor(kid: string): Promise<CryptoKey | undefined> {
    const now = Date.now();
    // Attempts are throttled whether they succeed or not, and concurrent requests share one fetch.
    const due = now - fetchedAt > KEYS_MAX_AGE_MS || !keys.has(kid);
    if (due && now - triedAt > REFETCH_MIN_MS && !inflight) {
      triedAt = now;
      inflight = refresh()
        .catch(() => {}) // keep the keys we have; a token needing new keys is refused
        .finally(() => { inflight = null; });
    }
    if (inflight) await inflight;
    if (Date.now() - fetchedAt > KEYS_STALE_MS) keys = new Map();
    return keys.get(kid);
  }

  return async function verify(token: string | undefined): Promise<Record<string, unknown> | null> {
    if (!token || token.length > 8192) return null;
    const parts = token.split(".");
    if (parts.length !== 3) return null;
    const [h, p, s] = parts;
    const header = decode(h);
    const claims = decode(p);
    if (!header || !claims || header.alg !== "RS256" || typeof header.kid !== "string") return null;
    const key = await keyFor(header.kid);
    if (!key) return null;
    const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, Buffer.from(s, "base64url"), new TextEncoder().encode(`${h}.${p}`));
    if (!ok) return null;
    const now = Date.now() / 1000;
    const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (claims.iss !== cfg.issuer || !aud.includes(cfg.aud)) return null;
    if (typeof claims.exp !== "number" || claims.exp <= now) return null;
    if (claims.nbf !== undefined && (typeof claims.nbf !== "number" || claims.nbf > now + SKEW_S)) return null;
    return claims;
  };
}
