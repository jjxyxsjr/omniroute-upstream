/**
 * fork-module(#211 keepPlannedBlackout)
 *
 * WHY: a successful request clears a connection's error state (clearAccountError in
 * src/sse/services/auth.ts): test status back to "active", last_error* and
 * rate_limited_until all reset. windowAnchorGuard stores its planned blackout in that
 * same column — as an ISO-8601 string, where real upstream 429s store epoch-ms
 * numerics — and labels the row with last_error. So the success path read a banned
 * account as "errored" and wiped the blackout mid-night; the guard re-banned it on the
 * next tick and any request that slipped through in between was served. Production
 * evidence (2026-12-04 night): an account banned 04:25:26 BJ was NULL again by
 * 04:30:01 while serving requests, with 200s and blackout-429s alternating for minutes.
 *
 * Same principle as maybeClearRecoveredQuotaState and shouldClearErrorStateOnValidProbe:
 * no success and no poller may overrule a future planned blackout. ISO in
 * rate_limited_until means "deliberate" (guard or operator manual); it elapses on its
 * own and the next success clears it normally. Pure, no I/O.
 */
import { isPlannedBlackoutRateLimitedUntil } from "@omniroute/open-sse/services/accountFallback.ts";

/** Row fields clearAccountError must leave untouched while a planned blackout is live. */
export interface PlannedBlackoutKeep {
  rateLimitedUntil: string;
  lastError: string | null;
}

/**
 * The planned-blackout fields to preserve, or null when the row carries none that is
 * still in the future (real 429 cooldowns, elapsed blackouts and clean rows → null).
 */
export function keepPlannedBlackout(
  rateLimitedUntil: string | number | null | undefined,
  lastError: string | null | undefined,
  nowMs: number = Date.now()
): PlannedBlackoutKeep | null {
  if (!isPlannedBlackoutRateLimitedUntil(rateLimitedUntil)) return null;
  const untilMs = Date.parse(String(rateLimitedUntil));
  if (!Number.isFinite(untilMs) || untilMs <= nowMs) return null;
  return { rateLimitedUntil: String(rateLimitedUntil), lastError: lastError ?? null };
}
