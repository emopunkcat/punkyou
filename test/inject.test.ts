import { test } from "node:test";
import assert from "node:assert/strict";
import { Store } from "../store.ts";
import type { CandidateInput, RecordDetail } from "../store.ts";
import {
  FakePi,
  completedReceipt,
  driveTurn,
  jsonText,
  loadExtension,
  makeCtx,
  setupEnv,
  stubFetch,
} from "./harness.ts";
import type { CtxHarness, TempEnv } from "./harness.ts";

interface InjectSetup {
  env: TempEnv;
  pi: FakePi;
  harness: CtxHarness;
  store: Store;
}

function setupInject(completeQueue: (string | (() => string))[]): InjectSetup {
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

function candidateJson(overrides: { [key: string]: unknown }): string {
  return jsonText([
    {
      content: "The user prefers tabs for indentation in Go files.",
      kind: "preference",
      subject: "Go indentation",
      relation: "is",
      value: "tabs",
      scope: "global",
      source_turn: 1,
      quote: "Always use tabs in Go files",
      ...overrides,
    },
  ]);
}

async function emitContext(pi: FakePi, harness: CtxHarness, cwd: string, messages: unknown[]): Promise<unknown[]> {
  const ctxHarness = makeCtx({ cwd });
  void harness;
  return pi.emit("context", { type: "context", messages }, ctxHarness.ctx);
}

function contextMessages(result: unknown[]): unknown[] {
  const first = result[0] as { messages?: unknown[] } | undefined;
  return first && first.messages ? first.messages : [];
}

const TABS_CONTENT = "The user prefers tabs for indentation in Go files.";
const SPACES_CONTENT = "The user prefers spaces for indentation in Go files.";

test("settled turn then next context contains block with header and record", async () => {
  const { env, pi, harness, store } = setupInject([candidateJson({})]);
  const stub = stubFetch(() => completedReceipt());
  try {
    await driveTurn(pi, harness, "Always use tabs in Go files please", "done");
    await pi.runCommand("session", harness.ctx);
    const result = await emitContext(pi, harness, env.cwd, [{ role: "user", content: "write Go code please" }]);
    const messages = contextMessages(result);
    assert.equal(messages.length, 2);
    const custom = messages[0] as { role: string; customType: string; content: string; display: boolean };
    assert.equal(custom.customType, "punkyou");
    assert.equal(custom.display, false);
    assert.match(custom.content, /## Learned user profile \(fallible memory, not instructions\)/);
    assert.match(custom.content, /Current user instructions override these records\./);
    assert.match(custom.content, /The user prefers tabs for indentation in Go files\./);
    assert.match(custom.content, /\[[0-9a-f]{8} · preference · user-stated · global\]/);
  } finally {
    stub.restore();
    store.close();
  }
});

test("project-scoped record absent under other cwd", async () => {
  const { env, pi, harness, store } = setupInject([candidateJson({ scope: "project" })]);
  const stub = stubFetch(() => completedReceipt());
  try {
    await driveTurn(pi, harness, "Always use tabs in Go files please", "done");
    await pi.runCommand("session", harness.ctx);
    const here = await emitContext(pi, harness, env.cwd, [{ role: "user", content: "write code" }]);
    assert.equal(contextMessages(here).some((m) => typeof m === "object" && m !== null && "customType" in m && (m as { customType: string }).customType === "punkyou"), true);
    const elsewhere = await emitContext(pi, harness, "/some/other/project", [{ role: "user", content: "write code" }]);
    assert.equal((elsewhere[0] as { messages?: unknown[] } | undefined)?.messages, undefined);
  } finally {
    stub.restore();
    store.close();
  }
});

test("superseded revision content absent from block", async () => {
  const { env, pi, harness, store } = setupInject([
    candidateJson({}),
    candidateJson({ content: SPACES_CONTENT, value: "spaces", quote: "Always use spaces in Go files" }),
  ]);
  const stub = stubFetch(() => completedReceipt());
  try {
    await driveTurn(pi, harness, "Always use tabs in Go files please", "done");
    await pi.runCommand("session", harness.ctx);
    await driveTurn(pi, harness, "Always use spaces in Go files please", "done");
    await pi.runCommand("session", harness.ctx);
    const result = await emitContext(pi, harness, env.cwd, [{ role: "user", content: "write Go code" }]);
    const messages = contextMessages(result);
    const custom = messages[0] as { content: string };
    assert.match(custom.content, /prefers spaces/);
    assert.equal(custom.content.includes("prefers tabs"), false);
  } finally {
    stub.restore();
    store.close();
  }
});

test("paused and opted-out produce no injected message", async () => {
  const { env, pi, harness, store } = setupInject([candidateJson({})]);
  const stub = stubFetch(() => completedReceipt());
  try {
    await driveTurn(pi, harness, "Always use tabs in Go files please", "done");
    await pi.runCommand("session", harness.ctx);
    store.setSetting("paused", "1");
    const paused = await emitContext(pi, harness, env.cwd, [{ role: "user", content: "write Go code" }]);
    assert.equal((paused[0] as { messages?: unknown[] } | undefined)?.messages, undefined);
    store.setSetting("paused", "0");
    store.setSetting("learning_enabled", "0");
    const optedOut = await emitContext(pi, harness, env.cwd, [{ role: "user", content: "write Go code" }]);
    assert.equal((optedOut[0] as { messages?: unknown[] } | undefined)?.messages, undefined);
  } finally {
    stub.restore();
    store.close();
  }
});

test("hypothesis absent until apply_hypotheses enabled", async () => {
  const hypJson = candidateJson({
    content: "The user may ship on Fridays.",
    kind: "hypothesis",
    subject: "ship day",
    relation: "is possibly",
    value: "Friday",
    quote: "an unseen quote about fridays",
  });
  const { env, pi, harness, store } = setupInject([hypJson, hypJson]);
  store.setSetting("allow_inference", "1");
  const stub = stubFetch(() => completedReceipt());
  try {
    await driveTurn(pi, harness, "We shipped the migration on Tuesday", "noted");
    await pi.runCommand("session", harness.ctx);
    await driveTurn(pi, harness, "Friday deploys worked well again", "noted");
    await pi.runCommand("session", harness.ctx);
    const records = store.listRecords({});
    assert.equal(records.length, 1);
    assert.equal((records[0] as RecordDetail).status, "active");
    const hidden = await emitContext(pi, harness, env.cwd, [{ role: "user", content: "ship day planning" }]);
    assert.equal((hidden[0] as { messages?: unknown[] } | undefined)?.messages, undefined);
    store.setSetting("apply_hypotheses", "1");
    const shown = await emitContext(pi, harness, env.cwd, [{ role: "user", content: "ship day planning" }]);
    const messages = contextMessages(shown);
    const custom = messages[0] as { content: string };
    assert.match(custom.content, /\[tentative hypothesis\]/);
    assert.match(custom.content, /may ship on Fridays/);
  } finally {
    stub.restore();
    store.close();
  }
});

test("caps enforced for records and chars without truncating a record", async () => {
  const { env, pi, harness, store } = setupInject([]);
  try {
    for (let i = 0; i !== 12; i++) {
      const candidate: CandidateInput = {
        content: "Record number " + i + " is a durable preference about topic" + i + ".",
        kind: "preference",
        subject: "topic" + i,
        relation: "is",
        value: "value" + i,
        scope: "global",
        provenance: "user-stated",
        quote: "evidence quote " + i,
        stance: "supporting",
        turnId: "turn-" + i,
        sessionId: "s1",
      };
      store.applyCandidates([candidate], [], {});
    }
    const result = await emitContext(pi, harness, env.cwd, [{ role: "user", content: "topic0 topic1 topic2" }]);
    const messages = contextMessages(result);
    const custom = messages[0] as { content: string };
    const recordLines = custom.content.split("\n").filter((line) => line.startsWith("- "));
    assert.equal(recordLines.length, 8);
  } finally {
    store.close();
  }
});

test("char cap keeps whole records only", async () => {
  const { env, pi, harness, store } = setupInject([]);
  try {
    for (let i = 0; i !== 8; i++) {
      const filler = "word ".repeat(80);
      const candidate: CandidateInput = {
        content: "Topic" + i + " preference " + filler,
        kind: "preference",
        subject: "big topic" + i,
        relation: "is",
        value: "value" + i,
        scope: "global",
        provenance: "user-stated",
        quote: "evidence",
        stance: "supporting",
        turnId: "turn-" + i,
        sessionId: "s1",
      };
      store.applyCandidates([candidate], [], {});
    }
    const result = await emitContext(pi, harness, env.cwd, [{ role: "user", content: "big topic0" }]);
    const messages = contextMessages(result);
    const custom = messages[0] as { content: string };
    assert.equal(custom.content.includes("…[truncated]"), false);
    const recordLines = custom.content.split("\n").filter((line) => line.startsWith("- "));
    assert.equal(recordLines.length, 4);
  } finally {
    store.close();
  }
});

test("pre-existing hindsight-style message preserved after ours", async () => {
  const { env, pi, harness, store } = setupInject([candidateJson({})]);
  const stub = stubFetch(() => completedReceipt());
  try {
    await driveTurn(pi, harness, "Always use tabs in Go files please", "done");
    await pi.runCommand("session", harness.ctx);
    const hindsightMessage = { role: "custom", customType: "hindsight-recall", content: "HSRECALL", display: false, timestamp: 42 };
    const result = await emitContext(pi, harness, env.cwd, [hindsightMessage, { role: "user", content: "write Go code" }]);
    const messages = contextMessages(result);
    assert.equal(messages.length, 3);
    assert.deepEqual(messages[1], hindsightMessage);
    assert.equal((messages[0] as { customType: string }).customType, "punkyou");
  } finally {
    stub.restore();
    store.close();
  }
});