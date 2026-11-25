// Where local state lives: always outside the repo.
export type Env = Record<string, string | undefined>;

export interface Paths {
  /** Outbox database, run history, Chrome profile. */
  stateDir: string;
  /** Settings: hub url, device id, mailbox list, file-fallback secrets. */
  configDir: string;
  dbFile: string;
}

export function paths(env: Env = process.env): Paths {
  throw new Error("not implemented");
}
