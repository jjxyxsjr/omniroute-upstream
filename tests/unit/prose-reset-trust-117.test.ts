/**
 * fork-hook(#117 proseWallGate) ④ — a wall 429 whose PROSE carried a reset number is
 * authoritative in this fork (open-sse/services/proseResetTrust.ts). The gated shape is
 * wired through ONE term at the model-lockout call site in src/sse/services/auth.ts; the
 * ungated hint check serves the antigravity path in accountFallback.ts and is pinned by
 * the fork-modified upstream test `antigravity-429-quota-cooldown`. (The wiring itself is
 * anchored in the fork-hooks tables of tests/unit/wiring-guard.test.ts.)
 *
 * Before this file the auth.ts term had no test at all (155 §五十二 九:
 * "#188 … 无钉测试"; only the antigravity side path was pinned, by editing an
 * upstream test). These tests exercise the REAL markAccountUnavailable with a
 * production-shaped settings row (modelLockout enabled, maxCooldownMs = 30 min,
 * apikey connectionCooldown with upstream hints on) and a pinned clock.
 *
 * Run: node --import tsx/esm --test tests/unit/prose-reset-trust-117.test.ts
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omr-prose-reset-trust-"));
process.env.DATA_DIR = TEST_DATA_DIR;

const core = await import("../../src/lib/db/core.ts");
const providersDb = await import("../../src/lib/db/providers.ts");
const settingsDb = await import("../../src/lib/db/settings.ts");
const auth = await import("../../src/sse/services/auth.ts");
const af = await import("../../open-sse/services/accountFallback.ts");
const { forkProseWallIsAuthoritative, proseWallHintBypassesCap } =
  await import("../../open-sse/services/proseResetTrust.ts");

const MAX_COOLDOWN_MS = 30 * 60_000; // production: modelLockout.maxCooldownMs = 1800000
const DAY = 24 * 3600_000;
const PRODUCTION_MODEL_LOCKOUT = {
  enabled: true,
  errorCodes: [403, 404, 429, 502, 503, 504],
  baseCooldownMs: 120_000,
  maxCooldownMs: MAX_COOLDOWN_MS,
  maxBackoffSteps: 10,
  useExponentialBackoff: true,
};

// Pinned clock: 2026-11-29 04:00:00Z (12:00 Beijing).
const NOW = Date.UTC(2026, 10, 29, 4, 0, 0);
const BJ = 8 * 3600_000;
const H4 = 4 * 3600_000;
const D13 = 13 * DAY;
/** `msFromNow` rendered as the Beijing wall clock GLM and Ark print (no zone marker). */
const bjWallClock = (msFromNow: number) =>
  new Date(NOW + msFromNow + BJ).toISOString().replace("T", " ").slice(0, 19);
const GLM_WALL_ZH = (msFromNow: number) =>
  `已达到 5 小时的使用上限。您的限额将在 ${bjWallClock(msFromNow)} 重置。`;

const GLM = "glm-cn";
/** The production ark "coding" node id shape (real UUID suffix from the nnd.24 ④ repro). */
const ARK = "anthropic-compatible-d70a9997-f802-49b6-92fc-92a60a018fc2";
/** The production arkpay node id shape (140 §五: openai-compatible-chat-d4effcfa…). */
const ARKPAY = "openai-compatible-chat-d4effcfa";
/** An upstream built-in outside the production topology. It reaches the per-model branch
 * only through the connection-level `passthroughModels` opt-in. */
const OPENAI = "openai";

let realNow = Date.now;
test.before(async () => {
  realNow = Date.now;
  Date.now = () => NOW;
  await settingsDb.updateSettings({ modelLockout: PRODUCTION_MODEL_LOCKOUT });
});
test.after(() => {
  Date.now = realNow;
  af.clearAllModelLockouts();
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

/** Drive the real auth.ts path and report what it locked. */
async function lockFor(provider: string, status: number, text: string) {
  af.clearAllModelLockouts();
  const model = `m-${Math.random().toString(16).slice(2, 8)}`;
  // Upstream providers reach the per-model branch via the per-connection opt-in only.
  const passthroughModels = provider === OPENAI ? true : undefined;
  assert.equal(
    af.hasPerModelFailureScope(provider, model, passthroughModels, status, text),
    true,
    `${provider} must take the per-model lockout branch for this to be a meaningful test`
  );
  const conn = (await providersDb.createProviderConnection({
    provider,
    authType: "apikey",
    name: `trust-${Math.random().toString(16).slice(2, 8)}`,
    apiKey: "sk-test",
    isActive: true,
    testStatus: "active",
    rateLimitedUntil: null,
    backoffLevel: 0,
    providerSpecificData: {
      baseUrl: "http://127.0.0.1:8080/v1",
      ...(passthroughModels ? { passthroughModels } : {}),
    },
  })) as { id: string };
  const result = await auth.markAccountUnavailable(conn.id, status, text, provider, model);
  const info = af.getModelLockoutInfo(provider, conn.id, model);
  return { cooldownMs: result.cooldownMs, info, connId: conn.id, model };
}

test("#117 ④ hint check alone (the antigravity-path shape): finite, positive, at most 30 days", () => {
  for (const hint of [undefined, null, 0, -1, Number.NaN, Number.POSITIVE_INFINITY, "3600000"]) {
    assert.equal(
      proseWallHintBypassesCap(hint as unknown as number),
      false,
      `hint=${String(hint)}`
    );
  }
  assert.equal(proseWallHintBypassesCap(1), true);
  assert.equal(proseWallHintBypassesCap(30 * DAY), true, "the 30-day ceiling itself passes");
  assert.equal(proseWallHintBypassesCap(30 * DAY + 1), false, "one ms past the ceiling does not");
  // The hint check has no reason gate: that is the antigravity path's shape, kept as it was inline.
  assert.equal(proseWallHintBypassesCap(24 * DAY), true, "a FIXED 24h hint is a number and passes");
});

test("#117 ④ gated shape keeps the nnd.48 gates (quota_exhausted, not daily, numeric hint)", () => {
  const ok = { quotaResetHintMs: 4 * 3600_000 };
  assert.equal(forkProseWallIsAuthoritative(ok, "quota_exhausted"), true);
  // rate limits / 404 / 410 / server errors never bypass, whatever the prose says
  for (const reason of ["rate_limited", "not_found", "server_error", undefined, null]) {
    assert.equal(forkProseWallIsAuthoritative(ok, reason), false, `reason=${reason}`);
  }
  // daily-quota signals stay operator-capped
  assert.equal(
    forkProseWallIsAuthoritative({ ...ok, dailyQuotaExhausted: true }, "quota_exhausted"),
    false
  );
  // no numeric hint (the until-midnight default is injected downstream) → never trusted
  for (const hint of [undefined, null, 0, -1, Number.NaN, 31 * DAY]) {
    assert.equal(
      forkProseWallIsAuthoritative({ quotaResetHintMs: hint }, "quota_exhausted"),
      false,
      `hint=${hint}`
    );
  }
  assert.equal(
    forkProseWallIsAuthoritative({ quotaResetHintMs: 30 * DAY }, "quota_exhausted"),
    true
  );
});

test("#117 ④ GLM 1308 Chinese wall on glm-cn locks to the stated reset, past maxCooldownMs", async () => {
  const { cooldownMs, info } = await lockFor(GLM, 429, GLM_WALL_ZH(H4));
  assert.ok(cooldownMs > MAX_COOLDOWN_MS, `expected the wall honoured, got ${cooldownMs}ms`);
  assert.ok(Math.abs(cooldownMs - H4) < 5_000, `expected ~4h, got ${cooldownMs}ms`);
  assert.equal(info?.upstreamReset, true, "wall lock must survive a success (#188-A stamp)");
});

test("#117 ④ Ark monthly wall on a custom node locks to the stated reset (no 30-min re-hit loop)", async () => {
  // Dated shape — the production capture of 2026-11-06. Parses as body_iso_reset, i.e. it is
  // upstream-authoritative on its own; pinned here because this is the incident text.
  const dated = await lockFor(
    ARK,
    429,
    `You have exceeded the monthly usage quota. It will reset at ${bjWallClock(D13)} +0800`
  );
  assert.ok(
    Math.abs(dated.cooldownMs - D13) < 5_000,
    `dated: expected ~13d, got ${dated.cooldownMs}ms`
  );
  assert.equal(dated.info?.upstreamReset, true);
  // Relative prose from the same vendor is NOT upstream-authoritative (`body`): only the fork
  // term keeps it off the 30-minute cap.
  const relative = await lockFor(
    ARK,
    429,
    "You have exceeded the monthly usage quota. Resets in 13 days."
  );
  assert.ok(
    relative.cooldownMs > MAX_COOLDOWN_MS,
    `relative: expected the wall honoured, got ${relative.cooldownMs}ms`
  );
  assert.equal(relative.info?.upstreamReset, true);
  // The pay-as-you-go node (openai-compatible family) takes the same branch.
  const payg = await lockFor(ARKPAY, 429, "Individual quota reached. Resets in 131h.");
  assert.ok(
    payg.cooldownMs > MAX_COOLDOWN_MS,
    `payg: expected the wall honoured, got ${payg.cooldownMs}ms`
  );
  assert.equal(payg.info?.upstreamReset, true);
});

test("#117 ④ no re-hit loop: a wall lock outlives maxCooldownMs and survives a success; a capped lock does not", async () => {
  const walls: Array<[string, number, string]> = [
    [GLM, 429, GLM_WALL_ZH(H4)],
    [ARK, 429, "You have exceeded the monthly usage quota. Resets in 13 days."],
    [ARKPAY, 429, "You have exceeded the monthly usage quota. Resets in 13 days."],
  ];
  for (const [provider, status, text] of walls) {
    const { connId, model } = await lockFor(provider, status, text);
    try {
      // 31 minutes later — one minute past the operator cap. A capped lock would be gone
      // here and the next request would hit the wall again (the 2026-11-06 loop).
      Date.now = () => NOW + MAX_COOLDOWN_MS + 60_000;
      assert.equal(
        af.isModelLocked(provider, connId, model),
        true,
        `${provider}: wall lock must stand past maxCooldownMs`
      );
      // A 200 (e.g. a 1-token probe the wall lets through) must not clear it (#188-A).
      assert.equal(
        af.clearModelLockExemptingUpstreamResets(provider, connId, model),
        false,
        `${provider}: success must not clear a wall lock`
      );
      assert.equal(
        af.isModelLocked(provider, connId, model),
        true,
        `${provider}: still locked after a success`
      );
    } finally {
      Date.now = () => NOW;
    }
  }
  // Control: the same clock step DOES release an operator-capped lock (this is what a
  // missing fork term would turn every wall into).
  const capped = await lockFor(
    GLM,
    429,
    "[1310][Weekly/Monthly Limit Exhausted. Your current plan has run out of its weekly/monthly quota.]"
  );
  assert.ok(capped.cooldownMs <= MAX_COOLDOWN_MS);
  assert.equal(af.isModelLocked(GLM, capped.connId, capped.model), true, "control lock exists");
  Date.now = () => NOW + MAX_COOLDOWN_MS + 60_000;
  try {
    assert.equal(
      af.isModelLocked(GLM, capped.connId, capped.model),
      false,
      "capped lock expires with the cap"
    );
  } finally {
    Date.now = () => NOW;
  }
});

test("#117 ④ hintless, undated, daily and non-quota failures stay capped and unstamped", async () => {
  const cases: Array<[string, number, string]> = [
    [
      "daily quota text (synthetic until-midnight estimate, no numeric hint)",
      429,
      "You have exceeded your daily quota. It will reset at midnight.",
    ],
    [
      "google-shaped daily violation WITH a numeric hint (the daily gate is the only thing that caps it)",
      429,
      JSON.stringify({
        error: {
          code: 429,
          message: "Resource has been exhausted (e.g. check quota).",
          status: "RESOURCE_EXHAUSTED",
          details: [
            {
              "@type": "type.googleapis.com/google.rpc.QuotaFailure",
              violations: [
                {
                  quotaMetric:
                    "generativelanguage.googleapis.com/generate_content_free_tier_requests",
                  quotaId: "GenerateRequestsPerDayPerProjectPerModel-FreeTier",
                  quotaDimensions: { location: "global", model: "gemini-2.5-flash" },
                  quotaValue: "250",
                },
              ],
            },
          ],
        },
      }),
    ],
    [
      "weekly/monthly body WITHOUT a date (24h default, labelled body)",
      429,
      "[1310][Weekly/Monthly Limit Exhausted. Your current plan has run out of its weekly/monthly quota.]",
    ],
    ["5-hour body WITHOUT a date", 429, "[1308][Usage limit reached for 5 hour.]"],
    ["411 arrears (no upstream reset at all)", 411, "账户余额不足，请充值后重试。"],
    [
      "rate limit whose prose states a 2h wait (not quota_exhausted)",
      429,
      "Rate limit reached for requests per minute. Your rate limit will reset after 2h.",
    ],
  ];
  for (const [label, status, text] of cases) {
    const { cooldownMs, info, connId, model } = await lockFor(GLM, status, text);
    assert.ok(info, `${label}: must actually create a model lock`);
    assert.ok(
      cooldownMs <= MAX_COOLDOWN_MS,
      `${label}: expected the operator cap, got ${cooldownMs}ms`
    );
    assert.notEqual(
      info?.upstreamReset,
      true,
      `${label}: must not become a success-proof wall lock`
    );
    assert.equal(af.isModelLocked(GLM, connId, model), true, `${label}: lock exists`);
  }
  // A retired model (404) carries a FIXED 24h "hint" with no provenance: capped, because 404 is
  // not quota_exhausted.
  const { cooldownMs, info } = await lockFor(
    ARK,
    404,
    "The model `x` has been decommissioned. Please use a different model."
  );
  assert.ok(info, "404: must actually create a model lock");
  assert.ok(cooldownMs <= MAX_COOLDOWN_MS, `404: expected the operator cap, got ${cooldownMs}ms`);
  assert.notEqual(info?.upstreamReset, true);
});

test("#117 ④ scope unchanged by nnd.52 (relocation only): a provider outside the production topology keeps the ruling", async () => {
  const builtIn = await lockFor(OPENAI, 429, GLM_WALL_ZH(H4));
  assert.ok(
    builtIn.cooldownMs > MAX_COOLDOWN_MS,
    `expected the wall honoured as before nnd.52, got ${builtIn.cooldownMs}ms`
  );
  assert.equal(builtIn.info?.upstreamReset, true);
});
