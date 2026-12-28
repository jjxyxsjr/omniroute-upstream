import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import {
  applyThinkingBudget,
  DEFAULT_THINKING_CONFIG,
  setThinkingBudgetConfig,
  ThinkingMode,
} from "../../open-sse/services/thinkingBudget.ts";
import { translateRequest } from "../../open-sse/translator/index.ts";
import { DefaultExecutor } from "../../open-sse/executors/default.ts";

afterEach(() => setThinkingBudgetConfig(DEFAULT_THINKING_CONFIG));

// GitLab #427 / [二开#241 thinkingRespect]: ADAPTIVE rewrote ANY client thinking
// object (disabled / enabled with a custom budget) into {enabled, budget_tokens:
// scaled} unless a discrete reasoning_effort was present. A member sending
// thinking:{type:"disabled"} (the ctyun-aggregation off switch) silently got
// forced reasoning. Fix: ADAPTIVE keeps an explicit thinking object verbatim and
// only allocates when the client sent none.

function request(): Record<string, unknown> {
  return {
    model: "deepseek-v4.1-flash-1214",
    messages: [{ role: "user", content: "say pong" }],
  };
}

test("#427 adaptive keeps thinking:{type:'disabled'} verbatim", () => {
  const body = { ...request(), thinking: { type: "disabled" } };
  const before = structuredClone(body);
  const result = applyThinkingBudget(body, { mode: ThinkingMode.ADAPTIVE, effortLevel: "high" });
  assert.deepEqual(result.thinking, { type: "disabled" });
  assert.equal(result.reasoning_effort, undefined);
  assert.deepEqual(body, before, "client request must not be mutated");
});

test("#427 adaptive keeps a custom enabled budget instead of rescaling it", () => {
  const body = { ...request(), thinking: { type: "enabled", budget_tokens: 2048 } };
  const result = applyThinkingBudget(body, { mode: ThinkingMode.ADAPTIVE, effortLevel: "high" });
  assert.deepEqual(result.thinking, { type: "enabled", budget_tokens: 2048 });
});

// claude-* resolves thinking-capable by name heuristic, so the injection branch
// of setCustomBudget lands regardless of provider-aware registry hydration.
test("#427 adaptive without a thinking object still injects the scaled budget", () => {
  const result = applyThinkingBudget(
    { ...request(), model: "claude-sonnet-4-6" },
    { mode: ThinkingMode.ADAPTIVE, effortLevel: "high" }
  );
  assert.equal(result.thinking?.type, "enabled");
  assert.ok(result.thinking?.budget_tokens >= 1024);
});

for (const hint of [
  { enable_thinking: false },
  { chat_template_kwargs: { enable_thinking: false } },
  { enable_thinking: true, chat_template_kwargs: { thinking: { type: "enabled" } } },
]) {
  test(`#427 non-thinking hint ${JSON.stringify(hint)} does not disable adaptive injection`, () => {
    const result = applyThinkingBudget(
      { ...request(), model: "claude-sonnet-4-6", ...hint },
      { mode: ThinkingMode.ADAPTIVE, effortLevel: "high" }
    );
    assert.equal(result.thinking?.type, "enabled");
    assert.ok(result.thinking?.budget_tokens >= 1024);
  });
}

test("#427 dispatched wire keeps the app-line disabled object after translation", async (t) => {
  setThinkingBudgetConfig({ mode: ThinkingMode.ADAPTIVE, effortLevel: "high" });
  const body = { ...request(), thinking: { type: "disabled" } };
  let outbound: Record<string, unknown> | undefined;
  t.mock.method(globalThis, "fetch", async (_url: unknown, init?: RequestInit) => {
    outbound = JSON.parse(String(init?.body)) as Record<string, unknown>;
    return new Response(JSON.stringify({ choices: [], usage: {} }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  });
  const translated = translateRequest(
    "openai",
    "openai",
    "agnes-3.0-flash",
    body,
    false,
    null,
    "agnes"
  );
  const result = await new DefaultExecutor("agnes").execute({
    model: "agnes-3.0-flash",
    body: translated,
    stream: false,
    credentials: { apiKey: "test-only-427" },
  });
  assert.equal(result.response.status, 200);
  assert.ok(outbound, "the executor must dispatch through the mocked transport");
  assert.deepEqual(outbound.thinking, { type: "disabled" });
});
