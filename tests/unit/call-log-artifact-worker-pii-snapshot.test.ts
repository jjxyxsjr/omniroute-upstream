import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { buildSync } from "esbuild";
import { Worker } from "node:worker_threads";

// nnd fork (#212 follow-up): the artifact worker sanitizes bodies in-worker
// (nnd.42 ①), and the protect chain used to resolve its PII switches from the
// DB — in a fresh worker isolate that is a full DB boot (PRAGMA quick_check on
// the whole file), repeated after every 30 s idle eviction. The parent now
// ships the resolved switches with the job; these tests pin that the worker
// answers from the snapshot and never opens the DB for it.

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-call-log-worker-pii-"));
process.env.DATA_DIR = TEST_DATA_DIR;
delete process.env.PII_RESPONSE_SANITIZATION;
delete process.env.PII_RESPONSE_SANITIZATION_MODE;

const core = await import("../../src/lib/db/core.ts");
const { getExistingDbInstance } = await import("../../src/lib/db/singleton.ts");
const { isPiiSanitizationEnabled, getPiiResponseMode, sanitizePII } =
  await import("../../src/lib/piiSanitizer.ts");
const { getPiiRuleConfig } = await import("../../src/lib/pii/piiRuleConfig.ts");
const { runWithPiiRuntimeSnapshot, getPiiRuntimeSnapshot } =
  await import("../../src/lib/pii/piiRuntimeSnapshot.ts");

test.after(() => {
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const EMAIL_SETTINGS = {
  enabledTypes: ["email"],
  customPatterns: [
    { id: "ticket", name: "ticket", type: "regex", pattern: "TICKET-\\d+", enabled: true },
  ],
};

test("PII lookups answer from the runtime snapshot and leave the DB unopened", () => {
  // Oracle: this isolate's DB file comes into existence on first open, and a
  // fresh test DATA_DIR has none.
  assert.equal(fs.existsSync(core.SQLITE_FILE), false, "precondition: DB not opened yet");

  const seen = runWithPiiRuntimeSnapshot(
    { enabled: true, mode: "redact", settings: EMAIL_SETTINGS },
    () => {
      assert.equal(getPiiRuntimeSnapshot()?.enabled, true);
      assert.equal(isPiiSanitizationEnabled(), true);
      assert.equal(getPiiResponseMode(), "redact");
      const config = getPiiRuleConfig();
      assert.deepEqual([...(config.enabledTypes ?? [])], ["email"]);
      assert.equal(config.customRules.length, 1);
      assert.equal(
        sanitizePII("mail a@b.co about TICKET-42").text,
        "mail [EMAIL_REDACTED] about [CUSTOM_REDACTED]"
      );
      return "done";
    }
  );
  assert.equal(seen, "done");
  // Still unopened: every lookup above came from the snapshot.
  assert.equal(fs.existsSync(core.SQLITE_FILE), false);
  // The mode comes from the snapshot too (warn never redacts).
  runWithPiiRuntimeSnapshot({ enabled: true, mode: "warn", settings: EMAIL_SETTINGS }, () => {
    assert.equal(getPiiResponseMode(), "warn");
    assert.equal(sanitizePII("mail a@b.co").text, "mail a@b.co");
  });
  assert.equal(fs.existsSync(core.SQLITE_FILE), false);

  // The scope is exactly the callback — also on a throw, and nested runs
  // restore the outer snapshot.
  assert.throws(() =>
    runWithPiiRuntimeSnapshot({ enabled: false, mode: "off", settings: null }, () => {
      assert.equal(isPiiSanitizationEnabled(), false);
      throw new Error("boom");
    })
  );
  assert.equal(getPiiRuntimeSnapshot(), null);
  runWithPiiRuntimeSnapshot({ enabled: false, mode: "off", settings: null }, () => {
    runWithPiiRuntimeSnapshot({ enabled: true, mode: "redact", settings: EMAIL_SETTINGS }, () => {
      assert.equal(isPiiSanitizationEnabled(), true);
    });
    assert.equal(isPiiSanitizationEnabled(), false);
  });
  assert.equal(fs.existsSync(core.SQLITE_FILE), false);

  // An enabled snapshot without settings reads as "settings unreadable": the
  // rule config's own fail-safe (every built-in type, no custom rule), and
  // still no DB.
  runWithPiiRuntimeSnapshot({ enabled: true, mode: "redact", settings: null }, () => {
    const config = getPiiRuleConfig();
    assert.equal(config.enabledTypes, null);
    assert.equal(config.customRules.length, 0);
    assert.equal(sanitizePII("mail a@b.co").text, "mail [EMAIL_REDACTED]");
  });
  assert.equal(fs.existsSync(core.SQLITE_FILE), false);
  assert.equal(fs.existsSync(path.join(TEST_DATA_DIR, "storage.sqlite")), false);

  // Control: outside a snapshot the lookup resolves live. It answers from the
  // env layer and — under upstream's v3.8.57 lazy-DB contract (a bare read no
  // longer materializes the DB file; this fork control was adapted at the
  // v3.8.57 merge) — still without creating it. The value flip proves the
  // chain is not pinned to the snapshot.
  process.env.PII_RESPONSE_SANITIZATION = "1";
  assert.equal(isPiiSanitizationEnabled(), true);
  delete process.env.PII_RESPONSE_SANITIZATION;
  assert.equal(isPiiSanitizationEnabled(), false);
  assert.equal(fs.existsSync(core.SQLITE_FILE), false);
});

function buildArtifact(id: string) {
  return {
    schemaVersion: 5 as const,
    summary: {
      id,
      timestamp: "2026-12-02T12:34:56.789Z",
      method: "POST",
      path: "/v1/chat/completions",
      status: 200,
      model: "test-model",
      requestedModel: null,
      provider: "test-provider",
      account: "test-account",
      connectionId: null,
      duration: 10,
      tokens: {
        in: 1,
        out: 2,
        cacheRead: null,
        cacheWrite: null,
        reasoning: null,
        compressed: null,
      },
      requestType: "chat",
      sourceFormat: "openai",
      targetFormat: "openai",
      apiKeyId: null,
      apiKeyName: null,
      comboName: null,
      comboStepId: null,
      comboExecutionKey: null,
    },
    requestBody: { messages: [{ role: "user", content: "mail a@b.co about TICKET-42" }] },
    responseBody: { content: "written" },
    error: null,
  };
}

const ENTRY_SOURCE = [
  'const fs = require("node:fs");',
  'const { Worker } = require("node:worker_threads");',
  'const { pathToFileURL } = require("node:url");',
  "const worker = new Worker(pathToFileURL(process.argv[2]), { execArgv: [] });",
  'worker.on("error", (error) => { console.error(error); process.exitCode = 1; });',
  'worker.once("message", async (reply) => {',
  "  console.log(JSON.stringify(reply));",
  "  await worker.terminate();",
  "});",
  'const request = JSON.parse(fs.readFileSync(0, "utf8"));',
  "request.environment = { dataDir: process.argv[3] };",
  "worker.postMessage(request);",
].join("\n");

test("worker with a PII snapshot sanitizes without opening the DB; without one it boots the DB", () => {
  const layoutRoot = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-worker-pii-bundle-"));
  try {
    const repoRoot = fileURLToPath(new URL("../..", import.meta.url));
    // The no-snapshot control really opens the DB, so the bundle's externals
    // (safe-regex, better-sqlite3) must resolve like in a standalone layout.
    fs.symlinkSync(
      path.join(repoRoot, "node_modules"),
      path.join(layoutRoot, "node_modules"),
      "dir"
    );
    const runtimeRoot = path.join(layoutRoot, "standalone");
    const workerFile = path.join(runtimeRoot, "src/lib/usage/callLogArtifactWorker.js");
    fs.mkdirSync(path.dirname(workerFile), { recursive: true });
    fs.writeFileSync(
      workerFile,
      buildSync({
        entryPoints: ["src/lib/usage/callLogArtifactWorker.ts"],
        bundle: true,
        platform: "node",
        packages: "external",
        format: "esm",
        write: false,
      }).outputFiles[0].text
    );
    const entryFile = path.join(runtimeRoot, "server.cjs");
    fs.writeFileSync(entryFile, ENTRY_SOURCE);

    const run = (request: object) => {
      // The worker's DB layer freezes DATA_DIR from the env it is spawned with
      // (the job's environment.dataDir arrives only with the first message), so
      // the "did the worker boot a DB?" oracle is the directory this spawn
      // inherits — never the parent's default data dir.
      const dataDir = path.join(layoutRoot, `data-${Math.random().toString(36).slice(2)}`);
      fs.mkdirSync(dataDir, { recursive: true });
      const parentDataDir = process.env.DATA_DIR;
      process.env.DATA_DIR = dataDir;
      let spawned: ReturnType<typeof spawnSync>;
      try {
        spawned = spawnSync(process.execPath, [entryFile, workerFile, dataDir], {
          input: JSON.stringify(request),
          encoding: "utf8",
          timeout: 120_000,
        });
      } finally {
        process.env.DATA_DIR = parentDataDir;
      }
      const result = spawned;
      assert.equal(result.status, 0, result.stderr);
      return { reply: JSON.parse(result.stdout), dataDir };
    };

    const pii = { enabled: true, mode: "redact", settings: EMAIL_SETTINGS };
    const withSnapshot = run({ id: 1, artifact: buildArtifact("snapshot"), environment: {}, pii });
    assert.equal(withSnapshot.reply.id, 1);
    assert.ok(withSnapshot.reply.result, withSnapshot.reply.result);
    const serialized = fs.readFileSync(
      path.join(withSnapshot.dataDir, "call_logs", withSnapshot.reply.result.relPath),
      "utf8"
    );
    assert.deepEqual(JSON.parse(serialized).requestBody, {
      messages: [{ role: "user", content: "mail [EMAIL_REDACTED] about [CUSTOM_REDACTED]" }],
    });
    assert.equal(fs.existsSync(path.join(withSnapshot.dataDir, "storage.sqlite")), false);

    // Fail-safe: a disabled snapshot masks nothing and still never opens the DB.
    const disabled = run({
      id: 2,
      artifact: buildArtifact("disabled"),
      environment: {},
      pii: { enabled: false, mode: "off", settings: null },
    });
    assert.ok(disabled.reply.result);
    const disabledPath = path.join(disabled.dataDir, "call_logs", disabled.reply.result.relPath);
    assert.deepEqual(JSON.parse(fs.readFileSync(disabledPath, "utf8")).requestBody, {
      messages: [{ role: "user", content: "mail a@b.co about TICKET-42" }],
    });
    assert.equal(fs.existsSync(path.join(disabled.dataDir, "storage.sqlite")), false);

    // Control: no snapshot → the chain resolves the switches itself. The env
    // flag proves self-resolution (the child masks the built-in email rule;
    // the custom TICKET rule only rides the snapshot settings), and resolving
    // the rule config boots the DB in the worker isolate — the pre-merge
    // control behaviour, kept: under upstream v3.8.57 only a bare flag read is
    // lazy, a rule-config read still opens the DB. Control adapted at the
    // v3.8.57 merge.
    process.env.PII_RESPONSE_SANITIZATION = "1";
    const without = run({ id: 3, artifact: buildArtifact("no-snapshot"), environment: {} });
    delete process.env.PII_RESPONSE_SANITIZATION;
    assert.ok(without.reply.result);
    const noSnapshotBody = JSON.parse(
      fs.readFileSync(
        path.join(without.dataDir, "call_logs", without.reply.result.relPath),
        "utf8"
      )
    ).requestBody;
    assert.deepEqual(noSnapshotBody, {
      messages: [{ role: "user", content: "mail [EMAIL_REDACTED] about TICKET-42" }],
    });
    assert.equal(fs.existsSync(path.join(without.dataDir, "storage.sqlite")), true);
  } finally {
    fs.rmSync(layoutRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("writer ships the parent's resolved PII switches with every job", async () => {
  const { writeCallArtifactAsync, closeCallLogArtifactWriter } =
    await import("../../src/lib/usage/callLogArtifactWriter.ts");
  const { setFeatureFlagOverride, removeFeatureFlagOverride } =
    await import("../../src/lib/db/featureFlags.ts");
  const posted: Array<{ pii?: unknown }> = [];
  const originalPost = Worker.prototype.postMessage;
  Worker.prototype.postMessage = function patched(this: Worker, value: { pii?: unknown }) {
    posted.push(value);
    return originalPost.call(this, value);
  };
  const UNMASKED = { messages: [{ role: "user", content: "mail a@b.co about TICKET-42" }] };
  const MASKED = { messages: [{ role: "user", content: "mail [EMAIL_REDACTED] about TICKET-42" }] };
  const readBody = (result: { relPath: string }) =>
    JSON.parse(fs.readFileSync(path.join(TEST_DATA_DIR, "call_logs", result.relPath), "utf8"))
      .requestBody;

  try {
    // The worker's env is frozen when it spawns: from here on it says PII is
    // ON, so how the artifact comes out is decided by the job, not the worker.
    process.env.PII_RESPONSE_SANITIZATION = "true";
    core.getDbInstance(); // like the server: the parent holds the DB

    // A DB override saying "off" outranks the env flag: an explicit "off", no
    // settings, and the body untouched.
    setFeatureFlagOverride("PII_RESPONSE_SANITIZATION", "false");
    const off = await writeCallArtifactAsync(buildArtifact("writer-off"));
    assert.ok(off);
    assert.deepEqual(posted.at(-1)?.pii, { enabled: false, mode: "off", settings: null });
    assert.deepEqual(readBody(off), UNMASKED);

    // No override → env on → the parent's switches, the body masked.
    removeFeatureFlagOverride("PII_RESPONSE_SANITIZATION");
    const on = await writeCallArtifactAsync(buildArtifact("writer-on"));
    assert.ok(on);
    assert.deepEqual(posted.at(-1)?.pii, {
      enabled: true,
      mode: "redact",
      settings: { enabledTypes: null, customPatterns: [] },
    });
    assert.deepEqual(readBody(on), MASKED);

    // A parent that does not hold the DB (CLI-style host) ships no snapshot —
    // resolving must not be its first DB access — and the worker still masks,
    // with the switches it resolves itself.
    core.resetDbInstance();
    assert.equal(getExistingDbInstance(), null);
    const own = await writeCallArtifactAsync(buildArtifact("writer-own-resolution"));
    assert.ok(own);
    assert.equal(posted.at(-1)?.pii, undefined);
    assert.equal(getExistingDbInstance(), null); // the parent stayed off the DB
    assert.deepEqual(readBody(own), MASKED);
  } finally {
    Worker.prototype.postMessage = originalPost;
    delete process.env.PII_RESPONSE_SANITIZATION;
    await closeCallLogArtifactWriter();
  }
});
