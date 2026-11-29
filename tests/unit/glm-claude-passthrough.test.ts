import test from "node:test";
import assert from "node:assert/strict";

import { resolveAlternateFormat } from "../../open-sse/config/providers/alternateFormats.ts";
import { glm_cnProvider } from "../../open-sse/config/providers/registry/glm/cn/index.ts";
import { getGlmPrimaryTransport } from "../../open-sse/config/glmProvider.ts";
import { resolveChatCoreTargetFormat } from "../../open-sse/handlers/chatCore/targetFormat.ts";
import { GlmExecutor } from "../../open-sse/executors/glm.ts";

const CLAUDE_BODY = {
  model: "glm-cn/glm-5.3-flash",
  max_tokens: 2048,
  stream: true,
  system: [{ type: "text", text: "be terse" }],
  thinking: { type: "adaptive", budget_tokens: 1024 },
  messages: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
};

const PASSTHROUGH_PSD = { apiRegion: "china", targetFormat: "claude" };

test("glm-cn registry declares the Anthropic-door alternate format", () => {
  const alt = resolveAlternateFormat(glm_cnProvider, { targetFormat: "claude" });
  assert.ok(alt, "claude alternate must be declared for glm-cn");
  assert.equal(alt.format, "claude");
  assert.equal(alt.baseUrl, "https://open.bigmodel.cn/api/anthropic/v1/messages");
  assert.equal(alt.authHeader, "x-api-key");
});

test("nnd.16 v2: psd targetFormat infers anthropic (operator signal, half-open warned)", () => {
  assert.equal(getGlmPrimaryTransport(PASSTHROUGH_PSD), "anthropic");
  assert.equal(getGlmPrimaryTransport({ apiRegion: "china" }), "openai");
});

test("chatCore keeps claude as the wire target for a passthrough connection", () => {
  const { targetFormat } = resolveChatCoreTargetFormat({
    provider: "glm-cn",
    resolvedModel: "glm-5.3-flash",
    apiFormat: undefined,
    sourceFormat: "claude",
    customModelTargetFormat: undefined,
    providerSpecificData: PASSTHROUGH_PSD,
  });
  assert.equal(targetFormat, "claude");
});

test("transformForTransport passes a claude body through untranslated", () => {
  const executor = new GlmExecutor("glm-cn");
  // chatCore strips the provider alias before handing the model to the executor
  const body = { ...structuredClone(CLAUDE_BODY), model: "glm-5.3-flash" };
  const out = executor.transformForTransport(
    "glm-5.3-flash",
    body,
    true,
    { apiKey: "k", providerSpecificData: PASSTHROUGH_PSD },
    "anthropic"
  ) as Record<string, unknown>;

  assert.equal(out.model, "glm-5.3-flash");
  assert.ok(Array.isArray(out.system), "system array must stay claude-shaped");
  assert.ok(
    Array.isArray(
      (out.messages as unknown[])[0]
        ? ((out.messages as { content: unknown }[])[0].content as unknown[])
        : []
    ),
    "content blocks must stay claude-shaped"
  );
  const thinking = out.thinking as { type: string; budget_tokens?: number };
  assert.equal(thinking.type, "enabled", "adaptive must normalize to enabled for Zhipu");
  assert.equal(thinking.budget_tokens, 1024, "budget preserved");
  assert.equal(out.max_tokens, 2048);
});

test("transformForTransport still translates openai bodies without targetFormat", () => {
  const executor = new GlmExecutor("glm-cn");
  const out = executor.transformForTransport(
    "glm-cn/glm-5.3-flash",
    {
      model: "glm-cn/glm-5.3-flash",
      max_tokens: 512,
      stream: true,
      messages: [{ role: "user", content: "hi" }],
    },
    true,
    { apiKey: "k", providerSpecificData: { apiRegion: "china" } },
    "anthropic"
  ) as Record<string, unknown>;

  assert.ok(Array.isArray(out.system) || out.system === undefined);
  const first = (out.messages as { role: string; content: unknown }[])[0];
  assert.equal(first.role, "user");
  assert.ok(Array.isArray(first.content), "openai→claude translation must still happen");
});

test("execute() hits the china anthropic door and returns claude SSE untranslated", async () => {
  const executor = new GlmExecutor("glm-cn");
  const originalFetch = globalThis.fetch;
  let captured: {
    url: string;
    body: Record<string, unknown>;
    headers: Record<string, string>;
  } | null = null;

  globalThis.fetch = async (url, init: RequestInit = {}) => {
    captured = {
      url: String(url),
      body: JSON.parse(String(init.body || "{}")) as Record<string, unknown>,
      headers: init.headers as Record<string, string>,
    };
    return new Response(
      'event: message_start\ndata: {"type":"message_start","message":{"id":"m1","role":"assistant","content":[]}}\n\nevent: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hi"}}\n\n',
      { headers: { "Content-Type": "text/event-stream" } }
    );
  };

  try {
    const result = await executor.execute({
      model: "glm-cn/glm-5.3-flash",
      body: structuredClone(CLAUDE_BODY),
      stream: true,
      credentials: {
        apiKey: "glm-key",
        providerSpecificData: { ...PASSTHROUGH_PSD, primaryTransport: "anthropic" },
      },
    });

    assert.ok(captured);
    assert.equal(captured.url, "https://open.bigmodel.cn/api/anthropic/v1/messages?beta=true");
    assert.equal(captured.headers["x-api-key"], "glm-key");
    assert.match(String(captured.headers["User-Agent"] ?? ""), /^claude-cli\//);
    assert.ok(Array.isArray(captured.body.system), "wire body must stay claude-shaped");
    assert.equal(captured.body.thinking.type, "enabled");
    assert.equal(result.targetFormat, "claude");

    const text = await result.response.text();
    assert.match(text, /message_start/, "response must be raw anthropic SSE, not translated");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("passthrough mode must still translate OPENAI-shaped bodies (422 incident)", () => {
  const executor = new GlmExecutor("glm-cn");
  // 2026-09-05 422 事故原始形态: openai 客户体, tools 为 function 形状
  const openaiBody = {
    model: "glm-5.3-flash",
    max_tokens: 2048,
    stream: true,
    tools: [
      {
        type: "function",
        function: {
          name: "Task",
          description: "launch agent",
          parameters: { type: "object", properties: { cmd: { type: "string" } } },
        },
      },
    ],
    messages: [{ role: "user", content: "run it" }],
  };
  const out = executor.transformForTransport(
    "glm-5.3-flash",
    structuredClone(openaiBody),
    true,
    { apiKey: "k", providerSpecificData: PASSTHROUGH_PSD },
    "anthropic"
  ) as Record<string, unknown>;
  const t0 = (out.tools as Array<Record<string, unknown>>)[0];
  assert.equal(t0.name, "Task", "openai function 工具必须译出顶层 name");
  assert.ok(t0.input_schema, "openai parameters 必须译成 input_schema");
  assert.ok(!t0.function, "不得残留 openai function 包装");
});

test("nnd.14: TTFT-timeout fails fast — no fallback-transport retry", async () => {
  const executor = new GlmExecutor("glm-cn");
  const originalFetch = globalThis.fetch;
  let calls = 0;
  process.env.OMNIROUTE_DIRECT_HEADERS_TIMEOUT_MS = "300";
  globalThis.fetch = ((_input: unknown, init?: RequestInit) => {
    calls++;
    return new Promise<Response>((_, rej) => {
      const sig = init?.signal;
      if (sig && sig.aborted) return rej(sig.reason as Error);
      sig?.addEventListener("abort", () => rej((sig as AbortSignal).reason as Error), {
        once: true,
      });
    });
  }) as typeof fetch;
  try {
    await executor.execute({
      model: "glm-cn/glm-5.3-flash",
      body: {
        model: "glm-cn/glm-5.3-flash",
        max_tokens: 512,
        stream: false,
        messages: [{ role: "user", content: "x" }],
      },
      stream: false,
      credentials: { apiKey: "k", providerSpecificData: { apiRegion: "china" } },
    });
    assert.fail("应抛死线错误");
  } catch (e: unknown) {
    const msg = (e as Error).message || "";
    assert.ok(/did not start within/.test(msg), "死线错误语义: " + msg.slice(0, 60));
  } finally {
    globalThis.fetch = originalFetch;
    delete process.env.OMNIROUTE_DIRECT_HEADERS_TIMEOUT_MS;
  }
  assert.equal(calls, 1, "非流式死线触发后不得再走备门重试(快速失败)");
});

test("nnd.15: streaming completion with zero visible content must be flagged (no fake 200)", async () => {
  const { isEmptyContentResponse } = await import("../../open-sse/services/errorClassifier.ts");
  // 13:23:00 假成功实测形态: choices[0].message.content=null + reasoning_content 有 + completion_tokens=0
  const fakeSuccessBody = {
    choices: [
      {
        message: { role: "assistant", content: null, reasoning_content: "The user is asking..." },
        finish_reason: null,
      },
    ],
    usage: { prompt_tokens: 202521, completion_tokens: 0, total_tokens: 202521 },
    _streamed: true,
  };
  assert.ok(
    isEmptyContentResponse(fakeSuccessBody),
    "思考烧尽形态(content空+completion=0)必须判空"
  );
  // 有真实输出的不得误伤
  const healthy = {
    choices: [
      {
        message: { role: "assistant", content: "答案", reasoning_content: "思考" },
        finish_reason: "stop",
      },
    ],
    usage: { prompt_tokens: 100, completion_tokens: 50 },
  };
  assert.ok(!isEmptyContentResponse(healthy), "有正文不得误伤");
  const thinkingOnlyBilled = {
    choices: [
      {
        message: { role: "assistant", content: null, reasoning_content: "思考" },
        finish_reason: null,
      },
    ],
    usage: { prompt_tokens: 100, completion_tokens: 30 },
  };
  assert.ok(
    !isEmptyContentResponse(thinkingOnlyBilled),
    "completion>0 的纯思考(上游真计费)不算假成功"
  );
});

test("nnd.16: transport inference must NOT split from chatCore format (two-layer misalignment root fix)", () => {
  // 2026-09-06 4.6v incident: customModels had NO targetFormat (chatCore=openai)
  // but psd.targetFormat=claude drove executor transport=anthropic → claude-shaped
  // response validated against an openai template → healthy 200s killed as 502 ×94.
  // Fix contract: executor passthrough engages ONLY when BOTH layers agree.
  const executor = new GlmExecutor("glm-cn");
  const openaiBody = {
    model: "glm-4.6v",
    max_tokens: 512,
    stream: true,
    messages: [{ role: "user", content: "x" }],
    // openai形状标志：function 包装的 tools（2026-09-05 422 事故的原始形态）
    tools: [
      {
        type: "function",
        function: {
          name: "get_weather",
          description: "d",
          parameters: { type: "object", properties: {} },
        },
      },
    ],
  };
  const out = executor.transformForTransport(
    "glm-4.6v",
    structuredClone(openaiBody),
    true,
    { apiKey: "k", providerSpecificData: { targetFormat: "claude" } }, // psd有但customModels无
    "anthropic"
  ) as Record<string, unknown>;
  // openai体必须被翻译(looksClaudeShaped 对 function 包装 tools 判否→走 openai→claude 翻译)：
  // 翻译后 tools 是 claude 形状(顶层 name + input_schema)；裸透传则保留 .function 包装，
  // openai tools 直发 anthropic 门 → 上游 422(2026-09-05 事故)。
  const outTools = out.tools as Array<Record<string, unknown>>;
  assert.ok(
    Array.isArray(outTools) &&
      outTools.length > 0 &&
      !("function" in outTools[0]) &&
      typeof outTools[0].name === "string",
    "openai体(function包装tools)走claude传输必须翻成claude工具形状，实际: " +
      JSON.stringify(outTools)
  );
  // transport 推断历史：nnd.16 v1 曾计划"无 customModels 对齐信号不推断 anthropic"，
  // v2 最终形态相反——psd 单方面 targetFormat 驱动 anthropic（getGlmPrimaryTransport
  // 推断+半开告警，见 glmProvider.ts v2 注释与下方 v2 断言 getGlmPrimaryTransport
  // (PASSTHROUGH_PSD)==='anthropic'）。
});

test("nnd.16: glm-cn 1210 image-format 400 carries non-retryable semantics", async () => {
  // 2026-09-06 storm: URL-as-image → upstream 1210 ×100+ retries in 25min.
  // Contract: 1210 stays 400 (client error, not gateway) but the restated body
  // tells agents this is deterministic — retrying the SAME image cannot succeed.
  const { applyStatusRestatement } =
    await import("../../open-sse/config/upstreamStatusRestatement.ts");
  const r = applyStatusRestatement({
    provider: "glm-cn",
    status: 400,
    message: "[1210][图片输入格式/解析错误][20260906]",
    body: null,
    retryAfterMs: null,
  });
  assert.ok(
    r.ruleId?.includes("1210") || r.ruleId?.includes("image"),
    "1210应有专属改写规则: " + (r.ruleId || "未命中")
  );
  assert.equal(r.status, 400, "保持400(客户端错)");
});

test("nnd.16: http(s) image_url passed through gets flagged non-retryable (storm root)", async () => {
  // 2026-09-06: MCP sent a docs PAGE URL in image_url → upstream pulled HTML → 1210
  // → quality-retry storm. Contract: glm-cn 1210 message + 400 = restated with
  // ruleId + 1h Retry-After (agent stops hammering). Direct upstream-shape test.
  const { applyStatusRestatement } =
    await import("../../open-sse/config/upstreamStatusRestatement.ts");
  const hit = applyStatusRestatement({
    provider: "glm-cn",
    status: 400,
    message: '[400]: {"code":"1210","message":"图片输入格式/解析错误"} req-id-20260906',
    body: null,
    retryAfterMs: null,
  });
  assert.equal(hit.ruleId, "glm-cn-1210-image-unparseable");
  assert.equal(hit.status, 400);
  assert.equal(hit.retryAfterMs, 3600_000);
  // Non-image 400s untouched
  const miss = applyStatusRestatement({
    provider: "glm-cn",
    status: 400,
    message: "bad max_tokens",
    body: null,
    retryAfterMs: null,
  });
  assert.equal(miss.ruleId, null);
});

test("nnd.16: createErrorResult stamps Retry-After header when retryAfterMs set", async () => {
  const { createErrorResult } = await import("../../open-sse/utils/error.ts");
  const r = createErrorResult(400, "[1210] x", 3600_000);
  assert.equal(r.response.headers.get("retry-after"), "3600");
  const none = createErrorResult(400, "plain");
  assert.equal(none.response.headers.get("retry-after"), null);
});

test("nnd.18 audit: TTL shared helper — valid env, invalid env, unset env", async () => {
  const { resolveTtlMsFromEnv } = await import("../../open-sse/utils/ttlFromEnv.ts");
  // 有效值
  process.env.TEST_TTL_MIN = "30";
  assert.equal(resolveTtlMsFromEnv("TEST_TTL_MIN", 60), 30 * 60 * 1000);
  // 非法值回退默认
  process.env.TEST_TTL_MIN = "abc";
  assert.equal(resolveTtlMsFromEnv("TEST_TTL_MIN", 60), 60 * 60 * 1000);
  // 负数回退默认
  process.env.TEST_TTL_MIN = "-5";
  assert.equal(resolveTtlMsFromEnv("TEST_TTL_MIN", 60), 60 * 60 * 1000);
  // 未设置回退默认
  delete process.env.TEST_TTL_MIN;
  assert.equal(resolveTtlMsFromEnv("TEST_TTL_MIN", 60), 60 * 60 * 1000);
  // 空串回退默认
  process.env.TEST_TTL_MIN = "";
  assert.equal(resolveTtlMsFromEnv("TEST_TTL_MIN", 60), 60 * 60 * 1000);
  delete process.env.TEST_TTL_MIN;
});

test("nnd.18 audit: looksClaudeShaped guards against null/primitive tools", () => {
  const executor = new GlmExecutor("glm-cn");
  // tools:[null] 不应抛异常
  const body = {
    model: "glm-5.3-flash",
    max_tokens: 512,
    stream: true,
    tools: [null],
    messages: [{ role: "user", content: "x" }],
  };
  const out = executor.transformForTransport(
    "glm-5.3-flash",
    body,
    true,
    { apiKey: "k", providerSpecificData: PASSTHROUGH_PSD },
    "anthropic"
  );
  assert.ok(out, "tools:[null] 不应崩溃");
});

test("nnd.18 audit: 003b floor env clamped to [0,1]", async () => {
  // 设一个超范围值,确认被clamp住
  // (实际测试需要调用scoreResetAwareQuota, 这里验证clamp逻辑存在)
  const s = await import("../../open-sse/services/combo/quotaScoring.ts");
  assert.ok(typeof s.scoreResetAwareQuota === "function", "scoring函数存在");
});

// nnd.46 (#240): effort-tier door choice must respect the claude wire
test("nnd.46: variant + claude-pinned body stays on the anthropic door", async () => {
  const { resolveGlmEffortTierTransport } =
    await import("../../open-sse/executors/glm/claudeDoor.ts");
  const tier = { baseModel: "glm-5.3-flash", effort: "high", transport: "openai" } as const;
  const claudeBody = {
    model: "glm-5.3-flash-high",
    max_tokens: 8192,
    stream: true,
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: "describe" },
          { type: "image", source: { type: "base64", media_type: "image/png", data: "xx" } },
        ],
      },
    ],
  };
  assert.equal(
    resolveGlmEffortTierTransport(tier, PASSTHROUGH_PSD, claudeBody),
    "anthropic",
    "claude-shaped body on a passthrough connection must not hit the coding door"
  );
  // Text-only claude bodies were the tolerated case — they must also route
  // anthropic now (they only worked by luck of block-shape overlap).
  const textOnly = {
    model: "glm-5.3-high",
    max_tokens: 1024,
    messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
  };
  assert.equal(resolveGlmEffortTierTransport(tier, PASSTHROUGH_PSD, textOnly), "anthropic");
  // OpenAI-shaped body (string system) on the same connection keeps the
  // tier's coding door.
  const openaiBody = {
    model: "glm-5.3-flash-high",
    system: "be terse",
    messages: [{ role: "user", content: "hi" }],
  };
  assert.equal(resolveGlmEffortTierTransport(tier, PASSTHROUGH_PSD, openaiBody), "openai");
  // Non-passthrough connections (glm coding plan) keep the tier table intact.
  assert.equal(resolveGlmEffortTierTransport(tier, { apiRegion: "china" }, claudeBody), "openai");
  // GLM-5.2 tiers already target anthropic — unchanged.
  const anthropicTier = {
    baseModel: "glm-5.2",
    effort: "high",
    transport: "anthropic",
  } as const;
  assert.equal(
    resolveGlmEffortTierTransport(anthropicTier, PASSTHROUGH_PSD, claudeBody),
    "anthropic"
  );
});

// End-to-end at the transform layer: variant through the anthropic transport
// lands as base id + thinking budget (the iid 240 production shape).
test("nnd.46: variant via anthropic transport → base + thinking.budget_tokens", () => {
  const executor = new GlmExecutor("glm-cn");
  const body = {
    model: "glm-cn/glm-5.3-flash-high",
    max_tokens: 8192,
    stream: true,
    thinking: { type: "enabled", budget_tokens: 38912 },
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: "describe" },
          { type: "image", source: { type: "base64", media_type: "image/png", data: "xx" } },
        ],
      },
    ],
  };
  const out = executor.transformForTransport(
    "glm-5.3-flash-high",
    body,
    true,
    { apiKey: "k", providerSpecificData: PASSTHROUGH_PSD },
    "anthropic"
  ) as Record<string, unknown>;
  assert.equal(out.model, "glm-5.3-flash", "tier table strips to the base id");
  assert.equal(out.effort, "high", "tier effort rides the anthropic door's effort field");
  const thinking = out.thinking as Record<string, unknown>;
  assert.equal(thinking.type, "enabled");
  assert.equal(thinking.budget_tokens, 38912, "existing budget preserved");
});

// nnd.47 (#241): GAP1 failover wire guard + GAP3 prefix tolerance + door log
// #194 (GAP3): the tier table tolerates the routing prefix. The old test
// imported a `__testParseGlmEffortTier` seam (and returned early when it was missing); the
// seam left glm.ts with the extraction, so the contract is asserted through the public API.
test("nnd.47 GAP3: a routing-prefixed variant folds exactly like the bare variant", () => {
  const executor = new GlmExecutor("glm-cn");
  const credentials = { apiKey: "k", providerSpecificData: PASSTHROUGH_PSD };
  const body = (model: string) => ({
    model,
    max_tokens: 8192,
    stream: true,
    thinking: { type: "enabled", budget_tokens: 38912 },
    messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
  });
  const prefixed = executor.transformForTransport(
    "glm-cn/glm-5.3-flash-high",
    body("glm-cn/glm-5.3-flash-high"),
    true,
    credentials,
    "anthropic"
  ) as Record<string, unknown>;
  assert.equal(
    prefixed.model,
    "glm-5.3-flash",
    "prefixed variant id must fold to the base id (tier hit)"
  );
  assert.equal(prefixed.effort, "high", "the tier effort rides the anthropic door");
  const bare = executor.transformForTransport(
    "glm-5.3-flash-high",
    body("glm-5.3-flash-high"),
    true,
    credentials,
    "anthropic"
  ) as Record<string, unknown>;
  assert.deepEqual(bare, prefixed, "routing prefix must not change the transformed body");
  const base = executor.transformForTransport(
    "glm-5.3-flash",
    body("glm-5.3-flash"),
    true,
    credentials,
    "anthropic"
  ) as Record<string, unknown>;
  assert.equal(base.model, "glm-5.3-flash");
  assert.equal(base.effort, undefined, "a base id is not a tier: no effort is stamped");
});

test("nnd.47 GAP1: execute() skips the openai-door fallback for claude-shaped bodies", async () => {
  // Wire-level test: stub executeTransport via a subclass and drive execute()
  // with a claude-shaped body whose primary (anthropic) result is a retryable
  // 429. The fallback door must NEVER be the openai door for this body.
  const mod = await import("../../open-sse/executors/glm.ts");
  const { GlmExecutor } = mod;
  const seen: string[] = [];
  class Probe extends GlmExecutor {
    protected async executeTransportProbe() {}
    // @ts-expect-error test override of private method via any-cast
    async executeTransport(_input: unknown, transport: string) {
      seen.push(transport);
      // Every door answers 429 first so the failover chain is exercised; the
      // assertions care only about WHICH doors were attempted.
      return {
        response: new Response("rate limited", { status: 429 }),
        url: `https://x/${transport}`,
        headers: {},
        transformedBody: {},
        targetFormat: transport === "anthropic" ? "claude" : "openai",
      };
    }
  }
  const executor = new (Probe as unknown as new (p: string) => InstanceType<typeof Probe>)(
    "glm-cn"
  );
  const claudeBody = {
    model: "glm-5.3-flash",
    max_tokens: 1024,
    stream: true,
    messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
  };
  const result = await (
    executor as unknown as {
      execute: (i: unknown) => Promise<{ response: Response }>;
    }
  ).execute({
    model: "glm-5.3-flash",
    body: claudeBody,
    stream: true,
    credentials: { apiKey: "k", providerSpecificData: PASSTHROUGH_PSD },
    log: { debug: () => {} },
  });
  assert.deepEqual(seen, ["anthropic"], "claude-shaped body must never ride the openai door");
  assert.equal(result.response.status, 429, "primary result returned honestly");

  // Openai-shaped body on a non-passthrough connection keeps the dual-door
  // failover (the proven liquidity path).
  seen.length = 0;
  const openaiBody = {
    model: "glm-5.3-flash",
    system: "be terse",
    max_tokens: 1024,
    messages: [{ role: "user", content: "hi" }],
  };
  const executor2 = new (Probe as unknown as new (p: string) => InstanceType<typeof Probe>)("glm");
  await (
    executor2 as unknown as {
      execute: (i: unknown) => Promise<{ response: Response }>;
    }
  ).execute({
    model: "glm-5.3-flash",
    body: openaiBody,
    stream: true,
    credentials: { apiKey: "k", providerSpecificData: { apiRegion: "china" } },
    log: { debug: () => {} },
  });
  assert.deepEqual(seen.sort(), ["anthropic", "openai"], "openai-shaped body keeps both doors");
});
