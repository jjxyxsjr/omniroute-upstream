// nnd.30 单测：受阻池自适应闸门（161 设计件 A/B/C 的核心逻辑）。
// 背景：2026-09-21 两场秒拒风暴（钉扎×短冷却 25 连发；GLM 同步撞墙×
// 洪峰 140 笔）。闸门契约：全池最早恢复时刻在等待帽内 → 有界挂起重派；
// 帽外/关闭/队满 → 交给错误出口（429+Retry-After）；客户端断开 → abort。
//
// iid 260 ⑰：等待路径改造为可注入 clock/wait 缝（createPoolBlockageGate
// 可选 now/wait 参数，缺省＝真实现、生产行为逐字节不变）。本文件除最后
// 一条显式注明者外全部注入假钟——真 sleep 全部删除，时序断言不再依赖
// 事件循环调度（原 :38 的 ≥140ms/容差 10ms、:48/:63 的 <50ms 真时上界
// 在大负载下都会抖）。缺省真实现路径由"过去 readyAt"用例＋
// pool-gate-combo-integration（集成语义，不在此改造范围）继续覆盖。
//
// iid 260 ⑱：env 语义翻转——OMNIROUTE_POOL_WAIT_CAP_MS 改 opt-in（未设/
// 空串/NaN＝禁用，静默），依赖"未设=10s"的用例改显式设帽（测 opt-in 行为
// 本身），另加"未设→立即 timeout 不 park"的生产默认路径钉；engaged 标志
// 随创建断言。resolveBlockedPoolStatus 增 #161 融合参，同文件补融合钉。
import test from "node:test";
import assert from "node:assert/strict";
import {
  resolvePoolWaitCapMs,
  resolvePoolParkMax,
  resolveBlockedPoolStatus,
  createPoolBlockageGate,
  resetPoolGateStateForTests,
  parkedCountForCombo,
} from "../../open-sse/services/combo/poolBlockageGate.ts";

/**
 * 假钟 harness。auto 模式：wait(ms) 立即把钟推进 ms 并自然唤醒（预算扣减
 * 走同一时钟，故预算算术与真实路径同构）。manual 模式：wait 悬挂到
 * releaseAll() 才推进+唤醒——驱动"挂起中"的状态断言。
 */
function fakeClock(mode: "auto" | "manual") {
  let t = 1_000_000;
  const calls: number[] = [];
  const pending: Array<{ ms: number; resolve: (v: boolean) => void }> = [];
  return {
    now: () => t,
    calls,
    get nowMs() {
      return t;
    },
    wait: (ms: number, _signal?: AbortSignal | null): Promise<boolean> => {
      calls.push(ms);
      if (mode === "auto") {
        t += ms;
        return Promise.resolve(true);
      }
      return new Promise<boolean>((resolve) => pending.push({ ms, resolve }));
    },
    releaseAll: () => {
      while (pending.length) {
        for (const p of pending.splice(0)) {
          t += p.ms;
          p.resolve(true);
        }
      }
    },
  };
}

test("env 旋钮：opt-in 翻转（260⑱）/ 显式值 / 非法静默禁用 / 0=启用但永不 park", () => {
  // 未设＝禁用（opt-in；旧"未设=10s park"默认随 ⑱ 退役——生产 env 三旋钮全未设，
  // 翻转后与 .53 内联版逐形态一致＝零生产行为变化）。
  assert.equal(resolvePoolWaitCapMs({}), null);
  assert.equal(
    resolvePoolWaitCapMs({ OMNIROUTE_POOL_WAIT_CAP_MS: "" }),
    null,
    "空串＝未设（内联 raw !== '' 形态）"
  );
  assert.equal(resolvePoolWaitCapMs({ OMNIROUTE_POOL_WAIT_CAP_MS: "2500" }), 2500);
  assert.equal(
    resolvePoolWaitCapMs({ OMNIROUTE_POOL_WAIT_CAP_MS: "0" }),
    0,
    "0＝启用但永不 park（秒禁形态）"
  );
  assert.equal(
    resolvePoolWaitCapMs({ OMNIROUTE_POOL_WAIT_CAP_MS: "abc" }),
    null,
    "NaN＝静默禁用（无 warn，内联原样）"
  );
  assert.equal(
    resolvePoolWaitCapMs({ OMNIROUTE_POOL_WAIT_CAP_MS: "-5" }),
    -5,
    "负数＝有限数原样透传（内联 past-cap 恒真→秒禁）"
  );

  assert.equal(resolvePoolParkMax({}), 64);
  assert.equal(resolvePoolParkMax({ OMNIROUTE_POOL_PARK_MAX: "8" }), 8);
  assert.equal(resolvePoolParkMax({ OMNIROUTE_POOL_PARK_MAX: "nope" }), 64);

  assert.equal(resolveBlockedPoolStatus({}), 429);
  assert.equal(resolveBlockedPoolStatus({ OMNIROUTE_BLOCKED_POOL_STATUS: "503" }), 503);
  assert.equal(resolveBlockedPoolStatus({ OMNIROUTE_BLOCKED_POOL_STATUS: "garbage" }), 429);
  // #161 融合参（260⑱ 下沉）：锚未设时瞬态墙→429、硬墙→503；锚显设仍压过融合。
  assert.equal(resolveBlockedPoolStatus({}, "2026-01-01T00:00:00Z"), 429, "瞬态墙融合 429");
  assert.equal(resolveBlockedPoolStatus({}, null), 503, "硬墙融合 503");
  assert.equal(
    resolveBlockedPoolStatus({ OMNIROUTE_BLOCKED_POOL_STATUS: "503" }, "2026-01-01T00:00:00Z"),
    503,
    "操作员锚压过融合"
  );
});

test("短阻碍：readyAt 在帽内 → 挂起后 redispatch（假钟，零真等；显式设帽＝测 opt-in 行为）", async () => {
  resetPoolGateStateForTests();
  const clock = fakeClock("auto");
  const gate = createPoolBlockageGate({
    comboName: "t-short",
    env: { OMNIROUTE_POOL_WAIT_CAP_MS: "5000" },
    now: clock.now,
    wait: clock.wait,
  });
  assert.equal(gate.engaged, true, "显式设帽＝engaged");
  const decision = await gate.parkFor(clock.nowMs + 150);
  assert.equal(decision, "redispatch");
  assert.equal(clock.nowMs - 1_000_000, 150, "假钟恰好推进 readyAt 距离（不再依赖真等）");
  assert.deepEqual(clock.calls, [150], "一个 poll slice，长度＝readyAt 距离");
  assert.equal(parkedCountForCombo("t-short"), 0, "释放后队列清零");
  assert.equal(gate.parkedOnce(), true);
});

test("未设帽（opt-in 默认）→ 立即 timeout 不 park——生产默认路径钉（260⑱）", async () => {
  resetPoolGateStateForTests();
  const clock = fakeClock("auto");
  const gate = createPoolBlockageGate({
    comboName: "t-unset",
    env: {},
    now: clock.now,
    wait: clock.wait,
  });
  assert.equal(gate.engaged, false, "未设帽＝未启用——调用方据此落穿到 .53 融合终局");
  // readyAt 明明在帽可及范围内，未设帽也绝不挂起：立即 timeout、零等待、不入队。
  assert.equal(await gate.parkFor(clock.nowMs + 150), "timeout");
  assert.equal(gate.parkedOnce(), false);
  assert.deepEqual(clock.calls, [], "禁用态必须秒回——零 wait 调用");
  assert.equal(parkedCountForCombo("t-unset"), 0, "禁用态绝不入队");
});

test("无恢复时刻 / 帽关闭（显式 0）→ 立即 timeout（不挂起，wait 零调用）", async () => {
  resetPoolGateStateForTests();
  const clock = fakeClock("auto");
  const off = createPoolBlockageGate({
    comboName: "t-off",
    env: { OMNIROUTE_POOL_WAIT_CAP_MS: "0" },
    now: clock.now,
    wait: clock.wait,
  });
  assert.equal(off.engaged, true, "显式 0＝启用（秒禁形态，非禁用）");
  assert.equal(await off.parkFor(clock.nowMs + 100), "timeout");
  assert.equal(off.parkedOnce(), false, "帽关闭绝不入队");
  assert.deepEqual(clock.calls, [], "帽关闭必须秒回——连一次等待都没发起（替代原 <50ms 真时上界）");

  const noReady = createPoolBlockageGate({
    comboName: "t-null",
    env: { OMNIROUTE_POOL_WAIT_CAP_MS: "5000" },
    now: clock.now,
    wait: clock.wait,
  });
  assert.equal(await noReady.parkFor(null), "timeout");
  assert.equal(await noReady.parkFor(Number.NaN), "timeout");
  assert.deepEqual(clock.calls, []);
});

test("长阻碍：readyAt 超出预算 → timeout（走 429 出口，wait 零调用）", async () => {
  resetPoolGateStateForTests();
  const clock = fakeClock("auto");
  const gate = createPoolBlockageGate({
    comboName: "t-long",
    env: { OMNIROUTE_POOL_WAIT_CAP_MS: "200" },
    now: clock.now,
    wait: clock.wait,
  });
  assert.equal(await gate.parkFor(clock.nowMs + 60_000), "timeout");
  assert.equal(gate.parkedOnce(), false, "预算外必须秒回，绝不入队");
  assert.deepEqual(clock.calls, [], "预算外零等待（替代原 <50ms 真时上界）");
});

test("预算跨多次 park 共享：两次短 park 总量超帽后第三次 timeout（假钟算术）", async () => {
  resetPoolGateStateForTests();
  const clock = fakeClock("auto");
  const gate = createPoolBlockageGate({
    comboName: "t-budget",
    env: { OMNIROUTE_POOL_WAIT_CAP_MS: "300" },
    now: clock.now,
    wait: clock.wait,
  });
  assert.equal(await gate.parkFor(clock.nowMs + 120), "redispatch");
  assert.equal(await gate.parkFor(clock.nowMs + 150), "redispatch");
  // 预算 300 − 120 − 150 = 30：再要 100ms 就超预算（扣减走同一假钟，确定性）
  assert.equal(await gate.parkFor(clock.nowMs + 100), "timeout");
  assert.deepEqual(clock.calls, [120, 150], "第三次在入队前即拒绝");
});

test("挂起队列封顶：parkMax 满时新请求 timeout，释放后恢复（manual 挂起）", async () => {
  resetPoolGateStateForTests();
  const clock = fakeClock("manual");
  const env = { OMNIROUTE_POOL_PARK_MAX: "1", OMNIROUTE_POOL_WAIT_CAP_MS: "5000" };
  const holder = createPoolBlockageGate({
    comboName: "t-full",
    env,
    now: clock.now,
    wait: clock.wait,
  });
  const holding = holder.parkFor(clock.nowMs + 400); // 占住唯一槽位（悬挂在 wait 上）
  await Promise.resolve(); // 让 holder 走到入队
  assert.equal(parkedCountForCombo("t-full"), 1);
  const second = createPoolBlockageGate({
    comboName: "t-full",
    env,
    now: clock.now,
    wait: clock.wait,
  });
  assert.equal(await second.parkFor(clock.nowMs + 100), "timeout", "队满必须拒绝入队");
  clock.releaseAll(); // 推进假钟 400ms 并唤醒 holder
  assert.equal(await holding, "redispatch");
  assert.equal(parkedCountForCombo("t-full"), 0, "释放后槽位归还");
  const third = createPoolBlockageGate({
    comboName: "t-full",
    env,
    now: clock.now,
    wait: clock.wait,
  });
  const thirdPark = third.parkFor(clock.nowMs + 50);
  clock.releaseAll(); // manual 模式：第三次的 50ms slice 也须显式放行
  assert.equal(await thirdPark, "redispatch");
});

test("客户端断开：挂起中 abort → 立即返回 abort（注入 abortable 假 wait）", async () => {
  resetPoolGateStateForTests();
  const controller = new AbortController();
  // 只被 abort 唤醒的 wait：永不自然超时，钟不推进——被测对象是"abort 打断
  // 挂起"，不是定时器精度（原 <400ms 真时上界删除，以决策＋槽位归还代之）。
  const wait = (_ms: number, signal?: AbortSignal | null): Promise<boolean> =>
    new Promise<boolean>((resolve) => {
      if (signal?.aborted) return resolve(false);
      signal?.addEventListener("abort", () => resolve(false), { once: true });
    });
  const gate = createPoolBlockageGate({
    comboName: "t-abort",
    signal: controller.signal,
    env: { OMNIROUTE_POOL_WAIT_CAP_MS: "10000" },
    now: () => 1_000_000, // 与 readyAt 同一假钟系：5s 后才 ready，真等只会被 abort 打断
    wait,
  });
  const parked = gate.parkFor(1_000_000 + 5_000);
  setTimeout(() => controller.abort(), 60);
  assert.equal(await parked, "abort");
  assert.equal(parkedCountForCombo("t-abort"), 0, "abort 后槽位归还");
});

test("已在过去的 readyAt → 立即 redispatch（零等待）——缺省真实现路径锚", async () => {
  // 唯一不注入假钟的用例：锚"缺省 now/wait＝真实现"的出厂缝未被缝错。
  // 260⑱：env 须显式设帽（opt-in 后未设＝禁用，会在这里秒 timeout）。
  resetPoolGateStateForTests();
  const gate = createPoolBlockageGate({
    comboName: "t-past",
    env: { OMNIROUTE_POOL_WAIT_CAP_MS: "10000" },
  });
  const t0 = Date.now();
  assert.equal(await gate.parkFor(Date.now() - 1000), "redispatch");
  assert.ok(Date.now() - t0 < 50);
});
