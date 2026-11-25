import { test, after } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { openReader, shape } from "../src/canvas/browser.ts";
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
  assert.deepEqual(writes, []);
  assert.ok(fc.requests.includes("GET /api/v1/dashboard/dashboard_cards"), fc.requests.join("\n"));
  const aborted = r.page.aborted().map((a) => `${a.method} ${a.path}`).sort();
  assert.deepEqual(aborted, ["DELETE /api/v1/conversations/1", "POST /api/v1/page_views", "PUT /api/v1/users/self/settings"]);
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
});

test("AC-5.5 shape keeps keys and drops values", () => {
  const s = shape([{ a: 1, b: { c: "secret" }, d: [{ e: "x" }] }]);
  for (const k of ["a", "b", "c", "d", "e"]) assert.ok(s.includes(k), k);
  assert.ok(!s.includes("secret") && !s.includes('"x"'), s);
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
