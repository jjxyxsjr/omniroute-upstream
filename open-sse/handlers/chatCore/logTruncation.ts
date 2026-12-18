import {
  getChatLogTextLimit,
  getChatLogMaxDepth,
  getChatLogArrayTailItems,
  getChatLogMaxObjectKeys,
  getChatLogMaxBodyBytes,
} from "@/lib/logEnv";
// fork-hook(#219 callLogFullKeys): flagged keys capture at the raised text/body budgets
import {
  CALL_LOG_FULL_MAX_BODY_BYTES,
  CALL_LOG_FULL_TEXT_LIMIT_CHARS,
} from "@/lib/usage/callLogFullKeys.ts";
import { createHash } from "node:crypto";
import { parseBase64DataUrl } from "../../utils/dataUrl.ts";
import { estimateSizeFast } from "../../utils/estimateSize.ts";

export const MEMORY_EXTRACTION_TEXT_LIMIT = 64 * 1024;

export function capMemoryExtractionText(value: string): string {
  if (value.length <= MEMORY_EXTRACTION_TEXT_LIMIT) return value;
  return value.slice(-MEMORY_EXTRACTION_TEXT_LIMIT);
}

export function truncateChatLogText(value: string, limit = getChatLogTextLimit()): string {
  if (value.length <= limit) return value;
  const head = value.slice(0, Math.floor(limit / 2));
  const tail = value.slice(-Math.ceil(limit / 2));
  return `${head}\n[...truncated ${value.length - limit} chars...]\n${tail}`;
}

/**
 * An oversized `data:image/*;base64,...` URL would otherwise be head/tail
 * truncated into a corrupt half-image that no viewer or decoder can read —
 * dead weight in the persisted log. Replace it with a compact reference:
 * mime, base64 byte count, a 16-hex sha256 fingerprint (stable identity for
 * dedup/correlation across rows) and a 64-char head. Strings under the limit
 * and non-image oversize strings keep their existing behavior.
 */
export function collapseOversizedDataUrlForLog(
  value: string,
  // fork-hook(#219 callLogFullKeys): flagged keys take the raised string budget
  limit = getChatLogTextLimit()
): string | Record<string, unknown> {
  if (value.length <= limit) return value;
  const parsed = parseBase64DataUrl(value, { requireNonEmptyData: false });
  if (!parsed || !/^image\/[-\w.+/]+$/.test(parsed.mediaType)) {
    return truncateChatLogText(value, limit);
  }
  return {
    _omniroute_image_ref: true,
    mime: parsed.mediaType,
    base64Bytes: parsed.data.length,
    sha256: createHash("sha256").update(parsed.data).digest("hex").slice(0, 16),
    head: value.slice(0, 64),
  };
}

export function cloneBoundedChatLogPayload(
  value: unknown,
  depth = 0,
  // fork-hook(#219 callLogFullKeys): recursion carries the flagged-key capture budget
  fullCapture = false
): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") {
    return collapseOversizedDataUrlForLog(
      value,
      fullCapture ? CALL_LOG_FULL_TEXT_LIMIT_CHARS : getChatLogTextLimit()
    );
  }
  if (typeof value !== "object") return value;
  if (depth >= getChatLogMaxDepth()) return "[MaxDepth]";

  const maxTailItems = getChatLogArrayTailItems();

  if (Array.isArray(value)) {
    const retained = value.length > maxTailItems ? value.slice(-maxTailItems) : value;
    // fork-hook(#219 callLogFullKeys): recursion carries the flagged-key budget
    const cloned = retained.map((item) => cloneBoundedChatLogPayload(item, depth + 1, fullCapture));
    if (value.length > maxTailItems) {
      return [
        {
          _omniroute_truncated_array: true,
          originalLength: value.length,
          retainedTailItems: maxTailItems,
        },
        ...cloned,
      ];
    }
    return cloned;
  }

  const result: Record<string, unknown> = {};
  const entries = Object.entries(value as Record<string, unknown>);
  const maxKeys = getChatLogMaxObjectKeys();
  for (const [key, item] of maxKeys > 0 ? entries.slice(0, maxKeys) : entries) {
    // fork-hook(#217 messagesHeadKeep): message arrays are the one place where
    // the dropped head is evidence: the conversation's opening turns (system
    // prompt, first user message) are what a prefix-cache investigation needs,
    // and tail-only retention hides exactly that (#340). Keep a bounded head
    // slice alongside the tail for this key only; every other array keeps the
    // tail-only shape.
    if (key === "messages" && Array.isArray(item) && item.length > maxTailItems) {
      result[key] = cloneBoundedMessagesArray(item, depth + 1, maxTailItems, fullCapture);
      continue;
    }
    // fork-hook(#219 callLogFullKeys): recursion carries the flagged-key budget
    result[key] = cloneBoundedChatLogPayload(item, depth + 1, fullCapture);
  }
  if (maxKeys > 0 && entries.length > maxKeys) {
    result._omniroute_truncated_keys = entries.length - maxKeys;
  }
  return result;
}

/**
 * fork-hook(#217 messagesHeadKeep): head+tail retention for oversized
 * `messages` arrays — the first MESSAGE_HEAD_KEEP entries (system prompt,
 * opening turns) survive alongside the bounded tail. Real entries total
 * maxTailItems (head + tail), plus two small sentinel objects (the truncation
 * marker and the head/tail boundary), so artifact sizes stay bounded (#340).
 */
const MESSAGE_HEAD_KEEP = 3;
function cloneBoundedMessagesArray(
  value: unknown[],
  depth: number,
  maxTailItems: number,
  // fork-hook(#219 callLogFullKeys): head/tail message clones honor the flagged budget
  fullCapture = false
): unknown[] {
  // A tail budget smaller than the head slice shrinks the head, never the budget.
  const headKeep = Math.min(MESSAGE_HEAD_KEEP, maxTailItems);
  const tailItems = Math.max(0, maxTailItems - headKeep);
  const head = value
    .slice(0, headKeep)
    .map((item) => cloneBoundedChatLogPayload(item, depth + 1, fullCapture));
  // slice(-0) would return the whole array — keep an empty tail empty.
  const tail =
    tailItems > 0
      ? value
          .slice(-tailItems)
          .map((item) => cloneBoundedChatLogPayload(item, depth + 1, fullCapture))
      : [];
  return [
    {
      _omniroute_truncated_array: true,
      originalLength: value.length,
      retainedHeadItems: headKeep,
      retainedTailItems: tailItems,
    },
    ...head,
    { _omniroute_head_tail_boundary: true },
    ...tail,
  ];
}

/**
 * Truncate a large object for logging. If its JSON representation exceeds
 * getChatLogMaxBodyBytes() (default 1MB; CHAT_LOG_MAX_BODY_KB env override),
 * return a lightweight summary instead of the full clone. This prevents
 * persistAttemptLogs from holding unbounded references to translatedBody
 * across 17 call sites per request.
 *
 * When the summarized object carries a `tools` definition, re-attach it
 * (bounded via `cloneBoundedChatLogPayload`) so the request-details view can
 * still show which tools were available even though the rest of the payload
 * — including the message history that triggered this summary — is dropped.
 * The reused helper already caps array length, object keys, nesting depth,
 * and string length, so this stays a small, bounded addition rather than a
 * separately-budgeted multi-KB/MB re-clone.
 */
export function truncateForLog(
  value: unknown,
  // fork-hook(#219 callLogFullKeys): flagged keys summarize only past the 16MB budget
  fullCapture = false
): Record<string, unknown> | null | undefined {
  if (value === null || value === undefined) return value as null | undefined;
  if (typeof value !== "object") return value as unknown as Record<string, unknown>;
  const maxBodyBytes = fullCapture ? CALL_LOG_FULL_MAX_BODY_BYTES : getChatLogMaxBodyBytes();
  // Pass maxBodyBytes as the early-exit point — otherwise estimateSizeFast's
  // own default 256KB early-exit caps what it can ever report, silently
  // making any configured threshold above 256KB unreachable (#trunc-limit-config).
  const estimatedSize = estimateSizeFast(value, maxBodyBytes);
  if (estimatedSize <= maxBodyBytes) return value as Record<string, unknown>;
  // Object is too large — return a summary instead of a deep clone
  const obj = value as Record<string, unknown>;
  const summary: Record<string, unknown> = {
    _truncated: true,
    _originalBytes: estimatedSize,
  };
  if (typeof obj.model === "string") summary.model = obj.model;
  if (typeof obj.provider === "string") summary.provider = obj.provider;
  if (Array.isArray(obj.messages)) {
    summary.messageCount = obj.messages.length;
    // fork-hook(#217 messagesHeadKeep): #340 cache forensics — keep the bounded
    // opening turns (system prompt, first user message) even in the summary
    // path; without them a prefix-cache investigation cannot see where the
    // conversation begins.
    if (obj.messages.length > 0) {
      summary.messagesHead = cloneBoundedChatLogPayload(obj.messages.slice(0, 3), 1, fullCapture);
    }
  }
  // Responses API bodies use `input[]`, not `messages[]` (OpenAI-chat/Gemini-only
  // field name) — without this, a large /v1/responses request got summarized
  // with no count at all, leaving the dashboard's "Full Conversation" panel
  // nothing to base its "N messages not shown" placeholder on.
  else if (Array.isArray(obj.input)) summary.messageCount = obj.input.length;
  if (Array.isArray(obj.contents)) summary.contentCount = obj.contents.length;
  if (typeof obj.stream === "boolean") summary.stream = obj.stream;
  if (Array.isArray(obj.tools))
    summary.tools = cloneBoundedChatLogPayload(obj.tools, 0, fullCapture);
  return summary;
}
