/**
 * Offline test harness: FakePi captures handlers + commands; stub ctx has a
 * scripted model (queue of strings or side-effect functions), recording UI,
 * fixed session id and temp cwd. Temp DB per test via PUNKYOU_DB in
 * os.tmpdir(). Tests stub globalThis.fetch; never real network.
 */
import { mkdtempSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import punkyouExtension from "../index.ts";

export class FakePi {
  handlers: { [event: string]: Function[] } = {};
  commands: { [name: string]: { description?: string; handler: Function } } = {};

  on(event: string, handler: Function): () => void {
    const list = this.handlers[event] ?? [];
    list.push(handler);
    this.handlers[event] = list;
    return () => undefined;
  }

  registerCommand(name: string, def: { description?: string; handler: Function }): void {
    this.commands[name] = def;
  }

  async emit(event: string, eventObj: unknown, ctx: unknown): Promise<unknown[]> {
    const results: unknown[] = [];
    for (const handler of this.handlers[event] ?? []) {
      results.push(await (handler as (e: unknown, c: unknown) => unknown)(eventObj, ctx));
    }
    return results;
  }

  async runCommand(args: string, ctx: unknown): Promise<void> {
    const command = this.commands.punkyou;
    if (!command) throw new Error("no learn command registered");
    await (command.handler as (a: string, c: unknown) => unknown)(args, ctx);
  }
}

export interface NotifyRecord {
  message: string;
  type?: string;
}

export interface CtxHarness {
  ctx: unknown;
  notifications: NotifyRecord[];
  editorCalls: { title: string; prefill: string }[];
  selectCalls: { title: string; options: string[] }[];
  confirmCalls: { title: string; message: string }[];
  statuses: { [key: string]: string | undefined };
  completeCalls: { systemPrompt: string; content: string }[];
  completeQueue: (string | ((signal?: AbortSignal) => string | Promise<string>))[];
  confirmAnswers: boolean[];
  selectAnswers: (string | undefined)[];
  cwd: string;
  sessionId: string;
}

export interface CtxOptions {
  cwd?: string;
  sessionId?: string;
  completeQueue?: (string | ((signal?: AbortSignal) => string | Promise<string>))[];
  confirmAnswers?: boolean[];
  selectAnswers?: (string | undefined)[];
}

export function makeCtx(opts: CtxOptions = {}): CtxHarness {
  const notifications: NotifyRecord[] = [];
  const editorCalls: { title: string; prefill: string }[] = [];
  const selectCalls: { title: string; options: string[] }[] = [];
  const confirmCalls: { title: string; message: string }[] = [];
  const statuses: { [key: string]: string | undefined } = {};
  const completeCalls: { systemPrompt: string; content: string }[] = [];
  const completeQueue: (string | ((signal?: AbortSignal) => string | Promise<string>))[] = [...(opts.completeQueue ?? [])];
  const confirmAnswers: boolean[] = [...(opts.confirmAnswers ?? [])];
  const selectAnswers: (string | undefined)[] = [...(opts.selectAnswers ?? [])];
  const model = { id: "test-model", provider: "test" };
  const ctx = {
    cwd: opts.cwd ?? process.cwd(),
    model,
    modelRegistry: {
      find: () => model,
      complete: async (_model: unknown, params: { systemPrompt?: string; messages?: { content?: unknown }[] }, opts?: { signal?: AbortSignal }) => {
        const first = params.messages && params.messages.length > 0 ? params.messages[0] : undefined;
        const contentText = first && typeof first.content === "string" ? first.content : "";
        completeCalls.push({ systemPrompt: params.systemPrompt ?? "", content: contentText });
        const next = completeQueue.length > 0 ? completeQueue.shift() : "[]";
        const text = typeof next === "function" ? await next(opts?.signal) : next;
        return { content: [{ type: "text", text }] };
      },
    },
    sessionManager: {
      getSessionId: () => opts.sessionId ?? "test-session",
    },
    ui: {
      notify: (message: string, type?: string) => {
        notifications.push({ message, type });
      },
      select: async (title: string, options: string[]) => {
        selectCalls.push({ title, options });
        return selectAnswers.length > 0 ? selectAnswers.shift() : undefined;
      },
      confirm: async (title: string, message: string) => {
        confirmCalls.push({ title, message });
        return confirmAnswers.length > 0 ? confirmAnswers.shift() : false;
      },
      input: async () => undefined,
      editor: async (title: string, prefill: string) => {
        editorCalls.push({ title, prefill });
        return prefill;
      },
      setStatus: (key: string, text: string | undefined) => {
        statuses[key] = text;
      },
    },
  };
  return {
    ctx,
    notifications,
    editorCalls,
    selectCalls,
    confirmCalls,
    statuses,
    completeCalls,
    completeQueue,
    confirmAnswers,
    selectAnswers,
    cwd: opts.cwd ?? process.cwd(),
    sessionId: opts.sessionId ?? "test-session",
  };
}

export interface TempEnv {
  dir: string;
  dbPath: string;
  agentDir: string;
  cwd: string;
}

const ENV_KEYS = [
  "PUNKYOU_DB", "PI_CODING_AGENT_DIR", "PUNKYOU_DISABLED", "HINDSIGHT_IGNORE",
  "PUNKYOU_API_URL", "PUNKYOU_API_KEY", "PUNKYOU_BANK", "PUNKYOU_MODEL",
];

export function setupEnv(): TempEnv {
  for (const key of ENV_KEYS) delete process.env[key];
  const dir = mkdtempSync(join(tmpdir(), "pul-test-"));
  const agentDirPath = join(dir, "agent");
  const cwd = join(dir, "proj");
  mkdirSync(agentDirPath, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  const dbPath = join(dir, "test.db");
  process.env.PUNKYOU_DB = dbPath;
  process.env.PI_CODING_AGENT_DIR = agentDirPath;
  return { dir, dbPath, agentDir: agentDirPath, cwd };
}

export function loadExtension(pi: FakePi): void {
  punkyouExtension(pi as unknown as ExtensionAPI);
}

export async function driveTurn(pi: FakePi, harness: CtxHarness, prompt: string, assistant: string): Promise<void> {
  await pi.emit("before_agent_start", { type: "before_agent_start", messageType: "user", prompt, systemPrompt: "" }, harness.ctx);
  await pi.emit("agent_end", { type: "agent_end", messages: [{ role: "assistant", content: assistant }] }, harness.ctx);
  await pi.emit("agent_settled", { type: "agent_settled", aborted: false }, harness.ctx);
}

export interface FakeFetchResponse {
  status: number;
  ok: boolean;
  json: () => Promise<unknown>;
}

export function fakeResponse(status: number, body: unknown): FakeFetchResponse {
  return {
    status,
    ok: status >= 200 && status < 300,
    json: async () => body,
  };
}

export interface FetchCall {
  url: string;
  method: string;
  body: string;
}

export function stubFetch(handler: (call: FetchCall) => FakeFetchResponse): { calls: FetchCall[]; restore: () => void } {
  const calls: FetchCall[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (url: unknown, init?: { method?: string; body?: unknown }) => {
    const call: FetchCall = {
      url: String(url),
      method: init && typeof init.method === "string" ? init.method : "GET",
      body: init && typeof init.body === "string" ? init.body : "",
    };
    calls.push(call);
    return handler(call);
  }) as typeof fetch;
  return {
    calls,
    restore: () => {
      globalThis.fetch = original;
    },
  };
}

export function jsonText(value: unknown): string {
  return JSON.stringify(value);
}

export function completedReceipt(): FakeFetchResponse {
  return fakeResponse(200, { status: "completed", success: true, async: false });
}