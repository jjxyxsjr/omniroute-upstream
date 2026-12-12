import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";

import { resolveWritableDataDir } from "../dataPaths";
// fork-hook(#118 piiSnapshotJob): the job carries the parent's resolved PII switches
import { isPiiSanitizationEnabled, getPiiResponseMode } from "../piiSanitizer";
import { getPiiSettings, type PiiSettings } from "../db/piiSettings";
import { getExistingDbInstance } from "../db/singleton";
import type { PiiRuntimeSnapshot } from "../pii/piiRuntimeSnapshot";

import type { CallLogArtifact, CallLogArtifactWriteResult } from "./callLogArtifacts.ts";
import type { ChunkTimingAggregates, ChunkTimingSample } from "./chunkTimingStats.ts";

const MAX_QUEUED_JOBS = 128;
const IDLE_TIMEOUT_MS = 30_000;
const CLOSE_TIMEOUT_MS = 2_000;
const WARNING_INTERVAL_MS = 30_000;

/** nnd.44 ②b: the artifact write reply also carries the aggregated chunk stats. */
export type CallLogArtifactWorkerResult = CallLogArtifactWriteResult & {
  chunkStats?: ChunkTimingAggregates | null;
};

type WorkerReply = {
  id: number;
  result: CallLogArtifactWorkerResult | null;
};

type QueueItem = {
  id: number;
  artifact: CallLogArtifact;
  /**
   * nnd.44 ②b (#232): forwarded-chunk epoch sample for this row. Transport
   * only — rides the SAME postMessage the artifact already pays for, is
   * aggregated inside the worker, and is never persisted as a list.
   */
  chunkTiming?: ChunkTimingSample | null;
  environment: {
    pipelineMaxSizeKb?: string;
    chatDebugFile?: string;
    appLogLevel?: string;
    dataDir?: string;
  };
  resolve: (result: CallLogArtifactWorkerResult | null) => void;
};

let worker: Worker | null = null;
let active: QueueItem | null = null;
const queue: QueueItem[] = [];
let nextId = 1;
let idleTimer: NodeJS.Timeout | null = null;
let closing = false;
let closeWaiters: Array<() => void> = [];
let lastWarningAt = 0;

function fileExistsAtRuntime(candidate: string): boolean {
  // The worker is copied explicitly by the standalone/npm packaging policies.
  // Keep this runtime probe opaque to Next's build tracer so it does not expand
  // a variable filesystem expression into a repository-wide glob.
  return Reflect.apply(fs.existsSync, fs, [candidate]) as boolean;
}

type WorkerResolutionContext = {
  moduleDir?: string | null;
  moduleUrl?: string;
  cwd?: string;
  entryFile?: string | null;
  fileExists?: (candidate: string) => boolean;
};

function safeModuleDir(moduleUrl: string): string | null {
  try {
    return path.dirname(fileURLToPath(moduleUrl));
  } catch {
    return null;
  }
}

function resolveModuleDir(context: WorkerResolutionContext): string | null {
  if (context.moduleDir !== undefined) return context.moduleDir;
  return safeModuleDir(context.moduleUrl ?? import.meta.url);
}

function moduleWorkerPath(moduleDir: string | null, fileName: string): string | null {
  return moduleDir ? path.join(moduleDir, fileName) : null;
}

export function resolveCallLogArtifactWorker(context: WorkerResolutionContext = {}): {
  workerFile: string;
  execArgv: string[];
} {
  const moduleDir = resolveModuleDir(context);
  const cwd = context.cwd ?? process.cwd();
  const entryFile = context.entryFile === undefined ? process.argv[1] : context.entryFile;
  const exists = context.fileExists ?? fileExistsAtRuntime;

  const moduleJs = moduleWorkerPath(moduleDir, "callLogArtifactWorker.js");
  if (moduleJs && exists(moduleJs)) return { workerFile: moduleJs, execArgv: [] };

  const entryJs = entryFile
    ? path.join(path.dirname(path.resolve(entryFile)), "src/lib/usage/callLogArtifactWorker.js")
    : null;
  if (entryJs && exists(entryJs)) return { workerFile: entryJs, execArgv: [] };

  const cwdJs = path.resolve(cwd, "src/lib/usage/callLogArtifactWorker.js");
  if (exists(cwdJs)) return { workerFile: cwdJs, execArgv: [] };

  // Native TypeScript workers avoid esbuild zombies when terminated.
  const moduleTs = moduleWorkerPath(moduleDir, "callLogArtifactWorker.ts");
  if (moduleTs && exists(moduleTs)) {
    // nnd fork: the .ts fallback needs the tsx loader — upstream .53 dropped it
    // for "native TypeScript workers", but plain node strip-types does not
    // resolve extensionless imports (piiSanitizer et al), killing the worker
    // in dev/test contexts (artifact writes silently never complete).
    // nnd.49 融合：采上游 moduleWorkerPath 解析，execArgv 保我方 tsx/esm。
    return { workerFile: moduleTs, execArgv: ["--import", "tsx/esm"] };
  }

  const cwdTs = path.resolve(cwd, "src/lib/usage/callLogArtifactWorker.ts");
  if (exists(cwdTs)) {
    return { workerFile: cwdTs, execArgv: ["--import", "tsx/esm"] };
  }

  return { workerFile: entryJs ?? cwdJs, execArgv: [] };
}

function clearIdleTimer(): void {
  if (!idleTimer) return;
  clearTimeout(idleTimer);
  idleTimer = null;
}

function terminateWorker(): void {
  const current = worker;
  worker = null;
  clearIdleTimer();
  if (current) void current.terminate().catch(() => {});
}

function notifyCloseWaiters(): void {
  if (active || queue.length > 0) return;
  const waiters = closeWaiters;
  closeWaiters = [];
  for (const resolve of waiters) resolve();
}

function scheduleIdleTermination(): void {
  clearIdleTimer();
  if (!worker || active || queue.length > 0) return;
  // An idle worker must not keep the process alive for IDLE_TIMEOUT_MS after its last write
  // (a CLI or test process would otherwise linger 30 s). pump() refs it again for the next write.
  worker.unref();
  idleTimer = setTimeout(terminateWorker, IDLE_TIMEOUT_MS);
  idleTimer.unref?.();
}

function warnRateLimited(message: string): void {
  const now = Date.now();
  if (now - lastWarningAt < WARNING_INTERVAL_MS) return;
  lastWarningAt = now;
  console.warn(message);
}

function describeFailureDetail(detail: unknown): string {
  if (detail instanceof Error) return `${detail.name}: ${detail.message}`;
  return String(detail ?? "unknown error");
}

/**
 * nnd (#118 follow-up, #212): the worker sanitizes with the parent's view of
 * the PII switches instead of booting the DB for it (see
 * piiRuntimeSnapshot.ts). fork-hook(#118 piiSnapshotJob). Resolved per write,
 * right before the job is posted, so the worker sees what the parent would
 * have used for this row. undefined = "no snapshot" → the worker falls back to
 * resolving them itself; it never means "mask nothing". That is also the case
 * for a parent that does not hold the DB yet (a CLI-style host keeps its
 * stdout for its own protocol): resolving here must never be the parent's
 * first DB access.
 */
function resolvePiiRuntimeSnapshot(): PiiRuntimeSnapshot | undefined {
  if (!getExistingDbInstance()) return undefined;
  try {
    if (!isPiiSanitizationEnabled()) return { enabled: false, mode: "off", settings: null };
    let settings: PiiSettings | null = null;
    try {
      settings = getPiiSettings();
    } catch {
      settings = null;
    }
    return { enabled: true, mode: getPiiResponseMode(), settings };
  } catch {
    return undefined;
  }
}

function failOpen(warn = false, detail?: unknown): void {
  if (warn) {
    warnRateLimited(`[callLogs] Call-log artifact worker failed: ${describeFailureDetail(detail)}`);
  }
  const failed = active ? [active, ...queue] : [...queue];
  active = null;
  queue.length = 0;
  terminateWorker();
  for (const item of failed) item.resolve(null);
  notifyCloseWaiters();
}

let workerFileOverride: { workerFile: string; execArgv: string[] } | null = null;

/**
 * Test-only hook: force the next ensureWorker() call to spawn an arbitrary worker
 * script/execArgv instead of the real callLogArtifactWorker file. Lets regression tests
 * trigger a genuine worker_threads `error`/`exit` event without editing the production
 * worker script. Never called from production code paths.
 */
export function __setCallLogWorkerOverrideForTests(
  override: { workerFile: string; execArgv: string[] } | null
): void {
  workerFileOverride = override;
}

function ensureWorker(): Worker {
  if (worker) return worker;

  const { workerFile, execArgv } = workerFileOverride ?? resolveCallLogArtifactWorker();
  // Reflect.construct keeps Next/Turbopack from interpreting the runtime-selected
  // worker path as a build-time glob and tracing tens of thousands of unrelated files.
  const created = Reflect.construct(Worker, [pathToFileURL(workerFile), { execArgv }]) as Worker;
  worker = created;
  created.on("message", (reply: WorkerReply) => {
    if (!active || reply.id !== active.id) return;
    const completed = active;
    active = null;
    completed.resolve(reply.result);
    pump();
  });
  created.on("error", (err) => failOpen(true, err));
  created.on("messageerror", (err) => failOpen(true, err));
  created.on("exit", (code) => {
    if (worker !== created) return;
    worker = null;
    if (code !== 0 || active) failOpen(true, new Error(`worker exited with code ${code}`));
  });
  return created;
}

function pump(): void {
  if (active) return;
  const next = queue.shift();
  if (!next) {
    notifyCloseWaiters();
    scheduleIdleTermination();
    return;
  }

  active = next;
  clearIdleTimer();
  try {
    const current = ensureWorker();
    const pii = resolvePiiRuntimeSnapshot();
    // Hold the process open until this write's reply arrives, even if the worker was idle.
    current.ref();
    current.postMessage({
      id: next.id,
      artifact: next.artifact,
      environment: next.environment,
      ...(next.chunkTiming ? { chunkTiming: next.chunkTiming } : {}),
      ...(pii ? { pii } : {}),
    });
  } catch (err) {
    failOpen(true, err);
  }
}

export function writeCallArtifactAsync(
  artifact: CallLogArtifact,
  chunkTiming?: ChunkTimingSample | null
): Promise<CallLogArtifactWorkerResult | null> {
  if (closing || queue.length >= MAX_QUEUED_JOBS) {
    warnRateLimited("[callLogs] Call-log artifact queue unavailable; detail omitted.");
    return Promise.resolve(null);
  }

  return new Promise((resolve) => {
    const item: QueueItem = {
      id: nextId++,
      artifact,
      ...(chunkTiming ? { chunkTiming } : {}),
      environment: {
        pipelineMaxSizeKb: process.env.CALL_LOG_PIPELINE_MAX_SIZE_KB,
        chatDebugFile: process.env.CHAT_DEBUG_FILE,
        appLogLevel: process.env.APP_LOG_LEVEL,
        // Resolved, not raw: a redirected parent has no DATA_DIR in its env.
        dataDir: resolveWritableDataDir(),
      },
      resolve,
    };
    queue.push(item);
    pump();
  });
}

export async function closeCallLogArtifactWriter(timeoutMs = CLOSE_TIMEOUT_MS): Promise<void> {
  closing = true;
  if (!active && queue.length === 0) {
    terminateWorker();
    return;
  }

  if (timeoutMs <= 0) {
    failOpen();
    terminateWorker();
    return;
  }

  let timeout: NodeJS.Timeout | undefined;
  await Promise.race([
    new Promise<void>((resolve) => closeWaiters.push(resolve)),
    new Promise<void>((resolve) => {
      timeout = setTimeout(resolve, timeoutMs);
      timeout.unref?.();
    }),
  ]);
  if (timeout) clearTimeout(timeout);
  if (active || queue.length > 0) failOpen();
  terminateWorker();
}
