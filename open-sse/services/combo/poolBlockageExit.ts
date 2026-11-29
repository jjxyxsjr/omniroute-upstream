import { getModelLockoutInfo } from "../accountFallback.ts";
import { errorResponse, errorResponseWithComboDiagnostics } from "../../utils/error.ts";
import { parseModel } from "../model.ts";
import { finalizeComboTrace, finishComboTrace } from "./decisionTrace.ts";
import { buildComboDiag } from "./executeTargetClassify.ts";
import { tryLastResortDispatch } from "./lastResortDispatch.ts";
import { resolveBlockedPoolStatus } from "./poolBlockageGate.ts";
import type { PoolGateDecision } from "./poolBlockageGate.ts";
import type { AttemptLoopDeps, AttemptLoopState } from "./attemptLoopTypes.ts";

/** Structural view of the per-request gate created by createPoolBlockageGate (fakeable in tests). */
export type PoolBlockageGateLike = {
  parkFor: (earliestReadyAtMs: number | null) => Promise<PoolGateDecision>;
  engaged: boolean;
};

type LastResortArgs = Parameters<typeof tryLastResortDispatch>[0];

/**
 * fork-module(#89 poolParkExit)
 * The loop-side of the blocked-pool park: the earliest-lock sweep (#89b), the park call and
 * the decision mapping. The mechanism (wait budget, per-combo park registry, abortable sleep)
 * lives in poolBlockageGate.ts. Returns the Response the loop must return, or null = fall
 * through to the upstream cooldown-wait / terminal paths (the production default: with
 * OMNIROUTE_POOL_WAIT_CAP_MS unset the gate is not engaged and parkFor answers "timeout"
 * without parking).
 */
export async function parkForBlockedPool(args: {
  state: AttemptLoopState;
  deps: AttemptLoopDeps;
  attempt: Pick<LastResortArgs, "evaluateGates" | "executeAttempt">;
  gate: PoolBlockageGateLike;
  /** Re-enter the caller's dispatch loop (comboAttemptLoop.dispatchWithCooldownRetry). */
  redispatch: () => Promise<Response>;
}): Promise<Response | null> {
  const { state, deps, gate } = args;
  let earliestLockReadyAtMs: number | null = null;
  for (const t of state.orderedTargets) {
    const parsed = parseModel(t.modelStr);
    if (!t.provider || !parsed.model) continue;
    const info = getModelLockoutInfo(t.provider, t.connectionId || "", parsed.model);
    if (
      info &&
      info.remainingMs > 0 &&
      info.reason !== "quota_exhausted" &&
      info.reason !== "auth_error"
    ) {
      const readyAt = Date.now() + info.remainingMs;
      earliestLockReadyAtMs =
        earliestLockReadyAtMs == null ? readyAt : Math.min(earliestLockReadyAtMs, readyAt);
    }
  }
  if (earliestLockReadyAtMs == null) return null;

  const gateDecision = await gate.parkFor(earliestLockReadyAtMs);
  if (gateDecision === "redispatch") return args.redispatch();
  if (gateDecision === "abort") {
    return errorResponse(499, "Client disconnected while waiting for a blocked pool");
  }
  if (!gate.engaged) return null;

  // "timeout" on an engaged gate: recovery sits outside the operator cap (or the
  // budget/queue refused) — fail fast with the honest blocked-pool response. Last-resort
  // exit A (feature-gated, default off) fires first; its failure body never surfaces.
  // fork-hook(#191 lastResortExit): exit A — fires before the honest blocked-pool response
  const lastResortA = await tryLastResortDispatch({
    state,
    deps,
    exit: "A",
    evaluateGates: args.attempt.evaluateGates,
    executeAttempt: args.attempt.executeAttempt,
  });
  if (lastResortA) {
    finalizeComboTrace(deps.traceInvocationId, state.orderedTargets);
    finishComboTrace(deps.traceInvocationId, { status: lastResortA.status });
    return lastResortA;
  }
  finalizeComboTrace(deps.traceInvocationId, state.orderedTargets);
  finishComboTrace(deps.traceInvocationId, { status: 429 });
  const readyAtMs = earliestLockReadyAtMs > Date.now() ? earliestLockReadyAtMs : null;
  const retryAfterSeconds = readyAtMs ? Math.ceil((readyAtMs - Date.now()) / 1000) + 1 : undefined;
  const readyAtText = readyAtMs
    ? new Date(readyAtMs).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" })
    : null;
  const blockedMessage = readyAtText
    ? `All targets are briefly unavailable (cooldown/capacity); earliest recovery at ${readyAtText} (Beijing) — retry after ${retryAfterSeconds}s`
    : "Service temporarily unavailable: all targets were skipped by pre-dispatch filters";
  const diag = buildComboDiag(state, deps.traceInvocationId, "all_targets_skipped");
  if (readyAtMs && retryAfterSeconds) {
    diag.recovery = {
      action: "wait",
      next_step: `席位冷却/并发帽短暂受阻，约 ${retryAfterSeconds}s 后重试`,
      retry_after_seconds: retryAfterSeconds,
    };
  }
  return errorResponseWithComboDiagnostics(resolveBlockedPoolStatus(), blockedMessage, diag, {
    code: "ALL_TARGETS_SKIPPED",
    type: "rate_limit_error",
    retryAfterSeconds,
  });
}
