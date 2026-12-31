import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { resolveConfig } from "../config.ts";

function setup() {
  const root = mkdtempSync(join(tmpdir(), "pul-config-"));
  const home = join(root, "home");
  const agentDirPath = join(home, ".pi", "agent");
  const cwd = join(root, "proj");
  mkdirSync(agentDirPath, { recursive: true });
  mkdirSync(join(cwd, ".pi"), { recursive: true });
  mkdirSync(join(home, ".hermes"), { recursive: true });
  return { root, home, agentDirPath, cwd };
}

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, JSON.stringify(value));
}

test("PUNKYOU_DISABLED beats global and local disabled:false", () => {
  const { home, agentDirPath, cwd } = setup();
  writeJson(join(agentDirPath, "punkyou.json"), { disabled: false });
  writeJson(join(cwd, ".pi", "punkyou.json"), { disabled: false });
  const config = resolveConfig({
    cwd,
    home,
    env: { PI_CODING_AGENT_DIR: agentDirPath, PUNKYOU_DISABLED: "1" },
  });
  assert.equal(config.envDisabled, true);
});

test("PUNKYOU_DISABLED=true is env disable", () => {
  const { home, agentDirPath, cwd } = setup();
  const config = resolveConfig({
    cwd,
    home,
    env: { PI_CODING_AGENT_DIR: agentDirPath, PUNKYOU_DISABLED: "true" },
  });
  assert.equal(config.envDisabled, true);
});

test("local file cannot set disabled but allow-listed keys apply", () => {
  const { home, agentDirPath, cwd } = setup();
  writeJson(join(agentDirPath, "punkyou.json"), { disabled: true, learn_model: "global/model" });
  writeJson(join(cwd, ".pi", "punkyou.json"), { disabled: false, learn_model: "local/model", max_turns: 3 });
  const config = resolveConfig({ cwd, home, env: { PI_CODING_AGENT_DIR: agentDirPath } });
  assert.equal(config.disabled, true);
  assert.equal(config.learn_model, "local/model");
  assert.equal(config.max_turns, 3);
});

test("env model wins over file", () => {
  const { home, agentDirPath, cwd } = setup();
  writeJson(join(agentDirPath, "punkyou.json"), { learn_model: "file/model" });
  const config = resolveConfig({
    cwd,
    home,
    env: { PI_CODING_AGENT_DIR: agentDirPath, PUNKYOU_MODEL: "env/model" },
  });
  assert.equal(config.learn_model, "env/model");
});

test("defaults: DB under agent dir, learning limits", () => {
  const { home, agentDirPath, cwd } = setup();
  const config = resolveConfig({ cwd, home, env: { PI_CODING_AGENT_DIR: agentDirPath } });
  assert.equal(config.db_path, join(agentDirPath, "punkyou.db"));
  assert.equal(config.envDisabled, false);
  assert.equal(config.max_turns, 10);
  assert.equal(config.inject_max_records, 8);
});

test("PUNKYOU_DB overrides db path", () => {
  const { home, agentDirPath, cwd } = setup();
  const config = resolveConfig({
    cwd,
    home,
    env: { PI_CODING_AGENT_DIR: agentDirPath, PUNKYOU_DB: "/tmp/custom punkyou.db" },
  });
  assert.equal(config.db_path, "/tmp/custom punkyou.db");
});
