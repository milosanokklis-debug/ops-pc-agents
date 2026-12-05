// `canvas run [--print]` and `canvas status`: read Canvas, map to Tasks, estimate, queue and deliver.
import type { TaskInput } from "@ops-hub/client";
import type { Io } from "../common/io.ts";
import { paths, type Env } from "../common/paths.ts";
import { openStore, type Store } from "../common/store.ts";
import { sendFeedHealth } from "../common/report.ts";
import { deliver } from "../common/deliver.ts";
import { runModel, ModelError } from "../common/model.ts";
import { openReader } from "./browser.ts";
import { checkCounts, mapCourse, parseCourses, ParseError } from "./parse.ts";
import { SignInError } from "./signin.ts";
import { canvasSettings } from "./settings.ts";
import { checkSignedIn } from "./cli.ts";
import { reportFailure, reportRecovered, reportSignedOut } from "./health.ts";

const AGENT = "canvas";

export interface ReadResult {
  tasks: TaskInput[];
  courses: number;
  assignments: number;
  unparsed: number;
}

/** Opens the dashboard and each course's assignment list; maps what the pages loaded. */
export async function readCanvas(env: Env): Promise<ReadResult> {
  const s = canvasSettings(env);
  const r = await openReader({ ...s, headless: true });
  try {
    await r.page.goto(s.canvasUrl + "/");
    await checkSignedIn(r.page, s.canvasUrl);
    const courses = parseCourses(r.page.json());
    const out: ReadResult = { tasks: [], courses: courses.length, assignments: 0, unparsed: 0 };
    for (const c of courses) {
      await r.page.goto(`${s.canvasUrl}/courses/${c.id}/assignments`);
      await checkSignedIn(r.page, s.canvasUrl);
      const m = mapCourse(c, r.page.json(), s.timeZone);
      out.tasks.push(...m.tasks);
      out.assignments += m.assignments;
      out.unparsed += m.unparsed;
    }
    checkCounts(out.courses, out.assignments);
    return out;
  } finally {
    await r.close();
  }
}

const ESTIMATE_SCHEMA = {
  type: "object",
  properties: {
    estimates: {
      type: "array",
      items: {
        type: "object",
        properties: { id: { type: "string" }, minutes: { type: ["integer", "null"] } },
        required: ["id", "minutes"],
      },
    },
  },
  required: ["estimates"],
};

/**
 * Fills estimate_min from the cache (store state, per source_id); asks the model once for the rest.
 * The model sees only each assignment's submission types and points. A failed call leaves new ones null.
 */
async function estimate(tasks: TaskInput[], store: Store, env: Env): Promise<void> {
  const missing: TaskInput[] = [];
  for (const t of tasks) {
    const cached = store.getState(AGENT, `estimate:${t.source_id}`);
    if (cached !== null) t.estimate_min = Number(cached);
    else missing.push(t);
  }
  if (missing.length === 0) return;
  const ids = new Set(missing.map((t) => t.source_id));
  const items = missing.map((t) => ({ id: t.source_id, submission_types: t.meta.submission_types, points: t.meta.points }));
  let got: Map<string, number | null>;
  try {
    got = await runModel(
      {
        feed: "canvas",
        prompt:
          "Estimate how many minutes a college student needs for each assignment, from its submission types and points only. " +
          "Use null when unsure. Reply with one entry per id.\n" + JSON.stringify(items),
        schema: ESTIMATE_SCHEMA,
        validate: (o) => {
          const list = (o as { estimates?: unknown }).estimates;
          if (!Array.isArray(list)) throw new Error("bad");
          const m = new Map<string, number | null>();
          for (const e of list) {
            const { id, minutes } = e as { id?: unknown; minutes?: unknown };
            if (typeof id !== "string" || !ids.has(id)) continue;
            if (minutes === null || (Number.isInteger(minutes) && (minutes as number) > 0 && (minutes as number) <= 24 * 60)) m.set(id, minutes as number | null);
          }
          return m;
        },
      },
      env,
    );
  } catch (e) {
    if (e instanceof ModelError) return;
    throw e;
  }
  for (const t of missing) {
    const m = got.get(t.source_id);
    if (typeof m === "number") {
      t.estimate_min = m;
      store.setState(AGENT, `estimate:${t.source_id}`, String(m));
    }
  }
}

export async function canvasRun(args: string[], io: Io): Promise<number> {
  const print = args.includes("--print");
  const started = new Date().toISOString();
  const store = print ? null : openStore(paths(io.env).dbFile);
  try {
    let read: ReadResult;
    try {
      read = await readCanvas(io.env);
    } catch (e) {
      if (e instanceof SignInError) {
        // A signed-out Canvas is a state, not a crash: exit 0 so the unit does not fail every day. The hub gets one
        // feed-health task per incident (fixed text, no page URL); `canvas status` shows the error. Only a failed
        // delivery of that task fails the run, so the next run retries it.
        const error = "Canvas is signed out; run ops-pc canvas login (owner action)";
        io.err(error);
        if (!store) return 0;
        reportSignedOut(store, "sign-in page: Canvas is signed out; run ops-pc canvas login");
        const d = await deliver(store, AGENT, io.env).catch(() => null);
        store.recordRun({ agent: AGENT, scope: AGENT, started_at: started, finished_at: new Date().toISOString(), seen: 0, delivered: d?.delivered ?? 0, error });
        await sendFeedHealth(store, AGENT, io.env, { error, items: 0 });
        return !d || d.error || d.pending > 0 ? 1 : 0;
      }
      const known = e instanceof ParseError;
      // Other errors (browser crash, timeout) may carry page text: only their kind is reported.
      const error = known ? (e as Error).message : `Canvas read failed (${(e as Error)?.name ?? "error"})`;
      io.err(error);
      if (store) {
        reportFailure(store, error);
        const d = await deliver(store, AGENT, io.env).catch(() => null);
        store.recordRun({ agent: AGENT, scope: AGENT, started_at: started, finished_at: new Date().toISOString(), seen: 0, delivered: d?.delivered ?? 0, error });
        await sendFeedHealth(store, AGENT, io.env, { error, items: 0 });
      }
      if (!known) throw e;
      return 1;
    }
    const counts = `courses ${read.courses}, assignments ${read.assignments}, tasks ${read.tasks.length}, unparsed ${read.unparsed}`;
    if (print) {
      // Estimates need the cache, which lives in the store: --print writes nothing, so it shows none.
      for (const t of read.tasks) io.out(`${t.status.padEnd(4)} ${t.due_at ?? "no due date"}  ${t.title}  (${t.source_id})`);
      io.out(counts);
      return 0;
    }
    await estimate(read.tasks, store!, io.env);
    for (const t of read.tasks) store!.queue(AGENT, t);
    reportRecovered(store!);
    const d = await deliver(store!, AGENT, io.env);
    store!.recordRun({ agent: AGENT, scope: AGENT, started_at: started, finished_at: new Date().toISOString(), seen: read.tasks.length, delivered: d.delivered, error: d.error });
    // Hub error details can echo a task's fields: keep only the part before the first colon.
    await sendFeedHealth(store!, AGENT, io.env, { error: d.error && `delivery stopped: ${d.error.split(":")[0]}`, items: read.tasks.length });
    io.out(`${counts}; delivered ${d.delivered}, pending ${d.pending}`);
    if (d.error) {
      io.err(`delivery stopped: ${d.error}; ${d.pending} pending for the next run`);
      return 1;
    }
    return 0;
  } finally {
    store?.close();
  }
}

export function canvasStatus(io: Io): number {
  const store = openStore(paths(io.env).dbFile);
  try {
    const runs = store.lastRuns(AGENT);
    if (runs.length === 0) {
      io.out(`canvas: no runs yet; pending ${store.pending(AGENT).length}`);
      return 0;
    }
    for (const r of runs) {
      io.out(`canvas  last run ${r.finished_at}  seen ${r.seen}  delivered ${r.delivered}  pending ${r.pending}${r.error ? `  error: ${r.error}` : ""}`);
    }
    return 0;
  } finally {
    store.close();
  }
}
