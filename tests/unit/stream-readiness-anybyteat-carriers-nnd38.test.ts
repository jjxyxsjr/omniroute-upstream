/**
 * nnd.38 (#47/#30/#72): the zero-first-byte signal must survive from the
 * readiness gate to the attempt loop on at least one of its two carriers.
 *
 * The v3.8.52 restructure dropped BOTH carriers — the leg-result `anyByteAt`
 * field was lost in the streamingTail result construction, and the
 * X-OmniRoute-Any-Byte-At response header was emitted but never parsed —
 * which silently disabled the nnd.20 zero-byte rule (a silent upstream must
 * terminate, never be re-sent; 9-08 heap-amplification lesson).
 *
 * These tests drive the REAL producer (ensureStreamReadiness against
 * controllable streams) and the REAL dual-carrier resolver so a future
 * carrier drop fails here instead of in production.
 *
 * nnd20/nnd21 并入 per iid 260 测试并簇，2026-11-28：stream-readiness-anybyte-
 * nnd20.test.ts（成功路径保 firstContentEventAt）与 stream-readiness-anybyte-
 * header-nnd21.test.ts（候C 头解析边界 / early-EOF 带头 / 成功且无头）的独有
 * 断言迁入本文件，旧文件删除，断言一条不丢。
 */
import test from "node:test";
import assert from "node:assert/strict";

import {
  ensureStreamReadiness,
  ANY_BYTE_AT_HEADER,
  parseAnyByteAtHeader,
} from "../../open-sse/utils/streamReadiness.ts";
import {
  shouldSwitchConnectionOnStreamReadinessTimeout,
  resolveStreamReadinessAnyByteAt,
} from "../../src/sse/handlers/chatHelpers.ts";

function silentBody(): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start() {
      // Never enqueues anything: transport accepted, zero bytes ever.
    },
  });
}

function pingThenSilentBody(): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      // A keepalive ping arrives (raw bytes = transport alive), then silence —
      // the "bytes but no content" stall shape.
      controller.enqueue(new TextEncoder().encode(": ping\n\n"));
    },
  });
}

function responseWith(body: ReadableStream<Uint8Array>): Response {
  return new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

const encoder = new TextEncoder();

// ── Producer: the readiness gate stamps both carriers ───────────────────────

test("producer: zero-byte hang → anyByteAt null + header 'none' + typed 504", async () => {
  const result = await ensureStreamReadiness(responseWith(silentBody()), { timeoutMs: 60 });

  assert.equal(result.ok, false);
  assert.equal(result.code, "STREAM_READINESS_TIMEOUT");
  assert.equal(result.anyByteAt, null, "zero bytes ever → explicit null, not undefined");
  const response = (result as { response?: Response }).response;
  assert.equal(response?.status, 504);
  assert.equal(response?.headers.get("X-OmniRoute-Any-Byte-At"), "none");
  assert.equal(response?.headers.get("Retry-After"), "1");
});

test("producer: ping-only stream → anyByteAt timestamp + header carries it", async () => {
  const before = Date.now();
  const result = await ensureStreamReadiness(responseWith(pingThenSilentBody()), {
    timeoutMs: 60,
    maxTimeoutMs: 80,
  });

  assert.equal(result.ok, false);
  assert.equal(result.code, "STREAM_READINESS_TIMEOUT");
  const anyByteAt = (result as { anyByteAt?: number | null }).anyByteAt;
  assert.ok(
    typeof anyByteAt === "number" && anyByteAt >= before && anyByteAt <= Date.now() + 50,
    "ping byte timestamp survives (nnd.20 bound: not a far-future stamp)"
  );
  const response = (result as { response?: Response }).response;
  const headerValue = response?.headers.get("X-OmniRoute-Any-Byte-At");
  assert.match(
    String(headerValue),
    /^\d+$/,
    "header carries the epoch-ms form"
  );
  // nnd.21 候C: the header must parse back into the same arrival window, not
  // merely look like digits.
  const parsed = parseAnyByteAtHeader(headerValue);
  assert.ok(
    typeof parsed === "number" && parsed >= before && parsed <= Date.now() + 50,
    `header parses back into the byte-arrival window, got ${parsed}`
  );
});

test("候C: early-EOF failure also carries the header (uniform signal)", async () => {
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      controller.enqueue(encoder.encode(": ping\n\n"));
      controller.close();
    },
  });
  const result = await ensureStreamReadiness(new Response(stream, { status: 200 }), {
    timeoutMs: 200,
    provider: "glm-cn",
    model: "glm-5.3",
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, "STREAM_EARLY_EOF");
  assert.ok(result.response.headers.get(ANY_BYTE_AT_HEADER) !== null);
});

// ── Success path: readiness success stays untouched (nnd.20/nnd.21 并入) ────

test("nnd.20 successful readiness keeps firstContentEventAt and stays unaffected", async () => {
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      controller.enqueue(
        encoder.encode(
          `data: ${JSON.stringify({ choices: [{ delta: { content: "hi" } }] })}\n\n`
        )
      );
      controller.close();
    },
  });
  const result = await ensureStreamReadiness(new Response(stream, { status: 200 }), {
    timeoutMs: 500,
    provider: "glm-cn",
    model: "glm-5.3-flash",
  });
  assert.equal(result.ok, true);
  assert.ok(typeof (result as { firstContentEventAt?: number }).firstContentEventAt === "number");
});

test("候C: successful readiness responses stay header-free", async () => {
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      controller.enqueue(
        encoder.encode(
          `data: ${JSON.stringify({ choices: [{ delta: { content: "hi" } }] })}\n\n`
        )
      );
      controller.close();
    },
  });
  const result = await ensureStreamReadiness(new Response(stream, { status: 200 }), {
    timeoutMs: 500,
    provider: "glm-cn",
    model: "glm-5.3",
  });
  assert.equal(result.ok, true);
  assert.equal(result.response.headers.get(ANY_BYTE_AT_HEADER), null);
});

// ── Header parser unit edges (nnd.21 候C 并入) ──────────────────────────────

test("候C header parse: none → null, epoch → number, absent → undefined, garbage → undefined", () => {
  assert.equal(parseAnyByteAtHeader("none"), null);
  assert.equal(parseAnyByteAtHeader("1773261600000"), 1773261600000);
  assert.equal(parseAnyByteAtHeader(null), undefined);
  assert.equal(parseAnyByteAtHeader(""), undefined);
  assert.equal(parseAnyByteAtHeader("not-a-number"), undefined);
  assert.equal(parseAnyByteAtHeader("-1"), undefined);
});

// ── Resolver: either carrier alone revives the signal ───────────────────────

test("resolver: result field wins when present (outer-gate carrier)", () => {
  assert.equal(resolveStreamReadinessAnyByteAt({ anyByteAt: null }), null);
  assert.equal(resolveStreamReadinessAnyByteAt({ anyByteAt: 12345 }), 12345);
});

test("resolver: header fallback when the field was dropped (inner-gate carrier)", () => {
  const none = new Response(null, { status: 504, headers: { "X-OmniRoute-Any-Byte-At": "none" } });
  assert.equal(resolveStreamReadinessAnyByteAt({ response: none }), null);
  const stamped = new Response(null, {
    status: 504,
    headers: { "X-OmniRoute-Any-Byte-At": "1729123456789" },
  });
  assert.equal(resolveStreamReadinessAnyByteAt({ response: stamped }), 1729123456789);
});

test("resolver: neither carrier → undefined (legacy unknown), never null", () => {
  assert.equal(resolveStreamReadinessAnyByteAt({}), undefined);
  assert.equal(
    resolveStreamReadinessAnyByteAt({ response: new Response(null, { status: 504 }) }),
    undefined,
    "missing header must not read as confirmed-zero-bytes"
  );
});

// ── Predicate pairing: the nnd.20 rule fires on the resolved value ─────────

test("predicate: zero-byte (null) terminates; timestamp switches; unknown stays legacy", () => {
  const decide = (value: number | null | undefined) =>
    shouldSwitchConnectionOnStreamReadinessTimeout(
      "stream_timeout",
      "STREAM_READINESS_TIMEOUT",
      0,
      false,
      value
    );
  assert.equal(decide(null), false, "confirmed zero bytes → terminate, never re-send");
  assert.equal(decide(1729123456789), true, "bytes-but-no-content → one bounded switch");
  assert.equal(decide(undefined), true, "unknown → legacy behavior (switch), as documented");
});

test("end-to-end pairing: producer output through the resolver reproduces the rule", async () => {
  const zeroByte = await ensureStreamReadiness(responseWith(silentBody()), { timeoutMs: 60 });
  const resolvedZero = resolveStreamReadinessAnyByteAt(
    zeroByte as unknown as { anyByteAt?: number | null; response?: Response }
  );
  assert.equal(resolvedZero, null, "carrier chain preserves the zero-byte verdict");
  assert.equal(
    shouldSwitchConnectionOnStreamReadinessTimeout(
      zeroByte.type,
      zeroByte.code,
      0,
      false,
      resolvedZero
    ),
    false,
    "a silent upstream must NOT be re-sent — the 9-08 lesson holds end to end"
  );
});
