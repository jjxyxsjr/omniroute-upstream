import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// GitLab #440 / 二开#433: a GLM quota wall ([1308] typed account cap) locks the
// (provider, connection) ACCOUNT as a whole — the current per-model key let the
// same subscription re-dial under a sibling model id immediately (#417 note
// 55544 问二: 49 same-account re-hits after the first wall, 43 of them >5s
// apart — avoidable by "lock to the declared reset"). 1302-style transient
// rate limits (reason "rate_limited"/"rate_limit") keep the per-model key and
// every existing cooldown path untouched.

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-glm-account-lock-"));
process.env.DATA_DIR = dataDir;
const af = await import("../../open-sse/services/accountFallback.ts");
const { resetDbInstance } = await import("../../src/lib/db/core.ts");

test.after(() => {
  af.clearAllModelLockouts();
  resetDbInstance();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test.beforeEach(() => {
  af.clearAllModelLockouts();
});

const RESET_MS = 5 * 60 * 60 * 1000; // upstream declares a 5h window reset

function recordQuotaWall(provider: string, model: string) {
  return af.recordModelLockoutFailure(
    provider,
    "conn-zhipu-1",
    model,
    "quota_exhausted",
    429,
    30_000,
    null,
    {
      exactCooldownMs: RESET_MS,
      maxCooldownMs: RESET_MS,
      scope: "exact",
      exactCooldownIsUpstreamReset: true,
    }
  );
}

test("after a quota wall on one model id, a sibling model id on the same account is locked", () => {
  recordQuotaWall("glm-cn", "glm-5.3-flash");
  assert.equal(af.isModelLocked("glm-cn", "conn-zhipu-1", "glm-5.3-flash"), true);
  // The heart of the patch: the sibling model id rides the SAME account lock.
  assert.equal(
    af.isModelLocked("glm-cn", "conn-zhipu-1", "glm-5.2-max"),
    true,
    "the account-level key must cover sibling model ids (pre-patch: false)"
  );
  assert.ok(af.getModelLockoutInfo("glm-cn", "conn-zhipu-1", "glm-5.2-max"));
});

test("another account of the same provider is NOT locked by the wall", () => {
  recordQuotaWall("glm-cn", "glm-5.3");
  assert.equal(af.isModelLocked("glm-cn", "conn-zhipu-1", "glm-5.2-max"), true);
  assert.equal(
    af.isModelLocked("glm-cn", "conn-zhipu-2", "glm-5.2-max"),
    false,
    "the lock is per connection — a sibling account stays routable"
  );
});

test("a transient rate limit keeps the pre-patch per-model key (1302 unchanged)", () => {
  af.recordModelLockoutFailure(
    "glm-cn",
    "conn-zhipu-1",
    "glm-5.3",
    "rate_limit",
    429,
    3_000,
    null,
    { exactCooldownMs: 3_000, scope: "exact", exactCooldownIsUpstreamReset: true }
  );
  assert.equal(af.isModelLocked("glm-cn", "conn-zhipu-1", "glm-5.3"), true);
  assert.equal(
    af.isModelLocked("glm-cn", "conn-zhipu-1", "glm-5.2-max"),
    false,
    "1302-class concurrency walls must NOT spread to sibling models"
  );
});

test("a quota-wall success on the walled model clears the account lock (sibling freed too)", () => {
  recordQuotaWall("glm-cn", "glm-5.3-flash");
  assert.equal(af.isModelLocked("glm-cn", "conn-zhipu-1", "glm-5.2-max"), true);
  af.clearModelLock("glm-cn", "conn-zhipu-1", "glm-5.3-flash");
  assert.equal(
    af.isModelLocked("glm-cn", "conn-zhipu-1", "glm-5.2-max"),
    false,
    "clearing the wall must free the whole account lock"
  );
});

test("antigravity exact-scope quota locks stay per-model (no regression)", () => {
  af.recordModelLockoutFailure(
    "antigravity",
    "conn-agy-1",
    "gemini-3-pro",
    "quota_exhausted",
    429,
    30_000,
    null,
    { exactCooldownMs: RESET_MS, scope: "exact", exactCooldownIsUpstreamReset: true }
  );
  assert.equal(af.isModelLocked("antigravity", "conn-agy-1", "gemini-3-pro"), true);
  assert.equal(
    af.isModelLocked("antigravity", "conn-agy-1", "claude-sonnet-4"),
    false,
    "antigravity's exact-scope ruling is untouched by the account-level key"
  );
});
