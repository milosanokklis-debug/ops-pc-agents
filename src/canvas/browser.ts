// Drives Chrome read-only. The reader's page handle can only open pages and read what they loaded:
// no click/fill/type/submit. Every non-GET request the page makes is aborted and logged.
// Canvas data comes from the JSON the pages load themselves; the reader never issues its own requests.
import { chromium, type BrowserContext, type Response } from "playwright";

export interface CollectedJson {
  method: string;
  /** pathname + search */
  path: string;
  status: number;
  body: unknown;
}

export interface AbortedRequest {
  method: string;
  path: string;
}

export interface ReadOnlyPage {
  /** Opens a page and waits until it has loaded its data. */
  goto(url: string): Promise<void>;
  url(): string;
  /** True when the page shows a sign-in form. */
  hasSignInForm(): Promise<boolean>;
  /** JSON the pages loaded from the Canvas origin, in order. */
  json(): CollectedJson[];
  aborted(): AbortedRequest[];
}

export interface ReaderOptions {
  profileDir: string;
  canvasUrl: string;
  /** "chrome" (default) or "chromium" (Playwright's bundled browser). */
  channel?: string;
  headless?: boolean;
}

export interface Reader {
  page: ReadOnlyPage;
  close(): Promise<void>;
}

const SIGN_IN_FORM = 'form#login_form, input[name="pseudonym_session[unique_id]"], input[type="password"]';
const IDLE_MS = 15_000;

/** Launch options shared by the reader and `canvas login`: the dedicated persistent profile, real Chrome. */
export async function launchProfile(o: ReaderOptions): Promise<BrowserContext> {
  const ctx = await chromium.launchPersistentContext(o.profileDir, {
    ...(o.channel === "chromium" ? {} : { channel: o.channel || "chrome" }),
    headless: o.headless ?? true,
    serviceWorkers: "block",
  });
  // serviceWorkers: "block" alone did not stop registration with the Chrome channel, so the API is also
  // removed before any page script runs, in the reader and in `canvas login` (so the profile never holds one).
  // A service worker could otherwise answer or send requests the reader does not see.
  await ctx.addInitScript(() => {
    try {
      Object.defineProperty(Navigator.prototype, "serviceWorker", { get: () => undefined, configurable: false });
    } catch {}
  });
  return ctx;
}

export async function openReader(o: ReaderOptions): Promise<Reader> {
  const origin = new URL(o.canvasUrl).origin;
  const ctx = await launchProfile(o);
  const collected: CollectedJson[] = [];
  const aborted: AbortedRequest[] = [];
  const reads = new Set<Promise<void>>();
  // Aborted writes are logged by path only: a query string can carry tokens.
  const pathOf = (u: string) => new URL(u).pathname;

  // Read only: anything but GET/HEAD is aborted before it leaves the browser. Sign-in state is
  // judged from where GETs land (redirects) and the page's form, so no write is ever needed.
  await ctx.route("**/*", (route) => {
    const req = route.request();
    const m = req.method();
    if (m === "GET" || m === "HEAD") return route.continue();
    aborted.push({ method: m, path: pathOf(req.url()) });
    return route.abort("blockedbyclient");
  });
  // WebSockets are not seen by route(): refuse every one before it connects.
  await ctx.routeWebSocket(/.*/, (ws) => {
    aborted.push({ method: "WEBSOCKET", path: pathOf(ws.url()) });
    void ws.close();
  });

  const onResponse = (res: Response) => {
    const u = new URL(res.url());
    if (u.origin !== origin || !u.pathname.startsWith("/api/v1/")) return;
    if (!(res.headers()["content-type"] ?? "").includes("json")) return;
    const read = res
      .text()
      .then((text) => {
        collected.push({ method: res.request().method(), path: u.pathname + u.search, status: res.status(), body: JSON.parse(text.replace(/^while\(1\);/, "")) });
      })
      .catch(() => {})
      .finally(() => reads.delete(read));
    reads.add(read);
  };
  ctx.on("response", onResponse);

  // A tab restored from the profile may have loaded before the guards were set: close it, use a fresh one.
  for (const p of ctx.pages()) await p.close();
  const pw = await ctx.newPage();
  const page: ReadOnlyPage = {
    async goto(url) {
      if (new URL(url).origin !== origin) throw new Error("the reader only opens Canvas pages");
      await pw.goto(url, { waitUntil: "load" });
      await pw.waitForLoadState("networkidle", { timeout: IDLE_MS }).catch(() => {});
      await Promise.allSettled([...reads]);
    },
    url: () => pw.url(),
    hasSignInForm: async () => (await pw.locator(SIGN_IN_FORM).count()) > 0,
    json: () => [...collected],
    aborted: () => [...aborted],
  };
  return { page, close: () => ctx.close() };
}

/** Key names of a JSON value, never its values: `[n]{a, b{c}, d[{e}]}`. */
export function shape(value: unknown, depth = 8): string {
  if (Array.isArray(value)) {
    const first = value.find((v) => v !== null && typeof v === "object");
    return `[${value.length}]` + (first !== undefined && depth > 0 ? shape(first, depth - 1) : "");
  }
  if (value !== null && typeof value === "object") {
    if (depth <= 0) return "{…}";
    const keys = Object.keys(value);
    // A map keyed by ids or names: its keys are data, so print only how many there are.
    if (keys.length > 0 && keys.every((k) => /^\d+$/.test(k))) return `{${keys.length} id keys}`;
    const parts = Object.entries(value as Record<string, unknown>).map(([k, v]) =>
      v !== null && typeof v === "object" ? k + shape(v, depth - 1) : k,
    );
    return `{${parts.join(", ")}}`;
  }
  return "";
}
