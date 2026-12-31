import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { AmbiguousRecordIdError, Store } from "../store.ts";
import type { CandidateInput, CandidateOutcome, InjectionCandidate, RecordDetail } from "../store.ts";

function makeDb(): string {
  return join(mkdtempSync(join(tmpdir(), "pul-store-")), "test.db");
}

function cand(overrides: PartialCandidate): CandidateInput {
  return {
    content: "The user prefers tabs for indentation.",
    kind: "preference",
    subject: "editor indentation",
    relation: "is",
    value: "tabs",
    scope: "global",
    provenance: "user-stated",
    quote: "Always use tabs",
    stance: "supporting",
    turnId: "turn-1",
    sessionId: "s1",
    ...overrides,
  };
}

type PartialCandidate = Partial<CandidateInput>;

test("single-valued A to B to A is 3 revisions on one lineage, latest wins", () => {
  const store = new Store(makeDb());
  try {
    store.applyCandidates([cand({})], [], {});
    store.applyCandidates([cand({ value: "spaces", content: "The user prefers spaces for indentation.", turnId: "turn-2" })], [], {});
    store.applyCandidates([cand({ turnId: "turn-3" })], [], {});
    const records = store.listRecords({});
    assert.equal(records.length, 1);
    const detail = records[0];
    assert.ok(detail);
    assert.equal(detail.revisions.length, 3);
    const current = detail.current_revision;
    assert.ok(current);
    assert.equal(current.value, "tabs");
    const active = store.listActiveForInjection({ cwd: "/anywhere" });
    assert.equal(active.length, 1);
    assert.match((active[0] as InjectionCandidate).content, /tabs/);
  } finally {
    store.close();
  }
});

test("multi-valued same subject and relation keeps 2 lineages", () => {
  const store = new Store(makeDb());
  try {
    store.applyCandidates(
      [
        cand({ kind: "relation", subject: "backup", relation: "vendor is", value: "Veeam", content: "The backup vendor is Veeam." }),
        cand({ kind: "relation", subject: "backup", relation: "vendor is", value: "Rubrik", content: "The backup vendor is Rubrik.", turnId: "turn-2" }),
      ],
      [],
      {},
    );
    assert.equal(store.listRecords({}).length, 2);
  } finally {
    store.close();
  }
});

test("exact duplicate adds evidence only, no new revision", () => {
  const store = new Store(makeDb());
  try {
    store.applyCandidates([cand({})], [], {});
    const outcomes = store.applyCandidates([cand({ turnId: "turn-2" })], [], {});
    assert.equal(outcomes[0]?.outcome, "duplicate");
    const detail = store.listRecords({})[0];
    assert.ok(detail);
    assert.equal(detail.revisions.length, 1);
    assert.equal(detail.evidence.length, 2);
    assert.equal(detail.supporting, 2);
  } finally {
    store.close();
  }
});

test("hypothesis held candidate on 1 turn, active on 2nd distinct turn", () => {
  const store = new Store(makeDb());
  try {
    const hyp = cand({ kind: "hypothesis", provenance: "inferred", subject: "risk tolerance", relation: "is possibly", value: "high", content: "The user may tolerate risk." });
    const first = store.applyCandidates([hyp], [], { allowInference: true });
    assert.equal(first[0]?.outcome, "held-candidate");
    let detail = store.listRecords({})[0];
    assert.ok(detail);
    assert.equal(detail.status, "candidate");
    const second = store.applyCandidates([cand({ kind: "hypothesis", provenance: "inferred", subject: "risk tolerance", relation: "is possibly", value: "high", content: "The user may tolerate risk.", turnId: "turn-2" })], [], { allowInference: true });
    assert.equal(second[0]?.outcome, "duplicate");
    const promoted = store.getRecord(detail.id);
    assert.ok(promoted);
    assert.equal(promoted.status, "active");
  } finally {
    store.close();
  }
});

test("contrary evidence at least supporting demotes active to candidate", () => {
  const store = new Store(makeDb());
  try {
    store.applyCandidates([cand({})], [], {});
    store.applyCandidates([cand({ stance: "contrary", turnId: "turn-2", quote: "actually spaces are better" })], [], {});
    const detail = store.listRecords({})[0];
    assert.ok(detail);
    assert.equal(detail.status, "candidate");
    assert.equal(detail.contrary, 1);
    assert.equal(detail.supporting, 1);
  } finally {
    store.close();
  }
});

test("expired record excluded after sweep", () => {
  const store = new Store(makeDb());
  try {
    store.applyCandidates([cand({ expiresAt: "2020-01-01T00:00:00.000Z" })], [], {});
    assert.equal(store.listActiveForInjection({ cwd: "/x" }).length, 1);
    store.expireSweep("2026-01-01T00:00:00.000Z");
    assert.equal(store.listActiveForInjection({ cwd: "/x" }).length, 0);
    assert.equal((store.listRecords({})[0] as RecordDetail).status, "expired");
  } finally {
    store.close();
  }
});

test("forget hard-deletes record revisions and evidence", () => {
  const store = new Store(makeDb());
  try {
    const outcomes = store.applyCandidates([cand({})], [], {});
    const recordId = (outcomes[0] as CandidateOutcome).recordId;
    assert.equal(store.forgetRecord(recordId), 1);
    assert.equal(store.getRecord(recordId), null);
    assert.equal(store.listRecords({}).length, 0);
    const revisions = store.db.prepare("SELECT COUNT(*) AS c FROM revisions").get() as { c: number };
    assert.equal(Number(revisions.c), 0);
  } finally {
    store.close();
  }
});

test("reopen drops legacy outbox and deletions tables", () => {
  const path = makeDb();
  const first = new Store(path);
  first.db.exec("CREATE TABLE outbox (id TEXT)");
  first.db.exec("CREATE TABLE deletions (document_id TEXT)");
  first.close();
  const second = new Store(path);
  try {
    const names = second.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('outbox','deletions')").all() as unknown as { name: string }[];
    assert.deepEqual(names, []);
    assert.equal(second.counts().records.active ?? 0, 0);
  } finally {
    second.close();
  }
});

test("two Store instances interleave writes without lost revisions", () => {
  const path = makeDb();
  const a = new Store(path);
  const b = new Store(path);
  try {
    a.applyCandidates([cand({})], [], {});
    b.applyCandidates([cand({ value: "spaces", content: "The user prefers spaces for indentation.", turnId: "turn-2" })], [], {});
    a.applyCandidates([cand({ turnId: "turn-3" })], [], {});
    b.applyCandidates([cand({ value: "spaces", content: "The user prefers spaces for indentation.", turnId: "turn-4" })], [], {});
    const detail = a.listRecords({})[0];
    assert.ok(detail);
    assert.equal(detail.revisions.length, 4);
    assert.equal(detail.current_revision?.revision_no, 4);
  } finally {
    a.close();
    b.close();
  }
});

test("ambiguous record prefix rejected; exact and unique prefixes resolve", () => {
  const store = new Store(makeDb());
  try {
    const insert = store.db.prepare(
      "INSERT INTO records(id,lineage_key,kind,subject_key,relation_key,scope_key,single_valued,status,hypothesis,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
    );
    const stamp = "2026-01-01T00:00:00.000Z";
    insert.run("sharedprefix-aaaa-0001", "lineage-a", "preference", "a", "is", "global", 1, "active", 0, stamp, stamp);
    insert.run("sharedprefix-bbbb-0002", "lineage-b", "preference", "b", "is", "global", 1, "active", 0, stamp, stamp);
    assert.throws(() => store.resolveRecordId("sharedprefix"), AmbiguousRecordIdError);
    assert.throws(() => store.correctRecord("sharedprefix", "spaces"), AmbiguousRecordIdError);
    assert.throws(() => store.confirmRecord("sharedprefix"), AmbiguousRecordIdError);
    assert.equal(store.resolveRecordId("sharedprefix-aaaa-0001"), "sharedprefix-aaaa-0001");
    assert.equal(store.resolveRecordId("sharedprefix-aaaa"), "sharedprefix-aaaa-0001");
    assert.equal(store.resolveRecordId("%"), null);
  } finally {
    store.close();
  }
});

test("close and reopen persists all rows", () => {
  const path = makeDb();
  const first = new Store(path);
  const outcomes = first.applyCandidates([cand({})], [], {});
  const recordId = (outcomes[0] as CandidateOutcome).recordId;
  first.close();
  const second = new Store(path);
  try {
    const detail = second.getRecord(recordId);
    assert.ok(detail);
    assert.equal(detail.revisions.length, 1);
    assert.equal(detail.evidence.length, 1);
  } finally {
    second.close();
  }
});