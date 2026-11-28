import { isLocalStreamLifecycleError } from "@/shared/utils/circuitBreaker.ts";
import {
  markLocalRateLimitError,
  LEGACY_RATE_LIMIT_QUEUE_TIMEOUT_CODE,
  SEAT_QUEUE_TIMEOUT_CODE,
} from "../../services/rateLimitManager/errors.ts";

/**
 * nnd.49 ⑤ (iid 250): per-seat queue-wait clamp. A saturated seat's queue
 * (admission gates + per-connection limiter) must fail fast into a next-seat
 * rotation instead of eating the combo deadline — the "1/23 targets 0
 * attempted" 504 shape. Master switch OMNIROUTE_SEAT_QUEUE_SWAP (default on,
 * "0" restores nnd.48 behavior without a rebuild); budget
 * OMNIROUTE_SEAT_QUEUE_SWAP_MS (default 30s, clamped [1s, 5min]).
 */
export function resolveSeatQueueSwapBudgetMs(
  naturalBudgetMs: number,
  env: Record<string, string | undefined> = process.env
): number {
  if (env.OMNIROUTE_SEAT_QUEUE_SWAP === "0") return naturalBudgetMs;
  const raw = Number(env.OMNIROUTE_SEAT_QUEUE_SWAP_MS);
  // 非正值同垃圾值处理（回默认）——负数钳到 1s 地板会把等待压成立即失败。
  const clampMs =
    Number.isFinite(raw) && raw > 0 ? Math.min(300_000, Math.max(1_000, raw)) : 30_000;
  return Math.min(naturalBudgetMs, clampMs);
}

/**
 * Rethrow a hierarchical-admission failure. Aborts, stream-lifecycle errors and coded
 * semaphore errors pass through unchanged (SEMAPHORE_QUEUE_FULL is a 429 admission signal
 * the combo cascade reads); only a bare time-budget timeout becomes the LEGACY queue 503.
 * nnd.49 ⑤: when the per-seat clamp was the binding constraint (seatBudget strictly
 * below the natural queue budget), the timeout is branded SEAT_QUEUE_TIMEOUT instead —
 * same trusted-local 503 family, distinct code for diagnostics.
 */
export function rethrowAdmissionError(error: unknown, seatClampBinding = false): never {
  const err = error as { name?: unknown; code?: unknown } | null;
  if (err?.name === "AbortError" || err?.code === "ABORT_ERR") throw error;
  if (isLocalStreamLifecycleError(error)) throw error;
  if (err?.code === undefined) {
    throw markLocalRateLimitError(
      error as Error,
      seatClampBinding ? SEAT_QUEUE_TIMEOUT_CODE : LEGACY_RATE_LIMIT_QUEUE_TIMEOUT_CODE
    );
  }
  throw error;
}

/** What is left of a queue-wait budget that started at `startedAt`. */
export function remainingQueueBudgetMs(budgetMs: number, startedAt: number): number | undefined {
  // budgetMs 0 is the documented "no queue deadline" sentinel (#14164); returning 0
  // here would make withRateLimit read it as "budget exhausted" and 503 every request.
  if (budgetMs <= 0) return undefined;
  return Math.max(0, budgetMs - (Date.now() - startedAt));
}
