// `ops-pc canvas login|probe|run|status`
import type { Io } from "../common/io.ts";
import { launchProfile, openReader, shape, type ReadOnlyPage } from "./browser.ts";
import { isSignInPage, SignInError } from "./signin.ts";
import { canvasSettings } from "./settings.ts";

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
    await new Promise<void>((r) => ctx.on("close", () => r()));
    io.out("Closed. Check it with: ops-pc canvas probe");
    return 0;
  }
  if (cmd === "probe") {
    const r = await openReader({ ...s, headless: true });
    try {
      await r.page.goto(s.canvasUrl + "/");
      await checkSignedIn(r.page, s.canvasUrl);
      const cards = r.page.json().find((j) => j.path.startsWith("/api/v1/dashboard/dashboard_cards"))?.body;
      const first = Array.isArray(cards) ? String((cards[0] as { id?: unknown } | undefined)?.id ?? "") : "";
      if (/^\d+$/.test(first)) await r.page.goto(`${s.canvasUrl}/courses/${first}/assignments`);
      for (const j of r.page.json()) io.out(`${j.method} ${j.path.split("?")[0]} ${j.status} ${shape(j.body)}`);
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
