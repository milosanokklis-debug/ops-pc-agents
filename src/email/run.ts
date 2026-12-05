// `email run [--print]` and `email status`: per mailbox, threads since the cursor, one model call, Tasks for the
// kept threads. A Task goes out on first sight only (re-upserting would reopen tasks the owner closed).
// Mail text (subject, sender, snippet) never reaches status, the run record or an error.
import type { TaskInput } from "@ops-hub/client";
import type { Io } from "../common/io.ts";
import { paths, type Env } from "../common/paths.ts";
import { openStore, type Store } from "../common/store.ts";
import { sendFeedHealth } from "../common/report.ts";
import { deliver } from "../common/deliver.ts";
import { deliverSends } from "../common/sends.ts";
import { accessToken, SignInAgainError, TokenError } from "./oauth.ts";
import { gmailClient, GmailError, type GmailThread } from "./gmail.ts";
import { classify, ClassifyError, type Verdict } from "./classify.ts";
import { listMailboxes, type Mailbox } from "./mailboxes.ts";

const AGENT = "email";
const DAY_S = 86_400;
/** The cursor is set this far before the run started, so mail Gmail indexes late is not missed. */
const OVERLAP_S = 60;
/** Replies are looked for this long after a task is created; older open tasks stay open and are not fetched. */
const REPLY_WINDOW_MS = 30 * 86_400_000;

/** Mail text printed to a terminal: no control characters (escape sequences). */
const printable = (s: string) => s.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ");

const cursorKey = (label: string) => `cursor:${label}`;
/** One calendar proposal per invite thread, ever: the send key is never queued twice. */
const proposalKey = (label: string, thread: string) => `proposal:${label}:${thread}`;

/** The proposal an invite becomes: add the event to the calendar, with a link back to the thread. */
export function toProposal(m: Mailbox, task: TaskInput, v: Verdict) {
  if (v.class !== "invite" || !v.event) return null;
  return {
    kind: "add" as const,
    title: task.title,
    detail: { start_at: v.event.start_at, end_at: v.event.end_at, source: "gmail", thread_id: task.source_id, mailbox: m.label, url: task.url },
  };
}
export const knownKey = (label: string, thread: string) => `known:${label}:${thread}`;

/** What a known thread keeps: its task, when it was created, and whether it is still open. */
export interface Known {
  created_at: string;
  open: boolean;
  task: TaskInput;
}

function lookbackDays(env: Env): number {
  const n = Number(env.OPS_PC_EMAIL_LOOKBACK_DAYS || 7);
  return Number.isFinite(n) && n > 0 ? n : 7;
}

export function threadUrl(m: Mailbox, threadId: string): string {
  return `https://mail.google.com/mail/?authuser=${encodeURIComponent(m.address)}#all/${threadId}`;
}

export function toTask(m: Mailbox, t: GmailThread, v: Verdict): TaskInput {
  const first = t.messages[0];
  const sender = (t.messages.find((x) => !x.sent) ?? first)?.from ?? "";
  return {
    source: "gmail",
    source_id: t.id,
    lane: "personal",
    kind: "email",
    title: first?.subject?.trim() || "(no subject)",
    url: threadUrl(m, t.id),
    due_at: v.due_at,
    estimate_min: null,
    status: "open",
    important: v.important,
    meta: { sender, mailbox: m.label, class: v.class, ...(v.class === "invite" ? { invite: true } : {}) },
  };
}

interface MailboxResult {
  seen: number;
  kept: { task: TaskInput; verdict: Verdict }[];
  /** Open tasks the owner has replied to since they were created, now with status done. */
  replied: TaskInput[];
}

/** Reads one mailbox. Writes nothing; the caller commits the result. */
async function readMailbox(m: Mailbox, store: Store, io: Io, since: number): Promise<MailboxResult> {
  const token = await accessToken(io.env, m.label, io.fetch);
  const gmail = gmailClient(io.env, token, io.fetch, m.label);
  const ids = await gmail.listThreads(`after:${since}`);
  const fresh = ids.filter((id) => store.getState(AGENT, knownKey(m.label, id)) === null);
  const threads: GmailThread[] = [];
  for (const id of fresh) {
    const t = await gmail.getThread(id);
    if (t) threads.push(t);
  }
  const verdicts = await classify(threads, io.env);
  // Reply detection: an open task whose thread has a message this mailbox sent after the task was created.
  const replied: TaskInput[] = [];
  for (const [, value] of store.listState(AGENT, knownKey(m.label, ""))) {
    const k = JSON.parse(value) as Known;
    if (!k.open || Date.now() - Date.parse(k.created_at) > REPLY_WINDOW_MS) continue;
    const t = await gmail.getThread(k.task.source_id);
    if (t?.messages.some((x) => x.sent && x.at > Date.parse(k.created_at))) replied.push({ ...k.task, status: "done" });
  }
  const kept = threads
    .map((t) => ({ t, v: verdicts.get(t.id)! }))
    .filter(({ v }) => v.class !== "ignore")
    .map(({ t, v }) => ({ task: toTask(m, t, v), verdict: v }));
  return { seen: ids.length, kept, replied };
}

/**
 * The error text for a failed mailbox. This repo's own errors carry fixed text (codes and names only); anything
 * else (a SyntaxError from a response, a TypeError) could quote mail, so only its kind is kept.
 */
function failure(e: unknown): string {
  const ours = e instanceof SignInAgainError || e instanceof TokenError || e instanceof ClassifyError || e instanceof GmailError || (e instanceof Error && e.constructor === Error);
  return ours ? (e as Error).message : `mailbox run failed (${(e as Error)?.name ?? "error"})`;
}

export async function emailRun(args: string[], io: Io): Promise<number> {
  const print = args.includes("--print");
  const mailboxes = listMailboxes(io.env);
  if (mailboxes.length === 0) {
    io.err("no mailboxes: sign one in with ops-pc email login <label>");
    return 1;
  }
  const store = openStore(paths(io.env).dbFile);
  // A mailbox succeeds when it was read and its delivery had no error (a delivery error counts as failed).
  const failedLabels: string[] = [];
  let seen = 0;
  try {
    for (const m of mailboxes) {
      const started = new Date();
      const startedS = Math.floor(started.getTime() / 1000);
      const cursor = Number(store.getState(AGENT, cursorKey(m.label)));
      const since = cursor > 0 ? cursor : startedS - Math.round(lookbackDays(io.env) * DAY_S);
      let r: MailboxResult;
      try {
        r = await readMailbox(m, store, io, since);
      } catch (e) {
        const error = failure(e);
        failedLabels.push(m.label);
        io.err(`${m.label}: ${error}`);
        if (!print) store.recordRun({ agent: AGENT, scope: m.label, started_at: started.toISOString(), finished_at: new Date().toISOString(), seen: 0, delivered: 0, error });
        continue;
      }
      if (print) {
        for (const { task, verdict } of r.kept) {
          io.out(`${m.label}  ${verdict.class.padEnd(10)} ${verdict.important ? "important    " : "not important"}  ${task.due_at ?? "no due date"}  ${printable(task.title)}  (${task.source_id})`);
        }
        for (const { task, verdict } of r.kept) {
          const p = toProposal(m, task, verdict);
          if (p) io.out(`${m.label}  proposal   add ${p.detail.start_at}  ${printable(p.title)}  (${task.source_id})`);
        }
        for (const task of r.replied) io.out(`${m.label}  replied    done           ${printable(task.title)}  (${task.source_id})`);
        io.out(`${m.label}: threads ${r.seen}, kept ${r.kept.length}, replied ${r.replied.length}`);
        continue;
      }
      const created = started.toISOString();
      for (const { task, verdict } of r.kept) {
        store.queue(AGENT, task);
        const p = toProposal(m, task, verdict);
        if (p && !store.getSend(proposalKey(m.label, task.source_id))) store.queueSend(AGENT, proposalKey(m.label, task.source_id), "POST", "/proposals", p);
        store.setState(AGENT, knownKey(m.label, task.source_id), JSON.stringify({ created_at: created, open: true, task } satisfies Known));
      }
      for (const task of r.replied) {
        // Queued once with status done; the thread is not checked again.
        store.queue(AGENT, task);
        const k = JSON.parse(store.getState(AGENT, knownKey(m.label, task.source_id))!) as Known;
        store.setState(AGENT, knownKey(m.label, task.source_id), JSON.stringify({ ...k, open: false, task } satisfies Known));
      }
      store.setState(AGENT, cursorKey(m.label), String(startedS - OVERLAP_S));
      // The tasks are in the outbox now; a delivery that throws leaves them for the next run.
      const d = await deliver(store, AGENT, io.env).catch(() => ({ delivered: 0, pending: store.pending(AGENT).length, error: "delivery failed" }));
      // Proposals go after the tasks; a refused or failed one stays queued for the next run.
      const ps = await deliverSends(store, AGENT, io.env).catch(() => ({ delivered: 0, pending: store.pendingSends(AGENT).length, error: "proposal delivery failed" }));
      if (ps.error && !d.error) d.error = `proposals: ${ps.error}`;
      // Hub error details can echo a task's fields: keep only the part before the first colon.
      const error = d.error ? `delivery stopped: ${d.error.split(":")[0]}` : null;
      store.recordRun({ agent: AGENT, scope: m.label, started_at: created, finished_at: new Date().toISOString(), seen: r.seen, delivered: d.delivered, error });
      seen += r.seen;
      io.out(`${m.label}: threads ${r.seen}, kept ${r.kept.length}, replied ${r.replied.length}; delivered ${d.delivered}, pending ${d.pending}`);
      if (error) {
        failedLabels.push(m.label);
        io.err(`${m.label}: ${error}; ${d.pending} pending for the next run`);
      }
    }
    const failed = failedLabels.length > 0 ? `${failedLabels.length} of ${mailboxes.length} mailboxes failed: ${failedLabels.join(", ")}` : null;
    if (failed) io.err(`email: ${failed}`);
    if (!print) await sendFeedHealth(store, AGENT, io.env, { error: failed, items: seen });
    // Partial success is a good run: the unit fails only when every mailbox failed.
    return failedLabels.length === mailboxes.length ? 1 : 0;
  } finally {
    store.close();
  }
}

export function emailStatus(io: Io): number {
  const store = openStore(paths(io.env).dbFile);
  try {
    const runs = store.lastRuns(AGENT);
    const pending = store.pending(AGENT);
    // Calendar proposals from invites; their hub errors can echo mail text, so only the count is shown.
    const proposals = store.pendingSends(AGENT).length;
    if (runs.length === 0) {
      io.out(`email: no runs yet; pending ${pending.length}; proposals pending ${proposals}`);
      return 0;
    }
    io.out(`email proposals pending ${proposals}`);
    for (const r of runs) {
      const mine = pending.filter((p) => p.body.meta?.mailbox === r.scope).length;
      io.out(`email ${r.scope}  last run ${r.finished_at}  seen ${r.seen}  delivered ${r.delivered}  pending ${mine}${r.error ? `  error: ${r.error}` : ""}`);
    }
    return 0;
  } finally {
    store.close();
  }
}
