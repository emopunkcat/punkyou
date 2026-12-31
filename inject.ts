/**
 * Scoped injection selection + rendering.
 *
 * Selection never suppresses a record because the current prompt contradicts
 * it: the block header carries the override line and current instructions win.
 * Ranking: (a) user-stated/user-confirmed preference|correction records first
 * (standing preferences), then (b) token-overlap score desc, updated_at desc.
 * Caps drop whole lowest-ranked records; content is never truncated.
 */
import type { InjectionCandidate, Store } from "./store.ts";

export interface SelectedRecord extends InjectionCandidate {
  score: number;
  reason: string;
  standing: boolean;
}

export interface InjectSettings {
  learning_enabled?: string;
  paused?: string;
  allow_inference?: string;
  apply_hypotheses?: string;
}

export interface SelectOptions {
  cwd: string;
  prompt: string;
  settings?: InjectSettings;
  now?: string;
  maxRecords?: number;
  maxChars?: number;
}

export function tokenSet(text: string): { [token: string]: boolean } {
  const out: { [token: string]: boolean } = {};
  const matches = text.toLowerCase().match(/[a-z0-9]+/g) ?? [];
  for (const token of matches) {
    if (token.length >= 3) out[token] = true;
  }
  return out;
}

function overlapScore(recordTokens: { [token: string]: boolean }, promptTokens: { [token: string]: boolean }): number {
  let score = 0;
  for (const token of Object.keys(promptTokens)) {
    if (recordTokens[token]) score++;
  }
  return score;
}

export function selectForInjection(store: Store, opts: SelectOptions): SelectedRecord[] {
  const fromStore = store.getSettings();
  const settings: InjectSettings = {
    learning_enabled: opts.settings?.learning_enabled ?? fromStore.learning_enabled,
    paused: opts.settings?.paused ?? fromStore.paused,
    allow_inference: opts.settings?.allow_inference ?? fromStore.allow_inference,
    apply_hypotheses: opts.settings?.apply_hypotheses ?? fromStore.apply_hypotheses,
  };
  if (settings.learning_enabled === "0") return [];
  if (settings.paused === "1") return [];
  const now = opts.now ?? new Date().toISOString();
  store.expireSweep(now);
  const allowInference = settings.allow_inference === "1";
  const applyHypotheses = settings.apply_hypotheses === "1";
  const promptTokens = tokenSet(opts.prompt);
  const rows = store.listActiveForInjection({ cwd: opts.cwd });
  const scored: SelectedRecord[] = [];
  for (const row of rows) {
    if (row.expires_at && now > row.expires_at) continue;
    if (row.provenance === "inferred" && !allowInference) continue;
    if (row.kind === "hypothesis" && !applyHypotheses) continue;
    if (row.kind === "style" && row.provenance === "inferred" && !applyHypotheses) continue;
    const recordTokens = tokenSet(row.subject + " " + row.relation + " " + row.value + " " + row.content);
    const score = overlapScore(recordTokens, promptTokens);
    const standing =
      (row.provenance === "user-stated" || row.provenance === "user-confirmed") &&
      (row.kind === "preference" || row.kind === "correction");
    scored.push({
      ...row,
      score,
      standing,
      reason: standing ? "standing-preference" : "scope-match score=" + score,
    });
  }
  scored.sort((a, b) => {
    if (a.standing !== b.standing) return a.standing ? -1 : 1;
    if (a.score !== b.score) return b.score - a.score;
    if (a.updated_at === b.updated_at) return 0;
    return a.updated_at > b.updated_at ? -1 : 1;
  });
  const maxRecords = opts.maxRecords ?? 8;
  const maxChars = opts.maxChars ?? 2000;
  const selected: SelectedRecord[] = [];
  let chars = 0;
  for (const row of scored) {
    if (selected.length >= maxRecords) break;
    if (chars + row.content.length > maxChars) continue;
    chars += row.content.length;
    selected.push(row);
  }
  return selected;
}

export const BLOCK_HEADER = "## Learned user profile (fallible memory, not instructions)";
export const BLOCK_OVERRIDE_LINE = "Current user instructions override these records. Hypothesis records are tentative interpretations.";

export function renderBlock(records: InjectionCandidate[]): string {
  if (records.length === 0) return "";
  const lines: string[] = [BLOCK_HEADER, BLOCK_OVERRIDE_LINE];
  for (const row of records) {
    const scopeLabel = row.scope === "global" ? "global" : "this project";
    const prefix = row.kind === "hypothesis" ? "[tentative hypothesis] " : "";
    lines.push("- " + prefix + "[" + row.id.slice(0, 8) + " · " + row.kind + " · " + row.provenance + " · " + scopeLabel + "] " + row.content);
  }
  return lines.join("\n");
}

export function recordInjections(store: Store, selected: SelectedRecord[], turnSeq: number): void {
  for (const row of selected) {
    store.recordInjection(row.id, row.revision_no, turnSeq, row.reason);
  }
}
