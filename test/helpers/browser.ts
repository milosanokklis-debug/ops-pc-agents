// Which browser tests launch: real Chrome on the owner's PC, Playwright's Chromium in CI.
// OPS_PC_TEST_BROWSER=chrome|chromium overrides.
import type { LaunchOptions } from "playwright";

export function launchOptions(): LaunchOptions {
  const want = process.env.OPS_PC_TEST_BROWSER ?? (process.env.CI ? "chromium" : "chrome");
  return want === "chrome" ? { channel: "chrome", headless: true } : { headless: true };
}

/** The reader's channel for this test run (OPS_PC_BROWSER_CHANNEL). */
export function readerChannel(): string {
  return (process.env.OPS_PC_TEST_BROWSER ?? (process.env.CI ? "chromium" : "chrome")) === "chrome" ? "chrome" : "chromium";
}
