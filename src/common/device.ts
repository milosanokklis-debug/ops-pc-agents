// This repo's own hub device: key, id and hub URL. Never the ops-hub/device-key entry ops-controller uses:
// the key is made with the hub client's generateDeviceKeys() and kept by our own secret store.
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { hostname, userInfo } from "node:os";
import { join } from "node:path";
import { fromBase64, generateDeviceKeys, toBase64 } from "@ops-hub/client";
import { paths, type Env } from "./paths.ts";
import { secretStore } from "./secrets.ts";

export const DEFAULT_HUB_URL = "https://hub.milovonklis.cc";
export const KEY_ACCOUNT = "device-key";
export const LANES = ["personal", "work"] as const;
export type Lane = (typeof LANES)[number];

export interface HubSettings {
  url: string;
  deviceId: string | null;
}

export interface InitResult {
  publicKey: string;
  name: string;
  lane: Lane;
  /** Where the private key went. */
  stored: string;
}

export interface ConfigFile {
  hub_url?: string;
  device_id?: string;
  lane?: Lane;
  concierge_port?: number;
  concierge_host?: string;
}

const configFile = (env: Env) => join(paths(env).configDir, "config.json");

export function readConfig(env: Env): ConfigFile {
  const f = configFile(env);
  if (!existsSync(f)) return {};
  let c: unknown;
  try {
    c = JSON.parse(readFileSync(f, "utf8"));
  } catch {
    c = null;
  }
  if (!c || typeof c !== "object" || Array.isArray(c)) throw new Error(`${f} is not a JSON object; fix it or run setup again`);
  return c as ConfigFile;
}

export function writeConfig(env: Env, c: ConfigFile): void {
  const dir = paths(env).configDir;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(configFile(env), JSON.stringify(c, null, 2) + "\n", { mode: 0o600 });
  chmodSync(configFile(env), 0o600);
}

export function isLane(v: unknown): v is Lane {
  return (LANES as readonly unknown[]).includes(v);
}

/** This OS user, as ops-controller finds it: USER, then LOGNAME, then the account database. */
export function userName(env: Env): string {
  if (env.USER) return env.USER;
  if (env.LOGNAME) return env.LOGNAME;
  try {
    return userInfo().username;
  } catch {
    return "";
  }
}

/** This OS user, cleaned for names and hostnames like ops-controller does it. */
export function deviceUser(env: Env): string {
  return userName(env).toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "user";
}

/** One OS user on one host is one device: `ops-pc-agents:<user>@<host>`, cleaned like ops-controller's device_name(). */
export function deviceName(env: Env): string {
  const host = hostname().split(".")[0].toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "") || "device";
  return `ops-pc-agents:${deviceUser(env)}@${host}`;
}

/** This user's lane (config.json), personal when unset. Every Task this device sends carries it. */
export function deviceLane(env: Env): Lane {
  const l = readConfig(env).lane;
  if (l === undefined) return "personal";
  if (!isLane(l)) throw new Error(`${configFile(env)}: lane must be personal or work, not ${JSON.stringify(l)}`);
  return l;
}

export async function initDevice(env: Env, opts: { force?: boolean; lane?: Lane } = {}): Promise<InitResult> {
  const secrets = secretStore(env);
  if (!opts.force && secrets.get(KEY_ACCOUNT)) {
    throw new Error(`a device key already exists (${secrets.where(KEY_ACCOUNT)}); use --force to replace it`);
  }
  // The lane belongs to this user and outlives a new key (--force keeps it unless --lane is given).
  // Written first, so a config that cannot be written leaves the old key in place.
  const c = readConfig(env);
  if (opts.lane && opts.lane !== c.lane) writeConfig(env, { ...c, lane: opts.lane });
  const k = await generateDeviceKeys();
  const stored = secrets.set(KEY_ACCOUNT, k.privateKey);
  return { publicKey: k.publicKey, name: deviceName(env), lane: deviceLane(env), stored };
}

export function setDevice(env: Env, deviceId: string, url?: string): HubSettings {
  const c = readConfig(env);
  c.device_id = deviceId;
  if (url) c.hub_url = url;
  writeConfig(env, c);
  return hubSettings(env);
}

export function hubSettings(env: Env): HubSettings {
  const c = readConfig(env);
  return {
    url: env.OPS_PC_HUB_URL || c.hub_url || DEFAULT_HUB_URL,
    deviceId: env.OPS_PC_DEVICE_ID || c.device_id || null,
  };
}

export function loadPrivateKey(env: Env): string | null {
  return secretStore(env).get(KEY_ACCOUNT);
}

export function keyLocation(env: Env): string {
  return secretStore(env).where(KEY_ACCOUNT);
}

export async function publicKeyOf(privateKeyB64: string): Promise<string> {
  const key = await crypto.subtle.importKey("pkcs8", fromBase64(privateKeyB64), { name: "Ed25519" }, true, ["sign"]);
  const jwk = await crypto.subtle.exportKey("jwk", key);
  return toBase64(Buffer.from(jwk.x ?? "", "base64url"));
}
