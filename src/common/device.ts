// This repo's own hub device: key, id and hub URL. Never the ops-hub/device-key entry ops-controller uses:
// the key is made with the hub client's generateDeviceKeys() and kept by our own secret store.
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { fromBase64, generateDeviceKeys, toBase64 } from "@ops-hub/client";
import { paths, type Env } from "./paths.ts";
import { secretStore } from "./secrets.ts";

export const DEFAULT_HUB_URL = "https://hub.milovonklis.cc";
export const KEY_ACCOUNT = "device-key";
export const LANE = "personal";

export interface HubSettings {
  url: string;
  deviceId: string | null;
}

export interface InitResult {
  publicKey: string;
  name: string;
  lane: "personal";
  /** Where the private key went. */
  stored: string;
}

interface ConfigFile {
  hub_url?: string;
  device_id?: string;
}

const configFile = (env: Env) => join(paths(env).configDir, "config.json");

function readConfig(env: Env): ConfigFile {
  const f = configFile(env);
  return existsSync(f) ? (JSON.parse(readFileSync(f, "utf8")) as ConfigFile) : {};
}

function writeConfig(env: Env, c: ConfigFile): void {
  const dir = paths(env).configDir;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(configFile(env), JSON.stringify(c, null, 2) + "\n", { mode: 0o600 });
  chmodSync(configFile(env), 0o600);
}

export async function initDevice(env: Env, opts: { force?: boolean } = {}): Promise<InitResult> {
  const secrets = secretStore(env);
  if (!opts.force && secrets.get(KEY_ACCOUNT)) {
    throw new Error(`a device key already exists (${secrets.where(KEY_ACCOUNT)}); use --force to replace it`);
  }
  const k = await generateDeviceKeys();
  const stored = secrets.set(KEY_ACCOUNT, k.privateKey);
  return { publicKey: k.publicKey, name: `ops-pc-agents@${hostname()}`, lane: LANE, stored };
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
