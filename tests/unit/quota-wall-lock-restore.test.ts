/**
 * Run: node --import tsx/esm --test tests/unit/quota-wall-lock-restore.test.ts
 *
 * quotaWallLockRestore — first batch of real tests (iid 260 ⑯ follow-through).
 *
 * extractResetAtMs pins here cover the reset-timestamp parsing the restart
 * lockout restore relies on. The cases migrated verbatim from
 * tests/unit/quota-429-internalizer-113b.test.ts (deleted with the unwired
 * 429-internalizer module — this restore path was its only consumer).
 */
import test from "node:test";
import assert from "node:assert/strict";

const { extractResetAtMs } = await import("../../src/sse/services/quotaWallLockRestore.ts");

test("#113B nnd.41 extractResetAtMs: no-offset text stays UTC", () => {
  assert.equal(
    extractResetAtMs("reset at 2026-11-04T16:01:23Z"),
    Date.parse("2026-11-04T16:01:23Z")
  );
  assert.equal(extractResetAtMs("no timestamp here"), null);
});

test("#113B nnd.42: GLM [1308] bare timestamp is Beijing local (lock PAST reset, never before)", () => {
  // Production shape 2026-10-30: "您的限额将在 2026-10-30 18:50:24 重置" — no zone suffix.
  // Old parser read it as UTC → lock ended 8h early (5h wall released before the wall).
  const got = extractResetAtMs(
    "[1308][已达到 5 小时的使用上限。您的限额将在 2026-10-30 18:50:24 重置。]"
  );
  assert.equal(got, Date.parse("2026-10-30T18:50:24+08:00"));
});

test("#113B nnd.42: Z-suffixed ISO stays UTC (regression guard for the +08:00 default)", () => {
  assert.equal(
    extractResetAtMs("reset at 2026-11-04T16:01:23Z"),
    Date.parse("2026-11-04T16:01:23Z")
  );
});
