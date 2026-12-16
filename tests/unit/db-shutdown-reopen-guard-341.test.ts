import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

// #218 (GitLab #341) — graceful shutdown closed the database, then delayed follow-ups
// (the in-flight request's call-log save, timers that fired between cleanup awaits)
// called getDbInstance() and the lazy init silently REOPENED the database. That
// reopen's synchronous init can run for minutes on a multi-GB database and blocks the
// main thread so hard that even the standalone server's force-exit timer cannot fire —
// the process sat until `docker stop -t 120` SIGKILLed it (nnd.59 switch, 123 s).
//
// The guard: while the server phase is "stopping" AND the singleton is gone, a lazy
// reopen throws DbClosedDuringShutdownError instead of reopening. Callers already
// handle a failed write (they log and drop). The guard must NOT fire while the handle
// is still open (drain-time saves are legitimate) nor outside "stopping" (backup
// restore, tests reopen freely).

type CoreModule = typeof import("../../src/lib/db/core.ts");
type LifecycleModule = typeof import("../../src/lib/serverLifecycle.ts");

const coreUrl = pathToFileURL(join(process.cwd(), "src/lib/db/core.ts")).href;
const lifecycleUrl = pathToFileURL(join(process.cwd(), "src/lib/serverLifecycle.ts")).href;

let core!: CoreModule;
let lifecycle!: LifecycleModule;

test.beforeEach(async () => {
  core = (await import(`${coreUrl}?guard=${Date.now()}`)) as CoreModule;
  lifecycle = (await import(`${lifecycleUrl}?guard=${Date.now()}`)) as LifecycleModule;
  lifecycle.markServerStarting();
});

test.afterEach(() => {
  lifecycle.markServerStarting();
  try {
    core.closeDbInstance({ checkpointMode: null });
  } catch {
    // not open — fine
  }
});

test("open handle during stopping: getDbInstance still returns the singleton (drain-time saves unaffected)", () => {
  const db = core.getDbInstance(); // server started before SIGTERM — handle open
  lifecycle.markServerStopping();
  assert.ok(db.open);
  assert.equal(core.getDbInstance(), db, "same singleton while open — no guard");
});

test("closed handle during stopping: lazy reopen is rejected (#341)", () => {
  const db = core.getDbInstance(); // server started, handle open
  lifecycle.markServerStopping();
  assert.ok(core.getDbInstance() === db, "open handle still returned while stopping (drain-time saves)");
  core.closeDbInstance({ checkpointMode: null });

  assert.throws(
    () => core.getDbInstance(),
    (err: Error) =>
      err.name === "DbClosedDuringShutdownError" ||
      /closed during shutdown/i.test(err.message),
    "lazy reopen after close during stopping must throw DbClosedDuringShutdownError"
  );
});

test("reopen rejected before the shutdown cleanup's later steps would touch the db again", () => {
  // Sequence from the incident journal: server ready → graceful shutdown closes the db
  // ("checkpointed and closed") → delayed follow-ups call getDbInstance and, before the
  // guard, silently reopened it. After the guard they get the rejection instead.
  core.getDbInstance();
  lifecycle.markServerStopping();
  core.closeDbInstance({ checkpointMode: null });
  for (let i = 0; i < 3; i++) {
    assert.throws(() => core.getDbInstance(), /closed during shutdown/i);
  }
});

test("outside stopping phase: reopen after close works (backup restore / tests unaffected)", () => {
  lifecycle.markServerReady();
  core.getDbInstance();
  core.closeDbInstance({ checkpointMode: null });
  const reopened = core.getDbInstance();
  assert.ok(reopened.open, "reopen must succeed when not stopping");
  core.closeDbInstance({ checkpointMode: null });
});
