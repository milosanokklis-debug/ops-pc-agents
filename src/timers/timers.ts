// `ops-pc timers install [--print] | status`: systemd user timers so the feeds run unattended.
// Owner schedule (2026-11-25): Canvas 05:30, email 06:00 and 12:00, scholarship scout Mondays 07:00, local time.
// The feeds talk to the hub directly; nothing here depends on the Cloudflare tunnel.
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Io } from "../common/io.ts";
import type { Env } from "../common/paths.ts";

export const REPO = resolve(import.meta.dirname, "..", "..");
export const BIN = join(REPO, "bin", "ops-pc");

/** Each feed and its OnCalendar lines (systemd calendar syntax, local time unless OPS_PC_TZ is set). */
export const SCHEDULE: Record<string, string[]> = {
  canvas: ["*-*-* 05:30:00"],
  email: ["*-*-* 06:00:00", "*-*-* 12:00:00"],
  scholarships: ["Mon *-*-* 07:00:00"],
};

export interface Unit {
  name: string;
  text: string;
}

export function unitDir(env: Env): string {
  return join(env.XDG_CONFIG_HOME || join(env.HOME || ".", ".config"), "systemd", "user");
}

/** systemd reads % as a specifier: write it as %%. */
export const lit = (s: string) => s.replace(/%/g, "%%");

/** The [Service] lines every ops-pc unit shares: the checkout, the user's PATH at install time, and ExecStart. */
export function serviceLines(env: Env, command: string): string[] {
  return [
    `WorkingDirectory=${lit(REPO)}`,
    // The user's PATH at install time, so node, claude and secret-tool are found.
    ...(env.PATH ? [`Environment="PATH=${lit(env.PATH)}"`] : []),
    `ExecStart=${/\s/.test(BIN) ? `"${lit(BIN)}"` : lit(BIN)} ${command}`,
  ];
}

export function units(env: Env): Unit[] {
  const tz = env.OPS_PC_TZ ? ` ${env.OPS_PC_TZ}` : "";
  const out: Unit[] = [];
  for (const [feed, times] of Object.entries(SCHEDULE)) {
    out.push({
      name: `ops-pc-${feed}.service`,
      text: [
        "[Unit]",
        `Description=ops-pc ${feed} feed (one run)`,
        "",
        "[Service]",
        "Type=oneshot",
        ...serviceLines(env, `${feed} run`),
        "",
      ].join("\n"),
    });
    out.push({
      name: `ops-pc-${feed}.timer`,
      text: [
        "[Unit]",
        `Description=ops-pc ${feed} feed schedule`,
        "",
        "[Timer]",
        ...times.map((t) => `OnCalendar=${t}${tz}`),
        // A run missed while the PC was off happens at the next boot.
        "Persistent=true",
        "",
        "[Install]",
        "WantedBy=timers.target",
        "",
      ].join("\n"),
    });
  }
  return out;
}

export function systemctl(env: Env, args: string[]): { ok: boolean; out: string } {
  const r = spawnSync("systemctl", ["--user", ...args], { env: env as NodeJS.ProcessEnv, encoding: "utf8" });
  return { ok: !r.error && r.status === 0, out: `${r.stdout ?? ""}${r.stderr ?? ""}`.trim() };
}

export async function timersCommand(args: string[], io: Io): Promise<number> {
  const [cmd, ...rest] = args;
  if (cmd === "install") {
    const us = units(io.env);
    if (rest.includes("--print")) {
      for (const u of us) io.out(`# ${u.name}\n${u.text}`);
      return 0;
    }
    const dir = unitDir(io.env);
    mkdirSync(dir, { recursive: true });
    for (const u of us) writeFileSync(join(dir, u.name), u.text);
    io.out(`Wrote ${us.length} units to ${dir}.`);
    if (!systemctl(io.env, ["daemon-reload"]).ok) {
      io.err("systemctl --user daemon-reload failed");
      return 1;
    }
    let failed = false;
    for (const u of us.filter((x) => x.name.endsWith(".timer"))) {
      const r = systemctl(io.env, ["enable", "--now", u.name]);
      io.out(`${r.ok ? "enabled" : "FAILED "} ${u.name}`);
      failed ||= !r.ok;
    }
    io.out("So the timers run while you are logged out, run once: loginctl enable-linger $USER");
    return failed ? 1 : 0;
  }
  if (cmd === "status") {
    const r = systemctl(io.env, ["list-timers", "--all", "ops-pc-*"]);
    io.out(r.out || "no ops-pc timers");
    return r.ok ? 0 : 1;
  }
  io.err("usage: ops-pc timers install [--print] | status");
  return 2;
}
