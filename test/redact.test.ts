import { test } from "node:test";
import assert from "node:assert/strict";
import { redact, redactTruncate } from "../redact.ts";
import { HindsightClient, buildRetainItem } from "../hindsight.ts";
import { completedReceipt, stubFetch } from "./harness.ts";

const SK = "sk-abcdefghijklmnopqrstuvwx123456";

test("redacts prefixed secret", () => {
  const out = redact("my key is " + SK + " ok");
  assert.equal(out.includes(SK), false);
  assert.match(out, /\[REDACTED-SECRET\]/);
});

test("redacts Bearer token", () => {
  const out = redact("Authorization: Bearer abcdefghijklmnopqrstuvwxyz0123456789");
  assert.equal(out.includes("abcdefghijklmnopqrstuvwxyz0123"), false);
  assert.match(out, /Bearer \[REDACTED\]/);
});

test("redacts PEM private key block", () => {
  const pem = "-----BEGIN PRIVATE KEY-----\nMIIBsecretmaterialhere\n-----END PRIVATE KEY-----";
  const out = redact("before " + pem + " after");
  assert.equal(out.includes("MIIBsecretmaterialhere"), false);
  assert.match(out, /\[REDACTED-PRIVATE-KEY\]/);
});

test("redacts named secret assignments", () => {
  const out = redact("api_key=supersecretvalue123 password: hunter2hunter2");
  assert.equal(out.includes("supersecretvalue123"), false);
  assert.equal(out.includes("hunter2hunter2"), false);
});

test("secret after char 2000 absent from redactTruncate output", () => {
  const input = "word ".repeat(420) + " " + SK;
  const out = redactTruncate(input, 2000);
  assert.equal(out.includes(SK), false);
  assert.equal(out.includes("[REDACTED-SECRET]"), false);
  assert.match(out, /\[truncated\]/);
});

test("secret before limit is redacted not truncated away raw", () => {
  const out = redactTruncate(SK + " " + "word ".repeat(420), 2000);
  assert.equal(out.includes(SK), false);
  assert.match(out, /\[REDACTED-SECRET\]/);
});

test("outbound retain payload contains no synthetic secret", async () => {
  const stub = stubFetch(() => completedReceipt());
  try {
    const client = new HindsightClient({ api_url: "http://hindsight.test", api_key: "testkey", bank: "punkyou" });
    const item = buildRetainItem({
      lineageKey: "abc123",
      recordId: "rec-1",
      revisionNo: 1,
      previousRevisionNo: null,
      previousContentHash: null,
      content: "The user token is " + SK + " for staging",
      kind: "preference",
      provenance: "user-stated",
      subject: "staging token",
      relation: "is",
      scope: "global",
      timestamp: "2026-01-01T00:00:00.000Z",
    });
    const result = await client.retain(item);
    assert.equal(result.state, "Completed");
    assert.equal(stub.calls.length, 1);
    assert.equal((stub.calls[0] as { body: string }).body.includes(SK), false);
    assert.equal(item.content.includes(SK), false);
  } finally {
    stub.restore();
  }
});
