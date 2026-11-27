/**
 * iid 258 — combo 级时间窗开放控制（comboScheduleGate.ts）。
 *
 * 合同（issue 258 note 26109 定稿）：
 *  - 窗内（block 命中/白名单全关）→ 诚实 429（COMBO_SCHEDULED_BLACKOUT），
 *    Retry-After 指向窗结束，任何上游调用之前；
 *  - 边界 [start, end)：end 时刻整分放行；end<=start 跨午夜，days 记起始日；
 *  - fail-open：无 schedule / 非法条目 / 坏 tz / 意外抛错 → 一律放行；
 *  - 黑名单语义（仅 block）默认放行；出现任一 allow 行即白名单语义；
 *  - kill switch OMNIROUTE_COMBO_SCHEDULE_GATE=off 整体旁路。
 *
 * 时区基准：Asia/Shanghai（默认），全部用固定 UTC 瞬间构造（宿主机时钟
 * UTC 也不漂移）。2026-11-27=周五(getDay 5)、2026-11-29=周日(getDay 0)。
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-combo-schedule-gate-"));
process.env.DATA_DIR = TEST_DATA_DIR;
process.env.API_KEY_SECRET = process.env.API_KEY_SECRET || "combo-schedule-gate-secret";
process.env.TZ = "UTC"; // 钉死进程时区：未知 tz 回落路径也可精确断言（生产宿主机就是 UTC）

const { comboScheduleGateResponse } = await import(
  "../../../open-sse/services/combo/comboScheduleGate.ts"
);

const BJ = (y: number, m: number, d: number, h: number, min = 0, s = 0) =>
  Date.UTC(y, m - 1, d, h - 8, min, s); // 北京=UTC+8 → 转 UTC 瞬间
const FRI = (h: number, min = 0, s = 0) => BJ(2026, 11, 27, h, min, s);
const SAT = (h: number, min = 0, s = 0) => BJ(2026, 11, 28, h, min, s);
const SUN = (h: number, min = 0, s = 0) => BJ(2026, 11, 29, h, min, s);

const comboWith = (schedule: unknown, name = "promax") => ({ name, schedule, models: [] });

async function gateCode(combo: unknown, nowMs: number): Promise<number | null> {
  const res = await comboScheduleGateResponse(combo as never, nowMs);
  return res ? res.status : null;
}

test("无 schedule 字段 → 放行（零回归合同）", async () => {
  assert.equal(await gateCode({ name: "max" }, FRI(14)), null);
  assert.equal(await gateCode({ name: "max", schedule: undefined }, FRI(14)), null);
  assert.equal(await gateCode(null, FRI(14)), null);
});

test("block 窗内 → 诚实 429，Retry-After 指向窗结束", async () => {
  const combo = comboWith({ block: [{ days: "*", start: "12:00", end: "21:00" }] });
  const res = await comboScheduleGateResponse(combo as never, FRI(14, 30));
  assert.ok(res, "14:30 BJ 必须被拦");
  assert.equal(res.status, 429);
  const body = (await res.json()) as {
    error: { code: string; type: string; message: string };
    diagnostics?: { terminalReason?: string };
    recovery_hint?: { retry_after_seconds?: number };
  };
  // error.code 走上游白名单词表（不加表=零上游触碰）→ 回落 rate_limit_exceeded；
  // 机器可读标记在 diagnostics.terminalReason 与 x-omniroute-combo-terminal-reason 头。
  assert.equal(body.error.code, "rate_limit_exceeded");
  assert.equal(body.error.type, "rate_limit_error");
  assert.equal(res.headers.get("x-omniroute-combo-terminal-reason"), "combo_schedule_blocked");
  assert.equal(body.diagnostics?.terminalReason, "combo_schedule_blocked");
  assert.ok(body.error.message.includes("21:00"), "恢复时刻必须出现北京时间墙点");
  assert.equal(res.headers.get("retry-after"), "23400"); // 14:30→21:00 = 6.5h = 23400s（头=真值）
  // diagnostics 内的提示被上游 sanitizeComboDiagnostics 钉 ≤3600 上限（词表族既有策略）
  assert.equal(body.recovery_hint?.retry_after_seconds, 3600);
});

test("边界 [12:00, 21:00)：end 整分放行，start 整分拦截", async () => {
  const combo = comboWith({ block: [{ days: "*", start: "12:00", end: "21:00" }] });
  assert.equal(await gateCode(combo, FRI(11, 59, 59)), null, "11:59:59 放行");
  assert.notEqual(await gateCode(combo, FRI(12, 0, 0)), null, "12:00:00 拦截");
  assert.notEqual(await gateCode(combo, FRI(20, 59, 59)), null, "20:59:59 拦截");
  assert.equal(await gateCode(combo, FRI(21, 0, 0)), null, "21:00:00 放行");
});

test("跨午夜 block（22:00–06:00）：days 记起始日，尾段归前一日", async () => {
  const combo = comboWith({ block: [{ days: "*", start: "22:00", end: "06:00" }] });
  assert.notEqual(await gateCode(combo, FRI(23)), null, "周五 23:00 拦截");
  assert.notEqual(await gateCode(combo, FRI(5, 59)), null, "周六凌晨 05:59 拦截（周五窗尾巴）");
  assert.equal(await gateCode(combo, FRI(12)), null, "周五 12:00 放行");
  assert.equal(await gateCode(combo, FRI(6, 0, 0)), null, "06:00 整分放行");
  // days 指定具体起始日：只有周五的窗，尾巴归周六凌晨
  const friOnly = comboWith({ block: [{ days: [5], start: "22:00", end: "06:00" }] });
  assert.notEqual(await gateCode(friOnly, FRI(23)), null, "周五（起始日）23:00 拦截");
  assert.notEqual(await gateCode(friOnly, SAT(5, 59)), null, "周六 05:59 属周五窗尾 → 拦截");
  assert.equal(await gateCode(friOnly, SAT(23)), null, "周六 23:00 不属 days=[5] → 放行");
});

test("白名单语义：仅 allow 行时默认关闭，窗内放行", async () => {
  const combo = comboWith({
    allow: [{ days: "*", start: "21:00", endMinute: 1440 }], // 21:00–24:00
  });
  assert.equal(await gateCode(combo, FRI(22)), null, "22:00 在 allow 窗内 → 放行");
  const res = await comboScheduleGateResponse(combo as never, FRI(12));
  assert.ok(res, "12:00 无 allow 窗 → 拦截");
  assert.equal(res.status, 429);
  // Retry-After ≈ 到 21:00 的 9 小时（分钟精度）
  assert.ok(
    Math.abs(Number(res.headers.get("retry-after")) - 32400) <= 60,
    `retry-after 应约 32400s，实得 ${res.headers.get("retry-after")}`
  );
});

test("block 优先于重叠 allow（blackout 碰洞语义）", async () => {
  const combo = comboWith({
    allow: [{ days: "*", startMinute: 0, endMinute: 1440 }],
    block: [{ days: "*", start: "12:00", end: "21:00" }],
  });
  assert.notEqual(await gateCode(combo, FRI(14)), null, "14:00 落在 block 洞里 → 拦截");
  assert.equal(await gateCode(combo, FRI(9)), null, "09:00 在 allow 开窗 → 放行");
});

test("days 子集只拦指定日（JS getDay，0=周日）", async () => {
  const combo = comboWith({ block: [{ days: [0], start: "12:00", end: "21:00" }] });
  assert.notEqual(await gateCode(combo, SUN(14)), null, "周日 14:00 拦截");
  assert.equal(await gateCode(combo, FRI(14)), null, "周五 14:00 放行");
  const csv = comboWith({ block: [{ days: "0,6", start: "12:00", end: "21:00" }] });
  assert.notEqual(await gateCode(csv, SUN(14)), null, "CSV days 周日拦截");
});

test("fail-open：非法配置一律放行，绝不误禁", async () => {
  assert.equal(await gateCode(comboWith("block 12:00"), FRI(14)), null, "schedule 是字符串");
  assert.equal(await gateCode(comboWith({}), FRI(14)), null, "空对象");
  assert.equal(await gateCode(comboWith({ block: [] }), FRI(14)), null, "空 block");
  assert.equal(
    await gateCode(comboWith({ block: [{ days: "*", start: "25:00", end: "26:00" }] }), FRI(14)),
    null,
    "坏 HH:MM 条目被丢弃 → 无有效窗 → 放行"
  );
  assert.equal(
    await gateCode(comboWith({ block: [{ days: "MON", start: "12:00", end: "21:00" }] }), FRI(14)),
    null,
    "坏 days 被丢弃（宁不放行不误禁）"
  );
  assert.equal(
    await gateCode(comboWith({ block: [{ days: "*", start: "12:00", end: "21:00", timezone: "Mars/Olympus" }] }), FRI(14)),
    null,
    "未知 IANA tz 由 localDayAndMinute 回落服务器本地——合同=不抛错；本例回落 UTC 后 14:00BJ=06:00 局部不在窗 → 放行"
  );
});

test("kill switch：OMNIROUTE_COMBO_SCHEDULE_GATE=off 整体旁路", async () => {
  const combo = comboWith({ block: [{ days: "*", start: "12:00", end: "21:00" }] });
  const prev = process.env.OMNIROUTE_COMBO_SCHEDULE_GATE;
  process.env.OMNIROUTE_COMBO_SCHEDULE_GATE = "off";
  try {
    assert.equal(await gateCode(combo, FRI(14)), null, "开关 off → 窗内也放行");
  } finally {
    if (prev === undefined) delete process.env.OMNIROUTE_COMBO_SCHEDULE_GATE;
    else process.env.OMNIROUTE_COMBO_SCHEDULE_GATE = prev;
  }
});

test("host 时钟 UTC 下不漂移：UTC 04:00 = 北京 12:00 拦截", async () => {
  const combo = comboWith({ block: [{ days: "*", start: "12:00", end: "21:00" }] });
  assert.notEqual(await gateCode(combo, Date.UTC(2026, 10, 27, 4, 0, 0)), null);
  assert.equal(await gateCode(combo, Date.UTC(2026, 10, 27, 3, 59, 59)), null);
});
