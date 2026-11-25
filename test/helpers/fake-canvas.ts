// A fake Canvas site on 127.0.0.1. Pages load their data with their own fetch() calls, the way Canvas does,
// and also try writes (POST/PUT/DELETE) and a service worker, so tests can see the reader blocks them.
// All data is made up.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

export interface FakeCanvasData {
  cards: unknown[];
  /** assignment_groups responses by course id */
  groups: Record<string, unknown[]>;
  /** students/submissions responses by course id; when set, the assignment list loads them too. */
  submissions?: Record<string, unknown[]>;
}

export interface FakeCanvas {
  url: string;
  /** Every request the server saw: "METHOD /path?query". */
  requests: string[];
  /** "signed-in" | "login" (redirect to /login/canvas) | "off-host" (redirect to an SSO host) */
  mode: "signed-in" | "login" | "off-host";
  /** How "/" loads its courses: GET dashboard_cards (default) or a GraphQL GetUserCourseStatistics query. */
  dashboard: "cards" | "graphql";
  /** Cookie headers seen on GET /whoami. */
  cookies: string[];
  /** GraphQL requests that reached the server: "[other-origin ]METHOD /path[?query] <operationNames|unparseable>". */
  graphql: string[];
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

// One request per AC-5.8 case. Names starting with Ok must reach the server; Bad ones must not.
const GRAPHQL_CALLS = `
  const gql = (body, url = "/api/graphql", headers = { "content-type": "application/json" }) =>
    fetch(url, { method: "POST", headers, body: typeof body === "string" ? body : JSON.stringify(body) }).catch(() => {});
  gql({ operationName: "OkSingle", query: "query OkSingle { allCourses { _id name } }" });
  gql([{ operationName: "OkBatchA", query: "query OkBatchA { a }" }, { operationName: "OkBatchB", query: "fragment F on X { y } query OkBatchB { b { ...F } }" }]);
  gql({ operationName: "OkShorthand", query: '# mutation\\n{ search(q: "mutation { x }") { id } }' });
  gql({ operationName: "BadMutation", query: "mutation BadMutation { del }" });
  gql({ operationName: "BadSub", query: "subscription BadSub { s }" });
  gql({ operationName: "BadMixed", query: "query BadMixed { a } mutation Hidden { b }" });
  gql([{ operationName: "BadBatchQ", query: "query BadBatchQ { a }" }, { operationName: "BadBatchM", query: "mutation BadBatchM { b }" }]);
  gql({ operationName: "BadNoText", extensions: { persistedQuery: { version: 1, sha256Hash: "abc" } } });
  gql("not json {");
  gql({ operationName: "BadPath", query: "query BadPath { a }" }, "/api/graphql2");
  gql({ operationName: "BadOrigin", query: "query BadOrigin { a }" }, location.origin.replace("127.0.0.1", "localhost") + "/api/graphql", { "content-type": "text/plain" });
  fetch("/api/graphql?operationName=BadGet&query=" + encodeURIComponent("mutation BadGet { b }")).catch(() => {});
  gql({ operationName: "BadUrlQuery", query: "query BadUrlQuery { a }" }, "/api/graphql?query=" + encodeURIComponent("mutation { x }"), { "content-type": "text/plain" });
  gql({ operationName: "BadUrlQueryJson", query: "query BadUrlQueryJson { a }" }, "/api/graphql?query=" + encodeURIComponent("mutation { x }"));
  gql({ operationName: "BadPlain", query: "query BadPlain { a }" }, "/api/graphql", { "content-type": "text/plain" });
  gql({ operationName: "BadExtraKey", query: "query BadExtraKey { a }", _json: [{ query: "mutation { x }" }] });
  fetch("/api/graphql?query=" + encodeURIComponent("query { a }") + "&query=" + encodeURIComponent("mutation BadRepeat { x }")).catch(() => {});
  fetch("/api/graphql/?operationName=BadSlash&query=" + encodeURIComponent("mutation BadSlash { x }")).catch(() => {});
  fetch("/api/graphql.json?operationName=BadDotJson&query=" + encodeURIComponent("mutation BadDotJson { x }")).catch(() => {});`;

const page = (script: string) =>
  `<!doctype html><html><head><title>Fake Canvas</title></head><body><div id=app>loading</div><script>${script}</script></body></html>`;

export async function startFakeCanvas(data: FakeCanvasData = { cards: [], groups: {} }): Promise<FakeCanvas> {
  const fc: FakeCanvas = { url: "", requests: [], mode: "signed-in", dashboard: "cards", cookies: [], graphql: [], data, close: async () => {} };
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
    if (p.startsWith("/api/graphql") || p === "/api/v1/graphql") {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const other = !String(req.headers.host ?? "").startsWith("127.0.0.1") ? "other-origin " : "";
        let names = "unparseable";
        try {
          const raw = req.method === "GET" ? { operationName: url.searchParams.get("operationName") } : JSON.parse(Buffer.concat(chunks).toString("utf8"));
          names = (Array.isArray(raw) ? raw : [raw]).map((o: { operationName?: unknown }) => String(o?.operationName ?? "-")).join(",");
        } catch {}
        fc.graphql.push(`${other}${req.method} ${p}${req.method === "GET" ? "" : url.search} ${names}`);
        res.writeHead(200, { "content-type": "application/json; charset=utf-8", "access-control-allow-origin": "*" });
        const stats = names === "GetUserCourseStatistics"
          ? { data: { legacyNode: { _id: "1", enrollments: fc.data.cards.map((c) => { const k = c as { id: string; shortName: string }; return { course: { _id: k.id, name: k.shortName } }; }) } } }
          : { data: { allCourses: [{ _id: "101", name: "Course A" }] } };
        res.end(JSON.stringify(stats));
      });
      return;
    }
    if (p === "/graphql-page") return html(page(GRAPHQL_CALLS));
    if (req.method !== "GET" && req.method !== "HEAD") { res.writeHead(200); return res.end("written"); }
    if (p === "/" && fc.dashboard === "graphql") return html(page(`fetch("/api/graphql", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ operationName: "GetUserCourseStatistics", query: "query GetUserCourseStatistics { legacyNode { _id } }" }) }).then(r => r.text());`));
    if (p === "/") return html(page(`fetch("/api/v1/dashboard/dashboard_cards").then(r => r.text()).then(() => { document.getElementById("app").textContent = "ok"; });${WRITES}`));
    if (p === "/api/v1/dashboard/dashboard_cards") return json(fc.data.cards);
    let m = /^\/courses\/(\d+)\/assignments$/.exec(p);
    if (m) return html(page(`fetch("/api/v1/courses/${m[1]}/assignment_groups?include[]=assignments&include[]=submission").then(r => r.text());${fc.data.submissions ? `fetch("/api/v1/courses/${m[1]}/students/submissions?per_page=50").then(r => r.text());` : ""}${WRITES}`));
    m = /^\/api\/v1\/courses\/(\d+)\/students\/submissions$/.exec(p);
    if (m) return json(fc.data.submissions?.[m[1]] ?? []);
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
