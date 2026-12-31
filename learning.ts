/**
 * Extraction + deterministic provenance gates.
 *
 * The model proposes candidates; it never decides provenance. classifyCandidate
 * recomputes provenance from a verbatim quote verified against the transcript:
 * user turn -> user-stated (unless a downgrade heuristic hits -> observed),
 * elsewhere -> observed, unverified -> inferred. Heuristics only downgrade.
 * Assistant-only evidence can never yield user-stated.
 *
 * extractCandidates throws ExtractionError on model failure OR unparseable
 * output (null from extractJsonArray). A parsed [] is a legitimate empty
 * result. This distinction drives turn marking in the worker.
 */
import { redact, redactTruncate } from "./redact.ts";
import type { Provenance, RecordKind } from "./store.ts";

export class ExtractionError extends Error {}

export interface TurnLike {
  turn_id?: string;
  session_id?: string;
  prompt: string;
  assistant: string;
}

export type ModelCaller = (systemPrompt: string, transcript: string, signal?: AbortSignal) => Promise<string>;

export interface ClassifiedCandidate {
  content: string;
  kind: RecordKind;
  subject: string;
  relation: string;
  value: string;
  scope: string;
  provenance: Provenance;
  expiresAt: string | null;
  quote: string;
  stance: string;
  sourceTurn: number;
  turnId: string;
  sessionId: string;
}

export const CANDIDATE_KINDS: RecordKind[] = [
  "preference", "correction", "environment", "decision", "relation", "pattern", "style", "hypothesis",
];

export const EXTRACTION_SYSTEM_PROMPT = [
  "You extract durable facts about the user from a coding-session transcript.",
  "Return ONLY a JSON array. Each element: {\"content\": string, \"kind\": string, \"subject\": string, \"relation\": string, \"value\": string, \"scope\": \"global\"|\"project\", \"temporary\": boolean, \"source_turn\": number, \"quote\": string, \"stance\": \"supporting\"|\"contrary\"}.",
  "- content: one self-contained durable sentence built from subject/relation/value, third person, no transcript quotes.",
  "- kind: one of \"preference\" (how the user likes things done), \"correction\" (a fix the user gave), \"environment\" (stable fact about the estate: servers, networks, tools, accounts), \"decision\" (a decision the user made or approved), \"relation\" (a durable relation between user and a thing/person/system), \"pattern\" (an observed interaction pattern), \"style\" (working-style preference), \"hypothesis\" (a tentative trait/style interpretation, only when evidence is suggestive but not stated).",
  "- subject: the stable noun/topic, 1-4 words. relation: how the subject relates, short predicate. value: the durable value. All three are stored atomically.",
  "- scope: \"project\" only when the fact is specific to this working directory/project, else \"global\".",
  "- temporary: true when the fact is time-boxed (\"for now\", \"until\", \"this week\").",
  "- source_turn: the 1-based turn number this fact is grounded in.",
  "- quote: a verbatim span (at most 120 chars) from that turn directly supporting the fact. Empty string if none. The quote is verified against the transcript; it must be exact.",
  "- stance: \"contrary\" only when the turn evidence contradicts the fact as stated, else \"supporting\".",
  "Skip everything else: transient task details, one-off results, speculation, guessed facts, recalled memories, anything already implied, and any credentials/secrets. If there is nothing durable, return [].",
].join("\n");

export function normalizeForMatch(text: string): string {
  return text.toLowerCase().replace(/\s+/g, " ").trim();
}

const NEGATION_CUE = /\b(no|not|never|don't|doesn't|isn't|aren't|won't|can't)\b/;
const SAID_CUE = /\b(he|she|they|the assistant) said\b/;
const TEMPORARY_MARKER = /for now|temporarily|just this once|until|this week|today only/;

function quoteInsideQuotedSpeech(prompt: string, quoteNorm: string): boolean {
  const spanPattern = /'([^']+)'|"([^"]+)"|«([^»]+)»/g;
  let match: RegExpExecArray | null = spanPattern.exec(prompt);
  while (match !== null) {
    const span = match[1] ?? match[2] ?? match[3] ?? "";
    if (span && normalizeForMatch(span).includes(quoteNorm)) return true;
    match = spanPattern.exec(prompt);
  }
  return false;
}

export interface ClassifyOptions {
  now?: string;
  temporaryDays?: number;
}

export function classifyCandidate(
  entry: { [key: string]: unknown },
  turns: TurnLike[],
  transcriptNorm: string,
  opts: ClassifyOptions = {},
): { provenance: Provenance; expiresAt: string | null; temporary: boolean } {
  const quoteRaw = typeof entry.quote === "string" ? entry.quote : "";
  const quoteNorm = normalizeForMatch(quoteRaw);
  const contentRaw = typeof entry.content === "string" ? entry.content : "";
  const temporary = TEMPORARY_MARKER.test(quoteNorm) || TEMPORARY_MARKER.test(normalizeForMatch(contentRaw));
  let expiresAt: string | null = null;
  if (temporary) {
    const nowMs = opts.now ? new Date(opts.now).getTime() : Date.now();
    const days = opts.temporaryDays ?? 7;
    expiresAt = new Date(nowMs + days * 86400000).toISOString();
  }
  if (8 > quoteNorm.length) return { provenance: "inferred", expiresAt, temporary };
  const turnNum = typeof entry.source_turn === "number" ? Math.floor(entry.source_turn) : 0;
  const turn = turnNum >= 1 ? turns[turnNum - 1] : undefined;
  if (turn && normalizeForMatch(turn.prompt).includes(quoteNorm)) {
    let provenance: Provenance = "user-stated";
    if (NEGATION_CUE.test(quoteNorm)) provenance = "observed";
    else if (SAID_CUE.test(quoteNorm)) provenance = "observed";
    else if (quoteInsideQuotedSpeech(turn.prompt, quoteNorm)) provenance = "observed";
    return { provenance, expiresAt, temporary };
  }
  if (transcriptNorm.includes(quoteNorm)) return { provenance: "observed", expiresAt, temporary };
  return { provenance: "inferred", expiresAt, temporary };
}

/** Extract the first parseable top-level JSON array (draft logic preserved). */
export function extractJsonArray(text: string): unknown[] | null {
  const stripped = text.replace(/```[a-zA-Z]*\n?/g, "").trim();
  const starts: number[] = [];
  let inString = false;
  let escaped = false;
  let i = 0;
  while (i !== stripped.length) {
    const ch = stripped[i] ?? "";
    if (escaped) { escaped = false; i++; continue; }
    if (ch === "\\") { escaped = true; i++; continue; }
    if (ch === '"') { inString = !inString; i++; continue; }
    if (ch === "[" && !inString) starts.push(i);
    i++;
  }
  for (let s = starts.length - 1; s >= 0; s--) {
    const start = starts[s] ?? 0;
    let depth = 0;
    inString = false;
    escaped = false;
    let j = start;
    while (j !== stripped.length) {
      const ch = stripped[j] ?? "";
      if (escaped) { escaped = false; j++; continue; }
      if (ch === "\\") { escaped = true; j++; continue; }
      if (ch === '"') { inString = !inString; j++; continue; }
      if (inString) { j++; continue; }
      if (ch === "[") depth++;
      else if (ch === "]") {
        depth--;
        if (depth === 0) {
          try {
            const parsed: unknown = JSON.parse(stripped.slice(start, j + 1));
            if (Array.isArray(parsed)) return parsed;
          } catch {
            // not valid JSON: try next candidate
          }
          break;
        }
      }
      j++;
    }
  }
  return null;
}

export function buildTranscript(turns: TurnLike[]): string {
  return turns
    .map((turn, index) => "--- turn " + (index + 1) + " ---\nUSER: " + redactTruncate(turn.prompt, 2000) + "\nASSISTANT: " + redactTruncate(turn.assistant, 2000))
    .join("\n\n");
}

export interface ExtractOptions extends ClassifyOptions {
  allowInference?: boolean;
}

function stringField(entry: { [key: string]: unknown }, key: string): string {
  const value = entry[key];
  return typeof value === "string" ? value.trim() : "";
}

export async function extractCandidates(
  modelCaller: ModelCaller,
  turns: TurnLike[],
  opts: ExtractOptions = {},
  signal?: AbortSignal,
): Promise<ClassifiedCandidate[]> {
  const transcript = buildTranscript(turns);
  let text: string;
  try {
    text = await modelCaller(EXTRACTION_SYSTEM_PROMPT, transcript, signal);
  } catch (error) {
    if (error instanceof ExtractionError) throw error;
    throw new ExtractionError("model extraction failed: " + (error instanceof Error ? error.message : String(error)));
  }
  const parsed = extractJsonArray(text);
  if (parsed === null) {
    throw new ExtractionError("unparseable extraction output");
  }
  const transcriptNorm = normalizeForMatch(transcript);
  const out: ClassifiedCandidate[] = [];
  for (const rawEntry of parsed) {
    if (!rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) continue;
    const entry = rawEntry as { [key: string]: unknown };
    const content = redact(stringField(entry, "content")).replace(/\s+/g, " ").trim();
    const subject = redact(stringField(entry, "subject")).trim();
    const relation = redact(stringField(entry, "relation")).trim();
    const value = redact(stringField(entry, "value")).trim();
    if (!subject || !relation || !value || content.length === 0) continue;
    if (15 > content.length) continue;
    const kindRaw = stringField(entry, "kind");
    const kind: RecordKind = (CANDIDATE_KINDS as string[]).includes(kindRaw) ? (kindRaw as RecordKind) : "preference";
    const scope = stringField(entry, "scope") === "project" ? "project" : "global";
    const stance = stringField(entry, "stance") === "contrary" ? "contrary" : "supporting";
    const sourceTurn = typeof entry.source_turn === "number" ? Math.floor(entry.source_turn) : 0;
    const classified = classifyCandidate(entry, turns, transcriptNorm, opts);
    const turn = sourceTurn >= 1 ? turns[sourceTurn - 1] : undefined;
    out.push({
      content,
      kind,
      subject,
      relation,
      value,
      scope,
      provenance: classified.provenance,
      expiresAt: classified.expiresAt,
      quote: redact(stringField(entry, "quote")),
      stance,
      sourceTurn,
      turnId: turn ? (turn.turn_id ?? "") : "",
      sessionId: turn ? (turn.session_id ?? "") : "",
    });
  }
  return out;
}