// `ops-pc device init|set|show`
import type { Io } from "./io.ts";
import { deviceLane, hubSettings, initDevice, isLane, keyLocation, loadPrivateKey, publicKeyOf, setDevice } from "./device.ts";

export async function deviceCommand(args: string[], io: Io): Promise<number> {
  const [cmd, ...rest] = args;
  if (cmd === "init") {
    const i = rest.findIndex((a) => a === "--lane" || a.startsWith("--lane="));
    const lane = i < 0 ? undefined : rest[i].startsWith("--lane=") ? rest[i].slice(7) : rest[i + 1];
    if (i >= 0 && !isLane(lane)) {
      io.err("--lane must be personal or work");
      return 2;
    }
    const r = await initDevice(io.env, { force: rest.includes("--force"), lane: isLane(lane) ? lane : undefined });
    io.out(`public key: ${r.publicKey}`);
    io.out(`lane: ${r.lane}`);
    io.out(`name: ${r.name}`);
    io.out(`private key stored in: ${r.stored}`);
    io.out(`Register it: POST /v1/devices {"name": "${r.name}", "lane": "${r.lane}", "public_key": "<public key>"}, then run: ops-pc device set <device id>`);
    return 0;
  }
  if (cmd === "set") {
    const id = rest[0];
    if (!id || id.startsWith("--")) {
      io.err("usage: ops-pc device set <device id> [--url <hub url>]");
      return 2;
    }
    const i = rest.indexOf("--url");
    const url = i >= 0 ? rest[i + 1] : undefined;
    if (i >= 0 && !validHubUrl(url)) {
      io.err("--url needs an https URL (plain http only for 127.0.0.1 or localhost)");
      return 2;
    }
    const s = setDevice(io.env, id, url);
    io.out(`device id: ${s.deviceId}`);
    io.out(`hub: ${s.url}`);
    return 0;
  }
  if (cmd === "show") {
    const s = hubSettings(io.env);
    const key = loadPrivateKey(io.env);
    io.out(`device id: ${s.deviceId ?? "(not set: ops-pc device set <id>)"}`);
    io.out(`hub: ${s.url}`);
    io.out(`lane: ${deviceLane(io.env)}`);
    io.out(key ? `public key: ${await publicKeyOf(key)}` : "public key: (none: ops-pc device init)");
    if (key) io.out(`private key stored in: ${keyLocation(io.env)}`);
    return 0;
  }
  io.err("usage: ops-pc device init [--force] [--lane personal|work] | set <id> [--url <hub url>] | show");
  return 2;
}

function validHubUrl(u: string | undefined): boolean {
  if (!u) return false;
  try {
    const x = new URL(u);
    return x.protocol === "https:" || (x.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(x.hostname));
  } catch {
    return false;
  }
}
