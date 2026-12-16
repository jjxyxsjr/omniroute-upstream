import type { CallLogArtifact } from "./callLogArtifacts.ts";

/**
 * fork-module(#91 messagesTail)
 * Size-limit fallback for oversized chat bodies, plus the artifact cap override.
 *
 * #91: the cap used to be a hardcoded 512KB with no override. Claude-Code-style clients
 * resend the whole session every turn, so the heaviest requests sail past it every time and
 * the size-limit fallback replaced BOTH bodies with a single OMITTED marker — the rows where
 * triage most needs the exchange (long agentic sessions are also where the exotic failures
 * live) were left with zero diagnostic material. Default stays 512KB for upstream parity;
 * OMNIROUTE_CALL_LOG_ARTIFACT_MAX_KB raises it without a rebuild (capped at 16MB so a typo
 * cannot silently turn call_logs into a disk-eater), and the messages-tail stage keeps the
 * newest turns even when the cap trips.
 *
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
type CallLogSizeLimitHelpers = {
  omitOversizedPipeline: (artifact: CallLogArtifact) => CallLogArtifact;
  preserveErrorForSizeLimit: (error: unknown) => unknown;
  // #217 messagesTailHeadKeep: the ladder's real byte cap for this artifact
  // (getArtifactMaxBytes — pipeline rows get the pipeline cap), injected so the
  // head-retention fit-check below measures against exactly the number the
  // ladder will judge the candidate with instead of a duplicated constant.
  maxBytes: () => number;
};

// #91: messages-tail retention for oversized chat bodies. Claude-Code-style clients
// resend the full session every turn, so a >512KB body means "a long conversation", not
// "a pathological prompt". The omission stages would drop the entire exchange; instead keep
// the newest N messages (each individually shrunk to a byte budget) so the last turns of
// the exchange — the part a triaging engineer needs — survive. Head items are replaced by a
// marker object on messages[0] — the same convention truncateForLog uses for arrays.
// #92: a fixed 20-message window misses the newest human turn in real agentic traffic —
// measured on production, 42% of >400KB sessions carry their last human input >60 messages
// from the end (agent tool-call trains run long). The window extends backwards from the
// tail until the newest non-tool-result user message is included (capped), and tool-result
// turns inside the window get a much smaller byte budget than human-authored text (measured
// p50 0.7KB / p90 6.8KB vs 1KB/24KB) so the extension stays inside the same 512KB artifact
// cap.
const TAIL_MESSAGES_MAX = 20;
const TAIL_MESSAGES_HUNT_LIMIT = 150;
const TAIL_MESSAGE_TEXT_BYTES = 8 * 1024;
const TAIL_TOOL_RESULT_TEXT_BYTES = 256;
// #217 messagesTailHeadKeep: head entries kept alongside the tail — same count
// as cloneBoundedMessagesArray's MESSAGE_HEAD_KEEP, so both truncation
// producers speak one shape (first 3 entries + boundary sentinel + tail).
const TAIL_STAGE_HEAD_KEEP = 3;

function shrinkStringTail(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  const marker = "\n[truncated: call log size limit]";
  const budget = maxBytes - Buffer.byteLength(marker, "utf8");
  // Byte-slice from the tail, then trim a possibly split multi-byte sequence.
  const sliced = Buffer.from(text, "utf8").subarray(-budget).toString("utf8");
  const cleanStart = sliced.indexOf(sliced.trimStart()[0] ?? "");
  return `${sliced.slice(cleanStart >= 0 ? cleanStart : 0)}${marker}`;
}

// #217 messagesTailHeadKeep (head direction): retained HEAD texts keep their
// FRONT — the opening of a system prompt is exactly the bytes a prefix-cache
// investigation matches on (#340), and ZCode-style system prompts run tens of
// KB, so a tail-direction shrink of the head would keep the wrong end. Same
// budget numbers as the tail variant; only the kept end differs.
function shrinkStringHead(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  const marker = "\n[head-truncated: call log size limit]";
  const budget = maxBytes - Buffer.byteLength(marker, "utf8");
  // Byte-slice from the head, then trim a possibly split multi-byte sequence
  // that would land at the cut: back up while the byte at the cut is a
  // continuation byte (its sequence started before the cut).
  const buf = Buffer.from(text, "utf8");
  let end = budget;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end -= 1;
  return `${buf.subarray(0, end).toString("utf8")}${marker}`;
}

// A user-role message that only carries machine-generated context — not a human turn. Two
// shapes: native tool_result parts, and the gateway-translated form where the pipeline has
// already flattened tool_result parts into plain text parts (what lands in call_logs is the
// translated intermediate, not the client's original). A >2KB user turn is bulk context by
// the measured distribution (human inputs: p50 1KB / p90 24KB, and the p90 tail is mostly
// pasted documents, not typing) — treat it as machine context for budgeting.
const MACHINE_CONTEXT_TURN_BYTES = 2 * 1024;

// nnd.35 #101: match markers that actually EXIST in the pipeline — the #92 spelling
// (<toolcall_result>/<toolcall_status>) has zero producers in this repo (deep-hunt T1-F4),
// so sub-2KB translated tool turns fell through to the human-input branch. Real markers:
// <tool_result> (kimiToolCallNarration / cursor narration), the "Tool result (" line form,
// and tool_use_id for flattened native shapes.
function isToolResultOnlyUserMessage(message: unknown): boolean {
  if (!message || typeof message !== "object") return false;
  const content = (message as { content?: unknown }).content;
  if (content === undefined) return false;
  const s = JSON.stringify(content);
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

// #92: the newest human-authored user message index, searched from the tail.
function findLastHumanInputIndex(messages: unknown[]): number {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i] as { role?: string } | null;
    if (!m || m.role !== "user") continue;
    if (isToolResultOnlyUserMessage(m)) continue;
    return i;
  }
  return -1;
}

function shrinkMessageContentPart(
  part: unknown,
  textBudget: number,
  shrinkText: (text: string, maxBytes: number) => string = shrinkStringTail
): unknown {
  if (!part || typeof part !== "object") return part;
  const record = part as { text?: unknown; content?: unknown };
  // tool_result parts carry their payload in `content` (string or parts[]),
  // text parts in `text` — shrink whichever is a big string.
  if (typeof record.text === "string") {
    return { ...record, text: shrinkText(record.text, textBudget) };
  }
  if (typeof record.content === "string") {
    return { ...record, content: shrinkText(record.content, textBudget) };
  }
  if (Array.isArray(record.content)) {
    return {
      ...record,
      content: record.content.map((p) => shrinkMessageContentPart(p, textBudget, shrinkText)),
    };
  }
  return part;
}

function shrinkMessage(
  message: unknown,
  textBudget = TAIL_MESSAGE_TEXT_BYTES,
  shrinkText: (text: string, maxBytes: number) => string = shrinkStringTail
): unknown {
  if (!message || typeof message !== "object") return message;
  const content = (message as { content?: unknown }).content;
  if (typeof content === "string") {
    return { ...(message as object), content: shrinkText(content, textBudget) };
  }
  if (Array.isArray(content)) {
    return {
      ...(message as object),
      content: content.map((p) => shrinkMessageContentPart(p, textBudget, shrinkText)),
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
  const buildResult = (msgs: unknown[]) => ({
    ...helpers.omitOversizedPipeline(artifact),
    requestBody: {
      ...(body as Record<string, unknown>),
      messages: msgs,
    },
    // The response of a long-session turn is small next to the request; give it
    // the same tail treatment only if it is itself a string that trips the cap.
    responseBody:
      typeof artifact.responseBody === "string"
        ? shrinkStringTail(artifact.responseBody, TAIL_MESSAGE_TEXT_BYTES * 2)
        : artifact.responseBody,
    error: helpers.preserveErrorForSizeLimit(artifact.error),
  });

  if (start > 0) {
    // #217 messagesTailHeadKeep: the dropped head is evidence — the opening
    // turns (system prompt, first user message) are exactly where a
    // prefix-cache investigation looks (#340), and tail-only retention hides
    // them. Keep the first entries alongside the tail, separated by the same
    // `_omniroute_head_tail_boundary` sentinel cloneBoundedMessagesArray
    // writes, so both truncation producers speak one shape. Head texts are
    // shrunk HEAD-direction (keep the front — that is the bytes forensics
    // matches on) and always at the human 8KB budget: the role-blind
    // machine-context tier is a tail-window classification and would cut a
    // multi-KB system prompt down to 256B.
    const headEnd = Math.min(TAIL_STAGE_HEAD_KEEP, start);
    if (headEnd > 0) {
      const head = messages
        .slice(0, headEnd)
        .map((m) => shrinkMessage(m, TAIL_MESSAGE_TEXT_BYTES, shrinkStringHead));
      const candidate = buildResult([
        {
          _omniroute_truncated_array: true,
          originalLength: messages.length,
          retainedHeadItems: headEnd,
          retainedTailItems: tail.length,
        },
        ...head,
        { _omniroute_head_tail_boundary: true },
        ...tail,
      ]);
      // Fit-guard: the ladder keeps the FIRST stage candidate that fits its
      // cap — a head variant that crossed the cap would make the ladder skip
      // this stage and fall through to bodies-omitted, losing the tail with
      // it. Measure the real candidate against the ladder's own cap and keep
      // the pre-#217 tail-only shape when the head does not fit; the head can
      // therefore never push an artifact over the cap, only use headroom the
      // tail-only variant left unused.
      if (Buffer.byteLength(JSON.stringify(candidate)) <= helpers.maxBytes()) {
        return candidate;
      }
    }
    // Length-only marker object on the first retained slot, matching the
    // `_omniroute_truncated_array` convention readers already look for.
    return buildResult([
      { _omniroute_truncated_array: true, originalLength: messages.length },
      ...tail,
    ]);
  }

  return buildResult(tail);
}
