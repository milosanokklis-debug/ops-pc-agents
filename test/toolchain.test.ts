// AC-1.1: the features the feeds rely on work on this Node and in CI.
import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { generateDeviceKeys } from "@ops-hub/client";
import { chromium } from "playwright";
import { launchOptions } from "./helpers/browser.ts";

test("AC-1.1 node:sqlite opens an in-memory database", () => {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE t (x INTEGER)");
  db.prepare("INSERT INTO t VALUES (?)").run(7);
  assert.equal((db.prepare("SELECT x FROM t").get() as { x: number }).x, 7);
  db.close();
});

test("AC-1.1 the vendored hub client generates an Ed25519 key pair", async () => {
  const k = await generateDeviceKeys();
  assert.equal(Buffer.from(k.publicKey, "base64").length, 32);
});

test("AC-1.1 Playwright launches a headless browser", async () => {
  const browser = await chromium.launch(launchOptions());
  const page = await browser.newPage();
  await page.setContent("<p id=x>ok</p>");
  assert.equal(await page.textContent("#x"), "ok");
  await browser.close();
});
