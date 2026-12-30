/**
 * GitLab #440 / 二开#434 — credential probes follow the connection's model
 * modality (#417 note 55680: an hourly chat/models probe against a rerank
 * connection produced a 404 task_not_found wall line every hour; the rerank
 * endpoint only serves POST /rerank).
 *
 * Red-proof layers:
 *  ① a connection whose model entries are all apiFormat=rerank is probed with
 *     a rerank request (POST /rerank), never GET /models or POST
 *     /chat/completions;
 *  ② an all-chat connection's probe sequence is byte-for-byte the pre-patch
 *     one (GET /models → POST /chat/completions fallback);
 *  ③ the probePolicy read is pure on the connection row (no DB on this seam).
 */
import test from "node:test";
import assert from "node:assert/strict";

const { validateOpenAICompatibleProvider } =
  await import("../../src/lib/providers/validation/openaiFormat.ts");
const { resolveProbeModality } = await import("../../src/lib/credentialHealth/probeModality.ts");

const originalFetch = globalThis.fetch;
test.afterEach(() => {
  globalThis.fetch = originalFetch;
});

const BASE = "https://gw.example.com/v1";

type Call = { url: string; init: RequestInit };

function recordingFetch(reply: (url: string, init: RequestInit) => Response): Call[] {
  const calls: Call[] = [];
  globalThis.fetch = (async (url: string, init: RequestInit = {}) => {
    calls.push({ url: String(url), init });
    return reply(String(url), init);
  }) as typeof fetch;
  return calls;
}

test("① resolveProbeModality: all-rerank entries read as the rerank modality", () => {
  assert.equal(
    resolveProbeModality({
      models: [
        { id: "bge-reranker", apiFormat: "rerank" },
        { id: "bge-reranker-v2", apiFormat: "rerank" },
      ],
    }),
    "rerank"
  );
});

test("① a rerank-modality connection gets the rerank probe, never chat/models", async () => {
  const calls = recordingFetch((url) => {
    if (url.endsWith("/rerank")) {
      return Response.json({ results: [{ index: 0, relevance_score: 0.9 }] });
    }
    return new Response("not found", { status: 404 });
  });
  const result = await validateOpenAICompatibleProvider({
    apiKey: "sk-test",
    providerSpecificData: { baseUrl: BASE, validationModelId: "bge-reranker" },
    connectionModels: [{ id: "bge-reranker", apiFormat: "rerank" }],
  });
  assert.equal(result.valid, true, String((result as { error?: unknown }).error));
  assert.equal((result as { method?: string }).method, "rerank_endpoint");
  assert.ok(
    calls.some((c) => c.url.endsWith("/rerank")),
    `expected a POST /rerank probe: ${calls.map((c) => c.url).join(", ")}`
  );
  assert.ok(
    !calls.some((c) => c.url.endsWith("/models")),
    "rerank connection must not be probed via GET /models"
  );
  assert.ok(
    !calls.some((c) => c.url.endsWith("/chat/completions")),
    "rerank connection must not be probed via POST /chat/completions (the 404-noise probe)"
  );
});

test("② an all-chat connection keeps the pre-patch probe sequence", async () => {
  const calls = recordingFetch((url) => {
    if (url.endsWith("/models")) return Response.json({ data: [{ id: "m" }] });
    return Response.json({ choices: [{ message: { content: "ok" } }] });
  });
  const result = await validateOpenAICompatibleProvider({
    apiKey: "sk-test",
    providerSpecificData: { baseUrl: BASE },
    connectionModels: [{ id: "glm-5.3", apiFormat: "chat-completions" }],
  });
  assert.equal(result.valid, true, String((result as { error?: unknown }).error));
  assert.equal((result as { method?: string }).method, "models_endpoint");
  assert.deepEqual(
    calls.map((c) => c.url.replace(BASE, "")),
    ["/models"],
    "chat connection probe order must not change"
  );
});

test("③ mixed/no-entry connections fall back to the chat modality (fail-open)", () => {
  assert.equal(
    resolveProbeModality({ models: [{ id: "m", apiFormat: "chat-completions" }] }),
    "chat"
  );
  assert.equal(resolveProbeModality({ models: [] }), "chat");
  assert.equal(resolveProbeModality({ models: undefined }), "chat");
  assert.equal(resolveProbeModality({}), "chat");
});

test("① embeddings-only entries read as the embeddings modality", () => {
  assert.equal(
    resolveProbeModality({
      models: [{ id: "text-embed", apiFormat: "embeddings" }],
    }),
    "embeddings"
  );
});
