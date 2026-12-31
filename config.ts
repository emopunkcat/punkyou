/**
 * Config resolution.
 * Precedence: process env, then global file
 * ($PI_CODING_AGENT_DIR/punkyou.json, default ~/.pi/agent/), then a
 * repo-local .pi/punkyou.json restricted to an allow-list (never disabled).
 * Env disable (PUNKYOU_DISABLED = 1|true) is returned separately as
 * envDisabled and applied after all files: a file setting disabled:false
 * can never clear it.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

export interface JsonObj {
  [key: string]: unknown;
}

export interface PunkyouConfig {
  learn_model?: string;
  max_turns: number;
  debug: boolean;
  /** File-level disable (global config file). Env disable is envDisabled. */
  disabled: boolean;
  envDisabled: boolean;
  temporary_days: number;
  shutdown_budget_ms: number;
  inject_max_records: number;
  inject_max_chars: number;
  turn_char_limit: number;
  db_path: string;
}

const LOCAL_ALLOWED = [
  "learn_model", "max_turns", "debug", "temporary_days",
  "shutdown_budget_ms", "inject_max_records", "inject_max_chars",
];

export function agentDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
}

function readJsonFile(path: string): JsonObj {
  try {
    if (!existsSync(path)) return {};
    const value: unknown = JSON.parse(readFileSync(path, "utf-8"));
    return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonObj) : {};
  } catch {
    return {};
  }
}

function positiveNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

export interface ResolveOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  home?: string;
}

export function resolveConfig(opts: ResolveOptions = {}): PunkyouConfig {
  const env = opts.env ?? process.env;
  const cwd = opts.cwd ?? process.cwd();
  const home = opts.home ?? homedir();
  const dir = env.PI_CODING_AGENT_DIR || join(home, ".pi", "agent");
  const globalFile = readJsonFile(join(dir, "punkyou.json"));
  const localFile = readJsonFile(join(cwd, ".pi", "punkyou.json"));

  const firstString = (values: unknown[]): string | undefined => {
    for (const value of values) {
      if (typeof value === "string" && value.trim()) return value.trim();
    }
    return undefined;
  };

  const config: PunkyouConfig = {
    max_turns: 10,
    debug: false,
    disabled: false,
    envDisabled: false,
    temporary_days: 7,
    shutdown_budget_ms: 10000,
    inject_max_records: 8,
    inject_max_chars: 2000,
    turn_char_limit: 2000,
    db_path: env.PUNKYOU_DB || join(dir, "punkyou.db"),
  };

  const applyNumeric = (file: JsonObj) => {
    const maxTurns = positiveNumber(file.max_turns);
    if (maxTurns !== undefined) config.max_turns = Math.max(1, Math.floor(maxTurns));
    const tempDays = positiveNumber(file.temporary_days);
    if (tempDays !== undefined) config.temporary_days = tempDays;
    const shutdownMs = positiveNumber(file.shutdown_budget_ms);
    if (shutdownMs !== undefined) config.shutdown_budget_ms = Math.floor(shutdownMs);
    const maxRecords = positiveNumber(file.inject_max_records);
    if (maxRecords !== undefined) config.inject_max_records = Math.max(0, Math.floor(maxRecords));
    const maxChars = positiveNumber(file.inject_max_chars);
    if (maxChars !== undefined) config.inject_max_chars = Math.max(0, Math.floor(maxChars));
    const model = firstString([file.learn_model]);
    if (model) config.learn_model = model;
    if (typeof file.debug === "boolean") config.debug = file.debug;
  };

  applyNumeric(globalFile);
  if (typeof globalFile.disabled === "boolean") config.disabled = globalFile.disabled;

  // Repo-local file: restricted allow-list only (never disabled).
  const localRestricted: JsonObj = {};
  for (const key of LOCAL_ALLOWED) {
    if (key in localFile) localRestricted[key] = localFile[key];
  }
  applyNumeric(localRestricted);

  if (env.PUNKYOU_MODEL && env.PUNKYOU_MODEL.trim()) {
    config.learn_model = env.PUNKYOU_MODEL.trim();
  }
  // Env disable applied LAST and returned separately: no file can clear it.
  if (env.PUNKYOU_DISABLED === "1" || env.PUNKYOU_DISABLED === "true") {
    config.envDisabled = true;
  }
  return config;
}
