/**
 * nnd.42c (#224): restore quota-wall model lockouts after a restart.
 *
 * modelLockouts is in-memory only; the daily 07:15 BJ restart wiped it, so
 * the first real request after every restart re-hit a wall the gateway had
 * already paid for — one guaranteed wasted upstream call per restart per
 * walled account (2026-11-07: 1 re-hit; 2026-11-08: 3 re-hits incl. a
 * user-visible 503 chain). Replays the walls from call_logs: any recent
 * wall-shaped 429 whose parsed reset is STILL IN THE FUTURE re-arms the
 * lockout to that instant, with the same 30-day sanity ceiling and upstream
 * -reset bypass the live 429 path applies (nnd.42b ④).
 *
 * Wall text families this replays:
 *   - ark: "exceeded the <window> usage quota. It will reset at … +0800"
 *   - GLM [1308]: "已达到 5 小时的使用上限。您的限额将在 … 重置"
 */
import { getDbInstance } from "@/lib/db/core";
import { recordModelLockoutFailure } from "@omniroute/open-sse/services/accountFallback.ts";

/**
 * Extract reset timestamp from upstream error text as epoch ms.
 * Migrated verbatim from the deleted open-sse/services/combo 429-internalizer
 * module (nnd.40/#113-B; removed unwired, iid 260 ⑨⑩⑪⑫)
 * — this restore path was its only remaining consumer (nnd.42c, #224).
 * nnd.41: ark walls carry a numeric UTC offset ("2026-11-20 23:59:59 +0800
 * CST") — the old parser treated the local wall clock as UTC, mis-timing
 * lockouts and pool-recovery hints by 8h.
 * nnd.42: a stamp WITHOUT a zone suffix is a Beijing-local wall clock — GLM
 * [1308] prose ("您的限额将在 2026-10-30 18:50:24 重置") ships bare +08:00
 * local times. Treating them as UTC ended locks 8h EARLY (a 5h wall released
 * before the wall itself). All our upstreams are CN vendors; on ambiguity,
 * lock PAST the true reset, never before it (operator ruling 2026-11-06).
 */
export function extractResetAtMs(errorText: string): number | null {
  const m = (errorText || "").match(
    /(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2})(Z?)(?:\s*([+-])(\d{2}):?(\d{2}))?/
  );
  if (!m) return null;
  if (m[2] === "Z") {
    // ISO with trailing Z — already UTC.
    const base = new Date(m[1].replace(" ", "T") + "Z").getTime();
    return Number.isFinite(base) ? base : null;
  }
  if (m[3]) {
    // Explicit zone: treat the wall clock as UTC then shift. "+0800" = local
    // is UTC+8 → UTC = local − 8h (and vice versa for "−"). (nnd.41 logic.)
    const base = new Date(m[1].replace(" ", "T") + "Z").getTime();
    if (!Number.isFinite(base)) return null;
    const offsetMinutes = (parseInt(m[4], 10) * 60 + parseInt(m[5], 10)) * (m[3] === "+" ? -1 : 1);
    return base + offsetMinutes * 60_000;
  }
  // No zone suffix → Beijing-local wall clock (nnd.42, see docblock above).
  const base = new Date(m[1].replace(" ", "T") + "+08:00").getTime();
  return Number.isFinite(base) ? base : null;
}

const WALL_429_LIKE =
  "(error_summary LIKE '%usage quota%' OR error_summary LIKE '%5 小时%上限%' OR error_summary LIKE '%[1308]%')";

/** Sanity ceiling shared by exactCooldownMs and maxCooldownMs (same value the
 * live 429 path caps at). */
const MAX_RESTORE_LOCK_MS = 30 * 24 * 3_600_000;

/**
 * fork #210 (iid 277 reopen): session-window remaining % that proves an out-of-band
 * refill (GLM reset card). Kept in sync with GLM_REFILL_PROOF_PERCENT in
 * src/lib/usage/glmWallLockRelease.ts — both encode "a 5h window at 0% cannot be
 * half full before the declared reset unless it was refilled out of band".
 */
export const REFILL_PROOF_PERCENT = 50;

/**
 * fork #210: true when any session snapshot taken AFTER the wall row already shows
 * the window at ≥ REFILL_PROOF_PERCENT — the reset card's refill was observed, so
 * the wall is gone and the restart replay must skip it.
 */
export function refillAlreadyObserved(
  snapshots: Array<{ created_at: string | null; remaining_percentage: number | null }>,
  wallRowTimestamp: string
): boolean {
  const wallAtMs = Date.parse(wallRowTimestamp);
  if (!Number.isFinite(wallAtMs)) return false;
  return snapshots.some((snap) => {
    if (!snap.created_at || typeof snap.remaining_percentage !== "number") return false;
    const at = Date.parse(snap.created_at);
    return (
      Number.isFinite(at) && at > wallAtMs && snap.remaining_percentage >= REFILL_PROOF_PERCENT
    );
  });
}

export function restoreQuotaWallLockoutsFromHistory(lookbackMs = 3 * 24 * 3_600_000): number {
  const db = getDbInstance();
  const since = new Date(Date.now() - lookbackMs).toISOString();
  // Latest wall row per (provider, account, model); attempt rows carry the
  // upstream account, the final client-facing rows carry '-' and are excluded.
  const rows = db
    .prepare(
      `SELECT provider, account, model, error_summary, timestamp
       FROM call_logs cl
       WHERE timestamp >= ? AND status = 429 AND account != '-' AND account IS NOT NULL
         AND provider IS NOT NULL AND model IS NOT NULL AND ${WALL_429_LIKE}
         AND timestamp = (
           SELECT MAX(timestamp) FROM call_logs x
           WHERE x.status = 429 AND x.account = cl.account AND x.model = cl.model
             AND x.provider = cl.provider AND x.account != '-' AND x.timestamp >= ?
         )`
    )
    .all(since, since) as Array<{
    provider: string;
    account: string;
    model: string;
    error_summary: string | null;
    timestamp: string;
  }>;

  const now = Date.now();
  let restored = 0;
  for (const row of rows) {
    const resetAt = extractResetAtMs(row.error_summary ?? "");
    if (resetAt === null || resetAt <= now) continue; // already expired — nothing to arm
    const conn = db
      .prepare("SELECT id FROM provider_connections WHERE TRIM(name) = ? AND provider = ?")
      .get(row.account.trim(), row.provider) as { id: string } | undefined;
    if (!conn) continue;
    // fork #210 (iid 277 reopen): the refill was already observed after this wall
    // row (reset card) — the wall was lifted out of band (#210's release path or a
    // manual unlock); a restart must not re-arm it.
    const wallSnaps = db
      .prepare(
        "SELECT created_at, remaining_percentage FROM quota_snapshots WHERE connection_id = ? AND window_key = 'session' AND created_at > ?"
      )
      .all(conn.id, row.timestamp) as Array<{
      created_at: string | null;
      remaining_percentage: number | null;
    }>;
    if (refillAlreadyObserved(wallSnaps, row.timestamp)) continue;
    const exactCooldownMs = Math.min(resetAt - now, MAX_RESTORE_LOCK_MS);
    recordModelLockoutFailure(
      row.provider,
      conn.id,
      row.model,
      "quota_exhausted",
      429,
      30_000,
      null,
      {
        exactCooldownMs,
        maxCooldownMs: MAX_RESTORE_LOCK_MS,
        // The reset came from persisted upstream prose — same trust ruling as
        // the live 429 paths (nnd.42b ④; the term lives in proseResetTrust.ts).
        exactCooldownIsUpstreamReset: true,
        scope: "exact",
      }
    );
    restored++;
  }
  return restored;
}
