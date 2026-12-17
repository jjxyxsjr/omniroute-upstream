/**
 * Gateway-placed explicit cache breakpoints for Ctyun TokenHub's Chat Completions
 * door (#340 second lever, patch #220).
 *
 * Measured 2026-12-16 (#340 notes 40610 / 40630): a `cache_control:
 * { type: "ephemeral" }` text part makes the door write the prefix
 * (`prompt_tokens_details.created_cache_tokens` = 4096) and read it back as a
 * deterministic hit, while implicit matching alone left a ~10% partial-hit layer
 * on the ctyuntext lane. Member clients speak the OpenAI protocol and send no
 * markers, so the gateway places them — opt-in per connection via
 * `requestDefaults.cacheBreakpointInject: "openai-content"`, anchored on the
 * Ctyun deepseek id. The switch-off path must stay byte-identical to the
 * pre-patch executor output (fixture captured from the base commit).
 *
 * Regenerating the base-commit fixture must follow the fixture's `_meta`
 * recipe: provider name `openai-compatible-test`, the same name these tests
 * use. The capture script stashed in /tmp for the original run passed the
 * bare `openai-compatible` — byte-identical output for these bodies, but not
 * the recipe to copy (review S1).
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { DefaultExecutor } from "../../open-sse/executors/default.ts";
import {
  assertNoCacheBreakpointInjectOnCustomJson,
  injectCacheBreakpoints,
} from "../../open-sse/executors/default/cacheBreakpointInject.ts";
import {
  getCacheBreakpointInject,
  normalizeProviderSpecificData,
  normalizeRequestDefaults,
} from "../../src/lib/providers/requestDefaults.ts";
import { readCacheWriteUsage } from "../../open-sse/utils/cacheWriteUsage.ts";
import { extractUsage } from "../../open-sse/utils/usageTracking.ts";
import { extractUsageFromResponse } from "../../open-sse/handlers/usageExtractor.ts";
import { buildCacheUsageLogMeta } from "../../open-sse/handlers/chatCore/cacheUsageMeta.ts";
import {
  getPromptCacheCreationTokens,
  getPromptCacheCreationTokensOrNull,
} from "../../src/lib/usage/tokenAccounting.ts";

type JsonRecord = Record<string, unknown>;
type Message = { role: string; content: unknown; [key: string]: unknown };

const MODEL = "deepseek-v4.1-flash-1017";
/** providerSpecificData with the switch on (what the executor hands the module). */
const PSD = { requestDefaults: { cacheBreakpointInject: "openai-content" } };
/** Narrow mode: system tail only (the price-gate fallback, same wire form). */
const PSD_SYSTEM_ONLY = { requestDefaults: { cacheBreakpointInject: "openai-system-tail" } };
const creds = (requestDefaults: Record<string, unknown> | undefined) => ({
  apiKey: "k",
  providerSpecificData: requestDefaults ? { requestDefaults } : undefined,
});

// ── bodies ───────────────────────────────────────────────────────────────────

/** Same text as the fixture generator (tests/fixtures/cache-breakpoint-inject). */
const BASE_SYSTEM_TEXT =
  "You are a coding agent working inside a large monorepo. ".repeat(140) +
  "Project map: /srv/app; conventions: TypeScript ESM, tests under tests/unit.";

function fixtureToolLoopBody(): JsonRecord {
  return {
    model: MODEL,
    messages: [
      { role: "system", content: BASE_SYSTEM_TEXT },
      { role: "user", content: "Find where the cache breakpoint injector lives and explain it." },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: "call_1",
            type: "function",
            function: {
              name: "grep",
              arguments: JSON.stringify({ pattern: "cacheBreakpointInject" }),
            },
          },
        ],
      },
      { role: "tool", tool_call_id: "call_1", content: "open-sse/executors/default.ts:834" },
      { role: "user", content: "Thanks. Now summarize the relay-pair gap in three bullets." },
    ],
    tools: [
      {
        type: "function",
        function: {
          name: "grep",
          description: "Search the repository",
          parameters: {
            type: "object",
            properties: { pattern: { type: "string" } },
            required: ["pattern"],
          },
        },
      },
    ],
    reasoning_effort: "medium",
    max_tokens: 4096,
    temperature: 0.2,
    stream_options: { include_usage: true },
    store: false,
  };
}

function fixturePartsBody(): JsonRecord {
  return {
    model: MODEL,
    messages: [
      { role: "system", content: [{ type: "text", text: BASE_SYSTEM_TEXT }] },
      {
        role: "user",
        content: [
          {
            type: "text",
            text: "Here is a long design document. " + "Lorem ipsum dolor sit amet. ".repeat(300),
          },
          { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
        ],
      },
      { role: "assistant", content: "Understood. Ask away." },
      { role: "user", content: "What is the cache write price?" },
    ],
  };
}

/** Long enough for the stable prefix to clear the door's 4096-token minimum. */
const LONG_SYSTEM_TEXT = "You are a coding agent. Follow the repo conventions. ".repeat(400);

function longBody(overrides: Partial<JsonRecord> = {}): JsonRecord {
  return {
    model: MODEL,
    messages: [
      { role: "system", content: LONG_SYSTEM_TEXT },
      { role: "user", content: "First question" },
      { role: "assistant", content: "First answer" },
      { role: "user", content: "Second question" },
      { role: "assistant", content: "Second answer" },
      { role: "user", content: "Third question" },
    ],
    ...overrides,
  };
}

function markers(body: JsonRecord): unknown[] {
  const found: unknown[] = [];
  for (const message of body.messages as Message[]) {
    if (!Array.isArray(message.content)) continue;
    for (const part of message.content as JsonRecord[]) {
      if (part && typeof part === "object" && part.cache_control) found.push(part.cache_control);
    }
  }
  return found;
}

function markedRoles(body: JsonRecord): string[] {
  return (body.messages as Message[])
    .filter((message) => Array.isArray(message.content))
    .filter((message) =>
      (message.content as JsonRecord[]).some((part) => part && part.cache_control)
    )
    .map((message) => message.role);
}

// ── injection shape ──────────────────────────────────────────────────────────

describe("cacheBreakpointInject: placement and shape", () => {
  test("string content becomes a marked text part on system tail + second-to-last message", () => {
    const body = longBody();
    const out = injectCacheBreakpoints(body, PSD, MODEL) as JsonRecord;

    assert.notEqual(out, body, "copy-on-write: a new body object");
    assert.deepEqual(markedRoles(out), ["system", "assistant"]);
    assert.deepEqual(markers(out), [{ type: "ephemeral" }, { type: "ephemeral" }]);
    const [system, , , , secondToLast, last] = out.messages as Message[];
    assert.deepEqual(system.content, [
      { type: "text", text: LONG_SYSTEM_TEXT, cache_control: { type: "ephemeral" } },
    ]);
    assert.deepEqual(secondToLast.content, [
      { type: "text", text: "Second answer", cache_control: { type: "ephemeral" } },
    ]);
    assert.equal(last.content, "Third question", "the last message is never marked");
    // Untouched messages keep their references (no needless copying).
    assert.equal((out.messages as Message[])[1], (body.messages as Message[])[1]);
    assert.equal((out.messages as Message[])[3], (body.messages as Message[])[3]);
  });

  test("part-array content gets the marker on its last text part, other parts untouched", () => {
    const systemParts = [
      { type: "text", text: LONG_SYSTEM_TEXT },
      { type: "text", text: "Tail of the system prompt." },
    ];
    const tailParts = [
      { type: "text", text: "Answer with an image." },
      { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
      { type: "text", text: "  " },
    ];
    const body = longBody({
      messages: [
        { role: "system", content: systemParts },
        { role: "user", content: "First question" },
        { role: "assistant", content: tailParts },
        { role: "user", content: "Second question" },
      ],
    });
    const out = injectCacheBreakpoints(body, PSD, MODEL) as JsonRecord;

    const [system, , tail] = out.messages as Message[];
    const systemOut = system.content as JsonRecord[];
    assert.equal(systemOut[0], systemParts[0], "leading system part keeps its reference");
    assert.deepEqual(systemOut[1], {
      type: "text",
      text: "Tail of the system prompt.",
      cache_control: { type: "ephemeral" },
    });
    const tailOut = tail.content as JsonRecord[];
    assert.equal(tailOut[1], tailParts[1], "image part keeps its reference");
    assert.deepEqual(tailOut[0], {
      type: "text",
      text: "Answer with an image.",
      cache_control: { type: "ephemeral" },
    });
    assert.equal(tailOut[2], tailParts[2], "blank text part is skipped, not marked");
  });

  test("no system turn → only the second-to-last message is marked (one breakpoint)", () => {
    const body = longBody({
      messages: [
        { role: "user", content: LONG_SYSTEM_TEXT },
        { role: "assistant", content: "First answer" },
        { role: "user", content: "Second question" },
      ],
    });
    const out = injectCacheBreakpoints(body, PSD, MODEL) as JsonRecord;

    assert.deepEqual(markedRoles(out), ["assistant"]);
    assert.equal((out.messages as Message[])[0].content, LONG_SYSTEM_TEXT);
  });

  test("second-to-last message without a text block (tool_calls turn, null content) → system only", () => {
    const body = longBody({
      messages: [
        { role: "system", content: LONG_SYSTEM_TEXT },
        { role: "user", content: "Run the search" },
        {
          role: "assistant",
          content: null,
          tool_calls: [{ id: "c1", type: "function", function: { name: "grep", arguments: "{}" } }],
        },
        { role: "tool", tool_call_id: "c1", content: "result" },
      ],
    });
    const out = injectCacheBreakpoints(body, PSD, MODEL) as JsonRecord;

    assert.deepEqual(markedRoles(out), ["system"]);
    assert.equal((out.messages as Message[])[2].content, null);
  });

  // Review S2: the tool role is the tail the tool loop actually relays (previous
  // request's full prefix), so pin markTailTextBlock on it — string and
  // part-array content, marker position and count on the outbound body.
  test("tool-role second-to-last message: string result content gets the tail marker", () => {
    const body = longBody({
      messages: [
        { role: "system", content: LONG_SYSTEM_TEXT },
        { role: "user", content: "Run the search" },
        {
          role: "assistant",
          content: null,
          tool_calls: [{ id: "c1", type: "function", function: { name: "grep", arguments: "{}" } }],
        },
        { role: "tool", tool_call_id: "c1", content: "open-sse/executors/default.ts:834" },
        { role: "user", content: "Now summarize." },
      ],
    });
    const out = injectCacheBreakpoints(body, PSD, MODEL) as JsonRecord;

    assert.deepEqual(markedRoles(out), ["system", "tool"]);
    assert.equal(markers(out).length, 2);
    assert.deepEqual((out.messages as Message[])[3].content, [
      { type: "text", text: "open-sse/executors/default.ts:834", cache_control: { type: "ephemeral" } },
    ]);
    assert.equal((out.messages as Message[])[4].content, "Now summarize.", "last turn stays unmarked");
  });

  test("tool-role tail with a part array: the text part is marked, the non-text part is not", () => {
    const toolParts = [
      { type: "text", text: "match: cacheBreakpointInject.ts" },
      { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
    ];
    const body = longBody({
      messages: [
        { role: "system", content: LONG_SYSTEM_TEXT },
        { role: "user", content: "Show the widget" },
        {
          role: "assistant",
          content: null,
          tool_calls: [{ id: "c1", type: "function", function: { name: "render", arguments: "{}" } }],
        },
        { role: "tool", tool_call_id: "c1", content: toolParts },
        { role: "user", content: "Now summarize." },
      ],
    });
    const out = injectCacheBreakpoints(body, PSD, MODEL) as JsonRecord;

    assert.deepEqual(markedRoles(out), ["system", "tool"]);
    assert.equal(markers(out).length, 2);
    const toolOut = (out.messages as Message[])[3].content as JsonRecord[];
    assert.deepEqual(toolOut[0], {
      type: "text",
      text: "match: cacheBreakpointInject.ts",
      cache_control: { type: "ephemeral" },
    });
    assert.equal(toolOut[1], toolParts[1], "non-text part keeps its reference, unmarked");
  });

  test("tools count toward the stable prefix (tools → system → messages is the door's order)", () => {
    // System alone is under the minimum; a large tool definition lifts it over.
    const body = longBody({
      messages: [
        { role: "system", content: "Short system." },
        { role: "user", content: "q1" },
        { role: "assistant", content: "a1" },
        { role: "user", content: "q2" },
      ],
    });
    assert.equal(injectCacheBreakpoints(body, PSD, MODEL), body);

    const withTools = longBody({
      tools: [
        {
          type: "function",
          function: {
            name: "search",
            description: "d".repeat(20000),
            parameters: { type: "object", properties: { q: { type: "string" } } },
          },
        },
      ],
      messages: body.messages,
    });
    const out = injectCacheBreakpoints(withTools, PSD, MODEL) as JsonRecord;
    assert.deepEqual(markedRoles(out), ["system", "assistant"]);
  });

  test('"openai-system-tail" mode marks only the system tail — the conversation tail is not re-written', () => {
    const body = longBody();
    const out = injectCacheBreakpoints(body, PSD_SYSTEM_ONLY, MODEL) as JsonRecord;

    assert.deepEqual(markedRoles(out), ["system"]);
    assert.equal(markers(out).length, 1);
    const messages = out.messages as Message[];
    assert.equal(messages[1], (body.messages as Message[])[1]);
    assert.equal(
      messages[4],
      (body.messages as Message[])[4],
      "second-to-last keeps its reference"
    );
    assert.equal(messages[4].content, "Second answer");
    // Without a system turn there is nothing to mark in this mode.
    const noSystem = longBody({
      messages: [
        { role: "user", content: LONG_SYSTEM_TEXT },
        { role: "assistant", content: "a1" },
        { role: "user", content: "q2" },
      ],
    });
    assert.equal(injectCacheBreakpoints(noSystem, PSD_SYSTEM_ONLY, MODEL), noSystem);
  });
});

// ── skip conditions ──────────────────────────────────────────────────────────

describe("cacheBreakpointInject: skip conditions return the same object", () => {
  // Explicit helpers, no default parameters: a default would silently switch the
  // switch back on for the `undefined` cases these tests deliberately include.
  const same = (body: unknown) => assert.equal(injectCacheBreakpoints(body, PSD, MODEL), body);

  test("positive control: the same psd + model DOES mark a qualifying body (skip tests are not vacuous)", () => {
    const body = longBody();
    assert.notEqual(injectCacheBreakpoints(body, PSD, MODEL), body);
  });

  test("fewer than three messages", () => {
    same({ model: MODEL, messages: [{ role: "system", content: LONG_SYSTEM_TEXT }] });
    same({
      model: MODEL,
      messages: [
        { role: "system", content: LONG_SYSTEM_TEXT },
        { role: "user", content: "hi" },
      ],
    });
  });

  test("stable prefix under the door's 4096-token minimum", () => {
    same({
      model: MODEL,
      messages: [
        { role: "system", content: "Short system." },
        { role: "user", content: "q1" },
        { role: "assistant", content: "a1" },
        { role: "user", content: "q2" },
      ],
    });
  });

  test("a body that already carries a marker anywhere is left alone (client manages its cache)", () => {
    same(
      longBody({
        messages: [
          { role: "system", content: LONG_SYSTEM_TEXT },
          {
            role: "user",
            content: [{ type: "text", text: "q1", cache_control: { type: "ephemeral" } }],
          },
          { role: "assistant", content: "a1" },
          { role: "user", content: "q2" },
        ],
      })
    );
    // The door also takes breakpoints on tool definitions — those count too.
    same(
      longBody({
        tools: [
          {
            type: "function",
            function: { name: "grep", parameters: { type: "object" } },
            cache_control: { type: "ephemeral" },
          },
        ],
      })
    );
  });

  test("model outside the anchored Ctyun whitelist", () => {
    for (const model of [
      "deepseek-v4-1-flash-261214", // Ark's hyphenated id — another vendor's door
      "deepseek-v4-1-flash-1017",
      "deepseek-v4.1-flash", // no -1017 suffix
      "deepseek-v4.1-flash-1017x",
      "glm-5.2",
      "",
      null,
      undefined,
    ]) {
      const body = longBody();
      assert.equal(
        injectCacheBreakpoints(body, PSD, model),
        body,
        `model ${String(model)} must stay unmarked`
      );
    }
    // The dotted id with a vendor prefix still joins.
    const out = injectCacheBreakpoints(longBody(), PSD, "ctyun/" + MODEL);
    assert.deepEqual(markedRoles(out as JsonRecord), ["system", "assistant"]);
  });

  test("switch off, invalid value, or missing providerSpecificData", () => {
    for (const psd of [
      undefined, // no providerSpecificData at all
      {}, // no requestDefaults
      { requestDefaults: {} },
      { requestDefaults: { cacheBreakpointInject: "yes" } },
      { requestDefaults: { cacheBreakpointInject: true } },
      { requestDefaults: { promptCacheKeyInject: "body" } }, // #214 switch alone
    ]) {
      const body = longBody();
      assert.equal(injectCacheBreakpoints(body, psd, MODEL), body, `psd ${JSON.stringify(psd)}`);
    }
  });

  test("non-Chat shapes (Responses `input`, missing messages) are untouched", () => {
    same({ model: MODEL, input: LONG_SYSTEM_TEXT });
    same({ model: MODEL });
    same(null);
    same([MODEL]);
  });
});

// ── config surface ───────────────────────────────────────────────────────────

describe("cacheBreakpointInject: connection config surface", () => {
  test("requestDefaults normalization keeps only the documented wire forms", () => {
    assert.deepEqual(normalizeRequestDefaults(null, { cacheBreakpointInject: "openai-content" }), {
      cacheBreakpointInject: "openai-content",
    });
    assert.deepEqual(
      normalizeRequestDefaults(null, { cacheBreakpointInject: "openai-system-tail" }),
      { cacheBreakpointInject: "openai-system-tail" }
    );
    assert.equal(
      normalizeRequestDefaults(null, { cacheBreakpointInject: "claude-system" }),
      undefined
    );
    assert.equal(normalizeRequestDefaults(null, { cacheBreakpointInject: true }), undefined);
    assert.equal(
      normalizeRequestDefaults(null, { cacheBreakpointInject: "openai-content-tail" }),
      undefined
    );
    assert.equal(
      normalizeProviderSpecificData("openai-compatible-test", {
        requestDefaults: { cacheBreakpointInject: "nope" },
      }),
      undefined
    );
    // Coexists with the #214 affinity-key switch on the same sub-object.
    assert.deepEqual(
      normalizeRequestDefaults(null, {
        promptCacheKeyInject: "body",
        cacheBreakpointInject: "openai-content",
      }),
      { promptCacheKeyInject: "body", cacheBreakpointInject: "openai-content" }
    );
  });

  test("getCacheBreakpointInject reads the opt-in off the connection psd", () => {
    assert.equal(getCacheBreakpointInject(PSD), "openai-content");
    assert.equal(getCacheBreakpointInject(PSD_SYSTEM_ONLY), "openai-system-tail");
    assert.equal(
      getCacheBreakpointInject({ requestDefaults: { cacheBreakpointInject: "x" } }),
      undefined
    );
    assert.equal(getCacheBreakpointInject({}), undefined);
    assert.equal(getCacheBreakpointInject(undefined), undefined);
  });

  test("custom-JSON connection with an opt-in is refused, not silently ignored", () => {
    assert.throws(
      () => assertNoCacheBreakpointInjectOnCustomJson(PSD),
      /cacheBreakpointInject="openai-content" is not supported on custom-JSON connections/
    );
    assert.throws(
      () => assertNoCacheBreakpointInjectOnCustomJson(PSD_SYSTEM_ONLY),
      /cacheBreakpointInject="openai-system-tail"/
    );
    // No opt-in (or an invalid one normalized away) = no complaint.
    assertNoCacheBreakpointInjectOnCustomJson({});
    assertNoCacheBreakpointInjectOnCustomJson(undefined);
    assertNoCacheBreakpointInjectOnCustomJson(
      creds({ cacheBreakpointInject: "nope" }).providerSpecificData
    );
  });
});

// ── executor wiring ──────────────────────────────────────────────────────────

describe("cacheBreakpointInject: DefaultExecutor.transformRequest wiring", () => {
  test("switch on → markers ride the outbound body next to the #214 affinity key", () => {
    for (const stream of [false, true]) {
      const body = longBody();
      const transformed = new DefaultExecutor("openai-compatible-test").transformRequest(
        MODEL,
        body,
        stream,
        creds({ promptCacheKeyInject: "body", cacheBreakpointInject: "openai-content" })
      ) as JsonRecord;

      assert.deepEqual(markedRoles(transformed), ["system", "assistant"]);
      assert.deepEqual(markers(transformed), [{ type: "ephemeral" }, { type: "ephemeral" }]);
      assert.match(String(transformed.prompt_cache_key), /^omni-/);
      assert.equal((transformed.messages as Message[])[0].content !== LONG_SYSTEM_TEXT, true);
      // The input body is never mutated.
      assert.equal((body.messages as Message[])[0].content, LONG_SYSTEM_TEXT);
    }
  });

  test("narrow mode → only the system tail is marked through the executor too", () => {
    const transformed = new DefaultExecutor("openai-compatible-test").transformRequest(
      MODEL,
      longBody(),
      false,
      creds({ promptCacheKeyInject: "body", cacheBreakpointInject: "openai-system-tail" })
    ) as JsonRecord;
    assert.deepEqual(markedRoles(transformed), ["system"]);
    assert.deepEqual(markers(transformed), [{ type: "ephemeral" }]);
  });

  test("switch off → outbound body is byte-identical to the pre-#220 executor (base-commit fixture)", () => {
    const fixture = JSON.parse(
      readFileSync(
        new URL("../fixtures/cache-breakpoint-inject/off-baseline.json", import.meta.url),
        "utf8"
      )
    ) as { cases: Record<string, string> };
    const bodies: Record<string, () => JsonRecord> = {
      toolLoop: fixtureToolLoopBody,
      parts: fixturePartsBody,
    };
    assert.equal(
      Object.keys(fixture.cases).length,
      4,
      "fixture covers both bodies × both stream modes"
    );

    for (const [name, build] of Object.entries(bodies)) {
      for (const stream of [false, true]) {
        const body = build();
        const transformed = new DefaultExecutor("openai-compatible-test").transformRequest(
          body.model as string,
          body,
          stream,
          creds({ promptCacheKeyInject: "body" })
        );
        assert.equal(
          JSON.stringify(transformed),
          fixture.cases[`${name}|stream=${stream}`],
          `${name} stream=${stream}: switch off must reproduce the base-commit output`
        );
        assert.equal(markers(transformed as JsonRecord).length, 0);
      }
    }
  });
});

// ── cache-write usage parse (the write amount must reach call_logs.tokens_cache_creation) ──

describe("cacheBreakpointInject: Ctyun cache-write usage spellings", () => {
  const base = { prompt_tokens: 12345, completion_tokens: 10, total_tokens: 12355 };
  /** Field name the door actually returns (P2 probe 2026-12-16, #340 note 40610). */
  const measured = {
    ...base,
    prompt_tokens_details: { cached_tokens: 0, created_cache_tokens: 4096 },
  };
  /** Field layout from the vendor's 显式缓存 document. */
  const documented = {
    ...base,
    prompt_tokens_details: {
      cached_tokens: 0,
      cache_creation: { ephemeral_5m_input_tokens: 4096, cache_creation_input_tokens: 4096 },
      cache_type: "ephemeral",
    },
  };
  /** Implicit-only traffic: the door reports an explicit zero. */
  const reportedZero = {
    ...base,
    prompt_tokens_details: { cached_tokens: 8192, created_cache_tokens: 0 },
  };

  test("readCacheWriteUsage reads both spellings, keeps reported-zero, stays null when absent", () => {
    assert.equal(readCacheWriteUsage(measured).total, 4096);
    assert.equal(readCacheWriteUsage(measured).status, "unknown");
    assert.equal(readCacheWriteUsage(documented).total, 4096);
    assert.equal(readCacheWriteUsage(documented).fiveMinute, 4096);
    assert.equal(readCacheWriteUsage(documented).status, "partial");
    assert.equal(readCacheWriteUsage(reportedZero).total, 0);
    const absent = { ...base, prompt_tokens_details: { cached_tokens: 8192 } };
    assert.equal(readCacheWriteUsage(absent).total, null);
    assert.equal(readCacheWriteUsage(absent).status, "unknown");
    const invalid = { ...base, prompt_tokens_details: { created_cache_tokens: "abc" } };
    assert.equal(readCacheWriteUsage(invalid).total, null);
    assert.equal(readCacheWriteUsage(invalid).status, "invalid");
    // Review S3: a negative counter is garbage the same way a non-number is —
    // it must never surface as a write amount (expectations captured from a
    // probe run of readCacheWriteUsage, not hand-derived).
    const negative = { ...base, prompt_tokens_details: { created_cache_tokens: -5 } };
    assert.equal(readCacheWriteUsage(negative).total, null);
    assert.equal(readCacheWriteUsage(negative).status, "invalid");
  });

  test("stream chunk and non-stream response both land the write amount with reported evidence", () => {
    for (const usage of [measured, documented]) {
      const stream = extractUsage({ choices: [], usage });
      const nonStream = extractUsageFromResponse({ choices: [], usage }, "openai-compatible-test");
      for (const [label, normalized] of [
        ["stream", stream],
        ["nonStream", nonStream],
      ] as const) {
        assert.equal((normalized as JsonRecord).cache_creation_input_tokens, 4096, label);
        assert.equal(readCacheWriteUsage(normalized).total, 4096, label);
        assert.deepEqual(
          (normalized as JsonRecord).usage_evidence,
          {
            input: { source: "reported" },
            output: { source: "reported" },
            cacheRead: { source: "reported" },
            cacheCreation: { source: "reported" },
          },
          `${label}: cache creation is reported, not unknown`
        );
        assert.equal(getPromptCacheCreationTokens(normalized), 4096, label);
        assert.equal(getPromptCacheCreationTokensOrNull(normalized), 4096, label);
      }
      assert.deepEqual(buildCacheUsageLogMeta(usage), {
        cacheReadTokens: 0,
        cacheCreationTokens: 4096,
      });
    }
  });

  test("reported zero stays a reported zero (N/A is reserved for vendors without the field)", () => {
    const stream = extractUsage({ choices: [], usage: reportedZero });
    assert.equal(readCacheWriteUsage(stream).total, 0);
    const plain = extractUsage({
      choices: [],
      usage: { ...base, prompt_tokens_details: { cached_tokens: 8192 } },
    });
    assert.equal(readCacheWriteUsage(plain).total, null);
    assert.equal(getPromptCacheCreationTokensOrNull(plain), null);
  });

  test("existing spellings keep their precedence (tier sum, aliases, invalid handling)", () => {
    const tiersOnly = {
      ...base,
      prompt_tokens_details: {
        cache_creation: { ephemeral_5m_input_tokens: 30, ephemeral_1h_input_tokens: 70 },
      },
    };
    assert.equal(readCacheWriteUsage(tiersOnly).total, 100);
    assert.equal(readCacheWriteUsage(tiersOnly).status, "reported");
    const named = {
      ...base,
      prompt_tokens_details: { cache_creation_tokens: 1911, created_cache_tokens: 1 },
    };
    assert.equal(readCacheWriteUsage(named).total, 1911, "established names win over the new ones");
    const digitalOcean = { ...base, cache_created_input_tokens: 20 };
    assert.equal(readCacheWriteUsage(digitalOcean).total, 20);
  });
});
