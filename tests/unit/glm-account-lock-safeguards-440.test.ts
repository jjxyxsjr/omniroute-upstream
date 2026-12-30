import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// GitLab #440 / 二开#433 追加段 — the account wall's two safeguards (operator,
// 12-30 17:1x: 「不会完全锁死吧?不会有什么连锁的反应吧??」). #433 arms
// `${provider}:${connectionId}:*` on a quota_exhausted wall; these pins keep
// that wall from ever cascading:
//   ① scope — the wall covers ONLY the burned (provider, connection); a sibling
//      account of the same provider keeps dialing (dial-level proof through the
//      priority-combo pre-dispatch gate).
//   ② cap/fallback — the wall arms only on an upstream-DECLARED reset inside
//      ACCOUNT_QUOTA_LOCK_MAX_RESET_MS (GLM 5h window + 1h margin). A synthetic
//      estimate (no authoritative declaration) or an over-cap declaration falls
//      back to the pre-#433 per-model lock plus one warn line.
//   ③ cascade failure branches — every GLM account burned: the member's max
//      lane still lands on the paid fallback (天翼云→MoMA) and terminates;
//      promax (single GLM lane) swaps to the sibling account instead of
//      spinning; 1302-class concurrency walls keep the per-model self-release
//      lock with the connection×model key.
//   ④ paid fallback lanes never participate in the account lock.

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-glm-lock-guard-"));
process.env.DATA_DIR = dataDir;
const af = await import("../../open-sse/services/accountFallback.ts");
const { handleComboChat } = await import("../../open-sse/services/combo.ts");
const { resetDbInstance } = await import("../../src/lib/db/core.ts");
const { resetAllComboMetrics } = await import("../../open-sse/services/comboMetrics.ts");
const { getComboTrace } = await import("../../open-sse/services/combo/decisionTrace.ts");
const log = { info() {}, warn() {}, error() {}, debug() {} };

test.beforeEach(() => {
  af.clearAllModelLockouts();
  resetAllComboMetrics();
});
test.after(() => {
  af.clearAllModelLockouts();
  resetDbInstance();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

const UPSTREAM_5H = 5 * 60 * 60 * 1000;

function recordQuotaWall(
  provider: string,
  connectionId: string,
  model: string,
  opts?: { exactCooldownMs?: number; exactCooldownIsUpstreamReset?: boolean }
) {
  return af.recordModelLockoutFailure(provider, connectionId, model, "quota_exhausted", 429, 30_000, null, {
    exactCooldownMs: opts?.exactCooldownMs ?? UPSTREAM_5H,
    exactCooldownIsUpstreamReset: opts?.exactCooldownIsUpstreamReset,
  });
}

function captureWarns(): { warns: string[]; restore: () => void } {
  const warns: string[] = [];
  const orig = console.warn;
  console.warn = ((...args: unknown[]) => {
    warns.push(args.map(String).join(" "));
  }) as typeof console.warn;
  return { warns, restore: () => { console.warn = orig; } };
}

// ② cap/fallback — red proofs (pre-fix both arm the account wall unconditionally)
test("a quota wall with no authoritative upstream reset falls back to the per-model lock", () => {
  const { warns, restore } = captureWarns();
  try {
    recordQuotaWall("glm-cn", "conn-nohint", "glm-5.2-max", {
      exactCooldownMs: 30 * 60 * 1000, // synthetic estimate — no upstream declaration
    });
  } finally {
    restore();
  }
  assert.equal(
    af.isModelLocked("glm-cn", "conn-nohint", "glm-5.2-max"),
    true,
    "the per-model lock still arms on the wall itself"
  );
  assert.equal(
    af.isModelLocked("glm-cn", "conn-nohint", "glm-5.3-flash"),
    false,
    "no upstream-declared reset → the ACCOUNT must not wall (pre-fix: armed)"
  );
  assert.ok(
    warns.some((w) => w.includes("account quota lock") && w.includes("no authoritative upstream reset")),
    `expected one fallback warn line, got: ${JSON.stringify(warns)}`
  );
});

test("a declared reset beyond the account-lock cap falls back to the per-model lock", () => {
  const { warns, restore } = captureWarns();
  try {
    recordQuotaWall("glm-cn", "conn-toofar", "glm-5.2-max", {
      exactCooldownMs: 7 * 60 * 60 * 1000, // upstream declares 7h — beyond the 6h envelope
      exactCooldownIsUpstreamReset: true,
    });
  } finally {
    restore();
  }
  assert.equal(
    af.isModelLocked("glm-cn", "conn-toofar", "glm-5.2-max"),
    true,
    "the per-model lock still arms on the wall itself"
  );
  assert.equal(
    af.isModelLocked("glm-cn", "conn-toofar", "glm-5.3-flash"),
    false,
    "an over-cap declaration → the ACCOUNT must not wall (pre-fix: armed)"
  );
  assert.ok(
    warns.some((w) => w.includes("cap")),
    `expected the cap warn line, got: ${JSON.stringify(warns)}`
  );
});

test("a declared reset exactly at the cap still arms the account wall (envelope boundary)", () => {
  const cap =
    (af as { ACCOUNT_QUOTA_LOCK_MAX_RESET_MS?: number }).ACCOUNT_QUOTA_LOCK_MAX_RESET_MS ??
    6 * 60 * 60 * 1000;
  recordQuotaWall("glm-cn", "conn-atcap", "glm-5.2-max", {
    exactCooldownMs: cap,
    exactCooldownIsUpstreamReset: true,
  });
  assert.equal(
    af.isModelLocked("glm-cn", "conn-atcap", "glm-5.3-flash"),
    true,
    "the cap is an inclusive envelope: an at-cap declaration still locks the account"
  );
});

// ③ 1302-class concurrency walls keep the per-model self-release lock — the
// key stays connection×model even when a reset was declared (reason gate).
test("1302-class concurrency walls keep the per-model self-release lock (key stays connection×model)", () => {
  af.recordModelLockoutFailure("glm-cn", "conn-1302", "glm-5.3", "rate_limit", 429, 3_000, null, {
    exactCooldownMs: 3_000,
    exactCooldownIsUpstreamReset: true,
  });
  assert.equal(
    af.isModelLocked("glm-cn", "conn-1302", "glm-5.3"),
    true,
    "the 3s-class per-model lock arms as before"
  );
  assert.equal(
    af.isModelLocked("glm-cn", "conn-1302", "glm-5.2-max"),
    false,
    "1302 must NOT wall the account — even with a declared reset"
  );
});

// ④ paid fallback lanes never participate in the account lock (assertion pin:
// the ZAI family check is what keeps them out — it must survive any retune).
test("paid fallback lanes never participate in the account lock", () => {
  const fallbacks = [
    ["alibabacty", "qwen3-max"],
    ["moma", "claude-sonnet-4"],
  ] as const;
  for (const [provider, model] of fallbacks) {
    recordQuotaWall(provider, `conn-${provider}`, model);
    assert.equal(
      af.isModelLocked(provider, `conn-${provider}`, model),
      true,
      `${provider} per-model wall unaffected`
    );
    assert.equal(
      af.isModelLocked(provider, `conn-${provider}`, "sibling-model"),
      false,
      `${provider} is outside the ZAI quota family — no account wall (assertion pin)`
    );
  }
});

// ③① combo-level cascade branches (priority-combo pre-dispatch gate).
async function runCombo(opts: { models: Array<string | { model: string; connectionId: string }> }) {
  const dispatched: string[] = [];
  const response = await handleComboChat({
    body: {},
    combo: {
      name: "glm-account-lock-cascade-440",
      strategy: "priority",
      models: opts.models,
      config: { maxRetries: 0, retryDelayMs: 0, fallbackDelayMs: 0 },
    },
    isModelAvailable: async () => true,
    handleSingleModel: async (_body, model) => {
      dispatched.push(model);
      return Response.json({ choices: [{ message: { content: "ok" } }] });
    },
    log,
    settings: {
      resilienceSettings: {
        comboCooldownWait: { enabled: false, maxWaitMs: 90_000, maxAttempts: 1, budgetMs: 90_000 },
      },
    },
    allCombos: null,
    invocationId: `trace-${Math.random().toString(36).slice(2)}`,
  });
  const traceId = response.headers.get("x-omniroute-combo-trace") ?? "";
  const trace = traceId ? getComboTrace(traceId) : null;
  return { response, dispatched, trace };
}

test("every GLM account burned by 1308: the member's max lane still lands on the paid fallback", async () => {
  for (const conn of ["conn-glm-1", "conn-glm-2"]) {
    recordQuotaWall("glm-cn", conn, "glm-5.2-max");
  }
  const { response, dispatched, trace } = await runCombo({
    models: [
      { model: "glm-cn/glm-5.2-max", connectionId: "conn-glm-1" },
      { model: "glm-cn/glm-5.2-max", connectionId: "conn-glm-2" },
      { model: "alibabacty/qwen3-max", connectionId: "conn-cty" }, // 天翼云付费兜底
      { model: "moma/claude-sonnet-4", connectionId: "conn-moma" }, // MoMA 末道
    ],
  });
  assert.equal(response.status, 200, "the request terminates via the paid fallback, not a hang");
  assert.deepEqual(
    dispatched,
    ["alibabacty/qwen3-max"],
    "both burned GLM accounts skipped pre-dispatch; the first paid fallback serves (no infinite wait)"
  );
  const skips =
    trace?.decisions.filter(
      (d) => d.decision === "skipped_before_dispatch" && d.reason === "model_lockout"
    ) ?? [];
  assert.ok(
    skips.length >= 2,
    `expected both GLM targets traced as model_lockout skips: ${JSON.stringify(trace?.decisions)}`
  );
});

// ① dial-level proof: after account A's wall, the same model on sibling account
// B dials and serves — exactly once, no spin (promax = single GLM lane shape).
test("promax (single GLM lane): a burned account is swapped for its sibling account, no spin", async () => {
  recordQuotaWall("glm-cn", "conn-promax-burned", "glm-5.4");
  const { response, dispatched, trace } = await runCombo({
    models: [
      { model: "glm-cn/glm-5.4", connectionId: "conn-promax-burned" },
      { model: "glm-cn/glm-5.4", connectionId: "conn-promax-sibling" },
    ],
  });
  assert.equal(response.status, 200);
  assert.deepEqual(
    dispatched,
    ["glm-cn/glm-5.4"],
    "the sibling ACCOUNT (same model) dialed and served exactly once — the burned account never dialed"
  );
  assert.ok(
    trace?.decisions.some((d) => d.decision === "skipped_before_dispatch" && d.reason === "model_lockout"),
    "the burned account's skip is traced pre-dispatch"
  );
});
