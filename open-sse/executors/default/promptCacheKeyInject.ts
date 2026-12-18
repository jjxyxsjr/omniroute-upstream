// Vendor prompt-cache affinity injection for opt-in openai-compatible lanes:
// some distributed-cache upstreams only achieve prefix-cache shard affinity
// when the request carries the vendor's official routing key — without it the
// request lands on an arbitrary shard and the cached prefix is missed (the
// vendor documents cache hits as best-effort without the key). Two documented
// wire forms, selected per connection via
// providerSpecificData.requestDefaults.promptCacheKeyInject:
//   - "body":   OpenAI-style `prompt_cache_key` body param (Ctyun TokenHub
//               best practice: ≤64 chars, recommends the session id)
//   - "header": Volcengine Ark's `X-Prompt-Cache-Id` header (upstream falls
//               back to regular routing above 15 req/min per id — harmless)
// For requests the routing resolver can key, the key is the SAME one combo
// routing already resolves per request (resolvePromptCacheAffinityKey: an
// explicit client key wins, else the deterministic prompt-prefix hash), so
// shard affinity can never diverge from the account affinity the routing
// decision already made.
//
// #222 single-turn fallback: the routing resolver deliberately returns null
// when the first message is already a user turn (a conversation with no
// system/tools/assistant prefix has nothing reusable to pin an ACCOUNT on).
// That concern belongs to combo routing's account selection and stays
// untouched. The outbound key answers a different question — which vendor
// cache shard the request lands on, not which account sends it — so an opted-in
// connection still sends a key: when the resolver declines and the first turn
// is a user turn, the key is a deterministic hash of that turn's first
// OUTBOUND_SINGLE_TURN_KEY_PREFIX_CHARS characters (text parts only; images
// never enter the hash). Outbound key ≠ routing key by design: the fallback
// hash feeds vendor-side shard grouping only and is never fed back into
// account selection; routing-layer behavior stays byte-identical. Off unless
// the connection opts in; a first user turn with no hashable text is still
// sent untouched.

import { createHash } from "node:crypto";
import {
  getPromptCacheKeyInject,
  type PromptCacheKeyInjectMode,
} from "@/lib/providers/requestDefaults";
import { resolvePromptCacheAffinityKey } from "../../services/combo/promptCacheAffinity.ts";

/** Volcengine Ark's documented cache-affinity header name. */
export const ARK_PROMPT_CACHE_HEADER = "X-Prompt-Cache-Id";

/** Ctyun documents a 64-character cap on `prompt_cache_key`. */
const MAX_PROMPT_CACHE_KEY_LENGTH = 64;

/**
 * #222: fallback hash input cap, in UTF-16 code units (String.prototype.slice).
 * The single-turn family (e.g. app-ontology-engine) embeds a stable task-template
 * head plus a per-request tail in one message; hashing the leading 2048 chars
 * keys identical templates together and keeps the key stable against tail churn.
 * A cut through a surrogate pair is harmless: both halves encode as distinct
 * bytes, and byte-identical requests always produce byte-identical input.
 */
const OUTBOUND_SINGLE_TURN_KEY_PREFIX_CHARS = 2048;

function resolveMode(providerSpecificData: unknown): PromptCacheKeyInjectMode | undefined {
  return getPromptCacheKeyInject(providerSpecificData);
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * The first message in the shapes resolvePromptCacheAffinityKey understands
 * (chat `messages[]` or Responses-form `input` string/array). A role-less
 * first entry mirrors the prefix analyzer, which treats a missing role as
 * "user".
 */
function firstTurn(body: Record<string, unknown>): { role: string; content: unknown } | null {
  if (Array.isArray(body.messages) && body.messages.length > 0) {
    const first = asRecord(body.messages[0]);
    if (!first) return null;
    return { role: typeof first.role === "string" ? first.role : "user", content: first.content };
  }
  if (typeof body.input === "string") return { role: "user", content: body.input };
  if (Array.isArray(body.input) && body.input.length > 0) {
    if (typeof body.input[0] === "string") return { role: "user", content: body.input[0] };
    const first = asRecord(body.input[0]);
    if (!first || typeof first.role !== "string") return null;
    return { role: first.role, content: first.content };
  }
  return null;
}

/**
 * Text-only view of a turn's content: strings pass through; array (multimodal)
 * parts contribute only their `text` fields — image/audio bytes and URLs never
 * enter the hash. Anything else (null/undefined content, non-text parts) is
 * empty, not the literal "null".
 */
function fallbackHashInput(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const part of content) {
    const record = asRecord(part);
    if (record && typeof record.text === "string") parts.push(record.text);
  }
  return parts.join("\n");
}

/**
 * #222 single-turn fallback: a deterministic `omni-<sha256-32>` key derived
 * from the first user turn's leading text, in the exact format and 64-char
 * channel the resolver's keys use. Used ONLY here (outbound injection); the
 * combo routing layer keeps its deliberate no-key verdict for this family.
 */
function singleTurnFallbackKey(body: Record<string, unknown>): string | null {
  const turn = firstTurn(body);
  if (!turn || turn.role !== "user") return null;
  const text = fallbackHashInput(turn.content);
  if (text.length === 0) return null;
  const digest = createHash("sha256")
    .update(text.slice(0, OUTBOUND_SINGLE_TURN_KEY_PREFIX_CHARS))
    .digest("hex");
  return `omni-${digest.slice(0, 32)}`;
}

function outboundCacheAffinityKey(body: unknown): string | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const record = body as Record<string, unknown>;
  // Resolver first (explicit key or prefix hash — byte-identical to pre-#222
  // behavior for everything it can key); the single-turn fallback only fills
  // the cases the resolver deliberately declines.
  const key = resolvePromptCacheAffinityKey(record)?.key ?? singleTurnFallbackKey(record);
  if (!key) return null;
  return key.slice(0, MAX_PROMPT_CACHE_KEY_LENGTH);
}

/**
 * Inject `body.prompt_cache_key` (mode "body"). Copy-on-write; never
 * overwrites a key the client (or an earlier pipeline stage) already set, and
 * leaves the body untouched when no affinity key resolves.
 */
export function injectPromptCacheKeyParam<T>(body: T, providerSpecificData: unknown): T {
  if (resolveMode(providerSpecificData) !== "body") return body;
  if (!body || typeof body !== "object" || Array.isArray(body)) return body;
  const record = body as Record<string, unknown>;
  if (record.prompt_cache_key !== undefined) return body;
  const key = outboundCacheAffinityKey(record);
  if (!key) return body;
  return { ...record, prompt_cache_key: key } as T;
}

/**
 * Set the Ark cache-affinity header (mode "header") in place. Skipped when the
 * header is already present in any casing (an operator customHeaders entry
 * always wins) or when no affinity key resolves.
 *
 * Scope note: connections on the Claude Code protocol (`anthropic-compatible-cc-*`)
 * return from DefaultExecutor.buildHeaders before this runs, so "header" mode is a
 * no-op there; "body" mode still applies via transformRequest.
 */
export function applyPromptCacheKeyHeader(
  headers: Record<string, string>,
  body: unknown,
  providerSpecificData: unknown
): void {
  if (resolveMode(providerSpecificData) !== "header") return;
  const headerNameLower = ARK_PROMPT_CACHE_HEADER.toLowerCase();
  if (Object.keys(headers).some((name) => name.toLowerCase() === headerNameLower)) return;
  const key = outboundCacheAffinityKey(body);
  if (!key) return;
  headers[ARK_PROMPT_CACHE_HEADER] = key;
}

/**
 * A custom-JSON connection (executeCustomJson) builds its own payload and headers
 * and never reaches transformRequest/buildHeaders, so an opt-in there would be a
 * silent no-op. Refuse loudly instead — the operator asked for something this
 * executor cannot deliver.
 */
export function assertNoPromptCacheKeyInjectOnCustomJson(providerSpecificData: unknown): void {
  const mode = resolveMode(providerSpecificData);
  if (!mode) return;
  throw new Error(
    `promptCacheKeyInject="${mode}" is not supported on custom-JSON connections ` +
      `(executeCustomJson bypasses the injection hooks); remove requestDefaults.promptCacheKeyInject ` +
      `from this connection or route it through a standard openai-compatible node`
  );
}
