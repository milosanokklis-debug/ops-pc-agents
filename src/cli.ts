// ops-pc command line. Commands are added per agent folder (canvas/, email/) and common/.
import { processIo, type Io } from "./common/io.ts";

const USAGE = `usage: ops-pc <agent> <command>
  device init [--force] | set <id> [--url <hub url>] | show
  canvas login | probe | run [--print] | status
  email setup-client | login <label> | run [--print] | status`;

export async function main(argv: string[], io: Io = processIo()): Promise<number> {
  if (argv.length === 0 || argv[0] === "help" || argv[0] === "--help") {
    io.out(USAGE);
    return 0;
  }
  io.err(USAGE);
  return 2;
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
