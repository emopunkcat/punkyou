/**
 * SQLite canonical store (node:sqlite, DatabaseSync). WAL + synchronous=FULL
 * + busy_timeout + foreign_keys. All mutations run in BEGIN IMMEDIATE
 * transactions; revision inserts verify revision_no = current+1.
 *
 * SQLite is the source of truth. Hindsight is only a projection via the
 * outbox table; injection never reads Hindsight.
 */
import { DatabaseSync } from "node:sqlite";
import { chmodSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { redact, redactTruncate } from "./redact.ts";
import { buildRetainItem, documentIdFor } from "./hindsight.ts";

export class RevisionConflict extends Error {}

/** Thrown when an id prefix matches more than one record; callers must not silently pick the first. */
export class AmbiguousRecordIdError extends Error {}

export type RecordKind = "preference" | "correction" | "environment" | "decision" | "relation" | "pattern" | "style" | "hypothesis";
export type Provenance = "user-stated" | "observed" | "inferred" | "user-confirmed";
export type RecordStatus = "candidate" | "active" | "rejected" | "expired";

export const SINGLE_VALUED_KINDS = ["preference", "correction", "environment", "decision"];

export interface CandidateInput {
  content: string;
  kind: RecordKind;
  subject: string;
  relation: string;
  value: string;
  scope: string;
  scopeKey?: string;
  provenance: Provenance;
  expiresAt?: string | null;
  quote?: string;
  stance?: string;
  turnId?: string;
  sessionId?: string;
  sourceTurn?: number;
}

export interface ApplyOptions {
  cwd?: string;
  now?: string;
  allowInference?: boolean;
}

export interface CandidateOutcome {
  recordId: string;
  revisionNo: number;
  outcome: string;
  lineageKey: string;
}

export interface RecordRow {
  id: string;
  lineage_key: string;
  kind: string;
  subject_key: string;
  relation_key: string;
  scope_key: string;
  single_valued: number;
  status: string;
  hypothesis: number;
  created_at: string;
  updated_at: string;
}

export interface RevisionRow {
  id: string;
  record_id: string;
  revision_no: number;
  subject: string;
  relation: string;
  value: string;
  content: string;
  provenance: string;
  actor: string;
  expires_at: string | null;
  prev_revision_id: string | null;
  content_hash: string;
  created_at: string;
}

export interface EvidenceRow {
  id: string;
  record_id: string;
  revision_no: number;
  turn_id: string;
  session_id: string;
  stance: string;
  quote: string;
  created_at: string;
}

export interface TurnRow {
  turn_id: string;
  session_id: string;
  seq: number;
  prompt: string;
  assistant: string;
  status: string;
  attempts: number;
  batch_id: string | null;
  next_retry_at: string | null;
  last_error: string | null;
  created_at: string;
  processed_at: string | null;
}

export interface OutboxRow {
  id: string;
  record_id: string | null;
  revision_no: number | null;
  op: string;
  document_id: string;
  payload_json: string;
  status: string;
  attempts: number;
  next_retry_at: string | null;
  last_error: string | null;
  created_at: string;
  updated_at: string;
}

export interface InjectionRow {
  id: string;
  record_id: string;
  revision_no: number;
  turn_seq: number;
  reason: string;
  created_at: string;
}

export interface RecordDetail {
  id: string;
  lineage_key: string;
  kind: string;
  status: string;
  scope_key: string;
  subject_key: string;
  relation_key: string;
  single_valued: number;
  hypothesis: number;
  created_at: string;
  updated_at: string;
  document_id: string;
  current_revision: RevisionRow | null;
  revisions: RevisionRow[];
  evidence: EvidenceRow[];
  supporting: number;
  contrary: number;
}

export interface InjectionCandidate {
  id: string;
  lineage_key: string;
  kind: string;
  status: string;
  scope_key: string;
  scope: string;
  subject: string;
  relation: string;
  value: string;
  content: string;
  provenance: string;
  expires_at: string | null;
  revision_no: number;
  updated_at: string;
  hypothesis: number;
}

export function slug(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

export function normText(text: string): string {
  return text.toLowerCase().replace(/\s+/g, " ").trim();
}

export function contentHashOf(content: string): string {
  return createHash("sha256").update(normText(content)).digest("hex").slice(0, 32);
}

export function lineageKeyFor(kind: string, subjectKey: string, relationKey: string, scopeKey: string, valueNorm: string): string {
  const single = SINGLE_VALUED_KINDS.includes(kind);
  const parts = [kind, subjectKey, relationKey, scopeKey];
  if (!single) parts.push(valueNorm);
  return createHash("sha256").update(parts.join("|")).digest("hex").slice(0, 32);
}

export function isHypothesisLike(kind: string, provenance: string): boolean {
  return kind === "hypothesis" || (kind === "style" && provenance === "inferred");
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS records (
  id TEXT PRIMARY KEY, lineage_key TEXT UNIQUE NOT NULL, kind TEXT NOT NULL,
  subject_key TEXT NOT NULL, relation_key TEXT NOT NULL, scope_key TEXT NOT NULL,
  single_valued INTEGER NOT NULL, status TEXT NOT NULL, hypothesis INTEGER NOT NULL,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS revisions (
  id TEXT PRIMARY KEY, record_id TEXT NOT NULL REFERENCES records(id),
  revision_no INTEGER NOT NULL, subject TEXT NOT NULL, relation TEXT NOT NULL,
  value TEXT NOT NULL, content TEXT NOT NULL, provenance TEXT NOT NULL,
  actor TEXT NOT NULL, expires_at TEXT, prev_revision_id TEXT,
  content_hash TEXT NOT NULL, created_at TEXT NOT NULL,
  UNIQUE(record_id, revision_no)
);
CREATE TABLE IF NOT EXISTS evidence (
  id TEXT PRIMARY KEY, record_id TEXT NOT NULL REFERENCES records(id),
  revision_no INTEGER NOT NULL, turn_id TEXT NOT NULL, session_id TEXT NOT NULL,
  stance TEXT NOT NULL, quote TEXT NOT NULL, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS turns (
  turn_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, seq INTEGER NOT NULL,
  prompt TEXT NOT NULL, assistant TEXT NOT NULL, status TEXT NOT NULL,
  attempts INTEGER NOT NULL, batch_id TEXT, next_retry_at TEXT, last_error TEXT,
  created_at TEXT NOT NULL, processed_at TEXT,
  UNIQUE(session_id, seq)
);
CREATE TABLE IF NOT EXISTS outbox (
  id TEXT PRIMARY KEY, record_id TEXT, revision_no INTEGER, op TEXT NOT NULL,
  document_id TEXT NOT NULL, payload_json TEXT NOT NULL, status TEXT NOT NULL,
  attempts INTEGER NOT NULL, next_retry_at TEXT, last_error TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS injections (
  id TEXT PRIMARY KEY, record_id TEXT NOT NULL, revision_no INTEGER NOT NULL,
  turn_seq INTEGER NOT NULL, reason TEXT NOT NULL, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS deletions (
  document_id TEXT PRIMARY KEY, deleted_at TEXT NOT NULL, hindsight_status TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_evidence_record ON evidence(record_id);
CREATE INDEX IF NOT EXISTS idx_outbox_status ON outbox(status, created_at);
CREATE INDEX IF NOT EXISTS idx_turns_status ON turns(status, created_at);
CREATE INDEX IF NOT EXISTS idx_revisions_record ON revisions(record_id, revision_no);
`;

export interface StoreOptions {
  turnCharLimit?: number;
}

export class Store {
  socket: DatabaseSync | undefined;
  dbPath: string;
  turnCharLimit: number;
  closed = false;

  constructor(dbPath: string, opts: StoreOptions = {}) {
    // Lazy: no I/O here. Extension factories may run in invocations that
    // never start a session; the database opens on first use instead.
    this.dbPath = dbPath;
    this.turnCharLimit = opts.turnCharLimit ?? 2000;
  }

  get db(): DatabaseSync {
    if (this.closed) throw new Error("store is closed");
    if (!this.socket) this.socket = this.openDatabase();
    return this.socket;
  }

  /** Open now (called at session_start) so failures surface before turns arrive. */
  open(): void {
    void this.db;
  }

  openDatabase(): DatabaseSync {
    const dir = dirname(this.dbPath);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    try { chmodSync(dir, 0o700); } catch { /* best effort */ }
    const db = new DatabaseSync(this.dbPath);
    db.exec("PRAGMA journal_mode=WAL");
    db.exec("PRAGMA synchronous=FULL");
    db.exec("PRAGMA busy_timeout=5000");
    db.exec("PRAGMA foreign_keys=ON");
    db.exec(SCHEMA);
    try { chmodSync(this.dbPath, 0o600); } catch { /* best effort */ }
    const meta = db.prepare("SELECT value FROM settings WHERE key='schema_version'").get() as { value: string } | undefined;
    if (!meta) {
      db.prepare("INSERT OR IGNORE INTO settings(key,value) VALUES('schema_version','1')").run();
    }
    const defaults: [string, string][] = [
      ["learning_enabled", "0"], ["paused", "0"], ["allow_inference", "0"], ["apply_hypotheses", "0"],
    ];
    for (const [key, value] of defaults) {
      db.prepare("INSERT OR IGNORE INTO settings(key,value) VALUES(?,?)").run(key, value);
    }
    return db;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.socket) {
      try { this.socket.close(); } catch { /* already closed */ }
      this.socket = undefined;
    }
  }

  /** Run work inside one BEGIN IMMEDIATE transaction. */
  runTx(work: () => void): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      work();
      this.db.exec("COMMIT");
    } catch (error) {
      try { this.db.exec("ROLLBACK"); } catch { /* no tx active */ }
      throw error;
    }
  }

  getSetting(key: string): string | undefined {
    const row = this.db.prepare("SELECT value FROM settings WHERE key=?").get(key) as { value: string } | undefined;
    return row ? row.value : undefined;
  }

  setSetting(key: string, value: string): void {
    this.db.prepare("INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(key, value);
  }

  getSettings(): { learning_enabled: string; paused: string; allow_inference: string; apply_hypotheses: string } {
    return {
      learning_enabled: this.getSetting("learning_enabled") ?? "0",
      paused: this.getSetting("paused") ?? "0",
      allow_inference: this.getSetting("allow_inference") ?? "0",
      apply_hypotheses: this.getSetting("apply_hypotheses") ?? "0",
    };
  }

  // ---- Turns ----

  maxSeq(sessionId: string): number {
    const row = this.db.prepare("SELECT COALESCE(MAX(seq),0) AS m FROM turns WHERE session_id=?").get(sessionId) as { m: number } | undefined;
    return row ? Number(row.m) : 0;
  }

  insertTurn(sessionId: string, prompt: string): TurnRow {
    const now = new Date().toISOString();
    const turnId = randomUUID();
    let seq = 0;
    this.runTx(() => {
      seq = this.maxSeq(sessionId) + 1;
      this.db.prepare(
        "INSERT INTO turns(turn_id,session_id,seq,prompt,assistant,status,attempts,batch_id,next_retry_at,last_error,created_at,processed_at) VALUES(?,?,?,?,?,'incomplete',0,NULL,NULL,NULL,?,NULL)",
      ).run(turnId, sessionId, seq, redactTruncate(prompt, this.turnCharLimit), "", now);
    });
    return this.getTurn(turnId) as TurnRow;
  }

  insertTurns(rows: { sessionId: string; prompt: string; assistant?: string }[]): TurnRow[] {
    const out: TurnRow[] = [];
    for (const row of rows) {
      const turn = this.insertTurn(row.sessionId, row.prompt);
      if (row.assistant) this.completeTurn(turn.turn_id, row.assistant);
      out.push(this.getTurn(turn.turn_id) as TurnRow);
    }
    return out;
  }

  getTurn(turnId: string): TurnRow | null {
    const row = this.db.prepare("SELECT * FROM turns WHERE turn_id=?").get(turnId) as TurnRow | undefined;
    return row ?? null;
  }

  completeTurn(turnId: string, assistant: string): boolean {
    const result = this.db.prepare("UPDATE turns SET status='pending', assistant=? WHERE turn_id=? AND status='incomplete'")
      .run(redactTruncate(assistant, this.turnCharLimit), turnId);
    return Number(result.changes) > 0;
  }

  claimBatch(limit: number, nowIso?: string): TurnRow[] {
    const now = nowIso ?? new Date().toISOString();
    const batchId = randomUUID();
    const claimed: TurnRow[] = [];
    this.runTx(() => {
      const rows = this.db.prepare(
        "SELECT * FROM turns WHERE status='pending' AND (next_retry_at IS NULL OR next_retry_at < ?) ORDER BY created_at ASC, seq ASC LIMIT ?",
      ).all(now, limit) as unknown as TurnRow[];
      for (const row of rows) {
        this.db.prepare("UPDATE turns SET status='processing', batch_id=? WHERE turn_id=?").run(batchId, row.turn_id);
        claimed.push(this.getTurn(row.turn_id) as TurnRow);
      }
    });
    return claimed;
  }

  markTurnsDone(ids: string[]): void {
    if (ids.length === 0) return;
    const now = new Date().toISOString();
    this.runTx(() => {
      for (const id of ids) {
        this.db.prepare("UPDATE turns SET status='done', processed_at=?, batch_id=NULL, last_error=NULL WHERE turn_id=?").run(now, id);
      }
    });
  }

  markTurnsFailed(ids: string[], error: string): void {
    if (ids.length === 0) return;
    const clean = redact(error).slice(0, 200);
    const nowMs = Date.now();
    this.runTx(() => {
      for (const id of ids) {
        const row = this.getTurn(id);
        if (!row) continue;
        const attempts = row.attempts + 1;
        const delay = Math.min(30000 * Math.pow(2, attempts), 900000);
        const nextRetry = new Date(nowMs + delay).toISOString();
        const status = attempts >= 8 ? "failed" : "pending";
        this.db.prepare("UPDATE turns SET status=?, attempts=?, next_retry_at=?, last_error=?, batch_id=NULL WHERE turn_id=?")
          .run(status, attempts, status === "failed" ? null : nextRetry, clean, id);
      }
    });
  }

  releaseBatch(ids: string[]): void {
    if (ids.length === 0) return;
    this.runTx(() => {
      for (const id of ids) {
        this.db.prepare("UPDATE turns SET status='pending', batch_id=NULL WHERE turn_id=? AND status='processing'").run(id);
      }
    });
  }

  recoverProcessing(): number {
    const result = this.db.prepare("UPDATE turns SET status='pending', batch_id=NULL WHERE status='processing'").run();
    return Number(result.changes);
  }

  resetFailedTurns(): number {
    const result = this.db.prepare("UPDATE turns SET status='pending', attempts=0, next_retry_at=NULL, last_error=NULL WHERE status='failed'").run();
    return Number(result.changes);
  }

  pruneDoneTurns(olderThanDays = 90, nowIso?: string): number {
    const now = nowIso ? new Date(nowIso).getTime() : Date.now();
    const cutoff = new Date(now - olderThanDays * 86400000).toISOString();
    const result = this.db.prepare(
      "DELETE FROM turns WHERE status='done' AND COALESCE(processed_at, created_at) < ?",
    ).run(cutoff);
    return Number(result.changes);
  }

  // ---- Records: internal helpers (call inside runTx) ----

  getRecordRow(id: string): RecordRow | null {
    const row = this.db.prepare("SELECT * FROM records WHERE id=?").get(id) as RecordRow | undefined;
    return row ?? null;
  }

  getByLineage(lineageKey: string): RecordRow | null {
    const row = this.db.prepare("SELECT * FROM records WHERE lineage_key=?").get(lineageKey) as RecordRow | undefined;
    return row ?? null;
  }

  currentRevision(recordId: string): RevisionRow | null {
    const row = this.db.prepare("SELECT * FROM revisions WHERE record_id=? ORDER BY revision_no DESC LIMIT 1").get(recordId) as RevisionRow | undefined;
    return row ?? null;
  }

  revisionByNo(recordId: string, revisionNo: number): RevisionRow | null {
    const row = this.db.prepare("SELECT * FROM revisions WHERE record_id=? AND revision_no=?").get(recordId, revisionNo) as RevisionRow | undefined;
    return row ?? null;
  }

  insertRevision(recordId: string, expectedNo: number, fields: { subject: string; relation: string; value: string; content: string; provenance: string; actor: string; expiresAt: string | null; prevRevisionId: string | null; now: string }): RevisionRow {
    const current = this.currentRevision(recordId);
    const currentNo = current ? current.revision_no : 0;
    if (expectedNo !== currentNo + 1) {
      throw new RevisionConflict("revision_no " + expectedNo + " does not follow current " + currentNo);
    }
    const id = randomUUID();
    this.db.prepare(
      "INSERT INTO revisions(id,record_id,revision_no,subject,relation,value,content,provenance,actor,expires_at,prev_revision_id,content_hash,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",
    ).run(id, recordId, expectedNo, fields.subject, fields.relation, fields.value, fields.content, fields.provenance, fields.actor, fields.expiresAt, fields.prevRevisionId, contentHashOf(fields.content), fields.now);
    return this.revisionByNo(recordId, expectedNo) as RevisionRow;
  }

  insertEvidence(recordId: string, revisionNo: number, turnId: string, sessionId: string, stance: string, quote: string, now: string): void {
    if (turnId) {
      const dup = this.db.prepare("SELECT id FROM evidence WHERE record_id=? AND turn_id=? AND stance=?").get(recordId, turnId, stance) as { id: string } | undefined;
      if (dup) return;
    }
    this.db.prepare("INSERT INTO evidence(id,record_id,revision_no,turn_id,session_id,stance,quote,created_at) VALUES(?,?,?,?,?,?,?,?)")
      .run(randomUUID(), recordId, revisionNo, turnId, sessionId, stance, redactTruncate(quote, 240), now);
  }

  evidenceCounts(recordId: string): { supporting: number; contrary: number; distinctSupportingTurns: number } {
    const sup = this.db.prepare("SELECT COUNT(*) AS c FROM evidence WHERE record_id=? AND stance='supporting'").get(recordId) as { c: number };
    const con = this.db.prepare("SELECT COUNT(*) AS c FROM evidence WHERE record_id=? AND stance='contrary'").get(recordId) as { c: number };
    const distinct = this.db.prepare("SELECT COUNT(DISTINCT turn_id) AS c FROM evidence WHERE record_id=? AND stance='supporting' AND turn_id != ''").get(recordId) as { c: number };
    return { supporting: Number(sup.c), contrary: Number(con.c), distinctSupportingTurns: Number(distinct.c) };
  }

  queueRetain(record: RecordRow, revision: RevisionRow, prev: RevisionRow | null, now: string): void {
    const payload = buildRetainItem({
      lineageKey: record.lineage_key,
      recordId: record.id,
      revisionNo: revision.revision_no,
      previousRevisionNo: prev ? prev.revision_no : null,
      previousContentHash: prev ? prev.content_hash : null,
      content: revision.content,
      kind: record.kind,
      provenance: revision.provenance,
      subject: revision.subject,
      relation: revision.relation,
      scope: record.scope_key === "global" ? "global" : "project",
      timestamp: revision.created_at,
    });
    this.db.prepare("INSERT INTO outbox(id,record_id,revision_no,op,document_id,payload_json,status,attempts,next_retry_at,last_error,created_at,updated_at) VALUES(?,?,?,?,?,?,'pending',0,NULL,NULL,?,?)")
      .run(randomUUID(), record.id, revision.revision_no, "retain", payload.document_id, JSON.stringify(payload), now, now);
  }

  queueDelete(recordId: string | null, documentId: string, now: string): void {
    this.db.prepare("INSERT INTO outbox(id,record_id,revision_no,op,document_id,payload_json,status,attempts,next_retry_at,last_error,created_at,updated_at) VALUES(?,?,NULL,'delete',?,?,'pending',0,NULL,NULL,?,?)")
      .run(randomUUID(), recordId, documentId, JSON.stringify({ document_id: documentId }), now, now);
  }

  touchRecord(recordId: string, status: string | null, now: string): void {
    if (status) {
      this.db.prepare("UPDATE records SET status=?, updated_at=? WHERE id=?").run(status, now, recordId);
    } else {
      this.db.prepare("UPDATE records SET updated_at=? WHERE id=?").run(now, recordId);
    }
  }

  applyCandidates(candidates: CandidateInput[], turnIds: string[], opts: ApplyOptions = {}): CandidateOutcome[] {
    const now = opts.now ?? new Date().toISOString();
    const outcomes: CandidateOutcome[] = [];
    this.runTx(() => {
      for (const cand of candidates) {
        const outcome = this.applyOneCandidate(cand, turnIds, opts, now);
        outcomes.push(outcome);
      }
    });
    return outcomes;
  }

  applyOneCandidate(cand: CandidateInput, turnIds: string[], opts: ApplyOptions, now: string): CandidateOutcome {
    const kind = cand.kind;
    const provenance = cand.provenance;
    if (opts.allowInference === false && (provenance === "inferred" || kind === "hypothesis")) {
      return { recordId: "", revisionNo: 0, outcome: "dropped-inference-off", lineageKey: "" };
    }
    const subject = redact(cand.subject ?? "").trim();
    const relation = redact(cand.relation ?? "").trim();
    const value = redact(cand.value ?? "").trim();
    const content = redact(cand.content ?? "").replace(/\s+/g, " ").trim();
    if (!subject || !relation || !value || !content) {
      return { recordId: "", revisionNo: 0, outcome: "dropped", lineageKey: "" };
    }
    const subjectKey = slug(subject);
    const relationKey = slug(relation);
    const scopeKey = cand.scope === "project" ? (cand.scopeKey ?? opts.cwd ?? "global") : "global";
    const lineageKey = lineageKeyFor(kind, subjectKey, relationKey, scopeKey, normText(value));
    const single = SINGLE_VALUED_KINDS.includes(kind) ? 1 : 0;
    const hypLike = isHypothesisLike(kind, provenance);
    const stance = cand.stance === "contrary" ? "contrary" : "supporting";
    let turnId = cand.turnId ?? "";
    if (!turnId && cand.sourceTurn !== undefined && cand.sourceTurn >= 1) {
      turnId = turnIds[cand.sourceTurn - 1] ?? "";
    }
    if (!turnId && turnIds.length === 1) turnId = turnIds[0] ?? "";
    const sessionId = cand.sessionId ?? "";
    const quote = cand.quote ?? "";
    const existing = this.getByLineage(lineageKey);

    // Contrary evidence against an existing record: evidence only, maybe demote.
    if (stance === "contrary") {
      if (!existing) return { recordId: "", revisionNo: 0, outcome: "duplicate", lineageKey };
      const current = this.currentRevision(existing.id) as RevisionRow;
      this.insertEvidence(existing.id, current.revision_no, turnId, sessionId, stance, quote, now);
      const counts = this.evidenceCounts(existing.id);
      let outcome = "duplicate";
      if (existing.status === "active" && current.provenance !== "user-confirmed" && counts.contrary >= 1 && counts.contrary >= counts.supporting) {
        this.touchRecord(existing.id, "candidate", now);
        this.queueDelete(existing.id, documentIdFor(lineageKey), now);
        outcome = "duplicate";
      }
      return { recordId: existing.id, revisionNo: current.revision_no, outcome, lineageKey };
    }

    if (existing) {
      const current = this.currentRevision(existing.id) as RevisionRow;
      const duplicate = current.content_hash === contentHashOf(content);
      if (duplicate) {
        this.insertEvidence(existing.id, current.revision_no, turnId, sessionId, stance, quote, now);
        this.maybePromoteHypothesis(existing, current, now);
        const after = this.getRecordRow(existing.id) as RecordRow;
        return { recordId: after.id, revisionNo: current.revision_no, outcome: "duplicate", lineageKey };
      }
      const revision = this.insertRevision(existing.id, current.revision_no + 1, {
        subject, relation, value, content, provenance, actor: "extraction",
        expiresAt: cand.expiresAt ?? null, prevRevisionId: current.id, now,
      });
      this.insertEvidence(existing.id, revision.revision_no, turnId, sessionId, stance, quote, now);
      if (existing.status === "rejected") {
        this.touchRecord(existing.id, null, now);
        return { recordId: existing.id, revisionNo: revision.revision_no, outcome: "duplicate", lineageKey };
      }
      if (hypLike) {
        const promoted = this.maybePromoteHypothesis(this.getRecordRow(existing.id) as RecordRow, revision, now, true);
        return { recordId: existing.id, revisionNo: revision.revision_no, outcome: promoted ? "revised" : "held-candidate", lineageKey };
      }
      const fresh = this.getRecordRow(existing.id) as RecordRow;
      this.touchRecord(fresh.id, "active", now);
      this.queueRetain(fresh, revision, current, now);
      return { recordId: existing.id, revisionNo: revision.revision_no, outcome: "revised", lineageKey };
    }

    const recordId = randomUUID();
    const status = hypLike ? "candidate" : "active";
    this.db.prepare("INSERT INTO records(id,lineage_key,kind,subject_key,relation_key,scope_key,single_valued,status,hypothesis,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)")
      .run(recordId, lineageKey, kind, subjectKey, relationKey, scopeKey, single, status, kind === "hypothesis" ? 1 : 0, now, now);
    const revision = this.insertRevision(recordId, 1, {
      subject, relation, value, content, provenance, actor: "extraction",
      expiresAt: cand.expiresAt ?? null, prevRevisionId: null, now,
    });
    this.insertEvidence(recordId, 1, turnId, sessionId, stance, quote, now);
    if (status === "active") {
      this.queueRetain(this.getRecordRow(recordId) as RecordRow, revision, null, now);
      return { recordId, revisionNo: 1, outcome: "created", lineageKey };
    }
    return { recordId, revisionNo: 1, outcome: "held-candidate", lineageKey };
  }

  /** Promote a candidate hypothesis-like record once distinct supporting turns reach 2 and contrary stays below supporting. Inside a tx. Returns true when promoted (or already active). */
  maybePromoteHypothesis(record: RecordRow, latestRevision: RevisionRow, now: string, queueLatest = false): boolean {
    if (record.status === "rejected" || record.status === "expired") return false;
    if (!isHypothesisLike(record.kind, latestRevision.provenance)) return false;
    const counts = this.evidenceCounts(record.id);
    if (counts.distinctSupportingTurns >= 2 && counts.supporting > counts.contrary) {
      if (record.status === "candidate") {
        this.touchRecord(record.id, "active", now);
        const fresh = this.getRecordRow(record.id) as RecordRow;
        const prevNo = latestRevision.revision_no - 1;
        const prev = prevNo >= 1 ? this.revisionByNo(record.id, prevNo) : null;
        this.queueRetain(fresh, latestRevision, prev, now);
        return true;
      }
      if (queueLatest && record.status === "candidate") return true;
      return record.status === "active";
    }
    return false;
  }

  resolveRecordId(idOrPrefix: string): string | null {
    if (!idOrPrefix) return null;
    const exact = this.getRecordRow(idOrPrefix);
    if (exact) return exact.id;
    const escaped = idOrPrefix.replace(/[%_\\]/g, (ch) => "\\" + ch);
    const pattern = escaped + "%";
    const countRow = this.db.prepare("SELECT COUNT(*) AS c FROM records WHERE id LIKE ? ESCAPE '\\'").get(pattern) as { c: number } | undefined;
    const count = countRow ? Number(countRow.c) : 0;
    if (count > 1) {
      throw new AmbiguousRecordIdError(
        "ambiguous record prefix: " + idOrPrefix + " matches " + count + " records; use a longer prefix or the full id",
      );
    }
    if (count === 0) return null;
    const row = this.db.prepare("SELECT id FROM records WHERE id LIKE ? ESCAPE '\\' ORDER BY created_at ASC LIMIT 1").get(pattern) as { id: string } | undefined;
    return row ? row.id : null;
  }

  correctRecord(idOrPrefix: string, newValue: string): { recordId: string; revisionNo: number } {
    const recordId = this.resolveRecordId(idOrPrefix);
    if (!recordId) throw new Error("record not found: " + idOrPrefix);
    const now = new Date().toISOString();
    let revisionNo = 0;
    this.runTx(() => {
      const record = this.getRecordRow(recordId) as RecordRow;
      const current = this.currentRevision(recordId) as RevisionRow;
      const value = redact(newValue).replace(/\s+/g, " ").trim();
      if (!value) throw new Error("correct value must not be empty");
      const content = redact(current.subject + " " + current.relation + " " + value).replace(/\s+/g, " ").trim();
      const revision = this.insertRevision(recordId, current.revision_no + 1, {
        subject: current.subject, relation: current.relation, value, content,
        provenance: "user-confirmed", actor: "user", expiresAt: current.expires_at,
        prevRevisionId: current.id, now,
      });
      revisionNo = revision.revision_no;
      this.touchRecord(recordId, "active", now);
      this.queueRetain(this.getRecordRow(recordId) as RecordRow, revision, current, now);
    });
    return { recordId, revisionNo };
  }

  confirmRecord(idOrPrefix: string): { recordId: string; revisionNo: number } {
    const recordId = this.resolveRecordId(idOrPrefix);
    if (!recordId) throw new Error("record not found: " + idOrPrefix);
    const now = new Date().toISOString();
    let revisionNo = 0;
    this.runTx(() => {
      const record = this.getRecordRow(recordId) as RecordRow;
      if (record.status === "rejected" || record.status === "expired") {
        throw new Error("record is " + record.status + " and cannot be confirmed");
      }
      const current = this.currentRevision(recordId) as RevisionRow;
      revisionNo = current.revision_no;
      this.db.prepare("UPDATE revisions SET provenance='user-confirmed' WHERE id=?").run(current.id);
      const updated = this.revisionByNo(recordId, current.revision_no) as RevisionRow;
      const prev = current.revision_no > 1 ? this.revisionByNo(recordId, current.revision_no - 1) : null;
      if (record.status === "candidate") this.touchRecord(recordId, "active", now);
      this.queueRetain(this.getRecordRow(recordId) as RecordRow, updated, prev, now);
    });
    return { recordId, revisionNo };
  }

  rejectRecord(idOrPrefix: string): { recordId: string } {
    const recordId = this.resolveRecordId(idOrPrefix);
    if (!recordId) throw new Error("record not found: " + idOrPrefix);
    const now = new Date().toISOString();
    this.runTx(() => {
      const record = this.getRecordRow(recordId) as RecordRow;
      this.touchRecord(recordId, "rejected", now);
      this.queueDelete(recordId, documentIdFor(record.lineage_key), now);
    });
    return { recordId };
  }

  forgetOneInsideTx(record: RecordRow, now: string): string {
    const documentId = documentIdFor(record.lineage_key);
    this.db.prepare("DELETE FROM evidence WHERE record_id=?").run(record.id);
    this.db.prepare("DELETE FROM revisions WHERE record_id=?").run(record.id);
    this.db.prepare("DELETE FROM outbox WHERE record_id=? AND status IN ('pending','accepted')").run(record.id);
    this.db.prepare("DELETE FROM records WHERE id=?").run(record.id);
    this.db.prepare("INSERT INTO deletions(document_id,deleted_at,hindsight_status) VALUES(?,?, 'pending') ON CONFLICT(document_id) DO UPDATE SET deleted_at=excluded.deleted_at, hindsight_status='pending'")
      .run(documentId, now);
    this.queueDelete(record.id, documentId, now);
    return documentId;
  }

  forgetRecord(idOrPrefix: string): string[] {
    const recordId = this.resolveRecordId(idOrPrefix);
    if (!recordId) throw new Error("record not found: " + idOrPrefix);
    const now = new Date().toISOString();
    const out: string[] = [];
    this.runTx(() => {
      const record = this.getRecordRow(recordId) as RecordRow;
      out.push(this.forgetOneInsideTx(record, now));
    });
    return out;
  }

  forgetAll(): string[] {
    const now = new Date().toISOString();
    const out: string[] = [];
    this.runTx(() => {
      const rows = this.db.prepare("SELECT * FROM records ORDER BY created_at ASC").all() as unknown as RecordRow[];
      for (const record of rows) out.push(this.forgetOneInsideTx(record, now));
    });
    return out;
  }

  deletionStatus(documentId: string): string | null {
    const row = this.db.prepare("SELECT hindsight_status FROM deletions WHERE document_id=?").get(documentId) as { hindsight_status: string } | undefined;
    return row ? row.hindsight_status : null;
  }

  expireSweep(nowIso?: string): number {
    const now = nowIso ?? new Date().toISOString();
    const result = this.db.prepare(
      "UPDATE records SET status='expired' WHERE status='active' AND id IN (SELECT r.record_id FROM revisions r WHERE r.expires_at IS NOT NULL AND r.expires_at < ? AND r.revision_no = (SELECT MAX(r2.revision_no) FROM revisions r2 WHERE r2.record_id = r.record_id))",
    ).run(now);
    return Number(result.changes);
  }

  listActiveForInjection(opts: { cwd: string }): InjectionCandidate[] {
    const rows = this.db.prepare(
      "SELECT r.id AS id, r.lineage_key AS lineage_key, r.kind AS kind, r.status AS status, r.scope_key AS scope_key, r.hypothesis AS hypothesis, r.updated_at AS updated_at, rev.subject AS subject, rev.relation AS relation, rev.value AS value, rev.content AS content, rev.provenance AS provenance, rev.expires_at AS expires_at, rev.revision_no AS revision_no FROM records r JOIN revisions rev ON rev.record_id = r.id AND rev.revision_no = (SELECT MAX(revision_no) FROM revisions WHERE record_id = r.id) WHERE r.status='active' AND (r.scope_key='global' OR r.scope_key=?) ORDER BY r.updated_at DESC",
    ).all(opts.cwd) as unknown as InjectionCandidate[];
    for (const row of rows) row.scope = row.scope_key === "global" ? "global" : "project";
    return rows;
  }

  listRecords(opts: { status?: string; kind?: string } = {}): RecordDetail[] {
    let sql = "SELECT * FROM records WHERE 1=1";
    const params: string[] = [];
    if (opts.status) { sql += " AND status=?"; params.push(opts.status); }
    if (opts.kind) { sql += " AND kind=?"; params.push(opts.kind); }
    sql += " ORDER BY updated_at DESC";
    const rows = this.db.prepare(sql).all(...params) as unknown as RecordRow[];
    return rows.map((row) => this.toDetail(row));
  }

  toDetail(record: RecordRow): RecordDetail {
    const revisions = this.db.prepare("SELECT * FROM revisions WHERE record_id=? ORDER BY revision_no ASC").all(record.id) as unknown as RevisionRow[];
    const evidence = this.db.prepare("SELECT * FROM evidence WHERE record_id=? ORDER BY created_at ASC").all(record.id) as unknown as EvidenceRow[];
    const counts = this.evidenceCounts(record.id);
    return {
      id: record.id,
      lineage_key: record.lineage_key,
      kind: record.kind,
      status: record.status,
      scope_key: record.scope_key,
      subject_key: record.subject_key,
      relation_key: record.relation_key,
      single_valued: record.single_valued,
      hypothesis: record.hypothesis,
      created_at: record.created_at,
      updated_at: record.updated_at,
      document_id: documentIdFor(record.lineage_key),
      current_revision: revisions.length > 0 ? revisions[revisions.length - 1] ?? null : null,
      revisions,
      evidence,
      supporting: counts.supporting,
      contrary: counts.contrary,
    };
  }

  getRecord(idOrPrefix: string): RecordDetail | null {
    const recordId = this.resolveRecordId(idOrPrefix);
    if (!recordId) return null;
    const record = this.getRecordRow(recordId);
    return record ? this.toDetail(record) : null;
  }

  recordInjection(recordId: string, revisionNo: number, turnSeq: number, reason: string): void {
    this.db.prepare("INSERT INTO injections(id,record_id,revision_no,turn_seq,reason,created_at) VALUES(?,?,?,?,?,?)")
      .run(randomUUID(), recordId, revisionNo, turnSeq, reason, new Date().toISOString());
  }

  listInjections(idOrPrefix: string, limit = 5): InjectionRow[] {
    const recordId = this.resolveRecordId(idOrPrefix);
    if (!recordId) return [];
    return this.db.prepare("SELECT * FROM injections WHERE record_id=? ORDER BY created_at DESC LIMIT ?").all(recordId, limit) as unknown as InjectionRow[];
  }

  exportAll(): RecordDetail[] {
    const rows = this.db.prepare("SELECT * FROM records ORDER BY created_at ASC").all() as unknown as RecordRow[];
    return rows.map((row) => this.toDetail(row));
  }

  // ---- Outbox helpers (used by hindsight.ts drain) ----

  listOutboxDrainable(limit: number, nowIso?: string): OutboxRow[] {
    const now = nowIso ?? new Date().toISOString();
    return this.db.prepare(
      "SELECT * FROM outbox WHERE status IN ('pending','accepted') AND (next_retry_at IS NULL OR next_retry_at < ? OR status='accepted') ORDER BY created_at ASC, rowid ASC LIMIT ?",
    ).all(now, limit) as unknown as OutboxRow[];
  }

  updateOutbox(id: string, status: string, attempts: number, lastError: string | null, nextRetryAt: string | null): void {
    this.db.prepare("UPDATE outbox SET status=?, attempts=?, last_error=?, next_retry_at=?, updated_at=? WHERE id=?")
      .run(status, attempts, lastError, nextRetryAt, new Date().toISOString(), id);
  }

  deleteOutboxRow(id: string): void {
    this.db.prepare("DELETE FROM outbox WHERE id=?").run(id);
  }

  getCurrentRevisionNo(recordId: string | null): number | null {
    if (!recordId) return null;
    const current = this.currentRevision(recordId);
    return current ? current.revision_no : null;
  }

  markDeletionDone(documentId: string): void {
    this.db.prepare("UPDATE deletions SET hindsight_status='done' WHERE document_id=?").run(documentId);
  }

  markDeletionFailed(documentId: string): void {
    this.db.prepare("UPDATE deletions SET hindsight_status='failed' WHERE document_id=?").run(documentId);
  }

  /** Make pending outbox rows due now (used by /punkyou retry) and revive dead rows. */
  resetOutboxForRetry(): number {
    const result = this.db.prepare("UPDATE outbox SET status='pending', attempts=0, next_retry_at=NULL, last_error=NULL WHERE status='dead'").run();
    this.db.prepare("UPDATE outbox SET next_retry_at=NULL WHERE status='pending'").run();
    return Number(result.changes);
  }

  resetDeadOutbox(): number {
    const result = this.db.prepare("UPDATE outbox SET status='pending', attempts=0, next_retry_at=NULL, last_error=NULL WHERE status='dead'").run();
    return Number(result.changes);
  }

  listOutboxForRecord(recordId: string): OutboxRow[] {
    return this.db.prepare("SELECT * FROM outbox WHERE record_id=? ORDER BY created_at ASC, rowid ASC").all(recordId) as unknown as OutboxRow[];
  }

  lastOutboxError(): string | null {
    const row = this.db.prepare("SELECT last_error FROM outbox WHERE last_error IS NOT NULL ORDER BY updated_at DESC LIMIT 1").get() as { last_error: string } | undefined;
    return row ? row.last_error : null;
  }

  counts(): { turns: { [key: string]: number }; outbox: { [key: string]: number }; records: { [key: string]: number }; records_by_kind: { [key: string]: number } } {
    const groupCounts = (sql: string): { [key: string]: number } => {
      const out: { [key: string]: number } = {};
      const rows = this.db.prepare(sql).all() as { k: string; c: number }[];
      for (const row of rows) out[row.k] = Number(row.c);
      return out;
    };
    return {
      turns: groupCounts("SELECT status AS k, COUNT(*) AS c FROM turns GROUP BY status"),
      outbox: groupCounts("SELECT status AS k, COUNT(*) AS c FROM outbox GROUP BY status"),
      records: groupCounts("SELECT status AS k, COUNT(*) AS c FROM records GROUP BY status"),
      records_by_kind: groupCounts("SELECT kind AS k, COUNT(*) AS c FROM records GROUP BY kind"),
    };
  }
}
