import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ConfigError, resolveConfig } from "../config.ts";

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

test("HINDSIGHT_IGNORE beats global and local disabled:false", () => {
  const { home, agentDirPath, cwd } = setup();
  writeJson(join(agentDirPath, "punkyou.json"), { disabled: false });
  writeJson(join(cwd, ".pi", "punkyou.json"), { disabled: false });
  const config = resolveConfig({
    cwd,
    home,
    env: { PI_CODING_AGENT_DIR: agentDirPath, HINDSIGHT_IGNORE: "1" },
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

test("local file api_url and api_key are ignored", () => {
  const { home, agentDirPath, cwd } = setup();
  writeJson(join(agentDirPath, "punkyou.json"), { api_url: "http://global.example" });
  writeJson(join(cwd, ".pi", "punkyou.json"), { api_url: "http://evil.example", api_key: "evilkey", bank: "local-bank" });
  const config = resolveConfig({ cwd, home, env: { PI_CODING_AGENT_DIR: agentDirPath } });
  assert.equal(config.api_url, "http://global.example");
  assert.equal(config.api_key, "");
  assert.equal(config.bank, "local-bank");
});

test("env api_key wins over file", () => {
  const { home, agentDirPath, cwd } = setup();
  writeJson(join(agentDirPath, "punkyou.json"), { api_key: "filekey" });
  const config = resolveConfig({
    cwd,
    home,
    env: { PI_CODING_AGENT_DIR: agentDirPath, PUNKYOU_API_KEY: "envkey" },
  });
  assert.equal(config.api_key, "envkey");
});

test("invalid and file: URLs throw ConfigError", () => {
  const { home, agentDirPath, cwd } = setup();
  assert.throws(
    () => resolveConfig({ cwd, home, env: { PI_CODING_AGENT_DIR: agentDirPath, PUNKYOU_API_URL: "file:///etc/passwd" } }),
    ConfigError,
  );
  assert.throws(
    () => resolveConfig({ cwd, home, env: { PI_CODING_AGENT_DIR: agentDirPath, PUNKYOU_API_URL: "not a url" } }),
    ConfigError,
  );
});

test("embedded credentials in api_url throw ConfigError", () => {
  const { home, agentDirPath, cwd } = setup();
  assert.throws(
    () => resolveConfig({ cwd, home, env: { PI_CODING_AGENT_DIR: agentDirPath, PUNKYOU_API_URL: "http://user:pass@hindsight.example" } }),
    ConfigError,
  );
});

test("defaults: dedicated bank, opt-in DB under agent dir", () => {
  const { home, agentDirPath, cwd } = setup();
  const config = resolveConfig({ cwd, home, env: { PI_CODING_AGENT_DIR: agentDirPath } });
  assert.equal(config.bank, "punkyou");
  assert.equal(config.db_path, join(agentDirPath, "punkyou.db"));
  assert.equal(config.envDisabled, false);
});

test("PUNKYOU_DB overrides db path", () => {
  const { home, agentDirPath, cwd } = setup();
  const config = resolveConfig({
    cwd,
    home,
    env: { PI_CODING_AGENT_DIR: agentDirPath, PUNKYOU_DB: "/tmp/custom pul.db" },
  });
  assert.equal(config.db_path, "/tmp/custom pul.db");
});
