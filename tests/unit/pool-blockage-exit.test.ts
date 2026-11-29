// nnd.52 X5: poolBlockageExit.ts — the loop-side of the blocked-pool park (#89), extracted from
// comboAttemptLoop.ts. The four decisions the inline block used to make are asserted here with a
// fake gate, so the "abort" and "redispatch" exits get their direct coverage here (until
// nnd.52, pool-gate-combo-integration-30 ran its A/D scenarios with the cap UNSET — answered by
// upstream's #16319 model-lock wait — so neither exit had a test that really reached it; that
// file now sets the cap explicitly). Real lock state, real response builders; no DB rows, no scheduler.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-pool-exit-"));
const ORIGINAL_DATA_DIR = process.env.DATA_DIR;
process.env.DATA_DIR = TEST_DATA_DIR;

const { lockModel, clearAllModelLockouts } =
  await import("../../open-sse/services/accountFallback.ts");
const { parkForBlockedPool } = await import("../../open-sse/services/combo/poolBlockageExit.ts");
const { resetPoolGateStateForTests } =
  await import("../../open-sse/services/combo/poolBlockageGate.ts");

const STATUS_KEY = "OMNIROUTE_BLOCKED_POOL_STATUS";
const SAVED_STATUS = process.env[STATUS_KEY];
const LAST_RESORT_KEY = "OMNIROUTE_LAST_RESORT_DEADLINE_MS";
const SAVED_LAST_RESORT = process.env[LAST_RESORT_KEY];

test.beforeEach(() => {
  clearAllModelLockouts();
  resetPoolGateStateForTests();
  // last-resort exit A is env-gated OFF by default; keep it off unless a case says otherwise
  delete process.env[LAST_RESORT_KEY];
});

test.after(() => {
  clearAllModelLockouts();
  if (SAVED_STATUS === undefined) delete process.env[STATUS_KEY];
  else process.env[STATUS_KEY] = SAVED_STATUS;
  if (SAVED_LAST_RESORT === undefined) delete process.env[LAST_RESORT_KEY];
  else process.env[LAST_RESORT_KEY] = SAVED_LAST_RESORT;
  if (ORIGINAL_DATA_DIR === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = ORIGINAL_DATA_DIR;
  try {
    fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
  } catch {}
});

const PROVIDER = "pool-exit-test";

function fixture(
  lockMs: number | null,
  reason: "rate_limit" | "quota_exhausted" | "auth_error" = "rate_limit"
) {
  if (lockMs !== null) lockModel(PROVIDER, "", "exit-model", reason, lockMs);
  const state = {
    orderedTargets: [
      {
        kind: "model" as const,
        stepId: "s-exit",
        executionKey: "s-exit",
        modelStr: `${PROVIDER}/exit-model`,
        provider: PROVIDER,
        authType: null,
        providerId: null,
        connectionId: null,
        allowedConnectionIds: null,
        weight: 1,
        label: null,
      },
    ],
    dispatchedTargets: new Set<string>(),
    exhaustedProviders: new Set<string>(),
    exhaustedConnections: new Set<string>(),
    comboAttemptOrder: [],
    recordedAttempts: 0,
    lastStatus: null,
  } as unknown as Parameters<typeof parkForBlockedPool>[0]["state"];
  const deps = {
    traceInvocationId: "pool-exit-test-trace",
    combo: { name: "pool-exit-test" },
    log: { info() {}, warn() {}, debug() {}, error() {} },
  } as unknown as Parameters<typeof parkForBlockedPool>[0]["deps"];
  const attempt = {
    evaluateGates: async () => {
      throw new Error("last-resort must stay off (env unset)");
    },
    executeAttempt: async () => {
      throw new Error("last-resort must stay off (env unset)");
    },
  } as unknown as Parameters<typeof parkForBlockedPool>[0]["attempt"];
  return { state, deps, attempt };
}

type Gate = Parameters<typeof parkForBlockedPool>[0]["gate"];
const never = async (): Promise<never> => {
  throw new Error("must not be called");
};

test("no transient lock → null and the gate is never consulted", async () => {
  const gate: Gate = { parkFor: never, engaged: true };
  assert.equal(await parkForBlockedPool({ ...fixture(null), gate, redispatch: never }), null);
});

test("quota and auth locks are excluded from the sweep (upstream's budgeted waiter owns those)", async () => {
  for (const reason of ["quota_exhausted", "auth_error"] as const) {
    clearAllModelLockouts();
    const gate: Gate = { parkFor: never, engaged: true };
    assert.equal(
      await parkForBlockedPool({ ...fixture(60_000, reason), gate, redispatch: never }),
      null,
      reason
    );
  }
});

test("gate not engaged (production default): one parkFor with readyAt ≈ now+remaining, then null", async () => {
  const seen: Array<number | null> = [];
  const gate: Gate = {
    parkFor: async (at) => {
      seen.push(at);
      return "timeout";
    },
    engaged: false,
  };
  const out = await parkForBlockedPool({ ...fixture(30_000), gate, redispatch: never });
  assert.equal(out, null, "falls through to the upstream cooldown-wait / terminal paths");
  assert.equal(seen.length, 1);
  const delta = seen[0]! - Date.now();
  assert.ok(delta > 25_000 && delta <= 30_000, `readyAt should be ~now+remaining, got +${delta}ms`);
});

test("abort → 499 with the blocked-pool client-disconnect message", async () => {
  const gate: Gate = { parkFor: async () => "abort", engaged: true };
  const out = await parkForBlockedPool({ ...fixture(30_000), gate, redispatch: never });
  assert.ok(out instanceof Response);
  assert.equal(out.status, 499);
  assert.match(await out.text(), /Client disconnected while waiting for a blocked pool/);
});

test("redispatch → returns the caller's re-dispatched response, exactly once", async () => {
  let calls = 0;
  const sentinel = new Response("redispatched", { status: 200 });
  const gate: Gate = { parkFor: async () => "redispatch", engaged: true };
  const out = await parkForBlockedPool({
    ...fixture(30_000),
    gate,
    redispatch: async () => {
      calls += 1;
      return sentinel;
    },
  });
  assert.equal(out, sentinel);
  assert.equal(calls, 1);
});

test("engaged timeout → honest blocked-pool 429: Retry-After, Beijing recovery text, recovery hint", async () => {
  const gate: Gate = { parkFor: async () => "timeout", engaged: true };
  const out = await parkForBlockedPool({ ...fixture(60_000), gate, redispatch: never });
  assert.ok(out instanceof Response);
  assert.equal(out.status, 429);
  const retryAfter = Number(out.headers.get("Retry-After"));
  assert.ok(retryAfter >= 55 && retryAfter <= 66, `Retry-After ${retryAfter}`);
  assert.ok(out.headers.get("x-omniroute-retry-after-seconds"), "own header kept");
  const body = (await out.json()) as {
    error?: { code?: string; type?: string; message?: string };
    diagnostics?: { terminalReason?: string; recovery?: { action?: string } };
    recovery_hint?: { retry_after_seconds?: number };
  };
  assert.equal(body.error?.code, "ALL_TARGETS_SKIPPED");
  assert.equal(body.error?.type, "rate_limit_error");
  assert.match(
    body.error?.message ?? "",
    /All targets are briefly unavailable \(cooldown\/capacity\); earliest recovery at .* \(Beijing\) — retry after \d+s/
  );
  assert.equal(body.diagnostics?.terminalReason, "all_targets_skipped");
  assert.equal(body.diagnostics?.recovery?.action, "wait");
  assert.ok(
    typeof body.recovery_hint?.retry_after_seconds === "number" &&
      body.recovery_hint.retry_after_seconds > 50,
    "body recovery hint carries the seconds"
  );
});

test("engaged timeout + OMNIROUTE_BLOCKED_POOL_STATUS=503 → 503, Retry-After kept (hot rollback anchor)", async () => {
  process.env[STATUS_KEY] = "503";
  const gate: Gate = { parkFor: async () => "timeout", engaged: true };
  const out = await parkForBlockedPool({ ...fixture(60_000), gate, redispatch: never });
  assert.ok(out instanceof Response);
  assert.equal(out.status, 503);
  assert.ok(Number(out.headers.get("Retry-After")) > 50);
});
