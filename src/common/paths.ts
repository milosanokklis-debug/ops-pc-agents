// Where local state lives: always outside the repo.
import { join } from "node:path";

export type Env = Record<string, string | undefined>;

export interface Paths {
  /** Outbox database, run history, Chrome profile. */
  stateDir: string;
  /** Settings: hub url, device id, mailbox list, file-fallback secrets. */
  configDir: string;
  dbFile: string;
}

const APP = "ops-pc-agents";

export function paths(env: Env = process.env): Paths {
  const home = env.HOME || env.USERPROFILE || ".";
  let stateDir: string;
  let configDir: string;
  if (env.OPS_PC_HOME) {
    stateDir = join(env.OPS_PC_HOME, "state");
    configDir = join(env.OPS_PC_HOME, "config");
  } else {
    stateDir = join(env.XDG_DATA_HOME || join(home, ".local", "share"), APP);
    configDir = join(env.XDG_CONFIG_HOME || join(home, ".config"), APP);
  }
  return { stateDir, configDir, dbFile: join(stateDir, "state.db") };
}
