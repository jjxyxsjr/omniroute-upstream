/**
 * fork-module(#61 maxTokens400Forensics) ④ — forensic trail for a max_tokens 4xx that upstream's
 * applyMaxTokensRecovery cannot act on (open-sse/executors/maxTokens400Forensics.ts),
 * plus the wiring contract of the #54 retirement (nnd.52): the fork's inline
 * clamp-and-retry block in base.ts is gone, upstream's recovery is the only one,
 * and exactly ONE forensic hook follows it (anchored in
 * the fork-hooks tables of tests/unit/wiring-guard.test.ts).
 *
 * Before this file the two nnd.24 ④ forensic warns had no test at all.
 * Run: node --import tsx/esm --test tests/unit/max-tokens-400-forensics-61.test.ts
 */
import test from "node:test";
import assert from "node:assert/strict";

import { DefaultExecutor } from "../../open-sse/executors/default.ts";
import {
  __test_resetLearnedMaxTokensCaps,
  getLearnedMaxTokensCap,
} from "../../open-sse/services/learnedMaxTokensCaps.ts";
import { warnUnparsedMaxTokensRejection } from "../../open-sse/executors/maxTokens400Forensics.ts";

// nnd.24 ④ 定案样本: 2026-09-11 mitm capture of the real Ark response bytes (not JSON.parse'd).
const ARK_RAW_ESCAPED_400 =
  '{"error":{"code":"InvalidParameter","message":"The parameter `max_tokens` specified in the request is not valid: integer above maximum value, expected a value \\u003c= 131072, but got 139264 instead."}}';
const PROVIDER = "anthropic-compatible-d70a9997-f802-49b6-92fc-92a60a018fc2";
const MODEL = "ark-code-latest";
const CREDENTIALS = {
  apiKey: "ark-test-key",
  providerSpecificData: {
    prefix: "ark",
    baseUrl: "https://ark.cn-beijing.volces.com/api/coding",
    nodeName: "火山引擎",
    autoSync: true,
    chatPath: "/v1/messages",
    extraApiKeys: [],
    customUserAgent: "",
    apiKeyHealth: {},
    modelsPath: "/v1/models",
  },
};

const err = (status: number, message: string) =>
  new Response(JSON.stringify({ error: { type: "invalid_request_error", message } }), {
    status,
    headers: { "Content-Type": "application/json" },
  });
const ceilingError = (n: number) =>
  `The parameter \`max_tokens\` specified in the request is not valid: integer above maximum value, expected a value <= ${n}, but got 178586 instead.`;
const ok200 = () =>
  new Response(
    JSON.stringify({
      id: "msg_test",
      type: "message",
      role: "assistant",
      model: MODEL,
      content: [{ type: "text", text: "ok" }],
      stop_reason: "end_turn",
      usage: { input_tokens: 10, output_tokens: 2 },
    }),
    { status: 200, headers: { "Content-Type": "application/json" } }
  );
const claudeBody = (maxTokens = 178586) => ({
  model: MODEL,
  system: "You are a helpful assistant.",
  messages: [{ role: "user", content: "回复 OK" }],
  max_tokens: maxTokens,
  stream: true,
});

function capturingLog() {
  const lines: string[] = [];
  return {
    lines,
    log: {
      info: (tag: string, message: string) => lines.push(`INFO ${tag} ${message}`),
      warn: (tag: string, message: string) => lines.push(`WARN ${tag} ${message}`),
      error: (tag: string, message: string) => lines.push(`ERROR ${tag} ${message}`),
      debug: () => {},
    },
  };
}

/** Drive the REAL executor with a scripted upstream; returns dispatch bodies + MAX_TOKENS log lines. */
async function dispatch(body: Record<string, unknown>, responses: Array<() => Response>) {
  __test_resetLearnedMaxTokensCaps();
  const originalFetch = globalThis.fetch;
  const bodies: Array<Record<string, unknown>> = [];
  globalThis.fetch = (async (_url: string, init: RequestInit = {}) => {
    bodies.push(JSON.parse(String(init.body || "{}")));
    return responses[Math.min(bodies.length - 1, responses.length - 1)]();
  }) as typeof fetch;
  const { lines, log } = capturingLog();
  let status = 0;
  try {
    const result = await new DefaultExecutor(PROVIDER).execute({
      model: MODEL,
      body,
      stream: true,
      credentials: CREDENTIALS,
      log: log as never,
    });
    status = result.response.status;
  } catch {
    // stream parsing of a JSON 200 is irrelevant here — only dispatch + logs are asserted
  } finally {
    globalThis.fetch = originalFetch;
  }
  return {
    bodies,
    status,
    maxTokensLines: lines.filter((line) => line.includes("MAX_TOKENS")),
    learned: getLearnedMaxTokensCap(PROVIDER, MODEL),
  };
}

test("#61 ④ leaf: a max_tokens 4xx without a parseable ceiling leaves ONE warn with the evidence", async () => {
  const warnings: string[] = [];
  await warnUnparsedMaxTokensRejection({
    response: err(400, "max_tokens must be an integer"),
    url: "https://upstream.example/v1/messages",
    body: { max_tokens: 178586 },
    log: { warn: (tag, message) => warnings.push(`${tag} ${message}`) },
  });
  assert.equal(warnings.length, 1);
  assert.match(
    warnings[0],
    /^MAX_TOKENS Upstream 400 mentioned max_tokens but no ceiling parsed on https:\/\/upstream\.example\/v1\/messages/
  );
  assert.match(warnings[0], /errText head: .*max_tokens must be an integer/);
  assert.match(warnings[0], /Body: max_tokens=178586$/);

  // 422 is in upstream's recovery scope, so it gets the same trail.
  warnings.length = 0;
  await warnUnparsedMaxTokensRejection({
    response: err(422, "max_tokens must be an integer"),
    url: "u",
    body: { max_tokens: 1 },
    log: { warn: (tag, message) => warnings.push(`${tag} ${message}`) },
  });
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /^MAX_TOKENS Upstream 422 /);
});

test("#61 ④ leaf stays silent where it must", async () => {
  const warnings: string[] = [];
  const log = { warn: (_tag: string, message: string) => warnings.push(message) };
  const url = "https://upstream.example/v1/messages";
  const body = { max_tokens: 178586 };
  // a ceiling DOES parse (plain, and the raw escaped Ark bytes as they arrive on the wire)
  // → upstream acts and logs itself.
  await warnUnparsedMaxTokensRejection({
    response: err(400, ceilingError(131072)),
    url,
    body,
    log,
  });
  await warnUnparsedMaxTokensRejection({
    response: new Response(ARK_RAW_ESCAPED_400, { status: 400 }),
    url,
    body,
    log,
  });
  // not a 4xx, or not about max_tokens
  for (const [status, text] of [
    [200, "{}"],
    [404, "max_tokens must be an integer"],
    [500, "max_tokens must be an integer"],
    [400, "messages: field required"],
  ] as const) {
    await warnUnparsedMaxTokensRejection({ response: err(status, text), url, body, log });
  }
  // no log → nothing to do, and it must not throw
  await warnUnparsedMaxTokensRejection({
    response: err(400, "max_tokens must be an integer"),
    url,
    body,
    log: null,
  });
  assert.deepEqual(warnings, []);
});

test("#61 ④ leaf is best-effort: a consumed body or a throwing logger never rejects", async () => {
  // body already used → clone() would throw; the hook must swallow it
  const consumed = err(400, "max_tokens must be an integer");
  await consumed.text();
  await assert.doesNotReject(
    warnUnparsedMaxTokensRejection({
      response: consumed,
      url: "u",
      body: { max_tokens: 1 },
      log: { warn: () => {} },
    })
  );
  // logger throws → swallowed
  await assert.doesNotReject(
    warnUnparsedMaxTokensRejection({
      response: err(400, "max_tokens must be an integer"),
      url: "u",
      body: { max_tokens: 1 },
      log: {
        warn: () => {
          throw new Error("logger down");
        },
      },
    })
  );
  // no logger object at all
  await assert.doesNotReject(
    warnUnparsedMaxTokensRejection({
      response: err(400, "max_tokens must be an integer"),
      url: "u",
      body: { max_tokens: 1 },
    })
  );
});

test("#54 retired: a 400 with a ceiling still recovers through upstream — one retry, clamped, learned, info only", async () => {
  for (const first of [
    () => err(400, ceilingError(131072)),
    () => new Response(ARK_RAW_ESCAPED_400, { status: 400 }),
  ]) {
    const out = await dispatch(claudeBody(), [first, ok200]);
    assert.equal(out.bodies.length, 2, "exactly one clamp-and-retry");
    assert.equal(out.bodies[0].max_tokens, 178586);
    assert.equal(out.bodies[1].max_tokens, 131072, "retry carries the advertised ceiling");
    assert.equal(out.status, 200);
    assert.equal(out.learned, 131072, "ceiling recorded for the proactive pre-clamp");
    assert.equal(out.maxTokensLines.length, 1, "one MAX_TOKENS line: upstream's retry info");
    assert.match(
      out.maxTokensLines[0],
      /^INFO MAX_TOKENS Upstream 400 rejected max_tokens on .*clamped to 131072 and retrying/
    );
  }
});

test("#61 ④ wiring: an unparseable max_tokens 400 is not retried and leaves the forensic warn", async () => {
  const out = await dispatch(claudeBody(), [() => err(400, "max_tokens must be an integer")]);
  assert.equal(out.bodies.length, 1, "no ceiling → nothing to clamp to → no retry");
  assert.equal(out.status, 400, "the original rejection surfaces");
  assert.equal(out.learned, null);
  assert.equal(out.maxTokensLines.length, 1);
  assert.match(
    out.maxTokensLines[0],
    /^WARN MAX_TOKENS Upstream 400 mentioned max_tokens but no ceiling parsed on .*Body: max_tokens=178586$/
  );
});

test("#54 retired: ceiling advertised but the body is within it → no retry, upstream's info only, ceiling learned", async () => {
  const out = await dispatch(claudeBody(4096), [() => err(400, ceilingError(131072))]);
  assert.equal(out.bodies.length, 1);
  assert.equal(out.status, 400);
  // nnd.52 accepted delta: the fork's duplicate WARN for this shape is gone; upstream logs
  // the same facts (ceiling, url, provider/model) at info, visible at the production log level.
  assert.equal(out.maxTokensLines.length, 1);
  assert.match(
    out.maxTokensLines[0],
    /^INFO MAX_TOKENS Upstream 400 advertised a max_tokens ceiling of 131072 .*body already within it, not retrying/
  );
  // The retired inline block skipped the learning write here; upstream records it.
  assert.equal(out.learned, 131072);
});

test("#54 retired, accepted delta: a LOWER ceiling on the retry is not retried again in the same request", async () => {
  // nnd.51 chained two recoveries (fork block, then upstream's) and could retry twice. Upstream's
  // single-attempt gate stops after one; the lower ceiling is learned on the next such request.
  const out = await dispatch(claudeBody(), [
    () => err(400, ceilingError(131072)),
    () => err(400, ceilingError(8192)),
    ok200,
  ]);
  assert.equal(out.bodies.length, 2, "one retry only (nnd.51: three dispatches)");
  assert.equal(out.bodies[1].max_tokens, 131072);
  assert.equal(out.status, 400, "the second rejection surfaces to the caller");
  assert.equal(out.learned, 131072, "8192 is not learned in this request");
});
