/**
 * fork-module(#118 piiRuntimeSnapshot) — per-isolate snapshot of the PII
 * switches for the call-log artifact worker.
 *
 * nnd.42 ① moved body sanitization into the artifact worker thread, and the
 * protect chain resolves its switches from the DB (the feature-flag overrides
 * and the stored rule settings). In a fresh worker isolate that first lookup
 * is a full `getDbInstance()` boot — open, migration scan, `PRAGMA quick_check`
 * (3.2 s on a 1.66 GB production DB) — and the worker is evicted after 30 s
 * idle, so the first request after every quiet gap paid it again (#212: 19
 * re-boots in one evening). Upstream's worker never touches the DB.
 *
 * The parent thread resolves the DB-backed inputs once per write and ships
 * them with the job; the worker runs the protect chain inside
 * `runWithPiiRuntimeSnapshot`, where the lookups answer from the snapshot
 * instead of the DB. No snapshot = unchanged behaviour (the chain reads the DB
 * itself), so a missing snapshot can only cost the old boot — it never skips
 * masking.
 */

import type { PiiSettings } from "@/lib/db/piiSettings";

export interface PiiRuntimeSnapshot {
  /** `PII_RESPONSE_SANITIZATION` as resolved on the parent thread. */
  enabled: boolean;
  /** `PII_RESPONSE_SANITIZATION_MODE`, already validated by the resolver. */
  mode: string;
  /**
   * The stored rule settings (`pii_settings`). null when sanitization is off
   * or the resolver could not read them — a reader that needs them under a
   * null snapshot sees "settings unreadable", exactly what a failing query
   * means today, and falls back to the rule config's own default.
   */
  settings: PiiSettings | null;
}

let current: PiiRuntimeSnapshot | null = null;

/**
 * Run `fn` with `snapshot` answering the PII lookups. Synchronous by design:
 * the protect chain is sync, and nested runs restore the outer snapshot.
 */
export function runWithPiiRuntimeSnapshot<T>(snapshot: PiiRuntimeSnapshot, fn: () => T): T {
  const previous = current;
  current = snapshot;
  try {
    return fn();
  } finally {
    current = previous;
  }
}

export function getPiiRuntimeSnapshot(): PiiRuntimeSnapshot | null {
  return current;
}
