import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { main } from "../src/cli.ts";
import { startServer } from "../src/concierge/server.ts";
import { testEnv, captureIo } from "./helpers/env.ts";

function writeConfig(env: Record<string, string | undefined>, c: object) {
  const dir = join(env.OPS_PC_HOME!, "config");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "config.json"), JSON.stringify(c));
}

async function statusPort(env: Record<string, string | undefined>): Promise<string | undefined> {
  const io = captureIo(env);
  assert.equal(await main(["concierge", "status"], io), 0, io.errors.join("\n"));
  return io.lines.find((l) => l.startsWith("port: "));
}

/** A port that was free a moment ago. */
async function freePort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
  const p = (s.address() as { port: number }).port;
  await new Promise<void>((r) => s.close(() => r()));
  return p;
}

test("AC-2.1 concierge status shows the port from env, else this user's config, else 8788", async () => {
  const t = testEnv();
  assert.equal(await statusPort(t.env), "port: 127.0.0.1:8788");
  writeConfig(t.env, { concierge_port: 8790 });
  assert.equal(await statusPort(t.env), "port: 127.0.0.1:8790");
  assert.equal(await statusPort({ ...t.env, OPS_PC_CONCIERGE_PORT: "8791" }), "port: 127.0.0.1:8791");
});

test("AC-2.2 the server listens on this user's configured port when no env port is set", async () => {
  const t = testEnv();
  const port = await freePort();
  writeConfig(t.env, { concierge_port: port });
  const env = { ...t.env, OPS_PC_ACCESS_TEAM: "team-test", OPS_PC_CONCIERGE_AUD: "aud-test", OPS_PC_CONCIERGE_PORT: undefined };
  const s = await startServer(env, fetch);
  try {
    assert.equal(s.url, `http://127.0.0.1:${port}`);
  } finally {
    await s.close();
  }
});

test("AC-2.1 a broken config.json or a bad configured port is a clear error naming config.json", async () => {
  const t = testEnv();
  mkdirSync(join(t.env.OPS_PC_HOME!, "config"), { recursive: true });
  writeFileSync(join(t.env.OPS_PC_HOME!, "config", "config.json"), "{not json");
  const io = captureIo(t.env);
  assert.equal(await main(["concierge", "status"], io), 1);
  assert.match(io.errors.join("\n"), /config\.json/);
  assert.doesNotMatch(io.errors.join("\n"), /SyntaxError|Unexpected token/);

  writeConfig(t.env, { concierge_port: "abc" });
  const io2 = captureIo(t.env);
  assert.equal(await main(["concierge", "status"], io2), 1);
  assert.match(io2.errors.join("\n"), /concierge_port/);

  for (const bad of [true, "", "12abc"]) {
    writeConfig(t.env, { concierge_port: bad });
    const io3 = captureIo(t.env);
    assert.equal(await main(["concierge", "status"], io3), 1, JSON.stringify(bad));
  }

  writeConfig(t.env, { concierge_port: 8790 });
  assert.equal(await statusPort({ ...t.env, OPS_PC_CONCIERGE_PORT: "" }), "port: 127.0.0.1:8790");
});
