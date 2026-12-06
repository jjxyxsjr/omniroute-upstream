/**
 * nnd.56 #211: a successful request must not lift a future planned blackout.
 * Pure logic — the auth.ts call site is pinned by wiring-guard (fork-hook #211).
 */
import assert from "node:assert/strict";
import test from "node:test";

const { keepPlannedBlackout } = await import("../../src/lib/usage/plannedBlackoutPreserve.ts");

// 2026-12-06T02:00:00+08:00 = 2026-12-05T18:00:00Z.
const NOW = Date.parse("2026-12-05T18:00:00Z");
const LABEL = "window-anchor-guard planned blackout";

test("a future planned blackout (ISO) survives the success-path clear", () => {
  const until = "2026-12-05T21:55:00.000Z"; // 05:55 BJ, still ahead
  assert.deepEqual(keepPlannedBlackout(until, LABEL, NOW), {
    rateLimitedUntil: until,
    lastError: LABEL,
  });
  // The label is kept as-is even when it is absent — the ISO value alone carries the ban.
  assert.deepEqual(keepPlannedBlackout(until, null, NOW), {
    rateLimitedUntil: until,
    lastError: null,
  });
});

test("real 429 cooldowns (epoch numerics) are not planned blackouts — cleared as before", () => {
  assert.equal(keepPlannedBlackout(NOW + 3_600_000, "rate limited", NOW), null);
  assert.equal(keepPlannedBlackout(String(NOW + 3_600_000), "rate limited", NOW), null);
});

test("an elapsed planned blackout is not preserved — the next success clears it", () => {
  assert.equal(keepPlannedBlackout("2026-12-05T17:55:00.000Z", LABEL, NOW), null);
});

test("clean or malformed rows yield null", () => {
  for (const bad of [null, undefined, "", "not a date", 0]) {
    assert.equal(keepPlannedBlackout(bad, null, NOW), null, String(bad));
  }
});
