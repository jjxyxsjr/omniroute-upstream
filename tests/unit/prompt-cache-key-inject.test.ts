import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";

import { DefaultExecutor } from "../../open-sse/executors/default.ts";
import {
  ARK_PROMPT_CACHE_HEADER,
  applyPromptCacheKeyHeader,
  assertNoPromptCacheKeyInjectOnCustomJson,
  injectPromptCacheKeyParam,
} from "../../open-sse/executors/default/promptCacheKeyInject.ts";
import { resolvePromptCacheAffinityKey } from "../../open-sse/services/combo/promptCacheAffinity.ts";
import {
  getPromptCacheKeyInject,
  normalizeProviderSpecificData,
  normalizeRequestDefaults,
} from "../../src/lib/providers/requestDefaults.ts";

function withMode(mode: unknown) {
  return { apiKey: "k", providerSpecificData: { requestDefaults: { promptCacheKeyInject: mode } } };
}

function sessionBody(...turns: string[]): Record<string, unknown> {
  return {
    model: "deepseek-v4.1-flash",
    messages: [
      { role: "system", content: "You are a coding agent. Project map: /srv/app" },
      ...turns.map((text, index) => ({
        role: index % 2 === 0 ? "user" : "assistant",
        content: text,
      })),
    ],
  };
}

function affinityKey(body: Record<string, unknown>): string {
  const resolution = resolvePromptCacheAffinityKey(body);
  assert.ok(resolution, "test body must resolve an affinity key");
  return resolution.key;
}

test("body mode injects the routing-layer affinity key as prompt_cache_key", () => {
  const body = sessionBody("first question", "first answer", "second question");
  const executor = new DefaultExecutor("openai-compatible-test");

  const transformed = executor.transformRequest(
    "deepseek-v4.1-flash",
    body,
    false,
    withMode("body")
  ) as Record<string, unknown>;

  assert.equal(transformed.prompt_cache_key, affinityKey(body));
  assert.match(String(transformed.prompt_cache_key), /^omni-/);
});

test("body mode leaves an explicit client prompt_cache_key untouched", () => {
  const body = { ...sessionBody("hello"), prompt_cache_key: "client-key" };

  const transformed = new DefaultExecutor("openai-compatible-test").transformRequest(
    "deepseek-v4.1-flash",
    body,
    false,
    withMode("body")
  ) as Record<string, unknown>;

  assert.equal(transformed.prompt_cache_key, "client-key");
});

test("body mode promotes an explicit metadata key and truncates it to 64 chars", () => {
  const longKey = "k".repeat(100);
  const body = { ...sessionBody("hello"), metadata: { prompt_cache_key: longKey } };

  const transformed = new DefaultExecutor("openai-compatible-test").transformRequest(
    "deepseek-v4.1-flash",
    body,
    false,
    withMode("body")
  ) as Record<string, unknown>;

  assert.equal((transformed.prompt_cache_key as string).length, 64);
});

test("no switch, invalid switch value, and missing providerSpecificData all stay off", () => {
  const body = sessionBody("hello");
  const executor = new DefaultExecutor("openai-compatible-test");

  const untouched = executor.transformRequest("deepseek-v4.1-flash", body, false, {
    apiKey: "k",
  }) as Record<string, unknown>;
  const invalid = executor.transformRequest(
    "deepseek-v4.1-flash",
    body,
    false,
    withMode("yes")
  ) as Record<string, unknown>;
  const noPsd = executor.transformRequest("deepseek-v4.1-flash", body, false, {
    apiKey: "k",
  }) as Record<string, unknown>;

  assert.equal(untouched.prompt_cache_key, undefined);
  assert.equal(invalid.prompt_cache_key, undefined);
  assert.equal(noPsd.prompt_cache_key, undefined);
});

test("body mode injects the single-turn fallback key when the routing resolver declines", () => {
  // The single-turn family (single user turn, no system) previously went out
  // keyless; the fallback derives the same-format key from the turn's text.
  const body = { model: "m", messages: [{ role: "user", content: "hi" }] };

  const transformed = injectPromptCacheKeyParam(
    body,
    withMode("body").providerSpecificData
  ) as Record<string, unknown>;

  const expected = `omni-${createHash("sha256").update("hi").digest("hex").slice(0, 32)}`;
  assert.equal(transformed.prompt_cache_key, expected);
});

test("the nvidia denylist still strips an injected prompt_cache_key", () => {
  const body = sessionBody("hello");

  const transformed = new DefaultExecutor("nvidia").transformRequest(
    "z-ai/glm-5.2",
    body,
    false,
    withMode("body")
  ) as Record<string, unknown>;

  assert.equal(transformed.prompt_cache_key, undefined);
});

test("header mode sets X-Prompt-Cache-Id to the same affinity key", () => {
  const body = sessionBody("first question", "first answer", "second question");
  const executor = new DefaultExecutor("openai-compatible-test");

  const headers = executor.buildHeaders(withMode("header"), false, null, "m", undefined, body);

  assert.equal(headers[ARK_PROMPT_CACHE_HEADER], affinityKey(body));
});

test("header mode never overwrites an operator-configured header (any casing)", () => {
  const body = sessionBody("hello");
  const credentials = {
    apiKey: "k",
    providerSpecificData: {
      requestDefaults: { promptCacheKeyInject: "header" },
      customHeaders: { "x-prompt-cache-id": "operator-value" },
    },
  };

  const headers = new DefaultExecutor("openai-compatible-test").buildHeaders(
    credentials,
    false,
    null,
    "m",
    undefined,
    body
  );

  assert.equal(headers["x-prompt-cache-id"], "operator-value");
  assert.equal(headers[ARK_PROMPT_CACHE_HEADER], undefined);
});

test("header mode falls back to the same single-turn key the body mode derives", () => {
  // The header form must share the fallback so both wire forms agree.
  const body = { model: "m", messages: [{ role: "user", content: "hi" }] };
  const headers: Record<string, string> = {};

  applyPromptCacheKeyHeader(headers, body, withMode("header").providerSpecificData);

  const viaBody = injectPromptCacheKeyParam(body, withMode("body").providerSpecificData) as Record<
    string,
    unknown
  >;

  assert.equal(headers[ARK_PROMPT_CACHE_HEADER], viaBody.prompt_cache_key);
  assert.match(headers[ARK_PROMPT_CACHE_HEADER], /^omni-[0-9a-f]{32}$/);
});

test("header mode with no hashable first-turn text sends no header", () => {
  const body = { model: "m", messages: [{ role: "user", content: "" }] };
  const headers: Record<string, string> = {};

  applyPromptCacheKeyHeader(headers, body, withMode("header").providerSpecificData);

  assert.equal(headers[ARK_PROMPT_CACHE_HEADER], undefined);
});

test("growing conversation turns keep one stable affinity key", () => {
  const turn1 = sessionBody("first question");
  const turn2 = sessionBody("first question", "first answer", "second question");

  const key1 = injectPromptCacheKeyParam(turn1, withMode("body").providerSpecificData) as Record<
    string,
    unknown
  >;
  const key2 = injectPromptCacheKeyParam(turn2, withMode("body").providerSpecificData) as Record<
    string,
    unknown
  >;

  assert.equal(key1.prompt_cache_key, key2.prompt_cache_key);
});

test("requestDefaults normalization keeps only the two documented wire forms", () => {
  assert.deepEqual(
    normalizeRequestDefaults("openai-compatible-test", { promptCacheKeyInject: "body" }),
    { promptCacheKeyInject: "body" }
  );
  assert.deepEqual(
    normalizeRequestDefaults("openai-compatible-test", { promptCacheKeyInject: "header" }),
    { promptCacheKeyInject: "header" }
  );
  assert.equal(
    normalizeRequestDefaults("openai-compatible-test", { promptCacheKeyInject: true }),
    undefined
  );
  assert.equal(
    normalizeProviderSpecificData("openai-compatible-test", {
      requestDefaults: { promptCacheKeyInject: "nope" },
    }),
    undefined
  );
});

test("getPromptCacheKeyInject reads the opt-in off the connection psd", () => {
  assert.equal(getPromptCacheKeyInject(withMode("body").providerSpecificData), "body");
  assert.equal(getPromptCacheKeyInject(withMode("header").providerSpecificData), "header");
  assert.equal(getPromptCacheKeyInject({}), undefined);
  assert.equal(getPromptCacheKeyInject(undefined), undefined);
});

test("custom-JSON connection with an opt-in is refused, not silently ignored", () => {
  // executeCustomJson builds its own payload/headers and never reaches the injection hooks.
  assert.throws(
    () => assertNoPromptCacheKeyInjectOnCustomJson(withMode("body").providerSpecificData),
    /not supported on custom-JSON connections/
  );
  assert.throws(
    () => assertNoPromptCacheKeyInjectOnCustomJson(withMode("header").providerSpecificData),
    /promptCacheKeyInject="header"/
  );
  // No opt-in (or an invalid one normalized away) = no complaint.
  assertNoPromptCacheKeyInjectOnCustomJson({});
  assertNoPromptCacheKeyInjectOnCustomJson(undefined);
  assertNoPromptCacheKeyInjectOnCustomJson(withMode("nope").providerSpecificData);
});

test("header mode is a documented no-op on Claude Code protocol connections (early return)", () => {
  // anthropic-compatible-cc-* returns ccHeaders from buildHeaders before the hook runs.
  const body = sessionBody("first question", "first answer", "second question");
  const executor = new DefaultExecutor("anthropic-compatible-cc-test");
  const headers = executor.buildHeaders(withMode("header"), false, null, "m", undefined, body);
  assert.equal(headers[ARK_PROMPT_CACHE_HEADER], undefined);
});

// ── outbound single-turn fallback ───────────────────────────────────────

// Pre-fallback outbound resolution (routing resolver only), inlined from the old
// outboundCacheAffinityKey body to lock byte-identical behavior for every
// request the resolver can still key.
function legacyOutboundKey(body: Record<string, unknown>): string | null {
  const resolution = resolvePromptCacheAffinityKey(body);
  if (!resolution) return null;
  return resolution.key.slice(0, 64);
}

function fallbackKeyFor(content: unknown): string | undefined {
  const body = { model: "m", messages: [{ role: "user", content }] };
  const transformed = injectPromptCacheKeyParam(
    body,
    withMode("body").providerSpecificData
  ) as Record<string, unknown>;
  return transformed.prompt_cache_key as string | undefined;
}

test("single-turn fallback: byte-identical requests resolve the same key", () => {
  const a = { model: "m", messages: [{ role: "user", content: "same question" }] };
  const b = { model: "m", messages: [{ role: "user", content: "same question" }] };
  assert.equal(fallbackKeyFor(a), fallbackKeyFor(b));
});

test("single-turn fallback: different leading text resolves different keys", () => {
  assert.notEqual(fallbackKeyFor("question A"), fallbackKeyFor("question B"));
});

test("single-turn fallback: differences beyond the 2048-char window keep one key", () => {
  const head = "x".repeat(2048);
  assert.equal(
    fallbackKeyFor(`${head}tail-version-one`),
    fallbackKeyFor(`${head}tail-version-two`)
  );
  // Exactly at the boundary: char 2048 (0-based) is the first one outside.
  assert.equal(fallbackKeyFor(head), fallbackKeyFor(`${head}z`));
});

test("single-turn fallback: differences inside the window change the key (boundary)", () => {
  const head = "x".repeat(2048);
  const alteredLastChar = `${head.slice(0, 2047)}y`;
  assert.notEqual(fallbackKeyFor(head), fallbackKeyFor(alteredLastChar));
});

test("single-turn fallback: an explicit client key still wins", () => {
  const body = {
    model: "m",
    messages: [{ role: "user", content: "hi" }],
    prompt_cache_key: "client-key",
  };
  const transformed = injectPromptCacheKeyParam(
    body,
    withMode("body").providerSpecificData
  ) as Record<string, unknown>;
  assert.equal(transformed.prompt_cache_key, "client-key");
});

test("single-turn fallback: an explicit metadata key is promoted over the fallback", () => {
  const body = {
    model: "m",
    messages: [{ role: "user", content: "hi" }],
    metadata: { prompt_cache_key: "meta-key" },
  };
  const transformed = injectPromptCacheKeyParam(
    body,
    withMode("body").providerSpecificData
  ) as Record<string, unknown>;
  assert.equal(transformed.prompt_cache_key, "meta-key");
});

test("resolver-keyed requests keep byte-identical outbound bodies (pre-fallback lock)", () => {
  const bodies = [
    sessionBody("first question", "first answer", "second question"),
    sessionBody("hello"),
  ];
  for (const body of bodies) {
    const transformed = injectPromptCacheKeyParam(
      body,
      withMode("body").providerSpecificData
    ) as Record<string, unknown>;
    assert.equal(transformed.prompt_cache_key, legacyOutboundKey(body));
    assert.match(String(transformed.prompt_cache_key), /^omni-/);
  }
});

test("multimodal first turn: text parts feed the hash, images never do", () => {
  const text = { type: "text", text: "describe this diagram" };
  const imageA = { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } };
  const imageB = { type: "image_url", image_url: { url: "https://example.com/other.png" } };

  // Same text, different image bytes → same key (images are not hashed).
  assert.equal(fallbackKeyFor([text, imageA]), fallbackKeyFor([text, imageB]));
  // Different text → different key.
  assert.notEqual(
    fallbackKeyFor([text, imageA]),
    fallbackKeyFor([{ type: "text", text: "describe that diagram" }, imageA])
  );
});

test("empty or image-only first-turn content sends no key", () => {
  const imageOnly = [{ type: "image_url", image_url: { url: "https://example.com/x.png" } }];
  for (const content of ["", null, undefined, [], imageOnly]) {
    assert.equal(fallbackKeyFor(content), undefined);
  }
});

test("Responses-form single-turn bodies fall back to the same key", () => {
  const asMessages = { model: "m", messages: [{ role: "user", content: "hello dispatcher" }] };
  const asInput = { model: "m", input: "hello dispatcher" };
  assert.equal(fallbackKeyFor(asInput), fallbackKeyFor(asMessages));

  const asInputArray = { model: "m", input: [{ role: "user", content: "hello dispatcher" }] };
  assert.equal(fallbackKeyFor(asInputArray), fallbackKeyFor(asMessages));
});

test("a role-less first message falls back like a user turn (analyzer parity)", () => {
  const body = { model: "m", messages: [{ content: "hi" }] };
  const transformed = injectPromptCacheKeyParam(
    body,
    withMode("body").providerSpecificData
  ) as Record<string, unknown>;
  const expected = `omni-${createHash("sha256").update("hi").digest("hex").slice(0, 32)}`;
  assert.equal(transformed.prompt_cache_key, expected);
});

test("an assistant-first turn keys through the resolver, not the fallback", () => {
  // The analyzer counts any assistant-led message as prefix (string content
  // included), so this shape was keyed before the fallback and must stay byte-identical
  // — the fallback only fills cases the resolver declines.
  const body = { model: "m", messages: [{ role: "assistant", content: "hello" }] };
  const transformed = injectPromptCacheKeyParam(
    body,
    withMode("body").providerSpecificData
  ) as Record<string, unknown>;
  assert.equal(transformed.prompt_cache_key, legacyOutboundKey(body));
  assert.notEqual(transformed.prompt_cache_key, undefined);
});
