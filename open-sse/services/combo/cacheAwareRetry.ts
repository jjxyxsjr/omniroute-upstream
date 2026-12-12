/**
 * cacheAwareRetry.ts — #111-④: cache-aware failure retry ordering.
 *
 * Production evidence (2026-11-03 BJ 17:00-18:00): 197 zero-byte aborts when
 * the client retried across 8 different lanes — each retry hit a cold cache
 * and re-paid the full prefill (98-300s for 200k+ tokens). The combo loop's
 * default retry walks to the NEXT candidate (cold) instead of returning to
 * the warm lane that already prefetched this session's prefix.
 *
 * Measured cost (2026-11-04): switching accounts at 100k+ context = 2.2-3×
 * slower first byte (13.3s vs 6.1s at 100-300k, 25.2s vs 8.5s at 300k+).
 * Same-account continuation = 97% hit rate (production baseline).
 *
 * Fix: when a failure triggers a retry, boost the previous account's score
 * so the combo prefers returning to the warm lane. Only cross to a cold
 * lane when the warm lane is genuinely unavailable (walled/cooling/saturated).
 *
 * #111-④ (nnd.40). Evidence: issue #213, 总纲 #216 横轴.
 */

export interface RetryCandidate {
  connectionId: string;
  account: string;
  /** Score from the reset-aware strategy (higher = preferred). */
  strategyScore: number;
}

export interface CacheAwareRetryResult {
  ordered: RetryCandidate[];
  /** The connection that served the previous attempt, if any. */
  preferredConnectionId: string | null;
}

/**
 * Boost multiplier applied to the previous attempt's connection score.
 * Must be large enough to overcome typical score differences between accounts
 * (observed ~0.1-0.3 in the tie band) but not so large that a truly walled
 * connection gets picked (the wall/cooldown pre-filter runs BEFORE scoring,
 * so walled connections never reach this stage).
 */
const WARM_CACHE_BOOST = 0.5;

export function reorderForCacheWarmth(
  candidates: RetryCandidate[],
  previousAccount: string | null
): CacheAwareRetryResult {
  if (!previousAccount || candidates.length <= 1) {
    return { ordered: candidates, preferredConnectionId: null };
  }

  const boosted = candidates.map(c => ({
    ...c,
    strategyScore: c.account === previousAccount
      ? c.strategyScore + WARM_CACHE_BOOST
      : c.strategyScore,
  }));

  boosted.sort((a, b) => b.strategyScore - a.strategyScore);

  const preferred = boosted.find(c => c.account === previousAccount) ?? null;
  return { ordered: boosted, preferredConnectionId: preferred?.connectionId ?? null };
}

// ── nnd.50: the wiring (#111-④, second life) ──────────────────────────────────
//
// The score boost above never fitted the attempt loop: by the time
// dispatchWithCooldownRetry runs, the strategy has already materialised its
// order as `state.orderedTargets` (no scores left to boost) and a connection can
// carry several targets (one per model) while the prompt cache is per account
// AND model. So the wiring promotes exactly one target — the one the previous
// set-try attempted LAST — by a stable move to the front of the dispatch order.
// nnd.40–nnd.46 computed a reorder and only logged it; this is what is consumed.

const CACHE_AWARE_RETRY_ENV = "OMNIROUTE_CACHE_AWARE_RETRY";

/** Upstream statuses whose failure can leave the account's prompt cache warm. */
const CACHE_WARM_RETRY_STATUSES: ReadonlySet<number> = new Set([500, 502, 503, 504]);

/**
 * Kill switch. Unset = on; `0` / `false` / `off` (any case) = off. Read per
 * set-try, like the other env switches on this path.
 */
export function isCacheAwareRetryEnabled(
  env: { [k: string]: string | undefined } = process.env
): boolean {
  const raw = env[CACHE_AWARE_RETRY_ENV];
  if (typeof raw !== "string") return true;
  const value = raw.trim().toLowerCase();
  return value !== "0" && value !== "false" && value !== "off";
}

/**
 * What the combo moved on FROM: the upstream failure of the target the previous
 * set-try attempted last. executeTargetAttempt clears it when an attempt
 * starts and publishes it when that attempt's failure moves the combo on. A
 * target the gates skip never touches it, so it always names the latest target
 * actually attempted.
 */
export interface CacheAwareAttemptFailure {
  /** Position of the failed target in `state.orderedTargets`. */
  index: number;
  /** Guards against an index that no longer names the same target. */
  executionKey: string;
  /** Connection the failed target was pinned to; null for provider-level targets. */
  connectionId: string | null;
  status: number;
  /**
   * The attempt loop's own transient verdict for that failure, already
   * narrowed to exclude request-scoped shapes (context overflow, the local
   * limiter's queue codes, a combo target timeout, an upstream that answered
   * 200 unusably) and OmniRoute's own seat-queue refusals. A stream readiness
   * deadline is never transient there.
   */
  retryable: boolean;
}

export interface CacheAwareRetryCandidate {
  index: number;
  connectionId: string;
  status: number;
}

/**
 * Pick the target the next set-try should return to first, or null when the
 * dispatch order must stay exactly as it is:
 *  - not a set retry (`setTry` 0 is a fresh dispatch), or a single candidate;
 *  - no previous attempt, or one that is not in this set's dispatch order, no
 *    longer names the same target, or is already first;
 *  - the failure was not a transient upstream error (never 429 / 408 — the
 *    loop's transient verdict covers them — nor a readiness deadline, a 4xx,
 *    context overflow or auth);
 *  - the target pins no connection: the account is then picked per attempt
 *    below this loop, so "the same account" is not this loop's to promise;
 *  - the target is fallback-only (`fallbackOnlyOnQuotaExhaustion`): it has its
 *    own dispatch contract and never moves ahead of the normal pool.
 *
 * Whether the pre-dispatch gates would still let the target run is NOT decided
 * here — it needs live breaker/lockout/connection state, so the loop asks
 * `isTargetPreFilteredBeforeDispatch` (executeTargetGates.ts) right after.
 */
export function resolveCacheAwareRetryCandidate(opts: {
  setTry: number;
  /** Indices the set is about to dispatch, in order. */
  order: readonly number[];
  targets: ReadonlyArray<{
    executionKey: string;
    connectionId: string | null;
    fallbackOnlyOnQuotaExhaustion?: boolean;
  }>;
  previousFailure: CacheAwareAttemptFailure | null | undefined;
  enabled: boolean;
}): CacheAwareRetryCandidate | null {
  const { setTry, order, targets, previousFailure, enabled } = opts;
  if (!enabled || setTry <= 0 || order.length <= 1) return null;

  const failure = previousFailure;
  if (!failure || !failure.retryable) return null;
  if (!CACHE_WARM_RETRY_STATUSES.has(failure.status)) return null;

  const { index } = failure;
  const target = targets[index];
  // Not in this set's candidates (or a digest that outlived its target).
  if (!target || !order.includes(index)) return null;
  if (target.executionKey !== failure.executionKey) return null;
  if (order[0] === index) return null;

  const { connectionId } = target;
  if (typeof connectionId !== "string" || connectionId.length === 0) return null;
  if (target.fallbackOnlyOnQuotaExhaustion === true) return null;

  return { index, connectionId, status: failure.status };
}

/**
 * Return `order` with `index` moved to the front; every other index keeps its
 * relative position. The input is left untouched (the loop passes its own
 * array and swaps in the result).
 */
export function promoteCacheAwareCandidate(order: readonly number[], index: number): number[] {
  return [index, ...order.filter((candidate) => candidate !== index)];
}
