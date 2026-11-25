import { test, after } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { openReader, shape, launchProfile, saveSession } from "../src/canvas/browser.ts";
import { readFileSync, statSync } from "node:fs";
import { isSignInPage } from "../src/canvas/signin.ts";
import { main } from "../src/cli.ts";
import { startFakeCanvas } from "./helpers/fake-canvas.ts";
import { readerChannel } from "./helpers/browser.ts";
import { tempDir } from "./helpers/tmp.ts";
import { testEnv, captureIo } from "./helpers/env.ts";

const DATA = {
  cards: [{ id: "101", shortName: "Course A", href: "/courses/101", assetString: "course_101" }],
  groups: { "101": [{ id: 1, name: "Homework", assignments: [{ id: 2001, name: "Worksheet 1", due_at: "2026-12-01T04:59:00Z", html_url: "/courses/101/assignments/2001", submission: { workflow_state: "unsubmitted" } }] }] },
};

const fc = await startFakeCanvas(DATA);
after(() => fc.close());

async function reader() {
  return openReader({ profileDir: join(tempDir(), "profile"), canvasUrl: fc.url, channel: readerChannel(), headless: true });
}

test("AC-5.1 POST, PUT and DELETE never reach the server, are logged as aborted, and GETs go through", async () => {
  fc.mode = "signed-in";
  fc.requests.length = 0;
  const r = await reader();
  await r.page.goto(fc.url + "/");
  await r.close();
  const writes = fc.requests.filter((x) => !x.startsWith("GET ") && !x.startsWith("HEAD "));
  assert.deepEqual(writes, [], "fetch writes, beacon, iframe form post and WebSocket must all be stopped");
  assert.ok(fc.requests.includes("GET /form-frame"), "the iframe loaded, so its form post was attempted");
  assert.ok(!fc.requests.some((x) => x.startsWith("UPGRADE")), "a WebSocket (page or worker) reached the server");
  assert.ok(fc.requests.includes("GET /api/v1/dashboard/dashboard_cards"), fc.requests.join("\n"));
  const aborted = new Set(r.page.aborted().map((a) => `${a.method} ${a.path}`));
  for (const a of ["DELETE /api/v1/conversations/1", "POST /api/v1/page_views", "PUT /api/v1/users/self/settings", "POST /api/v1/beacon", "POST /api/v1/form-post", "WEBSOCKET /ws"]) {
    assert.ok(aborted.has(a), `${a} not logged: ${[...aborted].join(", ")}`);
  }
  for (const a of aborted) assert.ok(!a.includes("?"), `query string logged: ${a}`);
});

test("AC-5.2 the page handle has no way to click, type or submit", async () => {
  const r = await reader();
  const p = r.page as unknown as Record<string, unknown>;
  for (const m of ["click", "fill", "type", "press", "check", "selectOption", "setInputFiles", "submit", "evaluate", "locator", "keyboard", "mouse"]) {
    assert.equal(p[m], undefined, m);
  }
  for (const v of Object.values(p)) {
    assert.ok(typeof v === "function", "the handle exposes a non-function property (maybe the raw page)");
  }
  await r.close();
});

test("AC-5.3 a redirect to /login or off the Canvas host is a sign-in page", async () => {
  for (const mode of ["login", "off-host"] as const) {
    fc.mode = mode;
    const r = await reader();
    await r.page.goto(fc.url + "/");
    const signIn = isSignInPage(r.page.url(), fc.url, await r.page.hasSignInForm());
    await r.close();
    assert.equal(signIn, true, mode);
  }
  fc.mode = "signed-in";
  const r = await reader();
  await r.page.goto(fc.url + "/");
  assert.equal(isSignInPage(r.page.url(), fc.url, await r.page.hasSignInForm()), false);
  await r.close();
});

test("AC-5.3 probe on a sign-in page exits 1 with an error naming the page", async () => {
  for (const [mode, where] of [["login", "/login/canvas"], ["off-host", "/sso"]] as const) {
    fc.mode = mode;
    const t = testEnv();
    const io = captureIo({ ...t.env, OPS_PC_CANVAS_URL: fc.url, OPS_PC_BROWSER_CHANNEL: readerChannel() });
    assert.equal(await main(["canvas", "probe"], io), 1, mode);
    const err = io.errors.join("\n");
    assert.match(err, /sign-in/);
    assert.ok(err.includes(where), err);
    assert.deepEqual(io.lines.filter((l) => l.startsWith("GET ")), [], "printed data from a sign-in page");
  }
  fc.mode = "signed-in";
});

test("AC-5.3 isSignInPage rules", () => {
  const c = "https://school.instructure.test";
  assert.equal(isSignInPage(c + "/", c, false), false);
  assert.equal(isSignInPage(c + "/courses/1/assignments", c, false), false);
  assert.equal(isSignInPage(c + "/login/canvas", c, false), true);
  assert.equal(isSignInPage(c + "/login/saml", c, false), true);
  assert.equal(isSignInPage("https://sso.school.test/idp", c, false), true);
  assert.equal(isSignInPage(c + "/", c, true), true);
});

test("AC-5.4 JSON the page loads itself is collected by path, while(1); stripped, and nothing extra is requested", async () => {
  fc.mode = "signed-in";
  fc.requests.length = 0;
  const r = await reader();
  await r.page.goto(fc.url + "/courses/101/assignments");
  await r.close();
  const got = r.page.json().find((j) => j.path.startsWith("/api/v1/courses/101/assignment_groups"));
  assert.ok(got, JSON.stringify(r.page.json().map((j) => j.path)));
  assert.deepEqual(got.body, DATA.groups["101"]);
  assert.equal(got.method, "GET");
  const api = fc.requests.filter((x) => x.includes("/api/v1/") && x.startsWith("GET"));
  assert.deepEqual(api, ["GET /api/v1/courses/101/assignment_groups?include[]=assignments&include[]=submission"]);
});

test("AC-5.5 probe prints methods, paths and key names, never values", async () => {
  fc.mode = "signed-in";
  const t = testEnv();
  const io = captureIo({ ...t.env, OPS_PC_CANVAS_URL: fc.url, OPS_PC_BROWSER_CHANNEL: readerChannel() });
  assert.equal(await main(["canvas", "probe"], io), 0, io.errors.join("\n"));
  const text = io.lines.join("\n");
  assert.match(text, /GET \/api\/v1\/dashboard\/dashboard_cards/);
  assert.match(text, /GET \/api\/v1\/courses\/101\/assignment_groups/);
  for (const key of ["shortName", "assignments", "html_url", "workflow_state"]) assert.ok(text.includes(key), key);
  for (const value of ["Course A", "Worksheet 1", "unsubmitted", "2026-12-01"]) assert.ok(!text.includes(value), value);
  assert.ok(!text.includes("?"), "query strings printed");
});

test("AC-5.5 probe ignores a course id that is not a number", async () => {
  fc.mode = "signed-in";
  const saved = fc.data.cards;
  fc.data.cards = [{ id: "../../users/self", shortName: "X" }];
  fc.requests.length = 0;
  const t = testEnv();
  const io = captureIo({ ...t.env, OPS_PC_CANVAS_URL: fc.url, OPS_PC_BROWSER_CHANNEL: readerChannel() });
  await main(["canvas", "probe"], io);
  fc.data.cards = saved;
  assert.deepEqual(fc.requests.filter((x) => x.includes("users/self")), []);
});

test("AC-5.5 shape keeps keys and drops values", () => {
  const s = shape([{ a: 1, b: { c: "secret" }, d: [{ e: "x" }] }]);
  for (const k of ["a", "b", "c", "d", "e"]) assert.ok(s.includes(k), k);
  assert.ok(!s.includes("secret") && !s.includes('"x"'), s);
  const byId = shape({ "12345": { a: 1 }, "67890": { a: 2 } });
  assert.ok(!byId.includes("12345"), "id-keyed map keys printed: " + byId);
  const byName = shape({ course_123: { a: 1 }, "Course A": 2, "3f2a9c1e-0b7d-4c1a-9e2f-1a2b3c4d5e6f": 3 });
  for (const k of ["course_123", "Course A", "3f2a9c1e"]) assert.ok(!byName.includes(k), "data-like key printed: " + byName);
  assert.ok(shape({ due_at: 1, html_url: 2 }).includes("html_url"));
});

test("AC-5.6 service workers are blocked", async () => {
  fc.mode = "signed-in";
  fc.requests.length = 0;
  const r = await reader();
  await r.page.goto(fc.url + "/");
  await r.close();
  assert.ok(fc.requests.includes("GET /sw-blocked"), fc.requests.join("\n"));
  assert.ok(!fc.requests.includes("GET /sw-registered"));
});

test("AC-5.7 cookies saved at sign-in reach the Canvas host on the reader's first page", async () => {
  fc.mode = "signed-in";
  fc.cookies.length = 0;
  const dir = tempDir();
  const sessionFile = join(dir, "state", "canvas-session.json");
  const login = await launchProfile({ profileDir: join(dir, "login-profile"), canvasUrl: fc.url, channel: readerChannel(), headless: true });
  const lp = await login.newPage();
  await lp.goto(fc.url + "/set-session");
  // a cookie for another host must not be saved
  await login.addCookies([{ name: "other", value: "x", domain: "example.test", path: "/" }]);
  await saveSession(login, fc.url, sessionFile);
  await login.close();

  assert.equal(statSync(sessionFile).mode & 0o777, 0o600);
  const saved = JSON.parse(readFileSync(sessionFile, "utf8")) as { name: string; domain: string }[];
  assert.deepEqual(saved.map((c) => c.name).sort(), ["_normandy_session", "log_session_id"]);
  assert.ok(saved.every((c) => c.domain === "127.0.0.1"), JSON.stringify(saved.map((c) => c.domain)));

  // a different, empty profile: only the saved session can sign it in
  const r = await openReader({ profileDir: join(dir, "reader-profile"), canvasUrl: fc.url, channel: readerChannel(), headless: true, sessionFile });
  await r.page.goto(fc.url + "/whoami");
  await r.close();
  assert.match(fc.cookies[0] ?? "", /_normandy_session=fake-session-1/);
  assert.match(fc.cookies[0] ?? "", /log_session_id=fake-log/);
});

test("AC-5.8 read-only GraphQL queries reach Canvas and are logged by name; every other GraphQL case is aborted", async () => {
  fc.mode = "signed-in";
  fc.graphql.length = 0;
  const r = await reader();
  await r.page.goto(fc.url + "/graphql-page");
  await r.close();
  assert.deepEqual([...fc.graphql].sort(), ["POST /api/graphql OkBatchA,OkBatchB", "POST /api/graphql OkShorthand", "POST /api/graphql OkSingle"]);
  assert.deepEqual([...r.page.graphqlOps()].sort(), ["OkBatchA", "OkBatchB", "OkSingle", "anonymous"]);
  const aborted = r.page.aborted().map((a) => `${a.method} ${a.path}`);
  assert.equal(aborted.filter((a) => a === "POST /api/graphql").length, 11, aborted.join("\n"));
  assert.ok(aborted.includes("POST /api/graphql2"), aborted.join("\n"));
  assert.equal(aborted.filter((a) => a === "GET /api/graphql").length, 2, aborted.join("\n"));
  assert.ok(aborted.includes("GET /api/graphql/") && aborted.includes("GET /api/graphql.json"), aborted.join("\n"));
  const logged = JSON.stringify([r.page.aborted(), r.page.graphqlOps()]);
  assert.ok(!/mutation|subscription|Bad|query /.test(logged), `query text or names of aborted ops logged: ${logged}`);
  const got = r.page.json().find((j) => j.path === "/api/graphql" && j.operations?.includes("OkSingle"));
  assert.ok(got, JSON.stringify(r.page.json().map((j) => [j.path, j.operations])));
  assert.equal(got.method, "POST");
  assert.deepEqual(got.body, { data: { allCourses: [{ _id: "101", name: "Course A" }] } });
});

test("AC-6.0 probe finds a course from the GraphQL dashboard and opens its assignment list", async () => {
  fc.mode = "signed-in";
  fc.dashboard = "graphql";
  fc.requests.length = 0;
  const t = testEnv();
  const io = captureIo({ ...t.env, OPS_PC_CANVAS_URL: fc.url, OPS_PC_BROWSER_CHANNEL: readerChannel() });
  const rc = await main(["canvas", "probe"], io);
  fc.dashboard = "cards";
  assert.equal(rc, 0, io.errors.join("\n"));
  assert.ok(fc.requests.includes("GET /courses/101/assignments"), fc.requests.join("\n"));
  assert.ok(io.lines.some((l) => l.startsWith("POST /api/graphql GetUserCourseStatistics")), io.lines.join("\n"));
});
