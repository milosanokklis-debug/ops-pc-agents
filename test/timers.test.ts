import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { main } from "../src/cli.ts";
import { testEnv, captureIo } from "./helpers/env.ts";

const REPO = resolve(import.meta.dirname, "..");
const run = async (env: Record<string, string | undefined>, ...args: string[]) => {
  const io = captureIo(env);
  const rc = await main(["timers", ...args], io);
  return { rc, out: io.lines.join("\n"), err: io.errors.join("\n") };
};

/** Splits `--print` output into units by its `# <file>` header lines. */
function units(out: string): Map<string, string> {
  const m = new Map<string, string>();
  let name = "";
  for (const line of out.split("\n")) {
    const h = /^# (ops-pc-[\w.-]+\.(?:service|timer))$/.exec(line);
    if (h) {
      name = h[1];
      m.set(name, "");
    } else if (name) m.set(name, m.get(name) + line + "\n");
  }
  return m;
}

test("AC-3.1 timers install --print shows the owner's schedule, oneshot services and no tunnel dependency", async () => {
  const t = testEnv();
  const r = await run(t.env, "install", "--print");
  assert.equal(r.rc, 0, r.err);
  const u = units(r.out);
  for (const n of ["canvas", "email", "scholarships"]) {
    assert.ok(u.has(`ops-pc-${n}.service`), `ops-pc-${n}.service missing`);
    assert.ok(u.has(`ops-pc-${n}.timer`), `ops-pc-${n}.timer missing`);
    const svc = u.get(`ops-pc-${n}.service`)!;
    assert.match(svc, /Type=oneshot/);
    assert.ok(svc.includes(`ExecStart=${join(REPO, "bin", "ops-pc")} ${n} run`), svc);
    assert.match(u.get(`ops-pc-${n}.timer`)!, /Persistent=true/);
    assert.match(u.get(`ops-pc-${n}.timer`)!, /WantedBy=timers.target/);
  }
  assert.match(u.get("ops-pc-canvas.timer")!, /^OnCalendar=\*-\*-\* 05:30:00$/m);
  const email = u.get("ops-pc-email.timer")!.match(/^OnCalendar=.*$/gm) ?? [];
  assert.deepEqual(email, ["OnCalendar=*-*-* 06:00:00", "OnCalendar=*-*-* 12:00:00"]);
  assert.match(u.get("ops-pc-scholarships.timer")!, /^OnCalendar=Mon \*-\*-\* 07:00:00$/m);
  assert.doesNotMatch(r.out, /cloudflared/i);
  assert.ok(!existsSync(join(t.env.HOME!, ".config", "systemd")), "--print wrote units");
});

test("AC-3.1 OPS_PC_TZ pins the timer zone", async () => {
  const t = testEnv();
  const u = units((await run({ ...t.env, OPS_PC_TZ: "America/New_York" }, "install", "--print")).out);
  assert.match(u.get("ops-pc-canvas.timer")!, /^OnCalendar=\*-\*-\* 05:30:00 America\/New_York$/m);
});

test("AC-3.2 timers install writes the units and enables each timer with systemctl --user", async () => {
  const t = testEnv();
  const bin = join(t.root, "sysbin");
  mkdirSync(bin);
  const log = join(t.root, "systemctl.log");
  writeFileSync(join(bin, "systemctl"), `#!/usr/bin/env bash\necho "$*" >> ${log}\n`);
  chmodSync(join(bin, "systemctl"), 0o755);
  const env = { ...t.env, PATH: `${bin}:${t.env.PATH}` };
  const r = await run(env, "install");
  assert.equal(r.rc, 0, r.err);
  const dir = join(t.env.HOME!, ".config", "systemd", "user");
  for (const n of ["canvas", "email", "scholarships"]) {
    assert.ok(existsSync(join(dir, `ops-pc-${n}.service`)));
    assert.ok(existsSync(join(dir, `ops-pc-${n}.timer`)));
  }
  const calls = readFileSync(log, "utf8").trim().split("\n");
  assert.equal(calls[0], "--user daemon-reload");
  assert.deepEqual(calls.slice(1).sort(), [
    "--user enable --now ops-pc-canvas.timer",
    "--user enable --now ops-pc-email.timer",
    "--user enable --now ops-pc-scholarships.timer",
  ]);
  assert.match(r.out, /enable-linger/);
});
