import { fitThinkingToMaxTokens } from "../../translator/request/openai-to-claude/thinkingBudget.ts";
import { EFFORT_BUDGETS } from "../../services/thinkingBudget.ts";

/**
 * fork-module(#193 claudeVariantDefaults)
 *
 * Claude-wire sibling of applyZaiGlm53OpenAIDefaults. The vendor only knows
 * base model ids, so effort-variant suffixes must translate before the
 * anthropic door sees them. The OpenAI-door pass gates on provider ids
 * (zai/glm-coding-apikey): custom anthropic-compatible GLM connections (fork
 * "glm-cn") miss it entirely and their variant names go out raw → upstream
 * 400. And where that pass DOES apply on this wire (zai), it leaves
 * OpenAI-shaped fields behind — reasoning_effort is not an anthropic param and
 * thinking:{type:"enabled"} without budget_tokens is invalid on Anthropic
 * proper. This pass maps a variant to base + thinking.budget_tokens (the same
 * effort→budget table the openai→claude converter uses), fitted against the
 * model output cap so the max_tokens > budget_tokens contract holds. Base ids
 * return untouched — for glm-cn they already work bare, and for zai the
 * OpenAI-door pass in default.ts has already applied its legacy defaults.
 *
 * `effortModelPattern` is the caller's ZAI_GLM_53_EFFORT_MODEL_PATTERN: injected so this
 * leaf never imports default.ts (cycle) and the pattern keeps a single source. The effort →
 * budget table is upstream's EFFORT_BUDGETS (low/high/max) — nnd.52 replaced a subset copy
 * of it with the single source; the values are unchanged.
 */

function isZaiGlm53ClaudeProvider(provider: string): boolean {
  return provider === "zai" || provider === "glm-coding-apikey" || provider === "glm-cn";
}

export function applyZaiGlm53ClaudeDefaults<T>(
  provider: string,
  model: string,
  body: T,
  effortModelPattern: RegExp
): T {
  if (!isZaiGlm53ClaudeProvider(provider)) return body;
  if (!body || typeof body !== "object" || Array.isArray(body)) return body;

  const record = body as Record<string, unknown>;
  const outboundModel = typeof record.model === "string" ? record.model : model;
  const bareModel = outboundModel.includes("/") ? outboundModel.split("/").pop()! : outboundModel;
  const effortMatch = bareModel.match(effortModelPattern);
  if (!effortMatch) return body;

  const baseModel = effortMatch[1];
  const next: Record<string, unknown> = { ...record };
  next.model = baseModel;
  delete next.reasoning_effort;
  delete next.reasoning;

  const existingThinking =
    record.thinking && typeof record.thinking === "object" && !Array.isArray(record.thinking)
      ? (record.thinking as Record<string, unknown>)
      : null;
  const thinking: Record<string, unknown> = {
    ...(existingThinking || {}),
    type: "enabled",
    clear_thinking: false,
  };
  if (!(typeof thinking.budget_tokens === "number" && thinking.budget_tokens > 0)) {
    thinking.budget_tokens = EFFORT_BUDGETS[effortMatch[2]] ?? EFFORT_BUDGETS.low;
  }
  const fitted = fitThinkingToMaxTokens(
    baseModel,
    Number(next.max_tokens) || 0,
    thinking,
    provider
  );
  next.max_tokens = fitted.maxTokens;
  next.thinking = fitted.thinking ?? thinking;
  return next as T;
}
