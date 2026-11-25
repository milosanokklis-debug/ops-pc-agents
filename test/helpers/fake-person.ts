// The hub's person routes (/v1, behind Cloudflare Access) for tests: a service token's two headers stand in for
// Access. Requests are logged into the fake hub's `requests` with person: true and answered by its `route`.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { FakeHub } from "./fake-hub.ts";

export async function startFakePerson(hub: FakeHub): Promise<{ url: string; close(): Promise<void> }> {
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString("utf8");
    const send = (status: number, obj: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(obj));
    };
    if (!(req.url ?? "").startsWith("/v1/") || !req.headers["cf-access-client-id"] || !req.headers["cf-access-client-secret"]) {
      hub.refused++;
      return send(403, { error: "forbidden", detail: "no access token" });
    }
    const body = raw ? JSON.parse(raw) : null;
    hub.requests.push({ method: req.method ?? "", path: req.url ?? "", body, person: true } as FakeHub["requests"][number] & { person: true });
    const r = hub.route(req.method ?? "", req.url ?? "", body);
    return r ? send(r[0], r[1]) : send(404, { error: "not_found", detail: req.url });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }),
  };
}
