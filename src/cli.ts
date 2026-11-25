// ops-pc command line. Commands are added per agent folder (canvas/, email/) and common/.
const USAGE = `usage: ops-pc <agent> <command>
  device init|set <id>|show
  canvas login|probe|run [--print]|status
  email setup-client|login <label>|run [--print]|status`;

export async function main(argv: string[]): Promise<number> {
  if (argv.length === 0 || argv[0] === "help" || argv[0] === "--help") {
    console.log(USAGE);
    return 0;
  }
  console.error(USAGE);
  return 2;
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
