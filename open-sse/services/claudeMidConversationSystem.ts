/**
 * Mid-conversation system-turn policy for plain `anthropic-compatible-*` connections.
 *
 * The claude → claude passthrough hoists every `role: "system"` turn into the top-level
 * `system` parameter for any provider that is not native `claude`. A client that appends a
 * system notification each turn (environment updates, background notices, `<total_tokens>`
 * budget updates) then grows `system` — the head of the prompt — on every request, so the
 * cached history after it never matches again and the whole conversation is re-written to
 * the cache each turn.
 *
 * Keeping those turns in place is only valid on an upstream that accepts `role: "system"`
 * inside `messages[]`. Many Anthropic-shaped relays (GLM, Kimi, MiniMax endpoints) answer such
 * a body with 400, and whether a relay accepts it is a property of that relay, not of the
 * client: a client does not always send the `mid-conversation-system-2026-04-07` beta even
 * when its relay accepts the shape. So the in-place shape is a per-connection opt-in
 * (`providerSpecificData.keepMidConversationSystem`, default off). The client's own beta is
 * still forwarded when present (applyClientAnthropicBeta, config/anthropicHeaders.ts) and is
 * never invented. Anything else keeps the legacy full hoist.
 *
 * A third per-connection mode, `midConversationSystemMode: "to-user"`, converts the
 * mid-conversation turns to `<system-reminder>`-wrapped user text at their original
 * position instead (convertMidConversationSystemTurnsToUser + foldConvertedReminderUsers-
 * IntoToolResultRuns). It works on relays that reject `role: "system"` in `messages[]`
 * entirely and keeps the prompt head byte-stable; see the module-section comment below.
 */

import { isClaudeCodeCompatibleProvider } from "./claudeCodeCompatible.ts";
import { FORMATS } from "../translator/formats.ts";

/** Per-connection opt-in on providerSpecificData (strict boolean). */
export function keepsMidConversationSystem(providerSpecificData: unknown): boolean {
  return (
    !!providerSpecificData &&
    typeof providerSpecificData === "object" &&
    (providerSpecificData as Record<string, unknown>).keepMidConversationSystem === true
  );
}

/**
 * True when this request should keep its mid-conversation system turns in `messages[]`.
 * Only plain `anthropic-compatible-*` passthrough is covered: native `claude` keeps its own
 * model/shape policy (shouldUseMidConversationSystem) and the CC bridge builds its own body.
 */
export function resolveClaudeMidConversationSystemPolicy({
  provider,
  sourceFormat,
  targetFormat,
  providerSpecificData,
}: {
  provider: string | null | undefined;
  sourceFormat: string | null | undefined;
  targetFormat: string | null | undefined;
  providerSpecificData?: unknown;
}): boolean {
  if (sourceFormat !== FORMATS.CLAUDE || targetFormat !== FORMATS.CLAUDE) return false;
  if (typeof provider !== "string" || !provider.startsWith("anthropic-compatible-")) return false;
  if (isClaudeCodeCompatibleProvider(provider)) return false;
  return keepsMidConversationSystem(providerSpecificData);
}

// ---------------------------------------------------------------------------
// fork-module(#221 midSystemToUser): the third mode, `to-user`.
//
// Converting (instead of hoisting) is the only mode that works on relays that
// reject `role: "system"` inside `messages[]` at all (the `keep` mode's
// precondition), and unlike either hoist it keeps the head of the prompt
// byte-stable across turns, so a client that appends a system notification
// each turn stops invalidating the cached prefix (#340: a ZCode session whose
// injection rounds grew `system` 2→9 blocks held a constant 320-token cache
// hit for 239 turns). The wrap/escape byte forms mirror the client's own
// non-MCS rendering (source.ts wrapSystemReminder / escapeNestedSystemReminderTags)
// so the wire shape equals the shape that same client sends with MCS off.
//
// The opt-in deliberately carries no provider gate: production provider ids are
// heterogeneous (the glm-cn relays fronting claude targetFormat don't carry the
// `anthropic-compatible-` prefix), and a prefix check here silently disabled
// exactly the connections the switch was configured on (review of #221, must-fix 1).
// ---------------------------------------------------------------------------

/** The opt-in lives in requestDefaults (normalized in src/lib/providers/requestDefaults.ts). */
const MID_CONVERSATION_SYSTEM_MODE_TO_USER = "to-user";

const SYSTEM_REMINDER_OPEN_TAG = "<system-reminder>";
const SYSTEM_REMINDER_CLOSE_TAG = "</system-reminder>";
/** Matches the wrapper's own tags, including close/space/case variants — the client's rule. */
const SYSTEM_REMINDER_NESTED_TAG_PATTERN = /<\/?system-reminder\b/gi;

/**
 * Whether this connection's requests should convert mid-conversation system/developer turns
 * to user text. No provider gate: the connection-level `requestDefaults.midConversationSystemMode`
 * key is itself the opt-in (the same channel as `promptCacheKeyInject`), so it fires on any
 * provider id that sets it — plain relay ids like the production `glm-cn` as well as the
 * `anthropic-compatible-*` family. `to-user` wins over the `keep` opt-in when both are set.
 */
export function convertsMidConversationSystemToUser(providerSpecificData: unknown): boolean {
  const requestDefaults =
    !!providerSpecificData &&
    typeof providerSpecificData === "object" &&
    !Array.isArray(providerSpecificData)
      ? (providerSpecificData as Record<string, unknown>).requestDefaults
      : null;
  return (
    !!requestDefaults &&
    typeof requestDefaults === "object" &&
    (requestDefaults as Record<string, unknown>).midConversationSystemMode ===
      MID_CONVERSATION_SYSTEM_MODE_TO_USER
  );
}

/** Neutralises nested wrapper tags exactly like the client's escape (leading `<` only). */
function escapeNestedSystemReminderTags(text: string): string {
  return text.replace(SYSTEM_REMINDER_NESTED_TAG_PATTERN, (tag) => `&lt;${tag.slice(1)}`);
}

/** The client's exact wrapper byte form: newline-joined open tag / body / close tag. */
function wrapSystemReminderText(text: string): string {
  return [
    SYSTEM_REMINDER_OPEN_TAG,
    escapeNestedSystemReminderTags(text),
    SYSTEM_REMINDER_CLOSE_TAG,
  ].join("\n");
}

function isSystemEquivalentRole(role: unknown): boolean {
  const normalized = String(role || "").toLowerCase();
  return normalized === "system" || normalized === "developer";
}

type SplitTextParts = { texts: string[]; otherBlocks: Array<Record<string, unknown>> };

/**
 * Non-empty text parts become reminder text; other blocks ride along unchanged. A
 * `cache_control` marker on a text block is intentionally dropped, not copied: the wrapped
 * replacement is a new block, and cache breakpoints never sit on mid-conversation reminders.
 */
function splitTextParts(content: unknown): SplitTextParts {
  const parts: SplitTextParts = { texts: [], otherBlocks: [] };
  if (typeof content === "string") {
    if (content.length > 0) parts.texts.push(content);
    return parts;
  }
  if (!Array.isArray(content)) return parts;
  for (const block of content as Array<Record<string, unknown>>) {
    if (block?.type === "text" && typeof block.text === "string" && block.text.length > 0) {
      parts.texts.push(block.text);
    } else if (block != null && typeof block === "object") {
      parts.otherBlocks.push({ ...block });
    }
  }
  return parts;
}

/**
 * Converts every non-leading system/developer message in `payload.messages` into a user
 * message at its original position, with the text wrapped in `<system-reminder>` tags.
 * The leading run (index 0 up to the first non-system turn — the system prompt, including
 * a sub-agent's double system head) is left for the regular top-level `system` hoist;
 * directive-only system messages (no text: `content: []` + output_config) are left for
 * the existing directive handling. Non-text blocks inside a converted message are kept
 * after the wrapped text block. Idempotent; deterministic; a no-op on the shared array
 * when there is nothing to convert.
 */
export function convertMidConversationSystemTurnsToUser(payload: Record<string, unknown>): void {
  if (!Array.isArray(payload.messages)) return;
  const messages = payload.messages as Array<{ role?: unknown; content?: unknown }>;
  let leading = 0;
  while (leading < messages.length && isSystemEquivalentRole(messages[leading]?.role)) leading++;
  for (let i = leading; i < messages.length; i++) {
    const message = messages[i];
    if (message == null || typeof message !== "object" || !isSystemEquivalentRole(message.role)) {
      continue;
    }
    const { texts, otherBlocks } = splitTextParts(message.content);
    if (texts.length === 0) continue;
    const wrapped: Array<Record<string, unknown>> = [
      { type: "text", text: wrapSystemReminderText(texts.join("\n\n")) },
      ...otherBlocks,
    ];
    messages[i] = { role: "user", content: wrapped };
  }
}

/** A user message whose content is only fully-wrapped reminder text blocks (converted form). */
function isConvertedReminderUserMessage(message: unknown): boolean {
  if (message == null || typeof message !== "object") return false;
  const record = message as Record<string, unknown>;
  if (record.role !== "user" || !Array.isArray(record.content) || record.content.length === 0) {
    return false;
  }
  return (record.content as Array<Record<string, unknown>>).every(
    (block) =>
      block?.type === "text" &&
      typeof block.text === "string" &&
      block.text.startsWith(SYSTEM_REMINDER_OPEN_TAG) &&
      block.text.endsWith(SYSTEM_REMINDER_CLOSE_TAG)
  );
}

function isPlainUserMessage(message: unknown): boolean {
  if (message == null || typeof message !== "object") return false;
  const record = message as Record<string, unknown>;
  return record.role === "user";
}

/**
 * The fold mutates a user neighbour's content array (push/splice). Anthropic accepts
 * `string | Block[]` for user content, so a string neighbour must be normalized to a
 * one-block array first (semantic parity: the client's serialization layer treats the
 * two shapes the same). Unknown shapes never throw — the fold is skipped and the
 * converted reminder keeps its own position (worst case: nothing folds, never a 500).
 */
function normalizeUserContentForFold(
  message: Record<string, unknown>
): Array<Record<string, unknown>> | null {
  if (Array.isArray(message.content)) {
    return message.content as Array<Record<string, unknown>>;
  }
  if (typeof message.content === "string") {
    const normalized: Array<Record<string, unknown>> = [
      { type: "text", text: message.content },
    ];
    message.content = normalized;
    return normalized;
  }
  return null;
}

/**
 * Anthropic's Messages API requires a tool_result to sit in the user turn that follows its
 * tool_use, with tool_result blocks before text (the client solves the same problem with
 * moveLegacySystemRemindersAfterToolResultRun), and rejects two adjacent user turns. A
 * converted reminder therefore folds into its user neighbour — the tool-result run's turn
 * (reminder appended after its blocks; or spliced after the next turn's leading tool_result
 * run when the reminder precedes it), or a plain-text user turn (the client's Anthropic
 * serialization layer merges adjacent user text the same way). Only wrapped-reminder user
 * messages fold; everything else keeps its position. Deterministic; a no-op without such
 * neighbours.
 */
export function foldConvertedReminderUsersIntoToolResultRuns(
  payload: Record<string, unknown>
): void {
  if (!Array.isArray(payload.messages)) return;
  const messages = payload.messages as Array<Record<string, unknown>>;
  for (let i = 0; i < messages.length; i++) {
    if (!isConvertedReminderUserMessage(messages[i])) continue;
    const reminder = messages[i] as { content: Array<Record<string, unknown>> };
    const previous = i > 0 ? messages[i - 1] : null;
    if (previous != null && isPlainUserMessage(previous)) {
      const target = normalizeUserContentForFold(previous);
      if (target != null) {
        target.push(...reminder.content);
        messages.splice(i, 1);
        i--;
      }
      continue;
    }
    const next = messages[i + 1];
    if (next != null && isPlainUserMessage(next)) {
      const content = normalizeUserContentForFold(next);
      if (content != null) {
        let insertAt = 0;
        while (insertAt < content.length && content[insertAt]?.type === "tool_result") insertAt++;
        content.splice(insertAt, 0, ...reminder.content);
        messages.splice(i, 1);
        i--;
      }
    }
  }
}
