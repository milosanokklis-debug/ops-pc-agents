// The concierge service: a loopback HTTP server that cloudflared exposes as concierge.<domain> behind Access.
//   POST /message   {conversation_id, text, message_id?, attachments?} -> {reply, attach?}
//                   (a repeated message_id returns the stored reply; attachments: files.ts, images carry base64 data)
//   POST /speak     {text, speech_engine?}               -> audio bytes (the speech adapter's engine); 503 speech_unavailable
//   POST /run/email {}                      -> {started: true}   (the website's "check email now")
// Every request needs a valid Access JWT (see access.ts) before anything else happens; it binds 127.0.0.1 only.
// Turns run one at a time, so two messages cannot race on a conversation's state.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { paths, type Env } from "../common/paths.ts";
import { readConfig } from "../common/device.ts";
import { join } from "node:path";
import { ModelError } from "../common/model.ts";
import { accessConfig, accessVerifier } from "./access.ts";
import { parseAttachments } from "./files.ts";
import { answerOnce, CONVERSATION_ID_HELP, MAX_TEXT, parseConversation, MESSAGE_ID, startEmailNow } from "./core.ts";
import { engineFromName, speak } from "../speech/speech.ts";
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";

export const DEFAULT_PORT = 8788;
const MAX_BODY = 64 * 1024;
/** /message only: up to 4 images of 5 MB as base64 (about 27 MB) plus the text. */
const MAX_MESSAGE_BODY = 28 * 1024 * 1024;
const MAX_SPEAK = 5000;
const SPEECH_PREFIX = "concierge-";

export interface Running {
  url: string;
  address: string;
  close(): Promise<void>;
}

class BadRequest extends Error {
  /** `log` is what the journal gets (scrubbed); the client only sees the message. */
  log: string;
  constructor(message: string, log: string = message) {
    super(message);
    this.log = log;
  }
}

async function readJson(req: IncomingMessage, max: number): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > max) throw new BadRequest("body too large");
    chunks.push(c as Buffer);
  }
  try {
    const v = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
    if (v && typeof v === "object" && !Array.isArray(v)) return v;
  } catch {
    // falls through
  }
  throw new BadRequest("body must be a JSON object");
}

/** One line, with long unbroken token-like runs (sk-..., base64, hex) replaced. */
function scrub(message: string): string {
  return message.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").replace(/[A-Za-z0-9_\-.=+]{24,}/g, "[removed]").slice(0, 300);
}

/** This user's concierge port: OPS_PC_CONCIERGE_PORT, else config.json concierge_port (set by setup), else 8788. */
export function conciergePort(env: Env): number {
  const [from, raw] = env.OPS_PC_CONCIERGE_PORT
    ? ["OPS_PC_CONCIERGE_PORT", env.OPS_PC_CONCIERGE_PORT]
    : ["config.json concierge_port", readConfig(env).concierge_port ?? DEFAULT_PORT];
  const port = typeof raw === "number" || (typeof raw === "string" && /^\d+$/.test(raw)) ? Number(raw) : NaN;
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`${from} must be a port number`);
  return port;
}

export async function startServer(env: Env, f: typeof fetch = fetch, port = conciergePort(env)): Promise<Running> {
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("the concierge port must be a port number");
  // Audio is removed after each reply; a crash can leave one behind, so clear the concierge's own files at startup
  // (the prefix keeps files that `ops-pc speech say` saved there).
  const speechDir = join(paths(env).stateDir, "speech");
  try {
    if (existsSync(speechDir)) for (const n of readdirSync(speechDir)) if (n.startsWith(SPEECH_PREFIX)) rmSync(join(speechDir, n), { force: true, recursive: true });
  } catch {
    // a sweep problem never stops the service from starting
  }
  const verify = accessVerifier(accessConfig(env), f);
  let queue: Promise<unknown> = Promise.resolve();
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const p = queue.then(fn, fn);
    queue = p.catch(() => {});
    return p;
  };

  // Speech has its own queue: slow audio never blocks chat, and two speak() calls never share a file name or the store.
  let speechQueue: Promise<unknown> = Promise.resolve();
  const speechSerial = <T>(fn: () => Promise<T>): Promise<T> => {
    const p = speechQueue.then(fn, fn);
    speechQueue = p.catch(() => {});
    return p;
  };

  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify(body));
    };
    let path = "";
    try {
      const token = req.headers["cf-access-jwt-assertion"];
      if (!(await verify(typeof token === "string" ? token : undefined))) return send(401, { error: "unauthorized" });
      path = (req.url ?? "").split("?")[0];
      if (req.method !== "POST" || (path !== "/message" && path !== "/run/email" && path !== "/speak")) return send(404, { error: "not_found" });
      const body = await readJson(req, path === "/message" ? MAX_MESSAGE_BODY : MAX_BODY);
      if (path === "/run/email") {
        return startEmailNow(env) ? send(200, { started: true }) : send(500, { error: "systemctl --user start failed" });
      }
      if (path === "/speak") {
        const t = body.text;
        if (typeof t !== "string" || !t.trim() || t.length > MAX_SPEAK) throw new BadRequest(`text must be 1 to ${MAX_SPEAK} characters`);
        // speech_engine (the website's setting) wins for this call; without it the PC's `ops-pc speech engine` setting.
        const asked = body.speech_engine === undefined ? undefined : engineFromName(body.speech_engine);
        if (asked === null) throw new BadRequest("speech_engine must be kokoro, elevenlabs or hosted");
        let audio: Buffer;
        try {
          // Speak, read and remove all inside the queue: the file never outlives its turn, so names cannot collide.
          audio = await speechSerial(async () => {
            const file = await speak(env, t, f, asked, SPEECH_PREFIX);
            try {
              return readFileSync(file);
            } finally {
              rmSync(file, { force: true }); // the spoken text is not kept on disk
            }
          });
        } catch (e) {
          process.stderr.write(`concierge: speak failed: ${(e as Error).message}\n`); // never the text
          return send(503, { error: "speech_unavailable" }); // the caller falls back to the browser's voice
        }
        res.writeHead(200, { "content-type": "audio/mpeg", "content-length": audio.length, "cache-control": "no-store" });
        return res.end(audio);
      }
      const { conversation_id: id, text, message_id: mid } = body;
      if (mid !== undefined && (typeof mid !== "string" || !MESSAGE_ID.test(mid))) throw new BadRequest("message_id must be 1 to 100 letters, digits, - or _");
      if (typeof id !== "string" || !parseConversation(id)) throw new BadRequest(CONVERSATION_ID_HELP, `${CONVERSATION_ID_HELP} (got ${typeof id === "string" ? scrub(id).slice(0, 80) : typeof id})`);
      if (typeof text !== "string" || !text.trim() || text.length > MAX_TEXT) throw new BadRequest(`text must be 1 to ${MAX_TEXT} characters`);
      const files = parseAttachments(body.attachments);
      if (!files.ok) throw new BadRequest(files.error);
      const r = await serial(() => answerOnce(env, id, mid as string | undefined, text, f, files.files));
      send(200, { reply: r.reply, ...(r.attach?.length ? { attach: r.attach } : {}) });
    } catch (e) {
      if (e instanceof BadRequest) {
        process.stderr.write(`concierge: rejected 400 ${path} ${scrub(e.log)}\n`); // never the text, token or headers
        return send(400, { error: "bad_request", detail: e.message });
      }
      if (e instanceof ModelError) {
        // The reason for journalctl; a ModelError holds no secrets, and anything token-like is stripped anyway.
        process.stderr.write(`concierge: model failed: ${scrub(e.message)}\n`);
        return send(502, { error: "model_failed" });
      }
      // The message only, never headers or the token.
      process.stderr.write(`concierge: ${(e as Error).message}\n`);
      send(500, { error: "internal" });
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve());
  });
  const a = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${a.port}`,
    address: a.address,
    close: () => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }),
  };
}
