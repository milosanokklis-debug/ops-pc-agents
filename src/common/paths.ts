// Where local state lives: always outside the repo.
import { existsSync, lstatSync, renameSync, symlinkSync } from "node:fs";
import { join } from "node:path";

export type Env = Record<string, string | undefined>;

export interface Paths {
  /** Outbox database, run history, Chrome profile. */
  stateDir: string;
  /** Settings: hub url, device id, mailbox list, file-fallback secrets. */
  configDir: string;
  dbFile: string;
}

const APP = "ops-qol-agents";
const LEGACY_APP = "ops-pc-agents";

function xdgBases(env: Env): string[] {
  const home = env.HOME || env.USERPROFILE || ".";
  return [env.XDG_DATA_HOME || join(home, ".local", "share"), env.XDG_CONFIG_HOME || join(home, ".config")];
}

export function paths(env: Env = process.env): Paths {
  let stateDir: string;
  let configDir: string;
  if (env.OPS_PC_HOME) {
    stateDir = join(env.OPS_PC_HOME, "state");
    configDir = join(env.OPS_PC_HOME, "config");
  } else {
    const [data, config] = xdgBases(env);
    stateDir = join(data, APP);
    configDir = join(config, APP);
  }
  return { stateDir, configDir, dbFile: join(stateDir, "state.db") };
}

/** Moves the pre-rename ops-pc-agents data and config dirs to ops-qol-agents, leaving a symlink at
 * each old path. Never deletes; when both dirs exist it moves nothing. Returns what it did, one line each. */
export function migrateLegacy(env: Env = process.env): string[] {
  if (env.OPS_PC_HOME) return [];
  const notes: string[] = [];
  for (const base of xdgBases(env)) {
    const old = join(base, LEGACY_APP);
    const dir = join(base, APP);
    const st = lstatSync(old, { throwIfNoEntry: false });
    if (!st || st.isSymbolicLink()) continue;
    if (existsSync(dir)) {
      notes.push(`warning: both ${old} and ${dir} exist; using ${dir} and leaving ${old} as it is`);
      continue;
    }
    try {
      renameSync(old, dir);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT" && existsSync(dir)) continue;
      throw new Error(`could not move ${old} to ${dir}: ${(e as Error).message}`);
    }
    try {
      symlinkSync(dir, old);
      notes.push(`moved ${old} to ${dir} (${old} is now a symlink)`);
    } catch (e) {
      notes.push(`warning: moved ${old} to ${dir}, but could not leave a symlink at the old path: ${(e as Error).message}`);
    }
  }
  return notes;
}
