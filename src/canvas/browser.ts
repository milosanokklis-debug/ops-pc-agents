// Drives Chrome read-only. The reader's page handle can only open pages and read what they loaded:
// no click/fill/type/submit. Every non-GET request the page makes is aborted and logged.
export interface CollectedJson {
  method: string;
  /** pathname + search */
  path: string;
  status: number;
  body: unknown;
}

export interface AbortedRequest {
  method: string;
  path: string;
}

export interface ReadOnlyPage {
  /** Opens a page and waits until it has loaded its data. */
  goto(url: string): Promise<void>;
  url(): string;
  /** True when the page shows a sign-in form. */
  hasSignInForm(): Promise<boolean>;
  /** JSON the pages loaded from the Canvas origin, in order. */
  json(): CollectedJson[];
  aborted(): AbortedRequest[];
}

export interface ReaderOptions {
  profileDir: string;
  canvasUrl: string;
  /** "chrome" (default) or "chromium" (Playwright's bundled browser). */
  channel?: string;
  headless?: boolean;
}

export interface Reader {
  page: ReadOnlyPage;
  close(): Promise<void>;
}

export async function openReader(o: ReaderOptions): Promise<Reader> {
  throw new Error("not implemented");
}

/** Key names of a JSON value, never its values. */
export function shape(value: unknown, depth?: number): string {
  throw new Error("not implemented");
}
