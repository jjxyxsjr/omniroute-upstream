// fork-module(#220 cacheBreakpointInject)
// Explicit prompt-cache breakpoints for opt-in openai-compatible lanes whose Chat
// Completions door honors Anthropic-style `cache_control` on content parts.
// Ctyun TokenHub measured 2026-12-16 (GitLab #340 P2): a marked text part writes
// `prompt_tokens_details.created_cache_tokens` and reads back as a deterministic
// hit at 4096-token granularity, while implicit matching alone left a ~10%
// partial-hit layer on the ctyuntext lane. Member clients speak the OpenAI
// protocol and send no markers, so the gateway places them. Opt-in per connection
// via providerSpecificData.requestDefaults.cacheBreakpointInject: "openai-content";
// off (or an invalid value normalized away) = the body goes out untouched.
//
// Placement — up to two of the door's four breakpoints, each on a stable block:
//   - messages[0] when it is the system turn (tail block)   [both modes]
//   - the second-to-last message (tail block)                ["openai-content" only]
// In a tool loop the second-to-last message is exactly the previous request's
// full prefix, so the tail marker turns relay pairs into deterministic hits; it
// also re-writes the new tail turn every request, which is why it is a separate
// mode — if the vendor's cache-creation price reads too high, the connection
// narrows to "openai-system-tail" by config alone, no new image.
// The last message is never marked (the working set changes every turn). Marker
// shape is the no-ttl minimal one — the door's default 5m tier; the 60m tier is
// priced higher and deliberately unused. Skipped when the stable prefix is under
// the door's minimum cacheable size or the conversation has no history to anchor
// on. A body that already carries a marker anywhere is returned byte-untouched:
// the client manages its own cache (same contract as the Claude-door rescue).

import { getCacheBreakpointInject } from "@/lib/providers/requestDefaults";

/** Door's minimum cacheable prefix: hits are quantized at 4096 tokens (P2 probe). */
const MIN_STABLE_PREFIX_TOKENS = 4096;
/** Rough char/4 estimate — the convention of the compression estimators. */
const CHARS_PER_TOKEN = 4;
/** Below this there is no second-to-last turn with history behind it. */
const MIN_MESSAGES = 3;
/** No ttl = the door's default 5m tier (the only probed shape). */
const DEFAULT_CACHE_CONTROL = { type: "ephemeral" } as const;

// Anchored on purpose: only Ctyun's dotted id joins the measured rollout — Ark's
// hyphenated deepseek-v4-1-flash-* ids (a different vendor's price and cache
// behavior) and any future sibling stay unmarked until measured on their own.
const CTYUN_CACHE_BREAKPOINT_MODEL = /(^|\/)deepseek-v4\.1-flash-1017$/i;

type JsonRecord = Record<string, unknown>;

const isRecord = (value: unknown): value is JsonRecord =>
  value !== null && typeof value === "object" && !Array.isArray(value);

function estimateTokens(value: unknown): number {
  try {
    return Math.ceil(JSON.stringify(value).length / CHARS_PER_TOKEN);
  } catch {
    return 0;
  }
}

/** True when any message content part or tool definition already carries a marker
 * (the door takes breakpoints on both; a client that set one manages its own cache). */
function hasAnyCacheControl(body: JsonRecord, messages: readonly unknown[]): boolean {
  const marked = (item: unknown) => isRecord(item) && item.cache_control !== undefined;
  if (Array.isArray(body.tools) && body.tools.some(marked)) return true;
  return messages.some((message) => {
    if (!isRecord(message) || !Array.isArray(message.content)) return false;
    return message.content.some(marked);
  });
}

/**
 * Mark the tail text block of one message's content. String content becomes a
 * single marked text part (the shape the door was probed with); a part array gets
 * the marker on its last non-empty text part. Returns null when there is nothing
 * safe to mark: empty content, or no text part.
 */
function markTailTextBlock(msg: JsonRecord): JsonRecord | null {
  const content = msg.content;
  if (typeof content === "string") {
    if (content.trim() === "") return null;
    return {
      ...msg,
      content: [{ type: "text", text: content, cache_control: DEFAULT_CACHE_CONTROL }],
    };
  }
  if (!Array.isArray(content)) return null;
  for (let i = content.length - 1; i >= 0; i--) {
    const part = content[i];
    if (!isRecord(part) || part.type !== "text") continue;
    if (typeof part.text !== "string" || part.text.trim() === "") continue;
    const next = content.slice();
    next[i] = { ...part, cache_control: DEFAULT_CACHE_CONTROL };
    return { ...msg, content: next };
  }
  return null;
}

/**
 * Place the breakpoints. Copy-on-write: every untouched message keeps its
 * reference, and a body with nothing to mark is returned as the same object.
 */
export function injectCacheBreakpoints<T>(
  body: T,
  providerSpecificData: unknown,
  model?: string | null
): T {
  const mode = getCacheBreakpointInject(providerSpecificData);
  if (mode !== "openai-content" && mode !== "openai-system-tail") return body;
  if (!model || !CTYUN_CACHE_BREAKPOINT_MODEL.test(model)) return body;
  if (!isRecord(body) || !Array.isArray(body.messages)) return body;
  const messages = body.messages;
  if (messages.length < MIN_MESSAGES || hasAnyCacheControl(body, messages)) return body;

  // The stable prefix is everything up to the second-to-last message, tools and
  // system included (the door builds its prefix tree tools → system → messages).
  const stablePrefix = estimateTokens([body.tools ?? null, ...messages.slice(0, -1)]);
  if (stablePrefix < MIN_STABLE_PREFIX_TOKENS) return body;

  const markedSystem =
    isRecord(messages[0]) && messages[0].role === "system" ? markTailTextBlock(messages[0]) : null;
  const tail = mode === "openai-content" ? messages[messages.length - 2] : undefined;
  const markedTail = isRecord(tail) ? markTailTextBlock(tail) : null;
  if (!markedSystem && !markedTail) return body;

  const next = messages.slice();
  if (markedSystem) next[0] = markedSystem;
  if (markedTail) next[messages.length - 2] = markedTail;
  return { ...body, messages: next } as T;
}

/**
 * A custom-JSON connection (executeCustomJson) builds its own payload and never
 * reaches transformRequest, so an opt-in there would be a silent no-op. Refuse
 * loudly instead — the operator asked for something this executor cannot deliver.
 */
export function assertNoCacheBreakpointInjectOnCustomJson(providerSpecificData: unknown): void {
  const mode = getCacheBreakpointInject(providerSpecificData);
  if (!mode) return;
  throw new Error(
    `cacheBreakpointInject="${mode}" is not supported on custom-JSON connections ` +
      `(executeCustomJson bypasses transformRequest); remove requestDefaults.cacheBreakpointInject ` +
      `from this connection or route it through a standard openai-compatible node`
  );
}
