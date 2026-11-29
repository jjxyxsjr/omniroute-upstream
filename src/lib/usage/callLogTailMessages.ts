import type { CallLogArtifact } from "./callLogArtifacts.ts";

/**
 * fork-module(#91 messagesTail)
 * Size-limit fallback for oversized chat bodies, plus the artifact cap override.
 * callLogArtifacts.ts keeps the ladder (buildSizeLimitStages) and its module-private
 * helpers; this module only computes the "keep the newest turns" stage. The two helpers are
 * injected by the ladder because they are module-private upstream code — duplicating them
 * here would be a second implementation of the same fallback semantics.
 */

/** Hard ceiling of OMNIROUTE_CALL_LOG_ARTIFACT_MAX_KB (16 MB): a typo must not turn call_logs into a disk-eater. */
const CALL_LOG_ARTIFACT_MAX_KB_CEILING = 16 * 1024;

/**
 * OMNIROUTE_CALL_LOG_ARTIFACT_MAX_KB (KB): null = unset/invalid → the caller keeps upstream's
 * MAX_CALL_LOG_ARTIFACT_BYTES (512 KB parity). Read on every call so a test-context env
 * change is honored (same cadence as the inline resolver it replaces).
 */
export function resolveCallLogArtifactMaxBytesOverride(
  env: Record<string, string | undefined> = process.env
): number | null {
  const kb = Number.parseInt(env.OMNIROUTE_CALL_LOG_ARTIFACT_MAX_KB ?? "", 10);
  return Number.isFinite(kb) && kb > 0
    ? Math.min(kb, CALL_LOG_ARTIFACT_MAX_KB_CEILING) * 1024
    : null;
}

/** The ladder's own module-private helpers (see module doc). */
export type CallLogSizeLimitHelpers = {
  omitOversizedPipeline: (artifact: CallLogArtifact) => CallLogArtifact;
  preserveErrorForSizeLimit: (error: unknown) => unknown;
};

// fork-hook(#91 messagesTail): messages-tail retention for oversized chat bodies. Claude-Code-style clients resend
// the full session every turn, so a >512KB body means "a long conversation", not "a
// pathological prompt". Keep the newest N messages (each individually shrunk to a byte
// budget). Head items are replaced by a marker object on messages[0] — the same convention
// truncateForLog uses for arrays.
// #92: the window extends backwards from the tail until the newest non-tool-result user
// message is included (capped); tool-result turns inside the window get a much smaller byte
// budget than human-authored text.
const TAIL_MESSAGES_MAX = 20;
const TAIL_MESSAGES_HUNT_LIMIT = 150;
const TAIL_MESSAGE_TEXT_BYTES = 8 * 1024;
const TAIL_TOOL_RESULT_TEXT_BYTES = 256;

function shrinkStringTail(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  const marker = "\n[truncated: call log size limit]";
  const budget = maxBytes - Buffer.byteLength(marker, "utf8");
  // Byte-slice from the tail, then trim a possibly split multi-byte sequence.
  const sliced = Buffer.from(text, "utf8").subarray(-budget).toString("utf8");
  const cleanStart = sliced.indexOf(sliced.trimStart()[0] ?? "");
  return `${sliced.slice(cleanStart >= 0 ? cleanStart : 0)}${marker}`;
}

// A user-role message that only carries machine-generated context — not a human turn. A >2KB
// user turn is bulk context by the measured distribution — treat it as machine context.
const MACHINE_CONTEXT_TURN_BYTES = 2 * 1024;

// fork-hook(#101 toolMarkers): match markers that actually EXIST in the pipeline
function isToolResultOnlyUserMessage(message: unknown): boolean {
  if (!message || typeof message !== "object") return false;
  const content = (message as { content?: unknown }).content;
  if (content === undefined) return false;
  const s = JSON.stringify(content);
  // nnd.35 #101: match markers that actually EXIST in the pipeline — the #92 spelling
  // (<toolcall_result>/<toolcall_status>) has zero producers in this repo.
  if (
    s.includes('"tool_result"') ||
    s.includes('"tool_use_id"') ||
    s.includes("<tool_result>") ||
    s.includes("Tool result (")
  ) {
    return true;
  }
  {
    // Translated form: text-only parts whose payload dwarfs human typing.
    const parts = Array.isArray(content) ? content : [content];
    const textOnly = parts.every(
      (p) => !p || typeof p !== "object" || (p as { type?: string }).type === "text"
    );
    if (textOnly && Buffer.byteLength(s, "utf8") > MACHINE_CONTEXT_TURN_BYTES) return true;
  }
  return false;
}

// fork-hook(#92 humanInputHunt): the newest human-authored user message index, searched from the tail
function findLastHumanInputIndex(messages: unknown[]): number {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i] as { role?: string } | null;
    if (!m || m.role !== "user") continue;
    if (isToolResultOnlyUserMessage(m)) continue;
    return i;
  }
  return -1;
}

function shrinkMessageContentPart(part: unknown, textBudget: number): unknown {
  if (!part || typeof part !== "object") return part;
  const record = part as { text?: unknown; content?: unknown };
  // tool_result parts carry their payload in `content` (string or parts[]),
  // text parts in `text` — shrink whichever is a big string.
  if (typeof record.text === "string") {
    return { ...record, text: shrinkStringTail(record.text, textBudget) };
  }
  if (typeof record.content === "string") {
    return { ...record, content: shrinkStringTail(record.content, textBudget) };
  }
  if (Array.isArray(record.content)) {
    return {
      ...record,
      content: record.content.map((p) => shrinkMessageContentPart(p, textBudget)),
    };
  }
  return part;
}

function shrinkMessage(message: unknown, textBudget = TAIL_MESSAGE_TEXT_BYTES): unknown {
  if (!message || typeof message !== "object") return message;
  const content = (message as { content?: unknown }).content;
  if (typeof content === "string") {
    return { ...(message as object), content: shrinkStringTail(content, textBudget) };
  }
  if (Array.isArray(content)) {
    return {
      ...(message as object),
      content: content.map((p) => shrinkMessageContentPart(p, textBudget)),
    };
  }
  return message;
}

/** The messages-tail ladder stage; null when the body has no messages array (caller falls back). */
export function buildMessagesTailArtifactForSizeLimit(
  artifact: CallLogArtifact,
  helpers: CallLogSizeLimitHelpers
) {
  const body = artifact.requestBody;
  const messages =
    body && typeof body === "object" && Array.isArray((body as { messages?: unknown }).messages)
      ? (body as { messages: unknown[] }).messages
      : null;
  if (!messages?.length) return null;

  const lastHumanIdx = findLastHumanInputIndex(messages);
  let start = Math.max(0, messages.length - TAIL_MESSAGES_MAX);
  if (lastHumanIdx >= 0) {
    start = Math.min(start, Math.max(0, lastHumanIdx - 2));
    start = Math.max(start, messages.length - TAIL_MESSAGES_HUNT_LIMIT);
  }
  const tail = messages
    .slice(start)
    .map((m) =>
      shrinkMessage(
        m,
        isToolResultOnlyUserMessage(m) ? TAIL_TOOL_RESULT_TEXT_BYTES : TAIL_MESSAGE_TEXT_BYTES
      )
    );
  const requestBody: Record<string, unknown> = {
    ...(body as Record<string, unknown>),
    messages: tail,
  };
  if (start > 0) {
    // Length-only marker object on the first retained slot, matching the
    // `_omniroute_truncated_array` convention readers already look for.
    requestBody.messages = [
      { _omniroute_truncated_array: true, originalLength: messages.length },
      ...tail,
    ];
  }

  return {
    ...helpers.omitOversizedPipeline(artifact),
    requestBody,
    // The response of a long-session turn is small next to the request; give it
    // the same tail treatment only if it is itself a string that trips the cap.
    responseBody:
      typeof artifact.responseBody === "string"
        ? shrinkStringTail(artifact.responseBody, TAIL_MESSAGE_TEXT_BYTES * 2)
        : artifact.responseBody,
    error: helpers.preserveErrorForSizeLimit(artifact.error),
  };
}
