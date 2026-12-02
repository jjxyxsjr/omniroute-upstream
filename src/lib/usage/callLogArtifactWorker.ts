import { parentPort } from "node:worker_threads";

// nnd.48: worker stdout discipline. This worker opens its own SQLite
// connection (#212 sanitize-in-worker reads feature-flag settings), and the DB
// layer's boot/heal diagnostics ("[DB] Driver …", "[DB] Added … column") print
// via console.log on the WORKER's console — which shares the host process's
// stdout. A host that spawns the writer and parses its stdout as a protocol
// (upstream .53 call-log-artifact-worker-native asserts JSON) would choke.
// Route any "[DB] "-prefixed line to stderr: still visible in logs, never on
// the stdout contract. Installed before the first write message arrives (the
// DB opens lazily on first query, never at import time).
// nnd.48 DR: console.debug and console.info are also STDOUT aliases in Node —
// driverFactory's "[DB] Sync driver '…' failed to open" probe line uses
// console.debug and leaked onto the stdout protocol; wrap every stdout-seated
// console method, not just console.log.
{
  for (const method of ["log", "info", "debug"] as const) {
    const original = console[method].bind(console);
    console[method] = (...args: unknown[]) => {
      if (typeof args[0] === "string" && args[0].startsWith("[DB] ")) {
        console.warn(...(args as []));
        return;
      }
      original(...(args as []));
    };
  }
}

import {
  protectErrorPayloadForLog,
  protectRequestBodyForLog,
  protectPayloadForLog,
} from "../logPayloads.ts";
import {
  writeCallArtifact,
  type CallLogArtifact,
  type CallLogArtifactWriteResult,
} from "./callLogArtifacts.ts";
import { aggregateChunkTiming, type ChunkTimingAggregates, type ChunkTimingSample } from "./chunkTimingStats.ts";
// fork-hook(#118 piiSnapshotJob): the parent's resolved PII switches ride the job
import { runWithPiiRuntimeSnapshot, type PiiRuntimeSnapshot } from "../pii/piiRuntimeSnapshot.ts";

/**
 * nnd.42 ① (#212): sanitize the big bodies HERE, off the request-serving
 * main thread. The queued artifact carries the RAW request/response bodies
 * (one structured clone in postMessage is the only main-thread cost); this
 * worker runs the same protect chain (clone + 4 sanitize passes) that used
 * to freeze the event loop for up to 120s under 650k-token sessions, then
 * serializes. Byte-identical output, zero fidelity loss. Failed responses
 * keep their stricter protectErrorPayloadForLog projection, keyed off
 * summary.status exactly like the old main-thread branch. Direct synchronous
 * callers of writeCallArtifact (db legacy migration, usage migration) pass
 * ALREADY-sanitized payloads and do not pass through here — no double pass.
 */
function protectArtifactBodiesInPlace(artifact: CallLogArtifact): void {
  if (artifact.requestBody !== null && artifact.requestBody !== undefined) {
    // nnd.49：requestBody 用 protectRequestBodyForLog（含 inline 图片 redact——
    // 上游 #inline-image 测试暴露 nnd.42① worker 化以来漏了这层：大截图曾以
    // 原样进 artifact）。响应体仍走 protect(Payload/Error) 原链。
    artifact.requestBody = protectRequestBodyForLog(artifact.requestBody);
  }
  const failedResponse = Number(artifact.summary?.status) >= 400;
  if (artifact.responseBody !== null && artifact.responseBody !== undefined) {
    artifact.responseBody = failedResponse
      ? protectErrorPayloadForLog(artifact.responseBody)
      : protectPayloadForLog(artifact.responseBody);
  }
}

type WriteRequest = {
  id: number;
  artifact: CallLogArtifact;
  /**
   * nnd.44 ②b (#232): forwarded-chunk epoch sample riding the same postMessage.
   * Aggregated HERE, off the request-serving thread, while the worker already
   * walks the payload — the reply carries the scalars, never the list.
   */
  chunkTiming?: ChunkTimingSample | null;
  /**
   * nnd (#118 follow-up, #212): the parent's resolved PII switches, so the
   * protect chain never boots the DB in this isolate (the worker is evicted
   * after 30 s idle, and that boot re-ran `PRAGMA quick_check` each time).
   * Absent = the chain resolves them itself, as before.
   */
  pii?: PiiRuntimeSnapshot | null;
  environment: {
    pipelineMaxSizeKb?: string;
    chatDebugFile?: string;
    appLogLevel?: string;
    dataDir?: string;
  };
};

type WriteReply = {
  id: number;
  result: (CallLogArtifactWriteResult & { chunkStats?: ChunkTimingAggregates | null }) | null;
};

function applyWriteEnvironment(environment: WriteRequest["environment"]): void {
  const values = {
    CALL_LOG_PIPELINE_MAX_SIZE_KB: environment.pipelineMaxSizeKb,
    CHAT_DEBUG_FILE: environment.chatDebugFile,
    APP_LOG_LEVEL: environment.appLogLevel,
    // The worker resolves its paths lazily like the parent; pin it to the
    // parent's resolved dir so both executors share one target.
    DATA_DIR: environment.dataDir,
  };
  for (const [name, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
}

parentPort?.on("message", (request: WriteRequest) => {
  const originalConsoleError = console.error;
  let result: WriteReply["result"] = null;

  try {
    // The writer reads these options lazily; mirror the caller's per-write environment snapshot.
    applyWriteEnvironment(request.environment);
    // nnd.42 ①: sanitize raw bodies here (see protectArtifactBodiesInPlace).
    // fork-hook(#118 piiSnapshotJob): with the parent's switches; without them the chain reads the DB itself.
    if (request.pii)
      runWithPiiRuntimeSnapshot(request.pii, () => protectArtifactBodiesInPlace(request.artifact));
    else protectArtifactBodiesInPlace(request.artifact);
    // writeCallArtifact's legacy error includes filesystem paths. Keep worker failures generic.
    console.error = () => {};
    result = writeCallArtifact(request.artifact);
    // nnd.44 ②b (#232): aggregate the chunk-epoch sample in the same pass —
    // the row's chunk columns are updated by the main thread from this reply.
    if (result && request.chunkTiming) {
      try {
        result.chunkStats = aggregateChunkTiming(request.chunkTiming);
      } catch {
        result.chunkStats = null;
      }
    }
  } catch {
    result = null;
  } finally {
    console.error = originalConsoleError;
  }

  try {
    parentPort?.postMessage({ id: request.id, result } satisfies WriteReply);
  } catch {
    parentPort?.postMessage({ id: request.id, result: null } satisfies WriteReply);
  }
});
