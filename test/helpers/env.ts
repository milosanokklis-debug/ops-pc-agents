// A test environment: temp HOME and OPS_PC_HOME, the fake bin dir first on PATH.
import { join, resolve } from "node:path";
import { mkdirSync, readFileSync, existsSync } from "node:fs";
import { tempDir } from "./tmp.ts";
import type { Io } from "../../src/common/io.ts";

export const FAKE_BIN = resolve(import.meta.dirname, "bin");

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
  // Without the fake secret-tool, PATH holds only an empty dir, so no real secret-tool is found.
  const empty = join(root, "emptybin");
  mkdirSync(empty);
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
