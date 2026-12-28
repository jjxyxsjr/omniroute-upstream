/**
 * `reset-aware` rotates the targets whose score is within `resetAwareTieBandPercent`
 * (5% by default) of the leader on every request. A session pin must not defeat that
 * rotation across models that are tied, but it also must not keep a conversation on a
 * model that has fallen below the tie band.
 *
 * The pin therefore stays on the model that served the conversation while that model
 * is still within the leading tie band, and yields once the model ranks below it.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-reset-aware-tie-band-"));
const ORIGINAL_DATA_DIR = process.env.DATA_DIR;
process.env.DATA_DIR = TEST_DATA_DIR;

const core = await import("../../../src/lib/db/core.ts");
const providersDb = await import("../../../src/lib/db/providers.ts");
const quotaCache = await import("../../../src/domain/quotaCache.ts");
const { resolveComboTargetPipeline } =
  await import("../../../open-sse/services/combo/targetResolution.ts");
const { registerQuotaFetcher } = await import("../../../open-sse/services/quotaPreflight.ts");
const { clearAllStickyBindings, recordSuccessfulComboStickyBinding, stepKeyOf } =
  await import("../../../open-sse/services/combo/sessionStickiness.ts");
type ResolvedComboTarget = import("../../../open-sse/services/combo/types.ts").ResolvedComboTarget;

const noopLog = { info() {}, warn() {}, error() {}, debug() {} } as never;

const PRIMARY_PROVIDER = "openai";
const FALLBACK_PROVIDER = "anthropic";
const PRIMARY_MODEL = "openai/gpt-4o";
const FALLBACK_MODEL = "anthropic/claude-3";
const COMBO_NAME = "reset-aware-tie-band";

const percentUsedByAccount = new Map<string, number>();

test.after(() => {
  core.resetDbInstance();
  if (ORIGINAL_DATA_DIR === undefined) {
    delete process.env.DATA_DIR;
  } else {
    process.env.DATA_DIR = ORIGINAL_DATA_DIR;
  }
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

test.afterEach(() => {
  clearAllStickyBindings();
  quotaCache.__clearForTests();
  percentUsedByAccount.clear();
});

async function createAccount(
  provider: string,
  name: string,
  percentUsed?: number
): Promise<string> {
  const row = await providersDb.createProviderConnection({
    provider,
    authType: "apikey",
    apiKey: `sk-${name}`,
    name,
    isActive: true,
    testStatus: "active",
  });
  if (percentUsed !== undefined) percentUsedByAccount.set(row.id, percentUsed);
  return row.id;
}

/**
 * Factories registered for both providers even when a scenario reports no quota, so
 * expandTargetsByQuotaAwareConnections expands the accounts into one target per account.
 */
function registerQuotaFetchers(): void {
  for (const provider of [PRIMARY_PROVIDER, FALLBACK_PROVIDER]) {
    registerQuotaFetcher(provider, async (connectionId) => {
      const percentUsed = percentUsedByAccount.get(connectionId);
      if (percentUsed === undefined) return null;
      return {
        used: percentUsed * 100,
        total: 100,
        percentUsed,
        resetAt: new Date(Date.now() + 3 * 60 * 60 * 1000).toISOString(),
      };
    });
  }
}

function pipelineDeps(): never {
  return {
    body: { messages: [{ role: "user", content: "summarise the release notes" }] },
    combo: {
      id: COMBO_NAME,
      name: COMBO_NAME,
      strategy: "reset-aware",
      models: [
        { kind: "model", id: "primary", model: PRIMARY_MODEL, providerId: PRIMARY_PROVIDER },
        { kind: "model", id: "fallback", model: FALLBACK_MODEL, providerId: FALLBACK_PROVIDER },
      ],
      config: {},
    },
    strategy: "reset-aware",
    config: {},
    settings: {},
    allCombos: null,
    relayOptions: null,
    signal: null,
    apiKeyAllowedConnections: null,
    log: noopLog,
    resilienceSettings: { providerCooldown: { enabled: false } },
    isModelAvailable: undefined,
    handleSingleModelWithTimeout: async () => new Response("{}"),
    buildAutoCandidates: async () => [],
  } as never;
}

async function routed() {
  const result = await resolveComboTargetPipeline(pipelineDeps());
  assert.ok(!("earlyResponse" in result), "the pipeline must order targets, not answer early");
  if ("earlyResponse" in result) assert.fail("the pipeline answered early");
  return result;
}

function recordServedTurn(
  sticky: { messageHash: string | null },
  served: ResolvedComboTarget,
  effectiveConnectionId: string
): void {
  recordSuccessfulComboStickyBinding(
    { sticky: { messageHash: sticky.messageHash }, combo: { name: COMBO_NAME } },
    served.connectionId,
    effectiveConnectionId,
    served.modelStr,
    stepKeyOf(served.executionKey, served.connectionId)
  );
}

test("with the default tie band, two tied models keep the conversation on its served model", async () => {
  registerQuotaFetchers();
  // 30% and 33% used are within the default 5% tie band.
  await createAccount(PRIMARY_PROVIDER, "reset-aware-tie-primary", 0.3);
  await createAccount(FALLBACK_PROVIDER, "reset-aware-tie-fallback", 0.33);

  const firstTurn = await routed();
  assert.equal(firstTurn.orderedTargets.length, 2, "both tied models are in the pool");
  assert.ok(firstTurn.sticky.messageHash, "the conversation has a pin key");
  const served = firstTurn.orderedTargets[0];
  recordServedTurn(firstTurn.sticky, served, served.connectionId!);

  for (let turn = 2; turn <= 8; turn++) {
    const result = await routed();
    const leader = result.orderedTargets[0];
    assert.equal(
      leader.modelStr,
      served.modelStr,
      `turn ${turn}: the pin keeps the conversation on its served model through the tie rotation`
    );
    assert.equal(leader.connectionId, served.connectionId);
    assert.equal(result.sticky.stuck, true);
    recordServedTurn(result.sticky, leader, leader.connectionId!);
  }

  // Give the other model a score clearly outside the tie band. With the same reset
  // time, 80% used scores above 10% used; the served model now ranks below the band.
  const other = firstTurn.orderedTargets.find((target) => target !== served)!;
  percentUsedByAccount.set(served.connectionId!, 0.1);
  percentUsedByAccount.set(other.connectionId!, 0.8);
  const released = await routed();
  assert.equal(
    released.orderedTargets[0].modelStr,
    other.modelStr,
    "a model ranked below the tie band yields to the leader"
  );
  assert.equal(released.orderedTargets[0].connectionId, other.connectionId);
  assert.equal(released.sticky.stuck, false);
});

test("with the default tie band, two models that report no quota keep the conversation on its served model", async () => {
  registerQuotaFetchers();
  // No quota telemetry: both models score the same no-quota floor and always tie.
  await createAccount(PRIMARY_PROVIDER, "reset-aware-tie-primary");
  await createAccount(FALLBACK_PROVIDER, "reset-aware-tie-fallback");

  const firstTurn = await routed();
  assert.equal(firstTurn.orderedTargets.length, 2);
  assert.ok(firstTurn.sticky.messageHash, "the conversation has a pin key");
  const served = firstTurn.orderedTargets[0];
  recordServedTurn(firstTurn.sticky, served, served.connectionId!);

  for (let turn = 2; turn <= 8; turn++) {
    const result = await routed();
    assert.equal(
      result.orderedTargets[0].modelStr,
      served.modelStr,
      `turn ${turn}: the pin keeps the conversation on its served model`
    );
    assert.equal(result.orderedTargets[0].connectionId, served.connectionId);
    assert.equal(result.sticky.stuck, true);
    recordServedTurn(
      result.sticky,
      result.orderedTargets[0],
      result.orderedTargets[0].connectionId!
    );
  }
});
