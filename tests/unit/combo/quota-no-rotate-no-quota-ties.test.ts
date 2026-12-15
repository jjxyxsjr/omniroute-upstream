/**
 * resetAwareRotateNoQuotaTies (patch for GitLab #330 / research lane-order A2):
 * the reset-aware tie-band rotation treats a no-telemetry member's synthetic
 * floor score exactly like a real reading, so two pay-as-you-go lanes that both
 * score the floor rotate ~50/50 — the cheap lane stops being the deterministic
 * first choice and the declared fallback order is lost (upstream #18570 called
 * the rotation design, not a bug, so the knob is opt-in).
 *
 * With resetAwareRotateNoQuotaTies: false, members WITHOUT a quota reading keep
 * their stable-sorted position inside the tie band (combo declaration order);
 * reading-backed members still rotate among themselves. Default (unset/true)
 * keeps the historical rotate-everything behaviour byte for byte.
 *
 * These tests drive the real orderer through a real (temp) DB, mirroring
 * quota-no-quota-floor-env-cascade.test.ts.
 */
import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-qw-no-rotate-"));
process.env.DATA_DIR = dataDir;
const db = await import("../../../src/lib/db/providers.ts");
const core = await import("../../../src/lib/db/core.ts");
const { registerQuotaFetcher } = await import("../../../open-sse/services/quotaPreflight.ts");
const { orderTargetsByResetAwareQuota, orderTargetsByResetWindow, orderTargetsByExpiryFirst } =
  await import("../../../open-sse/services/combo/quotaStrategies.ts");
const {
  resolveResetAwareConfig,
  resolveResetWindowConfig,
  resolveExpiryFirstConfig,
  scoreResetAwareQuota,
} = await import("../../../open-sse/services/combo/quotaScoring.ts");
const { resolveComboSetupConfig } = await import("../../../open-sse/services/comboConfig.ts");
const { comboRuntimeConfigSchema } =
  await import("../../../src/shared/validation/schemas/combo.ts");

const log = { info() {}, warn() {}, debug() {}, error() {} };
// The live combo shape (deploy docs/140): session-only scoring, 15% band.
const LIVE_COMBO_CONFIG = {
  resetAwareSessionWeight: 1,
  resetAwareWeeklyWeight: 0,
  resetAwareTieBandPercent: 15,
};
const GATED = { ...LIVE_COMBO_CONFIG, resetAwareRotateNoQuotaTies: false };

after(() => {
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
 * GLM pool (quota fetcher, N accounts) followed by two pay-as-you-go lanes
 * with no fetcher — the declared order of the live combos (ctyun before ark).
 */
async function fixture(quota: () => unknown, glmAccounts = 2) {
  const glm = `glm-nr-${randomUUID()}`;
  const ctyun = `ctyun-nr-${randomUUID()}`;
  const ark = `ark-nr-${randomUUID()}`;
  for (let i = 0; i < glmAccounts; i++) {
    await db.createProviderConnection({
      provider: glm,
      name: `glm-${i}`,
      isActive: true,
      testStatus: "active",
      authType: "apikey",
    });
  }
  registerQuotaFetcher(glm, async () => quota());
  return { glm, ctyun, ark, targets: [target(glm), target(ctyun), target(ark)] };
}

/** A combo name nobody has routed yet: its rr counter is absent, as after a restart. */
function freshCombo(): string {
  return `nr-${randomUUID()}`;
}

/** Ordered provider (and connection) sequence of consecutive ordering calls. */
async function sequence(
  f: Awaited<ReturnType<typeof fixture>>,
  comboName: string,
  config: Record<string, unknown>,
  calls: number
) {
  const orders: Array<Array<{ provider: string; connectionId: string | null }>> = [];
  for (let i = 0; i < calls; i++) {
    const ordered = await orderTargetsByResetAwareQuota(f.targets, comboName, config, log);
    orders.push(
      ordered.map((entry) => ({ provider: entry.provider, connectionId: entry.connectionId }))
    );
  }
  return orders;
}

test("1. default (key absent): two no-reading lanes still rotate — old behaviour pinned", async () => {
  // Combo of just the two pay-as-you-go lanes: both score the default 0.5 floor
  // and tie inside the default 5% band.
  const ctyun = `ctyun-def-${randomUUID()}`;
  const ark = `ark-def-${randomUUID()}`;
  const comboName = freshCombo();
  const orders: string[][] = [];
  for (let i = 0; i < 4; i++) {
    const ordered = await orderTargetsByResetAwareQuota(
      [target(ctyun), target(ark)],
      comboName,
      {},
      log
    );
    orders.push(ordered.map((entry) => entry.provider));
  }
  // rr counter 0 → declaration order first, then rotating by one each call.
  assert.deepEqual(orders[0], [ctyun, ark]);
  assert.deepEqual(orders[1], [ark, ctyun]);
  assert.deepEqual(orders[2], [ctyun, ark]);
  assert.deepEqual(orders[3], [ark, ctyun]);
});

test("2. false: no-reading lanes keep declaration order across 2N consecutive requests", async () => {
  const f = await fixture(() => glmQuota());
  const orders = await sequence(f, freshCombo(), { resetAwareRotateNoQuotaTies: false }, 6);
  for (const order of orders) {
    // GLM absent from the tie band? It is healthy and leads; the paid lanes sit
    // behind it but must never swap between themselves.
    const paid = order.filter((entry) => entry.provider !== f.glm);
    assert.deepEqual(
      paid.map((entry) => entry.provider),
      [f.ctyun, f.ark]
    );
  }

  // The pure no-reading combo (GLM limitReached) also stays pinned.
  const dead = await fixture(() => ({ limitReached: true }));
  const deadOrders = await sequence(dead, freshCombo(), { resetAwareRotateNoQuotaTies: false }, 4);
  for (const order of deadOrders) {
    assert.deepEqual(order.map((entry) => entry.provider).slice(0, 2), [dead.ctyun, dead.ark]);
  }
});

test("3. false: reading-backed ties (GLM pool) still rotate", async () => {
  // Two GLM accounts with identical telemetry tie with each other; the paid
  // lanes (floor 0.05, band 15%) are OUTSIDE the band, so the tie set is the
  // GLM pair alone — the in-place rotation must keep rotating them.
  const f = await fixture(() => glmQuota(), 2);
  const config = { ...GATED, resetAwareNoQuotaFloor: 0.05 };
  const orders = await sequence(f, freshCombo(), config, 4);
  const glmLeaders = orders.map((order) => order[0]).filter((entry) => entry.provider === f.glm);
  assert.equal(glmLeaders.length, 4, "healthy GLM leads every call");
  const connIds = glmLeaders.map((entry) => entry.connectionId);
  assert.equal(new Set(connIds).size, 2, "the two GLM accounts alternate");
  assert.notEqual(connIds[0], connIds[1]);
  assert.equal(connIds[0], connIds[2]);
  assert.equal(connIds[1], connIds[3]);
});

test("4. false + GLM limitReached: paid lane order is [ctyun, ark] (declaration order)", async () => {
  const f = await fixture(() => ({ limitReached: true }), 2);
  const config = { ...GATED, resetAwareNoQuotaFloor: 0.05 };
  const orders = await sequence(f, freshCombo(), config, 3);
  for (const order of orders) {
    const providers = order.map((entry) => entry.provider);
    // -Infinity sorts last; the two floor-scored lanes stay in declared order.
    assert.deepEqual(providers.slice(0, 2), [f.ctyun, f.ark]);
    assert.ok(providers.slice(2).every((provider) => provider === f.glm));
  }
});

test("5. false + GLM near-exhaustion (guard-compressed but inside the band): GLM still leads", async () => {
  // 8% of the session left trips the exhaustion guard (10%) but still scores
  // above the floor AND inside the 15% band together with the paid lanes — the
  // exact shape where full rotation would hand the lead to a pay-as-you-go lane.
  const nearDrained = () => glmQuota(0.92);
  const f = await fixture(nearDrained, 1);
  const config = { ...GATED, resetAwareNoQuotaFloor: 0.05 };
  const cfg = resolveResetAwareConfig(config);
  const glmScore = scoreResetAwareQuota(nearDrained(), cfg).score;
  assert.ok(glmScore > cfg.noQuotaFloor, "test shape: guarded GLM still outscores the floor");
  assert.ok(
    glmScore - cfg.noQuotaFloor <= cfg.tieBand,
    "test shape: paid lanes sit inside the tie band"
  );

  const orders = await sequence(f, freshCombo(), config, 3);
  for (const order of orders) {
    assert.equal(order[0].provider, f.glm, "the reading-backed member keeps the lead");
    assert.deepEqual(order.map((entry) => entry.provider).slice(1), [f.ctyun, f.ark]);
  }
});

test("6. floor triage (flash shape, band 30%): healthy GLM leads only with floor 0.05", async () => {
  const f = await fixture(() => glmQuota(), 1);
  // Today's flash combo: floor left at the default 0.5 — above any healthy GLM
  // account (<= 0.45), so a pay-as-you-go lane steals the first dispatch.
  const flashToday = { ...GATED, resetAwareTieBandPercent: 30 };
  const todayOrders = await sequence(f, freshCombo(), flashToday, 2);
  for (const order of todayOrders) {
    assert.equal(order[0].provider, f.ctyun, "floor 0.5 keeps stealing the lead (the bug)");
  }
  // The config triage shipping with this patch: floor 0.05 puts telemetry back
  // in charge and the pinned lanes fall behind healthy GLM.
  const flashFixed = { ...flashToday, resetAwareNoQuotaFloor: 0.05 };
  const fixedOrders = await sequence(f, freshCombo(), flashFixed, 2);
  for (const order of fixedOrders) {
    assert.equal(order[0].provider, f.glm);
  }
});

test("7. reset-window / expiry-first behaviour is unchanged by the gate", async () => {
  // reset-window: two accounts whose weekly resets are 10s apart tie inside
  // the default 60s band and still rotate through the shared rotateLeadingTies
  // — with the new key present in the config it must be ignored.
  const rw = `rw-nr-${randomUUID()}`;
  for (let i = 0; i < 2; i++) {
    await db.createProviderConnection({
      provider: rw,
      name: `rw-${i}`,
      isActive: true,
      testStatus: "active",
      authType: "apikey",
    });
  }
  const resets = new Map<string, string>();
  registerQuotaFetcher(rw, async (connectionId: string) => {
    if (!resets.has(connectionId)) {
      resets.set(
        connectionId,
        new Date(Date.now() + 3600_000 + resets.size * 10_000).toISOString()
      );
    }
    return { window7d: { percentUsed: 0.5, resetAt: resets.get(connectionId) } };
  });
  const rwCombo = freshCombo();
  const first = await orderTargetsByResetWindow([target(rw)], rwCombo, GATED, log);
  const second = await orderTargetsByResetWindow([target(rw)], rwCombo, GATED, log);
  assert.equal(first.length, 2);
  assert.notEqual(first[0].connectionId, second[0].connectionId, "reset-window ties rotate");

  // expiry-first: no-telemetry targets score 0 → expanded (declaration) order,
  // no rotation — same as before the gate.
  const ctyun = `ctyun-ef-${randomUUID()}`;
  const ark = `ark-ef-${randomUUID()}`;
  for (let call = 0; call < 2; call++) {
    const ordered = await orderTargetsByExpiryFirst(
      [target(ctyun), target(ark)],
      freshCombo(),
      GATED,
      log
    );
    assert.deepEqual(
      ordered.map((entry) => entry.provider),
      [ctyun, ark]
    );
  }
});

test("8. wiring guard: the key is whitelisted and only the reset-aware resolver consumes it", () => {
  // API whitelist: the strict runtime-config schema accepts the boolean and
  // rejects non-booleans (z.boolean, no coercion).
  assert.equal(
    comboRuntimeConfigSchema.parse({ resetAwareRotateNoQuotaTies: false })
      .resetAwareRotateNoQuotaTies,
    false
  );
  assert.equal(
    comboRuntimeConfigSchema.safeParse({ resetAwareRotateNoQuotaTies: true }).success,
    true
  );
  assert.equal(
    comboRuntimeConfigSchema.safeParse({ resetAwareRotateNoQuotaTies: "banana" }).success,
    false
  );

  // Resolver: unset / garbage keep the historical default; only explicit false
  // opts out. The production cascade carries the combo-level key through.
  assert.equal(resolveResetAwareConfig({}).rotateNoQuotaTies, true);
  assert.equal(
    resolveResetAwareConfig({ resetAwareRotateNoQuotaTies: false }).rotateNoQuotaTies,
    false
  );
  assert.equal(
    resolveResetAwareConfig({ resetAwareRotateNoQuotaTies: "banana" }).rotateNoQuotaTies,
    true
  );
  const cascade = resolveComboSetupConfig({ config: GATED }, {});
  assert.equal(resolveResetAwareConfig(cascade).rotateNoQuotaTies, false);

  // The sibling strategies never see the knob.
  assert.equal("rotateNoQuotaTies" in resolveResetWindowConfig(GATED), false);
  assert.equal("rotateNoQuotaTies" in resolveExpiryFirstConfig(GATED), false);

  // The noQuota marker is only emitted for the no-reading branch.
  const cfg = resolveResetAwareConfig({});
  assert.equal(scoreResetAwareQuota(null, cfg).noQuota, true);
  assert.equal(scoreResetAwareQuota(undefined, cfg).noQuota, true);
  assert.equal(scoreResetAwareQuota("not-a-record", cfg).noQuota, true);
  assert.equal(scoreResetAwareQuota(glmQuota(), cfg).noQuota, undefined);
  assert.equal(scoreResetAwareQuota({ limitReached: true }, cfg).noQuota, undefined);
});
