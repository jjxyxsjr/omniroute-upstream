/**
 * glm-cn cache-marker rollout (#340).
 *
 * Zhipu's Anthropic-compatible door takes OmniRoute-managed cache breakpoints
 * for glm-5.4 and glm-5.3 during the measured rollout: translated
 * (openai→claude) glm-5.4 requests lose 23% of relay pairs to implicit-cache
 * reads while marker-carrying native requests on the same account lose 0%
 * (measured 2026-12-16, #339 note 40580); the glm-5.3 max line still collapses
 * 13.94% of clean relay pairs after E′ (A′ read 2026-12-21, #340 — all seven
 * read-out pools ≥8%), so 5.3 joins the list. The emitted marker shape is the
 * minimal no-ttl `{ type: "ephemeral" }` — the only shape with production
 * precedent on this door (native caching clients); `ttl: "1h"` is an Anthropic
 * extension never sent to it. flash stays unmarked (1.8% collapse, no target)
 * — bare id and its effort-stamped variants alike.
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  createDefaultClaudeCacheControl,
  prepareClaudeRequest,
} from "../../open-sse/translator/helpers/claudeHelper.ts";
import { openaiToClaudeRequest } from "../../open-sse/translator/request/openai-to-claude.ts";
import "../../open-sse/translator/bootstrap.ts";

type Block = Record<string, unknown>;
type Message = { role: string; content: Block[] };

function threeTurnBody(): Record<string, unknown> {
  return {
    model: "glm-cn/glm-5.4",
    system: [{ type: "text", text: "You are a helpful assistant." }],
    tools: [
      {
        name: "get_weather",
        description: "Weather lookup",
        input_schema: { type: "object", properties: {} },
      },
    ],
    messages: [
      { role: "user", content: [{ type: "text", text: "First question" }] },
      { role: "assistant", content: [{ type: "text", text: "First answer" }] },
      { role: "user", content: [{ type: "text", text: "Second question" }] },
      { role: "assistant", content: [{ type: "text", text: "Second answer" }] },
      { role: "user", content: [{ type: "text", text: "Third question" }] },
    ],
    max_tokens: 128,
  };
}

function allMarkers(body: Record<string, unknown>): unknown[] {
  const found: unknown[] = [];
  const system = body.system as Block[] | undefined;
  if (system) for (const b of system) if (b.cache_control) found.push(b.cache_control);
  for (const m of body.messages as Message[]) {
    if (!Array.isArray(m.content)) continue;
    for (const b of m.content) if (b.cache_control) found.push(b.cache_control);
  }
  for (const t of (body.tools as Block[] | undefined) || []) {
    if (t.cache_control) found.push(t.cache_control);
  }
  return found;
}

/** Deep copy with every `cache_control` key removed — what the wire body looks like minus markers. */
function withoutMarkers(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutMarkers);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (k !== "cache_control") out[k] = withoutMarkers(v);
    }
    return out;
  }
  return value;
}

const NO_TTL = { type: "ephemeral" };

describe("glm-cn cache markers (#340 rollout gate)", () => {
  test("createDefaultClaudeCacheControl keeps glm-cn on the no-ttl minimal shape", () => {
    assert.deepEqual(createDefaultClaudeCacheControl("glm-cn"), NO_TTL);
  });

  test("glm-cn + glm-5.4 gets breakpoints, every one without a ttl field", () => {
    const out = prepareClaudeRequest(threeTurnBody(), "glm-cn", false, "glm-cn/glm-5.4");
    const markers = allMarkers(out);
    assert.ok(markers.length >= 3, `expected ≥3 markers, got ${markers.length}`);
    assert.ok(markers.length <= 4, `hard cap is 4 breakpoints, got ${markers.length}`);
    for (const m of markers) assert.deepEqual(m, NO_TTL);
  });

  test("glm-cn + glm-5.3 gets breakpoints like 5.4 (A′), every one without a ttl field", () => {
    const out = prepareClaudeRequest(threeTurnBody(), "glm-cn", false, "glm-cn/glm-5.3");
    const markers = allMarkers(out);
    assert.ok(markers.length >= 3, `expected ≥3 markers, got ${markers.length}`);
    assert.ok(markers.length <= 4, `hard cap is 4 breakpoints, got ${markers.length}`);
    for (const m of markers) assert.deepEqual(m, NO_TTL);
  });

  test("glm-cn + flash model stays unmarked during the rollout", () => {
    const out = prepareClaudeRequest(threeTurnBody(), "glm-cn", false, "glm-cn/glm-5.3-flash");
    assert.deepEqual(allMarkers(out), []);
  });

  test("preserve mode keeps claude-source client markers byte-untouched", () => {
    const body = threeTurnBody();
    const messages = body.messages as Message[];
    messages[4].content[0].cache_control = { type: "ephemeral" };
    (body.system as Block[])[0].cache_control = { type: "ephemeral" };
    const before = JSON.stringify(body);
    const out = prepareClaudeRequest(body, "glm-cn", true, "glm-cn/glm-5.4");
    // Byte-untouched passthrough: same markers, nothing added.
    assert.equal(JSON.stringify(out), JSON.stringify(JSON.parse(before)));
    assert.equal(allMarkers(out).length, 2);
  });

  test("full translator path: openai→claude for glm-5.4 ships breakpoints", () => {
    const openaiBody = {
      model: "glm-cn/glm-5.4",
      messages: [
        { role: "system", content: "Be brief." },
        { role: "user", content: "Hello" },
        { role: "assistant", content: "Hi there" },
        { role: "user", content: "How are you?" },
      ],
    };
    const translated = openaiToClaudeRequest("glm-cn/glm-5.4", openaiBody, false, {
      _provider: "glm-cn",
    }) as Record<string, unknown>;
    const out = prepareClaudeRequest(translated, "glm-cn", false, "glm-cn/glm-5.4", {
      fallbackToHeuristicWhenNoMarkers: true,
    });
    const markers = allMarkers(out);
    assert.ok(markers.length >= 2, `expected breakpoints on the shipped body, got none`);
    for (const m of markers) assert.deepEqual(m, NO_TTL);
  });

  test("full translator path: openai→claude for glm-5.3 ships breakpoints (A′)", () => {
    const openaiBody = {
      model: "glm-cn/glm-5.3",
      messages: [
        { role: "system", content: "Be brief." },
        { role: "user", content: "Hello" },
        { role: "assistant", content: "Hi there" },
        { role: "user", content: "How are you?" },
      ],
    };
    const translated = openaiToClaudeRequest("glm-cn/glm-5.3", openaiBody, false, {
      _provider: "glm-cn",
    }) as Record<string, unknown>;
    const out = prepareClaudeRequest(translated, "glm-cn", false, "glm-cn/glm-5.3", {
      fallbackToHeuristicWhenNoMarkers: true,
    });
    const markers = allMarkers(out);
    assert.ok(markers.length >= 2, `expected breakpoints on the shipped body, got none`);
    for (const m of markers) assert.deepEqual(m, NO_TTL);
  });

  test("variant suffixes join the rollout; sibling ids and other providers do not", () => {
    const variant = prepareClaudeRequest(threeTurnBody(), "glm-cn", false, "glm-cn/glm-5.4-high");
    assert.ok(allMarkers(variant).length >= 3, "variant id should be marked like the bare id");
    assert.deepEqual(
      allMarkers(prepareClaudeRequest(threeTurnBody(), "glm-cn", false, "glm-cn/glm-5.4-flash")),
      []
    );
    assert.deepEqual(
      allMarkers(prepareClaudeRequest(threeTurnBody(), "glm-cn", false, "glm-cn/glm-5.4x")),
      []
    );
    // A′: 5.3 joins with its own effort set (high|low|max — no xhigh/medium tier).
    for (const suffix of ["low", "high", "max"]) {
      const v = prepareClaudeRequest(threeTurnBody(), "glm-cn", false, `glm-cn/glm-5.3-${suffix}`);
      assert.ok(allMarkers(v).length >= 3, `glm-5.3-${suffix} should be marked`);
    }
    // …but the flash sibling keeps itself AND its effort-stamped variants out.
    for (const id of [
      "glm-5.3-flash",
      "glm-5.3-flash-low",
      "glm-5.3-flash-high",
      "glm-5.3-flash-max",
    ]) {
      assert.deepEqual(
        allMarkers(prepareClaudeRequest(threeTurnBody(), "glm-cn", false, `glm-cn/${id}`)),
        [],
        id
      );
    }
    // Out-of-scope older tier: 5.2 stays unmarked (own retirement decision).
    assert.deepEqual(
      allMarkers(prepareClaudeRequest(threeTurnBody(), "glm-cn", false, "glm-cn/glm-5.2-max")),
      []
    );
    // Same model name behind another provider: the gate is provider-scoped.
    assert.deepEqual(
      allMarkers(prepareClaudeRequest(threeTurnBody(), "zai", false, "glm-5.4")),
      []
    );
  });

  test("markers do not move glm-5.4 thinking onto the redacted contract (review B1)", () => {
    const body: Record<string, unknown> = {
      model: "glm-cn/glm-5.4",
      thinking: { type: "enabled", budget_tokens: 2048 },
      system: [{ type: "text", text: "You are a helpful assistant." }],
      tools: [
        {
          name: "get_weather",
          description: "Weather lookup",
          input_schema: { type: "object", properties: {} },
        },
      ],
      messages: [
        { role: "user", content: [{ type: "text", text: "What is the weather in Paris?" }] },
        {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "The user asks about Paris weather.", signature: "" },
            { type: "tool_use", id: "toolu_01", name: "get_weather", input: { city: "Paris" } },
          ],
        },
        {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "toolu_01",
              content: [{ type: "text", text: "18C, cloudy" }],
            },
          ],
        },
      ],
      max_tokens: 512,
    };
    const out = prepareClaudeRequest(structuredClone(body), "glm-cn", false, "glm-cn/glm-5.4", {
      fallbackToHeuristicWhenNoMarkers: true,
    }) as Record<string, unknown>;
    // Thinking stays on and the replayed thinking block survives as plain text.
    assert.deepEqual((out.thinking as Record<string, unknown> | undefined)?.type, "enabled");
    const blocks = (out.messages as Message[]).flatMap((m) =>
      Array.isArray(m.content) ? m.content : []
    );
    const thinking = blocks.filter((b) => b.type === "thinking" || b.type === "redacted_thinking");
    assert.ok(thinking.length >= 1, "replayed thinking block was dropped");
    for (const b of thinking) {
      assert.equal(b.type, "thinking", "glm-cn must not receive redacted_thinking");
    }
    // …while the cache markers are still on the wire.
    assert.ok(allMarkers(out).length >= 3);
  });

  test("the gate is the only switch: on vs off bodies differ by cache_control alone", () => {
    // A model inside the gate (glm-5.4) and a sibling outside it (glm-5.4x) go
    // through the same preparer on the same body. Whatever else the widened
    // supportsPromptCaching gate touches (thinking replay, tool-result markers…)
    // shows up here as a non-marker difference — the class of regression the
    // pre-switch review had to catch by hand (B1).
    const body: Record<string, unknown> = {
      model: "glm-cn/glm-5.4",
      thinking: { type: "enabled", budget_tokens: 2048 },
      system: [{ type: "text", text: "You are a helpful assistant." }],
      tools: [
        {
          name: "get_weather",
          description: "Weather lookup",
          input_schema: { type: "object", properties: {} },
        },
      ],
      messages: [
        { role: "user", content: [{ type: "text", text: "What is the weather in Paris?" }] },
        {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "The user asks about Paris weather.", signature: "" },
            { type: "tool_use", id: "toolu_01", name: "get_weather", input: { city: "Paris" } },
          ],
        },
        {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "toolu_01",
              content: [{ type: "text", text: "18C, cloudy" }],
            },
          ],
        },
        { role: "assistant", content: [{ type: "text", text: "It is 18C and cloudy." }] },
        { role: "user", content: [{ type: "text", text: "And tomorrow?" }] },
      ],
      max_tokens: 512,
    };
    const opts = { fallbackToHeuristicWhenNoMarkers: true };
    const on = prepareClaudeRequest(structuredClone(body), "glm-cn", false, "glm-cn/glm-5.4", opts);
    const off = prepareClaudeRequest(
      structuredClone(body),
      "glm-cn",
      false,
      "glm-cn/glm-5.4x",
      opts
    );
    assert.ok(allMarkers(on).length >= 3, "gate on: markers expected");
    assert.deepEqual(allMarkers(off), [], "gate off: no markers");
    assert.deepEqual(withoutMarkers(on), withoutMarkers(off));
    // A′ entrant: same B1-class check across the 5.3 boundary — the new list
    // member (glm-5.3) vs its unmarked sibling (flash) differ by markers alone.
    const on53 = prepareClaudeRequest(
      structuredClone(body),
      "glm-cn",
      false,
      "glm-cn/glm-5.3",
      opts
    );
    const off53 = prepareClaudeRequest(
      structuredClone(body),
      "glm-cn",
      false,
      "glm-cn/glm-5.3-flash",
      opts
    );
    assert.ok(allMarkers(on53).length >= 3, "A′ gate on (5.3): markers expected");
    assert.deepEqual(allMarkers(off53), [], "A′ gate off (flash): no markers");
    assert.deepEqual(withoutMarkers(on53), withoutMarkers(off53));
  });
});

/**
 * fork-module(#238 glmFlashCacheMarkers) — A″: the flash sibling joins behind
 * OMNIROUTE_GLM53_FLASH_CACHE_MARKERS (default off). The 2026-12-27 read
 * (#340 note 53164) found flash's own measured lesion: climb + async-window
 * white loss (287M tok/5d; the gap<15s slice alone is 160M) — the exact form
 * the system-tail breakpoint anchors. Only the bare id joins: its stamped
 * variants (glm-5.3-flash-{low,high,max}) have no measurement of their own,
 * so the S1 sibling-exclusion discipline keeps them out (the #224 lesson:
 * a gate must never exceed the measured list).
 */
describe("glm-5.3-flash gated rollout (A″ #238)", () => {
  const GATE_ENV = "OMNIROUTE_GLM53_FLASH_CACHE_MARKERS";

  /** Set/clear the gate env around `fn`, always restoring the prior value. */
  function withFlashGate<T>(value: string | null, fn: () => T): T {
    const saved = process.env[GATE_ENV];
    try {
      if (value === null) delete process.env[GATE_ENV];
      else process.env[GATE_ENV] = value;
      return fn();
    } finally {
      if (saved === undefined) delete process.env[GATE_ENV];
      else process.env[GATE_ENV] = saved;
    }
  }

  test("default-off: bare flash stays unmarked with the env unset", () => {
    const out = withFlashGate(null, () =>
      prepareClaudeRequest(threeTurnBody(), "glm-cn", false, "glm-cn/glm-5.3-flash")
    );
    assert.deepEqual(allMarkers(out), []);
  });

  test("gate keeps strict truthy semantics: 0/false/empty/garbage stay off", () => {
    for (const value of ["0", "false", "", "sure"]) {
      const out = withFlashGate(value, () =>
        prepareClaudeRequest(threeTurnBody(), "glm-cn", false, "glm-cn/glm-5.3-flash")
      );
      assert.deepEqual(allMarkers(out), [], `value ${JSON.stringify(value)} must stay off`);
    }
  });

  test("gate on: bare glm-5.3-flash gets the same no-ttl breakpoints as 5.3", () => {
    const out = withFlashGate("1", () =>
      prepareClaudeRequest(threeTurnBody(), "glm-cn", false, "glm-cn/glm-5.3-flash")
    );
    const markers = allMarkers(out);
    assert.ok(markers.length >= 3, `expected ≥3 markers, got ${markers.length}`);
    assert.ok(markers.length <= 4, `hard cap is 4 breakpoints, got ${markers.length}`);
    for (const m of markers) assert.deepEqual(m, NO_TTL);
  });

  test("gate on: the marker lands on the system tail block", () => {
    const out = withFlashGate("true", () =>
      prepareClaudeRequest(threeTurnBody(), "glm-cn", false, "glm-cn/glm-5.3-flash")
    );
    const system = out.system as Block[];
    assert.ok(Array.isArray(system) && system.length >= 1);
    const marked = system.filter((b) => b.cache_control);
    assert.equal(marked.length, 1, "exactly one system block carries the marker");
    assert.equal(system.indexOf(marked[0]), system.length - 1, "the marker is on the tail block");
    assert.deepEqual(marked[0].cache_control, NO_TTL);
  });

  test("gate on: the flash sibling's stamped variants stay out (no own measurement)", () => {
    for (const id of ["glm-5.3-flash-low", "glm-5.3-flash-high", "glm-5.3-flash-max"]) {
      const out = withFlashGate("1", () =>
        prepareClaudeRequest(threeTurnBody(), "glm-cn", false, `glm-cn/${id}`)
      );
      assert.deepEqual(allMarkers(out), [], id);
    }
  });

  test("gate on: full translator path openai→claude for flash ships breakpoints", () => {
    const openaiBody = {
      model: "glm-cn/glm-5.3-flash",
      messages: [
        { role: "system", content: "Be brief." },
        { role: "user", content: "Hello" },
        { role: "assistant", content: "Hi there" },
        { role: "user", content: "How are you?" },
      ],
    };
    const out = withFlashGate("1", () => {
      const translated = openaiToClaudeRequest("glm-cn/glm-5.3-flash", openaiBody, false, {
        _provider: "glm-cn",
      }) as Record<string, unknown>;
      return prepareClaudeRequest(translated, "glm-cn", false, "glm-cn/glm-5.3-flash", {
        fallbackToHeuristicWhenNoMarkers: true,
      });
    });
    const markers = allMarkers(out);
    assert.ok(markers.length >= 2, `expected breakpoints on the shipped body, got none`);
    for (const m of markers) assert.deepEqual(m, NO_TTL);
  });

  test("gate on: claude-source preserve mode stays byte-untouched (relay path)", () => {
    const body = threeTurnBody();
    const messages = body.messages as Message[];
    messages[4].content[0].cache_control = { type: "ephemeral" };
    (body.system as Block[])[0].cache_control = { type: "ephemeral" };
    const before = JSON.stringify(body);
    const out = withFlashGate("1", () =>
      prepareClaudeRequest(body, "glm-cn", true, "glm-cn/glm-5.3-flash")
    );
    assert.equal(JSON.stringify(out), JSON.stringify(JSON.parse(before)));
    assert.equal(allMarkers(out).length, 2);
  });

  test("the env gate is the only switch: flash on-vs-off differs by markers alone", () => {
    const body: Record<string, unknown> = {
      model: "glm-cn/glm-5.3-flash",
      thinking: { type: "enabled", budget_tokens: 2048 },
      system: [{ type: "text", text: "You are a helpful assistant." }],
      tools: [
        {
          name: "get_weather",
          description: "Weather lookup",
          input_schema: { type: "object", properties: {} },
        },
      ],
      messages: [
        { role: "user", content: [{ type: "text", text: "What is the weather in Paris?" }] },
        {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "The user asks about Paris weather.", signature: "" },
            { type: "tool_use", id: "toolu_01", name: "get_weather", input: { city: "Paris" } },
          ],
        },
        {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "toolu_01",
              content: [{ type: "text", text: "18C, cloudy" }],
            },
          ],
        },
        { role: "assistant", content: [{ type: "text", text: "It is 18C and cloudy." }] },
        { role: "user", content: [{ type: "text", text: "And tomorrow?" }] },
      ],
      max_tokens: 512,
    };
    const opts = { fallbackToHeuristicWhenNoMarkers: true };
    const on = withFlashGate("1", () =>
      prepareClaudeRequest(structuredClone(body), "glm-cn", false, "glm-cn/glm-5.3-flash", opts)
    );
    const off = withFlashGate(null, () =>
      prepareClaudeRequest(structuredClone(body), "glm-cn", false, "glm-cn/glm-5.3-flash", opts)
    );
    assert.ok(allMarkers(on).length >= 3, "gate on: markers expected");
    assert.deepEqual(allMarkers(off), [], "gate off: no markers");
    assert.deepEqual(withoutMarkers(on), withoutMarkers(off));
    // …and the flash gate does not leak into the redacted-thinking contract
    // (review B1 decoupling): plain thinking replay survives on both sides.
    const blocks = (on.messages as Message[]).flatMap((m) =>
      Array.isArray(m.content) ? m.content : []
    );
    for (const b of blocks) {
      if (b.type === "thinking" || b.type === "redacted_thinking") {
        assert.equal(b.type, "thinking", "flash gate must not imply redacted_thinking");
      }
    }
  });

  test("gate on: other providers never inherit the flash line", () => {
    const out = withFlashGate("1", () =>
      prepareClaudeRequest(threeTurnBody(), "zai", false, "glm-5.3-flash")
    );
    assert.deepEqual(allMarkers(out), []);
  });
});
