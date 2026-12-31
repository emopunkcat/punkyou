import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { extractCandidates, ExtractionError } from "../learning.ts";
import type { ClassifiedCandidate, TurnLike } from "../learning.ts";
import { Store } from "../store.ts";
import type { CandidateOutcome } from "../store.ts";
import { jsonText } from "./harness.ts";

const turns: TurnLike[] = [
  { turn_id: "t1", session_id: "s1", prompt: "Always use tabs in Go files please", assistant: "Done, tabs it is." },
  { turn_id: "t2", session_id: "s1", prompt: "show me the backup status", assistant: "The backup vendor is Veeam and it completed last night." },
];

function callerReturning(text: string) {
  return async () => text;
}

function entry(overrides: { [key: string]: unknown }): string {
  return jsonText([
    {
      content: "The user prefers tabs in Go files.",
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

test("unparseable model output throws ExtractionError not empty", async () => {
  await assert.rejects(extractCandidates(callerReturning("this is not json"), turns, {}), ExtractionError);
});

test("model failure throws ExtractionError", async () => {
  const failing = async () => {
    throw new Error("upstream boom");
  };
  await assert.rejects(extractCandidates(failing, turns, {}), ExtractionError);
});

test("empty array is legitimate empty success", async () => {
  const out = await extractCandidates(callerReturning("[]"), turns, {});
  assert.deepEqual(out, []);
});

test("user quote yields user-stated with atomic fields", async () => {
  const out = await extractCandidates(callerReturning(entry({})), turns, {});
  assert.equal(out.length, 1);
  const first = out[0];
  assert.ok(first);
  assert.equal(first.provenance, "user-stated");
  assert.equal(first.subject, "Go indentation");
  assert.equal(first.relation, "is");
  assert.equal(first.value, "tabs");
  assert.equal(first.turnId, "t1");
});

test("assistant-only quote yields observed never user-stated", async () => {
  const out = await extractCandidates(
    callerReturning(
      entry({
        content: "The backup vendor is Veeam.",
        kind: "environment",
        subject: "backup vendor",
        relation: "is",
        value: "Veeam",
        source_turn: 2,
        quote: "backup vendor is Veeam",
      }),
    ),
    turns,
    {},
  );
  assert.equal(out.length, 1);
  assert.equal((out[0] as ClassifiedCandidate).provenance, "observed");
});

test("unverified quote yields inferred", async () => {
  const out = await extractCandidates(callerReturning(entry({ quote: "the user secretly loves purple dashboards" })), turns, {});
  assert.equal((out[0] as ClassifiedCandidate).provenance, "inferred");
});

test("negation cue downgrades user-stated to observed", async () => {
  const localTurns: TurnLike[] = [
    { turn_id: "t1", session_id: "s1", prompt: "don't use tabs, use spaces instead", assistant: "ok" },
  ];
  const out = await extractCandidates(
    callerReturning(entry({ quote: "don't use tabs" })),
    localTurns,
    {},
  );
  assert.equal((out[0] as ClassifiedCandidate).provenance, "observed");
});

test("quoted speech downgrades to observed", async () => {
  const localTurns: TurnLike[] = [
    { turn_id: "t1", session_id: "s1", prompt: "she said 'always ship on Friday' loudly", assistant: "noted" },
  ];
  const out = await extractCandidates(
    callerReturning(
      entry({
        content: "The user ships on Fridays.",
        subject: "ship day",
        value: "Friday",
        quote: "always ship on Friday",
      }),
    ),
    localTurns,
    {},
  );
  assert.equal((out[0] as ClassifiedCandidate).provenance, "observed");
});

test("temporary marker sets expires_at from now plus days", async () => {
  const localTurns: TurnLike[] = [
    { turn_id: "t1", session_id: "s1", prompt: "For now use the staging endpoint please", assistant: "staging" },
  ];
  const out = await extractCandidates(
    callerReturning(
      entry({
        content: "For now the user uses the staging endpoint.",
        subject: "api endpoint",
        value: "staging",
        quote: "For now use the staging endpoint",
      }),
    ),
    localTurns,
    { now: "2026-01-01T00:00:00.000Z", temporaryDays: 7 },
  );
  assert.equal((out[0] as ClassifiedCandidate).expiresAt, "2026-01-08T00:00:00.000Z");
});

test("project scope records scope_key equal to cwd in store", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pul-extract-"));
  const store = new Store(join(dir, "test.db"));
  try {
    const out = await extractCandidates(callerReturning(entry({ scope: "project" })), turns, {});
    const outcomes = store.applyCandidates(out, ["t1"], { cwd: "/some/project" });
    assert.equal(outcomes[0]?.outcome, "created");
    const detail = store.getRecord((outcomes[0] as CandidateOutcome).recordId);
    assert.ok(detail);
    assert.equal(detail.scope_key, "/some/project");
  } finally {
    store.close();
  }
});