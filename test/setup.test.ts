import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { dirname, join, resolve } from "node:path";
import { main } from "../src/cli.ts";
import { loadPrivateKey, setDevice } from "../src/common/device.ts";
import { testEnv, captureIo, type TestEnv } from "./helpers/env.ts";

const REPO = resolve(import.meta.dirname, "..");
const servers: Server[] = [];
after(() => Promise.allSettled(servers.map((s) => new Promise((r) => s.close(r)))));

interface User {
  t: TestEnv;
  env: Record<string, string | undefined>;
  bin: string;
  state: string;
  /** Every systemctl and loginctl call, as "systemctl <args>" / "loginctl <args>". */
  calls(): string[];
}

/** A user with a temp HOME, a fake secret-tool, and fake systemctl/loginctl that keep their state under that HOME. */
function user(name: string): User {
  const t = testEnv();
  t.env.OPS_PC_ACCESS_TEAM = "team-test"; // the concierge.env template takes the team from here
  const bin = join(t.root, "sysbin");
  const st = join(t.root, "systemd-state");
  mkdirSync(bin);
  mkdirSync(st);
  const log = join(t.root, "sys.log");
  writeFileSync(
    join(bin, "systemctl"),
    `#!/usr/bin/env bash
echo "systemctl $*" >> ${log}
[ "$1" = --user ] || exit 3
case "$2" in
  is-enabled) if [ -e "${st}/$3" ]; then echo enabled; exit 0; else echo disabled; exit 1; fi ;;
  enable) for u in "\${@:3}"; do [ "$u" = --now ] || : > "${st}/$u"; done ;;
esac
exit 0
`,
  );
  writeFileSync(
    join(bin, "loginctl"),
    `#!/usr/bin/env bash
echo "loginctl $*" >> ${log}
case "$1" in
  show-user) if [ -e "${st}/linger" ]; then echo yes; else echo no; fi ;;
  enable-linger) [ -e "${st}/fail-linger" ] && { echo "Access denied" >&2; exit 1; }; : > "${st}/linger" ;;
esac
exit 0
`,
  );
  chmodSync(join(bin, "systemctl"), 0o755);
  chmodSync(join(bin, "loginctl"), 0o755);
  const env = { ...t.env, USER: name, PATH: `${bin}:${t.env.PATH}` };
  return { t, env, bin, state: st, calls: () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean) : []) };
}

async function setup(u: User, ...args: string[]) {
  const io = captureIo(u.env);
  const rc = await main(["setup", ...args], io);
  return { rc, out: io.lines.join("\n"), err: io.errors.join("\n") };
}

/** Whether 127.0.0.1:<port> can be bound right now. */
async function free(port: number): Promise<boolean> {
  const s = createServer();
  return new Promise((r) => {
    s.once("error", () => r(false));
    s.listen(port, "127.0.0.1", () => s.close(() => r(true)));
  });
}

const config = (u: User) => JSON.parse(readFileSync(join(u.env.OPS_PC_HOME!, "config", "config.json"), "utf8"));
const unitDir = (u: User) => join(u.env.HOME!, ".config", "systemd", "user");

/** Every file under a directory with its content and mtime. */
function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!existsSync(dir)) return out;
  const walk = (d: string) => {
    for (const n of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, n.name);
      if (n.isDirectory()) walk(p);
      else out[p] = `${statSync(p).mtimeMs} ${readFileSync(p, "utf8")}`;
    }
  };
  walk(dir);
  return out;
}

test("AC-3.1 two users get their own config, key, units, port and hostname", async () => {
  const a = user("alice");
  const b = user("bob");
  const ra = await setup(a, "--lane", "personal");
  assert.equal(ra.rc, 0, ra.out + ra.err);
  const rb = await setup(b, "--user-only", "--lane", "work");
  assert.equal(rb.rc, 0, rb.out + rb.err);

  const ca = config(a);
  const cb = config(b);
  assert.equal(ca.lane, "personal");
  assert.equal(cb.lane, "work");
  assert.equal(ca.concierge_port, 8788);
  assert.equal(ca.concierge_host, "concierge.example.com");
  // The next free port from 8789 (8789 itself unless something on this host holds it).
  assert.ok(Number.isInteger(cb.concierge_port) && cb.concierge_port >= 8789, String(cb.concierge_port));
  if (await free(8789)) assert.equal(cb.concierge_port, 8789);
  assert.equal(cb.concierge_host, "concierge-bob.example.com");
  assert.match(ra.out, /\b8788\b/);
  assert.match(rb.out, new RegExp(`\\b${cb.concierge_port}\\b`));
  assert.match(rb.out, /concierge-bob\.example\.com/);

  const ka = loadPrivateKey(a.env);
  const kb = loadPrivateKey(b.env);
  assert.ok(ka && kb);
  assert.notEqual(ka, kb);
  assert.ok(!ra.out.includes(ka) && !rb.out.includes(kb), "a private key was printed");

  for (const u of [a, b]) {
    assert.ok(existsSync(join(unitDir(u), "ops-pc-canvas.timer")));
    assert.ok(existsSync(join(unitDir(u), "ops-pc-concierge.service")));
  }
  assert.match(rb.out, /ops-qol-agents:bob@/);
  assert.match(ra.out, /ops-qol-agents:alice@/);
});

test("AC-3.2 a second user skips a port that is already bound and prints the one it took", async () => {
  const s = createServer();
  servers.push(s);
  await new Promise<void>((r, j) => {
    s.once("error", j);
    s.listen(8789, "127.0.0.1", () => r());
  });
  const b = user("bob");
  const r = await setup(b, "--user-only", "--lane", "work");
  assert.equal(r.rc, 0, r.out + r.err);
  const port = config(b).concierge_port;
  let expect = 8790;
  while (!(await free(expect))) expect++;
  assert.equal(port, expect);
  assert.match(r.out, new RegExp(`concierge port ${port}\\b`));
});

test("AC-3.3 running setup again changes nothing", async () => {
  const a = user("alice");
  assert.equal((await setup(a, "--lane", "personal")).rc, 0);
  const before = { ...snapshot(a.env.HOME!), ...snapshot(a.env.OPS_PC_HOME!) };
  const calls = a.calls().length;
  const secretCalls = a.t.secretCalls().filter((c) => c.startsWith("store")).length;
  const r = await setup(a, "--lane", "personal");
  assert.equal(r.rc, 0, r.out + r.err);
  assert.match(r.out, /\b0 changes\b/);
  assert.deepEqual({ ...snapshot(a.env.HOME!), ...snapshot(a.env.OPS_PC_HOME!) }, before);
  const again = a.calls().slice(calls);
  assert.ok(!again.some((c) => /\b(enable|daemon-reload|restart|start|enable-linger)\b/.test(c)), again.join("\n"));
  assert.equal(a.t.secretCalls().filter((c) => c.startsWith("store")).length, secretCalls, "the key was stored again");
});

test("AC-3.4 --dry-run writes nothing and changes nothing in systemd", async () => {
  const a = user("alice");
  const r = await setup(a, "--lane", "personal", "--dry-run");
  assert.equal(r.rc, 0, r.out + r.err);
  assert.match(r.out, /dry run/);
  assert.deepEqual(snapshot(a.env.HOME!), {});
  assert.deepEqual(snapshot(a.env.OPS_PC_HOME!), {});
  assert.ok(!a.calls().some((c) => /\b(enable|daemon-reload|restart|start|enable-linger)\b/.test(c)), a.calls().join("\n"));
  assert.equal(loadPrivateKey(a.env), null);
});

test("AC-3.4 install.sh runs the same setup (dry run through the wrapper)", () => {
  const a = user("alice");
  const r = spawnSync("bash", [join(REPO, "install.sh"), "--lane", "personal", "--dry-run"], {
    env: { ...a.env, PATH: `${dirname(process.execPath)}:${a.env.PATH}` } as NodeJS.ProcessEnv,
    encoding: "utf8",
  });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /setup: dry run/);
  assert.deepEqual(snapshot(a.env.OPS_PC_HOME!), {});
  const help = spawnSync("bash", [join(REPO, "install.sh"), "--help"], { encoding: "utf8" });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /--user-only/);
});

test("AC-3.5 a registered device keeps its lane: another --lane is refused", async () => {
  const a = user("alice");
  assert.equal((await setup(a, "--lane", "personal")).rc, 0);
  setDevice(a.env, "dev-a");
  const before = snapshot(a.env.OPS_PC_HOME!);
  const r = await setup(a, "--lane", "work");
  assert.equal(r.rc, 2, r.out + r.err);
  assert.match(r.out + r.err, /new lane needs a new device/);
  assert.deepEqual(snapshot(a.env.OPS_PC_HOME!), before);
  const bad = await setup(a, "--lane", "home");
  assert.equal(bad.rc, 2);
  const none = await setup(a);
  assert.equal(none.rc, 2);
});

test("AC-3.6 owner steps: registration, the dashboard route for a second user, the concierge env", async () => {
  const a = user("alice");
  const b = user("bob");
  const ra = await setup(a, "--lane", "personal");
  const rb = await setup(b, "--user-only", "--lane", "work");
  const port = config(b).concierge_port;
  const next = (out: string) => out.split("\n").filter((l) => /\bnext: /.test(l));

  const nb = next(rb.out).join("\n");
  assert.match(nb, /register/i);
  assert.match(nb, /ops-qol-agents:bob@\S+/);
  assert.match(nb, /lane work/);
  assert.match(nb, /public key [A-Za-z0-9+/=]{40,}/);
  assert.match(nb, /ops-pc device set/);
  assert.match(nb, /my-pc-tunnel/);
  assert.ok(nb.includes(`concierge-bob.example.com → http://localhost:${port}`), nb);
  assert.match(nb, /OPS_PC_CONCIERGE_AUD/);

  const na = next(ra.out).join("\n");
  assert.match(na, /register/i);
  assert.doesNotMatch(na, /Routes/);
  assert.match(ra.out, /concierge\.example\.com → http:\/\/localhost:8788/);

  // Registered and the concierge env filled in: no owner step left for alice but linger-free ones.
  setDevice(a.env, "dev-a");
  const envFile = join(a.env.OPS_PC_HOME!, "config", "concierge.env");
  assert.ok(existsSync(envFile), "setup did not create concierge.env");
  assert.equal(statSync(envFile).mode & 0o777, 0o600);
  writeFileSync(envFile, readFileSync(envFile, "utf8").replace(/^OPS_PC_CONCIERGE_AUD=.*$/m, "OPS_PC_CONCIERGE_AUD=aud-test"));
  const again = await setup(a, "--lane", "personal");
  assert.equal(again.rc, 0, again.out);
  assert.deepEqual(next(again.out), []);
  assert.ok(a.calls().some((c) => c === "systemctl --user enable --now ops-pc-concierge.service"), a.calls().join("\n"));
});

test("AC-3.7 each user's feed timers are written under that user's HOME and enabled with systemctl --user", async () => {
  const a = user("alice");
  const b = user("bob");
  assert.equal((await setup(a, "--lane", "personal")).rc, 0);
  assert.equal((await setup(b, "--user-only", "--lane", "work")).rc, 0);
  for (const u of [a, b]) {
    const canvas = readFileSync(join(unitDir(u), "ops-pc-canvas.timer"), "utf8");
    assert.match(canvas, /^OnCalendar=\*-\*-\* 05:30:00$/m);
    const email = readFileSync(join(unitDir(u), "ops-pc-email.timer"), "utf8").match(/^OnCalendar=.*$/gm);
    assert.deepEqual(email, ["OnCalendar=*-*-* 06:00:00", "OnCalendar=*-*-* 12:00:00"]);
    const calls = u.calls();
    for (const n of ["canvas", "email", "scholarships"]) {
      assert.ok(calls.includes(`systemctl --user enable --now ops-pc-${n}.timer`), calls.join("\n"));
    }
    assert.ok(calls.some((c) => c.startsWith("loginctl enable-linger ")), calls.join("\n"));
  }
  assert.ok(a.calls().includes("loginctl enable-linger alice"));
  assert.ok(b.calls().includes("loginctl enable-linger bob"));
});

test("AC-3.6 the concierge env step names both settings: OPS_PC_ACCESS_TEAM and OPS_PC_CONCIERGE_AUD", async () => {
  const b = user("bob");
  const r = await setup(b, "--user-only", "--lane", "work");
  const line = r.out.split("\n").find((l) => /next: .*concierge\.env/.test(l)) ?? "";
  assert.match(line, /OPS_PC_ACCESS_TEAM/);
  assert.match(line, /OPS_PC_CONCIERGE_AUD/);
});

test("AC-3.6 a hand-written concierge unit is left alone and named as an owner step", async () => {
  const a = user("alice");
  mkdirSync(unitDir(a), { recursive: true });
  const unit = join(unitDir(a), "ops-pc-concierge.service");
  writeFileSync(unit, "[Service]\nEnvironment=OPS_PC_CONCIERGE_AUD=by-hand\n");
  const r = await setup(a, "--lane", "personal");
  assert.equal(r.rc, 0, r.out);
  assert.equal(readFileSync(unit, "utf8"), "[Service]\nEnvironment=OPS_PC_CONCIERGE_AUD=by-hand\n");
  assert.match(r.out, /next: .*written by hand/);
});

test("AC-3.7 linger that needs a password becomes a sudo next: line, not a failure", async () => {
  const a = user("alice");
  writeFileSync(join(a.state, "fail-linger"), "");
  const r = await setup(a, "--lane", "personal");
  assert.equal(r.rc, 0, r.out);
  assert.match(r.out, /next: sudo loginctl enable-linger alice/);
  assert.doesNotMatch(r.out, /failed/);
  const again = await setup(a, "--lane", "personal");
  assert.match(again.out, /\b0 changes\b/, again.out);
});

test("AC-3.4 a missing systemctl stops a full setup with rc 1 before it writes anything", async () => {
  const a = user("alice");
  rmSync(join(a.bin, "systemctl"));
  const r = await setup(a, "--lane", "personal");
  assert.equal(r.rc, 1, r.out);
  assert.match(r.out, /next: install systemctl/);
  assert.deepEqual(snapshot(a.env.HOME!), {});
  assert.deepEqual(snapshot(a.env.OPS_PC_HOME!), {});
});

test("AC-3.1 a bad --port or an unknown flag exits 2", async () => {
  const a = user("alice");
  assert.equal((await setup(a, "--lane", "personal", "--port", "99999")).rc, 2);
  assert.equal((await setup(a, "--lane", "personal", "--frobnicate")).rc, 2);
  assert.deepEqual(snapshot(a.env.OPS_PC_HOME!), {});
});

test("AC-3.1 a full setup warns when 127.0.0.1:8788 is already in use (another user's concierge?)", async () => {
  const s = createServer();
  servers.push(s);
  const bound = await new Promise<boolean>((r) => {
    s.once("error", () => r(false));
    s.listen(8788, "127.0.0.1", () => r(true));
  });
  const a = user("alice");
  const r = await setup(a, "--lane", "personal");
  assert.equal(r.rc, 0, r.out);
  assert.match(r.out, /8788 is in use.*--user-only/);
  if (bound) await new Promise((r2) => s.close(r2));
});

test("AC-3.6 an edited concierge.env restarts a running concierge on the next setup", async () => {
  const a = user("alice");
  assert.equal((await setup(a, "--lane", "personal")).rc, 0);
  const envFile = join(a.env.OPS_PC_HOME!, "config", "concierge.env");
  writeFileSync(envFile, readFileSync(envFile, "utf8").replace(/^OPS_PC_CONCIERGE_AUD=.*$/m, "OPS_PC_CONCIERGE_AUD=aud-1"));
  assert.equal((await setup(a, "--lane", "personal")).rc, 0);
  assert.ok(a.calls().includes("systemctl --user enable --now ops-pc-concierge.service"));
  const n = a.calls().length;
  assert.match((await setup(a, "--lane", "personal")).out, /\b0 changes\b/);
  writeFileSync(envFile, readFileSync(envFile, "utf8").replace(/^OPS_PC_CONCIERGE_AUD=.*$/m, "OPS_PC_CONCIERGE_AUD=aud-2"));
  assert.equal((await setup(a, "--lane", "personal")).rc, 0);
  assert.ok(a.calls().slice(n).includes("systemctl --user try-restart ops-pc-concierge.service"), a.calls().slice(n).join("\n"));
});

test("OPS_PC_DOMAIN sets the concierge hostname of a new setup; a bad value falls back to example.com", async () => {
  const a = user("alice");
  a.env.OPS_PC_DOMAIN = "zone.test";
  await setup(a, "--lane", "personal", "--dry-run");
  const r = await setup(a, "--lane", "personal");
  assert.match(r.out, /hostname concierge\.zone\.test/);
  const b = user("bob");
  b.env.OPS_PC_DOMAIN = "bad domain!";
  assert.match((await setup(b, "--lane", "personal")).out, /hostname concierge\.example\.com/);
});
