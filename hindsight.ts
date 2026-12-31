/**
 * Hindsight HTTP client + outbox worker.
 *
 * Contracts (pi-hindsight 4.1.2 direct mode, verified read-only):
 * - retain POST /v1/default/banks/{bank}/memories {items, async}
 * - item kind is server metadata, NOT a top-level field: kind/provenance go
 *   in metadata + tags, never a top-level "kind".
 * - recall has no tags filter; our records live in a dedicated bank and are
 *   injected from SQLite, never recalled from Hindsight.
 * - document GET/DELETE /v1/default/banks/{bank}/documents/{id}; 404 on GET
 *   means absent, 404 on DELETE means already gone (success).
 * - Re-POSTing the same document_id to supersede a revision is UNVERIFIED
 *   server-side; the outbox GET-verify detects mismatch and retries.
 * - Receipt classification copies pi-hindsight retainReceiptState logic.
 * Live API is unverified (HTTP 402 reported): failures stay pending here,
 * honestly, never counted as success.
 */
import type { Store } from "./store.ts";
import { redact } from "./redact.ts";

export type FetchLike = (url: string, init?: RequestInit) => ReturnType<typeof fetch>;
const defaultFetch: FetchLike = (url, init) => fetch(url, init);

export interface RetainMetadata {
  [key: string]: unknown;
}

export interface RetainItem {
  content: string;
  context: string;
  timestamp: string;
  document_id: string;
  tags: string[];
  metadata: RetainMetadata;
}

export interface RetainItemInput {
  lineageKey: string;
  recordId: string;
  revisionNo: number;
  previousRevisionNo: number | null;
  previousContentHash: string | null;
  content: string;
  kind: string;
  provenance: string;
  subject: string;
  relation: string;
  scope: string;
  timestamp: string;
}

/** Stable across revisions: re-POST updates the same document (unverified). */
export function documentIdFor(lineageKey: string): string {
  return "punkyou-" + lineageKey;
}

export function buildRetainItem(input: RetainItemInput): RetainItem {
  return {
    content: redact(input.content),
    context: "pi coding session: user learning (projection of local profile)",
    timestamp: input.timestamp,
    document_id: documentIdFor(input.lineageKey),
    tags: ["punkyou", input.kind, input.provenance],
    metadata: {
      source: "punkyou",
      record_id: input.recordId,
      revision_no: input.revisionNo,
      previous_revision: input.previousRevisionNo,
      previous_content_hash: input.previousContentHash,
      provenance: input.provenance,
      kind: input.kind,
      subject: input.subject,
      relation: input.relation,
      scope: input.scope,
    },
  };
}

function hasReceiptErrors(value: unknown): boolean {
  if (typeof value === "string") return value.trim().length > 0;
  if (Array.isArray(value)) return value.length > 0;
  if (value && typeof value === "object") return Object.keys(value).length > 0;
  return Boolean(value);
}

/** pi-hindsight retainReceiptState, returning "Failed" instead of throwing. */
export function classifyReceipt(status: number, receipt: { [key: string]: unknown }): string {
  const receiptStatus = typeof receipt.status === "string" ? receipt.status.toLowerCase().trim() : "";
  const explicitFailure =
    receipt.success === false ||
    receipt.failed === true ||
    receipt.failure === true ||
    receipt.cancelled === true ||
    receipt.canceled === true ||
    receipt.rejected === true ||
    hasReceiptErrors(receipt.error) ||
    hasReceiptErrors(receipt.errors) ||
    ["error", "failure", "failed", "cancelled", "canceled", "rejected"].includes(receiptStatus);
  if (explicitFailure) return "Failed";
  const isOperationId = (value: unknown) => (typeof value === "string" ? value.trim().length > 0 : typeof value === "number" && Number.isFinite(value));
  const hasOperation =
    isOperationId(receipt.operation_id) ||
    (Array.isArray(receipt.operation_ids) && receipt.operation_ids.some(isOperationId));
  if (
    status === 202 ||
    receipt.async === true ||
    hasOperation ||
    ["accepted", "queued", "pending", "processing", "submitted"].includes(receiptStatus)
  ) {
    return "Submitted";
  }
  if (["completed", "succeeded", "done"].includes(receiptStatus) || (receipt.success === true && receipt.async === false)) {
    return "Completed";
  }
  return "Unconfirmed";
}

interface AbortSignalStaticLike {
  any?: (signals: AbortSignal[]) => AbortSignal;
}

function combineSignal(signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(15000);
  if (!signal) return timeout;
  const anyFn = (AbortSignal as unknown as AbortSignalStaticLike).any;
  if (typeof anyFn !== "function") return signal;
  return anyFn([signal, timeout]);
}

export interface HindsightConfigLike {
  api_url: string;
  api_key: string;
  bank: string;
}

export class HindsightClient {
  baseUrl: string;
  apiKey: string;
  bank: string;
  fetchFn: FetchLike;

  constructor(config: HindsightConfigLike, fetchFn: FetchLike = defaultFetch) {
    this.baseUrl = config.api_url.replace(/\/+$/, "");
    this.apiKey = config.api_key;
    this.bank = config.bank;
    this.fetchFn = fetchFn;
  }

  memoriesPath(): string {
    return "/v1/default/banks/" + encodeURIComponent(this.bank) + "/memories";
  }

  documentPath(documentId: string): string {
    return "/v1/default/banks/" + encodeURIComponent(this.bank) + "/documents/" + encodeURIComponent(documentId);
  }

  headers(): { [key: string]: string } {
    return { "Content-Type": "application/json", Authorization: "Bearer " + this.apiKey };
  }

  async retain(item: RetainItem, signal?: AbortSignal) {
    const path = this.memoriesPath();
    let response: Response;
    try {
      response = await this.fetchFn(this.baseUrl + path, {
        method: "POST",
        headers: this.headers(),
        body: JSON.stringify({ items: [item], async: false }),
        signal: combineSignal(signal),
      });
    } catch {
      return { state: "Failed", status: 0 };
    }
    if (response.status >= 400) return { state: "Failed", status: response.status };
    let receipt: { [key: string]: unknown } = {};
    try {
      const data: unknown = await response.json();
      if (data && typeof data === "object" && !Array.isArray(data)) {
        const receiptObj = data as { [key: string]: unknown };
        receipt = receiptObj;
      }
    } catch {
      receipt = {};
    }
    let state = classifyReceipt(response.status, receipt);
    if (state === "Unconfirmed" && Array.isArray(receipt.results) && receipt.results.length > 0) {
      const first: unknown = receipt.results[0];
      if (first && typeof first === "object" && "state" in first && first.state === "Failed") {
        state = "Failed";
      } else if (first && typeof first === "object") {
        const firstObj = first as { [key: string]: unknown };
        state = classifyReceipt(response.status, firstObj);
      }
    }
    return { state, status: response.status };
  }

  async getDocument(documentId: string, signal?: AbortSignal) {
    try {
      const response = await this.fetchFn(this.baseUrl + this.documentPath(documentId), {
        headers: this.headers(),
        signal: combineSignal(signal),
      });
      if (response.status === 404) return null;
      if (response.status >= 400) return null;
      const data: unknown = await response.json();
      if (!data || typeof data !== "object") return null;
      const root = data as { [key: string]: unknown };
      const doc = (root.document && typeof root.document === "object" ? (root.document as { [key: string]: unknown }) : root);
      const content = typeof doc.content === "string" ? doc.content : "";
      return { content, raw: data };
    } catch {
      return null;
    }
  }

  async deleteDocument(documentId: string, signal?: AbortSignal) {
    try {
      const response = await this.fetchFn(this.baseUrl + this.documentPath(documentId), {
        method: "DELETE",
        headers: this.headers(),
        signal: combineSignal(signal),
      });
      if (response.status === 404) return { ok: true, status: 404 };
      return { ok: response.status > 199 && response.status < 300, status: response.status };
    } catch {
      return { ok: false, status: 0 };
    }
  }
}

function normContent(text: string): string {
  return text.toLowerCase().replace(/\s+/g, " ").trim();
}

function backoffError(status: number, path: string): string {
  return "HTTP " + status + " " + path;
}

export interface DrainSummary {
  completed: number;
  accepted: number;
  failed: number;
  dead: number;
  skippedObsolete: number;
}

export async function drainOutbox(store: Store, client: HindsightClient, signal?: AbortSignal, limit = 25) {
  const summary: DrainSummary = { completed: 0, accepted: 0, failed: 0, dead: 0, skippedObsolete: 0 };
  if (store.closed) return summary;
  const rows = store.listOutboxDrainable(limit);
  for (const row of rows) {
    if (store.closed) break;
    if (signal && signal.aborted) break;
    if (row.op === "delete") {
      const result = await client.deleteDocument(row.document_id, signal);
      if (store.closed) break;
      if (result.ok) {
        store.updateOutbox(row.id, "completed", row.attempts, null, null);
        store.markDeletionDone(row.document_id);
        summary.completed++;
      } else {
        const attempts = row.attempts + 1;
        const error = backoffError(result.status, client.documentPath(row.document_id));
        if (attempts >= 8) {
          store.updateOutbox(row.id, "dead", attempts, error, null);
          store.markDeletionFailed(row.document_id);
          summary.dead++;
        } else {
          const retryAt = new Date(Date.now() + Math.min(30000 * Math.pow(2, attempts), 900000)).toISOString();
          store.updateOutbox(row.id, "pending", attempts, error, retryAt);
          summary.failed++;
        }
      }
      continue;
    }
    // retain op
    let payload: RetainItem;
    try {
      payload = JSON.parse(row.payload_json) as RetainItem;
    } catch {
      store.updateOutbox(row.id, "dead", row.attempts + 1, backoffError(0, client.memoriesPath()), null);
      summary.dead++;
      continue;
    }
    const currentRevisionNo = store.getCurrentRevisionNo(row.record_id);
    if (currentRevisionNo === null) {
      store.deleteOutboxRow(row.id);
      summary.skippedObsolete++;
      continue;
    }
    if (row.revision_no !== null && row.revision_no < currentRevisionNo) {
      store.deleteOutboxRow(row.id);
      summary.skippedObsolete++;
      continue;
    }
    if (row.status === "accepted") {
      const doc = await client.getDocument(row.document_id, signal);
      if (store.closed) break;
      if (doc && normContent(doc.content) === normContent(payload.content)) {
        store.updateOutbox(row.id, "completed", row.attempts, null, null);
        summary.completed++;
        continue;
      }
      store.updateOutbox(row.id, "pending", row.attempts, null, null);
    }
    const result = await client.retain(payload, signal);
    if (store.closed) break;
    if (result.state === "Completed") {
      store.updateOutbox(row.id, "completed", row.attempts, null, null);
      summary.completed++;
    } else if (result.state === "Submitted" || result.state === "Unconfirmed") {
      store.updateOutbox(row.id, "accepted", row.attempts, null, null);
      summary.accepted++;
    } else {
      const attempts = row.attempts + 1;
      const error = backoffError(result.status, client.memoriesPath());
      if (attempts >= 8) {
        store.updateOutbox(row.id, "dead", attempts, error, null);
        summary.dead++;
      } else {
        const retryAt = new Date(Date.now() + Math.min(30000 * Math.pow(2, attempts), 900000)).toISOString();
        store.updateOutbox(row.id, "pending", attempts, error, retryAt);
        summary.failed++;
      }
    }
  }
  return summary;
}