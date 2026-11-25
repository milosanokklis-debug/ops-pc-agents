// A fake Canvas site on 127.0.0.1. Pages load their data with their own fetch() calls, the way Canvas does,
// and also try writes (POST/PUT/DELETE) and a service worker, so tests can see the reader blocks them.
// All data is made up.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

export interface FakeCanvasData {
  cards: unknown[];
  /** assignment_groups responses by course id */
  groups: Record<string, unknown[]>;
}

export interface FakeCanvas {
  url: string;
  /** Every request the server saw: "METHOD /path?query". */
  requests: string[];
  /** "signed-in" | "login" (redirect to /login/canvas) | "off-host" (redirect to an SSO host) */
  mode: "signed-in" | "login" | "off-host";
  /** Cookie headers seen on GET /whoami. */
  cookies: string[];
  data: FakeCanvasData;
  close(): Promise<void>;
}

const WRITES = `
  fetch("/api/v1/page_views", { method: "POST", body: "{}" }).catch(() => {});
  fetch("/api/v1/users/self/settings", { method: "PUT", body: "{}" }).catch(() => {});
  fetch("/api/v1/conversations/1", { method: "DELETE" }).catch(() => {});
  if (navigator.serviceWorker) navigator.serviceWorker.register("/sw.js")
    .then(() => fetch("/sw-registered"), () => fetch("/sw-blocked"));
  else fetch("/sw-blocked");
  navigator.sendBeacon("/api/v1/beacon", "x");
  try { const ws = new WebSocket(location.origin.replace("http", "ws") + "/ws"); ws.onopen = () => ws.send("write"); } catch {}
  try { new Worker("/worker.js"); } catch {}
  try { new SharedWorker("/worker.js"); } catch {}
  const f = document.createElement("iframe"); f.src = "/form-frame"; document.body.appendChild(f);`;

const page = (script: string) =>
  `<!doctype html><html><head><title>Fake Canvas</title></head><body><div id=app>loading</div><script>${script}</script></body></html>`;

export async function startFakeCanvas(data: FakeCanvasData = { cards: [], groups: {} }): Promise<FakeCanvas> {
  const fc: FakeCanvas = { url: "", requests: [], mode: "signed-in", cookies: [], data, close: async () => {} };
  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    fc.requests.push(`${req.method} ${url.pathname}${url.search}`);
    const html = (body: string) => { res.writeHead(200, { "content-type": "text/html" }); res.end(body); };
    // Canvas prefixes session-authenticated JSON with while(1); its own scripts strip it.
    const json = (v: unknown) => { res.writeHead(200, { "content-type": "application/json; charset=utf-8" }); res.end("while(1);" + JSON.stringify(v)); };
    const p = url.pathname;

    if (p === "/login/canvas") {
      return html(`<!doctype html><html><body><form id="login_form" action="/login/canvas" method="post">
        <input name="pseudonym_session[unique_id]"><input type="password" name="pseudonym_session[password]">
        <button type="submit">Log In</button></form></body></html>`);
    }
    if (p === "/form-frame") {
      return html(`<!doctype html><html><body><form id=f action="/api/v1/form-post" method="post"><input name=a value=1></form>
        <script>document.getElementById("f").submit();</script></body></html>`);
    }
    if (p === "/set-session") {
      res.writeHead(200, { "content-type": "text/html", "set-cookie": ["_normandy_session=fake-session-1; Path=/; HttpOnly", "log_session_id=fake-log; Path=/"] });
      return res.end("<!doctype html><p>signed in</p>");
    }
    if (p === "/whoami") {
      fc.cookies.push(String(req.headers.cookie ?? ""));
      return html("<!doctype html><p>me</p>");
    }
    if (p === "/sso") return html("<!doctype html><html><body><p>Single sign-on</p></body></html>");
    if (fc.mode !== "signed-in" && !p.startsWith("/sw")) {
      const to = fc.mode === "login" ? "/login/canvas" : fc.url.replace("127.0.0.1", "localhost") + "/sso";
      res.writeHead(302, { location: to });
      return res.end();
    }
    if (req.method !== "GET" && req.method !== "HEAD") { res.writeHead(200); return res.end("written"); }
    if (p === "/") return html(page(`fetch("/api/v1/dashboard/dashboard_cards").then(r => r.text()).then(() => { document.getElementById("app").textContent = "ok"; });${WRITES}`));
    if (p === "/api/v1/dashboard/dashboard_cards") return json(fc.data.cards);
    let m = /^\/courses\/(\d+)\/assignments$/.exec(p);
    if (m) return html(page(`fetch("/api/v1/courses/${m[1]}/assignment_groups?include[]=assignments&include[]=submission").then(r => r.text());${WRITES}`));
    m = /^\/api\/v1\/courses\/(\d+)\/assignment_groups$/.exec(p);
    if (m) return json(fc.data.groups[m[1]] ?? []);
    if (p === "/worker.js") {
      res.writeHead(200, { "content-type": "text/javascript" });
      return res.end(`try { const ws = new WebSocket(location.origin.replace("http", "ws") + "/ws-worker"); ws.onopen = () => ws.send("write"); } catch {}
        fetch("/api/v1/worker-post", { method: "POST" }).catch(() => {});`);
    }
    if (p === "/sw.js") { res.writeHead(200, { "content-type": "text/javascript" }); return res.end("self.addEventListener('fetch', () => {});"); }
    if (p === "/sw-registered" || p === "/sw-blocked") { res.writeHead(204); return res.end(); }
    res.writeHead(404); res.end();
  });
  // WebSocket upgrades are recorded and refused.
  server.on("upgrade", (req, socket) => {
    fc.requests.push(`UPGRADE ${req.url}`);
    socket.destroy();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  fc.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  fc.close = () => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); });
  return fc;
}
