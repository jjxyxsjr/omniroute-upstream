/**
 * Run: node --import tsx/esm --test tests/unit/glm-wall-lock-release.test.ts
 *
 * fork #210 (iid 277 reopen, 2026-12-03): GLM reset-card early refill releases
 * stamped quota-wall model lockouts. Case law comes from the 12-03 production
 * incident (six accounts full-but-locked for up to 3.5h; see 060 2026-12-03
 * 18:34 追加二): the wall stamp (#117④) is absolute by design — only positive
 * refill evidence may lift it before its declared instant.
 */
import test from "node:test";
import assert from "node:assert/strict";

const { releaseGlmWallLocksOnEarlyRefill, GLM_REFILL_PROOF_PERCENT } =
  await import("../../src/lib/usage/glmWallLockRelease.ts");
const { recordModelLockoutFailure, clearAllModelLockouts, isModelLocked, getAllModelLockouts } =
  await import("../../open-sse/services/accountFallback.ts");
const { refillAlreadyObserved, REFILL_PROOF_PERCENT } =
  await import("../../src/sse/services/quotaWallLockRestore.ts");

const GLM_CONN = "conn-glm-1";
const MAX = 30 * 24 * 3_600_000;

function armWall(provider = "glm-cn", model = "glm-5.3", cooldownMs = 3_600_000) {
  // Same shape the live [1308] path and the #224 restart replay use: exact
  // cooldown, uncapped, stamped upstreamReset (#117④ wall).
  recordModelLockoutFailure(provider, GLM_CONN, model, "quota_exhausted", 429, 30_000, null, {
    exactCooldownMs: cooldownMs,
    maxCooldownMs: MAX,
    exactCooldownIsUpstreamReset: true,
    scope: "exact",
  });
}

function armCappedQuotaLock(model = "glm-5.3") {
  // Reason quota_exhausted but NOT an upstream-reset stamp: capped backoff family.
  recordModelLockoutFailure("glm-cn", GLM_CONN, model, "quota_exhausted", 429, 30_000, null, {
    exactCooldownMs: 120_000,
    maxCooldownMs: MAX,
    exactCooldownIsUpstreamReset: false,
    scope: "exact",
  });
}

const conn = (over: Record<string, unknown> = {}) => ({
  id: GLM_CONN,
  provider: "glm-cn",
  testStatus: "active",
  ...over,
});

const usage = (remainingPercentage: number) => ({ quotas: { session: { remainingPercentage } } });

test("#210 releases a stamped wall lock when the refill is proven", () => {
  clearAllModelLockouts();
  armWall();
  assert.equal(isModelLocked("glm-cn", GLM_CONN, "glm-5.3"), true);
  assert.equal(getAllModelLockouts()[0].upstreamReset, true);

  const cleared = releaseGlmWallLocksOnEarlyRefill(conn(), usage(100));

  assert.equal(cleared, 1);
  assert.equal(isModelLocked("glm-cn", GLM_CONN, "glm-5.3"), false);
});

test("#210 keeps the wall when the window is below the proof bar (ordinary low reading)", () => {
  clearAllModelLockouts();
  armWall();

  const cleared = releaseGlmWallLocksOnEarlyRefill(conn(), usage(GLM_REFILL_PROOF_PERCENT - 5));

  assert.equal(cleared, 0);
  assert.equal(isModelLocked("glm-cn", GLM_CONN, "glm-5.3"), true);
});

test("#210 keeps the wall when the reading failed or has no session window (fail-closed)", () => {
  clearAllModelLockouts();
  armWall();

  assert.equal(releaseGlmWallLocksOnEarlyRefill(conn(), { message: "fetch failed" }), 0);
  assert.equal(releaseGlmWallLocksOnEarlyRefill(conn(), { quotas: {} }), 0);
  assert.equal(releaseGlmWallLocksOnEarlyRefill(conn(), {}), 0);
  assert.equal(isModelLocked("glm-cn", GLM_CONN, "glm-5.3"), true);
});

test("#210 never touches capped (non-stamped) quota locks — they keep their own lifecycle", () => {
  clearAllModelLockouts();
  armCappedQuotaLock();

  const cleared = releaseGlmWallLocksOnEarlyRefill(conn(), usage(100));

  assert.equal(cleared, 0);
  assert.equal(isModelLocked("glm-cn", GLM_CONN, "glm-5.3"), true);
});

test("#210 is GLM-only: a stamped wall on another provider is not released", () => {
  clearAllModelLockouts();
  armWall("openai-compatible-chat-x");

  const cleared = releaseGlmWallLocksOnEarlyRefill(
    conn({ provider: "openai-compatible-chat-x" }),
    usage(100)
  );

  assert.equal(cleared, 0);
  assert.equal(isModelLocked("openai-compatible-chat-x", GLM_CONN, "glm-5.3"), true);
});

test("#210 terminal accounts stay locked (banned/expired/deactivated/credits_exhausted)", () => {
  clearAllModelLockouts();
  armWall();

  const cleared = releaseGlmWallLocksOnEarlyRefill(
    conn({ testStatus: "credits_exhausted" }),
    usage(100)
  );

  assert.equal(cleared, 0);
  assert.equal(isModelLocked("glm-cn", GLM_CONN, "glm-5.3"), true);
});

test("#210 releases each stamped model of the connection (5.3 + 5.3-flash walls)", () => {
  clearAllModelLockouts();
  armWall("glm-cn", "glm-5.3");
  armWall("glm-cn", "glm-5.3-flash");

  const cleared = releaseGlmWallLocksOnEarlyRefill(conn(), usage(99));

  assert.equal(cleared, 2);
  assert.equal(isModelLocked("glm-cn", GLM_CONN, "glm-5.3"), false);
  assert.equal(isModelLocked("glm-cn", GLM_CONN, "glm-5.3-flash"), false);
});

test("#210 restart replay skips walls whose refill was already observed", () => {
  const wallTs = "2026-12-03T09:28:18.000Z";
  const snapAfter = [
    { created_at: "2026-12-03T09:20:00.000Z", remaining_percentage: 0 }, // before the wall
    { created_at: "2026-12-03T09:34:30.000Z", remaining_percentage: 100 }, // refill observed
  ];
  const snapLow = [
    { created_at: "2026-12-03T09:34:30.000Z", remaining_percentage: 30 }, // real burn, no refill
  ];

  assert.equal(refillAlreadyObserved(snapAfter, wallTs), true);
  assert.equal(refillAlreadyObserved(snapLow, wallTs), false);
  assert.equal(refillAlreadyObserved([], wallTs), false);
  assert.equal(
    refillAlreadyObserved([{ created_at: null, remaining_percentage: 100 }], wallTs),
    false
  );
  assert.equal(REFILL_PROOF_PERCENT, GLM_REFILL_PROOF_PERCENT); // the two bars stay one rule
});

test.after(() => {
  clearAllModelLockouts();
});
