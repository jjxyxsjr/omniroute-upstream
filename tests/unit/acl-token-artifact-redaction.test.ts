// Regression test for the acl-token (aha bridge JWT) artifact-leak, 2026-12-25
// live reconciliation: call-log artifacts carry pipeline.clientRawRequest.headers,
// and the second redaction pass (protectPayloadForLog → redactPayload →
// isSensitivePayloadKey) is exact-key — "authorization" hits, but "acl-token"
// normalized ("acltoken") was in neither SENSITIVE_KEYS nor
// SENSITIVE_CHALLENGE_KEYS, so the header passed through with only the first
// pass's partial middle-mask (first 10 + last 5 chars of the JWT verbatim on
// disk). Adding "acltoken" to SENSITIVE_CHALLENGE_KEYS gives it the same
// "[REDACTED]" treatment as authorization.

import { test } from "node:test";
import assert from "node:assert/strict";

const { protectPayloadForLog } = await import("../../src/lib/logPayloads.ts");

test("protectPayloadForLog redacts acl-token headers like authorization", () => {
  const jwt =
    "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJhaGEtdXNlci0xMjM0NSJ9.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJVadQssw5c";
  const protectedPayload = protectPayloadForLog({
    headers: {
      "acl-token": jwt,
      authorization: `Bearer ${jwt}`,
      "x-api-key": "anthropic-key-xyz",
    },
  }) as Record<string, unknown>;

  const headers = protectedPayload.headers as Record<string, unknown>;
  assert.equal(
    headers["acl-token"],
    "[REDACTED]",
    "acl-token must be redacted like authorization, not middle-masked"
  );
  assert.equal(headers.authorization, "[REDACTED]");
  assert.equal(headers["x-api-key"], "[REDACTED]");
});

test("protectPayloadForLog redacts acl_token/aclToken spellings via normalization", () => {
  const protectedPayload = protectPayloadForLog({
    headers: {
      acl_token: "underscore-spelling-secret",
      aclToken: "camel-spelling-secret",
    },
  }) as Record<string, unknown>;

  const headers = protectedPayload.headers as Record<string, unknown>;
  assert.equal(headers["acl_token"], "[REDACTED]");
  assert.equal(headers.aclToken, "[REDACTED]");
});

test("protectPayloadForLog keeps non-credential token-ish keys intact", () => {
  // The exact-key semantics must not over-redact diagnostic fields that merely
  // contain "token" as a substring of a different word.
  const protectedPayload = protectPayloadForLog({
    headers: { "content-type": "application/json" },
    body: { tokenizeMode: "aggressive", maxTokens: 4096 },
  }) as Record<string, unknown>;

  assert.equal(
    (protectedPayload.headers as Record<string, unknown>)["content-type"],
    "application/json"
  );
  assert.equal((protectedPayload.body as Record<string, unknown>).tokenizeMode, "aggressive");
  assert.equal((protectedPayload.body as Record<string, unknown>).maxTokens, 4096);
});
