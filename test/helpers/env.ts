// A test environment: temp HOME and OPS_PC_HOME, the fake bin dir first on PATH.
import { join, resolve } from "node:path";
import { mkdirSync, readFileSync, existsSync, symlinkSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tempDir } from "./tmp.ts";
import type { Io } from "../../src/common/io.ts";

export const FAKE_BIN = resolve(import.meta.dirname, "bin");
const BASE_TOOLS = ["bash", "env", "cat", "mkdir", "tr", "rm", "sleep"];
const which = (tool: string) => execFileSync("bash", ["-c", `command -v ${tool}`], { encoding: "utf8" }).trim();

export interface TestEnv {
  env: Record<string, string | undefined>;
  root: string;
  secretDir: string;
  /** Lines logged by the fake secret-tool. */
  secretCalls(): string[];
}

export function testEnv(opts: { secretTool?: boolean } = {}): TestEnv {
  const root = tempDir();
  const home = join(root, "home");
  mkdirSync(home);
  const secretDir = join(root, "secrets");
  // Without the fake secret-tool, PATH holds only the base tools, so no real secret-tool is found.
  // The fake tools need a shell and a few coreutils, linked one by one so /usr/bin itself is not on PATH.
  const empty = join(root, "basebin");
  mkdirSync(empty);
  for (const tool of BASE_TOOLS) symlinkSync(which(tool), join(empty, tool));
  const env = {
    HOME: home,
    OPS_PC_HOME: join(root, "ops"),
    FAKE_SECRET_DIR: secretDir,
    PATH: opts.secretTool === false ? empty : `${FAKE_BIN}:${empty}`,
  };
  return {
    env,
    root,
    secretDir,
    secretCalls: () => {
      const f = join(secretDir, "calls.log");
      return existsSync(f) ? readFileSync(f, "utf8").trim().split("\n") : [];
    },
  };
}

export interface Captured extends Io {
  lines: string[];
  errors: string[];
}

export function captureIo(env: Io["env"], extra: Partial<Io> = {}): Captured {
  const lines: string[] = [];
  const errors: string[] = [];
  return {
    env,
    out: (l) => lines.push(l),
    err: (l) => errors.push(l),
    stdin: async () => "",
    fetch: globalThis.fetch,
    lines,
    errors,
    ...extra,
  };
}
