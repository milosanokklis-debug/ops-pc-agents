// `ops-pc setup --lane personal|work [--user-only] [--port <n>] [--dry-run]` (./install.sh runs it).
// Sets up the OS user who runs it, like ops-controller's install.sh: everything lives under that user's home and
// keychain and runs as systemd --user units. A new PC is just its first user; --user-only adds a user to a PC that
// is already set up. Each step checks first and is skipped when done, so a second run changes nothing.
// Sign-ins, the device registration and the tunnel route are printed as `next:` lines; it never handles a secret.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { delimiter, join } from "node:path";
import { parseEnv } from "node:util";
import type { Io } from "../common/io.ts";
import { paths, type Env } from "../common/paths.ts";
import {
  deviceLane,
  deviceName,
  deviceUser,
  hubSettings,
  initDevice,
  isLane,
  loadPrivateKey,
  publicKeyOf,
  readConfig,
  userName,
  writeConfig,
  type ConfigFile,
  type Lane,
} from "../common/device.ts";
import { DEFAULT_PORT } from "../concierge/server.ts";
import { lit, REPO, serviceLines, systemctl, unitDir, units, type Unit } from "../timers/timers.ts";

const USAGE = "usage: ops-pc setup --lane personal|work [--user-only] [--port <n>] [--dry-run]";
/** Your Cloudflare zone: set OPS_PC_DOMAIN to it before the first setup (a saved concierge_host is never changed). */
const domainOf = (env: Env): string => env.OPS_PC_DOMAIN || "example.com";
/** The Zero Trust team (not a secret: it is the public <team>.cloudflareaccess.com name). */
const ACCESS_TEAM = "little-heart-1c6e";
const TUNNEL = "this PC's tunnel (ssh connectoion on my-pc, shab-work-pc on the work PC)";
const CONCIERGE_UNIT = "ops-pc-concierge.service";
/** A second user's concierge port is the next free one from here (8788 is the first user's, 8880 Kokoro's). */
const FIRST_EXTRA_PORT = 8789;
const LAST_EXTRA_PORT = 8879;
const REQUIRED = ["systemctl", "loginctl"];
const MACHINE_WIDE = ["docker", "cloudflared"];

class Stop extends Error {
  readonly code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

interface Args {
  lane: Lane;
  userOnly: boolean;
  dry: boolean;
  port: number | null;
}

function parse(argv: string[]): Args | string {
  let lane: string | undefined;
  let port: number | null = null;
  let userOnly = false;
  let dry = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const [flag, inline] = a.startsWith("--") && a.includes("=") ? [a.slice(0, a.indexOf("=")), a.slice(a.indexOf("=") + 1)] : [a, undefined];
    const value = () => inline ?? argv[++i];
    if (flag === "--lane") lane = value();
    else if (flag === "--port") {
      const p = Number(value());
      if (!Number.isInteger(p) || p < 1 || p > 65535) return "--port needs a port number (1-65535)";
      port = p;
    } else if (a === "--user-only") userOnly = true;
    else if (a === "--dry-run") dry = true;
    else return `unknown argument ${a}`;
  }
  if (!isLane(lane)) return "--lane personal|work is required";
  return { lane, userOnly, dry, port };
}

function onPath(env: Env, tool: string): boolean {
  return (env.PATH ?? "").split(delimiter).some((d) => d && existsSync(join(d, tool)));
}

async function portFree(port: number): Promise<boolean> {
  const s = createServer();
  return new Promise((resolve) => {
    s.once("error", () => resolve(false));
    s.listen(port, "127.0.0.1", () => s.close(() => resolve(true)));
  });
}

class Setup {
  changes = 0;
  todo = 0;
  failed: string[] = [];
  /** The port saved before this run, so a running concierge is restarted when it changes. */
  private portBefore: number | undefined;

  private readonly env: Env;
  private readonly a: Args;
  private readonly io: Io;

  constructor(env: Env, a: Args, io: Io) {
    this.env = env;
    this.a = a;
    this.io = io;
  }

  say(step: string, msg: string) {
    this.io.out(`[${step}] ${msg}`);
  }

  owner(step: string, msg: string) {
    this.todo++;
    this.say(step, `next: ${msg}`);
  }

  /** A changing `systemctl --user` call: printed under --dry-run, else run. True when it ran and exited 0. */
  change(step: string, args: string[]): boolean {
    const cmd = `systemctl --user ${args.join(" ")}`;
    if (this.a.dry) {
      this.say(step, `would run: ${cmd}`);
      return true;
    }
    this.say(step, `run: ${cmd}`);
    const ok = systemctl(this.env, args).ok;
    if (ok) this.changes++;
    else {
      this.say(step, `failed: ${cmd}`);
      this.failed.push(step);
    }
    return ok;
  }

  /** Writes a file only when its content differs. True when it would change. */
  write(step: string, file: string, text: string, mode?: number): boolean {
    if (existsSync(file) && readFileSync(file, "utf8") === text) return false;
    if (this.a.dry) {
      this.say(step, `would write ${file}`);
      return true;
    }
    mkdirSync(join(file, ".."), { recursive: true, mode: 0o700 });
    writeFileSync(file, text, mode === undefined ? undefined : { mode });
    if (mode !== undefined) chmodSync(file, mode);
    this.say(step, `wrote ${file}`);
    this.changes++;
    return true;
  }

  async main(): Promise<number> {
    const mode = this.a.userOnly ? "user-only (this PC is already set up)" : "full (first user on this PC)";
    this.io.out(`setup: user ${userName(this.env)}, lane ${this.a.lane}, mode ${mode}${this.a.dry ? ", dry run: nothing changes" : ""}`);
    try {
      this.checkLane();
      this.prereqs();
      const cfg = await this.config();
      await this.device();
      this.timers();
      this.concierge(cfg);
      this.linger();
      this.tunnel(cfg);
    } catch (e) {
      if (!(e instanceof Stop)) throw e;
      this.io.out(`setup: ${e.message}`);
      return e.code;
    }
    const s = (n: number) => (n === 1 ? "" : "s");
    this.io.out(
      `setup: ${this.a.dry ? "dry run" : "done"}: ${this.changes} change${s(this.changes)}, ${this.todo} step${s(this.todo)} for you (listed above)` +
        (this.failed.length ? `; failed: ${this.failed.join(", ")}` : ""),
    );
    return this.failed.length ? 1 : 0;
  }

  /** A registered device keeps its lane: changing it means registering a new device. */
  checkLane() {
    const id = hubSettings(this.env).deviceId;
    const lane = deviceLane(this.env);
    if (id && lane !== this.a.lane) {
      throw new Stop(
        2,
        `this user is registered as lane ${lane} (device ${id}); a new lane needs a new device: ` +
          `\`ops-pc device init --force --lane ${this.a.lane}\`, register it, then run setup with --lane ${this.a.lane}`,
      );
    }
  }

  prereqs() {
    const [maj, min] = process.versions.node.split(".").map(Number);
    if (maj < 22 || (maj === 22 && min < 18)) throw new Stop(1, `Node ${process.versions.node} is too old; ops-pc-agents needs 22.18 or newer`);
    const have = [...REQUIRED, "secret-tool", ...MACHINE_WIDE].filter((t) => onPath(this.env, t));
    this.say("prereqs", `ok: node ${process.versions.node} ${have.join(" ")}`);
    const missing = REQUIRED.filter((t) => !have.includes(t));
    const other = MACHINE_WIDE.filter((t) => !have.includes(t));
    if (!have.includes("secret-tool")) this.say("prereqs", "warn: no secret-tool; keys go to 0600 files under your config dir");
    if (other.length) {
      this.say(
        "prereqs",
        this.a.userOnly
          ? `check: ${other.join(" ")} not found (machine-wide, for Kokoro and the tunnel; the PC's first user sets them up)`
          : `todo: ${other.join(" ")} not found; Kokoro and the tunnel need them once per PC (docs/tunnel.md)`,
      );
    }
    if (missing.length) {
      if (this.a.userOnly) this.say("prereqs", `check: ${missing.join(" ")} not found; this PC is not set up yet: its first user runs the full setup`);
      else this.owner("prereqs", `install ${missing.join(" ")} (machine-wide, once per PC), then run setup again`);
      if (!this.a.dry) throw new Stop(1, `missing ${missing.join(" ")}`);
    }
    // The unit files quote PATH and the checkout path but escape only %.
    if (/["\\\n]/.test(this.env.PATH ?? "") || /["\\\n]/.test(REPO)) throw new Stop(2, "PATH or the checkout path holds a quote, a backslash or a newline; fix it first");
    const home = this.env.HOME ?? "";
    if (home && !(REPO + "/").startsWith(home.replace(/\/?$/, "/"))) {
      this.say("checkout", `warn: ${REPO} is outside your home; a per-user setup runs from a checkout under ${home}`);
    }
  }

  /** Lane, concierge port and hostname in this user's config.json. A saved port and hostname are kept. */
  async config(): Promise<ConfigFile> {
    const cur = readConfig(this.env);
    this.portBefore = cur.concierge_port;
    let port = this.a.port ?? cur.concierge_port;
    if (port === undefined && !this.a.userOnly) {
      port = DEFAULT_PORT;
      if (!(await portFree(port))) {
        this.say("config", `warn: 127.0.0.1:${port} is in use now; if that is not your own concierge, this PC is already set up: run setup with --user-only (or --port <n>)`);
      }
    }
    if (port === undefined) {
      // A port another user saved but whose concierge is not running yet looks free: pass --port to choose another.
      for (let p = FIRST_EXTRA_PORT; p <= LAST_EXTRA_PORT && port === undefined; p++) if (await portFree(p)) port = p;
      if (port === undefined) throw new Stop(1, `no free port in ${FIRST_EXTRA_PORT}-${LAST_EXTRA_PORT}; pass --port <n>`);
    }
    // A DNS label: the user name without dots or underscores.
    const label = deviceUser(this.env).replace(/[._]+/g, "-").slice(0, 50).replace(/^-+|-+$/g, "") || "user";
    const host = cur.concierge_host ?? (this.a.userOnly ? `concierge-${label}.${domainOf(this.env)}` : `concierge.${domainOf(this.env)}`);
    const next: ConfigFile = { ...cur, lane: this.a.lane, concierge_port: port, concierge_host: host };
    this.say("config", `lane ${this.a.lane}, concierge port ${port} (127.0.0.1), hostname ${host}`);
    if (JSON.stringify(next) !== JSON.stringify(cur)) {
      if (this.a.dry) this.say("config", `would write ${join(paths(this.env).configDir, "config.json")}`);
      else {
        writeConfig(this.env, next);
        this.say("config", `wrote ${join(paths(this.env).configDir, "config.json")}`);
        this.changes++;
      }
    }
    return next;
  }

  async device() {
    const name = deviceName(this.env);
    let key = loadPrivateKey(this.env);
    if (!key) {
      if (this.a.dry) {
        this.say("device", `would make the device key for ${name} (lane ${this.a.lane}) in your keychain`);
        return;
      }
      const r = await initDevice(this.env, { lane: this.a.lane });
      this.changes++;
      this.say("device", `made the device key; private key stored in ${r.stored}`);
      key = loadPrivateKey(this.env);
    }
    const id = hubSettings(this.env).deviceId;
    if (id) {
      this.say("device", `ok: ${name}, registered as ${id}`);
      return;
    }
    const pub = key ? await publicKeyOf(key) : "(none)";
    this.owner(
      "device",
      `register this device on the website (Devices): name ${name}, lane ${this.a.lane}, public key ${pub}; then run \`ops-pc device set <device id>\``,
    );
  }

  /** Writes the units that differ, then reloads systemd if any did. True when any did. */
  private writeUnits(step: string, us: Unit[]): boolean {
    const dir = unitDir(this.env);
    let wrote = false;
    for (const u of us) wrote = this.write(step, join(dir, u.name), u.text) || wrote;
    if (wrote) this.change(step, ["daemon-reload"]);
    return wrote;
  }

  private enabled(unit: string): boolean {
    return systemctl(this.env, ["is-enabled", unit]).out.trim() === "enabled";
  }

  /** The feed timers (Canvas 05:30, email 06:00 and 12:00, scout Mondays 07:00), this user's systemd --user. */
  timers() {
    const us = units(this.env);
    this.writeUnits("timers", us);
    for (const u of us.filter((x) => x.name.endsWith(".timer"))) {
      if (this.enabled(u.name)) this.say("timers", `ok: ${u.name} enabled`);
      else this.change("timers", ["enable", "--now", u.name]);
    }
  }

  /** The concierge's unit, its settings file (team and AUD, not secrets) and, once both are set, the service. */
  concierge(cfg: ConfigFile) {
    const envFile = join(paths(this.env).configDir, "concierge.env");
    const unit = join(unitDir(this.env), CONCIERGE_UNIT);
    if (existsSync(unit) && !readFileSync(unit, "utf8").includes(MARK)) {
      this.owner(
        "concierge",
        `${unit} was written by hand: copy its OPS_PC_ACCESS_TEAM and OPS_PC_CONCIERGE_AUD values into ${envFile}, delete the unit, then run setup again`,
      );
      return;
    }
    if (!existsSync(envFile)) {
      const template = [
        "# ops-pc concierge settings for this user (not secrets). Setup reads them; run setup again after editing.",
        `OPS_PC_ACCESS_TEAM=${ACCESS_TEAM}`,
        "# The Application Audience (AUD) tag of the Access app `ops-pc concierge` (Zero Trust → Access → Applications).",
        "OPS_PC_CONCIERGE_AUD=",
        "",
      ].join("\n");
      this.write("concierge", envFile, template, 0o600);
    }
    const rewritten = this.writeUnits("concierge", [conciergeUnit(this.env, envFile)]);
    const vars = existsSync(envFile) ? parseEnv(readFileSync(envFile, "utf8")) : {};
    if (!vars.OPS_PC_ACCESS_TEAM || !vars.OPS_PC_CONCIERGE_AUD) {
      this.owner(
        "concierge",
        `in ${envFile}, check OPS_PC_ACCESS_TEAM (the Zero Trust team) and set OPS_PC_CONCIERGE_AUD to the Access app's AUD tag, then run setup again`,
      );
      return;
    }
    this.say("concierge", `port ${cfg.concierge_port} on 127.0.0.1`);
    // The settings the running service was started with, so an edited concierge.env restarts it.
    const applied = join(paths(this.env).stateDir, "concierge.env.sha256");
    const sha = createHash("sha256").update(readFileSync(envFile)).digest("hex");
    const settingsChanged = !existsSync(applied) || readFileSync(applied, "utf8").trim() !== sha;
    let ok = true;
    if (!this.enabled(CONCIERGE_UNIT)) ok = this.change("concierge", ["enable", "--now", CONCIERGE_UNIT]);
    else if (rewritten || settingsChanged || cfg.concierge_port !== this.portBefore) ok = this.change("concierge", ["try-restart", CONCIERGE_UNIT]);
    else this.say("concierge", `ok: ${CONCIERGE_UNIT} enabled`);
    if (ok && settingsChanged && !this.a.dry) {
      mkdirSync(paths(this.env).stateDir, { recursive: true, mode: 0o700 });
      writeFileSync(applied, sha + "\n", { mode: 0o600 });
    }
  }

  /** Linger, so this user's timers and concierge run while they are logged out. */
  linger() {
    const user = userName(this.env);
    const r = probe(this.env, "loginctl", ["show-user", user, "--property=Linger", "--value"]);
    if (r.ok && r.out.trim() === "yes") {
      this.say("linger", `ok: on for ${user}`);
      return;
    }
    if (this.a.dry) {
      this.say("linger", `would run: loginctl enable-linger ${user}`);
      return;
    }
    this.say("linger", `run: loginctl enable-linger ${user}`);
    if (probe(this.env, "loginctl", ["enable-linger", user]).ok) this.changes++;
    else this.owner("linger", `sudo loginctl enable-linger ${user} (it asked for a password)`);
  }

  /** The concierge's public hostname: a route on this PC's dashboard-managed tunnel. */
  tunnel(cfg: ConfigFile) {
    const route = `${cfg.concierge_host} → http://localhost:${cfg.concierge_port}`;
    if (cfg.concierge_host?.split(".")[0] === "concierge" && cfg.concierge_port === DEFAULT_PORT) {
      this.say("tunnel", `ok: ${route} is already a route on ${TUNNEL}, behind the Access app ops-pc concierge`);
      return;
    }
    this.owner(
      "tunnel",
      `in the Cloudflare dashboard, Networking → Tunnels → ${TUNNEL} → Routes: add ${route}; ` +
        `then add ${cfg.concierge_host} to the Access app ops-pc concierge (or give it its own app and put that AUD in concierge.env)`,
    );
  }
}

const MARK = "# Written by ops-pc setup";

function conciergeUnit(env: Env, envFile: string): Unit {
  return {
    name: CONCIERGE_UNIT,
    text: [
      MARK,
      "[Unit]",
      "Description=ops-pc concierge (loopback; reached through the Cloudflare tunnel)",
      "",
      "[Service]",
      `EnvironmentFile=${lit(envFile)}`,
      ...serviceLines(env, "concierge serve"),
      "Restart=on-failure",
      "",
      "[Install]",
      "WantedBy=default.target",
      "",
    ].join("\n"),
  };
}

function probe(env: Env, tool: string, args: string[]): { ok: boolean; out: string } {
  // A timeout: loginctl can wait on a polkit prompt.
  const r = spawnSync(tool, args, { env: env as NodeJS.ProcessEnv, encoding: "utf8", timeout: 30_000 });
  return { ok: !r.error && r.status === 0, out: r.stdout ?? "" };
}

export async function setupCommand(argv: string[], io: Io): Promise<number> {
  const a = parse(argv);
  if (typeof a === "string") {
    io.err(`${a}\n${USAGE}`);
    return 2;
  }
  return new Setup(io.env, a, io).main();
}
