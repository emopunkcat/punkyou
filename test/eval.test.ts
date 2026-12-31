import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { Store } from "../store.ts";
import { evaluate } from "../evaluate.ts";

test("evaluate over shipped fixtures returns hand-computed counts", () => {
  const dir = mkdtempSync(join(tmpdir(), "pul-eval-"));
  const store = new Store(join(dir, "eval.db"));
  try {
    const fixturesPath = fileURLToPath(new URL("../eval/fixtures.json", import.meta.url));
    const reportPath = join(dir, "report.json");
    const report = evaluate(store, fixturesPath, reportPath);
    assert.equal(report.mode, "replay");
    assert.equal(report.model_calls, 0);
    assert.equal(report.gate_total, 6);
    assert.equal(report.gate_correct, 6);
    assert.equal(report.gate_precision, 1);
    assert.equal(report.gate_recall, 1);
    assert.equal(report.injection_cases, 5);
    assert.equal(report.injection_hits, 5);
    assert.equal(report.injection_hit_rate, 1);
    assert.equal(report.override_cases, 1);
    assert.equal(report.override_header_present, 1);
    assert.equal(report.baseline_empty_cases, 5);
    assert.equal(report.latency_samples, 11);
    assert.equal(existsSync(reportPath), true);
    const written = JSON.parse(readFileSync(reportPath, "utf-8")) as { gate_correct: number; model_calls: number };
    assert.equal(written.gate_correct, 6);
    assert.equal(written.model_calls, 0);
  } finally {
    store.close();
  }
});
