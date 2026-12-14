import { getDbInstance } from "../db/core";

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
  const rows = db
    .prepare(
      `SELECT artifact_relpath
       FROM call_logs
       WHERE artifact_relpath IS NOT NULL
       ORDER BY timestamp DESC, id DESC
       LIMIT ? OFFSET ?`
    )
    .all(limit, maxEntries) as Array<{ artifact_relpath: string }>;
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
 * Select one bounded page of ids of the OLDEST artifact-bearing rows. Used by
 * the split-mode row cap: the cap sheds body storage by downsizing the oldest
 * artifact rows (file deleted, row kept as metadata), never by deleting rows.
 */
export function selectOldestCallLogArtifactIds(limit: number): string[] {
  const db = getDbInstance();
  const rows = db
    .prepare(
      `SELECT id FROM call_logs
       WHERE artifact_relpath IS NOT NULL
       ORDER BY timestamp ASC, id ASC
       LIMIT ?`
    )
    .all(limit) as Array<{ id: string }>;
  return rows.map((row) => String(row.id));
}

/**
 * Select one bounded page of ids of artifact-bearing rows older than `cutoff`
 * (oldest first). Used by the artifact-retention split to find the rows whose
 * bodies have aged out of the artifact window while the row stays.
 */
export function selectCallLogArtifactIdsBefore(cutoff: string, limit: number): string[] {
  const db = getDbInstance();
  const rows = db
    .prepare(
      `SELECT id FROM call_logs
       WHERE artifact_relpath IS NOT NULL AND timestamp < ?
       ORDER BY timestamp ASC, id ASC
       LIMIT ?`
    )
    .all(cutoff, limit) as Array<{ id: string }>;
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
