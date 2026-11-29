// nnd.52 X7: executors/glm/boundedDispatch.ts — glm.ts's own fetch path (it never runs base.ts's
// execute loop, #7364). The stream arm must stay a plain guarded dispatch; the non-stream arm gets
// the response-start bound. The deadline itself (a TOTAL budget ≥ the fresh-socket ceiling, minutes by
// default) is exercised end-to-end by glm-claude-passthrough "nnd.14: TTFT-timeout fails fast" and
// glm-recovery-residual-14629 through the real executor; here we only pin the arm routing. A stalled
// stream dispatch is not cut here in practice (the outer budget is minutes), so no test claims it.
import test from "node:test";
import assert from "node:assert/strict";

import { dispatchGlmRequest } from "../../open-sse/executors/glm/boundedDispatch.ts";

const URL_UNDER_TEST = "https://glm.invalid/v1/messages";

test("stream arm: exactly one guarded dispatch, same response object, caller's signal object untouched", async () => {
  let calls = 0;
  const sentinel = new Response("streamed");
  const signal = new AbortController().signal;
  const out = await dispatchGlmRequest({
    url: URL_UNDER_TEST,
    fetchOpts: { method: "POST", body: "{}", signal },
    stream: true,
    dispatch: async (url, opts) => {
      calls += 1;
      assert.equal(url, URL_UNDER_TEST);
      assert.equal(opts.method, "POST");
      assert.equal(opts.signal, signal, "no wrapper signal on the stream arm");
      return sentinel;
    },
  });
  assert.equal(out, sentinel);
  assert.equal(calls, 1);
});

test("non-stream arm: the bound wrapper is applied (merged attempt signal), response passes through once", async () => {
  let calls = 0;
  let seenSignal: AbortSignal | null | undefined;
  const sentinel = new Response('{"ok":1}', {
    headers: { "content-type": "application/json" },
  });
  const original = new AbortController().signal;
  const out = await dispatchGlmRequest({
    url: URL_UNDER_TEST,
    fetchOpts: { method: "POST", body: "{}", signal: original },
    stream: false,
    dispatch: async (_url, opts) => {
      calls += 1;
      seenSignal = opts.signal;
      return sentinel;
    },
  });
  assert.equal(out, sentinel);
  assert.equal(calls, 1);
  assert.notEqual(seenSignal, original, "non-stream arm hands the attempt a merged (bound) signal");
  assert.equal(seenSignal?.aborted, false);
});
