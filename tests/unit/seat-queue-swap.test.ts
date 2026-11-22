/**
 * nnd.49 ⑤ (iid 250): per-seat queue-wait clamp — 排队预算钳制 + 超时换席。
 *
 * The "1/23 targets 0 attempted" 504 shape: a saturated seat's queue wait
 * (admission gates + per-connection limiter) ate the whole combo deadline.
 * The clamp tightens each seat's queue budget to
 * OMNIROUTE_SEAT_QUEUE_SWAP_MS (default 30s) so the wait fails fast as a
 * trusted-local 503 that the combo rotates away from (pool semantics). The
 * master switch OMNIROUTE_SEAT_QUEUE_SWAP=0 restores nnd.48 behavior without
 * a rebuild.
 */
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const testRoot = mkdtempSync(join(tmpdir(), "omniroute-seat-queue-swap-"));
const originalEnv = { ...process.env };
for (const [key, directory] of Object.entries({
  HOME: "home",
  DATA_DIR: "data",
  OMNIROUTE_PLUGINS_DIR: "plugins",
  XDG_CONFIG_HOME: "config",
  XDG_CACHE_HOME: "cache",
  XDG_DATA_HOME: "xdg-data",
})) {
  process.env[key] = join(testRoot, directory);
  mkdirSync(process.env[key]!, { recursive: true });
}
process.env.NODE_ENV = "test";
process.env.DISABLE_SQLITE_AUTO_BACKUP = "true";

const { resolveSeatQueueSwapBudgetMs, rethrowAdmissionError } = await import(
  "../../open-sse/handlers/chatCore/queueBudget.ts"
);
const {
  SEAT_QUEUE_TIMEOUT_CODE,
  LEGACY_RATE_LIMIT_QUEUE_TIMEOUT_CODE,
  markLocalRateLimitError,
  getTrustedLocalRateLimitError,
  markTrustedLocalRateLimitResponse,
} = await import("../../open-sse/services/rateLimitManager/errors.ts");
const { isComboRequestScopedFailure } = await import(
  "../../open-sse/services/combo/comboPredicates.ts"
);

after(() => {
  for (const key of [
    "HOME",
    "DATA_DIR",
    "OMNIROUTE_PLUGINS_DIR",
    "XDG_CONFIG_HOME",
    "XDG_CACHE_HOME",
    "XDG_DATA_HOME",
    "NODE_ENV",
    "DISABLE_SQLITE_AUTO_BACKUP",
  ]) {
    if (originalEnv[key] === undefined) delete process.env[key];
    else process.env[key] = originalEnv[key];
  }
  rmSync(testRoot, { recursive: true, force: true });
});

test("clamp math: default 30s, floors at 1s, ceilings at 5min, garbage falls back", () => {
  // Natural budget above the default clamp → clamped to 30_000.
  assert.equal(resolveSeatQueueSwapBudgetMs(120_000, {}), 30_000);
  // Natural budget below the clamp → untouched (the clamp never widens).
  assert.equal(resolveSeatQueueSwapBudgetMs(5_000, {}), 5_000);
  // Explicit override wins, clamped into [1_000, 300_000].
  assert.equal(resolveSeatQueueSwapBudgetMs(120_000, { OMNIROUTE_SEAT_QUEUE_SWAP_MS: "2000" }), 2_000);
  assert.equal(resolveSeatQueueSwapBudgetMs(120_000, { OMNIROUTE_SEAT_QUEUE_SWAP_MS: "1" }), 1_000);
  assert.equal(
    resolveSeatQueueSwapBudgetMs(600_000, { OMNIROUTE_SEAT_QUEUE_SWAP_MS: "999999999" }),
    300_000
  );
  // Garbage / negative → default 30s.
  assert.equal(resolveSeatQueueSwapBudgetMs(120_000, { OMNIROUTE_SEAT_QUEUE_SWAP_MS: "banana" }), 30_000);
  assert.equal(resolveSeatQueueSwapBudgetMs(120_000, { OMNIROUTE_SEAT_QUEUE_SWAP_MS: "-5" }), 30_000);
});

test("master switch: OMNIROUTE_SEAT_QUEUE_SWAP=0 restores the natural budget (nnd.48)", () => {
  assert.equal(
    resolveSeatQueueSwapBudgetMs(120_000, { OMNIROUTE_SEAT_QUEUE_SWAP: "0" }),
    120_000
  );
  // The ms override is inert while the master switch is off.
  assert.equal(
    resolveSeatQueueSwapBudgetMs(120_000, {
      OMNIROUTE_SEAT_QUEUE_SWAP: "0",
      OMNIROUTE_SEAT_QUEUE_SWAP_MS: "2000",
    }),
    120_000
  );
});

test("admission timeout brands SEAT_QUEUE_TIMEOUT only when the clamp was binding", () => {
  const capture = (fn: () => never): Error & { code?: string; status?: number } => {
    try {
      fn();
    } catch (error) {
      return error as Error & { code?: string; status?: number };
    }
    throw new Error("expected rethrowAdmissionError to throw");
  };
  const clampTrip = capture(() => rethrowAdmissionError(new Error("gate wait timed out"), true));
  assert.equal(clampTrip.code, SEAT_QUEUE_TIMEOUT_CODE);
  assert.equal(clampTrip.status, 503);
  assert.equal(getTrustedLocalRateLimitError(clampTrip)?.code, SEAT_QUEUE_TIMEOUT_CODE);

  const naturalTrip = capture(() => rethrowAdmissionError(new Error("gate wait timed out")));
  assert.equal(naturalTrip.code, LEGACY_RATE_LIMIT_QUEUE_TIMEOUT_CODE);
});

test("seat timeout stays request-scoped: no account/lockout attribution, rotates to the next seat", () => {
  // The trusted-local WeakMap brand — not the public code string — is what
  // the combo predicates key on. Real-world shape: the thrown branded error
  // becomes a 503 response carrying the transferred brand.
  const err = markLocalRateLimitError(new Error("seat queue timeout"), SEAT_QUEUE_TIMEOUT_CODE);
  const branded = new Response("seat queue timeout", { status: 503 });
  markTrustedLocalRateLimitResponse(branded, err);
  assert.equal(
    isComboRequestScopedFailure(branded, "seat queue timeout", { code: SEAT_QUEUE_TIMEOUT_CODE }),
    true,
    "the SEAT-branded 503 must classify request-scoped (local), never as an upstream account failure"
  );
  // Unbranded 503 with the same code string must NOT ride the trusted path —
  // provider-controlled bodies cannot forge provenance.
  const forged = new Response("seat queue timeout", { status: 503 });
  assert.equal(
    isComboRequestScopedFailure(forged, "seat queue timeout", { code: SEAT_QUEUE_TIMEOUT_CODE }),
    false,
    "a provider-controlled 503 body quoting the code must not classify request-scoped"
  );
});
