import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { migrateLegacy, paths } from "../src/common/paths.ts";
import { tempDir } from "./helpers/tmp.ts";

function oldLayout() {
  const home = tempDir();
  mkdirSync(join(home, ".config", "ops-pc-agents"), { recursive: true });
  mkdirSync(join(home, ".local", "share", "ops-pc-agents"), { recursive: true });
  writeFileSync(join(home, ".config", "ops-pc-agents", "config.json"), '{"device_id":"d1"}');
  writeFileSync(join(home, ".local", "share", "ops-pc-agents", "state.db"), "db");
  return { home, env: { HOME: home } };
}

test("migrateLegacy moves the old data dirs to ops-qol-agents and leaves symlinks", () => {
  const { home, env } = oldLayout();
  migrateLegacy(env);
  const p = paths(env);
  assert.equal(p.configDir, join(home, ".config", "ops-qol-agents"));
  assert.equal(readFileSync(join(p.configDir, "config.json"), "utf8"), '{"device_id":"d1"}');
  assert.equal(readFileSync(p.dbFile, "utf8"), "db");
  for (const [base, dir] of [[".config", p.configDir], [join(".local", "share"), p.stateDir]]) {
    const old = join(home, base, "ops-pc-agents");
    assert.ok(lstatSync(old).isSymbolicLink(), `${old} is a symlink`);
    assert.equal(readlinkSync(old), dir);
    assert.ok(lstatSync(dir).isDirectory());
  }
});

test("migrateLegacy a second time changes nothing and reports nothing", () => {
  const { home, env } = oldLayout();
  migrateLegacy(env);
  assert.deepEqual(migrateLegacy(env), []);
  assert.ok(lstatSync(join(home, ".config", "ops-pc-agents")).isSymbolicLink());
  assert.equal(readFileSync(paths(env).dbFile, "utf8"), "db");
});

test("migrateLegacy moves nothing when both the old and new dirs exist, and warns naming both", () => {
  const { home, env } = oldLayout();
  mkdirSync(join(home, ".config", "ops-qol-agents"));
  const notes = migrateLegacy(env);
  assert.ok(lstatSync(join(home, ".config", "ops-pc-agents")).isDirectory());
  assert.ok(!existsSync(join(home, ".config", "ops-qol-agents", "config.json")));
  const warn = notes.filter((n) => n.includes("both"));
  assert.equal(warn.length, 1);
  assert.ok(warn[0].includes(join(home, ".config", "ops-pc-agents")) && warn[0].includes(join(home, ".config", "ops-qol-agents")));
});

test("migrateLegacy follows XDG dirs and is skipped when OPS_PC_HOME is set", () => {
  const root = tempDir();
  mkdirSync(join(root, "c", "ops-pc-agents"), { recursive: true });
  assert.deepEqual(migrateLegacy({ HOME: root, XDG_CONFIG_HOME: join(root, "c"), OPS_PC_HOME: join(root, "o") }), []);
  assert.ok(lstatSync(join(root, "c", "ops-pc-agents")).isDirectory());
  migrateLegacy({ HOME: root, XDG_CONFIG_HOME: join(root, "c") });
  assert.ok(lstatSync(join(root, "c", "ops-pc-agents")).isSymbolicLink());
  assert.ok(lstatSync(join(root, "c", "ops-qol-agents")).isDirectory());
});

test("package.json is named ops-qol-agents and describes the non-coding agents", () => {
  const pkg = JSON.parse(readFileSync(join(import.meta.dirname, "..", "package.json"), "utf8"));
  assert.equal(pkg.name, "ops-qol-agents");
  assert.match(pkg.description, /non-coding agents/);
});

test("every ops-pc command moves the old dirs first, except a --dry-run", async () => {
  const { main } = await import("../src/cli.ts");
  const { captureIo } = await import("./helpers/env.ts");
  const empty = tempDir();
  const dry = oldLayout();
  await main(["setup", "--lane", "personal", "--dry-run"], captureIo({ ...dry.env, PATH: empty }));
  assert.ok(lstatSync(join(dry.home, ".config", "ops-pc-agents")).isDirectory());
  assert.ok(!existsSync(join(dry.home, ".config", "ops-qol-agents")));
  const real = oldLayout();
  const io = captureIo({ ...real.env, PATH: empty });
  await main(["device", "show"], io);
  assert.ok(lstatSync(join(real.home, ".config", "ops-pc-agents")).isSymbolicLink());
  assert.equal(readFileSync(join(real.home, ".config", "ops-qol-agents", "config.json"), "utf8"), '{"device_id":"d1"}');
  assert.ok(io.errors.some((l) => l.includes("moved")), io.errors.join("\n"));
});
