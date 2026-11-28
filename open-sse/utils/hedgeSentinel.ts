/**
 * hedgeSentinel.ts — the 599 sentinel text marking a hedge loser (nnd.38
 * #102). Single source: the producer (streamingResponse) and the crash-storm
 * feed exclusion (crashStormBreaker) previously each carried their own copy
 * of the text — a one-character producer edit would have silently re-armed
 * the 2026-11-05 false-breaker class (iid 260 audit #18 / J-route finding).
 */
export const HEDGE_SUPERSEDED_MESSAGE = "Superseded by hedge sibling";
/** Case-insensitive matcher for feed exclusion. targetTimeoutRunner's
 * null-body 599 deliberately does NOT match and stays counted. */
export const HEDGE_SUPERSEDED_PATTERN = /superseded by hedge/i;
