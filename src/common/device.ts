// This repo's own hub device: key, id and hub URL. Never the ops-hub/device-key entry ops-controller uses.
import type { Env } from "./paths.ts";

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

export async function initDevice(env: Env, opts: { force?: boolean } = {}): Promise<InitResult> {
  throw new Error("not implemented");
}

export function setDevice(env: Env, deviceId: string, url?: string): HubSettings {
  throw new Error("not implemented");
}

export function hubSettings(env: Env): HubSettings {
  throw new Error("not implemented");
}

export function loadPrivateKey(env: Env): string | null {
  throw new Error("not implemented");
}

export async function publicKeyOf(privateKeyB64: string): Promise<string> {
  throw new Error("not implemented");
}
