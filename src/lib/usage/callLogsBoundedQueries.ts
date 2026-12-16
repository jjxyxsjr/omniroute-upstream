import { getDbInstance } from "../db/core";
// fork-hook(#219 callLogFullKeys): whitelist rules shape every cap/eviction page below
import {
  buildFullKeyExclusionSql,
  buildFullKeyOnlySql,
  CALL_LOG_FULL_KEY_COUNT_INDEX_DDL,
  CALL_LOG_FULL_KEY_COUNT_INDEX_NAME,
  getCallLogFullKeyRules,
  type CallLogFullKeyRules,
} from "./callLogFullKeys.ts";

// #5618 — node:sqlite's StatementSync.all() materializes the ENTIRE result set as
// JS objects at once. On a large storage.sqlite (~170 MB+) an unbounded
// `SELECT … FROM call_logs` over the whole table blows the V8 heap during the
// startup cleanup pass (`cleanupExpiredLogs` → `rotateCallLogs`), crashing the
// daemon before it binds. These helpers page through call_logs in bounded chunks
// so peak memory stays flat regardless of table size.
const CALL_LOG_QUERY_PAGE = 5000;

/**
 * Collect every non-null `artifact_relpath` referenced by call_logs, paging with
 * LIMIT/OFFSET so a huge table never loads into memory in one `.all()`.
 */
export function collectReferencedArtifacts(): Set<string> {
  const db = getDbInstance();
  const referenced = new Set<string>();
  const stmt = db.prepare(
    "SELECT artifact_relpath FROM call_logs WHERE artifact_relpath IS NOT NULL LIMIT ? OFFSET ?"
  );
  for (let offset = 0; ; offset += CALL_LOG_QUERY_PAGE) {
    const rows = stmt.all(CALL_LOG_QUERY_PAGE, offset) as Array<{
      artifact_relpath: string | null;
    }>;
    for (const row of rows) {
      if (typeof row.artifact_relpath === "string") referenced.add(row.artifact_relpath);
    }
    if (rows.length < CALL_LOG_QUERY_PAGE) break;
  }
  return referenced;
}

/**
 * Select one bounded page of call_log ids older than `cutoff` (oldest first).
 * Callers loop until it returns an empty page, deleting each batch, so the id
 * list never grows to the full retention backlog at once.
 */
export function selectCallLogIdsBefore(cutoff: string, limit = CALL_LOG_QUERY_PAGE): string[] {
  const db = getDbInstance();
  const rows = db
    .prepare("SELECT id FROM call_logs WHERE timestamp < ? ORDER BY timestamp ASC LIMIT ?")
    .all(cutoff, limit) as Array<{ id: string }>;
  return rows.map((row) => String(row.id));
}

export function selectOverflowArtifactPaths(maxEntries: number, limit: number): string[] {
  const db = getDbInstance();
  // fork-hook(#219 callLogFullKeys): flagged rows are invisible to the file-count cap
  const exclusion = buildFullKeyExclusionSql();
  const rows = db
    .prepare(
      `SELECT artifact_relpath
       FROM call_logs
       WHERE artifact_relpath IS NOT NULL${exclusion.sql}
       ORDER BY timestamp DESC, id DESC
       LIMIT ? OFFSET ?`
    )
    .all(...exclusion.params, limit, maxEntries) as Array<{ artifact_relpath: string }>;
  return rows.map((row) => row.artifact_relpath);
}

/**
 * Count rows that still reference an artifact file. The artifact-retention split
 * (GitLab #328) turns old rows metadata-only while the row itself lives on, so
 * the row-count cap must count only the artifact-bearing population. Runs every
 * rotation pass against a table that keeps growing a large metadata tail
 * (retention-bound), so it leans on the partial index
 * `idx_cl_artifact_relpath` (migration 209) — a covering scan over exactly the
 * artifact-bearing entries — instead of a full table sweep.
 */
export function countCallLogArtifactRows(): number {
  const db = getDbInstance();
  const row = db
    .prepare("SELECT COUNT(*) AS cnt FROM call_logs WHERE artifact_relpath IS NOT NULL")
    .get() as { cnt: number };
  return row.cnt;
}

/**
 * fork-hook(#219 callLogFullKeys): whitelisted-row population, for the cap
 * subtraction in {@link countCallLogArtifactRowsForCap}. Index-only scan over
 * `idx_cl_apikey_ts` (no other column is referenced, so no table-page lookups)
 * — milliseconds even on a cold cache, unlike a filtered scan of the artifact
 * index which would pull every row's page.
 */
export function countCallLogFullKeyRows(): number {
  const { sql, params } = buildFullKeyOnlySql();
  if (!sql) return 0;
  const db = getDbInstance();
  // fork-hook(#219 callLogFullKeys): the index-only plan above is conditional on
  // an index no migration creates — say so instead of scanning in silence
  warnIfCallLogFullKeyCountIndexMissing();
  const row = db
    .prepare(`SELECT COUNT(*) AS cnt FROM call_logs WHERE 1=1${sql}`)
    .get(...params) as { cnt: number };
  return row.cnt;
}

/** The whitelist the index guard last reported against (one report per list). */
let fullKeyCountIndexReportedFor: CallLogFullKeyRules | undefined;

/**
 * fork-hook(#219 callLogFullKeys): guard for the index {@link countCallLogFullKeyRows}
 * relies on. Production has it from an out-of-band fix; the upstream migrations
 * do not create it, so on a fresh or upstream-based database every rotate pass
 * runs the whitelist count as a full table scan for as long as the list is
 * non-empty. Reports the consequence and the exact fix once per whitelist, at
 * error level — and deliberately runs no DDL: this is a read path, and schema
 * changes belong to migrations / ops. Keyed on the resolved rules object (one
 * object per raw env value), so a changed list is re-checked without a reset
 * hook.
 */
export function warnIfCallLogFullKeyCountIndexMissing(
  rules: CallLogFullKeyRules = getCallLogFullKeyRules()
): void {
  const indexes = getDbInstance().prepare("PRAGMA index_list(call_logs)").all() as Array<{
    name: string;
  }>;
  const present = indexes.some((row) => row.name === CALL_LOG_FULL_KEY_COUNT_INDEX_NAME);
  if (present || fullKeyCountIndexReportedFor === rules) return;
  fullKeyCountIndexReportedFor = rules;
  console.error(
    `[callLogs] OMNIROUTE_CALL_LOG_FULL_KEYS is set but call_logs has no index ${CALL_LOG_FULL_KEY_COUNT_INDEX_NAME}: ` +
      "the full-key row count degrades from an index-only scan to a full table scan on every rotate pass. " +
      "The migrations do not create this index (production has it from an out-of-band fix); create it out of band: " +
      CALL_LOG_FULL_KEY_COUNT_INDEX_DDL
  );
}

/**
 * The artifact population the row cap accounts: artifact-bearing rows minus
 * whitelisted rows, so flagged keys neither consume cap space nor get evicted
 * by it. The subtraction counts whitelisted ROWS (not artifact rows), so a
 * whitelisted row whose file is already gone (dangling reference, or bodies
 * aged out just ahead of the row cutoff) still subtracts one slot — a
 * self-correcting underestimate of the non-full budget of at most a handful of
 * rows. Empty whitelist → the plain count, byte-identical to before.
 */
export function countCallLogArtifactRowsForCap(): number {
  const total = countCallLogArtifactRows();
  const rules = getCallLogFullKeyRules();
  if (rules.exact.length === 0 && rules.prefixes.length === 0) return total;
  return Math.max(0, total - countCallLogFullKeyRows());
}

/**
 * Select one bounded page of ids of the OLDEST artifact-bearing rows. Used by
 * the split-mode row cap: the cap sheds body storage by downsizing the oldest
 * artifact rows (file deleted, row kept as metadata), never by deleting rows.
 */
export function selectOldestCallLogArtifactIds(limit: number): string[] {
  const db = getDbInstance();
  // fork-hook(#219 callLogFullKeys): the cap never downsizes flagged rows
  const exclusion = buildFullKeyExclusionSql();
  const rows = db
    .prepare(
      `SELECT id FROM call_logs
       WHERE artifact_relpath IS NOT NULL${exclusion.sql}
       ORDER BY timestamp ASC, id ASC
       LIMIT ?`
    )
    .all(...exclusion.params, limit) as Array<{ id: string }>;
  return rows.map((row) => String(row.id));
}

/**
 * Select one bounded page of ids of artifact-bearing rows older than `cutoff`
 * (oldest first). Used by the artifact-retention split to find the rows whose
 * bodies have aged out of the artifact window while the row stays.
 *
 * fork-hook(#219 callLogFullKeys): `onlyFullKeys` inverts the scope — the
 * flagged population's own retention pass selects exactly the whitelisted
 * rows; the default scope excludes them so the 7-day clock never touches them.
 */
export function selectCallLogArtifactIdsBefore(
  cutoff: string,
  limit: number,
  onlyFullKeys = false
): string[] {
  const db = getDbInstance();
  // fork-hook(#219 callLogFullKeys): an empty whitelist makes the flagged pass a
  // no-op — falling through to the unscoped query would let the flagged clock
  // evict rows the shared clock should own.
  const rules = getCallLogFullKeyRules();
  if (onlyFullKeys && rules.exact.length === 0 && rules.prefixes.length === 0) return [];
  const scope = onlyFullKeys ? buildFullKeyOnlySql(rules) : buildFullKeyExclusionSql(rules);
  const rows = db
    .prepare(
      `SELECT id FROM call_logs
       WHERE artifact_relpath IS NOT NULL AND timestamp < ?${scope.sql}
       ORDER BY timestamp ASC, id ASC
       LIMIT ?`
    )
    .all(cutoff, ...scope.params, limit) as Array<{ id: string }>;
  return rows.map((row) => String(row.id));
}

export function findReferencedArtifacts(relativePaths: string[]): Set<string> {
  if (relativePaths.length === 0) return new Set();

  const db = getDbInstance();
  const placeholders = relativePaths.map(() => "?").join(", ");
  const rows = db
    .prepare(
      `SELECT DISTINCT artifact_relpath
       FROM call_logs
       WHERE artifact_relpath IN (${placeholders})
       LIMIT ?`
    )
    .all(...relativePaths, relativePaths.length) as Array<{ artifact_relpath: string }>;
  return new Set(rows.map((row) => row.artifact_relpath));
}
