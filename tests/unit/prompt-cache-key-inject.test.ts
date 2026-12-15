import test from "node:test";
import assert from "node:assert/strict";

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

test("body mode does not inject when no affinity key resolves (bare first turn)", () => {
  const body = { model: "m", messages: [{ role: "user", content: "hi" }] };

  const transformed = injectPromptCacheKeyParam(body, withMode("body").providerSpecificData);

  assert.equal((transformed as Record<string, unknown>).prompt_cache_key, undefined);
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

test("header mode without a resolvable key sends no header", () => {
  const body = { model: "m", messages: [{ role: "user", content: "hi" }] };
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
