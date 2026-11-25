// `ops-pc concierge ask [--conversation <id>] <text>`: one concierge turn from the command line.
import type { Io } from "../common/io.ts";
import { answer } from "./core.ts";

const USAGE = "usage: ops-pc concierge ask [--conversation <id>] <text>";

export async function conciergeCommand(args: string[], io: Io): Promise<number> {
  const [cmd, ...rest] = args;
  if (cmd === "ask") {
    let conversation = "cli";
    const i = rest.indexOf("--conversation");
    if (i >= 0) {
      if (i + 1 >= rest.length) {
        io.err(USAGE);
        return 2;
      }
      conversation = rest[i + 1];
      rest.splice(i, 2);
    }
    const text = rest.join(" ").trim();
    if (!text) {
      io.err(USAGE);
      return 2;
    }
    const r = await answer(io.env, conversation, text, io.fetch);
    io.out(r.reply);
    return 0;
  }
  io.err(USAGE);
  return 2;
}
