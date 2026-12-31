import { test } from "node:test";
import assert from "node:assert/strict";
import { redact, redactTruncate } from "../redact.ts";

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
