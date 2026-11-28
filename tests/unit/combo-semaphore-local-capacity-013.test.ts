// 013: account-semaphore queue timeouts are LOCAL capacity pressure, not
// upstream quota failures. chatCore returns HTTP 429 with
// error.code = SEMAPHORE_TIMEOUT / SEMAPHORE_QUEUE_FULL (errorType
// "account_semaphore_capacity") when the per-connection maxConcurrent gate
// times out or its FIFO queue is full. These bodies must stay request-scoped
// (no cooldown, no backoffLevel++, no failure classification) — a connection
// whose only "failure" is that OUR OWN queue was full must not enter the
// "colder the busier" feedback loop on narrow lanes like tx=1 / ark=3
// (deploy 195 §1).
//
// nnd.48 DR: originally 013 listed the semaphore codes inside the TERMINAL
// predicate isLocalQueueCapacityErrorBody (combo stops, no retry, no
// fallback). Upstream v3.8.53 #18442 — our own upstreamed refinement of this
// patch — carries the same 记账豁免 (request-scoped: no lockout / no cooldown
// / no connection blame) via isAccountSemaphoreCapacityFailure while
// deliberately KEEPING same-target retry and sibling fall-through ("a slot
// can free up while the retry waits"). The predicate membership was removed
// in favor of the upstream mechanism (see comboPredicates.ts nnd.48 DR);
// these tests now pin the new carriers of the exemption.
import test from "node:test";
import assert from "node:assert/strict";

import {
  isAccountSemaphoreCapacityFailure,
  isLocalQueueCapacityErrorBody,
  isRequestScopedUpstreamFailure,
} from "@omniroute/open-sse/services/combo/comboPredicates.ts";
import { createStreamingErrorResult } from "@omniroute/open-sse/handlers/chatCore/streamErrorResult.ts";
import { createErrorResult } from "@omniroute/open-sse/utils/error.ts";

test("013: semaphore-capacity predicate recognizes SEMAPHORE_TIMEOUT code", () => {
  assert.equal(isAccountSemaphoreCapacityFailure({ code: "SEMAPHORE_TIMEOUT" }), true);
  assert.equal(isRequestScopedUpstreamFailure({ code: "SEMAPHORE_TIMEOUT" }), true);
  // nnd.48 DR: …and it is NOT a terminal local-queue stop — the combo keeps
  // its retry/fall-through (upstream #18442, rate-limit-local-capacity tests).
  assert.equal(isLocalQueueCapacityErrorBody({ error: { code: "SEMAPHORE_TIMEOUT" } }), false);
});

test("013: semaphore-capacity predicate recognizes SEMAPHORE_QUEUE_FULL code", () => {
  assert.equal(isAccountSemaphoreCapacityFailure({ code: "SEMAPHORE_QUEUE_FULL" }), true);
  assert.equal(isRequestScopedUpstreamFailure({ code: "SEMAPHORE_QUEUE_FULL" }), true);
  assert.equal(isLocalQueueCapacityErrorBody({ error: { code: "SEMAPHORE_QUEUE_FULL" } }), false);
});

test("013: semaphore-capacity predicate recognizes account_semaphore_capacity type (case-insensitive)", () => {
  assert.equal(
    isAccountSemaphoreCapacityFailure({ type: "Account_Semaphore_Capacity" }),
    true
  );
  assert.equal(
    isRequestScopedUpstreamFailure({ type: "Account_Semaphore_Capacity" }),
    true
  );
  assert.equal(
    isLocalQueueCapacityErrorBody({ error: { type: "Account_Semaphore_Capacity" } }),
    false
  );
});

test("013: predicate still recognizes the RATE_LIMIT_QUEUE family (no regression)", () => {
  assert.equal(
    isLocalQueueCapacityErrorBody({ error: { code: "RATE_LIMIT_QUEUE_TIMEOUT" } }),
    true
  );
});

test("013: predicate rejects unrelated error codes", () => {
  assert.equal(isAccountSemaphoreCapacityFailure({ code: "RATE_LIMIT_EXCEEDED" }), false);
  assert.equal(isAccountSemaphoreCapacityFailure({ code: "UPSTREAM_429" }), false);
  assert.equal(isLocalQueueCapacityErrorBody({ error: { code: "RATE_LIMIT_EXCEEDED" } }), false);
  assert.equal(isLocalQueueCapacityErrorBody({ error: { code: "UPSTREAM_429" } }), false);
  assert.equal(isLocalQueueCapacityErrorBody(null), false);
});

test("013: streaming semaphore 429 body round-trips into the exemption", async () => {
  const result = createStreamingErrorResult(429, "Semaphore timeout", "SEMAPHORE_TIMEOUT");
  const raw = await result.response.text();
  const firstDataLine = raw.split("\n").find((line) => line.startsWith("data: "));
  assert.ok(firstDataLine, "SSE body must carry a data: line");
  const body = JSON.parse(firstDataLine.slice("data: ".length));
  assert.equal(body.error.code, "SEMAPHORE_TIMEOUT");
  // nnd.48 DR: the exemption carriers are the semaphore/request-scoped
  // predicates, not the terminal local-queue predicate.
  assert.equal(isAccountSemaphoreCapacityFailure(body.error), true);
  assert.equal(isRequestScopedUpstreamFailure(body.error), true);
  assert.equal(isLocalQueueCapacityErrorBody(body), false);
});

test("013: non-streaming semaphore 429 body round-trips into the exemption", async () => {
  // This is the exact call chatCore's semaphore branch must make — passing the
  // code (+ type) so the combo layer can classify the body as local capacity.
  // Before 013 the branch called createErrorResult(429, msg) with NO code,
  // leaving the non-streaming body unidentifiable.
  const result = createErrorResult(
    429,
    "Semaphore timeout",
    null,
    "SEMAPHORE_TIMEOUT",
    "account_semaphore_capacity"
  );
  const body = await result.response.json();
  assert.equal(body.error.code, "SEMAPHORE_TIMEOUT");
  assert.equal(body.error.type, "account_semaphore_capacity");
  assert.equal(isAccountSemaphoreCapacityFailure(body.error), true);
  assert.equal(isRequestScopedUpstreamFailure(body.error), true);
  assert.equal(isLocalQueueCapacityErrorBody(body), false);
});
