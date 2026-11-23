/**
 * nnd.49b (fix/coldstart-fallback-first): OMNIROUTE_RESET_AWARE_NO_QUOTA_FLOOR was
 * dead on the production path after the nnd.49 D4 fusion.
 *
 * Upstream #18435 (fc89a4b2d5) turned the reset-aware no-quota floor into a per-combo
 * field, `resetAwareNoQuotaFloor`, and seeded DEFAULT_COMBO_CONFIG with 0.5. The fusion
 * kept our env dial as `config.resetAwareNoQuotaFloor ?? env` inside
 * resolveResetAwareConfig — but a request hands that function the CASCADE-MERGED config,
 * where the field is already the populated default 0.5, so `??` could never reach the
 * env. Only callers passing a raw config object (every pre-existing unit test) saw the
 * dial work.
 *
 * Production shape (env 0.05, tieBand 15%, sessionWeight 1): the pay-as-you-go fallback
 * seat has no quota fetcher, so it scores the floor. At 0.5 that is above ANY healthy
 * GLM account (0.45 × remaining + 0.55 × resetPressure ≤ 0.45). The fallback topped the
 * sorted list, sat inside the 15% tie band together with every GLM account, and — since
 * rrCounters starts at 0 per combo after a restart (startIndex 0 = no rotation) — led the
 * FIRST request of each combo per process, then every N-th new session after that.
 *
 * These tests drive the real orderer through the real config cascade.
 */
import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-qw-floor-cascade-"));
process.env.DATA_DIR = dataDir;
const db = await import("../../../src/lib/db/providers.ts");
const core = await import("../../../src/lib/db/core.ts");
const { registerQuotaFetcher } = await import("../../../open-sse/services/quotaPreflight.ts");
const { orderTargetsByResetAwareQuota } =
  await import("../../../open-sse/services/combo/quotaStrategies.ts");
const { resolveResetAwareConfig } =
  await import("../../../open-sse/services/combo/quotaScoring.ts");
const { getDefaultComboConfig, resolveComboConfig, resolveComboSetupConfig } =
  await import("../../../open-sse/services/comboConfig.ts");

const log = { info() {}, warn() {}, debug() {}, error() {} };
const ENV = "OMNIROUTE_RESET_AWARE_NO_QUOTA_FLOOR";
const GLM_ACCOUNTS = 7;
// The three parameters every live reset-aware combo carries (deploy docs/140).
const LIVE_COMBO_CONFIG = {
  resetAwareSessionWeight: 1,
  resetAwareWeeklyWeight: 0,
  resetAwareTieBandPercent: 15,
};

const originalEnv = process.env[ENV];
after(() => {
  if (originalEnv === undefined) delete process.env[ENV];
  else process.env[ENV] = originalEnv;
  core.resetDbInstance();
  fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

/** Same shape fetchGenericQuota hands the scorer for a GLM coding-plan account. */
function glmQuota(percentUsed = 0.03) {
  return {
    percentUsed,
    limitReached: false,
    window5h: { percentUsed, resetAt: new Date(Date.now() + 4 * 3600_000).toISOString() },
  };
}

function target(provider: string) {
  return {
    kind: "model" as const,
    stepId: randomUUID(),
    executionKey: `${provider}/${randomUUID()}`,
    modelStr: `${provider}/test-model`,
    provider,
    providerId: provider,
    connectionId: null,
    allowedConnectionIds: undefined,
    weight: 1,
    label: null,
  };
}

/**
 * A GLM-style provider (quota fetcher registered, N accounts in its pool) followed by
 * one pay-as-you-go provider with no fetcher — the declared order of the live combos,
 * which is what a same-score tie falls back to (index ascending).
 */
async function fixture(quota: () => unknown) {
  const glm = `glm-floor-${randomUUID()}`;
  const fallback = `payg-floor-${randomUUID()}`;
  for (let i = 0; i < GLM_ACCOUNTS; i++) {
    await db.createProviderConnection({
      provider: glm,
      name: `glm-${i}`,
      isActive: true,
      testStatus: "active",
      authType: "apikey",
    });
  }
  registerQuotaFetcher(glm, async () => quota());
  return { glm, fallback, targets: [target(glm), target(fallback)] };
}

/**
 * The production path: handleComboChat → resolveComboSetupConfig → strategy orderer.
 * `settings` is the app settings object ({} with a DB, null without one).
 */
function cascadeConfig(
  comboConfig: Record<string, unknown>,
  settings: Record<string, unknown> | null = {}
) {
  return resolveComboSetupConfig({ config: comboConfig }, settings);
}

/** A combo name nobody has routed yet: its rr counter is absent, as after a restart. */
function freshCombo(): string {
  return `floor-${randomUUID()}`;
}

/** Provider of the leading target of each consecutive request, in order. */
async function leaders(
  f: Awaited<ReturnType<typeof fixture>>,
  comboName: string,
  config: Record<string, unknown>,
  calls: number
): Promise<Array<string | undefined>> {
  const led: Array<string | undefined> = [];
  for (let i = 0; i < calls; i++) {
    const ordered = await orderTargetsByResetAwareQuota(f.targets, comboName, config, log);
    led.push(ordered[0]?.provider);
  }
  return led;
}

test("the env dial reaches the scorer through the real config cascade", () => {
  process.env[ENV] = "0.05";
  assert.equal(resolveResetAwareConfig(cascadeConfig(LIVE_COMBO_CONFIG)).noQuotaFloor, 0.05);
  // No-settings branch of resolveComboSetupConfig (getDefaultComboConfig spread).
  assert.equal(resolveResetAwareConfig(cascadeConfig(LIVE_COMBO_CONFIG, null)).noQuotaFloor, 0.05);
  assert.equal(getDefaultComboConfig().resetAwareNoQuotaFloor, 0.05);
});

test("first request of a fresh combo (rr counter 0) leads with GLM, not the no-fetcher fallback", async () => {
  process.env[ENV] = "0.05";
  const f = await fixture(() => glmQuota());
  const [first] = await leaders(f, freshCombo(), cascadeConfig(LIVE_COMBO_CONFIG), 1);
  assert.equal(first, f.glm);
});

test("healthy GLM keeps the lead across the tie rotation — the fallback never leads", async () => {
  process.env[ENV] = "0.05";
  const f = await fixture(() => glmQuota());
  const config = cascadeConfig(LIVE_COMBO_CONFIG);
  // Long enough for a fallback parked at the top of the sorted list to come round again.
  const led = await leaders(f, freshCombo(), config, GLM_ACCOUNTS * 3 + 1);
  assert.deepEqual([...new Set(led)], [f.glm]);
});

// Branch ruling for the incident: a cold start (fetcher has no quota yet) was NOT what
// put the fallback first. With the dial honoured a quota-less GLM seat scores the same
// 0.05 as the fallback, the declared order keeps GLM ahead, and the first request still
// leads with GLM — exactly the nnd.48 behaviour.
test("cold start (fetcher returns no quota on the first call) still leads with GLM", async () => {
  process.env[ENV] = "0.05";
  let cold = true;
  const f = await fixture(() => (cold ? null : glmQuota()));
  const comboName = freshCombo();
  const config = cascadeConfig(LIVE_COMBO_CONFIG);
  const [first] = await leaders(f, comboName, config, 1);
  cold = false;
  const [second] = await leaders(f, comboName, config, 1);
  assert.equal(first, f.glm);
  assert.equal(second, f.glm);
});

test("exhausted GLM still yields to the fallback", async () => {
  process.env[ENV] = "0.05";
  const config = cascadeConfig(LIVE_COMBO_CONFIG);
  const limitReached = await fixture(() => ({ limitReached: true }));
  const [atLimit] = await leaders(limitReached, freshCombo(), config, 1);
  assert.equal(atLimit, limitReached.fallback);

  // 2% of the session left with the reset four hours out scores ~0.02 — under the floor.
  const nearlyDrained = await fixture(() => glmQuota(0.98));
  const [drained] = await leaders(nearlyDrained, freshCombo(), config, 1);
  assert.equal(drained, nearlyDrained.fallback);
});

test("an explicit resetAwareNoQuotaFloor still outranks the env at every cascade layer", () => {
  process.env[ENV] = "0.05";
  const viaCombo = cascadeConfig({ ...LIVE_COMBO_CONFIG, resetAwareNoQuotaFloor: 0.2 });
  assert.equal(resolveResetAwareConfig(viaCombo).noQuotaFloor, 0.2);

  const viaDefaults = resolveComboConfig(
    { config: LIVE_COMBO_CONFIG },
    {
      comboDefaults: { resetAwareNoQuotaFloor: 0.3 },
    }
  );
  assert.equal(resolveResetAwareConfig(viaDefaults).noQuotaFloor, 0.3);

  const viaProvider = resolveComboConfig(
    { config: LIVE_COMBO_CONFIG },
    {
      providerOverrides: { glm: { resetAwareNoQuotaFloor: 0.4 } },
    },
    "glm"
  );
  assert.equal(resolveResetAwareConfig(viaProvider).noQuotaFloor, 0.4);

  // The combo's own value beats comboDefaults.
  const comboOverDefaults = resolveComboConfig(
    { config: { resetAwareNoQuotaFloor: 0.2 } },
    { comboDefaults: { resetAwareNoQuotaFloor: 0.3 } }
  );
  assert.equal(resolveResetAwareConfig(comboOverDefaults).noQuotaFloor, 0.2);
});

test("without a usable env value the cascade keeps the upstream default 0.5", () => {
  delete process.env[ENV];
  assert.equal(resolveResetAwareConfig(cascadeConfig(LIVE_COMBO_CONFIG)).noQuotaFloor, 0.5);
  assert.equal(resolveResetAwareConfig(cascadeConfig(LIVE_COMBO_CONFIG, null)).noQuotaFloor, 0.5);
  assert.equal(getDefaultComboConfig().resetAwareNoQuotaFloor, 0.5);

  process.env[ENV] = "banana";
  assert.equal(resolveResetAwareConfig(cascadeConfig(LIVE_COMBO_CONFIG)).noQuotaFloor, 0.5);
});
