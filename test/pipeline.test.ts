import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Store } from "../store.ts";
import type { CandidateInput, RecordDetail, TurnRow } from "../store.ts";
import { HindsightClient, drainOutbox } from "../hindsight.ts";
import {
  FakePi,
  completedReceipt,
  driveTurn,
  fakeResponse,
  jsonText,
  loadExtension,
  makeCtx,
  setupEnv,
  stubFetch,
} from "./harness.ts";
import type { CtxHarness, TempEnv } from "./harness.ts";

interface PipelineSetup {
  env: TempEnv;
  pi: FakePi;
  harness: CtxHarness;
  store: Store;
}

function setupPipeline(completeQueue: (string | (() => string))[]): PipelineSetup {
  const env = setupEnv();
  const pre = new Store(env.dbPath);
  pre.setSetting("learning_enabled", "1");
  pre.close();
  const pi = new FakePi();
  const harness = makeCtx({ cwd: env.cwd, completeQueue });
  loadExtension(pi);
  const store = new Store(env.dbPath);
  return { env, pi, harness, store };
}

function seedTurn(store: Store, prompt: string, assistant: string): TurnRow {
  const turn = store.insertTurn("test-session", prompt);
  store.completeTurn(turn.turn_id, assistant);
  const row = store.getTurn(turn.turn_id);
  assert.ok(row);
  return row;
}

const TABS_CONTENT = "The user prefers tabs for indentation in Go files.";
const SPACES_CONTENT = "The user prefers spaces for indentation in Go files.";

function tabsCandidateJson(): string {
  return jsonText([
    {
      content: TABS_CONTENT,
      kind: "preference",
      subject: "Go indentation",
      relation: "is",
      value: "tabs",
      scope: "global",
      source_turn: 1,
      quote: "Always use tabs in Go files",
    },
  ]);
}

test("25 pending turns with max_turns 10 processed in 3 batches", async () => {
  const { pi, harness, store } = setupPipeline(["[]", "[]", "[]"]);
  for (let i = 0; i !== 25; i++) seedTurn(store, "task number " + i + " please", "done " + i);
  await pi.runCommand("session", harness.ctx);
  assert.equal(harness.completeCalls.length, 3);
  assert.equal(store.counts().turns.done, 25);
  store.close();
});

test("turn inserted during extraction processed in later batch", async () => {
  const { pi, harness, store } = setupPipeline([]);
  seedTurn(store, "first turn please help", "first reply");
  harness.completeQueue.push(() => {
    seedTurn(store, "second turn inserted mid extraction", "second reply");
    return "[]";
  });
  harness.completeQueue.push("[]");
  await pi.runCommand("session", harness.ctx);
  assert.equal(harness.completeCalls.length, 2);
  assert.equal(store.counts().turns.done, 2);
  store.close();
});

test("failed batch leaves its turns pending with attempts incremented", async () => {
  const { pi, harness, store } = setupPipeline(["not json at all"]);
  const seeded = seedTurn(store, "a turn that will fail extraction", "reply");
  await pi.runCommand("session", harness.ctx);
  const row = store.getTurn(seeded.turn_id);
  assert.ok(row);
  assert.equal(row.status, "pending");
  assert.equal(row.attempts, 1);
  assert.equal(store.counts().turns.done ?? 0, 0);
  store.close();
});

test("restart recovers processing turns via session_start", async () => {
  const env = setupEnv();
  const pre = new Store(env.dbPath);
  pre.setSetting("learning_enabled", "1");
  const seeded = seedTurn(pre, "turn stuck in processing", "reply");
  const claimed = pre.claimBatch(10);
  assert.equal(claimed.length, 1);
  assert.equal(pre.getTurn(seeded.turn_id)?.status, "processing");
  pre.close();
  const pi = new FakePi();
  const harness = makeCtx({ cwd: env.cwd, completeQueue: ["[]"] });
  loadExtension(pi);
  await pi.emit("session_start", { type: "session_start", reason: "startup" }, harness.ctx);
  await pi.runCommand("session", harness.ctx);
  const check = new Store(env.dbPath);
  assert.equal(check.getTurn(seeded.turn_id)?.status, "done");
  check.close();
});

test("re-running extraction over same turns yields zero new records", async () => {
  const { pi, harness, store } = setupPipeline([tabsCandidateJson()]);
  const stub = stubFetch(() => completedReceipt());
  try {
    const seeded = seedTurn(store, "Always use tabs in Go files please", "done");
    await pi.runCommand("session", harness.ctx);
    assert.equal(store.listRecords({}).length, 1);
    store.db.prepare("UPDATE turns SET status='pending', attempts=0, next_retry_at=NULL WHERE turn_id=?").run(seeded.turn_id);
    harness.completeQueue.push(tabsCandidateJson());
    await pi.runCommand("session", harness.ctx);
    const records = store.listRecords({});
    assert.equal(records.length, 1);
    assert.equal((records[0] as RecordDetail).revisions.length, 1);
  } finally {
    stub.restore();
    store.close();
  }
});

test("nomem turn is never captured", async () => {
  const { pi, harness, store } = setupPipeline([]);
  await driveTurn(pi, harness, "#nomem Always use tabs in Go files", "done");
  await pi.runCommand("session", harness.ctx);
  const turns = store.counts().turns;
  assert.equal(Object.keys(turns).length, 0);
  assert.equal(harness.completeCalls.length, 0);
  store.close();
});

test("HTTP 500 leaves outbox pending; retry completes it", async () => {
  const { pi, harness, store } = setupPipeline([tabsCandidateJson()]);
  let failing = true;
  const stub = stubFetch(() => (failing ? fakeResponse(500, {}) : completedReceipt()));
  try {
    seedTurn(store, "Always use tabs in Go files please", "done");
    await pi.runCommand("session", harness.ctx);
    const records = store.listRecords({});
    assert.equal(records.length, 1);
    assert.equal((records[0] as RecordDetail).status, "active");
    assert.equal(store.counts().outbox.pending, 1);
    assert.match(store.lastOutboxError() ?? "", /HTTP 500/);
    failing = false;
    await pi.runCommand("retry", harness.ctx);
    assert.equal(store.counts().outbox.completed, 1);
    assert.equal(store.counts().outbox.pending ?? 0, 0);
  } finally {
    stub.restore();
    store.close();
  }
});

test("202 Submitted is accepted not completed until GET verify matches", async () => {
  const env = setupEnv();
  const store = new Store(env.dbPath);
  try {
    store.applyCandidates(
      [
        {
          content: TABS_CONTENT,
          kind: "preference",
          subject: "Go indentation",
          relation: "is",
          value: "tabs",
          scope: "global",
          provenance: "user-stated",
          quote: "Always use tabs in Go files",
          stance: "supporting",
          turnId: "turn-1",
          sessionId: "s1",
        },
      ],
      [],
      {},
    );
    const client = new HindsightClient({ api_url: "http://hindsight.test", api_key: "testkey", bank: "punkyou" });
    const stub = stubFetch((call) => {
      if (call.method === "POST") return fakeResponse(202, { async: true });
      return fakeResponse(200, { document: { content: TABS_CONTENT } });
    });
    try {
      const first = await drainOutbox(store, client);
      assert.equal(first.accepted, 1);
      assert.equal(store.counts().outbox.accepted, 1);
      assert.equal(store.counts().outbox.completed ?? 0, 0);
      const second = await drainOutbox(store, client);
      assert.equal(second.completed, 1);
      assert.equal(store.counts().outbox.completed, 1);
      assert.equal(store.counts().outbox.accepted ?? 0, 0);
    } finally {
      stub.restore();
    }
  } finally {
    store.close();
  }
});

test("rev1 and rev2 outbox rows drained together send only rev2", async () => {
  const env = setupEnv();
  const store = new Store(env.dbPath);
  try {
    const base: CandidateInput = {
      content: TABS_CONTENT,
      kind: "preference",
      subject: "Go indentation",
      relation: "is",
      value: "tabs",
      scope: "global",
      provenance: "user-stated",
      quote: "Always use tabs in Go files",
      stance: "supporting",
      turnId: "turn-1",
      sessionId: "s1",
    };
    store.applyCandidates([base], [], {});
    store.applyCandidates([{ ...base, value: "spaces", content: SPACES_CONTENT, turnId: "turn-2" }], [], {});
    assert.equal(store.counts().outbox.pending, 2);
    const posts: string[] = [];
    const client = new HindsightClient(
      { api_url: "http://hindsight.test", api_key: "testkey", bank: "punkyou" },
      (async (_url: unknown, init?: { body?: unknown }) => {
        posts.push(typeof init?.body === "string" ? init.body : "");
        return completedReceipt();
      }) as typeof fetch,
    );
    const summary = await drainOutbox(store, client);
    assert.equal(summary.completed, 1);
    assert.equal(posts.length, 1);
    assert.match(posts[0] ?? "", /spaces/);
    assert.equal((posts[0] ?? "").includes("prefers tabs"), false);
    assert.equal(store.counts().outbox.completed, 1);
  } finally {
    store.close();
  }
});

test("shutdown budget aborts in-flight worker and turns remain recoverable", async () => {
  const env = setupEnv();
  writeFileSync(join(env.agentDir, "punkyou.json"), JSON.stringify({ shutdown_budget_ms: 100 }));
  const pre = new Store(env.dbPath);
  pre.setSetting("learning_enabled", "1");
  const seeded = seedTurn(pre, "Always use tabs in Go files please", "done");
  pre.close();
  const deferred = (signal?: AbortSignal) =>
    new Promise<string>((_resolve, reject) => {
      if (signal) {
        signal.addEventListener("abort", () => reject(new Error("aborted")));
      }
    });
  const pi = new FakePi();
  const harness = makeCtx({ cwd: env.cwd, completeQueue: [deferred] });
  loadExtension(pi);
  const withTimeout = async (promise: Promise<unknown>, ms: number): Promise<unknown> =>
    Promise.race([
      promise,
      new Promise<unknown>((_resolve, reject) => setTimeout(() => reject(new Error("hung")), ms).unref?.()),
    ]);
  // Real wall-clock timers are the subject here: shutdown_budget_ms is a genuine extension timer, so fake timers cannot drive it without stubbing global setTimeout.
  const sessionPromise = pi.runCommand("session", harness.ctx);
  await Promise.resolve();
  assert.equal(harness.completeCalls.length, 1);
  const started = Date.now();
  await withTimeout(pi.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, harness.ctx), 3000);
  assert.ok(2000 > Date.now() - started);
  await withTimeout(sessionPromise, 3000);
  const check = new Store(env.dbPath);
  try {
    const row = check.getTurn(seeded.turn_id);
    assert.ok(row);
    assert.equal(row.status, "pending");
    assert.equal(row.attempts, 0);
  } finally {
    check.close();
  }
});

test("aborted run preserves captured turn and extracts its correction", async () => {
  const { pi, harness, store } = setupPipeline([tabsCandidateJson()]);
  const stub = stubFetch(() => completedReceipt());
  try {
    await pi.emit(
      "before_agent_start",
      { type: "before_agent_start", messageType: "user", prompt: "Always use tabs in Go files please", systemPrompt: "" },
      harness.ctx,
    );
    await pi.emit("agent_end", { type: "agent_end", messages: [{ role: "assistant", content: "partial reply" }] }, harness.ctx);
    await pi.emit("agent_settled", { type: "agent_settled", aborted: true }, harness.ctx);
    await pi.runCommand("session", harness.ctx);
    assert.equal(store.counts().turns.done, 1);
    assert.equal(store.listRecords({}).length, 1);
  } finally {
    stub.restore();
    store.close();
  }
});

test("new prompt superseding an unsettled run preserves the previous turn", async () => {
  const { pi, harness, store } = setupPipeline(["[]"]);
  try {
    await pi.emit(
      "before_agent_start",
      { type: "before_agent_start", messageType: "user", prompt: "first correction: always use tabs", systemPrompt: "" },
      harness.ctx,
    );
    await pi.emit(
      "before_agent_start",
      { type: "before_agent_start", messageType: "user", prompt: "second request please", systemPrompt: "" },
      harness.ctx,
    );
    await pi.emit("agent_end", { type: "agent_end", messages: [{ role: "assistant", content: "second reply" }] }, harness.ctx);
    await pi.emit("agent_settled", { type: "agent_settled", aborted: false }, harness.ctx);
    await pi.runCommand("session", harness.ctx);
    assert.equal(store.counts().turns.done, 2);
  } finally {
    store.close();
  }
});

test("shutdown bounded when provider ignores abort; late settlement after shutdown harmless", async () => {
  // Real-clock budget is the subject (see above): the deadline race must
  // bound shutdown even though this model never settles and never aborts.
  const env = setupEnv();
  writeFileSync(join(env.agentDir, "punkyou.json"), JSON.stringify({ shutdown_budget_ms: 100 }));
  const pre = new Store(env.dbPath);
  pre.setSetting("learning_enabled", "1");
  const seeded = seedTurn(pre, "Always use tabs in Go files please", "done");
  pre.close();
  // late-resolving model defined below<string>(() => undefined);
  const pi = new FakePi();
  let resolveModel: (text: string) => void = () => undefined;
  const deferred = () => new Promise<string>((resolve) => {
    resolveModel = resolve;
  });
  const harness = makeCtx({ cwd: env.cwd, completeQueue: [deferred] });
  loadExtension(pi);
  const sessionPromise = pi.runCommand("session", harness.ctx);
  void sessionPromise;
  await Promise.resolve();
  assert.equal(harness.completeCalls.length, 1);
  const started = Date.now();
  await Promise.race([
    pi.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, harness.ctx),
    new Promise<unknown>((_resolve, reject) => setTimeout(() => reject(new Error("hung")), 3000).unref?.()),
  ]);
  assert.ok(2000 > Date.now() - started);
  resolveModel(tabsCandidateJson());
  await sessionPromise;
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  const check = new Store(env.dbPath);
  try {
    assert.equal(check.getTurn(seeded.turn_id)?.status, "processing");
    check.recoverProcessing();
    const row = check.getTurn(seeded.turn_id);
    assert.ok(row);
    assert.equal(row.status, "pending");
    assert.equal(row.attempts, 0);
    assert.equal(check.listRecords({}).length, 0);
  } finally {
    check.close();
  }
});

test("drain stops cleanly when store closes during in-flight retain", async () => {
  const env = setupEnv();
  const store = new Store(env.dbPath);
  try {
    store.applyCandidates(
      [
        {
          content: TABS_CONTENT,
          kind: "preference",
          subject: "Go indentation",
          relation: "is",
          value: "tabs",
          scope: "global",
          provenance: "user-stated",
          quote: "Always use tabs in Go files",
          stance: "supporting",
          turnId: "turn-1",
          sessionId: "s1",
        },
      ],
      [],
      {},
    );
    const client = new HindsightClient(
      { api_url: "http://hindsight.test", api_key: "testkey", bank: "punkyou" },
      (async () => {
        store.close();
        return completedReceipt();
      }) as unknown as typeof fetch,
    );
    const summary = await drainOutbox(store, client);
    assert.equal(summary.completed, 0);
  } finally {
    store.close();
  }
  const reopened = new Store(env.dbPath);
  try {
    assert.equal(reopened.counts().outbox.pending, 1);
  } finally {
    reopened.close();
  }
});

test("factory does no store I/O; database opens at session_start", async () => {
  const env = setupEnv();
  const pi = new FakePi();
  const harness = makeCtx({ cwd: env.cwd });
  loadExtension(pi);
  assert.equal(existsSync(env.dbPath), false);
  await pi.emit("session_start", { type: "session_start", reason: "startup" }, harness.ctx);
  assert.equal(existsSync(env.dbPath), true);
});
