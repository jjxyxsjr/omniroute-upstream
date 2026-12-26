/**
 * Bounded call-log rotation and pruning.
 *
 * Extracted from callLogs.ts (#8249/#10125 file-size gate) — deletion of expired/overflow
 * rows, orphan artifact scanning, and the throttled rotation scheduler. Pure extraction, no
 * behavior change: callLogs.ts re-exports these symbols so existing importers are unaffected.
 *
 * Artifact-retention split (GitLab #328): when CALL_LOG_ARTIFACT_RETENTION_DAYS > 0, a row
 * past that age is downsized to metadata-only (artifact file deleted, `detail_state='missing'`,
 * artifact columns cleared) while the row itself lives until the dashboard retention; the row
 * cap then counts only rows that still carry an artifact. `0` restores the legacy behavior
 * where the cap and the retention delete rows (bodies included) outright.
 */

import fs from "node:fs";
import path from "node:path";
import { getDbInstance } from "../db/core";
import { expirePendingCallLogDetails } from "../db/callLogDetails";
import {
  countCallLogArtifactRowsForCap,
  findReferencedArtifacts,
  selectCallLogArtifactIdsBefore,
  selectCallLogIdsBefore,
  selectOldestCallLogArtifactIds,
  selectOverflowArtifactPaths,
} from "./callLogsBoundedQueries";
import {
  getCallLogsDir,
  deleteCallArtifact,
  resolveInsideBase,
  type CallLogDetailState,
} from "./callLogArtifacts";
import { cleanupCallLogArtifactsOverByteBudget } from "./callLogByteBudget";
import {
  getCallLogArtifactRetentionDays,
  getCallLogMaxEntries,
  getCallLogMaxTotalBytes,
  getCallLogsTableMaxRows,
} from "../logEnv";
// fork-hook(#219 callLogFullKeys): flagged-key retention clock + cap-page exclusion fragment
import { buildFullKeyExclusionSql, getCallLogFullRetentionDays } from "./callLogFullKeys.ts";
import { resolveCallLogRetentionDays } from "./callLogRetention";
import { isSqlitePagerCorruptError, notePagerCorruption } from "../db/healthCheck";

const CALL_LOG_ROTATE_THROTTLE_MS = 60_000;
const CALL_LOG_ROTATE_BATCH_SIZE = 100;
const CALL_LOG_ORPHAN_MIN_AGE_MS = 5 * 60_000;
let lastCallLogRotationScheduledAt = 0;
let callLogRotateInFlight = false;
let callLogRotateScheduled = false;

export type DeleteResult = {
  deletedRows: number;
  deletedArtifacts: number;
};

/**
 * Result of an artifact-eviction pass: rows downsized to metadata-only (the row
 * itself survives) and artifact files actually removed from disk (a subset of
 * the evictions — a row whose file was already gone still counts as evicted).
 */
export type EvictResult = {
  evictedRows: number;
  deletedArtifacts: number;
};

export function clearArtifactReference(relativePath: string, nextState: CallLogDetailState) {
  const db = getDbInstance();
  db.prepare(
    `
      UPDATE call_logs
      SET detail_state = ?,
          artifact_relpath = NULL,
          artifact_size_bytes = NULL,
          artifact_sha256 = NULL
      WHERE artifact_relpath = ?
    `
  ).run(nextState, relativePath);
}

// #5217: SQLite caps a statement at SQLITE_MAX_VARIABLE_NUMBER bound params
// (~999 on many builds). Callers like trimCallLogsToMaxRows() passed up to 5000
// ids in one `IN (...)` → "too many SQL variables" aborted trimming. Chunk well
// under the limit so each DELETE/SELECT stays valid.
const DELETE_ID_CHUNK_SIZE = 500;

function takeOverflowArtifactSlot(relativePath: string, baseDir: string): boolean {
  if (deleteCallArtifact(relativePath, baseDir)) {
    clearArtifactReference(relativePath, "missing");
    return true;
  }
  const absPath = relativePath ? resolveInsideBase(baseDir, relativePath) : null;
  if (absPath && fs.existsSync(absPath)) return false;
  // Reference without a file: free it like a detail read does,
  // so later passes select new rows instead of stalling.
  clearArtifactReference(relativePath, "missing");
  return true;
}

function deleteCallLogRowsByIds(ids: string[]): DeleteResult {
  if (ids.length === 0) {
    return { deletedRows: 0, deletedArtifacts: 0 };
  }

  const db = getDbInstance();
  let deletedRows = 0;
  let deletedArtifacts = 0;

  for (let i = 0; i < ids.length; i += DELETE_ID_CHUNK_SIZE) {
    const chunk = ids.slice(i, i + DELETE_ID_CHUNK_SIZE);
    const placeholders = chunk.map(() => "?").join(", ");
    const rows = db
      .prepare(`SELECT artifact_relpath FROM call_logs WHERE id IN (${placeholders})`)
      .all(...chunk) as Array<{ artifact_relpath: string | null }>;

    const result = db.prepare(`DELETE FROM call_logs WHERE id IN (${placeholders})`).run(...chunk);
    deletedRows += result.changes;
    for (const row of rows) {
      if (deleteCallArtifact(row.artifact_relpath)) {
        deletedArtifacts++;
      }
    }
  }

  return {
    deletedRows,
    deletedArtifacts,
  };
}

/**
 * Artifact-retention split (GitLab #328): downsize the given rows to
 * metadata-only — delete the artifact file, then flip the row to
 * `detail_state='missing'` and clear the artifact columns, exactly the shape
 * the file-overflow cleaner (`takeOverflowArtifactSlot`) already leaves rows
 * in, so the read path needs no new handling. The ROW IS KEPT: bodies age out
 * at their own retention while the metadata lives until the dashboard
 * retention deletes the row.
 *
 * The file is removed before the row is cleared (same order as
 * `takeOverflowArtifactSlot`): a crash in between leaves a row pointing at a
 * missing file — rendered "missing" by the read path and freed by the next
 * eviction pass — whereas the reverse order would briefly orphan a live file
 * for the orphan sweeper.
 */
function evictCallLogArtifactsByIds(ids: string[]): EvictResult {
  let evictedRows = 0;
  let deletedArtifacts = 0;
  if (ids.length === 0) return { evictedRows, deletedArtifacts };

  const db = getDbInstance();
  const baseDir = getCallLogsDir();

  for (let i = 0; i < ids.length; i += DELETE_ID_CHUNK_SIZE) {
    const chunk = ids.slice(i, i + DELETE_ID_CHUNK_SIZE);
    const placeholders = chunk.map(() => "?").join(", ");
    const rows = db
      .prepare(`SELECT id, artifact_relpath FROM call_logs WHERE id IN (${placeholders})`)
      .all(...chunk) as Array<{ id: string; artifact_relpath: string | null }>;

    const clearableIds: string[] = [];
    for (const row of rows) {
      if (!row.artifact_relpath) continue; // already metadata-only (raced pass)
      if (deleteCallArtifact(row.artifact_relpath, baseDir)) {
        deletedArtifacts++;
        clearableIds.push(row.id);
      } else if (!baseDir || !fs.existsSync(path.join(baseDir, row.artifact_relpath))) {
        // Reference without a file: free it like takeOverflowArtifactSlot does,
        // so later passes keep making progress instead of stalling on it.
        clearableIds.push(row.id);
      }
      // else: the file is still there but the unlink failed — retry next pass.
    }

    for (let j = 0; j < clearableIds.length; j += DELETE_ID_CHUNK_SIZE) {
      const clearChunk = clearableIds.slice(j, j + DELETE_ID_CHUNK_SIZE);
      const clearPlaceholders = clearChunk.map(() => "?").join(", ");
      const result = db
        .prepare(
          `UPDATE call_logs
           SET detail_state = 'missing',
               artifact_relpath = NULL,
               artifact_size_bytes = NULL,
               artifact_sha256 = NULL
           WHERE id IN (${clearPlaceholders})`
        )
        .run(...clearChunk);
      evictedRows += result.changes;
    }
  }

  return { evictedRows, deletedArtifacts };
}

/**
 * Downsize every artifact-bearing row older than `cutoff` to metadata-only
 * (bounded per pass). Returns the eviction counts; no rows are deleted.
 * fork-hook(#212 callLogArtifactRetention): fork-only split eviction entry.
 *
 * fork-hook(#219 callLogFullKeys): `onlyFullKeys` scopes the pass to the
 * whitelisted population's own retention clock; the default scope skips
 * whitelisted rows entirely so the shared clock never touches them.
 */
export function evictCallLogArtifactsBefore(
  cutoff: string,
  maxDeletes = Number.POSITIVE_INFINITY,
  options: { onlyFullKeys?: boolean } = {}
): EvictResult {
  let evictedRows = 0;
  let deletedArtifacts = 0;
  while (evictedRows < maxDeletes) {
    const ids = selectCallLogArtifactIdsBefore(
      cutoff,
      Math.min(5000, maxDeletes - evictedRows),
      options.onlyFullKeys === true
    );
    if (ids.length === 0) break;
    const result = evictCallLogArtifactsByIds(ids);
    evictedRows += result.evictedRows;
    deletedArtifacts += result.deletedArtifacts;
    if (result.evictedRows === 0) break;
  }
  return { evictedRows, deletedArtifacts };
}

type OrphanScanCursor = {
  baseDir: string;
  root: fs.Dir;
  day: fs.Dir | null;
  dayName: string | null;
  pendingDayName: string | null;
};

type OrphanScanBatch = {
  candidates: string[];
  exhausted: boolean;
  scannedEntries: number;
};

let orphanScanCursor: OrphanScanCursor | null = null;

/**
 * Close the resumable orphan scan. A bounded pass that stops inside the scan keeps the cursor,
 * so up to two directory handles (the base directory and the current day directory) stay open
 * until the next pass resumes or the scan is exhausted. Shutdown calls this so those handles do
 * not outlive the process cleanup.
 */
export function closeOrphanScanCursor(): void {
  try {
    orphanScanCursor?.day?.closeSync();
  } catch {}
  try {
    orphanScanCursor?.root.closeSync();
  } catch {}
  orphanScanCursor = null;
}

function readOrphanCandidates(
  baseDir: string,
  candidateLimit: number,
  scanLimit: number
): OrphanScanBatch {
  let scannedEntries = 0;
  if (!orphanScanCursor || orphanScanCursor.baseDir !== baseDir) {
    closeOrphanScanCursor();
    if (scannedEntries >= scanLimit) {
      return { candidates: [], exhausted: false, scannedEntries };
    }
    scannedEntries++;
    orphanScanCursor = {
      baseDir,
      root: fs.opendirSync(baseDir),
      day: null,
      dayName: null,
      pendingDayName: null,
    };
  }

  const candidates: string[] = [];
  let exhausted = false;
  while (candidates.length < candidateLimit && scannedEntries < scanLimit) {
    if (!orphanScanCursor.day) {
      if (orphanScanCursor.pendingDayName) {
        scannedEntries++;
        const dayName = orphanScanCursor.pendingDayName;
        orphanScanCursor.pendingDayName = null;
        try {
          orphanScanCursor.day = fs.opendirSync(path.join(baseDir, dayName));
          orphanScanCursor.dayName = dayName;
        } catch {
          continue;
        }
        continue;
      }

      scannedEntries++;
      const dayEntry = orphanScanCursor.root.readSync();
      if (!dayEntry) {
        closeOrphanScanCursor();
        exhausted = true;
        break;
      }
      if (!dayEntry.isDirectory()) continue;
      orphanScanCursor.pendingDayName = dayEntry.name;
      continue;
    }

    scannedEntries++;
    const fileEntry = orphanScanCursor.day.readSync();
    if (!fileEntry) {
      try {
        orphanScanCursor.day.closeSync();
      } catch {}
      orphanScanCursor.day = null;
      orphanScanCursor.dayName = null;
      continue;
    }
    if (!fileEntry.isFile() || !fileEntry.name.endsWith(".json")) continue;
    candidates.push(path.posix.join(orphanScanCursor.dayName!, fileEntry.name));
  }
  return { candidates, exhausted, scannedEntries };
}

export function cleanupOrphanCallLogFiles(
  baseDir: string | null = getCallLogsDir(),
  options: { maxCandidates?: number; maxScanEntries?: number; minAgeMs?: number } = {}
) {
  if (!baseDir || !fs.existsSync(baseDir)) return 0;

  const maxCandidates = options.maxCandidates ?? Number.POSITIVE_INFINITY;
  const maxScanEntries = options.maxScanEntries ?? Number.POSITIVE_INFINITY;
  const minAgeMs = options.minAgeMs ?? 0;
  if (maxCandidates <= 0 || maxScanEntries <= 0) return 0;

  try {
    let deleted = 0;
    let remainingCandidates = maxCandidates;
    let remainingScanEntries = maxScanEntries;
    while (remainingCandidates > 0 && remainingScanEntries > 0) {
      const { candidates, exhausted, scannedEntries } = readOrphanCandidates(
        baseDir,
        Math.min(remainingCandidates, DELETE_ID_CHUNK_SIZE),
        remainingScanEntries
      );
      remainingCandidates -= candidates.length;
      remainingScanEntries -= scannedEntries;
      const oldEnough = candidates.filter((relativePath) => {
        if (minAgeMs <= 0) return true;
        try {
          return Date.now() - fs.statSync(path.join(baseDir, relativePath)).mtimeMs >= minAgeMs;
        } catch {
          return false;
        }
      });
      const referenced = findReferencedArtifacts(oldEnough);
      for (const relativePath of oldEnough) {
        if (!referenced.has(relativePath) && deleteCallArtifact(relativePath, baseDir)) deleted++;
      }
      if (exhausted || scannedEntries === 0) break;
    }
    return deleted;
  } catch (error) {
    closeOrphanScanCursor();
    console.error("[callLogs] Failed to prune orphan request artifacts:", (error as Error).message);
    return 0;
  }
}

export function cleanupOverflowCallLogFiles(
  baseDir: string | null = getCallLogsDir(),
  maxEntries?: number,
  maxDeletes = Number.POSITIVE_INFINITY
) {
  if (!baseDir || !fs.existsSync(baseDir)) return 0;

  const limit = maxEntries ?? getCallLogMaxEntries();
  if (!Number.isInteger(limit) || limit < 1 || maxDeletes <= 0) return 0;

  try {
    let deleted = 0;
    while (deleted < maxDeletes) {
      const paths = selectOverflowArtifactPaths(
        limit,
        Math.min(DELETE_ID_CHUNK_SIZE, maxDeletes - deleted)
      );
      if (paths.length === 0) break;
      let progress = 0;
      for (const relativePath of paths) {
        if (takeOverflowArtifactSlot(relativePath, baseDir)) progress++;
      }
      deleted += progress;
      if (progress === 0) break;
    }
    return deleted;
  } catch (error) {
    console.error(
      "[callLogs] Failed to prune overflow request artifacts:",
      (error as Error).message
    );
    return 0;
  }
}

export function deleteCallLogsBefore(
  cutoff: string,
  maxDeletes = Number.POSITIVE_INFINITY
): DeleteResult {
  let deletedRows = 0;
  let deletedArtifacts = 0;
  while (deletedRows < maxDeletes) {
    const ids = selectCallLogIdsBefore(cutoff, Math.min(5000, maxDeletes - deletedRows));
    if (ids.length === 0) break;
    const result = deleteCallLogRowsByIds(ids);
    deletedRows += result.deletedRows;
    deletedArtifacts += result.deletedArtifacts;
    if (result.deletedRows === 0) break;
  }
  return { deletedRows, deletedArtifacts };
}

/**
 * Split-mode row cap (GitLab #328): the cap counts only rows that still carry
 * an artifact, and sheds overflow by downsizing the OLDEST artifact rows (file
 * deleted, row kept as metadata) — never by deleting rows. Metadata-only rows
 * cost ~1.3KB each and are bounded by the retention cutoff instead, so the
 * body window and the metadata window are decoupled: raising the row cap no
 * longer drags the bodies along with it, and the cap no longer silently
 * shortens the configured metadata retention.
 */
// Throttled signal for the one failure mode the split cannot remove: at very
// high traffic the artifact-bearing population itself can exceed the row cap
// (e.g. 113k seven-day bodies vs a 100k cap), and then the cap — not
// CALL_LOG_ARTIFACT_RETENTION_DAYS — starts trimming bodies. Without this line
// that shortening is invisible, which is exactly how the pre-split cap ate the
// 90-day retention down to 6 days unnoticed. Same throttle pattern as the
// low-disk warning in callLogArtifacts.ts.
const ARTIFACT_CAP_WARNING_THROTTLE_MS = 10 * 60_000;
let lastArtifactCapWarningAt = 0;

/** Test hook: clear the cap-warning throttle so a suite can assert the warning. */
export function resetCallLogCapWarningForTest(): void {
  lastArtifactCapWarningAt = 0;
}

function trimCallLogArtifactsToMaxRows(maxRows: number, maxDeletes: number): DeleteResult {
  let evictedRows = 0;
  let deletedArtifacts = 0;

  while (evictedRows < maxDeletes) {
    // fork-hook(#219 callLogFullKeys): the cap accounts only non-flagged artifact rows,
    // so flagged keys neither consume cap space nor get evicted by it.
    const artifactRows = countCallLogArtifactRowsForCap();
    if (artifactRows <= maxRows) break;

    const toEvict = Math.min(artifactRows - maxRows, 5000, maxDeletes - evictedRows);
    const ids = selectOldestCallLogArtifactIds(toEvict);
    if (ids.length === 0) break;
    const result = evictCallLogArtifactsByIds(ids);
    evictedRows += result.evictedRows;
    deletedArtifacts += result.deletedArtifacts;
    if (result.evictedRows === 0) break;
  }

  if (evictedRows > 0) {
    const now = Date.now();
    if (now - lastArtifactCapWarningAt > ARTIFACT_CAP_WARNING_THROTTLE_MS) {
      lastArtifactCapWarningAt = now;
      console.warn(
        `[callLogs] Row cap ${maxRows} reached by rows still carrying artifacts: ` +
          `downsized ${evictedRows} oldest artifact(s) to metadata-only. The body window is ` +
          `cap-bound, not only retention-bound — raise CALL_LOGS_TABLE_MAX_ROWS or lower ` +
          `CALL_LOG_ARTIFACT_RETENTION_DAYS if this keeps happening.`
      );
    }
  }

  // No rows are deleted in split mode; the eviction is reported through
  // deletedArtifacts so existing DeleteResult consumers keep compiling.
  return { deletedRows: 0, deletedArtifacts };
}

/** Delete the oldest call_logs rows over `maxRows`, at most `limit` of them. */
function trimOldestCallLogs(maxRows: number, limit: number): DeleteResult {
  const db = getDbInstance();
  // fork-hook(#219 callLogFullKeys): counts and evictions cover non-flagged rows only —
  // flagged keys neither consume cap space nor get evicted by it (same ruling as the
  // split-mode cap; upstream's v3.8.57 batch trim shares this helper, so the exclusion
  // must live here rather than only in the legacy loop).
  const exclusion = buildFullKeyExclusionSql();
  const { cnt } = db
    .prepare(`SELECT COUNT(*) AS cnt FROM call_logs WHERE 1=1${exclusion.sql}`)
    .get(...exclusion.params) as { cnt: number };
  if (cnt <= maxRows) return { deletedRows: 0, deletedArtifacts: 0 };

  const ids = db
    .prepare(`SELECT id FROM call_logs WHERE 1=1${exclusion.sql} ORDER BY timestamp ASC LIMIT ?`)
    .all(...exclusion.params, Math.min(cnt - maxRows, limit))
    .map((row) => String((row as { id: string }).id));
  return deleteCallLogRowsByIds(ids);
}

export function trimCallLogsToMaxRows(
  maxRows = getCallLogsTableMaxRows(),
  maxDeletes = Number.POSITIVE_INFINITY
) {
  if (!Number.isInteger(maxRows) || maxRows < 1 || maxDeletes <= 0) {
    return { deletedRows: 0, deletedArtifacts: 0 };
  }

  // CALL_LOG_ARTIFACT_RETENTION_DAYS=0 disables the metadata/body split:
  // exact legacy behavior — the cap counts every row and deletes the oldest
  // rows (bodies included) outright.
  // fork-hook(#212 callLogArtifactRetention): cap counts only rows that still carry artifacts.
  if (getCallLogArtifactRetentionDays() > 0) {
    return trimCallLogArtifactsToMaxRows(maxRows, maxDeletes);
  }

  let deletedRows = 0;
  let deletedArtifacts = 0;

  while (deletedRows < maxDeletes) {
    // fork-hook(#219 callLogFullKeys): the exclusion lives inside trimOldestCallLogs —
    // the batch trim (boot pass) shares this helper and must stay exclusion-aware too.
    const result = trimOldestCallLogs(maxRows, Math.min(5000, maxDeletes - deletedRows));
    deletedRows += result.deletedRows;
    deletedArtifacts += result.deletedArtifacts;
    if (result.deletedRows === 0) break;
  }

  return { deletedRows, deletedArtifacts };
}

/**
 * Remove the same rows as trimCallLogsToMaxRows(), one small batch per event-loop turn. The
 * boot retention pass uses this one: it runs while the server is answering requests.
 */
export async function trimCallLogsToMaxRowsInBatches(
  maxRows = getCallLogsTableMaxRows()
): Promise<DeleteResult> {
  const total: DeleteResult = { deletedRows: 0, deletedArtifacts: 0 };
  if (!Number.isInteger(maxRows) || maxRows < 1) return total;

  while (true) {
    const batch = trimOldestCallLogs(maxRows, DELETE_ID_CHUNK_SIZE);
    if (batch.deletedRows === 0) return total;
    total.deletedRows += batch.deletedRows;
    total.deletedArtifacts += batch.deletedArtifacts;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

let callLogRotatePaused = false;

export function isCallLogRotatePaused(): boolean {
  return callLogRotatePaused;
}

export function resetCallLogRotateFence(): void {
  callLogRotatePaused = false;
}

export function handleCallLogRotateError(error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  console.error("[callLogs] Failed to rotate request artifacts:", message);
  if (!isSqlitePagerCorruptError(error)) return;
  callLogRotatePaused = true;
  notePagerCorruption("call-log-rotate", error);
  console.error(
    "[callLogs] SQLITE_CORRUPT during rotation; pausing further rotate writes. Check /api/db/health."
  );
}

export function rotateCallLogs() {
  if (callLogRotatePaused) return;
  try {
    const logsDir = getCallLogsDir();
    if (!logsDir || !fs.existsSync(logsDir)) return;

    const retentionMs = resolveCallLogRetentionDays() * 24 * 60 * 60 * 1000;
    const cutoff = new Date(Date.now() - retentionMs).toISOString();

    // A process that died mid-write leaves its row 'pending'; once the insert-time
    // deadline passes, the write can no longer publish, so make it terminal 'missing'.
    expirePendingCallLogDetails(getDbInstance());
    deleteCallLogsBefore(cutoff, CALL_LOG_ROTATE_BATCH_SIZE);
    // Artifact-retention split (#328): bodies age out on their own clock while
    // the metadata rows live on until the retention cutoff above. Runs before
    // the row cap so the cap counts the already-downsized population.
    // fork-hook(#212 callLogArtifactRetention): split eviction pass inside rotateCallLogs.
    const artifactRetentionDays = getCallLogArtifactRetentionDays();
    // fork-hook(#219 callLogFullKeys): flagged rows skip the shared body clock …
    if (artifactRetentionDays > 0) {
      const artifactCutoff = new Date(
        Date.now() - artifactRetentionDays * 24 * 60 * 60 * 1000
      ).toISOString();
      evictCallLogArtifactsBefore(artifactCutoff, CALL_LOG_ROTATE_BATCH_SIZE, {
        onlyFullKeys: false,
      });
    }
    // fork-hook(#219 callLogFullKeys): … and age on the independent full-retention
    // clock instead. Runs in both split modes: with the split off it is still the
    // only mechanism honoring the flagged keys' own retention window.
    const fullRetentionDays = getCallLogFullRetentionDays();
    if (fullRetentionDays > 0) {
      const fullCutoff = new Date(
        Date.now() - fullRetentionDays * 24 * 60 * 60 * 1000
      ).toISOString();
      evictCallLogArtifactsBefore(fullCutoff, CALL_LOG_ROTATE_BATCH_SIZE, {
        onlyFullKeys: true,
      });
    }
    trimCallLogsToMaxRows(getCallLogsTableMaxRows(), CALL_LOG_ROTATE_BATCH_SIZE);
    cleanupOverflowCallLogFiles(logsDir, getCallLogMaxEntries(), CALL_LOG_ROTATE_BATCH_SIZE);
    cleanupCallLogArtifactsOverByteBudget(
      logsDir,
      getCallLogMaxTotalBytes(),
      CALL_LOG_ROTATE_BATCH_SIZE
    );
    cleanupOrphanCallLogFiles(logsDir, {
      maxCandidates: CALL_LOG_ROTATE_BATCH_SIZE,
      maxScanEntries: CALL_LOG_ROTATE_BATCH_SIZE,
      minAgeMs: CALL_LOG_ORPHAN_MIN_AGE_MS,
    });
  } catch (error) {
    handleCallLogRotateError(error);
  }
}

function runScheduledCallLogRotation() {
  if (callLogRotateInFlight) return;
  callLogRotateInFlight = true;
  setImmediate(() => {
    try {
      rotateCallLogs();
    } catch (error) {
      handleCallLogRotateError(error);
    } finally {
      callLogRotateInFlight = false;
    }
  });
}

export function scheduleCallLogRotation() {
  if (!getCallLogsDir()) return;
  const elapsed = Date.now() - lastCallLogRotationScheduledAt;
  if (elapsed >= CALL_LOG_ROTATE_THROTTLE_MS) {
    lastCallLogRotationScheduledAt = Date.now();
    runScheduledCallLogRotation();
    return;
  }
  if (callLogRotateScheduled) return;
  callLogRotateScheduled = true;
  lastCallLogRotationScheduledAt = Date.now();
  const timer = setTimeout(() => {
    callLogRotateScheduled = false;
    runScheduledCallLogRotation();
  }, CALL_LOG_ROTATE_THROTTLE_MS - elapsed);
  timer.unref?.();
}
