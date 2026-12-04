import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { main } from "../src/cli.ts";
import { secretStore } from "../src/common/secrets.ts";
import { accessToken, googleSettings, DEFAULT_REDIRECT, SignInAgainError } from "../src/email/oauth.ts";
import { listMailboxes, mailboxesFile } from "../src/email/mailboxes.ts";
import { testEnv, captureIo, type Captured } from "./helpers/env.ts";
import {
  startFakeGoogle,
  freePort,
  CLIENT_ID,
  CLIENT_SECRET,
  REFRESH_TOKEN,
  REFRESHED_TOKEN,
  SENTINELS,
  type FakeGoogle,
  type FakeGoogleOptions,
} from "./helpers/fake-google.ts";

const GMAIL_READONLY = "https://www.googleapis.com/auth/gmail.readonly";
const CLIENT_INPUT = `${CLIENT_ID}\n${CLIENT_SECRET}\n`;

async function setup(opts: FakeGoogleOptions = {}) {
  const t = testEnv();
  const g = await startFakeGoogle(opts);
  const port = await freePort();
  const redirect = `http://127.0.0.1:${port}/oauth2callback`;
  const env: Record<string, string | undefined> = { ...t.env, ...g.env, OPS_PC_OAUTH_REDIRECT: redirect, OPS_PC_OAUTH_TIMEOUT_SEC: "5", OPS_PC_NO_BROWSER: "1" };
  return { t, g, env, port, redirect };
}

async function withClient(env: Record<string, string | undefined>) {
  const io = captureIo(env, { stdin: async () => CLIENT_INPUT });
  assert.equal(await main(["email", "setup-client"], io), 0, io.errors.join("\n"));
}

/** Waits for the printed auth URL, then plays the user: open it at fake Google and follow the redirect back. */
async function signInAsUser(io: Captured, g: FakeGoogle): Promise<Response> {
  let url: string | undefined;
  for (let i = 0; i < 300 && !url; i++) {
    url = io.lines.join("\n").match(new RegExp(`${g.url}/auth\\?\\S+`))?.[0];
    if (!url) await new Promise((r) => setTimeout(r, 10));
  }
  assert.ok(url, "no auth URL printed: " + io.lines.join("\n") + io.errors.join("\n"));
  const r = await fetch(url, { redirect: "manual" });
  assert.equal(r.status, 302);
  return fetch(r.headers.get("location")!, { redirect: "manual" });
}

function assertNoSentinels(io: Captured, extra: string[] = []) {
  const text = [...io.lines, ...io.errors, ...extra].join("\n");
  for (const s of SENTINELS) assert.ok(!text.includes(s), `printed a secret value (${s.slice(0, 12)}...)`);
}

test("AC-8.1 email setup-client stores id and secret under ops-qol-agents/google-client and prints neither", async () => {
  const t = testEnv();
  const io = captureIo(t.env, { stdin: async () => CLIENT_INPUT });
  assert.equal(await main(["email", "setup-client"], io), 0, io.errors.join("\n"));
  assert.ok(t.secretCalls().includes("store service ops-qol-agents account google-client"), t.secretCalls().join("\n"));
  const stored = JSON.parse(secretStore(t.env).get("google-client")!);
  assert.equal(stored.client_id, CLIENT_ID);
  assert.equal(stored.client_secret, CLIENT_SECRET);
  const text = [...io.lines, ...io.errors].join("\n");
  assert.ok(!text.includes(CLIENT_ID), "client id printed");
  assert.ok(!text.includes(CLIENT_SECRET), "client secret printed");
  assert.match(text, /google-client/);
});

test("AC-8.1 setup-client also takes Google's downloaded client JSON", async () => {
  const t = testEnv();
  const input = JSON.stringify({ web: { client_id: CLIENT_ID, client_secret: CLIENT_SECRET, redirect_uris: [DEFAULT_REDIRECT] } });
  const io = captureIo(t.env, { stdin: async () => input });
  assert.equal(await main(["email", "setup-client"], io), 0, io.errors.join("\n"));
  const stored = JSON.parse(secretStore(t.env).get("google-client")!);
  assert.deepEqual([stored.client_id, stored.client_secret], [CLIENT_ID, CLIENT_SECRET]);
  assert.ok(![...io.lines, ...io.errors].join("\n").includes(CLIENT_SECRET));
});

test("AC-8.1 setup-client with missing input stores nothing and does not echo what it got", async () => {
  for (const input of ["", "only-one-line\n", `${CLIENT_ID}\n\n`]) {
    const t = testEnv();
    const io = captureIo(t.env, { stdin: async () => input });
    assert.notEqual(await main(["email", "setup-client"], io), 0, `accepted ${JSON.stringify(input)}`);
    assert.equal(secretStore(t.env).get("google-client"), null);
    assert.ok(![...io.lines, ...io.errors].join("\n").includes(CLIENT_ID));
  }
});

test("AC-8.2 email login asks for openid, email and gmail.readonly offline with PKCE, stores the refresh token and the mailbox", async () => {
  const { t, g, env, redirect } = await setup();
  try {
    await withClient(env);
    const io = captureIo(env);
    const done = main(["email", "login", "school"], io);
    const cb = await signInAsUser(io, g);
    assert.equal(cb.status, 200);
    assert.equal(await done, 0, io.errors.join("\n"));

    assert.equal(g.authRequests.length, 1);
    const a = g.authRequests[0];
    assert.equal(a.get("client_id"), CLIENT_ID);
    assert.equal(a.get("response_type"), "code");
    assert.equal(a.get("redirect_uri"), redirect);
    assert.deepEqual(new Set(a.get("scope")!.split(" ")), new Set(["openid", "email", GMAIL_READONLY]));
    assert.equal(a.get("access_type"), "offline");
    assert.equal(a.get("prompt"), "consent");
    assert.equal(a.get("code_challenge_method"), "S256");
    assert.match(a.get("code_challenge")!, /^[A-Za-z0-9_-]{43}$/);
    assert.ok((a.get("state") ?? "").length >= 32, "state too short");
    assert.ok(!a.has("client_secret"), "client secret in the auth URL");

    assert.equal(g.tokenRequests.length, 1);
    const tr = g.tokenRequests[0];
    assert.equal(tr.get("grant_type"), "authorization_code");
    assert.equal(tr.get("redirect_uri"), redirect);
    const v = tr.get("code_verifier")!;
    assert.equal(createHash("sha256").update(v).digest("base64url"), a.get("code_challenge"));

    assert.equal(secretStore(env).get("gmail:school"), REFRESH_TOKEN);
    assert.ok(t.secretCalls().includes("store service ops-qol-agents account gmail:school"), t.secretCalls().join("\n"));
    assert.deepEqual(listMailboxes(env), [{ label: "school", address: "school@example.test" }]);
    const f = mailboxesFile(env);
    assert.ok(f.startsWith(env.OPS_PC_HOME!), `mailbox list not under OPS_PC_HOME: ${f}`);
    assert.equal(statSync(f).mode & 0o777, 0o600);
    assertNoSentinels(io, [await cb.text()]);
  } finally {
    await g.close();
  }
});

test("AC-8.2 a second login with the same label replaces it; another label adds a mailbox", async () => {
  const { g, env } = await setup();
  try {
    await withClient(env);
    for (const [label, email] of [["school", "school@example.test"], ["school", "school2@example.test"], ["personal", "personal@example.test"]]) {
      g.opts.email = email;
      const io = captureIo(env);
      const done = main(["email", "login", label], io);
      await signInAsUser(io, g);
      assert.equal(await done, 0, io.errors.join("\n"));
    }
    assert.deepEqual(listMailboxes(env), [
      { label: "school", address: "school2@example.test" },
      { label: "personal", address: "personal@example.test" },
    ]);
  } finally {
    await g.close();
  }
});

test("AC-8.2 a refused sign-in, a missing refresh token or a missing gmail.readonly grant stores nothing", async () => {
  const cases: [string, FakeGoogleOptions, number][] = [
    ["access_denied", { error: "access_denied" }, 0],
    ["no refresh token", { noRefresh: true }, 1],
    ["no gmail.readonly", { scope: "openid https://www.googleapis.com/auth/userinfo.email" }, 1],
  ];
  for (const [name, opts, tokenCalls] of cases) {
    const { g, env } = await setup(opts);
    try {
      await withClient(env);
      const io = captureIo(env);
      const done = main(["email", "login", "school"], io);
      const cb = await signInAsUser(io, g);
      assert.notEqual(await done, 0, `${name}: login succeeded`);
      assert.ok(cb.status >= 400, `${name}: callback answered ${cb.status}`);
      assert.equal(g.tokenRequests.length, tokenCalls, name);
      assert.equal(secretStore(env).get("gmail:school"), null, name);
      assert.deepEqual(listMailboxes(env), [], name);
      assertNoSentinels(io, [await cb.text()]);
    } finally {
      await g.close();
    }
  }
});

test("AC-8.2 login refuses a bad label or a missing client before opening anything", async () => {
  const { g, env } = await setup();
  try {
    const noClient = captureIo(env);
    assert.notEqual(await main(["email", "login", "school"], noClient), 0);
    assert.match(noClient.errors.join("\n"), /email setup-client/);
    await withClient(env);
    for (const label of ["", "../x", "a:b", "a b", "x".repeat(40)]) {
      const io = captureIo(env);
      assert.notEqual(await main(["email", "login", label], io), 0, `accepted label ${JSON.stringify(label)}`);
    }
    assert.equal(g.authRequests.length, 0);
    assert.deepEqual(listMailboxes(env), []);
  } finally {
    await g.close();
  }
});

test("AC-8.2 login gives up after the timeout and stores nothing", async () => {
  const { g, env, port } = await setup();
  try {
    await withClient(env);
    const io = captureIo({ ...env, OPS_PC_OAUTH_TIMEOUT_SEC: "1" });
    const t0 = Date.now();
    assert.notEqual(await main(["email", "login", "school"], io), 0);
    assert.ok(Date.now() - t0 < 4000, "did not time out");
    assert.match(io.errors.join("\n"), /timed out/);
    assert.equal(secretStore(env).get("gmail:school"), null);
    // The listener is closed afterwards.
    await assert.rejects(fetch(`http://127.0.0.1:${port}/oauth2callback`));
  } finally {
    await g.close();
  }
});

test("AC-8.3 a stored refresh token gets an access token at the token endpoint", async () => {
  const { g, env } = await setup();
  try {
    await withClient(env);
    const io = captureIo(env);
    const done = main(["email", "login", "school"], io);
    await signInAsUser(io, g);
    assert.equal(await done, 0, io.errors.join("\n"));
    assert.equal(await accessToken(env, "school", fetch), REFRESHED_TOKEN);
    const last = g.tokenRequests.at(-1)!;
    assert.equal(last.get("grant_type"), "refresh_token");
    assert.equal(last.get("refresh_token"), REFRESH_TOKEN);
    assert.equal(last.get("client_id"), CLIENT_ID);
  } finally {
    await g.close();
  }
});

test("AC-8.3 invalid_grant, or no token at all, says: sign in again: email login <label>", async () => {
  const { g, env } = await setup();
  try {
    await withClient(env);
    secretStore(env).set("gmail:school", REFRESH_TOKEN);
    g.revoked.add(REFRESH_TOKEN);
    const err = await accessToken(env, "school", fetch).then(
      () => assert.fail("no error"),
      (e: Error) => e,
    );
    assert.ok(err instanceof SignInAgainError);
    assert.equal(err.message, "sign in again: email login school");
    const none = await accessToken(env, "personal", fetch).then(
      () => assert.fail("no error"),
      (e: Error) => e,
    );
    assert.ok(none instanceof SignInAgainError);
    assert.equal(none.message, "sign in again: email login personal");
  } finally {
    await g.close();
  }
});

test("AC-8.3 other token endpoint errors name only the error code", async () => {
  const { g, env } = await setup();
  try {
    secretStore(env).set("google-client", JSON.stringify({ client_id: CLIENT_ID, client_secret: "wrong" }));
    secretStore(env).set("gmail:school", REFRESH_TOKEN);
    const err = await accessToken(env, "school", fetch).then(
      () => assert.fail("no error"),
      (e: Error) => e,
    );
    assert.ok(!(err instanceof SignInAgainError));
    assert.match(err.message, /invalid_client/);
    for (const s of SENTINELS) assert.ok(!err.message.includes(s));
  } finally {
    await g.close();
  }
});

test("AC-8.4 a callback with a wrong or missing state is refused, stores nothing, and the real callback still works", async () => {
  const { g, env, port } = await setup({ state: "not-the-state-we-sent-0123456789abcdef" });
  try {
    await withClient(env);
    const io = captureIo(env);
    const done = main(["email", "login", "school"], io);
    const bad = await signInAsUser(io, g);
    assert.equal(bad.status, 400);
    const missing = await fetch(`http://127.0.0.1:${port}/oauth2callback?code=x`);
    assert.equal(missing.status, 400);
    const wrongWithError = await fetch(`http://127.0.0.1:${port}/oauth2callback?error=access_denied&state=nope`);
    assert.equal(wrongWithError.status, 400);
    assert.equal(g.tokenRequests.length, 0);
    assert.equal(secretStore(env).get("gmail:school"), null);
    assert.deepEqual(listMailboxes(env), []);
    assert.ok(!existsSync(mailboxesFile(env)));
    // A stray callback does not end the sign-in: the browser's real one (right state) still completes it.
    g.opts.state = undefined;
    const good = await signInAsUser(io, g);
    assert.equal(good.status, 200);
    assert.equal(await done, 0, io.errors.join("\n"));
    assert.equal(g.tokenRequests.length, 1);
    await assert.rejects(fetch(`http://127.0.0.1:${port}/oauth2callback`), "listener still open after sign-in");
  } finally {
    await g.close();
  }
});

test("AC-8.4 a refused sign-in closes the listener", async () => {
  const { g, env, port } = await setup({ error: "access_denied" });
  try {
    await withClient(env);
    const io = captureIo(env);
    const done = main(["email", "login", "school"], io);
    await signInAsUser(io, g);
    assert.notEqual(await done, 0);
    await assert.rejects(fetch(`http://127.0.0.1:${port}/oauth2callback`));
  } finally {
    await g.close();
  }
});

test("AC-8.5 the redirect comes from config, default http://localhost:8740/oauth2callback", async () => {
  assert.equal(DEFAULT_REDIRECT, "http://localhost:8740/oauth2callback");
  const t = testEnv();
  assert.equal(googleSettings(t.env).redirectUri, "http://localhost:8740/oauth2callback");
  assert.equal(googleSettings({ ...t.env, OPS_PC_OAUTH_REDIRECT: "http://127.0.0.1:9999/cb" }).redirectUri, "http://127.0.0.1:9999/cb");
  for (const bad of ["https://localhost:8740/oauth2callback", "http://example.test:8740/cb", "http://localhost/cb", "not a url"]) {
    assert.throws(() => googleSettings({ ...t.env, OPS_PC_OAUTH_REDIRECT: bad }), /OPS_PC_OAUTH_REDIRECT/, bad);
  }
  // The code and client secret go to these endpoints: https only, plain http only on loopback (the fakes).
  for (const k of ["OPS_PC_GOOGLE_AUTH_URL", "OPS_PC_GOOGLE_TOKEN_URL"]) {
    assert.throws(() => googleSettings({ ...t.env, [k]: "http://example.test/x" }), new RegExp(k));
    assert.doesNotThrow(() => googleSettings({ ...t.env, [k]: "http://127.0.0.1:9/x" }));
  }
});

test("AC-8.5 the listener serves only the configured path", async () => {
  const { g, env, port } = await setup();
  try {
    await withClient(env);
    const io = captureIo(env);
    const done = main(["email", "login", "school"], io);
    let other: Response | undefined;
    for (let i = 0; i < 300 && !other; i++) {
      other = await fetch(`http://127.0.0.1:${port}/other?code=x&state=y`).catch(() => undefined);
      if (!other) await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(other?.status, 404);
    await signInAsUser(io, g);
    assert.equal(await done, 0, io.errors.join("\n"));
  } finally {
    await g.close();
  }
});
