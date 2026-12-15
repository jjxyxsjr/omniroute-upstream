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
// The key is the SAME one combo routing already resolves per request
// (resolvePromptCacheAffinityKey: an explicit client key wins, else the
// deterministic prompt-prefix hash), so shard affinity can never diverge from
// the account affinity the routing decision already made. Off unless the
// connection opts in; a request with no resolvable key (nothing cacheable,
// e.g. a first turn without a system prompt) is sent untouched.

import {
  getPromptCacheKeyInject,
  type PromptCacheKeyInjectMode,
} from "@/lib/providers/requestDefaults";
import { resolvePromptCacheAffinityKey } from "../../services/combo/promptCacheAffinity.ts";

/** Volcengine Ark's documented cache-affinity header name. */
export const ARK_PROMPT_CACHE_HEADER = "X-Prompt-Cache-Id";

/** Ctyun documents a 64-character cap on `prompt_cache_key`. */
const MAX_PROMPT_CACHE_KEY_LENGTH = 64;

function resolveMode(providerSpecificData: unknown): PromptCacheKeyInjectMode | undefined {
  return getPromptCacheKeyInject(providerSpecificData);
}

function outboundCacheAffinityKey(body: unknown): string | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const resolution = resolvePromptCacheAffinityKey(body as Record<string, unknown>);
  if (!resolution) return null;
  return resolution.key.slice(0, MAX_PROMPT_CACHE_KEY_LENGTH);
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
