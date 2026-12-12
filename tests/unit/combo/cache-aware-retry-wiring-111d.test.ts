/**
 * nnd.50 #111-④ — cache-aware retry, wired for real.
 *
 * The combo set-retry loop (comboAttemptLoop.ts) redispatches every target in
 * index order on each set-try. After a transient upstream failure the request
 * therefore walked to the NEXT account, which has to prefill the whole
 * conversation again (production, 2026-11: 163 account switches on 100k+-token
 * requests; 9.5s mean first byte after a switch vs 0.7s without).
 *
 * Contract — the previous set-try's LAST attempted target moves to the head of
 * the next set-try ONLY when every clause holds; otherwise the dispatch order,
 * the gates and the logs are byte-identical to the loop before this feature:
 *   1. setTry > 0 and more than one candidate;
 *   2. that attempt failed with a transient upstream error (500/502/503/504,
 *      network) — never 429, another 4xx, a stream readiness deadline, context
 *      overflow or auth;
 *   3. the target is pinned to a connection the state-based pre-dispatch gates
 *      would still let run (a cooled/banned/capped/broken connection is never
 *      promoted back);
 *   4. OMNIROUTE_CACHE_AWARE_RETRY is not off.
 *
 * Three layers: the pure decision (no DB), the attempt loop with stubbed
 * gates/attempt, and handleComboChat with the real gates and attempt.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-cache-aware-retry-"));
const ORIGINAL_DATA_DIR = process.env.DATA_DIR;
process.env.DATA_DIR = TEST_DATA_DIR;

const { isCacheAwareRetryEnabled, promoteCacheAwareCandidate, resolveCacheAwareRetryCandidate } =
  await import("../../../open-sse/services/combo/cacheAwareRetry.ts");
const { dispatchWithCooldownRetry } =
  await import("../../../open-sse/services/combo/comboAttemptLoop.ts");
const { handleComboChat } = await import("../../../open-sse/services/combo.ts");
const { clearAllModelLockouts, recordModelLockoutFailure } =
  await import("../../../open-sse/services/accountFallback.ts");
const { resetAllCircuitBreakers } = await import("../../../src/shared/utils/circuitBreaker.ts");
const { resetDbInstance } = await import("../../../src/lib/db/core.ts");
import type {
  AttemptLoopDeps,
  AttemptLoopState,
  ExecuteTargetResult,
  GateDecision,
} from "../../../open-sse/services/combo/attemptLoopTypes.ts";
import type { CacheAwareAttemptFailure } from "../../../open-sse/services/combo/cacheAwareRetry.ts";
import type { ResolvedComboTarget } from "../../../open-sse/services/combo/types.ts";

// The deadline-failure sub-budget (production env) would terminate the combo
// before a set retry; the readiness case below needs the retry to happen.
const ORIGINAL_DEADLINE_BUDGET = process.env.OMNIROUTE_COMBO_MAX_DEADLINE_FAILURES;
delete process.env.OMNIROUTE_COMBO_MAX_DEADLINE_FAILURES;

type LogLine = { level: "info" | "warn"; tag: string; message: string; meta: unknown };

function capturingLog(lines: LogLine[] = []) {
  const push =
    (level: "info" | "warn") =>
    (tag: string, message: string, ...rest: unknown[]) =>
      lines.push({ level, tag, message, meta: rest[0] });
  return { info: push("info"), warn: push("warn"), error() {}, debug() {} };
}

function triggers(lines: LogLine[]) {
  return lines.filter((line) => line.tag === "CACHE_AWARE_RETRY");
}

// ── Layer 1: the pure decision ────────────────────────────────────────────────

function pinnedTarget(name: string): ResolvedComboTarget {
  return {
    kind: "model",
    stepId: `step-${name}`,
    executionKey: `key-${name}`,
    modelStr: `${name}-provider/${name}-model`,
    provider: `${name}-provider`,
    providerId: null,
    connectionId: `conn-${name}`,
    weight: 1,
    label: null,
  };
}

function digest(
  target: ResolvedComboTarget,
  index: number,
  status: number,
  retryable = true
): CacheAwareAttemptFailure {
  return {
    index,
    executionKey: target.executionKey,
    connectionId: target.connectionId,
    status,
    retryable,
  };
}

const THREE = ["alpha", "beta", "gamma"].map(pinnedTarget);

function decide(opts: {
  setTry?: number;
  order?: number[];
  targets?: ResolvedComboTarget[];
  previousFailure?: CacheAwareAttemptFailure | null;
  enabled?: boolean;
}) {
  return resolveCacheAwareRetryCandidate({
    setTry: opts.setTry ?? 1,
    order: opts.order ?? [0, 1, 2],
    targets: opts.targets ?? THREE,
    previousFailure: opts.previousFailure ?? null,
    enabled: opts.enabled ?? true,
  });
}

test("① a transient 5xx on the last attempt picks that target; promotion is a stable move to the front", () => {
  const candidate = decide({ previousFailure: digest(THREE[2], 2, 503) });
  assert.deepEqual(candidate, { index: 2, connectionId: "conn-gamma", status: 503 });
  assert.deepEqual(promoteCacheAwareCandidate([0, 1, 2], 2), [2, 0, 1]);
  assert.deepEqual(promoteCacheAwareCandidate([0, 1, 2, 3], 2), [2, 0, 1, 3]);
  // Pure: the caller's array is left alone (the loop keeps its own indices).
  const order = [0, 1, 2];
  promoteCacheAwareCandidate(order, 2);
  assert.deepEqual(order, [0, 1, 2]);
});

test("every upstream 5xx in the transient set qualifies, 500 included", () => {
  for (const status of [500, 502, 503, 504]) {
    assert.equal(
      decide({ previousFailure: digest(THREE[1], 1, status) })?.index,
      1,
      String(status)
    );
  }
});

test("② a 429 (or any other 4xx the loop calls transient) never promotes", () => {
  for (const status of [429, 408]) {
    assert.equal(decide({ previousFailure: digest(THREE[2], 2, status) }), null, String(status));
  }
});

test("③ a failure the loop did not classify as transient (stream readiness deadline) never promotes", () => {
  assert.equal(decide({ previousFailure: digest(THREE[2], 2, 504, false) }), null);
});

test("the first set-try, a single candidate, a missing or already-first failure are all no-ops", () => {
  assert.equal(decide({ setTry: 0, previousFailure: digest(THREE[2], 2, 503) }), null);
  assert.equal(
    decide({ order: [2], targets: [THREE[2]], previousFailure: digest(THREE[2], 2, 503) }),
    null
  );
  assert.equal(decide({ previousFailure: null }), null);
  // Already first in the dispatch order: nothing to move, so nothing to log.
  assert.equal(decide({ previousFailure: digest(THREE[0], 0, 503) }), null);
});

test("⑥ OMNIROUTE_CACHE_AWARE_RETRY=0/false/off disables the promotion; unset is on", () => {
  assert.equal(decide({ enabled: false, previousFailure: digest(THREE[2], 2, 503) }), null);
  assert.equal(isCacheAwareRetryEnabled({}), true);
  assert.equal(isCacheAwareRetryEnabled({ OMNIROUTE_CACHE_AWARE_RETRY: "1" }), true);
  assert.equal(isCacheAwareRetryEnabled({ OMNIROUTE_CACHE_AWARE_RETRY: "true" }), true);
  assert.equal(isCacheAwareRetryEnabled({ OMNIROUTE_CACHE_AWARE_RETRY: "on" }), true);
  for (const off of ["0", "false", "off", "OFF", " false "]) {
    assert.equal(isCacheAwareRetryEnabled({ OMNIROUTE_CACHE_AWARE_RETRY: off }), false, off);
  }
});

test("⑦ a previous attempt that is not among the candidates is a no-op", () => {
  // Index outside the pool.
  assert.equal(decide({ previousFailure: { ...digest(THREE[2], 9, 503) } }), null);
  // A stale digest: the index exists but names another target.
  assert.equal(decide({ previousFailure: { ...digest(THREE[2], 1, 503) } }), null);
  // The index is valid but the set no longer dispatches it.
  assert.equal(decide({ order: [0, 1], previousFailure: digest(THREE[2], 2, 503) }), null);
});

test("a target that pins no connection is never promoted (the account is not the loop's to pick)", () => {
  const unpinned = { ...THREE[2], connectionId: null };
  assert.equal(
    decide({ targets: [THREE[0], THREE[1], unpinned], previousFailure: digest(unpinned, 2, 503) }),
    null
  );
});

test("a fallback-only (protected-priority) target is never promoted ahead of the normal pool", () => {
  const protectedTarget = { ...THREE[2], fallbackOnlyOnQuotaExhaustion: true };
  assert.equal(
    decide({
      targets: [THREE[0], THREE[1], protectedTarget],
      previousFailure: digest(protectedTarget, 2, 503),
    }),
    null
  );
});

// ── Layer 2: the attempt loop with stubbed gates and attempt ──────────────────

type AttemptHook = (index: number, state: AttemptLoopState, call: number) => ExecuteTargetResult;

function okResponse() {
  return new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

/** Every target of set-try 0 fails (publishing `digestFor(index)`); set-try 1 succeeds at once. */
function failFirstSetThenOk(
  count: number,
  digestFor: (index: number, state: AttemptLoopState) => CacheAwareAttemptFailure | null
): AttemptHook {
  return (index, state, call) => {
    if (call > count) return { ok: true, response: okResponse() };
    const failure = digestFor(index, state);
    if (failure) state.lastAttemptFailure = failure;
    return { ok: false };
  };
}

async function runLoop(opts: {
  targets: ResolvedComboTarget[];
  onAttempt: AttemptHook;
  maxSetRetries?: number;
  config?: Record<string, unknown>;
  logLines?: LogLine[];
}) {
  const gateOrder: number[] = [];
  const attemptOrder: number[] = [];
  const logLines = opts.logLines ?? [];
  const state: AttemptLoopState = {
    orderedTargets: opts.targets,
    fallbackCount: 0,
    recordedAttempts: 0,
    comboErrors: [],
    lastError: null,
    lastStatus: null,
    earliestRetryAfter: null,
    comboExpired: false,
    exhaustedProviders: new Set<string>(),
    exhaustedConnections: new Set<string>(),
    transientRateLimitedProviders: new Set<string>(),
    abortControllers: new Map(),
    dispatchedTargets: new Set<string>(),
    targetFailureTrust: new Map(),
    comboAttemptOrder: [],
    skippedForCircuitOpen: false,
    earliestCircuitOpenRetryMs: 0,
    globalAttempts: 0,
    observedFailure: false,
    allObservedFailuresQuota: true,
    requestScopedRejectedModelKeys: new Set<string>(),
    observeFailure() {},
  };
  const deps: AttemptLoopDeps = {
    strategy: "priority",
    combo: { name: `cache-aware-retry-${Math.random()}`, models: [] },
    config: opts.config ?? {},
    log: capturingLog(logLines),
    settings: null,
    resilienceSettings: {
      providerCooldown: { enabled: false },
    } as AttemptLoopDeps["resilienceSettings"],
    sticky: { targets: [], messageHash: null, stuck: false },
    effectiveSessionId: null,
    preScreenMap: new Map(),
    quotaCutoffResetWindowConfig: {} as AttemptLoopDeps["quotaCutoffResetWindowConfig"],
    maxRetries: 0,
    traceInvocationId: `inv-cache-aware-${Math.random()}`,
    clientRequestedStream: false,
    handleSingleModelWithTimeout: async () => {
      throw new Error("the attempt loop test never dispatches upstream");
    },
    isModelAvailable: async () => true,
    body: { messages: [{ role: "user", content: "hi" }] },
    startTime: Date.now(),
    releaseStickyPinOnFailure() {},
    clearStaleLKGP() {},
  };
  const response = await dispatchWithCooldownRetry({
    state,
    deps,
    extra: {
      maxSetRetries: opts.maxSetRetries ?? 1,
      setRetryDelayMs: 0,
      comboTimeoutMs: 0,
      comboStartTime: Date.now(),
      comboCooldownWaitEnabled: false,
      comboCooldownAttempt: { current: 0 },
      comboCooldownBudgetLeftMs: { current: 0 },
      evaluateGates: async ({
        index,
        state,
      }: {
        index: number;
        state: AttemptLoopState;
        deps: AttemptLoopDeps;
      }): Promise<GateDecision> => {
        gateOrder.push(index);
        return {
          kind: "proceed",
          targetForAttempt: state.orderedTargets[index],
          profile: null,
          protectedPriorityTarget: false,
        };
      },
      executeAttempt: async (attempt: { index: number; state: AttemptLoopState }) => {
        attemptOrder.push(attempt.index);
        return opts.onAttempt(attempt.index, attempt.state, attemptOrder.length);
      },
      compatRejectedTargets: [],
    },
  });
  return { response, state, gateOrder, attemptOrder, logLines };
}

test("① the loop dispatches the previous attempt's connection first on the next set-try and logs it once", async () => {
  const targets = ["alpha", "beta", "gamma"].map(pinnedTarget);
  const run = await runLoop({
    targets,
    onAttempt: failFirstSetThenOk(3, (index) => (index === 2 ? digest(targets[2], 2, 503) : null)),
  });
  assert.deepEqual(run.attemptOrder, [0, 1, 2, 2]);
  assert.deepEqual(run.gateOrder, [0, 1, 2, 2]);
  const logged = triggers(run.logLines);
  assert.equal(logged.length, 1);
  assert.equal(logged[0].level, "info");
  const meta = logged[0].meta as Record<string, unknown>;
  assert.equal(meta.connectionId, "conn-gamma");
  assert.equal(meta.status, 503);
  assert.equal(meta.setTry, 1);
});

test("② the last attempt's 429 keeps the index order (earlier transient failures do not promote)", async () => {
  const targets = ["alpha", "beta", "gamma"].map(pinnedTarget);
  const run = await runLoop({
    targets,
    onAttempt: failFirstSetThenOk(3, (index) =>
      index === 0 ? digest(targets[0], 0, 503) : index === 2 ? digest(targets[2], 2, 429) : null
    ),
  });
  assert.deepEqual(run.attemptOrder, [0, 1, 2, 0]);
  assert.deepEqual(triggers(run.logLines), []);
});

test("③ a stream readiness deadline on the last attempt keeps the index order", async () => {
  const targets = ["alpha", "beta", "gamma"].map(pinnedTarget);
  const run = await runLoop({
    targets,
    onAttempt: failFirstSetThenOk(3, (index) =>
      index === 2 ? digest(targets[2], 2, 504, false) : null
    ),
  });
  assert.deepEqual(run.attemptOrder, [0, 1, 2, 0]);
  assert.deepEqual(triggers(run.logLines), []);
});

test("④ a connection a pre-dispatch gate would skip (model lockout) is not promoted back", async () => {
  const targets = ["alpha", "beta", "gamma"].map(pinnedTarget);
  const run = await runLoop({
    targets,
    onAttempt: failFirstSetThenOk(3, (index) => {
      if (index !== 2) return null;
      // What the real attempt does on a locked-status failure.
      recordModelLockoutFailure(
        "gamma-provider",
        "conn-gamma",
        "gamma-model",
        "rate_limit",
        503,
        0,
        null,
        { exactCooldownMs: 60_000 }
      );
      return digest(targets[2], 2, 503);
    }),
  });
  assert.deepEqual(run.attemptOrder, [0, 1, 2, 0]);
  assert.deepEqual(triggers(run.logLines), []);
});

test("④ a connection exhausted for the rest of the request is not promoted back", async () => {
  const targets = ["alpha", "beta", "gamma"].map(pinnedTarget);
  const run = await runLoop({
    targets,
    onAttempt: failFirstSetThenOk(3, (index, state) => {
      if (index !== 2) return null;
      (state.durableExhaustedConnections ??= new Set()).add("gamma-provider:conn-gamma");
      return digest(targets[2], 2, 503);
    }),
  });
  assert.deepEqual(run.attemptOrder, [0, 1, 2, 0]);
  assert.deepEqual(triggers(run.logLines), []);
});

test("⑤ a single candidate is left alone", async () => {
  const targets = [pinnedTarget("solo")];
  const run = await runLoop({
    targets,
    onAttempt: failFirstSetThenOk(1, () => digest(targets[0], 0, 503)),
  });
  assert.deepEqual(run.attemptOrder, [0, 0]);
  assert.deepEqual(triggers(run.logLines), []);
});

test("⑥ OMNIROUTE_CACHE_AWARE_RETRY=0 keeps the index order", async () => {
  const previous = process.env.OMNIROUTE_CACHE_AWARE_RETRY;
  process.env.OMNIROUTE_CACHE_AWARE_RETRY = "0";
  try {
    const targets = ["alpha", "beta", "gamma"].map(pinnedTarget);
    const run = await runLoop({
      targets,
      onAttempt: failFirstSetThenOk(3, (index) =>
        index === 2 ? digest(targets[2], 2, 503) : null
      ),
    });
    assert.deepEqual(run.attemptOrder, [0, 1, 2, 0]);
    assert.deepEqual(triggers(run.logLines), []);
  } finally {
    if (previous === undefined) delete process.env.OMNIROUTE_CACHE_AWARE_RETRY;
    else process.env.OMNIROUTE_CACHE_AWARE_RETRY = previous;
  }
});

test("⑦ a previous attempt that is not among the candidates is a no-op (no throw, index order)", async () => {
  const targets = ["alpha", "beta", "gamma"].map(pinnedTarget);
  const run = await runLoop({
    targets,
    onAttempt: failFirstSetThenOk(3, (index) =>
      index === 2 ? { ...digest(targets[2], 9, 503), executionKey: "key-gone" } : null
    ),
  });
  assert.deepEqual(run.attemptOrder, [0, 1, 2, 0]);
  assert.deepEqual(triggers(run.logLines), []);
});

test("hedged dispatch is left alone: concurrent targets have no single 'previous attempt'", async () => {
  const targets = ["alpha", "beta", "gamma"].map(pinnedTarget);
  const run = await runLoop({
    targets,
    config: { zeroLatencyOptimizationsEnabled: true, hedging: true, hedgeDelayMs: 5 },
    onAttempt: failFirstSetThenOk(3, (index) => (index === 2 ? digest(targets[2], 2, 503) : null)),
  });
  assert.deepEqual(run.attemptOrder, [0, 1, 2, 0]);
  assert.deepEqual(triggers(run.logLines), []);
});

test("without a set retry nothing is reordered", async () => {
  const targets = ["alpha", "beta", "gamma"].map(pinnedTarget);
  const run = await runLoop({
    targets,
    maxSetRetries: 0,
    onAttempt: (index, state) => {
      state.lastAttemptFailure = digest(targets[index], index, 503);
      return { ok: false };
    },
  });
  assert.deepEqual(run.attemptOrder, [0, 1, 2]);
  assert.deepEqual(triggers(run.logLines), []);
});

// ── Layer 3: handleComboChat with the real gates and the real attempt ─────────

function pinnedCombo(names: string[], maxSetRetries: number) {
  return {
    name: `cache-aware-retry-${Math.random()}`,
    strategy: "priority",
    models: names.map((name) => ({
      kind: "model" as const,
      model: `${name}-provider/${name}-model`,
      providerId: `${name}-provider`,
      connectionId: `conn-${name}`,
    })),
    config: { maxRetries: 0, retryDelayMs: 0, maxSetRetries, setRetryDelayMs: 0 },
  };
}

function failure(status: number, message: string, code?: string) {
  return Response.json({ error: { message, ...(code ? { code } : {}) } }, { status });
}

/**
 * Set-try 0 fails every target with `fail(name)`; set-try 1 succeeds on a
 * target's first call. `prefix` keeps provider/connection ids unique per test:
 * breakers and crash-storm state are process-global.
 */
async function runRealCombo(opts: {
  prefix: string;
  fail: (name: string) => Response;
  maxSetRetries?: number;
  onCall?: (name: string, call: number) => void;
}) {
  const names = ["alpha", "beta", "gamma"].map((name) => `${opts.prefix}-${name}`);
  const combo = pinnedCombo(names, opts.maxSetRetries ?? 1);
  const logLines: LogLine[] = [];
  const calls: string[] = [];
  const callsByName = new Map<string, number>();
  const result = await handleComboChat({
    body: {},
    combo,
    allCombos: [combo],
    settings: null,
    log: capturingLog(logLines),
    isModelAvailable: async () => true,
    // No clone: the trusted-local-rate-limit brand is bound to this Response.
    handleSingleModel: async (_body, modelStr) => {
      calls.push(modelStr);
      const call = (callsByName.get(modelStr) ?? 0) + 1;
      callsByName.set(modelStr, call);
      opts.onCall?.(modelStr, call);
      if (call === 1) return opts.fail(modelStr);
      return Response.json({ model: modelStr });
    },
  });
  return { result, calls, logLines };
}

/** The combo model string `handleSingleModel` receives for a pinned step named `name`. */
const call = (name: string) => `${name}-provider/${name}-model`;

test("real gates + attempt: ① a transient 503 brings the next set-try back to the last connection", async () => {
  const run = await runRealCombo({
    prefix: "warm",
    fail: (modelStr) => failure(503, `${modelStr} upstream hiccup`),
  });
  assert.deepEqual(run.calls, [
    call("warm-alpha"),
    call("warm-beta"),
    call("warm-gamma"),
    call("warm-gamma"),
  ]);
  const logged = triggers(run.logLines);
  assert.equal(logged.length, 1);
  assert.equal((logged[0].meta as Record<string, unknown>).connectionId, "conn-warm-gamma");
});

test("real gates + attempt: ③ a stream readiness deadline keeps the index order", async () => {
  const run = await runRealCombo({
    prefix: "silent",
    fail: (modelStr) =>
      failure(504, `${modelStr} stream produced no content`, "STREAM_READINESS_TIMEOUT"),
  });
  assert.deepEqual(run.calls, [
    call("silent-alpha"),
    call("silent-beta"),
    call("silent-gamma"),
    call("silent-alpha"),
  ]);
  assert.deepEqual(triggers(run.logLines), []);
});

test("real gates + attempt: ② a 429 keeps the index order", async () => {
  const run = await runRealCombo({
    prefix: "limited",
    fail: (modelStr) => failure(429, `${modelStr} rate limited`),
  });
  assert.equal(run.calls[3], call("limited-alpha"));
  assert.deepEqual(triggers(run.logLines), []);
});

test("real gates + attempt: ④ a locked connection is neither promoted nor dispatched", async () => {
  const run = await runRealCombo({
    prefix: "locked",
    fail: (modelStr) => failure(503, `${modelStr} upstream hiccup`),
    onCall: (modelStr, call) => {
      // The lock a lockout-enabled deployment records on the failing status.
      if (modelStr === "locked-gamma-provider/locked-gamma-model" && call === 1) {
        recordModelLockoutFailure(
          "locked-gamma-provider",
          "conn-locked-gamma",
          "locked-gamma-model",
          "rate_limit",
          503,
          0,
          null,
          { exactCooldownMs: 60_000 }
        );
      }
    },
  });
  assert.deepEqual(run.calls, [
    call("locked-alpha"),
    call("locked-beta"),
    call("locked-gamma"),
    call("locked-alpha"),
  ]);
  assert.deepEqual(triggers(run.logLines), []);
});

test("real gates + attempt: a local seat-queue timeout is not an upstream failure", async () => {
  const { markLocalRateLimitError, markTrustedLocalRateLimitResponse } =
    await import("../../../open-sse/services/rateLimitManager/errors.ts");
  const run = await runRealCombo({
    prefix: "queued",
    fail: () =>
      markTrustedLocalRateLimitResponse(
        failure(503, "seat queue timed out"),
        markLocalRateLimitError(new Error("seat queue timed out"), "RATE_LIMIT_SEAT_QUEUE_TIMEOUT")
      ),
  });
  assert.equal(run.calls[3], call("queued-alpha"));
  assert.deepEqual(triggers(run.logLines), []);
});

test.afterEach(() => {
  clearAllModelLockouts();
  resetAllCircuitBreakers();
});

test.after(() => {
  resetDbInstance();
  if (ORIGINAL_DATA_DIR === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = ORIGINAL_DATA_DIR;
  if (ORIGINAL_DEADLINE_BUDGET === undefined)
    delete process.env.OMNIROUTE_COMBO_MAX_DEADLINE_FAILURES;
  else process.env.OMNIROUTE_COMBO_MAX_DEADLINE_FAILURES = ORIGINAL_DEADLINE_BUDGET;
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});
