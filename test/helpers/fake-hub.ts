// A fake ops-hub: verifies device signatures like the real hub and records upserts by source and source_id.
// v2: every verified request is logged in `requests`; `route` answers any other path (proposals, progress, quick...).
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { canonicalString, verifySignature, type TaskInput } from "@ops-hub/client";

export interface FakeHub {
  url: string;
  /** Every accepted upsert body, in order. */
  calls: TaskInput[];
  /** Tasks by `${source}|${source_id}`, like the hub's unique index. */
  tasks: Map<string, TaskInput>;
  /** Requests refused for a bad signature. */
  refused: number;
  /** Return a status to force for a request (e.g. 500, 422), or null to answer normally. */
  respond: (body: TaskInput) => number | null;
  /** Every request that passed the signature check: method, full path with query, parsed body or null.
   * Person calls (/v1, with a CF-Access-Client-Id header instead of a signature) are logged with person: true. */
  requests: { method: string; path: string; body: unknown; person?: boolean }[];
  /** Answers a non-upsert request: return [status, body], or null for 404. */
  route: (method: string, path: string, body: unknown) => [number, unknown] | null;
  close(): Promise<void>;
}

export async function startFakeHub(device: { id: string; publicKey: string }): Promise<FakeHub> {
  const hub: FakeHub = {
    url: "",
    calls: [],
    tasks: new Map(),
    refused: 0,
    respond: () => null,
    requests: [],
    route: () => null,
    close: async () => {},
  };
  const server: Server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = Buffer.concat(chunks).toString("utf8");
    const send = (status: number, obj: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(obj));
    };
    // Person routes sit behind Cloudflare Access: a service token's headers stand in for it here.
    if ((req.url ?? "").startsWith("/v1/")) {
      if (!req.headers["cf-access-client-id"] || !req.headers["cf-access-client-secret"]) {
        hub.refused++;
        return send(403, { error: "forbidden", detail: "no access token" });
      }
      const parsed = body ? JSON.parse(body) : null;
      hub.requests.push({ method: req.method ?? "", path: req.url ?? "", body: parsed, person: true });
      const r = hub.route(req.method ?? "", req.url ?? "", parsed);
      return r ? send(r[0], r[1]) : send(404, { error: "not_found", detail: req.url });
    }
    const ts = String(req.headers["x-timestamp"] ?? "");
    const msg = await canonicalString(req.method ?? "", req.url ?? "", ts, body);
    const ok =
      req.headers["x-device-id"] === device.id &&
      Math.abs(Date.now() / 1000 - Number(ts)) <= 60 &&
      (await verifySignature(device.publicKey, String(req.headers["x-signature"] ?? ""), msg));
    if (!ok) {
      hub.refused++;
      return send(401, { error: "unauthorized", detail: "bad proof" });
    }
    hub.requests.push({ method: req.method ?? "", path: req.url ?? "", body: body ? JSON.parse(body) : null });
    if (req.method !== "POST" || req.url !== "/d/v1/tasks/upsert") {
      const r = hub.route(req.method ?? "", req.url ?? "", body ? JSON.parse(body) : null);
      if (!r) return send(404, { error: "not_found", detail: req.url });
      if (r[0] === 204) {
        res.writeHead(204);
        return res.end();
      }
      return send(r[0], r[1]);
    }
    const t = JSON.parse(body) as TaskInput;
    const forced = hub.respond(t);
    if (forced) return send(forced, { error: "forced", detail: String(forced) });
    hub.calls.push(t);
    hub.tasks.set(`${t.source}|${t.source_id}`, t);
    send(200, { id: `task-${hub.tasks.size}`, ...t });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  hub.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  hub.close = () => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); });
  return hub;
}
