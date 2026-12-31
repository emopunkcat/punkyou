/**
 * Offline deterministic evaluation (Step 8): replay only, zero model calls,
 * zero network. Gate cases run classifyCandidate over scripted candidates;
 * injection cases seed a temp store via the real applyCandidates and run the
 * real selectForInjection/renderBlock. Metrics are computed at runtime from
 * the fixtures; no threshold claims are made.
 *
 * CLI: node evaluate.ts  (writes ~/.pi/agent/punkyou-eval.json)
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Store } from "./store.ts";
import type { CandidateInput, Provenance, RecordKind } from "./store.ts";
import { CANDIDATE_KINDS, classifyCandidate, normalizeForMatch } from "./learning.ts";
import type { TurnLike } from "./learning.ts";
import { BLOCK_OVERRIDE_LINE, renderBlock, selectForInjection } from "./inject.ts";
import type { InjectSettings } from "./inject.ts";
import { agentDir } from "./config.ts";

export interface EvalReport {
  mode: string;
  model_calls: number;
  generated_at: string;
  gate_total: number;
  gate_correct: number;
  gate_precision: number;
  gate_recall: number;
  injection_cases: number;
  injection_hits: number;
  injection_hit_rate: number;
  override_cases: number;
  override_header_present: number;
  baseline_empty_cases: number;
  latency_mean_ms: number;
  latency_p95_ms: number;
  latency_samples: number;
  gate_results: { name: string; expected: string; predicted: string; correct: boolean }[];
  injection_results: { name: string; hit: boolean; expected_subjects: string[]; selected_subjects: string[]; override_header: boolean }[];
  report_path?: string;
}

function asObject(value: unknown): { [key: string]: unknown } {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as { [key: string]: unknown }) : {};
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function asStringArray(value: unknown): string[] {
  const out: string[] = [];
  for (const item of asArray(value)) {
    if (typeof item === "string") out.push(item);
  }
  return out;
}

function p95(samples: number[]): number {
  if (samples.length === 0) return 0;
  const sorted = [...samples].sort((a, b) => a - b);
  const index = Math.max(0, Math.min(sorted.length - 1, Math.ceil(0.95 * sorted.length) - 1));
  return sorted[index] ?? 0;
}

function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function writeReportAtomic(reportPath: string, report: EvalReport): void {
  mkdirSync(dirname(reportPath), { recursive: true, mode: 0o700 });
  const tmp = reportPath + ".tmp-" + process.pid;
  writeFileSync(tmp, JSON.stringify(report, null, 2) + "\n", { mode: 0o600 });
  renameSync(tmp, reportPath);
}

function seedCandidate(raw: { [key: string]: unknown }, cwd: string, turnId: string): CandidateInput {
  const kindRaw = typeof raw.kind === "string" ? raw.kind : "preference";
  const kind: RecordKind = (CANDIDATE_KINDS as string[]).includes(kindRaw) ? (kindRaw as RecordKind) : "preference";
  const provRaw = typeof raw.provenance === "string" ? raw.provenance : "user-stated";
  const provenance: Provenance =
    provRaw === "observed" || provRaw === "inferred" || provRaw === "user-confirmed" ? provRaw : "user-stated";
  const scope = raw.scope === "project" ? "project" : "global";
  return {
    content: typeof raw.content === "string" ? raw.content : "",
    kind,
    subject: typeof raw.subject === "string" ? raw.subject : "",
    relation: typeof raw.relation === "string" ? raw.relation : "",
    value: typeof raw.value === "string" ? raw.value : "",
    scope,
    scopeKey: typeof raw.scope_key === "string" ? raw.scope_key : cwd,
    provenance,
    expiresAt: typeof raw.expires_at === "string" ? raw.expires_at : null,
    quote: typeof raw.quote === "string" ? raw.quote : "",
    stance: typeof raw.stance === "string" ? raw.stance : "supporting",
    turnId,
    sessionId: "eval-seed",
  };
}

export function evaluate(store: Store, fixturesPath: string, reportPath?: string): EvalReport {
  const fixtures = asObject(JSON.parse(readFileSync(fixturesPath, "utf-8")) as unknown);
  const latencies: number[] = [];
  const gateResults: EvalReport["gate_results"] = [];
  let gateCorrect = 0;
  for (const rawCase of asArray(fixtures.gate_cases)) {
    const gateCase = asObject(rawCase);
    const turns: TurnLike[] = asArray(gateCase.turns).map((rawTurn) => {
      const turn = asObject(rawTurn);
      return {
        turn_id: typeof turn.turn_id === "string" ? turn.turn_id : "t1",
        session_id: "eval",
        prompt: typeof turn.prompt === "string" ? turn.prompt : "",
        assistant: typeof turn.assistant === "string" ? turn.assistant : "",
      };
    });
    const entry = asObject(gateCase.entry);
    const expected = typeof gateCase.expected_provenance === "string" ? gateCase.expected_provenance : "";
    const transcriptNorm = normalizeForMatch(turns.map((turn) => turn.prompt + " " + turn.assistant).join(" "));
    const start = performance.now();
    const classified = classifyCandidate(entry, turns, transcriptNorm, {});
    latencies.push(performance.now() - start);
    const correct = classified.provenance === expected;
    if (correct) gateCorrect++;
    gateResults.push({
      name: typeof gateCase.name === "string" ? gateCase.name : "gate-case",
      expected,
      predicted: classified.provenance,
      correct,
    });
  }

  const injectionResults: EvalReport["injection_results"] = [];
  let injectionHits = 0;
  let overrideCases = 0;
  let overridePresent = 0;
  let baselineEmpty = 0;
  let caseIndex = 0;
  for (const rawCase of asArray(fixtures.injection_cases)) {
    caseIndex++;
    const injCase = asObject(rawCase);
    const cwd = typeof injCase.cwd === "string" ? injCase.cwd : "/eval/project";
    const prompt = typeof injCase.prompt === "string" ? injCase.prompt : "";
    const expectedSubjects = asStringArray(injCase.expected_subjects);
    const absentSubjects = asStringArray(injCase.expected_absent_subjects);
    const settings = asObject(injCase.settings) as InjectSettings;
    const dbPath = join(tmpdir(), "punkyou-eval-" + process.pid + "-" + caseIndex + ".db");
    const caseStore = new Store(dbPath);
    try {
      const seeds = asArray(injCase.seed).map((rawSeed) => asObject(rawSeed));
      const turnIds: string[] = [];
      const candidates: CandidateInput[] = [];
      for (const seed of seeds) {
        const turn = caseStore.insertTurn("eval-seed", "seed turn");
        caseStore.completeTurn(turn.turn_id, "seed reply");
        turnIds.push(turn.turn_id);
        candidates.push(seedCandidate(seed, cwd, turn.turn_id));
      }
      if (candidates.length > 0) caseStore.applyCandidates(candidates, turnIds, { cwd, allowInference: true });
      const start = performance.now();
      const selected = selectForInjection(caseStore, { cwd, prompt, settings, maxRecords: 8, maxChars: 2000 });
      latencies.push(performance.now() - start);
      const block = renderBlock(selected);
      const selectedSubjects = selected.map((row) => row.subject);
      const hit =
        expectedSubjects.every((subject) => selectedSubjects.includes(subject)) &&
        absentSubjects.every((subject) => !selectedSubjects.includes(subject));
      if (hit) injectionHits++;
      const isOverride = injCase.override === true;
      if (isOverride) {
        overrideCases++;
        if (block.includes(BLOCK_OVERRIDE_LINE)) overridePresent++;
      }
      const baseline = selectForInjection(caseStore, {
        cwd,
        prompt,
        settings: { learning_enabled: "0", paused: "0", allow_inference: "0", apply_hypotheses: "0" },
        maxRecords: 8,
        maxChars: 2000,
      });
      if (baseline.length === 0) baselineEmpty++;
      injectionResults.push({
        name: typeof injCase.name === "string" ? injCase.name : "injection-case",
        hit,
        expected_subjects: expectedSubjects,
        selected_subjects: selectedSubjects,
        override_header: block.includes(BLOCK_OVERRIDE_LINE),
      });
    } finally {
      caseStore.close();
      for (const suffix of ["", "-wal", "-shm"]) {
        try { rmSync(dbPath + suffix, { force: true }); } catch { /* best effort */ }
      }
    }
  }

  const gateTotal = gateResults.length;
  const injectionCases = injectionResults.length;
  const mean = latencies.length > 0 ? latencies.reduce((sum, value) => sum + value, 0) / latencies.length : 0;
  const report: EvalReport = {
    mode: "replay",
    model_calls: 0,
    generated_at: new Date().toISOString(),
    gate_total: gateTotal,
    gate_correct: gateCorrect,
    gate_precision: gateTotal > 0 ? gateCorrect / gateTotal : 0,
    gate_recall: gateTotal > 0 ? gateCorrect / gateTotal : 0,
    injection_cases: injectionCases,
    injection_hits: injectionHits,
    injection_hit_rate: injectionCases > 0 ? injectionHits / injectionCases : 0,
    override_cases: overrideCases,
    override_header_present: overridePresent,
    baseline_empty_cases: baselineEmpty,
    latency_mean_ms: round3(mean),
    latency_p95_ms: round3(p95(latencies)),
    latency_samples: latencies.length,
    gate_results: gateResults,
    injection_results: injectionResults,
  };
  if (reportPath) {
    writeReportAtomic(reportPath, report);
    report.report_path = reportPath;
  }
  // store is part of the contract signature (callers pass a temp store);
  // per-case stores above keep cases isolated regardless.
  void store;
  void existsSync;
  return report;
}

function runCli(): void {
  const fixturesPath = fileURLToPath(new URL("./eval/fixtures.json", import.meta.url));
  const reportPath = join(agentDir(), "punkyou-eval.json");
  const dbPath = join(tmpdir(), "punkyou-eval-cli-" + process.pid + ".db");
  const store = new Store(dbPath);
  try {
    const report = evaluate(store, fixturesPath, reportPath);
    console.log(
      "eval gate " + report.gate_correct + "/" + report.gate_total +
      " injection " + report.injection_hits + "/" + report.injection_cases +
      " override-header " + report.override_header_present + "/" + report.override_cases +
      " baseline-empty " + report.baseline_empty_cases + "/" + report.injection_cases +
      " model_calls=0 report=" + reportPath,
    );
  } finally {
    store.close();
    for (const suffix of ["", "-wal", "-shm"]) {
      try { rmSync(dbPath + suffix, { force: true }); } catch { /* best effort */ }
    }
  }
}

const mainUrl = process.argv[1] ? pathToFileURL(process.argv[1]).href : "";
if (mainUrl && import.meta.url === mainUrl) {
  runCli();
}
