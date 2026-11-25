// Canvas settings: the school's Canvas address, the dedicated Chrome profile, which browser.
import { join } from "node:path";
import { paths, type Env } from "../common/paths.ts";

export const DEFAULT_CANVAS_URL = "https://champlain.instructure.com";

export function canvasSettings(env: Env) {
  return {
    canvasUrl: (env.OPS_PC_CANVAS_URL || DEFAULT_CANVAS_URL).replace(/\/+$/, ""),
    profileDir: env.OPS_PC_CANVAS_PROFILE || join(paths(env).stateDir, "chrome-canvas"),
    /** Canvas session cookies (Chrome drops session cookies on close). Mode 0600, outside the repo. */
    sessionFile: join(paths(env).stateDir, "canvas-session.json"),
    channel: env.OPS_PC_BROWSER_CHANNEL || "chrome",
    /** For due dates that carry no zone. */
    timeZone: env.OPS_PC_TZ || Intl.DateTimeFormat().resolvedOptions().timeZone,
  };
}
