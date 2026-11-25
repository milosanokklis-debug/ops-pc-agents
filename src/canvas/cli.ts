// `ops-pc canvas login|probe|run|status`
import type { Io } from "../common/io.ts";
import { launchProfile, openReader, saveSession, shape, SIGN_IN_FORM, type CollectedJson, type ReadOnlyPage } from "./browser.ts";
import { isSignInPage, SignInError } from "./signin.ts";
import { canvasSettings } from "./settings.ts";
import { canvasRun, canvasStatus } from "./run.ts";

export async function canvasCommand(args: string[], io: Io): Promise<number> {
  const [cmd] = args;
  const s = canvasSettings(io.env);
  if (cmd === "login") {
    // The owner signs in by hand in a headed window. Nothing is blocked here: signing in needs a POST.
    io.out(`Opening Chrome with the Canvas profile (${s.profileDir}).`);
    io.out(`Sign in to ${s.canvasUrl}, then close the window.`);
    const ctx = await launchProfile({ ...s, headless: false });
    const page = ctx.pages()[0] ?? (await ctx.newPage());
    await page.goto(s.canvasUrl);
    // Chrome drops Canvas's session cookies when it closes, so save them while the owner is signed in.
    let saved = 0;
    const closed = new Promise<void>((r) => ctx.on("close", () => r()));
    while (!(await Promise.race([closed.then(() => true), new Promise<false>((r) => setTimeout(() => r(false), 2000))]))) {
      try {
        if (!isSignInPage(page.url(), s.canvasUrl, (await page.locator(SIGN_IN_FORM).count()) > 0)) saved = await saveSession(ctx, s.canvasUrl, s.sessionFile);
      } catch {
        // the window is closing
      }
    }
    io.out(saved ? `Closed. Canvas session saved (${s.sessionFile}). Check it with: ops-pc canvas probe` : "Closed without a Canvas session. Run ops-pc canvas login again and sign in.");
    return saved ? 0 : 1;
  }
  if (cmd === "probe") {
    const r = await openReader({ ...s, headless: true });
    try {
      await r.page.goto(s.canvasUrl + "/");
      await checkSignedIn(r.page, s.canvasUrl);
      const first = firstCourseId(r.page.json());
      if (/^\d+$/.test(first)) await r.page.goto(`${s.canvasUrl}/courses/${first}/assignments`);
      for (const j of r.page.json()) io.out(`${j.method} ${j.path.split("?")[0]}${j.operations ? ` ${j.operations.join(",")}` : ""} ${j.status} ${shape(j.body)}`);
      for (const a of r.page.aborted()) io.out(`aborted ${a.method} ${a.path}`);
      return 0;
    } catch (e) {
      if (e instanceof SignInError) {
        io.err(e.message);
        return 1;
      }
      throw e;
    } finally {
      await r.close();
    }
  }
  if (cmd === "run") return canvasRun(args.slice(1), io);
  if (cmd === "status") return canvasStatus(io);
  io.err("usage: ops-pc canvas login | probe | run [--print] | status");
  return 2;
}

/** Throws SignInError naming the page when the reader landed on a sign-in page. */
export async function checkSignedIn(page: ReadOnlyPage, canvasUrl: string): Promise<void> {
  if (isSignInPage(page.url(), canvasUrl, await page.hasSignInForm())) {
    const u = new URL(page.url());
    throw new SignInError(`sign-in page at ${u.origin}${u.pathname}: Canvas is signed out; run ops-pc canvas login`);
  }
}

/** A course id from what the dashboard loaded: dashboard cards, else the GraphQL enrollments. Never guessed. */
export function firstCourseId(json: CollectedJson[]): string {
  const cards = json.find((j) => j.path.startsWith("/api/v1/dashboard/dashboard_cards"))?.body;
  if (Array.isArray(cards) && cards.length > 0) return String((cards[0] as { id?: unknown }).id ?? "");
  for (const j of json) {
    const enr = (j.body as { data?: { legacyNode?: { enrollments?: unknown } } } | null)?.data?.legacyNode?.enrollments;
    if (Array.isArray(enr)) {
      for (const e of enr) {
        const id = (e as { course?: { _id?: unknown } } | null)?.course?._id;
        if (typeof id === "string" && /^\d+$/.test(id)) return id;
      }
    }
  }
  return "";
}
