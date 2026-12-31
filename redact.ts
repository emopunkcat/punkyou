/** Redaction: defense in depth, not a guarantee. Redact BEFORE truncation. */
const PATTERNS: [RegExp, string][] = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, "[REDACTED-PRIVATE-KEY]"],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/gi, "Bearer [REDACTED]"],
  [/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}\b/g, "[REDACTED-SECRET]"],
  [/\bgh[pousr]_[A-Za-z0-9]{16,}\b|\bgithub_pat_[A-Za-z0-9_]{16,}\b/g, "[REDACTED-GITHUB]"],
  [/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, "[REDACTED-SLACK]"],
  [/\bAKIA[0-9A-Z]{16}\b/g, "[REDACTED-AWS]"],
  [/((?:api[_-]?key|apikey|access[_-]?token|auth[_-]?token|refresh[_-]?token|password|passwd|secret|client[_-]?secret|private[_-]?key)\s*[:=]\s*)(["']?)[A-Za-z0-9._~+/=-]{8,}\2/gi, "$1[REDACTED]"],
  [/\b[A-Za-z0-9+/]{80,}={0,2}\b/g, "[REDACTED-BLOB]"],
  [/\b[0-9a-fA-F]{48,}\b/g, "[REDACTED-HEXBLOB]"],
];

export function redact(text: string): string {
  let out = text;
  for (const [pattern, replacement] of PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

/** Redact first, then truncate to limit chars (with marker when cut). */
export function redactTruncate(text: string, limit: number): string {
  const redacted = redact(text);
  return redacted.length > limit ? redacted.slice(0, limit) + "…[truncated]" : redacted;
}
