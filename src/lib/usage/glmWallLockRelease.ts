/**
 * fork #210 (iid 277 reopen, 2026-12-03): release GLM quota-wall model lockouts
 * once a reset card's refill is observed.
 *
 * GLM Coding Plan reset cards are redeemed on GLM's side — the gateway never
 * sees the redemption, only its consequence: the 5-hour session window jumps
 * back to (near) full while a wall lockout stamped from the [1308] prose
 * ("您的限额将在 … 重置", #117④ upstreamReset stamp) still points at a reset
 * instant in the future. A 5h window at 0% cannot naturally climb back to half
 * before that instant, so a fresh reading at ≥ GLM_REFILL_PROOF_PERCENT is
 * positive proof the wall was lifted out of band. That is the same evidence bar
 * resetCreditCooldownRelease.ts applies to in-gateway redemptions — the ruling
 * "ordinary quota polling never overrules a future 429 cooldown" still holds,
 * because a half-full window ahead of the declared reset is not an ordinary
 * reading.
 *
 * Scope stays tight on purpose: only quota_exhausted locks carrying the
 * upstreamReset stamp (#117④ walls) are released; the capped/backoff lock
 * family keeps its own lifecycle, terminal accounts are never touched, and the
 * uncapped wall semantics themselves (#117④, anti 30-min re-hit) are unchanged.
 * Pure in-memory — no I/O — so the provider-limits refresh path can call it
 * after every fetch. Kept in a leaf module (no providerLimits import) to avoid
 * the resetCreditCooldownRelease ↔ providerLimits import cycle.
 */
import { RateLimitReason } from "@omniroute/open-sse/config/constants.ts";
import {
  clearModelLock,
  getAllModelLockouts,
} from "@omniroute/open-sse/services/accountFallback.ts";

/** Session-window remaining percentage that proves an out-of-band refill. */
export const GLM_REFILL_PROOF_PERCENT = 50;

/** Keep in sync with REFILL_PROOF_PERCENT in src/sse/services/quotaWallLockRestore.ts. */

const GLM_PROVIDERS = new Set(["glm-cn", "glmcn", "glm"]);

const TERMINAL_STATUSES = new Set(["banned", "expired", "deactivated", "credits_exhausted"]);

type JsonRecord = Record<string, unknown>;

export type ReleasableGlmConnection = {
  id: string;
  provider: string;
  testStatus?: string | null;
};

function isRecord(value: unknown): value is JsonRecord {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * Session-window remaining percentage from a usage reading, or null when the
 * reading is absent, failed (message), or carries no numeric session window.
 * Unknown never releases a lock the known value would keep (fail-closed).
 */
function glmSessionRemainingPercent(usage: unknown): number | null {
  if (!isRecord(usage) || usage.message) return null;
  const quotas = usage.quotas;
  if (!isRecord(quotas)) return null;
  const session = quotas.session;
  if (!isRecord(session)) return null;
  const raw = session.remainingPercentage;
  const value = typeof raw === "number" ? raw : Number(raw);
  return Number.isFinite(value) ? value : null;
}

/**
 * Release this connection's stamped quota-wall model lockouts when the fresh
 * usage reading proves the session window was refilled ahead of the wall's
 * declared reset (reset card). Returns how many locks were cleared.
 */
export function releaseGlmWallLocksOnEarlyRefill(
  connection: ReleasableGlmConnection,
  usage: unknown
): number {
  if (!GLM_PROVIDERS.has(String(connection.provider ?? "").toLowerCase())) return 0;
  const testStatus = String(connection.testStatus ?? "")
    .trim()
    .toLowerCase();
  if (TERMINAL_STATUSES.has(testStatus)) return 0;
  const remaining = glmSessionRemainingPercent(usage);
  if (remaining === null || remaining < GLM_REFILL_PROOF_PERCENT) return 0;

  let cleared = 0;
  for (const lockout of getAllModelLockouts()) {
    if (lockout.connectionId !== connection.id) continue;
    if (lockout.reason !== RateLimitReason.QUOTA_EXHAUSTED) continue;
    // Only #117④ walls (declared-reset stamp). Capped/backoff quota locks keep
    // their own short lifecycle — releasing them here is unnecessary.
    if (lockout.upstreamReset !== true) continue;
    if (clearModelLock(lockout.provider, connection.id, lockout.model)) cleared += 1;
  }
  return cleared;
}
