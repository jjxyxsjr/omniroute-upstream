import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Artifact-retention split (GitLab #328): rows past CALL_LOG_ARTIFACT_RETENTION_DAYS
// lose only their artifact file (row kept, detail_state "missing", artifact columns
// cleared) while the row-count cap counts only rows that still carry an artifact.
// CALL_LOG_ARTIFACT_RETENTION_DAYS=0 restores the legacy delete-rows behavior.

type CallLogRow = {
  cnt?: number;
  detail_state?: string | null;
  artifact_relpath?: string | null;
  artifact_size_bytes?: number | null;
  artifact_sha256?: string | null;
};

import { useDecollidedMigrationsDir } from "./helpers/decollidedMigrationsDir.ts";

useDecollidedMigrationsDir();
const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-calllogs-split-"));
process.env.DATA_DIR = TEST_DATA_DIR;
// Keep the retention-driven row deletion and the CALL_LOG_MAX_ENTRIES file cap out of
// the way; the tests below drive each mechanism through its own entry point.
process.env.CALL_LOG_RETENTION_DAYS = "3650";
process.env.CALL_LOGS_TABLE_MAX_ROWS = "100000";
process.env.CALL_LOG_MAX_ENTRIES = "1000000";
delete process.env.CALL_LOG_ARTIFACT_RETENTION_DAYS;

const core = await import("../../src/lib/db/core.ts");
const callLogRotation = await import("../../src/lib/usage/callLogRotation.ts");
const callLogArtifacts = await import("../../src/lib/usage/callLogArtifacts.ts");
const { getCallLogArtifactRetentionDays } = await import("../../src/lib/logEnv.ts");

function restoreEnv(name: string, original: string | undefined) {
  if (original === undefined) delete process.env[name];
  else process.env[name] = original;
}

async function resetStorage() {
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  fs.mkdirSync(TEST_DATA_DIR, { recursive: true });
}

function insertCallLog(row: Record<string, unknown>) {
  const db = core.getDbInstance();
  db.prepare(
    `
    INSERT INTO call_logs (
      id, timestamp, method, path, status, model, provider, account,
      detail_state, artifact_relpath, artifact_size_bytes, artifact_sha256
    )
    VALUES (
      @id, @timestamp, 'POST', '/v1/chat/completions', 200, 'openai/gpt-4.1', 'openai', 'Split Test',
      @detail_state, @artifact_relpath, @artifact_size_bytes, @artifact_sha256
    )
  `
  ).run({
    detail_state: "none",
    artifact_relpath: null,
    artifact_size_bytes: null,
    artifact_sha256: null,
    ...row,
  });
}

/** Inserts a row that references an artifact file AND writes that file to disk. */
function insertArtifactRow(id: string, timestamp: string, body = { payload: "body" }): string {
  const relPath = callLogArtifacts.buildArtifactRelativePath(timestamp, id);
  const absPath = path.join(TEST_DATA_DIR, "call_logs", relPath);
  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  fs.writeFileSync(absPath, JSON.stringify({ schemaVersion: 5, requestBody: body }));
  insertCallLog({
    id,
    timestamp,
    detail_state: "ready",
    artifact_relpath: relPath,
    artifact_size_bytes: 128,
    artifact_sha256: "deadbeef",
  });
  return relPath;
}

function insertMetadataRow(id: string, timestamp: string) {
  insertCallLog({ id, timestamp, detail_state: "missing" });
}

function artifactAbsPath(relPath: string): string {
  return path.join(TEST_DATA_DIR, "call_logs", relPath);
}

function rowById(id: string): CallLogRow {
  return core
    .getDbInstance()
    .prepare(
      "SELECT detail_state, artifact_relpath, artifact_size_bytes, artifact_sha256 FROM call_logs WHERE id = ?"
    )
    .get(id) as CallLogRow;
}

function countAll(): number {
  return (core.getDbInstance().prepare("SELECT COUNT(*) AS cnt FROM call_logs").get() as CallLogRow)
    .cnt!;
}

function countArtifactRows(): number {
  return (
    core
      .getDbInstance()
      .prepare("SELECT COUNT(*) AS cnt FROM call_logs WHERE artifact_relpath IS NOT NULL")
      .get() as CallLogRow
  ).cnt!;
}

function daysAgoIso(days: number, base = Date.now()): string {
  return new Date(base - days * 24 * 60 * 60 * 1000).toISOString();
}

test.beforeEach(async () => {
  await resetStorage();
});

test.after(() => {
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

test("getCallLogArtifactRetentionDays: default 7, 0/negative disables, invalid falls back", () => {
  const original = process.env.CALL_LOG_ARTIFACT_RETENTION_DAYS;
  try {
    delete process.env.CALL_LOG_ARTIFACT_RETENTION_DAYS;
    assert.equal(getCallLogArtifactRetentionDays(), 7);
    process.env.CALL_LOG_ARTIFACT_RETENTION_DAYS = "";
    assert.equal(getCallLogArtifactRetentionDays(), 7);
    process.env.CALL_LOG_ARTIFACT_RETENTION_DAYS = "14";
    assert.equal(getCallLogArtifactRetentionDays(), 14);
    process.env.CALL_LOG_ARTIFACT_RETENTION_DAYS = " 9 ";
    assert.equal(getCallLogArtifactRetentionDays(), 9);
    process.env.CALL_LOG_ARTIFACT_RETENTION_DAYS = "0";
    assert.equal(getCallLogArtifactRetentionDays(), 0, "explicit 0 disables the split");
    process.env.CALL_LOG_ARTIFACT_RETENTION_DAYS = "-3";
    assert.equal(getCallLogArtifactRetentionDays(), 0, "negative also disables the split");
    process.env.CALL_LOG_ARTIFACT_RETENTION_DAYS = "abc";
    assert.equal(getCallLogArtifactRetentionDays(), 7, "garbage falls back to the default");
  } finally {
    restoreEnv("CALL_LOG_ARTIFACT_RETENTION_DAYS", original);
  }
});

test("evictCallLogArtifactsBefore keeps the row, drops only the artifact, only past the cutoff", () => {
  const oldRelPath = insertArtifactRow("split-old", "2026-03-10T00:00:00.000Z");
  const freshRelPath = insertArtifactRow("split-fresh", "2026-04-01T00:00:00.000Z");

  const result = callLogRotation.evictCallLogArtifactsBefore("2026-03-20T00:00:00.000Z");

  assert.deepEqual(result, { evictedRows: 1, deletedArtifacts: 1 });

  // The old row SURVIVES as metadata: file gone, state missing, artifact columns cleared.
  const oldRow = rowById("split-old");
  assert.equal(oldRow.detail_state, "missing");
  assert.equal(oldRow.artifact_relpath, null);
  assert.equal(oldRow.artifact_size_bytes, null);
  assert.equal(oldRow.artifact_sha256, null);
  assert.equal(fs.existsSync(artifactAbsPath(oldRelPath)), false);

  // The fresh row (past-cutoff filter) is untouched.
  const freshRow = rowById("split-fresh");
  assert.equal(freshRow.detail_state, "ready");
  assert.equal(freshRow.artifact_relpath, freshRelPath);
  assert.equal(freshRow.artifact_size_bytes, 128);
  assert.equal(freshRow.artifact_sha256, "deadbeef");
  assert.equal(fs.existsSync(artifactAbsPath(freshRelPath)), true);

  // Total row count unchanged: eviction never deletes rows.
  assert.equal(countAll(), 2);
  assert.equal(countArtifactRows(), 1);
});

test("evictCallLogArtifactsBefore frees a row whose artifact file is already gone", () => {
  // Crash-window shape: the row still points at a file that no longer exists
  // (same state the overflow cleaner can leave behind). The pass must clear the
  // reference instead of stalling on it.
  insertCallLog({
    id: "dangling-ref",
    timestamp: "2026-03-10T00:00:00.000Z",
    detail_state: "ready",
    artifact_relpath: "2026-03-10/2026-03-10T00-00-00.000Z_dangling-ref.json",
    artifact_size_bytes: 128,
    artifact_sha256: "deadbeef",
  });

  const result = callLogRotation.evictCallLogArtifactsBefore("2026-03-20T00:00:00.000Z");

  assert.deepEqual(result, { evictedRows: 1, deletedArtifacts: 0 });
  const row = rowById("dangling-ref");
  assert.equal(row.detail_state, "missing");
  assert.equal(row.artifact_relpath, null);
});

test("rotateCallLogs splits bodies off rows past the artifact retention and keeps fresh ones", () => {
  process.env.CALL_LOG_ARTIFACT_RETENTION_DAYS = "7";
  try {
    const staleRelPath = insertArtifactRow("rotate-stale", daysAgoIso(8));
    const freshRelPath = insertArtifactRow("rotate-fresh", daysAgoIso(1));

    callLogRotation.rotateCallLogs();

    const staleRow = rowById("rotate-stale");
    assert.equal(staleRow.detail_state, "missing");
    assert.equal(staleRow.artifact_relpath, null);
    assert.equal(fs.existsSync(artifactAbsPath(staleRelPath)), false);

    const freshRow = rowById("rotate-fresh");
    assert.equal(freshRow.detail_state, "ready");
    assert.equal(fs.existsSync(artifactAbsPath(freshRelPath)), true);

    assert.equal(countAll(), 2, "the split must not delete rows");
  } finally {
    delete process.env.CALL_LOG_ARTIFACT_RETENTION_DAYS;
  }
});

test("trimCallLogsToMaxRows (split on) counts only artifact rows and downsizes the oldest", () => {
  process.env.CALL_LOG_ARTIFACT_RETENTION_DAYS = "7";
  try {
    // 5 artifact-bearing rows + 3 metadata-only rows; cap the artifact population at 3.
    const artifactRows = ["cap-a1", "cap-a2", "cap-a3", "cap-a4", "cap-a5"];
    const relPaths = artifactRows.map((id, index) =>
      insertArtifactRow(
        id,
        new Date(Date.parse("2026-03-01T00:00:00.000Z") + index * 60_000).toISOString()
      )
    );
    insertMetadataRow("cap-m1", "2026-02-01T00:00:00.000Z");
    insertMetadataRow("cap-m2", "2026-02-02T00:00:00.000Z");
    insertMetadataRow("cap-m3", "2026-02-03T00:00:00.000Z");

    const result = callLogRotation.trimCallLogsToMaxRows(3);

    // The two OLDEST artifact rows (a1, a2) are downsized; the metadata rows and
    // every row survive. No row deletion, exactly two artifact files removed.
    assert.equal(result.deletedRows, 0);
    assert.equal(result.deletedArtifacts, 2);
    assert.equal(countAll(), 8, "metadata rows and evicted rows must all survive");
    assert.equal(countArtifactRows(), 3);

    for (const [index, id] of artifactRows.entries()) {
      const row = rowById(id);
      if (index < 2) {
        assert.equal(row.detail_state, "missing", `${id} must be downsized`);
        assert.equal(row.artifact_relpath, null);
        assert.equal(fs.existsSync(artifactAbsPath(relPaths[index])), false);
      } else {
        assert.equal(row.detail_state, "ready", `${id} must keep its artifact`);
        assert.equal(fs.existsSync(artifactAbsPath(relPaths[index])), true);
      }
    }
    for (const id of ["cap-m1", "cap-m2", "cap-m3"]) {
      assert.ok(rowById(id), `metadata row ${id} must never be deleted by the cap`);
    }
  } finally {
    delete process.env.CALL_LOG_ARTIFACT_RETENTION_DAYS;
  }
});

test("trimCallLogsToMaxRows (split on) is a no-op when only metadata rows exceed the cap", () => {
  process.env.CALL_LOG_ARTIFACT_RETENTION_DAYS = "7";
  try {
    insertArtifactRow("within-cap", "2026-03-01T00:00:00.000Z");
    insertMetadataRow("meta-1", "2026-02-01T00:00:00.000Z");
    insertMetadataRow("meta-2", "2026-02-02T00:00:00.000Z");
    insertMetadataRow("meta-3", "2026-02-03T00:00:00.000Z");

    // Total rows (4) exceed the cap (2) but the artifact population (1) does not:
    // the cap must NOT start deleting metadata rows.
    const result = callLogRotation.trimCallLogsToMaxRows(2);

    assert.deepEqual(result, { deletedRows: 0, deletedArtifacts: 0 });
    assert.equal(countAll(), 4);
    assert.equal(countArtifactRows(), 1);
    assert.equal(rowById("within-cap").detail_state, "ready");
  } finally {
    delete process.env.CALL_LOG_ARTIFACT_RETENTION_DAYS;
  }
});

test("deleteCallLogsBefore (split on) still deletes the rows themselves past the retention cutoff", () => {
  process.env.CALL_LOG_ARTIFACT_RETENTION_DAYS = "7";
  try {
    // One row already downsized (metadata-only), one still carrying its artifact:
    // both are past the dashboard retention cutoff and must be deleted WHOLE.
    insertMetadataRow("retention-old-meta", "2026-03-05T00:00:00.000Z");
    const oldRelPath = insertArtifactRow("retention-old-artifact", "2026-03-06T00:00:00.000Z");
    insertArtifactRow("retention-fresh", "2026-04-01T00:00:00.000Z");

    const result = callLogRotation.deleteCallLogsBefore("2026-03-20T00:00:00.000Z");

    assert.equal(result.deletedRows, 2);
    assert.equal(result.deletedArtifacts, 1);
    assert.equal(rowById("retention-old-meta"), undefined);
    assert.equal(rowById("retention-old-artifact"), undefined);
    assert.equal(fs.existsSync(artifactAbsPath(oldRelPath)), false);
    assert.ok(rowById("retention-fresh"));
    assert.equal(countAll(), 1);
  } finally {
    delete process.env.CALL_LOG_ARTIFACT_RETENTION_DAYS;
  }
});

test("split off (CALL_LOG_ARTIFACT_RETENTION_DAYS=0): trim deletes the oldest rows and rotate never evicts artifacts", () => {
  process.env.CALL_LOG_ARTIFACT_RETENTION_DAYS = "0";
  try {
    assert.equal(getCallLogArtifactRetentionDays(), 0);

    // Legacy trim: the cap counts EVERY row and deletes the oldest ones outright.
    const relPaths = ["legacy-a1", "legacy-a2", "legacy-a3", "legacy-a4"].map((id, index) =>
      insertArtifactRow(
        id,
        new Date(Date.parse("2026-03-01T00:00:00.000Z") + index * 60_000).toISOString()
      )
    );

    const result = callLogRotation.trimCallLogsToMaxRows(2);

    assert.equal(result.deletedRows, 2);
    assert.equal(result.deletedArtifacts, 2);
    assert.equal(countAll(), 2, "legacy trim deletes rows");
    assert.equal(rowById("legacy-a1"), undefined);
    assert.equal(rowById("legacy-a2"), undefined);
    assert.equal(fs.existsSync(artifactAbsPath(relPaths[0])), false);
    assert.equal(fs.existsSync(artifactAbsPath(relPaths[1])), false);
    assert.equal(rowById("legacy-a3").detail_state, "ready");
    assert.equal(fs.existsSync(artifactAbsPath(relPaths[2])), true);
    assert.equal(rowById("legacy-a4").detail_state, "ready");

    // Legacy rotate: an old row keeps its body (no eviction pass runs).
    insertArtifactRow("legacy-old", "2020-01-01T00:00:00.000Z");
    callLogRotation.rotateCallLogs();
    const legacyRow = rowById("legacy-old");
    assert.equal(legacyRow.detail_state, "ready");
    assert.ok(legacyRow.artifact_relpath);
    assert.equal(fs.existsSync(artifactAbsPath(legacyRow.artifact_relpath!)), true);
  } finally {
    restoreEnv("CALL_LOG_ARTIFACT_RETENTION_DAYS", undefined);
  }
});

test("orphan cleanup leaves the 5-minute grace window and evicted rows alone", () => {
  process.env.CALL_LOG_ARTIFACT_RETENTION_DAYS = "7";
  try {
    // An old row gets downsized by the split; a fresh row keeps its artifact;
    // an unreferenced brand-new file sits inside the 5-minute grace window.
    const staleRelPath = insertArtifactRow("orphan-stale", "2026-03-10T00:00:00.000Z");
    const keptRelPath = insertArtifactRow("orphan-referenced", "2026-04-01T00:00:00.000Z");
    const youngOrphanDir = path.join(TEST_DATA_DIR, "call_logs", "2026-04-02");
    fs.mkdirSync(youngOrphanDir, { recursive: true });
    const youngOrphan = path.join(youngOrphanDir, "young-orphan.json");
    fs.writeFileSync(youngOrphan, "{}");

    callLogRotation.evictCallLogArtifactsBefore("2026-03-20T00:00:00.000Z");
    assert.equal(fs.existsSync(artifactAbsPath(staleRelPath)), false);
    assert.equal(rowById("orphan-stale").artifact_relpath, null);

    callLogRotation.cleanupOrphanCallLogFiles(undefined, {
      maxCandidates: 100,
      maxScanEntries: 100,
      minAgeMs: 5 * 60_000,
    });

    assert.equal(
      fs.existsSync(artifactAbsPath(keptRelPath)),
      true,
      "referenced artifact within its retention must survive"
    );
    assert.equal(
      fs.existsSync(youngOrphan),
      true,
      "a file younger than the grace window must not be swept as an orphan"
    );

    // With no grace, the same unreferenced file is collected as an orphan.
    callLogRotation.cleanupOrphanCallLogFiles(undefined, {
      maxCandidates: 100,
      maxScanEntries: 100,
    });
    assert.equal(fs.existsSync(youngOrphan), false);
    assert.equal(
      fs.existsSync(artifactAbsPath(keptRelPath)),
      true,
      "the referenced artifact still survives the ungraced sweep"
    );

    // The downsized row keeps existing (metadata-only) and no longer references any
    // file, so neither the orphan sweep nor the overflow cleaner revisits it.
    assert.ok(rowById("orphan-stale"), "the evicted row must survive the orphan sweep");
    const overflowPaths = core
      .getDbInstance()
      .prepare(
        "SELECT artifact_relpath FROM call_logs WHERE artifact_relpath IS NOT NULL ORDER BY timestamp DESC"
      )
      .all() as Array<{ artifact_relpath: string }>;
    assert.deepEqual(
      overflowPaths.map((row) => row.artifact_relpath),
      [keptRelPath],
      "the overflow cleaner must only see rows that still carry an artifact"
    );
  } finally {
    delete process.env.CALL_LOG_ARTIFACT_RETENTION_DAYS;
  }
});

test("rotateCallLogs evicts at most 100 artifacts per pass (rotation batch cap)", () => {
  process.env.CALL_LOG_ARTIFACT_RETENTION_DAYS = "7";
  try {
    for (let i = 0; i < 150; i++) {
      insertArtifactRow(
        `batch-${String(i).padStart(3, "0")}`,
        new Date(Date.parse("2026-03-01T00:00:00.000Z") + i * 60_000).toISOString()
      );
    }

    callLogRotation.rotateCallLogs();

    // One pass evicts the 100 OLDEST rows' artifacts (CALL_LOG_ROTATE_BATCH_SIZE);
    // the remaining 50 keep theirs, and no row is deleted.
    assert.equal(countAll(), 150, "the batch cap must not delete rows");
    assert.equal(countArtifactRows(), 50);
    assert.equal(rowById("batch-000").detail_state, "missing", "the oldest rows are evicted first");
    assert.equal(rowById("batch-149").detail_state, "ready");
    assert.equal(
      rowById("batch-099").detail_state,
      "missing",
      "exactly the first 100 rows fall inside the batch"
    );
    assert.equal(rowById("batch-100").detail_state, "ready");
  } finally {
    delete process.env.CALL_LOG_ARTIFACT_RETENTION_DAYS;
  }
});

test("evictCallLogArtifactsBefore chunks >999-row backlogs without 'too many SQL variables' (#5217 family)", () => {
  process.env.CALL_LOG_ARTIFACT_RETENTION_DAYS = "7";
  try {
    const total = 1500;
    const relPaths: string[] = [];
    const insertMany = core.getDbInstance().transaction(() => {
      for (let i = 0; i < total; i++) {
        relPaths.push(
          insertArtifactRow(
            `chunk-${String(i).padStart(5, "0")}`,
            new Date(Date.parse("2026-03-01T00:00:00.000Z") + i * 1000).toISOString()
          )
        );
      }
    });
    insertMany();

    let result: { evictedRows: number; deletedArtifacts: number } | undefined;
    assert.doesNotThrow(() => {
      result = callLogRotation.evictCallLogArtifactsBefore("2030-01-01T00:00:00.000Z");
    });

    assert.equal(result!.evictedRows, total, "every artifact row must be evicted (chunked)");
    assert.equal(result!.deletedArtifacts, total);
    assert.equal(countAll(), total, "eviction keeps the rows");
    assert.equal(countArtifactRows(), 0);
    assert.equal(rowById("chunk-00000").detail_state, "missing");
    assert.equal(fs.existsSync(artifactAbsPath(relPaths[total - 1])), false);
  } finally {
    delete process.env.CALL_LOG_ARTIFACT_RETENTION_DAYS;
  }
});

test("a cap-binding trim warns (throttled); a no-op trim stays silent", () => {
  process.env.CALL_LOG_ARTIFACT_RETENTION_DAYS = "7";
  callLogRotation.resetCallLogCapWarningForTest();
  const originalConsoleWarn = console.warn;
  const warnings: string[] = [];
  console.warn = (...args: unknown[]) => {
    warnings.push(args.join(" "));
  };
  try {
    // Cap binds: 4 artifact rows against a cap of 2 → eviction + one warning.
    insertArtifactRow("warn-a1", "2026-03-01T00:00:00.000Z");
    insertArtifactRow("warn-a2", "2026-03-02T00:00:00.000Z");
    insertArtifactRow("warn-a3", "2026-03-03T00:00:00.000Z");
    insertArtifactRow("warn-a4", "2026-03-04T00:00:00.000Z");

    callLogRotation.trimCallLogsToMaxRows(2);

    assert.equal(
      warnings.some((line) => /Row cap 2 reached by rows still carrying artifacts/.test(line)),
      true,
      `a cap-binding trim must warn (got: ${JSON.stringify(warnings)})`
    );

    // No-op trim (artifact population under the cap): must not add a warning.
    const before = warnings.length;
    callLogRotation.trimCallLogsToMaxRows(2);
    assert.equal(warnings.length, before, "a trim that evicts nothing must stay silent");
    assert.equal(countArtifactRows(), 2);
    assert.equal(rowById("warn-a1").detail_state, "missing");
  } finally {
    console.warn = originalConsoleWarn;
    delete process.env.CALL_LOG_ARTIFACT_RETENTION_DAYS;
  }
});

test("the split's per-pass queries ride the existing partial indexes, not full table scans", () => {
  insertArtifactRow("indexed-a", "2026-03-01T00:00:00.000Z");
  insertMetadataRow("indexed-m", "2026-03-02T00:00:00.000Z");

  const planFor = (sql: string): string => {
    const plan = core.getDbInstance().prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as Array<{
      detail: string;
    }>;
    return plan.map((step) => step.detail).join(" | ");
  };

  // The per-pass COUNT (split-mode row cap) must scan the covering artifact index,
  // never the whole table with its metadata tail.
  const countPlan = planFor("SELECT COUNT(*) FROM call_logs WHERE artifact_relpath IS NOT NULL");
  assert.match(countPlan, /idx_cl_artifact_relpath/, `count plan: ${countPlan}`);

  // The oldest-first eviction/trim page and the newest-first overflow page are the
  // same shape the shipped partial indexes were built for (209 and 20261115151606).
  const oldestPlan = planFor(
    "SELECT id FROM call_logs WHERE artifact_relpath IS NOT NULL ORDER BY timestamp ASC, id ASC LIMIT 100"
  );
  assert.match(
    oldestPlan,
    /idx_cl_artifact/,
    `oldest-first page must use an artifact partial index (got: ${oldestPlan})`
  );
  const newestPlan = planFor(
    "SELECT artifact_relpath FROM call_logs WHERE artifact_relpath IS NOT NULL ORDER BY timestamp DESC, id DESC LIMIT 100 OFFSET 5"
  );
  assert.match(
    newestPlan,
    /idx_cl_artifact/,
    `newest-first overflow page must use an artifact partial index (got: ${newestPlan})`
  );

  assert.equal(countArtifactRows(), 1);
});
