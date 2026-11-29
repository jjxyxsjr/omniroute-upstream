// nnd.52 X7: executors/glm/claudeDoor.ts — the GLM "Claude 门" decisions extracted from glm.ts
// (#37/#38 shape + passthrough, #193 tier door, #194 fallback wire + tripwire, #196②/#208 readiness
// verdict). Pure functions over their arguments; the wire-level behaviour stays covered by
// glm-claude-passthrough / glm-json-answer-readiness through GlmExecutor.execute.
import test from "node:test";
import assert from "node:assert/strict";

import {
  glmFallbackWireMatchesBody,
  glmNeedsReadinessVerdict,
  isGlmClaudePassthroughBody,
  resolveGlmEffortTierTransport,
  warnGlmVariantLeakOnce,
} from "../../open-sse/executors/glm/claudeDoor.ts";

const PASSTHROUGH_PSD = { apiRegion: "china", targetFormat: "claude" };
const claudeBody = {
  model: "glm-5.3-flash-high",
  system: [{ type: "text", text: "be terse" }],
  messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
};
const openaiBody = { model: "glm-5.3-flash-high", system: "be terse", messages: [] };

test("shape test: claude tools/system pass, openai-shaped bodies fail, malformed input never throws", () => {
  assert.equal(isGlmClaudePassthroughBody(PASSTHROUGH_PSD, claudeBody), true);
  assert.equal(
    isGlmClaudePassthroughBody(PASSTHROUGH_PSD, openaiBody),
    false,
    "string system = openai wire"
  );
  assert.equal(
    isGlmClaudePassthroughBody(PASSTHROUGH_PSD, {
      tools: [{ type: "function", function: { name: "a" } }],
    }),
    false,
    "function-wrapped tools = openai wire (2026-09-05 422 incident)"
  );
  for (const body of [undefined, null, 5, "s", [], {}, { tools: [null] }, { tools: ["x"] }]) {
    assert.doesNotThrow(() => isGlmClaudePassthroughBody(PASSTHROUGH_PSD, body));
  }
  assert.equal(
    isGlmClaudePassthroughBody({ apiRegion: "china" }, claudeBody),
    false,
    "flag absent → no passthrough"
  );
  assert.equal(
    isGlmClaudePassthroughBody({ targetFormat: "CLAUDE" }, claudeBody),
    true,
    "flag is case-insensitive"
  );
});

test("tier door: an openai-transport tier stays openai unless the body is claude-shaped on a claude-pinned connection", () => {
  const openaiTier = { baseModel: "glm-5.3-flash", effort: "high", transport: "openai" } as const;
  const anthropicTier = { baseModel: "glm-5.2", effort: "max", transport: "anthropic" } as const;
  assert.equal(resolveGlmEffortTierTransport(openaiTier, PASSTHROUGH_PSD, claudeBody), "anthropic");
  assert.equal(resolveGlmEffortTierTransport(openaiTier, PASSTHROUGH_PSD, openaiBody), "openai");
  assert.equal(
    resolveGlmEffortTierTransport(openaiTier, { apiRegion: "china" }, claudeBody),
    "openai"
  );
  assert.equal(
    resolveGlmEffortTierTransport(anthropicTier, PASSTHROUGH_PSD, openaiBody),
    "anthropic"
  );
});

test("fallback wire: the anthropic door takes any body; the openai door only takes an openai-shaped one", () => {
  assert.equal(glmFallbackWireMatchesBody("anthropic", openaiBody), true);
  assert.equal(
    glmFallbackWireMatchesBody("openai", claudeBody),
    false,
    "claude-wire body must not ride the coding door"
  );
  assert.equal(glmFallbackWireMatchesBody("openai", openaiBody), true);
});

test("readiness verdict: always on the anthropic door; on the openai door only for SSE responses", () => {
  const sse = new Response("x", {
    headers: { "content-type": "text/event-stream; charset=utf-8" },
  });
  const json = new Response("x", { headers: { "content-type": "application/json" } });
  const none = new Response("x");
  assert.equal(glmNeedsReadinessVerdict("anthropic", sse), true);
  assert.equal(
    glmNeedsReadinessVerdict("anthropic", json),
    true,
    "#208: the Anthropic door has no JSON exit"
  );
  assert.equal(glmNeedsReadinessVerdict("openai", sse), true);
  assert.equal(
    glmNeedsReadinessVerdict("openai", json),
    false,
    "#196②: a JSON answer is not judged as SSE"
  );
  assert.equal(glmNeedsReadinessVerdict("openai", none), false);
});

test("tripwire: one warn per variant id, never for base ids or other vendors", async () => {
  const seen: string[] = [];
  const original = console.warn;
  console.warn = ((message: string) => {
    seen.push(message);
  }) as typeof console.warn;
  try {
    for (const id of [
      "glm-5.4-high",
      "glm-cn/glm-5.4-high",
      "glm-5.3",
      "gpt-5",
      "glm-5.4-high",
      "glm-5.4-low",
    ]) {
      warnGlmVariantLeakOnce(id);
    }
  } finally {
    console.warn = original;
  }
  assert.deepEqual(
    seen.map((m) => /"([^"]+)"/.exec(m)?.[1]),
    ["glm-5.4-high", "glm-5.4-low"],
    "one line per distinct variant id; base ids and non-GLM ids are silent"
  );
  assert.match(seen[0] ?? "", /^\[TRIPWIRE\] glm variant id "glm-5\.4-high" left untranslated/);
});
