/**
 * Run: node --import tsx/esm --test tests/unit/quota-score-no-data-floor-003.test.ts
 *
 * 003-arkscore (003b): scoreResetAwareQuota's no-quota-data fallback floor —
 * dialable via OMNIROUTE_RESET_AWARE_NO_QUOTA_FLOOR, limitReached short-circuits
 * to -Infinity. Mirrors the 003b source patch (deploy docs/060, 2026-08-24 late
 * entry) as fused into the nnd.49 D4 / upstream #18435 per-combo field.
 *
 * iid 260 ⑲ 假绿收尾：本文件旧版直调 resolveResetAwareConfig(null)——那不是
 * 生产入口的喂法（handleComboChat → resolveComboSetupConfig → orderer 传的
 * 都是级联合并后的 config，nnd.49b 之后该链路的 resetAwareNoQuotaFloor 恒有
 * 值，`??` 永远够不到 env；直调 null 的"env 生效"断言只在单测里为真＝假绿，
 * 与 quota-no-quota-floor-env-cascade.test.ts 揭示的冷启动事故同根）。现全部
 * 用例改走真实级联入口 resolveComboSetupConfig（同 cascade 文件 :135-167 样板），
 * 并补上"显式 per-combo config 覆盖 env"的链顶断言。
 */
import test from "node:test";
import assert from "node:assert/strict";

const { resolveResetAwareConfig, scoreResetAwareQuota } = await import(
  "../../open-sse/services/combo/quotaScoring.ts"
);
const { resolveComboSetupConfig } = await import("../../open-sse/services/comboConfig.ts");

const ENV = "OMNIROUTE_RESET_AWARE_NO_QUOTA_FLOOR";
const originalEnv = process.env[ENV];

/** The three parameters every live reset-aware combo carries (deploy docs/140). */
const LIVE_COMBO_CONFIG = {
  resetAwareSessionWeight: 1,
  resetAwareWeeklyWeight: 0,
};

/** The production path shape: handleComboChat → resolveComboSetupConfig →
 * orderer（quotaStrategies :637 先 resolveResetAwareConfig 再喂 scorer）→ scorer. */
function cascadeConfig(extra: Record<string, unknown> = {}, env?: string) {
  if (env === undefined) delete process.env[ENV];
  else process.env[ENV] = env;
  return resolveResetAwareConfig(
    resolveComboSetupConfig({ config: { ...LIVE_COMBO_CONFIG, ...extra } }, {})
  );
}

test.after(() => {
  if (originalEnv === undefined) delete process.env[ENV];
  else process.env[ENV] = originalEnv;
});

test("no quota data defaults to the upstream 0.5 floor through the real cascade (nnd.49 D4/18435 fusion)", () => {
  const bare = cascadeConfig(); // env 缺席：级联默认层落上游 0.5
  for (const quota of [null, undefined, 42, "quota"]) {
    const { score } = scoreResetAwareQuota(quota, bare);
    assert.equal(score, 0.5, `expected 0.5 upstream floor for ${JSON.stringify(quota)}`);
  }
});

test("OMNIROUTE_RESET_AWARE_NO_QUOTA_FLOOR reaches the scorer through the cascade (003b dial)", () => {
  const dialConfig = cascadeConfig({}, "0.65");
  const { score } = scoreResetAwareQuota(null, dialConfig);
  assert.equal(score, 0.65, "env dial must set the no-data floor on the production path");
});

// 链顶断言（旧版缺失）：per-combo config 显式值 > env > 上游默认 0.5。
test("explicit per-combo resetAwareNoQuotaFloor overrides the env at the top of the chain", () => {
  const viaCombo = cascadeConfig({ resetAwareNoQuotaFloor: 0.2 }, "0.05");
  assert.equal(viaCombo.noQuotaFloor, 0.2, "per-combo 显式值必须压过 env 0.05");
  const { score } = scoreResetAwareQuota(null, viaCombo);
  assert.equal(score, 0.2, "scorer 拿到的地板也必须是 per-combo 显式值");
});

test("limitReached still short-circuits to -Infinity (upstream behavior unchanged, cascade config)", () => {
  const config = cascadeConfig({}, "0.65");
  const { score } = scoreResetAwareQuota({ limitReached: true }, config);
  assert.equal(score, -Infinity);
});

test("real quota data still scores above the no-data floor (tuned weights, cascade config)", () => {
  const now = Date.now();
  const quota = {
    percentUsed: 0.05,
    window5h: { percentUsed: 0.05, resetAt: new Date(now + 4 * 3600_000).toISOString() },
  };
  // 生产 env 0.05（原 0.35 常量时代结束）：低地板下真实配额数据（健康
  // GLM ~0.43）稳居无数据席位之上。0.65 高地板态是"让无 fetcher 席进
  // 轮换带"的刻意反语义（那样健康席反而在地板之下），不在此断言。
  const { score } = scoreResetAwareQuota(quota, cascadeConfig({}, "0.05"));
  assert.ok(score > 0.4, `scored account (${score}) must outrank the 0.05 no-data floor`);
});
