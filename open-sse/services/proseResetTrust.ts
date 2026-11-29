/**
 * fork-module(#117 proseResetTrust) ④ — the fork's prose-wall ruling, in one place.
 *
 * A wall 429 whose PROSE carried a reset number is authoritative in this fork, so the
 * model lockout it produces is not clamped to the operator's `maxCooldownMs` (30 min by
 * default). Upstream #6863 deliberately caps prose hints; production 2026-11-06 22:31
 * showed the cost — the ark monthly wall was capped back to 1800s and the 30-minute
 * re-hit loop survived nnd.42's combo-path fix. Replaces the inline term nnd.42b ④ had
 * spread over accountFallback.ts and src/sse/services/auth.ts (nnd.52: relocation only —
 * same scope as before, every provider, no vendor list).
 *
 * Why not upstream's own opt-in (`RegistryEntry.trustUpstreamResetDate`, ce3d86939c →
 * `upstreamResetDateIsAuthoritative()`)? That flag is a registry property, and:
 *   - custom nodes (`anthropic-compatible-*`, `openai-compatible-*`) have no registry
 *     entry, so it can never reach them — and every non-GLM vendor here is a custom node;
 *   - on `glm-cn` it would also flip `useUpstreamRetryHints` and `readDataEnvelope`
 *     (buildProviderProfile / detectRetryHint), and lift the gates below: a hintless quota
 *     failure or an undated weekly/monthly body would then lock until midnight, success-proof.
 *
 * Two shapes, one per call site (the shapes the inline terms already had). The call
 * sites are in upstream files and carry the touchpoint markers there:
 * `fork-hook(#117 antigravityWall)` in accountFallback.ts, `fork-hook(#117 proseWallGate)`
 * in src/sse/services/auth.ts. This module carries no marker of its own beyond the header.
 *   - `proseWallHintBypassesCap(hintMs)` — the hint check alone. The antigravity
 *     core-owned path (accountFallback.ts `recordCoreOwnedAntigravityQuotaState`) records
 *     a wall as quota_exhausted with no reason gate and no daily-quota gate.
 *   - `forkProseWallIsAuthoritative(fallback, reason)` — the model-lockout call site in
 *     src/sse/services/auth.ts, narrowed by the nnd.48 decision record: only a
 *     quota_exhausted lockout (rate limits / 410 / 404 stay capped), never a daily-quota
 *     signal.
 *
 * What passes the hint check: any finite number > 0, up to the same 30-day sanity
 * ceiling as the body parsers' MAX_PROVIDER_COOLDOWN_MS (accountFallback.ts, module-
 * private — an adversarial or buggy upstream must not lock indefinitely). No numeric
 * hint → never (the synthetic until-midnight default is injected downstream, inside
 * recordModelLockoutFailure, so it never reaches this predicate). A FIXED hint with no
 * provenance — e.g. the rolling-24h text rule — is a number and does pass: nnd.42b
 * behaviour, kept.
 *
 * Production evidence (operator ruling 2026-11-06):
 *   - GLM 1308 Chinese wall, bare Beijing wall clock — cross-checked against
 *     quota_snapshots.next_reset_at (the GLM branch of the reset parsers in
 *     accountFallback.ts; 155 #117). It parses as `body`, so it needs this term;
 *   - Volcengine Ark nodes. Their dated shape ("…will reset at YYYY-MM-DD HH:MM:SS +0800")
 *     parses as `body_iso_reset` upstream (#20281) and needs no fork term; relative Ark
 *     prose ("Resets in N days") is what this term keeps off the cap.
 *
 * Upstream's own authority is untouched beside it: header / google.rpc.RetryInfo /
 * body_iso_reset stay authoritative for everyone (the first OR term at both call sites).
 * No env knob on purpose.
 */

/** Same ceiling as the body parsers' MAX_PROVIDER_COOLDOWN_MS (accountFallback.ts, module-private). */
const MAX_PROSE_RESET_HINT_MS = 30 * 24 * 60 * 60 * 1000;

/** The hint check alone — the antigravity-path shape (see the module doc). */
export function proseWallHintBypassesCap(hintMs: number | null | undefined): boolean {
  return (
    typeof hintMs === "number" &&
    Number.isFinite(hintMs) &&
    hintMs > 0 &&
    hintMs <= MAX_PROSE_RESET_HINT_MS
  );
}

/**
 * The nnd.48 gates plus the hint check, for the
 * model-lockout call site in src/sse/services/auth.ts. `fallback` is the
 * checkFallbackError result, `reason` the lockout reason the caller is about to record.
 */
export function forkProseWallIsAuthoritative(
  fallback: { dailyQuotaExhausted?: boolean; quotaResetHintMs?: number | null },
  reason: string | null | undefined
): boolean {
  if (reason !== "quota_exhausted") return false;
  if (fallback.dailyQuotaExhausted === true) return false;
  return proseWallHintBypassesCap(fallback.quotaResetHintMs);
}
