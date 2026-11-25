// What a command gets from the outside world; tests pass their own.
import { spawnSync } from "node:child_process";
import type { Env } from "./paths.ts";

export interface Io {
  env: Env;
  out: (line: string) => void;
  err: (line: string) => void;
  /** Reads all of stdin (for secrets piped in). */
  stdin: () => Promise<string>;
  fetch: typeof fetch;
}

export function processIo(): Io {
  return {
    env: process.env,
    out: (l) => console.log(l),
    err: (l) => console.error(l),
    stdin: async () => {
      // A terminal does not echo what is typed (secrets are pasted here); piped input is read as is.
      const tty = process.stdin.isTTY;
      const echo = () => spawnSync("stty", ["echo"], { stdio: ["inherit", "ignore", "ignore"] });
      const onInt = () => {
        echo();
        process.exit(130);
      };
      if (tty) {
        spawnSync("stty", ["-echo"], { stdio: ["inherit", "ignore", "ignore"] });
        process.once("SIGINT", onInt);
      }
      try {
        const chunks: Buffer[] = [];
        for await (const c of process.stdin) chunks.push(c as Buffer);
        return Buffer.concat(chunks).toString("utf8");
      } finally {
        if (tty) {
          process.off("SIGINT", onInt);
          echo();
        }
      }
    },
    fetch: globalThis.fetch,
  };
}
