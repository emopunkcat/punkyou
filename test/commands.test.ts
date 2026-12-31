import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Store } from "../store.ts";
import type { CandidateInput, RecordDetail } from "../store.ts";
import {
  FakePi,
  loadExtension,
  makeCtx,
  setupEnv,
} from "./harness.ts";
import type { CtxHarness, TempEnv } from "./harness.ts";

interface CommandsSetup {
  env: TempEnv;
  pi: FakePi;
  harness: CtxHarness;
  store: Store;
}

function setupCommands(enabled: boolean): CommandsSetup {
  const env = setupEnv();
  const pre = new Store(env.dbPath);
  if (enabled) pre.setSetting("learning_enabled", "1");
  pre.close();
  const pi = new FakePi();
  const harness = makeCtx({ cwd: env.cwd });
  loadExtension(pi);
  const store = new Store(env.dbPath);
  return { env, pi, harness, store };
}

function seedRecord(store: Store, overrides: Partial<CandidateInput> = {}): string {
  const candidate: CandidateInput = {
    content: "The user prefers tabs for indentation.",
    kind: "preference",
    subject: "editor indentation",
    relation: "is",
    value: "tabs",
    scope: "global",
    provenance: "observed",
    quote: "Always use tabs",
    stance: "supporting",
    turnId: "turn-1",
    sessionId: "s1",
    ...overrides,
  };
  const outcomes = store.applyCandidates([candidate], [], {});
  const first = outcomes[0];
  assert.ok(first);
  return first.recordId;
}

test("status fields present", async () => {
  const { pi, harness, store } = setupCommands(false);
  try {
    await pi.runCommand("status", harness.ctx);
    const text = harness.notifications.map((n) => n.message).join("\n");
    assert.match(text, /opt-in:/);
    assert.match(text, /paused:/);
    assert.match(text, /turns:/);
    assert.match(text, /records:/);
  } finally {
    store.close();
  }
});

test("optin confirm yes sets flags, second confirm controls inference", async () => {
  const { pi, harness, store } = setupCommands(false);
  harness.confirmAnswers.push(true, false);
  await pi.runCommand("optin", harness.ctx);
  assert.equal(store.getSetting("learning_enabled"), "1");
  assert.equal(store.getSetting("allow_inference"), "0");
  store.close();
});

test("optin confirm no leaves learning off", async () => {
  const { pi, harness, store } = setupCommands(false);
  harness.confirmAnswers.push(false);
  await pi.runCommand("optin", harness.ctx);
  assert.equal(store.getSetting("learning_enabled") ?? "0", "0");
  store.close();
});

test("optin with inference yes sets allow_inference", async () => {
  const { pi, harness, store } = setupCommands(false);
  harness.confirmAnswers.push(true, true);
  await pi.runCommand("optin", harness.ctx);
  assert.equal(store.getSetting("allow_inference"), "1");
  store.close();
});

test("pause and resume persist across store reopen", async () => {
  const { env, pi, harness } = setupCommands(true);
  await pi.runCommand("pause", harness.ctx);
  const reopened = new Store(env.dbPath);
  assert.equal(reopened.getSetting("paused"), "1");
  reopened.close();
  await pi.runCommand("resume", harness.ctx);
  const reopened2 = new Store(env.dbPath);
  assert.equal(reopened2.getSetting("paused"), "0");
  reopened2.close();
});

test("confirm flips provenance to user-confirmed", async () => {
  const { pi, harness, store } = setupCommands(true);
  try {
    const recordId = seedRecord(store);
    await pi.runCommand("confirm " + recordId.slice(0, 8), harness.ctx);
    const detail = store.getRecord(recordId);
    assert.ok(detail);
    assert.equal(detail.current_revision?.provenance, "user-confirmed");
  } finally {
    store.close();
  }
});

test("correct adds revision with actor user", async () => {
  const { pi, harness, store } = setupCommands(true);
  try {
    const recordId = seedRecord(store);
    const before = (store.getRecord(recordId) as RecordDetail).revisions.length;
    await pi.runCommand("correct " + recordId.slice(0, 8) + " spaces", harness.ctx);
    const detail = store.getRecord(recordId);
    assert.ok(detail);
    assert.equal(detail.revisions.length, before + 1);
    const current = detail.current_revision;
    assert.ok(current);
    assert.equal(current.actor, "user");
    assert.equal(current.provenance, "user-confirmed");
    assert.match(current.content, /spaces/);
  } finally {
    store.close();
  }
});

test("reject excludes record from injection", async () => {
  const { pi, harness, store } = setupCommands(true);
  try {
    const recordId = seedRecord(store, { provenance: "user-stated" });
    await pi.runCommand("reject " + recordId.slice(0, 8), harness.ctx);
    assert.equal((store.getRecord(recordId) as RecordDetail).status, "rejected");
    assert.equal(store.listActiveForInjection({ cwd: "/anywhere" }).length, 0);
  } finally {
    store.close();
  }
});

test("forget requires confirm and hard-deletes record", async () => {
  const { pi, harness, store } = setupCommands(true);
  try {
    const recordId = seedRecord(store);
    harness.confirmAnswers.push(false);
    await pi.runCommand("forget " + recordId.slice(0, 8), harness.ctx);
    assert.ok(store.getRecord(recordId));
    harness.confirmAnswers.push(true);
    await pi.runCommand("forget " + recordId.slice(0, 8), harness.ctx);
    assert.equal(store.getRecord(recordId), null);
    assert.equal(store.listRecords({}).length, 0);
  } finally {
    store.close();
  }
});

test("export writes 0600 JSON with matching counts", async () => {
  const { env, pi, harness, store } = setupCommands(true);
  try {
    seedRecord(store);
    seedRecord(store, { subject: "daily shell", relation: "is", value: "fish", content: "The user prefers fish.", turnId: "turn-2" });
    await pi.runCommand("export", harness.ctx);
    const path = join(env.agentDir, "punkyou-export.json");
    const stat = statSync(path);
    assert.equal((stat.mode & 0o777).toString(8), "600");
    const parsed = JSON.parse(readFileSync(path, "utf-8")) as { records: unknown[] };
    assert.equal(parsed.records.length, store.exportAll().length);
    assert.equal(parsed.records.length, 2);
  } finally {
    store.close();
  }
});

test("why lists a prior injection", async () => {
  const { env, pi, harness, store } = setupCommands(true);
  try {
    const recordId = seedRecord(store, { provenance: "user-stated" });
    const ctxHarness = makeCtx({ cwd: env.cwd });
    await pi.emit("context", { type: "context", messages: [{ role: "user", content: "write code with editor" }] }, ctxHarness.ctx);
    harness.notifications.length = 0;
    await pi.runCommand("why " + recordId.slice(0, 8), harness.ctx);
    const text = harness.notifications.map((n) => n.message).join("\n");
    assert.match(text, /turn_seq=/);
  } finally {
    store.close();
  }
});

test("unknown subcommand notifies usage", async () => {
  const { pi, harness, store } = setupCommands(true);
  try {
    await pi.runCommand("bogusverb", harness.ctx);
    const text = harness.notifications.map((n) => n.message).join("\n");
    assert.match(text, /usage: \/punkyou/);
    assert.match(text, /forget-all/);
  } finally {
    store.close();
  }
});

test("correct with ambiguous prefix edits nothing and reports ambiguity", async () => {
  const { pi, harness, store } = setupCommands(true);
  try {
    const insert = store.db.prepare(
      "INSERT INTO records(id,lineage_key,kind,subject_key,relation_key,scope_key,single_valued,status,hypothesis,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
    );
    const stamp = "2026-01-01T00:00:00.000Z";
    insert.run("sharedprefix-aaaa-0001", "lineage-a", "preference", "a", "is", "global", 1, "active", 0, stamp, stamp);
    insert.run("sharedprefix-bbbb-0002", "lineage-b", "preference", "b", "is", "global", 1, "active", 0, stamp, stamp);
    await pi.runCommand("correct sharedprefix spaces", harness.ctx);
    const text = harness.notifications.map((n) => n.message).join("\n");
    assert.match(text, /ambiguous record prefix/);
    const revisions = store.db.prepare("SELECT COUNT(*) AS c FROM revisions").get() as { c: number };
    assert.equal(Number(revisions.c), 0);
  } finally {
    store.close();
  }
});

test("unopenable store surfaces at session_start and status reports unavailable", async () => {
  const env = setupEnv();
  writeFileSync(join(env.dir, "blocker"), "not a directory");
  process.env.PUNKYOU_DB = join(env.dir, "blocker", "db.db");
  const pi = new FakePi();
  const harness = makeCtx({ cwd: env.cwd });
  loadExtension(pi);
  await pi.emit("session_start", { type: "session_start", reason: "startup" }, harness.ctx);
  const warned = harness.notifications.map((n) => n.message).join("\n");
  assert.match(warned, /SQLite store unavailable/);
  harness.notifications.length = 0;
  await pi.runCommand("status", harness.ctx);
  const statusText = harness.notifications.map((n) => n.message).join("\n");
  assert.match(statusText, /store: unavailable/);
});

test("review walks unconfirmed records keep reject skip in order", async () => {
  const { pi, harness, store } = setupCommands(true);
  try {
    const hypId = seedRecord(store, {
      kind: "hypothesis",
      provenance: "inferred",
      subject: "risk tolerance",
      relation: "is possibly",
      value: "high",
      content: "The user may tolerate risk.",
      turnId: "turn-hyp",
    });
    const bId = seedRecord(store, {
      subject: "topic b",
      relation: "is",
      value: "value b",
      content: "Topic b is value b.",
      turnId: "turn-b",
    });
    const cId = seedRecord(store, {
      subject: "topic c",
      relation: "is",
      value: "value c",
      content: "Topic c is value c.",
      turnId: "turn-c",
    });
    const hyp = store.getRecord(hypId);
    assert.ok(hyp);
    assert.equal(hyp.status, "candidate");
    store.db.prepare("UPDATE records SET updated_at='2026-01-01T00:00:00.000Z' WHERE id=?").run(bId);
    store.db.prepare("UPDATE records SET updated_at='2026-01-02T00:00:00.000Z' WHERE id=?").run(cId);
    store.db.prepare("UPDATE records SET updated_at='2026-01-03T00:00:00.000Z' WHERE id=?").run(hypId);
    harness.selectAnswers.push("keep", "reject", "skip");
    await pi.runCommand("review", harness.ctx);
    assert.deepEqual(
      harness.editorCalls.map((call) => call.title),
      ["Review 1/3 · risk tolerance", "Review 2/3 · topic b", "Review 3/3 · topic c"],
    );
    const hypAfter = store.getRecord(hypId);
    assert.ok(hypAfter);
    assert.equal(hypAfter.status, "active");
    assert.equal(hypAfter.current_revision?.provenance, "user-confirmed");
    assert.equal((store.getRecord(bId) as RecordDetail).status, "rejected");
    const cAfter = store.getRecord(cId);
    assert.ok(cAfter);
    assert.equal(cAfter.status, "active");
    assert.equal(cAfter.current_revision?.provenance, "observed");
    const text = harness.notifications.map((n) => n.message).join("\n");
    assert.match(text, /review: kept=1 rejected=1 corrected=0 skipped=1 errors=0 remaining=0/);
  } finally {
    store.close();
  }
});

test("review correct path writes user correction", async () => {
  const { pi, harness, store } = setupCommands(true);
  try {
    const recordId = seedRecord(store);
    harness.selectAnswers.push("correct");
    harness.inputAnswers.push("spaces");
    await pi.runCommand("review", harness.ctx);
    const detail = store.getRecord(recordId);
    assert.ok(detail);
    assert.equal(detail.current_revision?.value, "spaces");
    assert.equal(detail.current_revision?.actor, "user");
    const text = harness.notifications.map((n) => n.message).join("\n");
    assert.match(text, /corrected=1/);
  } finally {
    store.close();
  }
});

test("review stop leaves queue untouched with remaining count", async () => {
  const { pi, harness, store } = setupCommands(true);
  try {
    seedRecord(store, { subject: "topic b", content: "Topic b is value b.", turnId: "turn-b" });
    seedRecord(store, { subject: "topic c", content: "Topic c is value c.", turnId: "turn-c" });
    harness.selectAnswers.push("stop");
    await pi.runCommand("review", harness.ctx);
    assert.equal(store.listRecords({}).filter((r) => r.status === "active").length, 2);
    const text = harness.notifications.map((n) => n.message).join("\n");
    assert.match(text, /kept=0 rejected=0 corrected=0 skipped=0 errors=0 remaining=2/);
  } finally {
    store.close();
  }
});

test("review with empty queue notifies nothing to review", async () => {
  const { pi, harness, store } = setupCommands(true);
  try {
    await pi.runCommand("review", harness.ctx);
    const text = harness.notifications.map((n) => n.message).join("\n");
    assert.match(text, /nothing to review/);
    assert.equal(harness.selectCalls.length, 0);
    assert.equal(harness.editorCalls.length, 0);
  } finally {
    store.close();
  }
});
