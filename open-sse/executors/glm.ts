import { randomUUID } from "node:crypto";
import type { KeyHealth } from "../services/apiKeyRotator.ts";

import { DefaultExecutor } from "./default.ts";
import {
  applyConfiguredUserAgent,
  mergeAbortSignals,
  mergeUpstreamExtraHeaders,
  type CountTokensInput,
  type ExecuteInput,
  type ProviderCredentials,
} from "./base.ts";
import {
  buildGlmBaseHeaders,
  buildGlmChatUrl,
  buildGlmCodingHeaders,
  buildGlmCountTokensUrl,
  GLM_COUNT_TOKENS_TIMEOUT_MS,
  type GlmTransport,
  getGlmTransport,
  isGlmClaudePassthrough,
} from "../config/glmProvider.ts";
import {
  directFetchWithBoundedResponseStart,
  isDirectResponseStartTimeout,
  resolveDirectHeadersTimeoutMs,
  resolveNonStreamTotalBudgetMs,
} from "../utils/directResponseStartTimeout.ts";
import { applyProviderRequestDefaults } from "../services/providerRequestDefaults.ts";
import { stripUnsupportedParams } from "../translator/paramSupport.ts";
import { getRotatingApiKey } from "../services/apiKeyRotator.ts";
import { CLAUDE_CLI_STAINLESS_PACKAGE_VERSION } from "../config/anthropicHeaders.ts";
import {
  getRuntimeVersion,
  normalizeStainlessArch,
  normalizeStainlessPlatform,
} from "../config/providerHeaderProfiles.ts";
import { translateNonStreamingResponse } from "../handlers/responseTranslator.ts";
import { translateRequest } from "../translator/index.ts";
import { FORMATS } from "../translator/formats.ts";
import { createSSETransformStreamWithLogger } from "../utils/stream.ts";
import { ensureStreamReadiness } from "../utils/streamReadiness.ts";
import { applyReasoningEffortRecovery } from "./base/reasoningEffortRecovery.ts";
import { applyFieldDowngradeRecovery } from "./base/fieldDowngradeRecovery.ts";
import { readBodyReasoningEffort, writeBodyReasoningEffort } from "./base/reasoningEffort.ts";
import {
  clampToLearned,
  getLearnedReasoningEffort,
} from "../services/learnedReasoningEffortCaps.ts";
import {
  STREAM_READINESS_MAX_TIMEOUT_MS,
  STREAM_READINESS_TIMEOUT_MS,
} from "../config/constants.ts";
import { EFFORT_BUDGETS, THINKING_LEVEL_MAP } from "../services/thinkingBudget.ts";
import { resolveSuppressThinkClose, THINKING_MARKER_HEADER } from "../utils/thinkCloseMarker.ts";

type JsonRecord = Record<string, unknown>;
type GlmExecuteResult = Awaited<ReturnType<DefaultExecutor["execute"]>> & {
  targetFormat?: string;
};

function asRecord(value: unknown): JsonRecord | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonRecord) : null;
}

function getEffectiveKey(credentials: ProviderCredentials): string {
  const extraKeys = (credentials.providerSpecificData?.extraApiKeys as string[] | undefined) ?? [];
  if (credentials.apiKey && credentials.connectionId && extraKeys.length > 0) {
    return getRotatingApiKey(credentials.connectionId, credentials.apiKey, extraKeys);
  }
  return credentials.apiKey || credentials.accessToken || "";
}

export type GlmEffortLevel = "low" | "high" | "max";

type GlmEffortTier = {
  baseModel: string;
  effort: GlmEffortLevel;
  /** Transport where the upstream honors the effort selector for this family. */
  transport: GlmTransport;
};

/**
 * GLM-5.2 effort tiers (glm-5.2-high/-max) route exclusively through the
 * Anthropic transport, where Zhipu maps Claude Code effort selectors (high/max)
 * to reasoning intensity. The base model ID sent upstream is always "glm-5.2".
 *
 * GLM-5.3 replaced tier endpoints with a documented `reasoning_effort` request
 * parameter (low|high|max, default max) on the coding chat/completions endpoint,
 * so its tiers stay on the OpenAI transport and inject `reasoning_effort` +
 * `thinking.type=enabled` (5.3 no longer accepts thinking disabled).
 *
 * https://docs.z.ai/devpack/latest-model
 * https://docs.z.ai/guides/llm/glm-5.3
 */
/**
 * Effort-tier door choice for execute(). The tier table's transport assumes an
 * OpenAI-shaped body; a claude-pinned connection (anthropic passthrough) hands
 * us a claude-shaped body, and the OpenAI coding door rejects its wire form —
 * text blocks happen to be tolerated, image blocks 400
 * ("messages[0].content[1].type", iid 240 trial live-fire). Such bodies stay on
 * the anthropic door, where the claude-wire variant translation (base id +
 * thinking.budget_tokens, applyZaiGlm53ClaudeDefaults in default.ts) carries
 * the effort instead.
 */
export function resolveGlmEffortTierTransport(
  effortTier: GlmEffortTier,
  providerSpecificData: unknown,
  body: unknown
): GlmTransport {
  if (
    effortTier.transport !== "openai" ||
    (isGlmClaudePassthrough(providerSpecificData) && looksClaudeShaped(asRecord(body)))
  ) {
    return "anthropic";
  }
  return "openai";
}

function parseGlmEffortTier(model: string): GlmEffortTier | null {
  // Routing may stamp the resolved target id ("glm-cn/glm-5.3-flash-high");
  // the tier table keys on the bare id.
  const bare = model.includes("/") ? (model.split("/").pop() as string) : model;
  return parseGlmEffortTierBare(bare);
}

/** @internal test seam — the tier table keyed on the bare model id. */
export function __testParseGlmEffortTier(model: string): GlmEffortTier | null {
  return parseGlmEffortTier(model);
}

function parseGlmEffortTierBare(bare: string): GlmEffortTier | null {
  switch (bare) {
    case "glm-5.2-high":
      return { baseModel: "glm-5.2", effort: "high", transport: "anthropic" };
    case "glm-5.2-max":
      return { baseModel: "glm-5.2", effort: "max", transport: "anthropic" };
    case "glm-5.3-high":
      return { baseModel: "glm-5.3", effort: "high", transport: "openai" };
    case "glm-5.3-low":
      return { baseModel: "glm-5.3", effort: "low", transport: "openai" };
    case "glm-5.3-max":
      return { baseModel: "glm-5.3", effort: "max", transport: "openai" };
    case "glm-5.3-flash-high":
      return { baseModel: "glm-5.3-flash", effort: "high", transport: "openai" };
    case "glm-5.3-flash-low":
      return { baseModel: "glm-5.3-flash", effort: "low", transport: "openai" };
    case "glm-5.3-flash-max":
      return { baseModel: "glm-5.3-flash", effort: "max", transport: "openai" };
    default:
      return null;
  }
}

/**
 * Detects GLM models that support deep thinking (5.2+).
 * These models share a single max_tokens budget for reasoning + response
 * (Z.AI does not document a separate thinking budget). When the client
 * doesn't explicitly request max_tokens, we default to the model's full
 * output capacity so reasoning isn't truncated by a low generic default.
 *
 * To add future models (e.g. glm-5.3, glm-5.4), just extend the regex.
 * https://docs.z.ai/guides/overview/concept-param
 */
const GLM_THINKING_MODEL_PATTERN = /^glm-5\.(?:[2-9]|\d{2,})/i;
const GLM_53_OR_HIGHER_PATTERN = /^glm-5\.(?:[3-9]|\d{2,})/i;

function isGlmThinkingModel(model: string): boolean {
  return GLM_THINKING_MODEL_PATTERN.test(model);
}

/**
 * Z.AI's official max output for GLM-5.2+ is 131072 tokens (128K).
 * This budget covers BOTH reasoning and the final response.
 * https://z.ai/blog/glm-5.2
 */
const GLM_THINKING_DEFAULT_MAX_TOKENS = 131072;

// Anthropic thinking contract, which Z.ai's /api/anthropic endpoint enforces:
// budget_tokens >= 1024 and max_tokens > budget_tokens.
const GLM_ANTHROPIC_MIN_THINKING_BUDGET = 1024;
const GLM_ANTHROPIC_MIN_RESPONSE_ROOM = 1024;

/**
 * Z.ai's Anthropic endpoint rejects `thinking: { type: "enabled" }` without
 * `budget_tokens` (HTTP 400 "missing field budget_tokens"). A client budget is
 * kept as-is; a missing one comes from the effort tier's level budget
 * (THINKING_LEVEL_MAP: high 24576, max 131072) or the medium effort budget for
 * non-tier models, clamped so max_tokens keeps room for the answer. When
 * max_tokens cannot fit the minimum budget, thinking is dropped instead of being
 * sent invalid (same rule as fitThinkingToMaxTokens in the Claude translator).
 */
function ensureGlmAnthropicThinkingBudget(record: JsonRecord, effort: GlmEffortLevel | null) {
  const thinking = asRecord(record.thinking);
  if (thinking?.type !== "enabled") return;
  const clientBudget = Number(thinking.budget_tokens);
  if (Number.isFinite(clientBudget) && clientBudget > 0) return;

  let budget = effort ? THINKING_LEVEL_MAP[effort] : EFFORT_BUDGETS.medium;
  const maxTokens = Number(record.max_tokens);
  if (Number.isFinite(maxTokens) && maxTokens > 0) {
    budget = Math.min(budget, Math.floor(maxTokens) - GLM_ANTHROPIC_MIN_RESPONSE_ROOM);
  }
  if (budget < GLM_ANTHROPIC_MIN_THINKING_BUDGET) {
    delete record.thinking;
    return;
  }
  record.thinking = { ...thinking, budget_tokens: budget };
}

function applyGlmRequestDefaults(
  body: unknown,
  defaults?: JsonRecord | null,
  clientThinkingType?: unknown
): unknown {
  const record = asRecord(body);
  if (!record || !defaults) return body;

  const next = { ...(applyProviderRequestDefaults(record, defaults) as JsonRecord) };
  const thinkingType = typeof defaults.thinkingType === "string" ? defaults.thinkingType : null;

  // Apply the connection default only when the client did not set a thinking
  // type of its own; other thinking fields are merged and preserved.
  if (
    thinkingType &&
    clientThinkingType === undefined &&
    (next.thinking === undefined || asRecord(next.thinking))
  ) {
    next.thinking = { ...asRecord(next.thinking), type: thinkingType };
  }

  return next;
}

function hasTools(body: unknown): boolean {
  const record = asRecord(body);
  return Array.isArray(record?.tools) && record.tools.length > 0;
}

/**
 * True when the request body is already Anthropic/Claude-shaped (safe for the
 * passthrough fast path). OpenAI-shaped bodies — tools wrapped as
 * `{type:"function",function:{...}}`, string/parallel system — must take the
 * openai→claude translation instead (2026-09-05 422 incident).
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

// Tripwire (iid 241): an effort-variant id leaving for the wire untranslated is
// the iid 240 bug class. Known tiers fold above; anything still variant-shaped
// at the outbound boundary means a NEW variant the tables don't know yet — say
// it once per id so ops sees it in logs before upstream 400s do.
const VARIANT_LEAK_WARNED = new Set<string>();
function warnGlmVariantLeakOnce(model: string): void {
  const bare = model.includes("/") ? (model.split("/").pop() as string) : model;
  if (!/^glm-\d/i.test(bare)) return;
  if (!/-(low|high|max|xhigh|medium|ultra)$/i.test(bare)) return;
  if (VARIANT_LEAK_WARNED.has(bare)) return;
  VARIANT_LEAK_WARNED.add(bare);
  console.warn(
    `[TRIPWIRE] glm variant id "${bare}" left untranslated at the wire boundary — extend the tier/translation tables (iid 240 class)`
  );
}

function isRetryableGlmFallbackStatus(status: number): boolean {
  return status === 404 || status === 408 || status === 409 || status === 429 || status >= 500;
}

function isRetryableGlmFallbackError(error: unknown): boolean {
  if (!error) return false;
  const err = error instanceof Error ? error : new Error(String(error));
  if (err.name === "AbortError") return false;
  // nnd.14 完成优先: 首字节死线超时不再换门/换号重试——重试只会重做长生成并放大上游负载
  // (2026-09-03 风暴: 45s×4 轮重试 = 3-6 分钟用户死寂)。快速失败交给客户端决策。
  if (isDirectResponseStartTimeout(error)) return false;
  return true;
}

function cloneHeaders(headers: Headers): Headers {
  const next = new Headers();
  headers.forEach((value, key) => next.set(key, value));
  return next;
}

function isJsonResponse(response: Response): boolean {
  return (response.headers.get("content-type") || "").toLowerCase().includes("application/json");
}

async function translateAnthropicJsonResponse(response: Response): Promise<Response> {
  const parsed = await response.json().catch(() => null);
  const translated = response.ok
    ? translateNonStreamingResponse(parsed, FORMATS.CLAUDE, FORMATS.OPENAI)
    : translateAnthropicJsonError(parsed);
  const headers = cloneHeaders(response.headers);
  headers.set("content-type", "application/json");
  headers.delete("content-length");
  return new Response(JSON.stringify(translated), {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function translateAnthropicJsonError(parsed: unknown): JsonRecord {
  const root = asRecord(parsed) || {};
  const error = asRecord(root.error) || root;
  const message =
    typeof error.message === "string" && error.message.trim()
      ? error.message
      : typeof root.message === "string" && root.message.trim()
        ? root.message
        : "GLM Anthropic transport error";
  const type =
    typeof error.type === "string" && error.type.trim()
      ? error.type
      : typeof root.type === "string" && root.type.trim()
        ? root.type
        : "upstream_error";

  return {
    error: {
      message,
      type,
    },
  };
}

/** 64 KB queue budget for GLM streaming (#12179, wired through in #12925). */
const GLM_STREAM_BUFFER_BYTES = 65536;

export function translateSseResponse(
  response: Response,
  provider: string,
  model: string,
  suppressThinkClose: boolean = false,
  streamBufferBytes: number = GLM_STREAM_BUFFER_BYTES
): Response {
  if (!response.body) return response;
  // GLM is a high-throughput provider: a 64 KB queue budget keeps provider ->
  // client pacing ahead of the model's emission rate. #12179 asked for this by
  // passing a 16th positional the helper did not take (a TS2554 that never
  // reached the TransformStream); the helper now accepts it in slot 18
  // (#12925). The outer request owns pending cleanup; this adapter only translates.
  const transform = createSSETransformStreamWithLogger(
    FORMATS.CLAUDE,
    FORMATS.OPENAI,
    provider,
    null,
    null,
    model,
    null,
    null,
    null,
    null,
    null,
    false,
    suppressThinkClose,
    undefined,
    undefined,
    undefined,
    null,
    streamBufferBytes,
    false
  );
  const headers = cloneHeaders(response.headers);
  headers.set("content-type", "text/event-stream");
  headers.delete("content-length");
  return new Response(response.body.pipeThrough(transform), {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export class GlmExecutor extends DefaultExecutor {
  constructor(provider = "glm") {
    super(provider);
  }

  buildUrl(
    _model: string,
    _stream: boolean,
    _urlIndex = 0,
    credentials: ProviderCredentials | null = null
  ) {
    const primaryTransport = getGlmTransport(credentials?.providerSpecificData);
    const transport =
      _urlIndex === 1 ? (primaryTransport === "openai" ? "anthropic" : "openai") : primaryTransport;
    return buildGlmChatUrl(credentials?.providerSpecificData, transport, this.config.baseUrl);
  }

  buildCountTokensUrl(_model: string, credentials: ProviderCredentials | null = null) {
    return buildGlmCountTokensUrl(credentials?.providerSpecificData, this.config.baseUrl);
  }

  getCountTokensTimeoutMs() {
    return GLM_COUNT_TOKENS_TIMEOUT_MS;
  }

  buildHeaders(
    credentials: ProviderCredentials,
    stream = true,
    _clientHeaders?: Record<string, string> | null,
    _model?: string,
    _health?: unknown,
    _body?: unknown
  ): Record<string, string> {
    const transport: GlmTransport = getGlmTransport(credentials.providerSpecificData);
    if (transport === "openai") {
      return buildGlmCodingHeaders(getEffectiveKey(credentials), stream);
    }

    return {
      ...buildGlmBaseHeaders(getEffectiveKey(credentials), stream),
      "X-Stainless-Arch": normalizeStainlessArch(),
      "X-Stainless-OS": normalizeStainlessPlatform(),
      "X-Stainless-Runtime-Version": getRuntimeVersion(),
      "X-Stainless-Package-Version": CLAUDE_CLI_STAINLESS_PACKAGE_VERSION,
      "X-Claude-Code-Session-Id": randomUUID(),
      "x-client-request-id": randomUUID(),
    };
  }

  transformRequest(
    model: string,
    body: unknown,
    stream: boolean,
    credentials: ProviderCredentials
  ) {
    const clientThinkingType = asRecord(asRecord(body)?.thinking)?.type;
    const cleanedBody = super.transformRequest(model, body, stream, credentials);
    return applyGlmRequestDefaults(
      cleanedBody,
      this.config.requestDefaults as JsonRecord | null,
      clientThinkingType
    );
  }

  transformForTransport(
    model: string,
    body: unknown,
    stream: boolean,
    credentials: ProviderCredentials,
    transport: GlmTransport
  ) {
    const effortTier = parseGlmEffortTier(model);
    const effectiveModel = effortTier ? effortTier.baseModel : model;

    const transformed = this.transformRequest(effectiveModel, body, stream, credentials);
    const record = asRecord(transformed);
    if (record?.model) warnGlmVariantLeakOnce(String(record.model));

    // #7364: unlike DefaultExecutor.execute() (default.ts), GlmExecutor.execute()
    // never calls the base execute() loop — it drives its own fetch via
    // executeTransport()/transformForTransport() — so stripUnsupportedParams()
    // (normally applied at default.ts's execute() call site) never ran for GLM
    // requests. Without this call, a STRIP_RULES clamp entry for provider "glm"
    // (e.g. the glm-4.6v max_tokens ceiling) would be silently dead code.
    if (record) stripUnsupportedParams(this.provider, effectiveModel, record);

    // Ensure upstream receives the base model ID, not the effort-suffixed alias
    if (record && effortTier) {
      record.model = effectiveModel;
    }

    // GLM-5.2+ models share a single max_tokens budget for reasoning + response.
    // When the client doesn't explicitly set max_tokens, default to the model's
    // full output capacity (131072) so deep reasoning isn't truncated by the
    // generic translator defaults (64000 for Anthropic, 16384 for OpenAI).
    // This acts as the "transparent proxy override" described in Z.AI's own
    // Terminal-Bench evaluation methodology.
    // https://huggingface.co/blog/zai-org/glm-52-blog
    if (record && isGlmThinkingModel(effectiveModel)) {
      const clientBody = asRecord(body);
      const clientMaxTokens = clientBody?.max_tokens ?? clientBody?.max_completion_tokens;
      if (!clientMaxTokens) {
        record.max_tokens = GLM_THINKING_DEFAULT_MAX_TOKENS;
      }
    }

    if (transport === "openai") {
      // GLM-5.3+ rejects thinking.type "disabled". Ensure thinking is enabled
      // when targeting GLM-5.3 or higher.
      if (record && GLM_53_OR_HIGHER_PATTERN.test(effectiveModel)) {
        const existingThinking = asRecord(record.thinking);
        if (existingThinking?.type === "disabled") {
          record.thinking = { ...existingThinking, type: "enabled" };
        }
      }

      // GLM-5.3 effort tiers: inject the documented `reasoning_effort` param and
      // force thinking on — 5.3 rejects thinking.type "disabled", and an effort
      // tier without thinking would silently drop the selector upstream.
      if (record && effortTier && effortTier.transport === "openai") {
        const existingThinking = asRecord(record.thinking);
        record.thinking = { ...existingThinking, type: "enabled" };
        record.reasoning_effort = effortTier.effort;
      }
      if (record && stream && hasTools(record) && record.tool_stream === undefined) {
        return { ...record, tool_stream: true };
      }
      return transformed;
    }

    // Claude passthrough (psd.targetFormat="claude"): a claude-shaped body (chatCore already
    // resolved targetFormat=claude for direct requests) goes to the Anthropic door untouched —
    // translating openai→claude here would be a lossy double roundtrip. But combo leaves and
    // other paths can still hand us an OPENAI-shaped body (the executor is the translation
    // point for those) — passing those through raw sends openai tools to the Anthropic door
    // and upstream 422s (2026-09-05 incident: tools[0].name missing). Shape-detect instead
    // of trusting the flag alone.
    if (isGlmClaudePassthrough(credentials.providerSpecificData) && looksClaudeShaped(record)) {
      const existingThinking = asRecord(record.thinking);
      if (
        existingThinking &&
        existingThinking.type !== "enabled" &&
        existingThinking.type !== "disabled"
      ) {
        record.thinking = { ...existingThinking, type: "enabled" };
      }
      if (effortTier) record.effort = effortTier.effort;
      return transformed;
    }

    const translated = translateRequest(
      FORMATS.OPENAI,
      FORMATS.CLAUDE,
      effectiveModel,
      { ...(record ?? {}), _disableToolPrefix: true },
      stream,
      credentials,
      this.provider,
      null,
      { preserveCacheControl: false }
    );

    // Inject effort and thinking for the Anthropic transport.
    // Zhipu's Anthropic endpoint requires thinking.type=enabled to emit
    // thinking_delta blocks in the SSE response. Without it, reasoning is
    // not surfaced and clients see no thinking content.
    // The effort-2025-11-24 beta header (in GLM_ANTHROPIC_BETA) carries
    // the high/max intensity selector.
    if (effortTier) {
      const translatedRecord = asRecord(translated);
      if (translatedRecord) {
        translatedRecord.effort = effortTier.effort;
        // Zhipu's Anthropic endpoint only supports thinking.type
        // "enabled"/"disabled" — not "adaptive". Clients like Claude Code
        // default to "adaptive" for reasoning models, so force "enabled"
        // here while preserving any other fields (e.g. budget_tokens).
        const existingThinking = asRecord(translatedRecord.thinking);
        if (!existingThinking || existingThinking.type !== "enabled") {
          translatedRecord.thinking = {
            ...existingThinking,
            type: "enabled",
          };
        }
      }
    }

    const anthropicBody = asRecord(translated);
    if (anthropicBody) {
      ensureGlmAnthropicThinkingBudget(anthropicBody, effortTier?.effort ?? null);
    }

    return translated;
  }

  private async executeTransport(
    input: ExecuteInput,
    transport: GlmTransport
  ): Promise<GlmExecuteResult> {
    const credentials = input.credentials;
    const url = buildGlmChatUrl(credentials?.providerSpecificData, transport, this.config.baseUrl);
    // #10798 moved the transport out of buildHeaders' signature; the Anthropic
    // transport must therefore be visible to buildHeaders through
    // providerSpecificData (primaryTransport / anthropic-shaped baseUrl).
    const headers =
      transport === "anthropic"
        ? this.buildHeaders(
            {
              ...credentials,
              providerSpecificData: {
                ...credentials?.providerSpecificData,
                primaryTransport: "anthropic",
              },
            },
            input.stream,
            input.clientHeaders,
            input.model
          )
        : this.buildHeaders(credentials, input.stream, input.clientHeaders, input.model);
    applyConfiguredUserAgent(headers, credentials.providerSpecificData);
    mergeUpstreamExtraHeaders(headers, input.upstreamExtraHeaders);

    let transformedBody = this.transformForTransport(
      input.model,
      input.body,
      input.stream,
      credentials,
      transport
    );

    // Reuse only observed OpenAI capabilities; leave unknown first attempts and
    // Anthropic's translated thinking/effort contract untouched.
    if (transport === "openai") {
      const learnedEfforts = getLearnedReasoningEffort(this.provider, input.model);
      const requestedEffort = readBodyReasoningEffort(transformedBody);
      const learnedEffort =
        learnedEfforts && requestedEffort
          ? clampToLearned(requestedEffort.toLowerCase(), learnedEfforts)
          : null;
      if (learnedEffort) {
        transformedBody = writeBodyReasoningEffort(transformedBody, learnedEffort);
      }
    }

    const fetchStartTimeoutMs = this.getTimeoutMs();
    const timeoutController = fetchStartTimeoutMs > 0 ? new AbortController() : null;
    let timeoutId: ReturnType<typeof setTimeout> | null = null;
    if (timeoutController) {
      timeoutId = setTimeout(() => {
        const timeoutError = new Error(`Fetch timeout after ${fetchStartTimeoutMs}ms on ${url}`);
        timeoutError.name = "TimeoutError";
        timeoutController.abort(timeoutError);
      }, fetchStartTimeoutMs);
    }

    const timeoutSignal = timeoutController?.signal ?? null;
    const combinedSignal =
      input.signal && timeoutSignal
        ? mergeAbortSignals(input.signal, timeoutSignal)
        : input.signal || timeoutSignal;

    let response: Response;
    try {
      this.assertOutboundUrlAllowed(url); // GHSA-4f49: glm has its own fetch path
      const fetchOpts = {
        method: "POST",
        headers,
        body: JSON.stringify(transformedBody),
        signal: combinedSignal || undefined,
      };
      // nnd.49 fusion: v3.8.54 routes the wire transport through
      // this.dispatchRequest (guarded redirect handling + connect guard, see
      // executors/dispatchPin.ts) instead of a bare fetch. Keep that door on
      // BOTH arms below so the guarded dispatch survives the merge — the
      // bounded wrapper composes over it as its fetchImpl.
      const dispatch = (
        dispatchUrl: string,
        dispatchOpts: RequestInit
      ): Promise<Response> =>
        this.dispatchRequest(dispatchUrl, dispatchOpts, input.credentials);
      // nnd.14: non-streaming requests previously had NO response-start bound (301s
      // client-timeout hangs, 2026-09-03 storm's 17 rows). Streaming keeps its existing
      // readiness/deadline machinery — only the non-stream fetch gets the direct bound.
      // nnd.22 补丁①: the bound is a TOTAL outer budget sized to the inner worst case,
      // NOT a flat copy of the pooled window. The dispatch above resolves to the
      // ambient patched fetch (proxyFetch) — its direct path already runs the
      // two-segment logic internally (45s pooled poisoning probe → fresh socket up
      // to the stream-readiness ceiling). The old flat 45s outer bound short-circuited
      // all of that: non-stream bodies needing >45s to first byte got a single-shot
      // wall on every rotated account (2026-09-10 11:25-12:05 BJ storm, 124KB
      // context-handoff bodies on glm-5.3-flash). Worst case now = pooled + fresh
      // + 5s slack (prod ≈170s), preserving nnd.14's anti-hang intent.
      response = input.stream
        ? await dispatch(url, fetchOpts as RequestInit)
        : await directFetchWithBoundedResponseStart(
            url,
            fetchOpts as RequestInit,
            (dispatchUrl, dispatchOpts) =>
              dispatch(dispatchUrl as string, dispatchOpts as RequestInit),
            // nnd.35 #96: bind the body (fetchOpts.body is the serialized
            // transformedBody) so the floor carries #88 volume tiers +
            // reasoning-effort awareness — the bare call flat-45s'ed large
            // cold prefills the inner two-segment logic would allow.
            resolveNonStreamTotalBudgetMs(
              resolveDirectHeadersTimeoutMs(
                process.env,
                typeof fetchOpts.body === "string" ? fetchOpts.body : null
              ),
              STREAM_READINESS_MAX_TIMEOUT_MS
            )
          );
    } finally {
      if (timeoutId) clearTimeout(timeoutId);
    }

    // #14629: this override never calls super.execute(). Only the OpenAI
    // transport carries reasoning_effort; the Anthropic transport does not.
    if (transport === "openai") {
      const recovery = await applyReasoningEffortRecovery({
        response,
        url,
        provider: this.provider,
        model: input.model,
        body: transformedBody,
        fetchOptions: { method: "POST", headers, signal: combinedSignal || undefined },
        fetchFn: (fetchUrl, fetchOpts) =>
          this.dispatchRequest(fetchUrl, fetchOpts, input.credentials),
        log: input.log,
      });
      response = recovery.response;
      transformedBody = recovery.body;
      response = await applyFieldDowngradeRecovery({
        response,
        url,
        provider: this.provider,
        model: input.model,
        body: transformedBody,
        fetchOptions: { method: "POST", headers, signal: combinedSignal || undefined },
        fetchFn: (fetchUrl, fetchOpts) =>
          this.dispatchRequest(fetchUrl, fetchOpts, input.credentials),
        serializeBody: (value) => JSON.stringify(value),
        strippedFields: new Set<string>(),
        log: input.log,
      });
    }

    // iid 241: call_logs.target_format records the PLAN; this line records the
    // ACTUAL door that answered (they diverge under failover / tier routing —
    // the iid 240 investigation had to dig artifacts for exactly this).
    console.info(
      `[DOOR] provider=${this.provider} transport=${transport} status=${response.status} model=${input.model}`
    );

    // nnd.48: same non-SSE exemption as the base executor's #111 gate — under
    // #80 forced upstream streaming, an upstream that answers JSON to a
    // stream:true request (ignores the flag) has no `data:` frames to judge;
    // running the SSE readiness verdict on it turned a complete JSON answer
    // into 502 STREAM_EARLY_EOF (chat-cooldown-aware-retry "[flag off]" red).
    // SSE responses keep the full readiness contract.
    // Anthropic 通道不吃豁免（#208，与上游 PR #21512 审稿修正同源）：该通道自己
    // 翻译流（finalizeAnthropicTransportResult → translateSseResponse），没有
    // "流请求回 JSON"的出口——JSON 体若放行会被当 SSE 翻译：响应头以 200 发出、
    // 流内无答案，流末才由空内容流守卫报错（Provider returned empty content），
    // 且不再触发换通道。保留就绪判定＝判失败 → 5xx →（线制匹配时）换通道重试
    // （#196② 豁免之前的行为）。
    const isSseResponse =
      (response.headers?.get?.("content-type") || "").toLowerCase().includes("event-stream");
    const needsReadinessVerdict = transport === "anthropic" || isSseResponse;
    if (input.stream && response.ok && needsReadinessVerdict) {
      const readiness = await ensureStreamReadiness(response, {
        timeoutMs: STREAM_READINESS_TIMEOUT_MS,
        provider: this.provider,
        model: input.model,
        log: input.log,
      });
      response = readiness.response;
    }

    const result = { response, url, headers, transformedBody };

    if (transport === "anthropic") {
      return this.finalizeAnthropicTransportResult(input, result);
    }

    return {
      ...result,
      url,
      headers,
      transformedBody,
      targetFormat: FORMATS.OPENAI,
    };
  }

  /**
   * GLM's Anthropic transport does its own Claude→OpenAI translation
   * (bypassing chatCore's stream), so the `</think>` close-marker
   * suppression flag and the response translation both have to be resolved
   * here from the original client headers (#5245 / #5312). Extracted from
   * `executeTransport` to keep that method's cyclomatic complexity under the
   * project cap.
   */
  private async finalizeAnthropicTransportResult(
    input: ExecuteInput,
    result: {
      response: Response;
      url: string;
      headers: Record<string, string>;
      transformedBody: unknown;
    }
  ): Promise<GlmExecuteResult> {
    const { response: rawResponse, url, headers, transformedBody } = result;
    const clientHeaders = input.clientHeaders ?? {};
    const suppressThinkClose = resolveSuppressThinkClose({
      userAgent: clientHeaders["user-agent"] ?? clientHeaders["User-Agent"] ?? null,
      thinkingMarkerHeader:
        clientHeaders[THINKING_MARKER_HEADER] ??
        clientHeaders["x-omniroute-thinking-marker"] ??
        null,
      clientResponseFormat: input.clientResponseFormat ?? null,
    });

    // Claude passthrough: the response is already in the format chatCore expects —
    // translating claude→openai here would force a lossy reverse roundtrip downstream.
    if (isGlmClaudePassthrough(input.credentials?.providerSpecificData)) {
      return {
        response: rawResponse,
        url,
        headers,
        transformedBody,
        targetFormat: FORMATS.CLAUDE,
      };
    }

    const translatedResponse =
      input.stream && rawResponse.ok
        ? translateSseResponse(rawResponse, this.provider, input.model, suppressThinkClose)
        : isJsonResponse(rawResponse)
          ? await translateAnthropicJsonResponse(rawResponse)
          : rawResponse;
    return {
      response: translatedResponse,
      url,
      headers,
      transformedBody,
      targetFormat: FORMATS.OPENAI,
    };
  }

  async execute(input: ExecuteInput): Promise<GlmExecuteResult> {
    const effortTier = parseGlmEffortTier(input.model);

    // Effort tiers route directly through their family's transport (no fallback):
    // GLM-5.2 → Anthropic (Zhipu only graduates effort there, via the
    // effort-2025-11-24 beta header in GLM_ANTHROPIC_BETA); GLM-5.3 → OpenAI
    // coding endpoint (`reasoning_effort` param). See parseGlmEffortTier.
    if (effortTier) {
      return this.executeTransport(
        input,
        resolveGlmEffortTierTransport(
          effortTier,
          input.credentials?.providerSpecificData,
          input.body
        )
      );
    }

    const primaryTransport = getGlmTransport(
      input.credentials.providerSpecificData,
      this.config.baseUrl
    );
    const fallbackTransport: GlmTransport = primaryTransport === "openai" ? "anthropic" : "openai";
    // iid 241 GAP1: the doors are two wires into the SAME account (one quota
    // pool), so a door switch never rescues a quota 429 — and the coding door
    // cannot take a claude-wire body: text blocks happen to be tolerated, image
    // blocks 400 ("content[1].type", the iid 240 production path). Only ride a
    // fallback door whose wire matches the body; otherwise return the primary
    // result and let the combo layer rotate accounts.
    const fallbackWireMatchesBody =
      fallbackTransport === "anthropic" || !looksClaudeShaped(asRecord(input.body));

    let primaryResult: GlmExecuteResult | null = null;
    try {
      primaryResult = await this.executeTransport(input, primaryTransport);
      if (!isRetryableGlmFallbackStatus(primaryResult.response.status)) {
        return primaryResult;
      }
      if (!fallbackWireMatchesBody) {
        input.log?.debug?.(
          "GLM_FALLBACK",
          `${primaryTransport} returned ${primaryResult.response.status}; skipping ${fallbackTransport} fallback — claude-wire body on a shared-account door (iid 241 GAP1)`
        );
        return primaryResult;
      }
      input.log?.debug?.(
        "GLM_FALLBACK",
        `${primaryTransport} returned ${primaryResult.response.status}; trying ${fallbackTransport}`
      );
    } catch (error) {
      if (!isRetryableGlmFallbackError(error)) throw error;
      if (!fallbackWireMatchesBody) {
        input.log?.debug?.(
          "GLM_FALLBACK",
          `${primaryTransport} error (${error instanceof Error ? error.message : String(error)}); skipping ${fallbackTransport} fallback — claude-wire body on a shared-account door (iid 241 GAP1)`
        );
        throw error;
      }
      input.log?.debug?.(
        "GLM_FALLBACK",
        `${primaryTransport} error (${error instanceof Error ? error.message : String(error)}); trying ${fallbackTransport}`
      );
    }

    try {
      const fallbackResult = await this.executeTransport(input, fallbackTransport);
      if (fallbackResult.response.ok || !primaryResult) {
        return fallbackResult;
      }
    } catch (error) {
      if (!primaryResult) throw error;
      input.log?.debug?.(
        "GLM_FALLBACK",
        `${fallbackTransport} fallback failed (${error instanceof Error ? error.message : String(error)}); returning primary response`
      );
    }

    return primaryResult;
  }

  async countTokens(input: CountTokensInput) {
    return super.countTokens({
      ...input,
      credentials: {
        ...input.credentials,
        providerSpecificData: {
          ...(input.credentials.providerSpecificData || {}),
          primaryTransport: "anthropic",
        },
      },
    });
  }
}

export default GlmExecutor;
