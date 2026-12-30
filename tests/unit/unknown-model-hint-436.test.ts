import test from "node:test";
import assert from "node:assert/strict";

// GitLab #449 / fork 二开#436: 写错模型名时，解析落进上游内置 API-key 目录
// （gateways.ts passthrough 条目如 g4f-pollinations 接住裸名），凭据缺失报
// 401「No active credentials for provider: …」——对成员是无指路噪音。本补丁
// 把「未配置过的内置通道 + 纯缺凭据 + 非 combo + 无节点遮蔽」的组合改答
// 404 model_not_found「未知模型名；可用：…」，组合清单＝运行时 combos
// （二开新增组合自动出现），直连名＝getCombinedModelAliases 键集。
// 已配置过的 provider 凭据缺失（真·运维状态）与 combo 落道语义不动。

const { formatUnknownModelHint, maybeUnknownModelHintResponse } =
  await import("../../src/sse/services/unknownModelHint.ts");

// ── formatUnknownModelHint（纯函数） ──────────────────────────────────

test("format: 组合与直连分组列出，含原名与通道名", () => {
  const msg = formatUnknownModelHint(
    "glm54",
    "g4f-pollinations",
    ["ai-analysis", "glm-pool"],
    ["glm-5.4", "deepseek-chat"]
  );
  assert.ok(msg.includes("未知模型名 'glm54'"), msg);
  assert.ok(msg.includes("'g4f-pollinations'"), msg);
  assert.ok(msg.includes("可用组合（二开）：ai-analysis、glm-pool"), msg);
  assert.ok(msg.includes("可用上游直连：glm-5.4、deepseek-chat"), msg);
});

test("format: 超帽截断带「等 N 个」", () => {
  const combos = Array.from({ length: 12 }, (_, i) => `combo-${i}`);
  const msg = formatUnknownModelHint("m", "p", combos, [], 8);
  assert.ok(msg.includes("等 12 个"), msg);
  assert.ok(msg.includes("combo-7"), msg);
  assert.ok(!msg.includes("combo-8"), msg);
});

test("format: 两组全空时给出暂无可用名段", () => {
  const msg = formatUnknownModelHint("m", "p", [], []);
  assert.ok(msg.includes("暂无可用"), msg);
});

test("format: 单组为空时只出另一组，去重去空", () => {
  const msg = formatUnknownModelHint("m", "p", ["a", "a", ""], []);
  assert.ok(msg.includes("可用组合（二开）：a"), msg);
  assert.ok(!msg.includes("可用上游直连"), msg);
});

// ── maybeUnknownModelHintResponse（门，依赖注入） ─────────────────────

type Deps = Parameters<typeof maybeUnknownModelHintResponse>[1];

function makeDeps(overrides: Partial<Deps> = {}): Deps {
  return {
    getRegistryEntry: (id: string) =>
      ["g4f-pollinations", "byok-gateway"].includes(id) ? { id } : null,
    listComboNames: async () => ["ai-analysis", "glm-pool"],
    listDirectModelNames: async () => ["glm-5.4", "deepseek-chat"],
    countConfiguredConnections: () => 0,
    ...overrides,
  } as Deps;
}

const BUILTIN_HIT = {
  provider: "g4f-pollinations",
  model: "glm54",
  credentials: {},
  isCombo: false,
  shadowedNode: null,
};

test("gate: 命中即 404 model_not_found，消息带组合与直连清单", async () => {
  const res = await maybeUnknownModelHintResponse(BUILTIN_HIT, makeDeps());
  assert.ok(res, "应出提示响应");
  assert.equal((res as Response).status, 404);
  const text = await (res as Response).text();
  assert.ok(text.includes("未知模型名 'glm54'"), text);
  assert.ok(text.includes("ai-analysis"), text);
  assert.ok(text.includes("glm-5.4"), text);
});

test("gate: combo 落道语义不动（恒 null）", async () => {
  const res = await maybeUnknownModelHintResponse({ ...BUILTIN_HIT, isCombo: true }, makeDeps());
  assert.equal(res, null);
});

test("gate: 非内置目录 provider 不抢（原有文案负责）", async () => {
  const res = await maybeUnknownModelHintResponse(
    { ...BUILTIN_HIT, provider: "some-custom-node" },
    makeDeps()
  );
  assert.equal(res, null);
});

test("gate: 配置过连接的内置 provider 不抢（真·凭据缺失走原 401）", async () => {
  const res = await maybeUnknownModelHintResponse(
    BUILTIN_HIT,
    makeDeps({ countConfiguredConnections: () => 2 })
  );
  assert.equal(res, null);
});

test("gate: 凭据带任何状态旗标不抢（限流/过期/封锁/连接在册）", async () => {
  for (const flag of [
    "allRateLimited",
    "allExpired",
    "blockedByKeyPolicy",
    "blockedCount",
    "connectionId",
    "modelUnavailable",
  ]) {
    const res = await maybeUnknownModelHintResponse(
      { ...BUILTIN_HIT, credentials: { [flag]: true } },
      makeDeps()
    );
    assert.equal(res, null, `旗标 ${flag} 应让路给原文案`);
  }
});

test("gate: 节点前缀遮蔽（#11943）不抢", async () => {
  const res = await maybeUnknownModelHintResponse(
    { ...BUILTIN_HIT, shadowedNode: { id: "n1", prefix: "g4f-pollinations" } },
    makeDeps()
  );
  assert.equal(res, null);
});

test("gate: provider/model 非法串不抢", async () => {
  for (const patch of [{ provider: "" }, { provider: null }, { model: "" }, { model: null }]) {
    const res = await maybeUnknownModelHintResponse(
      { ...BUILTIN_HIT, ...patch } as typeof BUILTIN_HIT,
      makeDeps()
    );
    assert.equal(res, null, JSON.stringify(patch));
  }
});
