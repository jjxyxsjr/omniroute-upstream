// fork-module(#219 callLogFullKeys)
// Key-scoped "full collection" for call-log artifacts (GitLab #338).
//
// The capture/write/retention pipeline bounds artifacts with three independent
// mechanisms: per-string capture caps (CHAT_LOG_TEXT_LIMIT, 64K chars — request
// and response text, reasoning, tool args), the artifact size ladder (512KB for
// pipeline rows, #91), and the retention split (7-day body eviction + row cap,
// #212). Operators need certain keys (e.g. the `app-*` application line) to be
// retained completely for months: for those keys the mechanisms above made
// completeness a coincidence, not a guarantee, and 7-day body eviction made it
// moot anyway.
//
// This module resolves the env whitelist and exports the raised limits the
// three touchpoints consult:
//   1. Capture caps (chatCore/logTruncation.ts + open-sse/utils/requestLogger.ts):
//      strings are bounded by CALL_LOG_FULL_TEXT_LIMIT_CHARS instead of 64K so a
//      heavy-reasoning turn is stored whole; the capture still applies the SAME
//      marker conventions, so oversized-within-budget content stays diagnosable.
//   2. Artifact ladder (callLogArtifacts.ts): flagged keys measure against
//      CALL_LOG_FULL_ARTIFACT_MAX_BYTES (16MB, the same ceiling the details read
//      path already enforces via MAX_COMPLETED_DETAILS_BYTES and the #91 env
//      ceiling). Beyond it the ordinary ladder runs, so an over-budget artifact
//      degrades with checkable omission markers instead of failing silently.
//   3. Retention (callLogRotation.ts + callLogsBoundedQueries.ts): flagged rows
//      are invisible to the 7-day body eviction, the row cap and the file-count
//      cap — in both directions (they are neither evicted nor counted against
//      the budget that evicts other rows) — and their bodies age on the
//      independent OMNIROUTE_CALL_LOG_FULL_RETENTION_DAYS clock instead.
//
// An empty/unset OMNIROUTE_CALL_LOG_FULL_KEYS keeps every query byte-identical
// to the upstream shape (the SQL fragments resolve to "") and every limit at
// its default.

/**
 * Capture-time string budget for flagged keys, in UTF-16 chars. Sized so a
 * flagged request (real app traffic tops out around 70K chars) is stored whole
 * with ~30x headroom, while a single pathological string still cannot push a
 * serialized artifact far past the 16MB write budget: requestLogger keeps
 * head+tail for capped strings, and the pipeline carries ~3 translated copies
 * of the body, so anything above this degrades through the ordinary ladder
 * with omission markers rather than blowing the disk.
 */
export const CALL_LOG_FULL_TEXT_LIMIT_CHARS = 2 * 1024 * 1024;

/**
 * Whole-body summary budget for flagged keys (truncateForLog), and the
 * artifact write budget. Both ride the 16MB ceiling the details read path and
 * the #91 env override already enforce, so nothing stored for a flagged key
 * is ever bigger than the dashboard can read back.
 */
export const CALL_LOG_FULL_MAX_BODY_BYTES = 16 * 1024 * 1024;
export const CALL_LOG_FULL_ARTIFACT_MAX_BYTES = 16 * 1024 * 1024;

const DEFAULT_FULL_RETENTION_DAYS = 90;

/**
 * The index the flagged-row COUNT (callLogsBoundedQueries.ts
 * countCallLogFullKeyRows) rides: it references no other column, so with the
 * index the count is an index-only scan. Production provisions it out of band
 * and no migration creates it, so a fresh / upstream-based database has to run
 * the count as a full table scan for as long as the whitelist is non-empty.
 * Exported so the guard's log line and the test that provisions a fresh
 * database state the same DDL. The guard never runs it: schema changes belong
 * to migrations / ops, not to a read path.
 */
export const CALL_LOG_FULL_KEY_COUNT_INDEX_NAME = "idx_cl_apikey_ts";
export const CALL_LOG_FULL_KEY_COUNT_INDEX_DDL =
  "CREATE INDEX IF NOT EXISTS idx_cl_apikey_ts ON call_logs (api_key_name, timestamp)";

export type CallLogFullKeyRules = {
  /** Exact key names (no trailing "*"). */
  exact: string[];
  /** Prefix rules written with a trailing "*" (e.g. "app-*" -> "app-"). */
  prefixes: string[];
};

function parseRules(raw: string | undefined): CallLogFullKeyRules {
  const exact: string[] = [];
  const prefixes: string[] = [];
  for (const token of (raw ?? "").split(",")) {
    const name = token.trim();
    if (!name) continue;
    if (name.endsWith("*")) {
      const prefix = name.slice(0, -1);
      if (prefix) prefixes.push(prefix);
    } else {
      exact.push(name);
    }
  }
  return { exact, prefixes };
}

let cachedRulesRaw: string | undefined;
let cachedRules: CallLogFullKeyRules = { exact: [], prefixes: [] };

/** Resolved whitelist. Parsed once per raw env value; "" / unset = no rules. */
export function getCallLogFullKeyRules(
  env: Record<string, string | undefined> = process.env
): CallLogFullKeyRules {
  const raw = env.OMNIROUTE_CALL_LOG_FULL_KEYS;
  if (raw !== cachedRulesRaw) {
    cachedRulesRaw = raw;
    cachedRules = parseRules(raw);
  }
  return cachedRules;
}

export function isCallLogFullKeyName(
  name: string | null | undefined,
  env: Record<string, string | undefined> = process.env
): boolean {
  if (!name) return false;
  const { exact, prefixes } = getCallLogFullKeyRules(env);
  if (exact.includes(name)) return true;
  return prefixes.some((prefix) => name.startsWith(prefix));
}

/**
 * Independent body-retention clock for flagged keys, in days. Same convention
 * as CALL_LOG_ARTIFACT_RETENTION_DAYS: 0/negative disables the flagged pass
 * entirely (bodies then age out only with their rows, same as every other
 * key). Invalid values fall back to the default.
 */
export function getCallLogFullRetentionDays(
  env: Record<string, string | undefined> = process.env
): number {
  const parsed = Number.parseInt(env.OMNIROUTE_CALL_LOG_FULL_RETENTION_DAYS ?? "", 10);
  if (Number.isInteger(parsed)) return parsed > 0 ? parsed : 0;
  return DEFAULT_FULL_RETENTION_DAYS;
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

/**
 * WHERE fragment (leading "AND") matching rows whose api_key_name is on the
 * whitelist. NULL names are never whitelisted, so the fragment keeps them
 * eligible through three-valued logic. Empty rules -> "" (byte-identical SQL).
 */
export function buildFullKeyOnlySql(rules: CallLogFullKeyRules = getCallLogFullKeyRules()): {
  sql: string;
  params: string[];
} {
  if (rules.exact.length === 0 && rules.prefixes.length === 0) return { sql: "", params: [] };
  const clauses: string[] = [];
  const params: string[] = [];
  if (rules.exact.length > 0) {
    clauses.push(`api_key_name IN (${rules.exact.map(() => "?").join(", ")})`);
    params.push(...rules.exact);
  }
  for (const prefix of rules.prefixes) {
    clauses.push("api_key_name LIKE ? ESCAPE '\\'");
    params.push(`${escapeLike(prefix)}%`);
  }
  return { sql: ` AND api_key_name IS NOT NULL AND (${clauses.join(" OR ")})`, params };
}

/**
 * WHERE fragment (leading "AND") matching rows that are NOT whitelisted — the
 * complement used by every cap/eviction page so flagged rows are invisible to
 * them. NULL names (admin/management traffic) are not whitelisted and stay
 * eligible. Empty rules -> "" (byte-identical SQL).
 */
export function buildFullKeyExclusionSql(rules: CallLogFullKeyRules = getCallLogFullKeyRules()): {
  sql: string;
  params: string[];
} {
  if (rules.exact.length === 0 && rules.prefixes.length === 0) return { sql: "", params: [] };
  const clauses: string[] = [];
  const params: string[] = [];
  if (rules.exact.length > 0) {
    clauses.push(`api_key_name IN (${rules.exact.map(() => "?").join(", ")})`);
    params.push(...rules.exact);
  }
  for (const prefix of rules.prefixes) {
    clauses.push("api_key_name LIKE ? ESCAPE '\\'");
    params.push(`${escapeLike(prefix)}%`);
  }
  return { sql: ` AND (api_key_name IS NULL OR NOT (${clauses.join(" OR ")}))`, params };
}
