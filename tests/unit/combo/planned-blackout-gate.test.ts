/**
 * Run: node --import tsx/esm --test tests/unit/combo/planned-blackout-gate.test.ts
 *
 * plannedBlackoutGate 直测（iid 260 队列⑯）——nnd.44 ①c 空池诚实 429 闸。
 *
 * 模块近乎纯函数（唯一外界＝DB 连接行读取 + Date.now()），所以直接喂
 * 合成 connection 行驱动两个导出：
 *   - findEarliestPlannedBlackout：earliest-wall 扫描。只认 ISO 编码的
 *     未来 rate_limited_until（计划封禁/操作员手动锁），数字 epoch 是
 *     真实 429 冷却、必须留给 legacy 404 出口；过期 ISO / 终态账号
 *     （nnd.49）不构成计划封禁。
 *   - buildPlannedBlackoutResponse：诚实 429 构造——标准 Retry-After 头、
 *     恢复时刻北京时间口径（zh-CN + Asia/Shanghai 显式 tz）、
 *     PLANNED_BLACKOUT 诊断体。
 * 接线面（combo.ts :1320 无条件挂载）由 wiring-guard.test.ts 锚定。
 */
import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-planned-blackout-"));
process.env.DATA_DIR = dataDir;
const db = await import("../../../src/lib/db/providers.ts");
const core = await import("../../../src/lib/db/core.ts");
const { findEarliestPlannedBlackout, buildPlannedBlackoutResponse } =
  await import("../../../open-sse/services/combo/plannedBlackoutGate.ts");

after(() => {
  core.resetDbInstance();
  fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const MIN = 60_000;
const futureIso = (minutes: number): string => new Date(Date.now() + minutes * MIN).toISOString();
const pastIso = (minutes: number): string => new Date(Date.now() - minutes * MIN).toISOString();

/** Synthetic active connection under a provider nobody ships definitions for. */
async function seedWall(provider: string, rateLimitedUntil: unknown, testStatus?: string) {
  await db.createProviderConnection({
    provider,
    name: `${provider}-${randomUUID()}`,
    isActive: true,
    authType: "apikey",
    ...(testStatus !== undefined ? { testStatus } : {}),
    ...(rateLimitedUntil !== undefined ? { rateLimitedUntil } : {}),
  });
}

function combo(name: string, providers: string[]) {
  return { name, models: providers.map((p) => `${p}/test-model`) };
}

test("earliest-wall scan: ISO future wall found; numeric epoch / past ISO / no wall ignored", async () => {
  const iso = `pbg-iso-${randomUUID()}`;
  const epoch = `pbg-epoch-${randomUUID()}`;
  const past = `pbg-past-${randomUUID()}`;
  const bare = `pbg-bare-${randomUUID()}`;
  const wall = futureIso(120);
  await seedWall(iso, wall);
  await seedWall(epoch, Date.now() + 120 * MIN); // 真实 429 冷却（数字 epoch 编码）
  await seedWall(past, pastIso(30)); // 过期 ISO
  await seedWall(bare, null); // 无墙

  // 纯 ISO 墙：原样返回（trim 前后一致）
  assert.deepEqual(await findEarliestPlannedBlackout(combo("c-iso", [iso])), {
    untilIso: wall,
    provider: iso,
  });
  // 数字 epoch（真实 429 冷却）不是计划封禁 → null（legacy 404 出口接管）
  assert.equal(await findEarliestPlannedBlackout(combo("c-epoch", [epoch])), null);
  // 过期 ISO / 无墙 → null
  assert.equal(await findEarliestPlannedBlackout(combo("c-past", [past])), null);
  assert.equal(await findEarliestPlannedBlackout(combo("c-bare", [bare])), null);
  // 混合池：epoch/过期/无墙不污染，ISO 墙仍被找到
  assert.deepEqual(await findEarliestPlannedBlackout(combo("c-mix", [epoch, past, bare, iso])), {
    untilIso: wall,
    provider: iso,
  });
});

test("earliest-wall scan: earliest of several future ISO walls wins, across providers", async () => {
  const near = `pbg-near-${randomUUID()}`;
  const far = `pbg-far-${randomUUID()}`;
  const nearWall = futureIso(90);
  const farWall = futureIso(240);
  await seedWall(near, farWall);
  await seedWall(near, nearWall); // 同 provider 两行，取早
  await seedWall(far, farWall);
  await seedWall(far, nearWall); // 跨 provider 交换，仍取全局最早

  const got = await findEarliestPlannedBlackout(combo("c-earliest", [near, far]));
  assert.equal(got?.untilIso, nearWall, "两 provider 都持早/晚两墙时取全局最早");
});

test("earliest-wall scan: terminal-status accounts (nnd.49) are skipped even with a future ISO wall", async () => {
  const terminal = `pbg-term-${randomUUID()}`;
  const healthy = `pbg-ok-${randomUUID()}`;
  const wall = futureIso(150);
  for (const status of ["banned", "deactivated", "expired", "credits_exhausted"]) {
    await seedWall(terminal, wall, status);
  }
  // 终态账号独占 → 无计划封禁（到点不恢复，落 legacy 404）
  assert.equal(await findEarliestPlannedBlackout(combo("c-term", [terminal])), null);
  // 终态 + 健康混合 → 只统计健康的墙
  await seedWall(healthy, wall);
  assert.deepEqual(await findEarliestPlannedBlackout(combo("c-term-mix", [terminal, healthy])), {
    untilIso: wall,
    provider: healthy,
  });
});

test("scan input shapes: object steps with explicit providerId, empty/non-array models", async () => {
  const byId = `pbg-obj-${randomUUID()}`;
  const wall = futureIso(60);
  await seedWall(byId, wall);
  assert.deepEqual(
    await findEarliestPlannedBlackout({
      name: "c-obj",
      models: [{ providerId: byId, model: `${byId}/test-model` }],
    }),
    { untilIso: wall, provider: byId }
  );
  assert.equal(await findEarliestPlannedBlackout({ name: "c-empty", models: [] }), null);
  // ComboLike 类型收窄为 unknown[]，但模块运行时对非数组有 Array.isArray 防御——
  // 用 cast 驱动该防御分支（不放宽生产类型）。
  assert.equal(
    await findEarliestPlannedBlackout({
      name: "c-null",
      models: "not-an-array" as unknown as unknown[],
    }),
    null
  );
});

test("honest 429: status/Retry-After header/Beijing recovery wording/PLANNED_BLACKOUT body", async () => {
  const provider = `pbg-resp-${randomUUID()}`;
  const untilMs = Date.now() + 45 * MIN; // 45min < 1h：recovery 秒数不被 3600 帽截断
  const wall = new Date(untilMs).toISOString();
  await seedWall(provider, wall);

  const response = await buildPlannedBlackoutResponse(combo("c-resp", [provider]));
  assert.ok(response, "计划封禁池必须给出诚实 429（不是 null）");
  assert.equal(response.status, 429);

  // 标准 Retry-After 头（RFC 9110 §10.2.3，整数秒，≥1）
  const retryHeader = Number(response.headers.get("Retry-After"));
  const readyInSec = (untilMs - Date.now()) / 1000;
  assert.ok(
    Number.isFinite(retryHeader) && retryHeader >= 1 && retryHeader <= Math.ceil(readyInSec) + 2,
    `Retry-After 头应约 ${Math.ceil(readyInSec)}s，得到 ${retryHeader}`
  );

  const body = (await response.json()) as {
    error: {
      code?: string;
      type?: string;
      message?: string;
      retry_after?: number;
      reset_at?: string;
    };
    recovery_hint?: { action?: string; next_step?: string; retry_after_seconds?: number };
    diagnostics?: { terminalReason?: string; poolSize?: number };
  };
  // code/type 走 publicErrorIdentifiers 白名单投影：PLANNED_BLACKOUT 不在
  // 受控词表内 → 投影为 429 默认码 rate_limit_exceeded（姊妹出口
  // ALL_TARGETS_SKIPPED 同形态）。身份标记由 terminalReason/recovery_hint
  // /消息承载——这里锚定的是投影后的真实对外契约，不是模块入参。
  assert.equal(body.error.code, "rate_limit_exceeded");
  assert.equal(body.error.type, "rate_limit_error");
  assert.equal(body.diagnostics?.terminalReason, "planned_blackout");
  assert.equal(
    response.headers.get("x-omniroute-combo-terminal-reason"),
    "planned_blackout",
    "terminal-reason 头必须原样携带计划封禁标记"
  );
  assert.equal(body.diagnostics?.poolSize, 0);

  // body.error.retry_after（整数秒）与 reset_at（ISO 瞬间）同口径
  assert.ok(
    Math.abs((body.error.retry_after ?? 0) - readyInSec) <= 3,
    `body retry_after ${body.error.retry_after} 应贴近 ${Math.ceil(readyInSec)}`
  );
  assert.equal(body.error.reset_at, wall);

  // 恢复时刻北京时间口径：zh-CN + Asia/Shanghai 显式 tz（模块内 toLocaleString 同参）
  const expectedBeijing = new Date(untilMs).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" });
  assert.ok(
    body.error.message?.includes(`earliest recovery at ${expectedBeijing} (Beijing)`),
    `消息应含北京时间恢复时刻「${expectedBeijing} (Beijing)」，实际：${body.error.message}`
  );
  assert.ok(body.error.message?.includes(`provider ${provider}`), "消息应点名最早的 provider");
  // recovery 块：中文 next_step 也用北京时间口径
  assert.equal(body.recovery_hint?.action, "wait");
  assert.ok(body.recovery_hint?.next_step?.includes("北京时间"), "next_step 应含北京时间口径");
  assert.ok(
    body.recovery_hint?.next_step?.includes(`${expectedBeijing}`),
    `next_step 应含同一北京时刻「${expectedBeijing}」`
  );
  // 两套秒数公式并存（设计内）：recovery_hint 用闸门自己的 ceil+1（多让一秒
  // 余量），body.error.retry_after 用 resolveRetryAfterInstant 的纯 ceil。
  assert.equal(
    body.recovery_hint?.retry_after_seconds,
    (body.error.retry_after ?? 0) + 1,
    "recovery_hint 秒数应比 error.retry_after 多 1s（闸门 ceil+1 公式）"
  );
});

test("honest 429: recovery seconds clamp at 3600 for >1h walls (Retry-After header stays true)", async () => {
  const provider = `pbg-clamp-${randomUUID()}`;
  const untilMs = Date.now() + 90 * MIN;
  await seedWall(provider, new Date(untilMs).toISOString());

  const response = await buildPlannedBlackoutResponse(combo("c-clamp", [provider]));
  assert.ok(response);
  assert.equal(response.status, 429);
  const readyInSec = (untilMs - Date.now()) / 1000;

  const body = (await response.json()) as {
    error: { retry_after?: number };
    recovery_hint?: { retry_after_seconds?: number };
  };
  // 标准 Retry-After 头与 body.error.retry_after 反映真实恢复距离（~5400s）
  assert.ok(
    Math.abs((body.error.retry_after ?? 0) - readyInSec) <= 3,
    `error.retry_after ${body.error.retry_after} 应贴近真实 ${Math.ceil(readyInSec)}s`
  );
  // recovery_hint 秒数走 sanitizeRecoveryHint 的 ≤3600 帽（error.ts :205 文档化契约）
  assert.equal(body.recovery_hint?.retry_after_seconds, 3600);
  assert.equal(response.headers.get("x-omniroute-retry-after-seconds"), "3600");
});

test("honest 429: null when the pool was not emptied by a planned blackout (legacy 404 keeps)", async () => {
  const epochOnly = `pbg-resp-epoch-${randomUUID()}`;
  await seedWall(epochOnly, Date.now() + 60 * MIN); // 数字 epoch＝真实 429，不是计划封禁
  assert.equal(await buildPlannedBlackoutResponse(combo("c-resp-epoch", [epochOnly])), null);

  const noWall = `pbg-resp-bare-${randomUUID()}`;
  await seedWall(noWall, null);
  assert.equal(await buildPlannedBlackoutResponse(combo("c-resp-bare", [noWall])), null);
});
