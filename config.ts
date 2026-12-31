/**
 * Config resolution (draft precedence preserved, extended per plan Step 1).
 * Precedence: env process, then global file, then pi-hindsight fallback,
 * then env files for api_url/api_key. A repo-local .pi/punkyou.json
 * may set ONLY bank, learn_model, max_turns, debug, temporary_days,
 * shutdown_budget_ms, inject_max_records, inject_max_chars. Env disable
 * (HINDSIGHT_IGNORE or PUNKYOU_DISABLED = 1|true) is returned
 * separately as envDisabled and applied after all files: a file setting
 * disabled:false can never clear it.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

export class ConfigError extends Error {}

export interface JsonObj {
  [key: string]: unknown;
}

export interface PunkyouConfig {
  api_url: string;
  api_key: string;
  bank: string;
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

const DEFAULT_API_URL = "http://hindsight.lab";
const DEFAULT_BANK = "punkyou";
const LOCAL_ALLOWED = [
  "bank", "learn_model", "max_turns", "debug", "temporary_days",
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

/** Parse KEY=VALUE lines from an env file without executing it. Never logs values. */
function readEnvFile(path: string): { [key: string]: string } {
  const out: { [key: string]: string } = {};
  try {
    if (!existsSync(path)) return out;
    for (const line of readFileSync(path, "utf-8").split("\n")) {
      const match = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
      if (!match) continue;
      let value = match[2] ?? "";
      if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
        value = value.slice(1, -1);
      }
      out[match[1] ?? ""] = value;
    }
  } catch {
    // ignore
  }
  return out;
}

function positiveNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

function validateApiUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ConfigError("api_url is not a valid URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new ConfigError("api_url must use http: or https:");
  }
  if (url.username || url.password) {
    throw new ConfigError("api_url must not embed credentials");
  }
  return raw.replace(/\/+$/, "");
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
  const hindsightFile = readJsonFile(join(dir, "pi-hindsight.json"));
  const piEnv = readEnvFile(join(home, ".pi", ".env"));
  const hermesEnv = readEnvFile(join(home, ".hermes", ".env"));

  const firstString = (values: unknown[]): string | undefined => {
    for (const value of values) {
      if (typeof value === "string" && value.trim()) return value.trim();
    }
    return undefined;
  };

  // api_url/api_key never come from the repo-local file (exfiltration risk).
  const apiUrlRaw =
    firstString([env.PUNKYOU_API_URL, globalFile.api_url, hindsightFile.api_url, piEnv.HINDSIGHT_API_URL, hermesEnv.HINDSIGHT_API_URL]) ||
    DEFAULT_API_URL;

  const config: PunkyouConfig = {
    api_url: validateApiUrl(apiUrlRaw),
    api_key:
      firstString([env.PUNKYOU_API_KEY, globalFile.api_key, hindsightFile.api_key, piEnv.HINDSIGHT_API_KEY, hermesEnv.HINDSIGHT_API_KEY]) || "",
    bank: firstString([env.PUNKYOU_BANK, localFile.bank, globalFile.bank]) || DEFAULT_BANK,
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

  // Repo-local file: restricted allow-list only (never api_url/api_key/disabled).
  const localRestricted: JsonObj = {};
  for (const key of LOCAL_ALLOWED) {
    if (key in localFile) localRestricted[key] = localFile[key];
  }
  applyNumeric(localRestricted);
  const localBank = firstString([localRestricted.bank]);
  if (localBank) config.bank = localBank;

  if (env.PUNKYOU_MODEL && env.PUNKYOU_MODEL.trim()) {
    config.learn_model = env.PUNKYOU_MODEL.trim();
  }
  // Env disable applied LAST and returned separately: no file can clear it.
  const envVal = (v: string | undefined) => v === "1" || v === "true";
  if (envVal(env.HINDSIGHT_IGNORE) || envVal(env.PUNKYOU_DISABLED)) {
    config.envDisabled = true;
  }
  return config;
}
