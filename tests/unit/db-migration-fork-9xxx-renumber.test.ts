// nnd fork: the 9xxx series holds the fork's own migration (9213; 9214-9216 were
// retired in nnd.52 as duplicates of upstream 163/195/223). These tests pin the
// ledger shapes the runner must still handle around that series:
//   T1 a pre-nnd.47 ledger (fork rows at 213-216) meets the current directory:
//      the stale rows are renamed/rehomed and upstream 213-216 apply — version-only
//      tracking would have silently skipped them;
//   T2 the production ledger (9213 applied, orphan rows 9214-9216) boots as a no-op;
//   T3 a ledger that lost the 9213 row but kept the column: the file is re-run (a canary
//      column in it must appear), upstream's duplicate-column recovery skips only the
//      duplicate and records it;
//   T4 the compatibility tables and the directory carry exactly the fork rows.
// T1 and T2 drive the real runMigrations(); T3 drives it against a mocked directory.
import assert from "node:assert/strict";
import fs, { type PathLike } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import Database from "better-sqlite3";

import {
  LEGACY_VERSION_SLOT_MIGRATIONS,
  RENAMED_MIGRATION_COMPATIBILITY,
} from "../../src/lib/db/migrationRunner/constants.ts";
import { createBetterSqliteAdapter } from "../../src/lib/db/adapters/betterSqliteAdapter.ts";
import { getMigrationFiles, runMigrations } from "../../src/lib/db/migrationRunner.ts";

const serial = { concurrency: false };

const REAL_MIGRATIONS_DIR = path.resolve("src/lib/db/migrations");
// The real file. T1 never executes it (its row is reconciled into the ledger, so the file
// is never pending); if the runner ever did run it, T1's applied-count assertion fails.
const REAL_9213 = fs.readFileSync(
  path.join(REAL_MIGRATIONS_DIR, "9213_fork_call_logs_error_raw_head.sql"),
  "utf8"
);
// The real file with one extra statement: proof that the file was executed, i.e. that no
// fork guard skipped it (the guards for 195/9213 were retired in nnd.52 as duplicates of
// upstream's duplicate-column recovery).
const REAL_9213_PLUS_CANARY =
  REAL_9213.trimEnd() + "\nALTER TABLE call_logs ADD COLUMN fork_canary_must_exist TEXT;\n";
const CANARY_ROW = {
  name: "fork_canary_must_exist",
  type: "TEXT",
  notnull: 0,
  dflt_value: null,
  pk: 0,
};

function withMockedMigrationFs(files: Record<string, string>, fn: () => void) {
  const originalExistsSync = fs.existsSync;
  const originalReaddirSync = fs.readdirSync;
  const originalReadFileSync = fs.readFileSync;
  const isMigrationDir = (target: PathLike) =>
    String(target).replaceAll("\\", "/").endsWith("/src/lib/db/migrations") ||
    String(target).replaceAll("\\", "/").endsWith("/migrations");

  fs.existsSync = (target) => {
    const fileName = path.basename(String(target));
    if (isMigrationDir(target) || Object.hasOwn(files, fileName)) return true;
    return originalExistsSync(target);
  };
  fs.readdirSync = ((target: PathLike) => {
    if (isMigrationDir(target)) return Object.keys(files);
    return originalReaddirSync(target);
  }) as typeof fs.readdirSync;
  fs.readFileSync = ((target: PathLike, options?: { encoding?: BufferEncoding | null }) => {
    const fileName = path.basename(String(target));
    if (Object.hasOwn(files, fileName)) return files[fileName];
    return originalReadFileSync(target, options);
  }) as typeof fs.readFileSync;

  try {
    fn();
  } finally {
    fs.existsSync = originalExistsSync;
    fs.readdirSync = originalReaddirSync;
    fs.readFileSync = originalReadFileSync;
  }
}

type LedgerRow = { version: string; name: string };

const LEDGER_DDL = `
  CREATE TABLE _omniroute_migrations (
    version TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    applied_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
`;

// The fork migration that still has a file: the slot it occupied before the nnd.47
// renumber, and the 9xxx number it was renumbered to.
const KEPT = { slot: "213", version: "9213", name: "fork_call_logs_error_raw_head" };
// The three retired fork migrations, in the same terms.
const RETIRED: ReadonlyArray<{ slot: string; name: string }> = [
  { slot: "214", name: "fork_radar_feed_generated_at" },
  { slot: "215", name: "fork_call_logs_queue_wait_ms" },
  { slot: "216", name: "fork_call_logs_latency_phases" },
];

// What a database that ran the fork migrations before the nnd.47 renumber holds.
const PRE_NND_47_ROWS: Array<[string, string]> = [
  [KEPT.slot, KEPT.name],
  ...RETIRED.map(({ slot, name }) => [slot, name] as [string, string]),
];
// What production holds for the retired files since the renumber: orphans no file claims.
const RETIRED_ORPHAN_ROWS: Array<[string, string]> = RETIRED.map(({ slot, name }) => [
  `9${slot}`,
  name,
]);

// Upstream's own 213-216, as stub SQL that leaves a visible trace when applied.
const UPSTREAM_213_216: Record<string, string> = {
  "213_api_key_preferred_connections.sql":
    "CREATE TABLE api_key_preferred_connections (id TEXT PRIMARY KEY);",
  "214_call_logs_client_session_id.sql": "ALTER TABLE call_logs ADD COLUMN client_session_id TEXT;",
  "215_team_cost_centers.sql": "CREATE TABLE team_cost_centers (id TEXT PRIMARY KEY);",
  "216_team_cost_shapes.sql": "CREATE TABLE team_cost_shapes (id TEXT PRIMARY KEY);",
};

function seedLedger(db: Database.Database, rows: Array<[string, string]>) {
  for (const [version, name] of rows) {
    db.prepare("INSERT INTO _omniroute_migrations (version, name) VALUES (?, ?)").run(
      version,
      name
    );
  }
}

function ledger(db: Database.Database): LedgerRow[] {
  return db
    .prepare("SELECT version, name FROM _omniroute_migrations ORDER BY version")
    .all() as LedgerRow[];
}

function schemaOf(db: Database.Database): string {
  return JSON.stringify(
    db
      .prepare(
        "SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY 1, 2"
      )
      .all()
  );
}

function tableInfo(db: Database.Database, table: string) {
  return db
    .prepare(`SELECT name, type, "notnull", dflt_value, pk FROM pragma_table_info('${table}')`)
    .all();
}

function hasColumn(db: Database.Database, table: string, column: string): boolean {
  return Boolean(
    db.prepare(`SELECT 1 FROM pragma_table_info('${table}') WHERE name = ?`).get(column)
  );
}

test(
  "T1 pre-nnd.47 ledger: stale fork 213-216 rows free the slots for upstream's own 213-216",
  serial,
  () => {
    const db = new Database(":memory:");
    // The runner takes the production adapter, not a raw driver handle.
    const adapter = createBetterSqliteAdapter(db);

    try {
      db.exec(`
        ${LEDGER_DDL}
        -- the columns the fork migrations had added (state fidelity only; no guard runs in T1)
        CREATE TABLE call_logs (id TEXT PRIMARY KEY, error_raw_head TEXT, queue_wait_ms INTEGER, ttft_ms INTEGER);
        CREATE TABLE radar_feed_cache (id TEXT PRIMARY KEY, generated_at TEXT);
      `);
      seedLedger(db, PRE_NND_47_ROWS);

      withMockedMigrationFs(
        { ...UPSTREAM_213_216, "9213_fork_call_logs_error_raw_head.sql": REAL_9213 },
        () => {
          assert.equal(
            runMigrations(adapter),
            4,
            "upstream 213-216 are the only migrations applied"
          );
          assert.equal(runMigrations(adapter), 0, "a second run has nothing left to do");
        }
      );

      const byVersion = new Map(ledger(db).map((row) => [row.version, row.name]));
      // Slots freed and taken by the upstream files.
      assert.equal(byVersion.get("213"), "api_key_preferred_connections");
      assert.equal(byVersion.get("214"), "call_logs_client_session_id");
      assert.equal(byVersion.get("215"), "team_cost_centers");
      assert.equal(byVersion.get("216"), "team_cost_shapes");
      // The stale fork rows moved out of the way instead of being dropped.
      assert.equal(byVersion.get(KEPT.version), KEPT.name);
      for (const { slot, name } of RETIRED) {
        assert.equal(byVersion.get(`legacy-${slot}-${name}`), name);
      }
      // Upstream migrations physically applied — the whole point of the renumber.
      for (const table of [
        "api_key_preferred_connections",
        "team_cost_centers",
        "team_cost_shapes",
      ]) {
        assert.ok(
          db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table),
          `${table} must exist`
        );
      }
      assert.ok(hasColumn(db, "call_logs", "client_session_id"));
    } finally {
      db.close();
    }
  }
);

test(
  "T2 production ledger: orphan rows 9214-9216 whose files were retired boot as a no-op",
  serial,
  () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nnd-fork-ledger-"));
    const db = new Database(path.join(dir, "storage.sqlite"));
    const errors: string[] = [];
    const originalError = console.error;
    console.error = (...args: unknown[]) => {
      errors.push(args.map(String).join(" "));
    };

    try {
      db.exec(`
        ${LEDGER_DDL}
        -- the runner replays 074/081 when the tables they own are physically missing;
        -- production has them, so the no-op claim below needs them too
        CREATE TABLE discovery_results (id TEXT PRIMARY KEY);
        CREATE TABLE inspector_custom_hosts (id TEXT PRIMARY KEY);
      `);
      const files = getMigrationFiles();
      seedLedger(
        db,
        files.map((file) => [file.version, file.name])
      );
      // Production still carries the pre-rename name at 163.
      db.prepare("UPDATE _omniroute_migrations SET name = ? WHERE version = ?").run(
        "call_logs_latency_phases",
        "163"
      );
      seedLedger(db, RETIRED_ORPHAN_ROWS);
      const ledgerBefore = ledger(db);
      const schemaBefore = schemaOf(db);
      assert.equal(ledgerBefore.length, files.length + RETIRED.length);

      const count = runMigrations(createBetterSqliteAdapter(db), {
        isNewDb: false,
        databaseExistedBeforeInitialization: true,
      });

      assert.equal(count, 0);
      assert.deepEqual(
        ledger(db),
        ledgerBefore,
        "ledger untouched — the retired rows stay as orphans"
      );
      assert.equal(schemaOf(db), schemaBefore);
      assert.ok(
        !fs.existsSync(path.join(dir, "db_backups")),
        "nothing pending and nothing to repair: no pre-migration snapshot"
      );
      assert.equal(
        errors.filter((line) => /FAILED|ABORT/.test(line)).length,
        0,
        "no failure reported"
      );
      assert.equal(
        errors.filter((line) =>
          /CRITICAL: \d+ migration version\(s\) have been renumbered/.test(line)
        ).length,
        1,
        "exactly one renumber notice: the standing 163 one"
      );
    } finally {
      console.error = originalError;
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
);

test(
  "T3 a ledger that lost the 9213 row but kept the column: the file is re-run, only the duplicate column is skipped, and it is recorded",
  serial,
  () => {
    const db = new Database(":memory:");

    try {
      db.exec(`
        ${LEDGER_DDL}
        CREATE TABLE call_logs (id TEXT PRIMARY KEY, error_raw_head TEXT);
      `);
      const callLogsBefore = tableInfo(db, "call_logs");

      withMockedMigrationFs(
        { "9213_fork_call_logs_error_raw_head.sql": REAL_9213_PLUS_CANARY },
        () => assert.equal(runMigrations(createBetterSqliteAdapter(db)), 1)
      );

      const byVersion = new Map(ledger(db).map((row) => [row.version, row.name]));
      assert.equal(byVersion.get(KEPT.version), KEPT.name);
      assert.deepEqual(
        tableInfo(db, "call_logs"),
        [...callLogsBefore, CANARY_ROW],
        "the file ran (the canary landed — no fork guard skipped it); the pre-existing column was skipped; nothing else changed"
      );
    } finally {
      db.close();
    }
  }
);

test("T4 the compatibility tables and the directory carry exactly the fork rows", () => {
  assert.deepEqual(
    fs.readdirSync(REAL_MIGRATIONS_DIR).filter((file) => /^9\d{3}_/.test(file)),
    ["9213_fork_call_logs_error_raw_head.sql"]
  );
  assert.deepEqual(
    RENAMED_MIGRATION_COMPATIBILITY.filter(
      (entry) => entry.fromName.startsWith("fork_") || entry.toName.startsWith("fork_")
    ),
    [
      {
        fromVersion: KEPT.slot,
        fromName: KEPT.name,
        toVersion: KEPT.version,
        toName: KEPT.name,
      },
    ]
  );
  assert.deepEqual(
    LEGACY_VERSION_SLOT_MIGRATIONS.filter((entry) => entry.name.startsWith("fork_")),
    RETIRED.map(({ slot, name }) => ({ version: slot, name }))
  );
});
