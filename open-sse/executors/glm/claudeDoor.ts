import { isGlmClaudePassthrough, type GlmTransport } from "../../config/glmProvider.ts";

/**
 * fork-module(#37 claudeDoor)
 * GLM "Claude 门" logic that upstream's glm.ts has no seam for:
 * which wire a body speaks, which door (transport) it may leave by, and what the answer of
 * each door may be judged against. Everything here is a pure decision over its arguments.
 */

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

// fork-hook(#38 claudeShape)
/**
 * True when the request body is already Anthropic/Claude-shaped (safe for the passthrough
 * fast path). OpenAI-shaped bodies — tools wrapped as `{type:"function",function:{...}}`,
 * string/parallel system — must take the openai→claude translation instead (2026-09-05 422
 * incident). (#38)
 */
function looksClaudeShaped(
  record: Record<string, unknown> | null | undefined
): record is Record<string, unknown> {
  if (!record) return false;
  const tools = record.tools;
  if (Array.isArray(tools) && tools.length > 0) {
    const first = tools[0];
    if (!first || typeof first !== "object") return false;
    const firstRec = first as Record<string, unknown>;
    // Claude tools carry a top-level name + input_schema; openai wraps in .function.
    if ("function" in firstRec || !("name" in firstRec)) return false;
  }
  const system = record.system;
  if (typeof system === "string") return false; // openai string system
  return true;
}

// fork-hook(#37 passthroughBody)
/** Passthrough engages only when BOTH layers agree: the connection opted in (psd
 * targetFormat=claude) AND the body really is claude-shaped. (#37/#38) */
export function isGlmClaudePassthroughBody(providerSpecificData: unknown, body: unknown): boolean {
  return isGlmClaudePassthrough(providerSpecificData) && looksClaudeShaped(asRecord(body));
}

// fork-hook(#193 tierDoor)
/**
 * Effort-tier door choice for execute(). The tier table's transport assumes an OpenAI-shaped
 * body; a claude-pinned connection (anthropic passthrough) hands us a claude-shaped body, and
 * the OpenAI coding door rejects its wire form — text blocks happen to be tolerated, image
 * blocks 400 ("messages[0].content[1].type", iid 240 trial live-fire). Such bodies stay on the
 * anthropic door, where the claude-wire variant translation (base id + thinking.budget_tokens,
 * applyZaiGlm53ClaudeDefaults in default/) carries the effort instead. (#193)
 */
export function resolveGlmEffortTierTransport(
  /** Structural twin of glm.ts's module-private GlmEffortTier (only `transport` is read). */
  effortTier: { baseModel: string; effort: string; transport: GlmTransport },
  providerSpecificData: unknown,
  body: unknown
): GlmTransport {
  if (effortTier.transport !== "openai" || isGlmClaudePassthroughBody(providerSpecificData, body)) {
    return "anthropic";
  }
  return "openai";
}

// fork-hook(#194 glmFallbackWire)
/**
 * iid 241 GAP1: the doors are two wires into the SAME account (one quota pool), so a door
 * switch never rescues a quota 429 — and the coding door cannot take a claude-wire body: text
 * blocks happen to be tolerated, image blocks 400 ("content[1].type", the iid 240 production
 * path). Only ride a fallback door whose wire matches the body. (#194)
 */
export function glmFallbackWireMatchesBody(
  fallbackTransport: GlmTransport,
  body: unknown
): boolean {
  return fallbackTransport === "anthropic" || !looksClaudeShaped(asRecord(body));
}

// fork-hook(#208 glmReadinessVerdict)
/**
 * Whether the stream-readiness verdict must judge this response. Under #80 forced upstream
 * streaming, an upstream that answers JSON to a stream:true request (ignores the flag) has no
 * `data:` frames to judge; running the SSE verdict on it turned a complete JSON answer into
 * 502 STREAM_EARLY_EOF (#196②). The exemption is OpenAI-door only: the Anthropic door
 * translates its own stream (finalizeAnthropicTransportResult → translateSseResponse) and has
 * no "stream request answered with JSON" exit — a JSON body there must keep failing the
 * verdict (→ 5xx → door switch when the wire matches). (#208, sibling of upstream PR #21512.)
 */
export function glmNeedsReadinessVerdict(transport: GlmTransport, response: Response): boolean {
  if (transport === "anthropic") return true;
  return (response.headers?.get?.("content-type") || "").toLowerCase().includes("event-stream");
}

// Tripwire (iid 241): an effort-variant id leaving for the wire untranslated is the iid 240
// bug class. Known tiers fold in glm.ts's tier table; anything still variant-shaped at the
// outbound boundary means a NEW variant the tables don't know yet — say it once per id so ops
// sees it in logs before upstream 400s do. (#194/#38)
// fork-hook(#194 variantTripwire)
const VARIANT_LEAK_WARNED = new Set<string>();
export function warnGlmVariantLeakOnce(model: string): void {
  const bare = model.includes("/") ? (model.split("/").pop() as string) : model;
  if (!/^glm-\d/i.test(bare)) return;
  if (!/-(low|high|max|xhigh|medium|ultra)$/i.test(bare)) return;
  if (VARIANT_LEAK_WARNED.has(bare)) return;
  VARIANT_LEAK_WARNED.add(bare);
  console.warn(
    `[TRIPWIRE] glm variant id "${bare}" left untranslated at the wire boundary — extend the tier/translation tables (iid 240 class)`
  );
}
