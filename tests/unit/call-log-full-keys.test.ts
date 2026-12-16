import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  isPipelineSizeLimitMarker,
  isSizeLimitOmissionMarker,
} from "../../src/shared/constants/callLogSizeLimitMarkers.ts";

// Key-scoped full collection (#219, GitLab #338): OMNIROUTE_CALL_LOG_FULL_KEYS
//  - resolves exact names and `prefix-*` rules (empty list = byte-identical behavior);
//  - raises the capture string/body budgets (logTruncation) for flagged keys only;
//  - raises the artifact ladder budget to 16MB for flagged keys (write path);
//  - makes flagged rows invisible to the 7-day body eviction, the row cap and the
//    file-count cap, while their own retention pass ages bodies on the
//    OMNIROUTE_CALL_LOG_FULL_RETENTION_DAYS clock (default 90).

type CallLogRow = {
  cnt?: number;
  detail_state?: string | null;
  artifact_relpath?: string | null;
  artifact_size_bytes?: string | number | null;
  api_key_name?: string | null;
};

import { useDecollidedMigrationsDir } from "./helpers/decollidedMigrationsDir.ts";

useDecollidedMigrationsDir();
const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-calllogs-fullkeys-"));
process.env.DATA_DIR = TEST_DATA_DIR;
// Keep every OTHER mechanism out of the way; each test drives its own entry point.
process.env.CALL_LOG_RETENTION_DAYS = "3650";
process.env.CALL_LOGS_TABLE_MAX_ROWS = "100000";
process.env.CALL_LOG_MAX_ENTRIES = "1000000";
delete process.env.CALL_LOG_ARTIFACT_RETENTION_DAYS;

const core = await import("../../src/lib/db/core.ts");
const callLogRotation = await import("../../src/lib/usage/callLogRotation.ts");
const callLogArtifacts = await import("../../src/lib/usage/callLogArtifacts.ts");
const boundedQueries = await import("../../src/lib/usage/callLogsBoundedQueries.ts");
const fullKeys = await import("../../src/lib/usage/callLogFullKeys.ts");
const logTruncation = await import("../../open-sse/handlers/chatCore/logTruncation.ts");

function restoreEnv(name: string, original: string | undefined) {
  if (original === undefined) delete process.env[name];
  else process.env[name] = original;
}

function setFullKeysEnv(value: string | undefined) {
  if (value === undefined) delete process.env.OMNIROUTE_CALL_LOG_FULL_KEYS;
  else process.env.OMNIROUTE_CALL_LOG_FULL_KEYS = value;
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
      id, timestamp, method, path, status, model, provider, account, api_key_name,
      detail_state, artifact_relpath, artifact_size_bytes, artifact_sha256
    )
    VALUES (
      @id, @timestamp, 'POST', '/v1/chat/completions', 200, 'openai/gpt-4.1', 'openai',
      'FullKeys Test', @api_key_name,
      @detail_state, @artifact_relpath, @artifact_size_bytes, @artifact_sha256
    )
  `
  ).run({
    api_key_name: null,
    detail_state: "none",
    artifact_relpath: null,
    artifact_size_bytes: null,
    artifact_sha256: null,
    ...row,
  });
}

/** Inserts a row that references an artifact file AND writes that file to disk. */
function insertArtifactRow(
  id: string,
  timestamp: string,
  apiKeyName: string | null,
  body = { payload: "body" }
): string {
  const relPath = callLogArtifacts.buildArtifactRelativePath(timestamp, id);
  const absPath = path.join(TEST_DATA_DIR, "call_logs", relPath);
  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  fs.writeFileSync(absPath, JSON.stringify({ schemaVersion: 5, requestBody: body }));
  insertCallLog({
    id,
    timestamp,
    api_key_name: apiKeyName,
    detail_state: "ready",
    artifact_relpath: relPath,
    artifact_size_bytes: 128,
    artifact_sha256: "deadbeef",
  });
  return relPath;
}

function insertMetadataRow(id: string, timestamp: string, apiKeyName: string | null) {
  insertCallLog({ id, timestamp, api_key_name: apiKeyName, detail_state: "missing" });
}

function artifactAbsPath(relPath: string): string {
  return path.join(TEST_DATA_DIR, "call_logs", relPath);
}

function rowById(id: string): CallLogRow {
  return core
    .getDbInstance()
    .prepare("SELECT detail_state, artifact_relpath, api_key_name FROM call_logs WHERE id = ?")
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
  setFullKeysEnv(undefined);
  await resetStorage();
});

test.after(() => {
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

// ── rule resolution ──────────────────────────────────────────────────────────

test("rule resolution: empty/unset list, exact names, prefix rules, caching", () => {
  const original = process.env.OMNIROUTE_CALL_LOG_FULL_KEYS;
  try {
    setFullKeysEnv(undefined);
    assert.deepEqual(fullKeys.getCallLogFullKeyRules(), { exact: [], prefixes: [] });
    assert.equal(fullKeys.isCallLogFullKeyName("app-ontology-engine"), false);
    assert.equal(fullKeys.isCallLogFullKeyName(null), false);
    assert.equal(fullKeys.isCallLogFullKeyName(undefined), false);

    setFullKeysEnv("app-ontology-engine, app-*, other-key");
    assert.deepEqual(fullKeys.getCallLogFullKeyRules(), {
      exact: ["app-ontology-engine", "other-key"],
      prefixes: ["app-"],
    });
    assert.equal(fullKeys.isCallLogFullKeyName("app-ontology-engine"), true);
    assert.equal(fullKeys.isCallLogFullKeyName("app-voice-minutes"), true, "prefix hit");
    assert.equal(fullKeys.isCallLogFullKeyName("appdify"), false, "prefix must respect the dash");
    assert.equal(fullKeys.isCallLogFullKeyName("other-key"), true);
    assert.equal(fullKeys.isCallLogFullKeyName("someone-else"), false);

    setFullKeysEnv("");
    assert.deepEqual(fullKeys.getCallLogFullKeyRules(), { exact: [], prefixes: [] });
    assert.equal(fullKeys.isCallLogFullKeyName("app-ontology-engine"), false);

    setFullKeysEnv("*,");
    assert.deepEqual(
      fullKeys.getCallLogFullKeyRules(),
      { exact: [], prefixes: [] },
      "a bare * matches nothing (explicit names/prefixes only)"
    );
  } finally {
    restoreEnv("OMNIROUTE_CALL_LOG_FULL_KEYS", original);
  }
});

test("full retention days: default 90, 0 disables, invalid falls back to the default", () => {
  const original = process.env.OMNIROUTE_CALL_LOG_FULL_RETENTION_DAYS;
  try {
    delete process.env.OMNIROUTE_CALL_LOG_FULL_RETENTION_DAYS;
    assert.equal(fullKeys.getCallLogFullRetentionDays(), 90);
    process.env.OMNIROUTE_CALL_LOG_FULL_RETENTION_DAYS = "30";
    assert.equal(fullKeys.getCallLogFullRetentionDays(), 30);
    process.env.OMNIROUTE_CALL_LOG_FULL_RETENTION_DAYS = "0";
    assert.equal(fullKeys.getCallLogFullRetentionDays(), 0);
    process.env.OMNIROUTE_CALL_LOG_FULL_RETENTION_DAYS = "-4";
    assert.equal(fullKeys.getCallLogFullRetentionDays(), 0);
    process.env.OMNIROUTE_CALL_LOG_FULL_RETENTION_DAYS = "junk";
    assert.equal(fullKeys.getCallLogFullRetentionDays(), 90);
  } finally {
    restoreEnv("OMNIROUTE_CALL_LOG_FULL_RETENTION_DAYS", original);
  }
});

test("SQL fragments: empty rules emit nothing; LIKE patterns are escaped", () => {
  assert.equal(fullKeys.buildFullKeyOnlySql().sql, "");
  assert.equal(fullKeys.buildFullKeyExclusionSql().sql, "");

  const rules = fullKeys.getCallLogFullKeyRules({
    OMNIROUTE_CALL_LOG_FULL_KEYS: "alpha, beta-*",
  });
  const only = fullKeys.buildFullKeyOnlySql(rules);
  assert.match(only.sql, /api_key_name IS NOT NULL/);
  assert.match(only.sql, /IN \(\?\)/);
  assert.match(only.sql, /LIKE \? ESCAPE/);
  assert.deepEqual(only.params, ["alpha", "beta-%"]);

  const exclusion = fullKeys.buildFullKeyExclusionSql(rules);
  assert.match(exclusion.sql, /api_key_name IS NULL OR NOT/);
  assert.deepEqual(exclusion.params, ["alpha", "beta-%"]);

  const weird = fullKeys.getCallLogFullKeyRules({
    OMNIROUTE_CALL_LOG_FULL_KEYS: "odd_key*",
  });
  assert.deepEqual(
    fullKeys.buildFullKeyOnlySql(weird).params,
    ["odd\\_key%"],
    "% _ \\ escaped (prefix odd_key + %)"
  );
});

// ── capture budgets (logTruncation) ──────────────────────────────────────────

test("cloneBoundedChatLogPayload: default caps long strings; fullCapture keeps them whole", () => {
  const longText = "x".repeat(200_000);
  const defaultClone = logTruncation.cloneBoundedChatLogPayload({ text: longText }) as {
    text: string;
  };
  assert.match(defaultClone.text, /\[\.\.\.truncated \d+ chars\.\.\.\]/);
  assert.ok(defaultClone.text.length < 100_000, "default 64K char budget applies");

  const fullClone = logTruncation.cloneBoundedChatLogPayload({ text: longText }, 0, true) as {
    text: string;
  };
  assert.equal(fullClone.text, longText, "flagged capture keeps the string whole");
  assert.equal(fullClone.text.includes("truncated"), false);
});

test("cloneBoundedChatLogPayload: default marker shape stays; flagged path is marker-free", () => {
  const originalLimit = process.env.CHAT_LOG_TEXT_LIMIT;
  try {
    delete process.env.CHAT_LOG_TEXT_LIMIT;
    const truncated = logTruncation.truncateChatLogText("y".repeat(150_000));
    assert.match(truncated, /\[\.\.\.truncated \d+ chars\.\.\.\]/);

    // A string under the default budget passes through untouched on both paths.
    const small = "keep me";
    assert.equal(logTruncation.cloneBoundedChatLogPayload(small), small);
    assert.equal(logTruncation.cloneBoundedChatLogPayload(small, 0, true), small);
  } finally {
    restoreEnv("CHAT_LOG_TEXT_LIMIT", originalLimit);
  }
});

test("truncateForLog: default summarizes a >1MB body; fullCapture keeps it until 16MB", () => {
  const big = { model: "m", messages: [{ role: "user", content: "z".repeat(1_200_000) }] };
  const defaultOut = logTruncation.truncateForLog(structuredClone(big));
  assert.equal(defaultOut?._truncated, true, "default 1MB body budget summarizes");

  const fullOut = logTruncation.truncateForLog(structuredClone(big), true);
  assert.equal(fullOut?._truncated, undefined, "flagged budget (16MB) keeps the body");
  assert.ok(Array.isArray((fullOut as { messages?: unknown[] }).messages));
});

// ── artifact write budget ────────────────────────────────────────────────────

test("artifact ladder: flagged key gets the 16MB budget; unflagged keeps 512KB", () => {
  const base = {
    schemaVersion: 5 as const,
    summary: {
      id: "t",
      timestamp: new Date().toISOString(),
      method: "POST",
      path: "/v1/chat/completions",
      status: 200,
      model: "m",
      requestedModel: null,
      provider: "p",
      account: "a",
      connectionId: null,
      duration: 1,
      tokens: {
        in: 1,
        out: 1,
        cacheRead: null,
        cacheWrite: null,
        reasoning: null,
        compressed: null,
      },
      requestType: null,
      sourceFormat: null,
      targetFormat: null,
      apiKeyId: null,
      apiKeyName: "app-ontology-engine",
      comboName: null,
      comboStepId: null,
      comboExecutionKey: null,
    },
    requestBody: { messages: [{ role: "user", content: "x".repeat(600_000) }] },
    responseBody: null,
    error: null,
    pipeline: { clientRawRequest: { body: { note: "y".repeat(600_000) } } },
  };

  setFullKeysEnv("app-*");
  const flagged = callLogArtifacts.getArtifactMaxBytesForTest(
    structuredClone(base) as Parameters<typeof callLogArtifacts.getArtifactMaxBytesForTest>[0]
  );
  assert.equal(flagged, 16 * 1024 * 1024);

  setFullKeysEnv(undefined);
  const unflagged = callLogArtifacts.getArtifactMaxBytesForTest(
    structuredClone(base) as Parameters<typeof callLogArtifacts.getArtifactMaxBytesForTest>[0]
  );
  assert.equal(unflagged, 512 * 1024, "empty list keeps the upstream pipeline cap");
});

test("writeCallArtifact: a flagged-key artifact between 512KB and 16MB is stored whole", () => {
  setFullKeysEnv("app-*");
  try {
    const big = "q".repeat(700_000);
    const artifact = {
      schemaVersion: 5 as const,
      summary: {
        id: "full-1",
        timestamp: "2026-03-10T00:00:00.000Z",
        method: "POST",
        path: "/v1/chat/completions",
        status: 200,
        model: "m",
        requestedModel: null,
        provider: "p",
        account: "a",
        connectionId: null,
        duration: 1,
        tokens: {
          in: 1,
          out: 1,
          cacheRead: null,
          cacheWrite: null,
          reasoning: null,
          compressed: null,
        },
        requestType: null,
        sourceFormat: null,
        targetFormat: null,
        apiKeyId: null,
        apiKeyName: "app-big",
        comboName: null,
        comboStepId: null,
        comboExecutionKey: null,
      },
      requestBody: { text: big },
      responseBody: null,
      error: null,
      pipeline: { clientRawRequest: { body: { text: big } } },
    } as Parameters<typeof callLogArtifacts.writeCallArtifact>[0];

    const result = callLogArtifacts.writeCallArtifact(artifact, "2026-03-10/full-1.json");
    assert.ok(result);
    const raw = fs.readFileSync(artifactAbsPath("2026-03-10/full-1.json"), "utf8");
    assert.ok(raw.length > 700_000, "artifact exceeds 512KB");
    assert.equal(raw.includes("OMITTED_FOR_SIZE_LIMIT"), false, "no omission markers");
    assert.equal(raw.includes(big), true, "request text stored whole");

    // The same payload under a non-flagged key degrades through the ladder:
    const plain = structuredClone(artifact) as typeof artifact;
    plain.summary.id = "plain-1";
    plain.summary.apiKeyName = "someone-else";
    const plainResult = callLogArtifacts.writeCallArtifact(plain, "2026-03-10/plain-1.json");
    assert.ok(plainResult);
    const plainRaw = fs.readFileSync(artifactAbsPath("2026-03-10/plain-1.json"), "utf8");
    assert.ok(plainRaw.length <= 512 * 1024, "unflagged artifact stays under the pipeline cap");
    assert.equal(
      plainRaw.includes("[omitted:") || plainRaw.includes("_omniroute_truncated"),
      true,
      "checkable omission markers only"
    );
  } finally {
    setFullKeysEnv(undefined);
  }
});

// ── retention: 7-day eviction skips flagged rows; own clock evicts them ─────

test("7-day body eviction skips flagged rows and still evicts the rest", () => {
  setFullKeysEnv("app-*");
  try {
    const appRel = insertArtifactRow("fk-app-old", daysAgoIso(8), "app-ontology-engine");
    const humanRel = insertArtifactRow("fk-human-old", daysAgoIso(8), "刘壮力");
    const freshRel = insertArtifactRow("fk-app-fresh", daysAgoIso(1), "app-ontology-engine");

    callLogRotation.rotateCallLogs();

    assert.equal(rowById("fk-app-old").detail_state, "ready", "flagged row keeps its body");
    assert.equal(fs.existsSync(artifactAbsPath(appRel)), true);
    assert.equal(rowById("fk-human-old").detail_state, "missing", "non-flagged row is evicted");
    assert.equal(fs.existsSync(artifactAbsPath(humanRel)), false);
    assert.equal(rowById("fk-app-fresh").detail_state, "ready");
    assert.equal(fs.existsSync(artifactAbsPath(freshRel)), true);
  } finally {
    setFullKeysEnv(undefined);
  }
});

test("flagged bodies age out on their own retention clock", () => {
  process.env.OMNIROUTE_CALL_LOG_FULL_RETENTION_DAYS = "90";
  setFullKeysEnv("app-*");
  try {
    // 8 days old: far past the 7-day shared clock, far inside the 90-day flagged clock.
    const appRel = insertArtifactRow("fk-own-clock", daysAgoIso(8), "app-ontology-engine");
    callLogRotation.rotateCallLogs();
    assert.equal(rowById("fk-own-clock").detail_state, "ready");

    // Past the flagged clock (91 days): a second rotation evicts it, row kept.
    const ancientRel = insertArtifactRow("fk-ancient", daysAgoIso(91), "app-ontology-engine");
    callLogRotation.rotateCallLogs();
    assert.equal(rowById("fk-ancient").detail_state, "missing");
    assert.equal(fs.existsSync(artifactAbsPath(ancientRel)), false);
    assert.equal(rowById("fk-own-clock").detail_state, "ready", "inside the flagged window");
    assert.equal(fs.existsSync(artifactAbsPath(appRel)), true);
  } finally {
    delete process.env.OMNIROUTE_CALL_LOG_FULL_RETENTION_DAYS;
    setFullKeysEnv(undefined);
  }
});

test("retention days 0 disables the flagged pass (bodies age with rows only)", () => {
  process.env.OMNIROUTE_CALL_LOG_FULL_RETENTION_DAYS = "0";
  setFullKeysEnv("app-*");
  try {
    const appRel = insertArtifactRow("fk-disabled", daysAgoIso(365), "app-ontology-engine");
    callLogRotation.rotateCallLogs();
    assert.equal(rowById("fk-disabled").detail_state, "ready", "no flagged eviction pass ran");
    assert.equal(fs.existsSync(artifactAbsPath(appRel)), true);
  } finally {
    delete process.env.OMNIROUTE_CALL_LOG_FULL_RETENTION_DAYS;
    setFullKeysEnv(undefined);
  }
});

// ── row cap: flagged rows are invisible in both directions ──────────────────

test("row cap (split on): flagged rows neither count nor get downsized; others unchanged", () => {
  setFullKeysEnv("app-*");
  process.env.CALL_LOG_ARTIFACT_RETENTION_DAYS = "7";
  try {
    // 3 flagged artifact rows + 5 human artifact rows + 2 human metadata rows.
    const flaggedRels = ["cap-f1", "cap-f2", "cap-f3"].map((id, i) =>
      insertArtifactRow(
        id,
        new Date(Date.parse("2026-03-01T00:00:00.000Z") + i * 60_000).toISOString(),
        "app-ontology-engine"
      )
    );
    const humanRels = ["cap-h1", "cap-h2", "cap-h3", "cap-h4", "cap-h5"].map((id, i) =>
      insertArtifactRow(
        id,
        new Date(Date.parse("2026-03-02T00:00:00.000Z") + i * 60_000).toISOString(),
        "刘壮力"
      )
    );
    insertMetadataRow("cap-m1", "2026-02-01T00:00:00.000Z", "刘壮力");
    insertMetadataRow("cap-m2", "2026-02-02T00:00:00.000Z", "app-dify");

    // Cap 3: for-cap count = 8 artifact rows − 4 flagged rows = 4 (the app-dify
    // metadata row counts as a flagged slot — the documented ε) → 1 eviction
    // against the human population only.
    const result = callLogRotation.trimCallLogsToMaxRows(3);

    assert.equal(result.deletedRows, 0);
    assert.equal(result.deletedArtifacts, 1);
    for (const [i, rel] of flaggedRels.entries()) {
      assert.equal(
        rowById(`cap-f${i + 1}`).detail_state,
        "ready",
        `flagged row cap-f${i + 1} untouched`
      );
      assert.equal(fs.existsSync(artifactAbsPath(rel)), true);
    }
    assert.equal(rowById("cap-h1").detail_state, "missing", "oldest human artifact row downsized");
    assert.equal(fs.existsSync(artifactAbsPath(humanRels[0])), false);
    assert.equal(rowById("cap-h2").detail_state, "ready");
    assert.equal(countAll(), 10, "the split never deletes rows");

    // The flagged rows do not push others out: with the cap raised to 4 (= the
    // for-cap count) nothing evicts.
    const before = countArtifactRows();
    callLogRotation.trimCallLogsToMaxRows(4);
    assert.equal(countArtifactRows(), before);
    assert.equal(rowById("cap-h2").detail_state, "ready", "no further eviction");
  } finally {
    delete process.env.CALL_LOG_ARTIFACT_RETENTION_DAYS;
    setFullKeysEnv(undefined);
  }
});

test("row cap (legacy split-off): flagged rows neither count nor get deleted", () => {
  setFullKeysEnv("app-*");
  process.env.CALL_LOG_ARTIFACT_RETENTION_DAYS = "0";
  try {
    const flaggedRel = insertArtifactRow(
      "legacy-f1",
      "2026-03-01T00:00:00.000Z",
      "app-ontology-engine"
    );
    const humanRels = [
      insertArtifactRow("legacy-h1", "2026-03-02T00:00:00.000Z", "刘壮力"),
      insertArtifactRow("legacy-h2", "2026-03-03T00:00:00.000Z", "王佩"),
    ];

    // Cap 1: the legacy count excludes the flagged row (2 eligible > 1), so the
    // single oldest non-flagged row is deleted. If flagged rows counted, BOTH
    // human rows would be deleted.
    const result = callLogRotation.trimCallLogsToMaxRows(1);

    assert.equal(result.deletedRows, 1);
    assert.equal(rowById("legacy-f1").detail_state, "ready", "flagged row survives");
    assert.equal(fs.existsSync(artifactAbsPath(flaggedRel)), true);
    assert.equal(rowById("legacy-h1"), undefined);
    assert.equal(fs.existsSync(artifactAbsPath(humanRels[0])), false);
    assert.ok(rowById("legacy-h2"));
  } finally {
    delete process.env.CALL_LOG_ARTIFACT_RETENTION_DAYS;
    setFullKeysEnv(undefined);
  }
});

test("file-count cap: flagged rows are invisible to the overflow page", () => {
  setFullKeysEnv("app-*");
  try {
    const flaggedRel = insertArtifactRow(
      "overflow-f",
      "2026-03-01T00:00:00.000Z",
      "app-ontology-engine"
    );
    const humanRel = insertArtifactRow("overflow-h", "2026-03-02T00:00:00.000Z", "刘壮力");

    // Newest-first page with cap 1: skip the 1 newest (human). The flagged row
    // is the only overflow candidate and must be skipped by the exclusion.
    const paths = boundedQueries.selectOverflowArtifactPaths(1, 100);
    assert.deepEqual(paths, [], "the flagged row is not an overflow candidate");

    // Contrast: without the whitelist the same page selects the flagged file.
    setFullKeysEnv(undefined);
    assert.deepEqual(boundedQueries.selectOverflowArtifactPaths(1, 100), [flaggedRel]);
    assert.equal(fs.existsSync(artifactAbsPath(flaggedRel)), true);
    assert.ok(humanRel);
  } finally {
    setFullKeysEnv(undefined);
  }
});

// ── cap count helpers ────────────────────────────────────────────────────────

test("countCallLogArtifactRowsForCap: subtraction matches direct SQL with rules set", () => {
  setFullKeysEnv("app-*");
  try {
    insertArtifactRow("cnt-f1", "2026-03-01T00:00:00.000Z", "app-ontology-engine");
    insertArtifactRow("cnt-f2", "2026-03-02T00:00:00.000Z", "app-dify");
    insertArtifactRow("cnt-h1", "2026-03-03T00:00:00.000Z", "刘壮力");
    insertArtifactRow("cnt-h2", "2026-03-04T00:00:00.000Z", "王佩");
    insertMetadataRow("cnt-m1", "2026-03-05T00:00:00.000Z", "app-voice-minutes");

    assert.equal(boundedQueries.countCallLogFullKeyRows(), 3, "index-only flagged count");
    // 4 artifact rows − 3 flagged rows = 1. The metadata flagged row counts too
    // (documented ε: it over-subtracts one slot and self-corrects next pass).
    assert.equal(boundedQueries.countCallLogArtifactRowsForCap(), 1);

    setFullKeysEnv(undefined);
    assert.equal(boundedQueries.countCallLogArtifactRowsForCap(), 4, "empty list = plain count");
    assert.equal(boundedQueries.countCallLogFullKeyRows(), 0);
  } finally {
    setFullKeysEnv(undefined);
  }
});

test("flagged count query rides the api-key index when the schema provisions it", () => {
  setFullKeysEnv("app-*");
  try {
    // A fresh database has no such index (the migrations do not create it) —
    // provision it exactly the way the guard's log line says to.
    core.getDbInstance().prepare(fullKeys.CALL_LOG_FULL_KEY_COUNT_INDEX_DDL).run();
    const db = core.getDbInstance();
    const plan = db
      .prepare(
        `EXPLAIN QUERY PLAN SELECT COUNT(*) AS cnt FROM call_logs
         WHERE api_key_name IS NOT NULL AND (api_key_name LIKE ? ESCAPE '\\')`
      )
      .all("app-%") as Array<{ detail: string }>;
    const joined = plan.map((step) => step.detail).join(" | ");
    assert.match(joined, /idx_cl_apikey_ts/, `must ride the api-key index: ${joined}`);
    assert.doesNotMatch(
      joined,
      /SCAN call_logs(?!\s+USING)/,
      `must not sweep the table without an index: ${joined}`
    );
  } finally {
    setFullKeysEnv(undefined);
  }
});

// ── index guard: the count's index is not provisioned by any migration ──────

function hasApiKeyIndex(): boolean {
  const indexes = core.getDbInstance().prepare("PRAGMA index_list(call_logs)").all() as Array<{
    name: string;
  }>;
  return indexes.some((row) => row.name === fullKeys.CALL_LOG_FULL_KEY_COUNT_INDEX_NAME);
}

test("index guard: a missing index is reported once with the fix, and no DDL is run", async (t) => {
  // A list of its own, so the one-shot report is not masked by another test's.
  setFullKeysEnv("guard-missing-*");
  const errorLog = t.mock.method(console, "error", () => {});
  try {
    insertMetadataRow("guard-m1", "2026-03-01T00:00:00.000Z", "guard-missing-x");
    assert.equal(hasApiKeyIndex(), false, "fresh database: the migrations created no such index");

    assert.equal(boundedQueries.countCallLogFullKeyRows(), 1);
    assert.equal(boundedQueries.countCallLogFullKeyRows(), 1);

    assert.equal(errorLog.mock.callCount(), 1, "reported once per whitelist, not once per pass");
    const line = errorLog.mock.calls[0].arguments.map(String).join(" ");
    assert.match(line, /idx_cl_apikey_ts/);
    assert.match(line, /full table scan/, "states the consequence");
    assert.ok(
      line.includes(fullKeys.CALL_LOG_FULL_KEY_COUNT_INDEX_DDL),
      `carries the exact fix: ${line}`
    );
    assert.equal(hasApiKeyIndex(), false, "a read path never runs DDL");
  } finally {
    setFullKeysEnv(undefined);
  }
});

test("index guard: a provisioned index keeps the count silent", async (t) => {
  setFullKeysEnv("guard-present-*");
  const errorLog = t.mock.method(console, "error", () => {});
  try {
    core.getDbInstance().prepare(fullKeys.CALL_LOG_FULL_KEY_COUNT_INDEX_DDL).run();
    insertMetadataRow("guard-p1", "2026-03-01T00:00:00.000Z", "guard-present-x");

    assert.equal(boundedQueries.countCallLogFullKeyRows(), 1);
    assert.equal(errorLog.mock.callCount(), 0);
  } finally {
    setFullKeysEnv(undefined);
  }
});

test("index guard: an empty list has no count to protect and reports nothing", async (t) => {
  const errorLog = t.mock.method(console, "error", () => {});
  assert.equal(boundedQueries.countCallLogFullKeyRows(), 0);
  assert.equal(errorLog.mock.callCount(), 0);
});

// ── the 16MB boundary itself ─────────────────────────────────────────────────
// The 512KB..16MB range is covered above at ~1.5MB. These pin the two sides of
// the flagged budget: just inside is stored whole; past it the ordinary ladder
// runs and every dropped payload is an explicit, checkable marker.

const MB = 1024 * 1024;

type StoredArtifact = {
  requestBody: unknown;
  responseBody: { choices?: Array<{ message?: { content?: string } }> };
  pipeline: {
    error?: unknown;
    clientRawRequest?: { body?: { messages?: Array<{ content?: string }> } };
  };
};

function makeArtifact(
  id: string,
  apiKeyName: string,
  parts: { requestBody?: unknown; responseBody?: unknown; pipeline?: unknown }
): Parameters<typeof callLogArtifacts.writeCallArtifact>[0] {
  return {
    schemaVersion: 5,
    summary: {
      id,
      timestamp: "2026-03-10T00:00:00.000Z",
      method: "POST",
      path: "/v1/chat/completions",
      status: 200,
      model: "m",
      requestedModel: null,
      provider: "p",
      account: "a",
      connectionId: null,
      duration: 1,
      tokens: {
        in: 1,
        out: 1,
        cacheRead: null,
        cacheWrite: null,
        reasoning: null,
        compressed: null,
      },
      requestType: null,
      sourceFormat: null,
      targetFormat: null,
      apiKeyId: null,
      apiKeyName,
      comboName: null,
      comboStepId: null,
      comboExecutionKey: null,
    },
    requestBody: parts.requestBody ?? null,
    responseBody: parts.responseBody ?? null,
    error: null,
    pipeline: parts.pipeline ?? null,
  } as Parameters<typeof callLogArtifacts.writeCallArtifact>[0];
}

function readStoredArtifact(relPath: string): { raw: string; parsed: StoredArtifact } {
  const raw = fs.readFileSync(artifactAbsPath(relPath), "utf8");
  return { raw, parsed: JSON.parse(raw) as StoredArtifact };
}

test("artifact ladder: a flagged-key artifact just under 16MB is stored whole", () => {
  setFullKeysEnv("app-*");
  try {
    const text = "v".repeat(15 * MB);
    const result = callLogArtifacts.writeCallArtifact(
      makeArtifact("full-15m", "app-big", { requestBody: { text } }),
      "2026-03-10/full-15m.json"
    );
    assert.ok(result);
    assert.ok(result.sizeBytes > 15 * MB, "the artifact itself is past 15MB");
    assert.ok(result.sizeBytes <= 16 * MB, "inside the flagged budget");

    const { raw, parsed } = readStoredArtifact("2026-03-10/full-15m.json");
    assert.equal(raw.includes(text), true, "stored whole");
    assert.equal(raw.includes("_omniroute_truncated"), false, "no truncation markers");
    assert.equal(
      isSizeLimitOmissionMarker(parsed.requestBody),
      false,
      "the request body is not an omission placeholder"
    );
  } finally {
    setFullKeysEnv(undefined);
  }
});

test("artifact ladder: a flagged-key artifact over 16MB degrades with a checkable marker, not silently", () => {
  setFullKeysEnv("app-*");
  try {
    const huge = "w".repeat(17 * MB);
    const pipelineText = "p".repeat(1 * MB);
    const responseText = "r".repeat(200_000);
    // App-line shape: a chat body, the response, and the pipeline's translated
    // copy of the request. The body alone is past the flagged budget; the rest
    // is past the 512KB ladder budget but far inside 16MB.
    const artifact = makeArtifact("full-17m", "app-big", {
      requestBody: { model: "m", messages: [{ role: "user", content: huge }] },
      responseBody: { choices: [{ message: { role: "assistant", content: responseText } }] },
      pipeline: {
        clientRawRequest: {
          body: { model: "m", messages: [{ role: "user", content: pipelineText }] },
        },
      },
    });
    assert.equal(
      callLogArtifacts.getArtifactMaxBytesForTest(artifact),
      16 * MB,
      "the ladder judges this artifact against 16MB"
    );

    const result = callLogArtifacts.writeCallArtifact(artifact, "2026-03-10/full-17m.json");
    assert.ok(result, "over budget is degraded and written, never dropped");
    assert.ok(result.sizeBytes <= 16 * MB, "the stored form is inside the flagged budget");
    assert.ok(
      result.sizeBytes > MB,
      "the 16MB budget keeps the pipeline and response that the 512KB ladder drops"
    );

    const { raw, parsed } = readStoredArtifact("2026-03-10/full-17m.json");
    assert.equal(
      isSizeLimitOmissionMarker(parsed.requestBody),
      true,
      "the dropped body is the upstream omission placeholder"
    );
    assert.equal(raw.includes(huge), false, "the over-budget body is not on disk");
    assert.equal(
      JSON.stringify(parsed.responseBody).includes(responseText),
      true,
      "response kept whole"
    );
    assert.equal(
      JSON.stringify(parsed.pipeline).includes(pipelineText),
      true,
      "pipeline kept whole"
    );
  } finally {
    setFullKeysEnv(undefined);
  }
});

test("artifact ladder: over-budget behavior outside the list is identical with and without a list", () => {
  const build = () =>
    makeArtifact("plain-17m", "someone-else", {
      requestBody: { model: "m", messages: [{ role: "user", content: "w".repeat(17 * MB) }] },
      responseBody: { choices: [{ message: { role: "assistant", content: "r".repeat(200_000) } }] },
      pipeline: {
        clientRawRequest: {
          body: { model: "m", messages: [{ role: "user", content: "p".repeat(1 * MB) }] },
        },
      },
    });

  // Today's shape: no list, the same over-budget artifact under the 512KB ladder.
  setFullKeysEnv(undefined);
  const baseline = callLogArtifacts.writeCallArtifact(build(), "2026-03-10/plain-17m-a.json");
  assert.ok(baseline);
  const baselineStored = readStoredArtifact("2026-03-10/plain-17m-a.json");
  assert.ok(baseline.sizeBytes <= 512 * 1024, "the 512KB ladder cap holds");
  assert.equal(
    isPipelineSizeLimitMarker(baselineStored.parsed.pipeline.error),
    true,
    "degraded with the upstream pipeline marker"
  );

  // A list that does not name this key changes nothing about that.
  setFullKeysEnv("app-*");
  try {
    const withList = callLogArtifacts.writeCallArtifact(build(), "2026-03-10/plain-17m-b.json");
    assert.ok(withList);
    const withListStored = readStoredArtifact("2026-03-10/plain-17m-b.json");
    assert.equal(withList.sizeBytes, baseline.sizeBytes);
    assert.equal(
      withListStored.raw,
      baselineStored.raw,
      "a non-listed key stores byte-identical bytes whether or not a list exists"
    );
  } finally {
    setFullKeysEnv(undefined);
  }
});
