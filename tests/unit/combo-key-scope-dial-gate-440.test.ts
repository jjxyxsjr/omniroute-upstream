import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// GitLab #440 / fork 二开#430: a pinned combo target whose connection sits
// outside the caller key's allowlist is refused locally at credential
// selection (403 blocked_by_key_policy, zero upstream evidence). The dial
// gate must skip such targets BEFORE dispatch, so a transient wall on the
// in-scope peer never lets the permission refusal surface as the combo's
// terminal error (12-29 storm window: 33 member-visible 403s of this shape).
// Unscoped keys and un-pinned targets keep the pre-patch behavior.

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-combo-keyscope-"));
process.env.DATA_DIR = dataDir;
const { handleComboChat } = await import("../../open-sse/services/combo.ts");
const { resetDbInstance } = await import("../../src/lib/db/core.ts");
const { clearAllModelLockouts } = await import("../../open-sse/services/accountFallback.ts");
const { resetAllComboMetrics } = await import("../../open-sse/services/comboMetrics.ts");
const { getComboTrace } = await import("../../open-sse/services/combo/decisionTrace.ts");
import type { ModelAvailabilityResult } from "../../open-sse/services/combo/types.ts";
const log = { info() {}, warn() {}, error() {}, debug() {} };

test.beforeEach(() => {
  clearAllModelLockouts();
  resetAllComboMetrics();
});
test.after(() => {
  clearAllModelLockouts();
  resetDbInstance();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

async function run(opts: {
  models: Array<string | { model: string; connectionId: string }>;
  keyAllowedConnections?: string[] | null;
  inScopeStatus?: number;
  outOfScopeStatus?: number;
  strategy?: string;
  availability?: (model: string) => true | ModelAvailabilityResult;
}) {
  const dispatched: string[] = [];
  const response = await handleComboChat({
    body: {},
    combo: {
      name: "key-scope-dial-gate-440",
      strategy: opts.strategy ?? "priority",
      models: opts.models,
      config: { maxRetries: 0, retryDelayMs: 0, fallbackDelayMs: 0 },
    },
    isModelAvailable: async (model) => opts.availability?.(model) ?? true,
    handleSingleModel: async (_body, model) => {
      dispatched.push(model);
      const inScope = model.startsWith("anthropic/");
      const status = inScope
        ? (opts.inScopeStatus ?? 200)
        : (opts.outOfScopeStatus ?? 200);
      if (status === 200) {
        return Response.json({ choices: [{ message: { content: "ok" } }] });
      }
      return Response.json(
        {
          error: {
            message: "connection excluded by this API key's connection allowlist",
            code: "blocked_by_key_policy",
          },
        },
        { status }
      );
    },
    log,
    settings: {
      resilienceSettings: {
        comboCooldownWait: { enabled: false, maxWaitMs: 90_000, maxAttempts: 1, budgetMs: 90_000 },
      },
    },
    allCombos: null,
    apiKeyAllowedConnections: opts.keyAllowedConnections ?? null,
    invocationId: `trace-${dispatched.length}-${Math.random().toString(36).slice(2)}`,
  });
  const traceId = response.headers.get("x-omniroute-combo-trace") ?? "";
  const trace = traceId ? getComboTrace(traceId) : null;
  return { response, dispatched, trace };
}

test("an out-of-scope pinned target is skipped before dispatch after an in-scope peer's transient failure", async () => {
  const { response, dispatched, trace } = await run({
    models: [
      { model: "anthropic/claude-3", connectionId: "conn-in-scope" },
      { model: "openai/gpt-4o", connectionId: "conn-out-of-scope" },
    ],
    keyAllowedConnections: ["conn-in-scope"],
    inScopeStatus: 429,
    outOfScopeStatus: 403,
  });
  // The out-of-scope pinned connection was never dialed.
  assert.deepEqual(dispatched, ["anthropic/claude-3"]);
  // The terminal verdict is the in-scope peer's own rate limit, not the
  // permission refusal and not a mixed-class 502.
  assert.equal(response.status, 429);
  // The skip is traced as a pre-dispatch key-scope decision.
  assert.ok(
    trace?.decisions.some(
      (d) => d.decision === "skipped_before_dispatch" && d.reason === "key_scope"
    ),
    `expected a key_scope pre-dispatch skip in the trace: ${JSON.stringify(trace?.decisions)}`
  );
});

test("every pinned target outside the allowlist answers 403 without dialing anything", async () => {
  const { response, dispatched } = await run({
    models: [
      { model: "openai/gpt-4o", connectionId: "conn-out-1" },
      { model: "anthropic/claude-3", connectionId: "conn-out-2" },
    ],
    keyAllowedConnections: ["conn-in-scope"],
    outOfScopeStatus: 403,
  });
  assert.deepEqual(dispatched, []);
  assert.equal(response.status, 403);
});

test("an unscoped key keeps the pre-patch dial behavior", async () => {
  const { response, dispatched } = await run({
    models: [
      { model: "anthropic/claude-3", connectionId: "conn-in-scope" },
      { model: "openai/gpt-4o", connectionId: "conn-out-of-scope" },
    ],
    keyAllowedConnections: null,
    inScopeStatus: 429,
    outOfScopeStatus: 403,
  });
  assert.deepEqual(dispatched, ["anthropic/claude-3", "openai/gpt-4o"]);
});

test("un-pinned targets are not touched by the dial gate", async () => {
  const { response, dispatched } = await run({
    models: ["anthropic/claude-3", "openai/gpt-4o"],
    keyAllowedConnections: ["conn-in-scope"],
    inScopeStatus: 429,
    outOfScopeStatus: 403,
  });
  // Un-pinned targets carry no connectionId: the gate must not skip them —
  // their 403 semantics are the terminal-aggregation's business (#431).
  assert.deepEqual(dispatched, ["anthropic/claude-3", "openai/gpt-4o"]);
});

// GitLab #440 / 二开#432 — when the ONLY outcome evidence is key-scope refusals
// and an in-scope peer was skipped for a connection cooldown, the 403 verdict
// contradicts the pool's real state ("your key's own targets are merely cooling
// for seconds"). Remap to 429 + Retry-After = the lock's remaining time (the
// 402→429 remap channel's semantics; the 12-29 walls were 3s-class).
test("all-blocked with a cooldown-skipped in-scope peer answers 429 with a short Retry-After", async () => {
  const { response, dispatched } = await run({
    models: [
      { model: "anthropic/claude-3", connectionId: "conn-in-scope" },
      "openai/gpt-4o",
    ],
    keyAllowedConnections: ["conn-in-scope"],
    availability: (model) =>
      model.startsWith("anthropic/")
        ? { available: false, reason: "connection_cooldown", retryAfterMs: 3000 }
        : true,
    outOfScopeStatus: 403,
  });
  assert.deepEqual(dispatched, ["openai/gpt-4o"]);
  assert.equal(response.status, 429);
  const retryAfter = Number(response.headers.get("retry-after"));
  assert.ok(
    retryAfter > 0 && retryAfter <= 5,
    `expected a 3s-class Retry-After, got ${retryAfter}`
  );
});

test("round-robin: same all-blocked + cooldown-skip pool answers 429", async () => {
  const { response, dispatched } = await run({
    strategy: "round-robin",
    models: [
      { model: "anthropic/claude-3", connectionId: "conn-in-scope" },
      "openai/gpt-4o",
    ],
    keyAllowedConnections: ["conn-in-scope"],
    availability: (model) =>
      model.startsWith("anthropic/")
        ? { available: false, reason: "connection_cooldown", retryAfterMs: 3000 }
        : true,
    outOfScopeStatus: 403,
  });
  assert.deepEqual(dispatched, ["openai/gpt-4o"]);
  assert.equal(response.status, 429);
  const retryAfter = Number(response.headers.get("retry-after"));
  assert.ok(
    retryAfter > 0 && retryAfter <= 5,
    `expected a 3s-class Retry-After, got ${retryAfter}`
  );
});
