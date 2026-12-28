/**
 * #429 — 504 first-byte: the nnd.23 startup-budget default must not arm the
 * LETHAL loop-safety timer.
 *
 * Field evidence (2026-12-28): 20 member 504s in one day, every one
 * "[504] Combo global timeout (240000ms) after 1/24 targets without a terminal
 * response" — the first target stuck in a pre-first-byte executor wait, killed
 * by the 240s force-terminate with 0 targets attempted, 23 fallback lanes
 * never tried.
 *
 * Root cause: nnd.23's docstring promised "the safety floor stays at
 * COMBO_LOOP_SAFETY_TIMEOUT_MS via Math.max, so … in-flight attempts are
 * untouched", but the resolved startup budget flowed into the single
 * comboTimeoutMs field whose force-terminate timer treats any positive value
 * as lethal. roundRobinCombo's G4 safety already has the Math.max floor; the
 * main loop lost it.
 *
 * Fix: comboSetup resolves a separate comboSafetyTimeoutMs (explicit operator
 * comboTimeoutMs, else COMBO_LOOP_SAFETY_TIMEOUT_MS); comboAttemptLoop's lethal
 * timer prefers it. comboTimeoutMs keeps driving the ROTATION cutoff and the
 * cooldown-wait deadlines — a hung startup still stops spawning new rounds at
 * the budget, exactly as nnd.23 intended.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const read = (p: string) => readFileSync(resolve(here, "../..", p), "utf8");

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omr-combo-safety-floor-"));
process.env.DATA_DIR = TEST_DATA_DIR;
process.env.API_KEY_SECRET = "test-combo-safety-floor-secret";

const core = await import("../../src/lib/db/core.ts");
const { handleComboChat } = await import("../../open-sse/services/combo.ts");
const { createComboContext } = await import("../../open-sse/services/combo/context.ts");
const { phaseComboSetup } = await import("../../open-sse/services/combo/comboSetup.ts");
const { clearAllModelLockouts } = await import("../../open-sse/services/accountFallback.ts");
const { dispatchWithCooldownRetry } = await import(
  "../../open-sse/services/combo/comboAttemptLoop.ts"
);
import type {
  AttemptLoopDeps,
  AttemptLoopState,
  GateDecision,
} from "../../open-sse/services/combo/attemptLoopTypes.ts";
import type { ResolvedComboTarget } from "../../open-sse/services/combo/types.ts";

function silentLog() {
  return { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
}

function setup(combo: Record<string, unknown>, settings: unknown = null) {
  const ctx = createComboContext({
    body: { stream: true, messages: [] },
    combo: combo as never,
    settings: settings as never,
    log: silentLog() as never,
  });
  return phaseComboSetup(ctx);
}

const neverSettles = () => new Promise<Response>(() => {});

test("comboSetup resolves a separate lethal comboSafetyTimeoutMs", () => {
  const src = read("open-sse/services/combo/comboSetup.ts");
  assert.match(
    src,
    /const comboSafetyTimeoutMs =\s*\n\s*explicitComboTimeoutMs > 0 \? explicitComboTimeoutMs : COMBO_LOOP_SAFETY_TIMEOUT_MS;/,
    "comboSafetyTimeoutMs must be the explicit operator budget, else the 10-min floor"
  );
  assert.match(
    src,
    /comboSafetyTimeoutMs,/,
    "phaseComboSetup must return comboSafetyTimeoutMs alongside comboTimeoutMs"
  );
});

test("combo.ts threads comboSafetyTimeoutMs from setup into the attempt-loop extra", () => {
  const src = read("open-sse/services/combo.ts");
  assert.match(
    src,
    /comboSafetyTimeoutMs: resolvedComboSafetyTimeoutMs,/,
    "the setup destructure must carry comboSafetyTimeoutMs"
  );
  assert.match(
    src,
    /const comboSafetyTimeoutMs = resolvedComboSafetyTimeoutMs;/,
    "the local lethal budget must come from the setup-resolved value"
  );
  const extraIdx = src.indexOf("const extra = {");
  assert.ok(extraIdx > 0, "the attempt-loop extra literal must exist");
  const extraBlock = src.slice(extraIdx, extraIdx + 500);
  assert.match(
    extraBlock,
    /comboSafetyTimeoutMs,/,
    "the attempt-loop extra must include comboSafetyTimeoutMs"
  );
});

test("comboAttemptLoop: lethal timer prefers comboSafetyTimeoutMs over the rotation budget", () => {
  const src = read("open-sse/services/combo/comboAttemptLoop.ts");
  const timerIdx = src.indexOf("loopSafetyTimer = setTimeout(");
  assert.ok(timerIdx > 0, "the lethal safety timer must still be armed");
  const block = src.slice(Math.max(0, timerIdx - 2200), timerIdx);
  assert.match(
    block,
    /extra\.comboSafetyTimeoutMs/,
    "the lethal timer must consult extra.comboSafetyTimeoutMs first"
  );
  // The rotation budget stays a pure cutoff: the comboExpired checks must keep
  // reading extra.comboTimeoutMs.
  assert.match(
    src,
    /extra\.comboTimeoutMs > 0 &&\s*\n\s*Date\.now\(\) - extra\.comboStartTime >= extra\.comboTimeoutMs/,
    "the rotation cutoff must keep reading the startup budget (extra.comboTimeoutMs)"
  );
});

test("DispatchWithCooldownRetryExtra keeps comboSafetyTimeoutMs optional (hand-rolled extras stay valid)", () => {
  const src = read("open-sse/services/combo/comboAttemptLoop.ts");
  assert.match(
    src,
    /comboSafetyTimeoutMs\?: number;/,
    "the field must be optional so existing hand-rolled extras (tests, callers) keep compiling"
  );
});

test("hand-rolled extras in tests are not force-updated (optional field contract)", () => {
  for (const p of [
    "tests/unit/combo/combo-set-retry-durable-exhaustion.test.ts",
    "tests/unit/combo/combo-zero-dispatch-deadline-18998.test.ts",
  ]) {
    const src = read(p);
    assert.doesNotMatch(
      src,
      /comboSafetyTimeoutMs/,
      `${p} predates the split; the optional field must leave it compiling untouched`
    );
  }
});

test("setup matrix: default budget rides in comboTimeoutMs, lethal value is the 10-min floor", () => {
  const s = setup({
    name: "safety-floor-matrix",
    strategy: "priority",
    models: ["glm/glm-5.3"],
  });
  assert.equal(s.comboTimeoutMs, 240_000, "nnd.23 wake-up stays the rotation budget");
  assert.equal(
    s.comboSafetyTimeoutMs,
    600_000,
    "the lethal timer rides the 10-min COMBO_LOOP_SAFETY_TIMEOUT_MS floor, not 240s"
  );
});

test("setup matrix: explicit operator comboTimeoutMs stays lethal (upstream semantics)", () => {
  const s = setup({
    name: "safety-floor-explicit",
    strategy: "priority",
    models: ["glm/glm-5.3"],
    config: { comboTimeoutMs: 120_000 },
  });
  assert.equal(s.comboTimeoutMs, 120_000);
  assert.equal(s.comboSafetyTimeoutMs, 120_000, "explicit config keeps upstream lethal binding");
});

test("explicit comboTimeoutMs still force-terminates a hung first target (lethal preserved)", async () => {
  await clearAllModelLockouts();
  const res = await handleComboChat({
    body: { stream: true, model: "default", messages: [{ role: "user", content: "hi" }] },
    combo: {
      name: `safety-floor-lethal-${Math.random().toString(16).slice(2, 8)}`,
      strategy: "priority",
      models: ["glm/glm-5.3"],
      config: { maxRetries: 0, retryDelayMs: 0, comboTimeoutMs: 150 },
    },
    handleSingleModel: async () => neverSettles(),
    isModelAvailable: async () => true,
    log: silentLog() as never,
  } as Parameters<typeof handleComboChat>[0]);
  const text = await res.text();
  assert.equal(res.status, 504, `expected the lethal 504, got ${res.status}: ${text.slice(0, 200)}`);
  assert.match(text, /150ms/, "the lethal timer fired at the explicit budget, not the 10-min floor");
});

test.after(() => {
  clearAllModelLockouts();
  try {
    core.resetDbInstance();
    fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch {
    /* best effort */
  }
});

// ── behavioral red proof (#429 review 必改 1) ──────────────────────────────
// A healthy target that lands AFTER the rotation budget must survive the
// LETHAL timer: extra={comboTimeoutMs:300, comboSafetyTimeoutMs:600000}, the
// single target settles at 400ms with 200. Baseline (lethal rides
// comboTimeoutMs=300) cuts the request at 300ms → 504 (this test red); patch
// tree lets it land → 200 (green). Encodes #429 判据 4 (>budget legitimate
// generation is not killed) at behavior level, per the combo-zero-dispatch-
// deadline-18998 hand-rolled-extra precedent.
function loopTarget(modelStr: string): ResolvedComboTarget {
  return {
    kind: "model",
    stepId: `step-${modelStr}`,
    executionKey: `key-${modelStr}`,
    modelStr,
    provider: modelStr.split("/")[0],
    providerId: null,
    connectionId: null,
    weight: 1,
    label: null,
  };
}

function okJson() {
  return new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

test("behavioral: a 400ms healthy target survives a 300ms rotation budget", async () => {
  const state: AttemptLoopState = {
    orderedTargets: [loopTarget("openai/alpha")],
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
    combo: { name: "safety-floor-behavioral", models: [] },
    config: {},
    log: silentLog() as never,
    settings: null,
    resilienceSettings: {
      providerCooldown: { enabled: false },
      comboCooldownWait: { enabled: false, maxWaitMs: 0, maxAttempts: 0, budgetMs: 0 },
    } as AttemptLoopDeps["resilienceSettings"],
    sticky: { targets: [], messageHash: null, stuck: false },
    effectiveSessionId: null,
    preScreenMap: new Map(),
    quotaCutoffResetWindowConfig: {} as AttemptLoopDeps["quotaCutoffResetWindowConfig"],
    maxRetries: 0,
    traceInvocationId: `inv-safety-floor-behavioral-${Date.now()}`,
    clientRequestedStream: false,
    handleSingleModelWithTimeout: async () => okJson(),
    isModelAvailable: async () => true,
    body: { messages: [{ role: "user", content: "hi" }] },
    startTime: Date.now(),
    releaseStickyPinOnFailure() {},
    clearStaleLKGP() {},
  };
  const started = Date.now();
  const res = await dispatchWithCooldownRetry({
    state,
    deps,
    extra: {
      maxSetRetries: 0,
      setRetryDelayMs: 0,
      comboTimeoutMs: 300,
      comboSafetyTimeoutMs: 600_000,
      comboStartTime: Date.now(),
      comboCooldownWaitEnabled: false,
      comboCooldownAttempt: { current: 0 },
      comboCooldownBudgetLeftMs: { current: 0 },
      evaluateGates: async (gate: {
        index: number;
        state: AttemptLoopState;
      }): Promise<GateDecision> => ({
        kind: "proceed",
        targetForAttempt: gate.state.orderedTargets[gate.index],
        profile: null,
        protectedPriorityTarget: false,
      }),
      executeAttempt: async () => {
        await new Promise((r) => setTimeout(r, 400));
        return { ok: true, response: okJson() };
      },
      compatRejectedTargets: [],
    },
  });
  assert.equal(
    res.status,
    200,
    `the 400ms healthy target must land (lethal timer is comboSafetyTimeoutMs=600s, not comboTimeoutMs=300); got ${res.status}: ${(await res.text()).slice(0, 160)}`
  );
  assert.ok(Date.now() - started >= 400, "the target must run to completion, not be cut at 300ms");
});
