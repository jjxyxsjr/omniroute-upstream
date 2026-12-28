/**
 * phaseComboSetup — the first extracted phase of handleComboChat (combo.ts).
 *
 * Resolves the per-request combo setup BEFORE dispatch: routing strategy, context-relay
 * config, resilience settings, universal-handoff config, server-side context-cache pinning
 * (which rewrites ctx.body), combo agent middleware (also rewrites ctx.body), the config
 * cascade, the per-target timeout, and the reasoning-token-buffer flag. Behaviour is
 * byte-identical to the inline block it replaces — it just reads/writes via ComboContext.
 *
 * See _tasks/quality/2026-06-19-DESIGN-godfiles-decomposition.md §4.
 */
import { normalizeRoutingStrategy } from "../../../src/shared/constants/routingStrategies.ts";
import {
  resolveContextRelayConfig,
  resolveUniversalHandoffConfig,
  SKIP_UNIVERSAL_HANDOFF_FLAG,
} from "../contextHandoff.ts";
import { getLastSessionModelUsage } from "../../../src/lib/db/contextHandoffs.ts";
import { scopeHandoffSessionId } from "./handoffSessionScope.ts";
import { applyComboAgentMiddleware } from "../comboAgentMiddleware.ts";
import { resolveComboSetupConfig, resolveComboTargetTimeoutMsForCombo } from "../comboConfig.ts";
import { resolveResilienceSettings } from "../../../src/lib/resilience/settings";
import { FETCH_TIMEOUT_MS } from "../../config/constants.ts";
import { COMBO_LOOP_SAFETY_TIMEOUT_MS } from "./comboPredicates.ts";
import { deriveComboSessionKey } from "./autoStrategy.ts";
import type { ComboContext } from "./context.ts";
import { resolveComboStartupBudgetMs } from "./comboPredicates.ts";
import { getStrategyTraits } from "./strategyRegistry.ts";

export interface ComboSetup {
  strategy: ReturnType<typeof normalizeRoutingStrategy>;
  relayConfig: ReturnType<typeof resolveContextRelayConfig> | null;
  resilienceSettings: ReturnType<typeof resolveResilienceSettings>;
  universalHandoffConfig: ReturnType<typeof resolveUniversalHandoffConfig>;
  effectiveSessionId: string | null;
  pinnedModel: string | null;
  pinnedModelUsedAtMs: number | null;
  pinnedModelSinceMs: number | null;
  clientRequestedStream: boolean;
  config: ReturnType<typeof resolveComboSetupConfig>;
  comboTargetTimeoutMs: number;
  comboTimeoutMs: number;
  comboSafetyTimeoutMs: number;
  reasoningTokenBufferEnabled: boolean;
}

/**
 * Server-side context cache pinning (replaces the <omniModel> tag roundtrip): re-pins the
 * combo to the model used last for this session via session_model_history — no client-side
 * tag injection, no visible output pollution. Rewrites ctx.body when a model is pinned.
 *
 * #3825: when the client sends no session id (most OpenAI-compatible clients), fall back to a
 * stable conversation fingerprint derived from the body so the combo still re-pins across
 * turns. ONLY engaged when context_cache_protection is truthy — when off, behaviour is
 * unchanged (combos rotate as before, no pin read/write, no <omniModel> tag).
 *
 * Extracted from phaseComboSetup to keep that function under the complexity ceiling and to
 * further the combo god-file decomposition.
 */
function resolveContextCachePin(ctx: ComboContext): {
  effectiveSessionId: string | null;
  pinnedModel: string | null;
  pinnedModelUsedAtMs: number | null;
  pinnedModelSinceMs: number | null;
} {
  const { combo, relayOptions, log } = ctx;
  const effectiveSessionId: string | null = combo.context_cache_protection
    ? scopeHandoffSessionId(
        relayOptions?.sessionId ?? deriveComboSessionKey(ctx.body),
        relayOptions?.apiKeyId
      )
    : null;
  const emptyPin = {
    effectiveSessionId,
    pinnedModel: null,
    pinnedModelUsedAtMs: null,
    pinnedModelSinceMs: null,
  };
  if (
    !combo.context_cache_protection ||
    !effectiveSessionId ||
    (ctx.body as Record<string, unknown>)?.[SKIP_UNIVERSAL_HANDOFF_FLAG]
  ) {
    return emptyPin;
  }
  const usage = getLastSessionModelUsage(effectiveSessionId, combo.name);
  if (!usage?.modelStr) return emptyPin;

  const pinnedModel = usage.modelStr;
  ctx.body = { ...ctx.body, model: pinnedModel };
  const { usedAtMs: pinnedModelUsedAtMs = null, sinceMs: pinnedModelSinceMs = null } = usage;
  log.info("COMBO", `[#401] Context cache: pinned model=${pinnedModel} (server-side)`);
  return { effectiveSessionId, pinnedModel, pinnedModelUsedAtMs, pinnedModelSinceMs };
}

export function phaseComboSetup(ctx: ComboContext): ComboSetup {
  const { combo, settings, relayOptions } = ctx;

  const strategy = normalizeRoutingStrategy(combo.strategy || "priority");
  const relayConfig = getStrategyTraits(strategy).contextRelay
    ? resolveContextRelayConfig(relayOptions?.config || null)
    : null;

  const resilienceSettings = settings
    ? resolveResilienceSettings(settings)
    : resolveResilienceSettings(null);

  const universalHandoffConfig = resolveUniversalHandoffConfig(
    (combo.universal_handoff || combo.universalHandoff) as
      Record<string, unknown> | null | undefined,
    relayOptions?.universalHandoffConfig as Record<string, unknown> | null | undefined
  );

  // Server-side context cache pinning (rewrites ctx.body when a model is pinned).
  const { effectiveSessionId, pinnedModel, pinnedModelUsedAtMs, pinnedModelSinceMs } =
    resolveContextCachePin(ctx);

  // ── Combo Agent Middleware (#399 + #401) ────────────────────────────────
  // Apply system_message override, tool_filter_regex.
  // Context cache pinning is handled above via session_model_history.
  const { body: agentBody } = applyComboAgentMiddleware(
    ctx.body,
    combo,
    "" // provider/model not yet known — resolved per-model in loop
  );
  ctx.body = agentBody;

  const clientRequestedStream = ctx.body?.stream === true;

  // Use config cascade before dispatch so all strategies, pinned context routes,
  // and round-robin targets share the same timeout policy.
  const config = resolveComboSetupConfig(combo, settings);
  const comboTargetTimeoutMs = resolveComboTargetTimeoutMsForCombo(
    config,
    FETCH_TIMEOUT_MS,
    strategy,
    resilienceSettings.comboCooldownWait
  );
  // nnd.23 ①: wake the dormant rotation cutoff with the startup-budget
  // default (per-combo config still wins; see comboPredicates).
  // #429 (504 first-byte, 12-28): the nnd.23 docstring promised the default
  // wake-up never arms the LETHAL loop-safety timer ("the safety floor stays at
  // COMBO_LOOP_SAFETY_TIMEOUT_MS via Math.max — in-flight attempts are
  // untouched"), but the resolved value flowed into the single comboTimeoutMs
  // field whose force-terminate timer treats any positive value as lethal. A
  // target stuck in a pre-first-byte executor wait (12-28: 20 member 504s, all
  // exactly 240s, 0/24 targets attempted) was killed by the startup budget
  // before any fallback lane could be tried. Split the roles: comboTimeoutMs
  // stays the rotation cutoff (default wake-up included); the lethal safety
  // timer uses the explicit operator value only, else the 10-min floor — same
  // shape roundRobinCombo's G4 safety already has.
  const explicitComboTimeoutMs = config.comboTimeoutMs || 0;
  const comboTimeoutMs = explicitComboTimeoutMs || resolveComboStartupBudgetMs();
  // fork-module(#429 comboSafetyFloorSplit): explicit budget is lethal; the default
  // floors at COMBO_LOOP_SAFETY_TIMEOUT_MS (round-robin G4 parity).
  const comboSafetyTimeoutMs =
    explicitComboTimeoutMs > 0 ? explicitComboTimeoutMs : COMBO_LOOP_SAFETY_TIMEOUT_MS;
  const reasoningTokenBufferEnabled = config.reasoningTokenBufferEnabled !== false;

  return {
    strategy,
    relayConfig,
    resilienceSettings,
    universalHandoffConfig,
    effectiveSessionId,
    pinnedModel,
    pinnedModelUsedAtMs,
    pinnedModelSinceMs,
    clientRequestedStream,
    config,
    comboTargetTimeoutMs,
    comboTimeoutMs,
    comboSafetyTimeoutMs,
    reasoningTokenBufferEnabled,
  };
}
