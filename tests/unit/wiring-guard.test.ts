/**
 * Run: node --import tsx/esm --test tests/unit/wiring-guard.test.ts
 *
 * wiring-guard.test.ts — fork 自研模块接线守卫（iid 260 队列⑮）。
 *
 * ── 能力边界（放行前必读，#244 风险登记簿规则）─────────────────────
 * 本守卫只能抓"import 消失 / 调用行被删"——即上游合并把 fork 自研模块
 * 从接线点上摘掉的那一类回归（51 大合并实测踩过一次）。它抓不了：
 *   - 语义漂移（调用还在但参数改形 / 门被条件化 / 顺序被挪）；
 *   - 被调模块自身的逻辑退化。
 * 因此守卫绿 ≠ 安全：放行必须与 `npx tsc --noEmit`（零新增错误）＋
 * 各模块受影响族测试配对，缺一不可。
 *
 * ── 迁移义务 ────────────────────────────────────────────────────────
 * 每条断言锚的是"当前接线点"的源文本。上游搬动文件（chatCore 分解、
 * combo 目录化那类重构）导致断言红时，正确动作是把锚随迁到新接线点，
 * 不是删断言。前例：nnd.36 时 #80 的 drain 锚从 chatCore 桶文件迁到
 * chatCore/executeProviderRequest.ts（见 force-upstream-streaming-80.test.ts）。
 *
 * 断言形式＝仓内 source-guard 惯例（crash-storm-breaker.test.ts /
 * force-upstream-streaming-80.test.ts 的源文本断言）：只 readFileSync
 * 接线宿主文件做文本锚定，不 import 被测模块（避免拉起依赖链，也让
 * "import 行消失"本身就是可断言事实）。行号写在注释里但断言锚文本
 * 不锚行号（上游在接线点上方加注释行是常态）。
 */
import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";

const read = (rel: string): string => readFileSync(new URL(rel, import.meta.url), "utf8");

// ── 1. windowAnchorGuard → src/instrumentation-node.ts（nnd.44 ①a，:972 一带）
// 启动扇区的动态 import + 调度器挂载；上游搬 instrumentation 时本锚随迁。
test("wiring: windowAnchorGuard booted from instrumentation-node startup sector", () => {
  const src = read("../../src/instrumentation-node.ts");
  assert.match(
    src,
    /import\("@\/sse\/services\/windowAnchorGuard"\)\s*\n\s*\.then\(\(m\) => m\.initWindowAnchorGuardScheduler\(\)\)/,
    "windowAnchorGuard 的启动动态 import 消失——GLM 5h 窗口锚定不会自启（上游搬文件须随迁本守卫）"
  );
});

// ── 2. quotaWallLockRestore → src/instrumentation-node.ts（#224，:662 一带）
// 重启后配额墙锁重放：动态 import + restoreQuotaWallLockoutsFromHistory()。
test("wiring: quotaWallLockRestore replay wired in instrumentation-node", () => {
  const src = read("../../src/instrumentation-node.ts");
  assert.match(
    src,
    /await import\(\s*"@\/sse\/services\/quotaWallLockRestore"\s*\)/,
    "quotaWallLockRestore 动态 import 消失——重启后墙锁不重放，每日 07:15 例行重启后首笔必再撞墙"
  );
  assert.match(
    src,
    /restoreQuotaWallLockoutsFromHistory\(\)/,
    "墙锁重放调用行消失（import 在而调用不在＝本守卫要抓的断线形态）"
  );
});

// ── 3. lastResortDispatch → comboAttemptLoop.ts（exit B）＋ poolBlockageExit.ts（exit A）
//      nnd.52 X5：exit A 随受阻池出口块迁入 poolBlockageExit.ts（随迁前例，非删断言）。
test("wiring: lastResortDispatch import + both exits (B in the loop, A in poolBlockageExit)", () => {
  const src = read("../../open-sse/services/combo/comboAttemptLoop.ts");
  assert.match(
    src,
    /import \{ tryLastResortDispatch \} from "\.\/lastResortDispatch\.ts";/,
    "lastResortDispatch import 消失——A/B 两出口全哑"
  );
  const exit = read("../../open-sse/services/combo/poolBlockageExit.ts");
  assert.match(
    exit,
    /await tryLastResortDispatch\(\{\s*state,\s*deps,\s*exit: "A",/,
    "last-resort 出口 A（终态错误前）接线行消失（nnd.52 起在 poolBlockageExit.ts）"
  );
  assert.match(
    exit,
    /import \{ tryLastResortDispatch \} from "\.\/lastResortDispatch\.ts";/,
    "poolBlockageExit.ts 的 lastResortDispatch import 消失——出口 A 全哑"
  );
  assert.match(
    src,
    /await tryLastResortDispatch\(\{\s*state,\s*deps,\s*exit: "B",/,
    "last-resort 出口 B（全被前置过滤跳过后）接线行消失"
  );
});

// ── 4. poolBlockageGate → comboAttemptLoop.ts（nnd.30；260⑱ 并桩后形态：
//      import（factory+resolver）；per-request gate 创建于 dispatch 顶部；
//      parkFor 薄调用＋决策映射；诚实 429 出口；终局 #161 融合参单源）
test("wiring: poolBlockageGate import + gate/parkFor + two exits in comboAttemptLoop", () => {
  const src = read("../../open-sse/services/combo/comboAttemptLoop.ts");
  assert.match(
    src,
    /import \{ createPoolBlockageGate, resolveBlockedPoolStatus \} from "\.\/poolBlockageGate\.ts";/,
    "poolBlockageGate import 消失——受阻池退回 0.2s 秒拒 503（9-21 风暴形态）"
  );
  assert.match(
    src,
    /const poolGate = createPoolBlockageGate\(\{\s*comboName: deps\.combo\.name,\s*log: deps\.log,\s*signal: deps\.signal,\s*\}\);/,
    "per-request gate 创建行消失——等待预算不再随请求存活（260⑱ 并桩拆桩回归）"
  );
  const exit = read("../../open-sse/services/combo/poolBlockageExit.ts");
  assert.match(
    exit,
    /const gateDecision = await gate\.parkFor\(earliestLockReadyAtMs\);/,
    "parkFor 薄调用行消失——有界挂起机制与调用方断线（nnd.52 起在 poolBlockageExit.ts）"
  );
  assert.match(
    exit,
    /errorResponseWithComboDiagnostics\(resolveBlockedPoolStatus\(\), blockedMessage, diag, \{/,
    "受阻池诚实 429/503 出口（ALL_TARGETS_SKIPPED）未走 resolveBlockedPoolStatus"
  );
  assert.match(
    src,
    /const blockedPoolStatus = resolveBlockedPoolStatus\(\s*process\.env,\s*skippedRateLimitedUntil\s*\);/,
    "终局 #161 融合参（瞬态429/硬墙503＋显式 env 覆盖）未走 resolveBlockedPoolStatus 单源——env 双读回流"
  );
});

// ── 4b. poolBlockageExit → comboAttemptLoop.ts（nnd.52 X5：93 行内联块 → 一处薄调用）
//      attempt: extra 是形参名（模块侧读 attempt.evaluateGates）——写成简写 extra 会让四个
//      "闸门启用"场景全红（pool-gate-combo-integration-30 B/C/C2/E），锚里一并钉死。
test("wiring: parkForBlockedPool import + zero-attempt hook in comboAttemptLoop", () => {
  const src = read("../../open-sse/services/combo/comboAttemptLoop.ts");
  assert.match(
    src,
    /import \{ parkForBlockedPool \} from "\.\/poolBlockageExit\.ts";/,
    "poolBlockageExit import 消失——受阻池闸门机制还在但循环再不调用（有界挂起全哑）"
  );
  assert.match(
    src,
    /if \(!state\.lastStatus && state\.recordedAttempts === 0\) \{\s*const parked = await parkForBlockedPool\(\{\s*state,\s*deps,\s*attempt: extra,\s*gate: poolGate,\s*redispatch: \(\) => dispatchWithCooldownRetry\(\{ state, deps, extra \}\),\s*\}\);\s*if \(parked\) return parked;/,
    "受阻池零尝试钩子的调用形状变了（守卫/实参名/重派回调三者缺一即回归）"
  );
});

// ── 5. plannedBlackoutGate → combo.ts（nnd.44 ①c，:16 import；:1320 无条件挂载）
test("wiring: buildPlannedBlackoutResponse mounted unconditionally before empty-pool 404", () => {
  const src = read("../../open-sse/services/combo.ts");
  assert.match(
    src,
    /import \{ buildPlannedBlackoutResponse \} from "\.\/combo\/plannedBlackoutGate\.ts";/,
    "plannedBlackoutGate import 消失——计划封禁期 glm-only combo 退回 404 model_not_found"
  );
  assert.match(
    src,
    /const plannedBlackoutResponse = await buildPlannedBlackoutResponse\(combo\);\s*if \(plannedBlackoutResponse\) return plannedBlackoutResponse;/,
    "计划封禁闸未在空池 404 出口前无条件挂载（必须 await + 命中即 return）"
  );
});

// ── 6. crashStormBreaker → executeTargetAttempt.ts（recordCrashFailure，:78/:1367）
//                    ＋ executeTargetGates.ts（isCrashStorming，:15/:173）——双接线点
test("wiring: crashStormBreaker both call sites (attempt feeder + gate skip)", () => {
  const feeder = read("../../open-sse/services/combo/executeTargetAttempt.ts");
  assert.match(
    feeder,
    /import \{ recordCrashFailure \} from "\.\.\/crashStormBreaker\.ts";/,
    "recordCrashFailure import 消失——5xx 风暴不再计数（9-8 停摆悬案形态）"
  );
  assert.match(
    feeder,
    /recordCrashFailure\(provider, errorText \|\| String\(result\.status\), result\.status\)/,
    "崩溃喂食调用行消失（上游搬文件须随迁本守卫）"
  );
  const gates = read("../../open-sse/services/combo/executeTargetGates.ts");
  assert.match(
    gates,
    /import \{ isCrashStorming \} from "\.\.\/crashStormBreaker\.ts";/,
    "isCrashStorming import 消失——熔断 OPEN 后不跳目标，风暴期间继续硬打"
  );
  assert.match(gates, /if \(provider && isCrashStorming\(provider\)\) \{/, "熔断跳目标判定行消失");
});

// ── 7. glmWindowStagger → executeTargetAttempt.ts（:79 import；:1417 调用）
// nnd.48 起 #90 错峰生产禁用是操作员故意设计（七账号窗同步是故意的）——
// 守卫锚的是"接线在"，不是"必须生效"；env 关闭仍走本接线点。
test("wiring: glmWindowStaggerExtraMs import + lockout-hint call in executeTargetAttempt", () => {
  const src = read("../../open-sse/services/combo/executeTargetAttempt.ts");
  assert.match(
    src,
    /import \{ glmWindowStaggerExtraMs \} from "\.\.\/glmWindowStagger\.ts";/,
    "glmWindowStagger import 消失——错峰缝（#90 生产禁用开关的载体）没了"
  );
  assert.match(
    src,
    /\? glmWindowStaggerExtraMs\(\{\s*provider,\s*connectionId: targetWithConnection\.connectionId \|\| "",\s*upstreamResetVerified: lockoutHintVerified,?\s*\}/,
    "错峰附加时长调用行消失（verified-reset 锁定冷却处）"
  );
});

// ── 8. chunkTimingStats → src/lib/usage/callLogs.ts（nnd.44 ②b，:60 import；:845 调用）
test("wiring: aggregateChunkTiming import + inline fallback in callLogs", () => {
  const src = read("../../src/lib/usage/callLogs.ts");
  assert.match(
    src,
    /import \{ aggregateChunkTiming, type ChunkTimingAggregates, type ChunkTimingSample \} from "\.\/chunkTimingStats\.ts";/,
    "chunkTimingStats import 消失——无 artifact 行的 chunk 聚合退化"
  );
  assert.match(
    src,
    /\? aggregateChunkTiming\(\s*\(entry as \{ chunkTiming\?: Parameters<typeof aggregateChunkTiming>\[0\] \}\)\.chunkTiming\s*\)/,
    "inline 聚合调用行消失（artifact worker 之外的兜底路径）"
  );
});

// ── 9. connectionTestDebounce → src/app/api/providers/[id]/test/route.ts（:36 import；:1234 调用）
test("wiring: getSharedConnectionTestDebounce import + lookup in test route", () => {
  const src = read("../../src/app/api/providers/[id]/test/route.ts");
  assert.match(
    src,
    /import \{ getSharedConnectionTestDebounce \} from "@\/lib\/connectionTestDebounce";/,
    "connectionTestDebounce import 消失——连通性测试退回每击必打上游"
  );
  assert.match(
    src,
    /const debounce = getSharedConnectionTestDebounce\(\);/,
    "共享防抖实例获取行消失"
  );
});

// ── 10. baseStreamReadiness → open-sse/executors/base.ts（:18 import；:1992 调用）
test("wiring: resolveBaseStreamReadiness import + silent-SSE gate in executors/base", () => {
  const src = read("../../open-sse/executors/base.ts");
  assert.match(
    src,
    /import \{ resolveBaseStreamReadiness \} from "\.\/baseStreamReadiness\.ts";/,
    "baseStreamReadiness import 消失——静默 SSE 上游无首字节兜底"
  );
  assert.match(
    src,
    /const gate = resolveBaseStreamReadiness\(\{\s*provider: this\.provider,\s*bodyByteLength: bodyString\.length,\s*defaultTimeoutMs: STREAM_READINESS_TIMEOUT_MS,\s*\}\)/,
    "readiness 闸构造行消失（stream+ok+SSE 三条件体内）"
  );
});

// ── 11. forceClientStreaming → src/sse/handlers/chat.ts（:43 import；:649 调用）
test("wiring: maybeForceClientStreaming import + body patch in sse/handlers/chat", () => {
  const src = read("../../src/sse/handlers/chat.ts");
  assert.match(
    src,
    /import \{ maybeForceClientStreaming \} from "@omniroute\/open-sse\/handlers\/chatCore\/forceClientStreaming";/,
    "forceClientStreaming import 消失——非流大上下文请求退回全静默"
  );
  assert.match(
    src,
    /const patched = maybeForceClientStreaming\(body\);/,
    "body 强制流化调用行消失"
  );
});

// ── 12. forceUpstreamStreaming → open-sse/handlers/chatCore.ts（:52 import；:2295 resolve；:2302 OR 链）
// OR 链全形已由 force-upstream-streaming-80.test.ts 锚定，这里只锚"import＋解析仍在"
// ——两文件互为镜像守卫，单守卫红时看另一个是否已随迁。
test("wiring: resolveForceUpstreamStreaming imported and resolved in chatCore", () => {
  const src = read("../../open-sse/handlers/chatCore.ts");
  assert.match(
    src,
    /import \{ resolveForceUpstreamStreaming \} from "\.\/chatCore\/forceUpstreamStreaming\.ts";/,
    "forceUpstreamStreaming import 消失——非流客户端上游流化（#80）默认态失效"
  );
  assert.match(
    src,
    /const forceUpstreamStreaming =\s*resolveForceUpstreamStreaming\(\) &&/,
    "#80 解析行消失（codex/cursor 豁免链载体）"
  );
  assert.match(
    src,
    /const upstreamStream =\s+stream\s+\|\|\s+isClaudeCodeCompatible\s+\|\|\s+providerRequiresStreaming\s+\|\|\s+forceUpstreamStreaming\s+\|\|\s+streamForFirstOutput;/,
    "upstreamStream OR 链不再携带 #80 条件——强制流化决策断线"
  );
});

// ── 13. comboScheduleGate → combo.ts（iid 258，:17 import；:853 handleComboChat entry hook）
// 与 §5 plannedBlackoutGate 同宿主同模（新文件＋入口枢轴）：import＋入口两行 hook 双锚
// （调用＋命中即 return）。import 行尾带 `// iid 258` 注释——锚只认到分号，行尾注释/空白不锚。
// fail-open 是模块内语义（解析失败/异常放行＋env 总开关 OMNIROUTE_COMBO_SCHEDULE_GATE=off），
// 守卫锚的是"接线在"，不是"必须拦截"（同 §7 口径）。
test("wiring: comboScheduleGate import + handleComboChat entry hook in combo", () => {
  const src = read("../../open-sse/services/combo.ts");
  assert.match(
    src,
    /import \{\s*comboScheduleGateResponse\s*\} from "\.\/combo\/comboScheduleGate\.ts";/,
    "组合级时间窗（iid 258，promax 12:00–21:00 封禁）失效，高峰照放行"
  );
  assert.match(
    src,
    /const scheduleGateResponse =\s*await comboScheduleGateResponse\(options\.combo\);\s*if \(scheduleGateResponse\) return scheduleGateResponse;/,
    "时间窗闸 import 在而调用不在＝断线形态，封禁窗不生效"
  );
});

// ── 新工具自身的消费守卫（R2 评审补盲区）────────────────────────────
// envFlag / hedgeSentinel 是本战役新增的单源工具——如果有人回退到内联
// 解析/内联文案，单源化就无声失效。这里锚的是"消费方 import 行"。
describe("iid 260 新工具消费守卫（单源防回退）", () => {
  const read = (rel: string) => readFileSync(new URL(`../../${rel}`, import.meta.url), "utf8");

  test("hedgeSentinel: 生产者与排除端都从单源取文案", () => {
    const producer = read("open-sse/handlers/chatCore/streamingResponse.ts");
    assert.match(
      producer,
      /import \{ HEDGE_SUPERSEDED_MESSAGE \} from "\.\.\/\.\.\/utils\/hedgeSentinel\.ts";/
    );
    assert.doesNotMatch(producer, /"Superseded by hedge sibling"/, "生产者不得内联哨兵文案");
    const consumer = read("open-sse/services/crashStormBreaker.ts");
    assert.match(
      consumer,
      /import \{ HEDGE_SUPERSEDED_PATTERN \} from "\.\.\/utils\/hedgeSentinel\.ts";/
    );
    assert.match(consumer, /HEDGE_SUPERSEDED_PATTERN\.test\(/, "排除端必须走共享 pattern");
    assert.doesNotMatch(consumer, /superseded by hedge\/i/, "不得保留内联正则副本");
  });

  test("envFlag: 三个布尔开关消费方都走单源解析", () => {
    for (const [rel, importLine] of [
      [
        "open-sse/handlers/chatCore/forceClientStreaming.ts",
        /import \{ isEnvFlagOn \} from "\.\.\/\.\.\/utils\/envFlag\.ts";/,
      ],
      [
        "open-sse/handlers/chatCore/forceUpstreamStreaming.ts",
        /import \{ resolveEnvFlag \} from "\.\.\/\.\.\/utils\/envFlag\.ts";/,
      ],
      [
        "src/sse/services/windowAnchorGuard.ts",
        /import \{ isEnvFlagOn \} from "@omniroute\/open-sse\/utils\/envFlag\.ts";/,
      ],
    ] as const) {
      assert.match(read(rel), importLine, `${rel} 绕过了 envFlag 单源`);
    }
    // 漂移哨兵：自研文件里不得再出现手搓的 "1"/"true"/"on" 三连判定
    for (const rel of [
      "open-sse/handlers/chatCore/forceClientStreaming.ts",
      "open-sse/handlers/chatCore/forceUpstreamStreaming.ts",
      "src/sse/services/windowAnchorGuard.ts",
    ]) {
      assert.doesNotMatch(
        read(rel),
        /=== "1"\s*\|\|\s*\w+(\.\w+)*\s*===\s*"true"/,
        `${rel} 出现了内联布尔词表（应使用 utils/envFlag.ts）`
      );
    }
  });
});

// ── fork-hooks 清单与"恰好一次"（nnd.52 第 6 项：防同步层）──────────────────────────
// 上游文件里每个留驻的 fork 触点带一行 `// fork-hook(#NNN slug)`：NNN＝155 台账补丁号
// （GitLab iid 只许出现在冒号后的句子里），slug＝触点级、宿主内唯一。fork 自有模块只在文件头带
// `fork-module(#NNN slug)`，模块内部不再写 fork-hook（上游合并碰不到 fork 自己的文件，标记在那儿
// 没有防护价值；补丁归属写普通注释）。下面三张表是"声明在册"，断言是"仍在宿主里"：
//   §14 在册触点仍在宿主（≥1 次）、宿主里的标记写法全部合规且都已登记 ← 上游合并把触点解掉 ⇒ 0 次 ⇒ 红
//   §15 易双投/易断线的调用行恰好出现声明次数＋关键钩子的形状 ← nnd.48 default.ts 双投块那一类回归
//   §16 新 fork 模块：文件在、文件头在、宿主 import 行在    ← 只测叶子不测接线的补盲
// 新增触点先登记再提交。能力边界同文件头：守卫只认源文本，抓不了语义漂移。
const FORK_HOOK_RE = /fork-hook\(#(\d{1,3}) ([a-z][A-Za-z0-9]{0,23})\)/g;
const FORK_MODULE_RE = /fork-module\(#(\d{1,3}) ([a-z][A-Za-z0-9]{0,23})\)/g;

const H = {
  artifacts: "../../src/lib/usage/callLogArtifacts.ts",
  tail: "../../src/lib/usage/callLogTailMessages.ts",
  loop: "../../open-sse/services/combo/comboAttemptLoop.ts",
  poolExit: "../../open-sse/services/combo/poolBlockageExit.ts",
  glm: "../../open-sse/executors/glm.ts",
  claudeDoor: "../../open-sse/executors/glm/claudeDoor.ts",
  boundedDispatch: "../../open-sse/executors/glm/boundedDispatch.ts",
  def: "../../open-sse/executors/default.ts",
  bodyStream: "../../open-sse/executors/default/claudeBodyStream.ts",
  claudeDefaults: "../../open-sse/executors/default/zaiGlm53ClaudeDefaults.ts",
  // #117④ proseResetTrust（nnd.52 第 2 项）与 #61④ maxTokens400Forensics（第 3 项）
  auth: "../../src/sse/services/auth.ts",
  plannedBlackoutPreserve: "../../src/lib/usage/plannedBlackoutPreserve.ts",
  accountFallback: "../../open-sse/services/accountFallback.ts",
  base: "../../open-sse/executors/base.ts",
  proseTrust: "../../open-sse/services/proseResetTrust.ts",
  forensics: "../../open-sse/executors/maxTokens400Forensics.ts",
  // #118 修订（#212）：artifact worker 的 PII 开关随 job 从父线程传来，worker 不再为它启动库
  piiSnapshot: "../../src/lib/pii/piiRuntimeSnapshot.ts",
  piiSanitizer: "../../src/lib/piiSanitizer.ts",
  piiSettings: "../../src/lib/db/piiSettings.ts",
  artifactWorker: "../../src/lib/usage/callLogArtifactWorker.ts",
  artifactWriter: "../../src/lib/usage/callLogArtifactWriter.ts",
  // #219 callLogFullKeys（GitLab #338）触点宿主
  fullKeys: "../../src/lib/usage/callLogFullKeys.ts",
  bounded: "../../src/lib/usage/callLogsBoundedQueries.ts",
  rotation: "../../src/lib/usage/callLogRotation.ts",
  truncation: "../../open-sse/handlers/chatCore/logTruncation.ts",
  reqLogger: "../../open-sse/utils/requestLogger.ts",
  attemptLog: "../../open-sse/handlers/chatCore/attemptLogging.ts",
  chatCore: "../../open-sse/handlers/chatCore.ts",
  // #220 cacheBreakpointInject（GitLab #340）触点宿主
  requestDefaults: "../../src/lib/providers/requestDefaults.ts",
  // 二开#430 keyScopeDialGate（GitLab #440）触点宿主
  gates: "../../open-sse/services/combo/executeTargetGates.ts",
  pinRecovery: "../../open-sse/services/combo/pinRecovery.ts",
  decisionTrace: "../../open-sse/services/combo/decisionTrace.ts",
  comboSvc: "../../open-sse/services/combo.ts",
  // 二开#431 keyScopeSkipAggregation（GitLab #440）触点宿主
  errAgg: "../../open-sse/services/combo/comboErrorAggregation.ts",
  // 二开#432 keyScopeCooldownRemap（GitLab #440）触点宿主
  skipCool: "../../open-sse/services/combo/skippedConnectionCooldown.ts",
  rr: "../../open-sse/services/combo/roundRobinCombo.ts",
  // 二开#433 accountQuotaLock（GitLab #440）触点宿主
  accFallback: "../../open-sse/services/accountFallback.ts",
  quotaText: "../../open-sse/services/quotaTextCooldowns.ts",
  // 二开#434 probeModalitySplit（GitLab #440）触点宿主
  probeRoute: "../../src/app/api/providers/[id]/test/route.ts",
  validation: "../../src/lib/providers/validation.ts",
  openaiFmt: "../../src/lib/providers/validation/openaiFormat.ts",
  // 二开#435 capExhaustionNaming（GitLab #440）触点宿主
  comboStructure: "../../open-sse/services/combo/comboStructure.ts",
  // 二开#436 unknownModelHint（GitLab #449）触点宿主：chat.ts handleNoCredentials 调用面
  chat: "../../src/sse/handlers/chat.ts",
  unknownHint: "../../src/sse/services/unknownModelHint.ts",
} as const;

/** 宿主内必须至少出现 min 次 `fork-hook(#id slug)`（min 省略＝1）。 */
const FORK_HOOKS: ReadonlyArray<{ id: number; slug: string; host: string; min?: number }> = [
  // src/lib/usage/callLogArtifacts.ts：#91 尾部保留（import＋ladder 插档）＋上限旋钮
  { id: 91, slug: "messagesTail", host: H.artifacts, min: 2 },
  { id: 91, slug: "artifactMaxKb", host: H.artifacts },
  // #217 messagesTailHeadKeep（#340）：#91 阶梯段给 messages-tail 阶段注入阶梯
  // 真实上限（getArtifactMaxBytes），供头保留 fit-check 使用——cap 两端永不漂移
  { id: 217, slug: "messagesTailHeadKeep", host: H.artifacts },
  // #214 promptCacheKeyInject（nnd.58 批次漏登记，fb13e32c4d 基线上 §14 本就红）：
  // default.ts 里 4 处触点按现状登记，防回归语义照旧
  { id: 214, slug: "promptCacheKeyInject", host: H.def, min: 4 },
  // #220 cacheBreakpointInject（GitLab #340 天翼云第二杠杆）：default.ts 三处触点
  // （import＋transformRequest 调用行＋custom-JSON 拒绝）；requestDefaults.ts 的开关归一化一处
  { id: 220, slug: "cacheBreakpointInject", host: H.def, min: 3 },
  { id: 220, slug: "cacheBreakpointInject", host: H.requestDefaults },
  // #221 midSystemToUser（nnd.61 批次把标记误写成 fork-module，宿主当时未在册故 §14 未扫到；
  // nnd.62 合并 #219/#220 后两宿主入册现形，按 §14 正名改 fork-hook 并补登记）：
  // requestDefaults.ts 开关归一化两处、chatCore.ts 转换块一处
  { id: 221, slug: "midSystemToUser", host: H.requestDefaults, min: 2 },
  { id: 221, slug: "midSystemToUser", host: H.chatCore },
  // callLogArtifacts.ts 属于 Node 原生加载闭包（artifact worker／CLI 诊断）：它的每个运行时 import 目标
  // 都必须在 scripts/ci/native-worker-v8-layout.mjs 的 nativeSources 里，且只能用可擦除语法。
  { id: 91, slug: "messagesTail", host: "../../scripts/ci/native-worker-v8-layout.mjs" },
  // open-sse/services/combo/comboAttemptLoop.ts：#89 受阻池闸门（import＋钩子两处）/ #191 兜底出口 B / #4 留痕日志 ×2 / #429 致死地板
  { id: 89, slug: "poolParkExit", host: H.loop, min: 2 },
  { id: 89, slug: "blockedPoolStatus", host: H.loop },
  { id: 191, slug: "lastResortExit", host: H.loop, min: 2 },
  { id: 4, slug: "noCandidateWarn", host: H.loop, min: 2 },
  { id: 429, slug: "comboSafetyFloorSplit", host: H.loop },
  // open-sse/executors/glm.ts：Claude 门 / 有界派发 / 就绪判定
  { id: 39, slug: "glmBoundedDispatch", host: H.glm, min: 3 },
  { id: 39, slug: "glmFastFail", host: H.glm },
  { id: 194, slug: "glmVariantPrefix", host: H.glm },
  { id: 37, slug: "glmPassthroughBody", host: H.glm },
  { id: 194, slug: "glmDoorLog", host: H.glm },
  { id: 37, slug: "glmPassthroughResponse", host: H.glm },
  { id: 194, slug: "glmFallbackWire", host: H.glm, min: 3 },
  { id: 194, slug: "variantTripwire", host: H.glm },
  { id: 193, slug: "tierDoor", host: H.glm },
  // #208 glmReadinessVerdict 退役痕迹（nnd.69 手术 v2）：锚已随上游 v3.8.56 原生收编退役，
  // EOF 痕迹行＝退役作者身份留痕，非活性钩子；登记以免 §14「未登记触点」误红（同批五笔同款）。
  { id: 208, slug: "glmReadinessVerdict", host: H.glm },
  // open-sse/executors/default.ts
  { id: 80, slug: "claudeBodyStream", host: H.def, min: 2 },
  { id: 193, slug: "claudeVariantDefaults", host: H.def, min: 2 },
  { id: 194, slug: "glmVariantPrefix", host: H.def },
  // #117④ 散文墙裁定：accountFallback.ts 的 antigravity 路径与 auth.ts 的模型锁调用点各一项（import＋调用行）
  { id: 117, slug: "antigravityWall", host: H.accountFallback, min: 2 },
  { id: 117, slug: "proseWallGate", host: H.auth, min: 2 },
  // #211 成功路径保留计划封禁：auth.ts 的 clearAccountError（import＋钩子两处）
  { id: 211, slug: "keepPlannedBlackout", host: H.auth, min: 2 },
  // #61④ 取证 warn：base.ts 的 import 与 hook（上游恢复调用之后）
  { id: 61, slug: "maxTokens400Forensics", host: H.base, min: 2 },
  // #118 修订（#212）：protect 链的三处 DB 读（开关／模式／规则设置）在快照下改答快照——
  // piiSanitizer.ts（import＋开关＋模式）／piiSettings.ts（import＋守卫）；快照随 job 传：worker／writer 各 import＋调用
  { id: 118, slug: "piiSnapshot", host: H.piiSanitizer, min: 3 },
  { id: 118, slug: "piiSnapshot", host: H.piiSettings, min: 2 },
  { id: 118, slug: "piiSnapshotJob", host: H.artifactWorker, min: 2 },
  { id: 118, slug: "piiSnapshotJob", host: H.artifactWriter, min: 2 },
  // #212 分家逐出（随 rotation 成为在册宿主补登记）：入口＋行帽计数＋rotate 内逐出三处
  { id: 212, slug: "callLogArtifactRetention", host: H.rotation, min: 3 },
  // #219 callLogFullKeys（GitLab #338）：key 级全量收集——env 名单解析进四个上游链路：
  // 捕获帽（logTruncation/requestLogger/attemptLogging/chatCore）、工件帽（artifacts）、
  // 保留豁免（rotation/boundedQueries）、native 闭包登记
  { id: 219, slug: "callLogFullKeys", host: H.artifacts, min: 3 },
  { id: 219, slug: "callLogFullKeys", host: H.rotation, min: 6 },
  { id: 219, slug: "callLogFullKeys", host: H.bounded, min: 5 },
  { id: 217, slug: "messagesHeadKeep", host: H.truncation, min: 3 },
  { id: 219, slug: "callLogFullKeys", host: H.truncation, min: 7 },
  { id: 219, slug: "callLogFullKeys", host: H.reqLogger, min: 15 },
  { id: 219, slug: "callLogFullKeys", host: H.attemptLog, min: 4 },
  { id: 219, slug: "callLogFullKeys", host: H.chatCore, min: 2 },
  { id: 219, slug: "callLogFullKeys", host: "../../scripts/ci/native-worker-v8-layout.mjs" },
  // 二开#430 keyScopeDialGate（GitLab #440）：拨前 key allowlist 闸五触点——
  // gate 块（gates）＋combo.ts deps 接线（同 slug 异宿主）＋skip 词表＋枚举＋全 blocked 403 出口
  { id: 430, slug: "keyScopeDialGate", host: H.gates },
  { id: 430, slug: "keyScopeDialGate", host: H.comboSvc },
  { id: 430, slug: "keyScopeSkipReason", host: H.decisionTrace },
  { id: 430, slug: "keyScopeExcludeReason", host: H.pinRecovery },
  { id: 430, slug: "keyScopeAllBlockedExit", host: H.loop },
  // 二开#431 keyScopeSkipAggregation（GitLab #440）：blocked_by_key_policy 按跳计
  // （谓词定义一处；状态过滤与 format 标签在同名文件内 plain 注记不另立触点）
  { id: 431, slug: "keyScopeSkipAggregation", host: H.errAgg },
  // 二开#432 keyScopeCooldownRemap（GitLab #440）：全 blocked＋冷却跳→429 remap——
  // remap 条件（skipCool）＋chat 终端调用行（loop）＋RR 三触点（状态记录/可用闸/终端）
  { id: 432, slug: "keyScopeCooldownRemap", host: H.skipCool },
  { id: 432, slug: "keyScopeCooldownRemap", host: H.loop },
  { id: 432, slug: "keyScopeCooldownRemap", host: H.rr, min: 3 },
  // 二开#433 accountQuotaLock（GitLab #440）：GLM 配额墙整号锁——写入行（accountFallback
  // 两处：常量+写入块合并按 import+判定两触点计）＋quotaTextCooldowns 家族表
  { id: 433, slug: "accountQuotaLock", host: H.accFallback, min: 2 },
  { id: 433, slug: "accountQuotaLock", host: H.quotaText },
  // 二开#433 accountQuotaLockGuard（GitLab #440 追加段）：整号锁两道保险——帽常量
  // 与武装闸（缺声明/超帽→退按模型锁＋warn），账号墙永不级联
  { id: 433, slug: "accountQuotaLockGuard", host: H.accFallback, min: 2 },
  // 二开#434 probeModalitySplit（GitLab #440）：探针模态分流——route 读模态入参
  // 一处、validation 透传两处、openaiFormat 分流与 probes import 三处
  { id: 434, slug: "probeModalitySplit", host: H.probeRoute },
  { id: 434, slug: "probeModalitySplit", host: H.validation, min: 2 },
  { id: 434, slug: "probeModalitySplit", host: H.openaiFmt, min: 3 },
  // route.ts 随 #434 成为在册宿主后补登记的存量触点（#98 非结论探针不缓存，nnd 旧笔）
  { id: 98, slug: "inconclusiveNotCached", host: H.probeRoute },
  // 二开#435 capExhaustionNaming（GitLab #440）：能力硬滤 400 文案按实际缺失
  // 能力分流（音频/视频/PDF/文件/结构化输出各报各的），硬滤行为零改动
  { id: 435, slug: "capExhaustionNaming", host: H.comboStructure },
  // #236 tooManyImagesSplitHint 随本宿主入册正名（nnd72 批误写 fork-module；
  // #221 同款先例——宿主当时未在册 §14 未扫到，入册即现形，按 §14 改 fork-hook）
  { id: 236, slug: "tooManyImagesSplitHint", host: H.comboStructure },
  // 二开#436 unknownModelHint（GitLab #449）：内置通道接住裸名的凭据 401 改未知
  // 模型名提示——宿主 chat.ts 调用面替换点一处，模块本体 fork 自有（§16）
  { id: 436, slug: "unknownModelHint", host: H.chat },
];

/** [宿主, 调用行正则, 期望次数] —— 必须恰好：多＝双投（nnd.48 合并病），少＝断线。
 *  只钉 fork 自己的符号：上游增减它自己的调用点不该让这里变红。 */
const EXACTLY: ReadonlyArray<[host: string, pattern: RegExp, expected: number]> = [
  [H.def, /applyZaiGlm53ClaudeDefaults\(/g, 1],
  [H.def, /alignClaudeBodyStreamFlag\(/g, 1],
  // #220：断点注入只在 transformRequest 调一次（多＝双投会重复标块，少＝断线静默不注入）
  [H.def, /injectCacheBreakpoints\(/g, 1],
  // 第 4 实参必须是上游那个 const（单一事实源）——锚到调用的右括号，换成本地副本即 0
  [
    H.def,
    /applyZaiGlm53ClaudeDefaults\((?:[^()]|\([^()]*\))*?ZAI_GLM_53_EFFORT_MODEL_PATTERN\s*\)/g,
    1,
  ],
  [H.glm, /dispatchGlmRequest\(/g, 1],
  [H.glm, /isGlmClaudePassthroughBody\(/g, 1],
  [H.glm, /resolveGlmEffortTierTransport\(/g, 1],
  // glmNeedsReadinessVerdict row retired: absorbed upstream in v3.8.56 (content-type-scoped verdict in glm.ts; #208)
  [H.glm, /glmFallbackWireMatchesBody\(/g, 1],
  [H.glm, /warnGlmVariantLeakOnce\(/g, 1],
  // 1 处定义＋壳里 1 处调用：有人绕过前缀剥离壳直接调裸表即红
  [H.glm, /parseGlmEffortTierBare\(/g, 2],
  [H.loop, /parkForBlockedPool\(/g, 1],
  [H.loop, /createPoolBlockageGate\(/g, 1],
  [H.poolExit, /tryLastResortDispatch\(\{/g, 1],
  [H.poolExit, /gate\.parkFor\(/g, 1],
  [H.artifacts, /buildMessagesTailArtifactForSizeLimit\(/g, 1],
  [H.artifacts, /resolveCallLogArtifactMaxBytesOverride\(\)/g, 1],
  [H.auth, /forkProseWallIsAuthoritative\(/g, 1],
  [H.accountFallback, /proseWallHintBypassesCap\(/g, 1],
  [H.base, /warnUnparsedMaxTokensRejection\(/g, 1],
  // #118 修订：worker 只在 job 带快照时进快照上下文；writer 定义处＋pump 里 1 处解析
  [H.artifactWorker, /runWithPiiRuntimeSnapshot\(request\.pii,/g, 1],
  [H.artifactWorker, /protectArtifactBodiesInPlace\(request\.artifact\)/g, 2],
  [H.artifactWriter, /resolvePiiRuntimeSnapshot\(\)/g, 2],
  // 父线程没开库就不发快照（解析不得成为父线程的首次 DB 访问）
  [H.artifactWriter, /getExistingDbInstance\(\)/g, 1],
];

/** [宿主, 不得出现的正则, 原因] —— 回潮与接错文件。 */
const MUST_NOT: ReadonlyArray<[host: string, pattern: RegExp, why: string]> = [
  [H.accountFallback, /proseResetHintBypassesMaxCooldownMs/, "#117④ 内联函数不得回潮"],
  [
    H.accountFallback,
    /forkProseWallIsAuthoritative/,
    "带闸形态只接 auth.ts——antigravity 路径接上它会多出两道闸",
  ],
  [H.auth, /proseWallHintBypassesCap/, "无闸形态只接 accountFallback.ts"],
  [H.base, /maxTokensClamped/, "#54 内联块的私有旗标不得回潮"],
  [
    H.base,
    /\b(?:recordLearnedMaxTokensCap|parseMaxTokensCeiling)\(/,
    "#54 内联块不得回潮：只许上游恢复路径解析/记录天花板",
  ],
];

/** [导出名, 定义它的模块, 唯一允许的生产调用点] —— 多出第三个调用点＝一处没评审过的接线。 */
const ONE_CALL_SITES: ReadonlyArray<[name: string, definingFile: string, onlyCaller: string]> = [
  ["forkProseWallIsAuthoritative", H.proseTrust, "src/sse/services/auth.ts"],
  ["proseWallHintBypassesCap", H.proseTrust, "open-sse/services/accountFallback.ts"],
  ["warnUnparsedMaxTokensRejection", H.forensics, "open-sse/executors/base.ts"],
  // #118 修订：快照上下文只许 artifact worker 进；piiSanitizer.ts／piiSettings.ts 只读取
  ["runWithPiiRuntimeSnapshot", H.piiSnapshot, "src/lib/usage/callLogArtifactWorker.ts"],
];

/** `dir` 下的全部 TypeScript 源文件（递归；只读文本扫描用）。 */
function* tsFilesUnder(dir: URL): Generator<URL> {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const url = new URL(`${entry.name}${entry.isDirectory() ? "/" : ""}`, dir);
    if (entry.isDirectory()) yield* tsFilesUnder(url);
    else if (/\.tsx?$/.test(entry.name) && !/\.d\.ts$/.test(entry.name)) yield url;
  }
}

/** [宿主, 形状正则, 说明] —— 必须恰好出现 1 次：钩子的实参名写错（X5 开发中真踩过 `extra,`）、
 *  或把关键实参换掉，光数调用名抓不到。 */
const SHAPES: ReadonlyArray<[host: string, pattern: RegExp, what: string]> = [
  [
    H.glm,
    /response = await dispatchGlmRequest\(\{\s*url,\s*fetchOpts: \{[^}]*\},\s*stream: input\.stream,[^}]*?dispatch: \(dispatchUrl, dispatchOpts\) =>\s*this\.dispatchRequest\(dispatchUrl, dispatchOpts, input\.credentials\),\s*\}\);/,
    "GLM 派发钩子：流式臂原样（stream: input.stream）、两臂都走带守卫的 dispatchRequest",
  ],
  [
    H.loop,
    /parkForBlockedPool\(\{\s*state,\s*deps,\s*attempt: extra,\s*gate: poolGate,\s*redispatch: \(\) => dispatchWithCooldownRetry\(\{ state, deps, extra \}\),\s*\}\)/,
    "受阻池钩子：闸门与重派回调的实参名",
  ],
  [
    H.artifacts,
    /buildMessagesTailArtifactForSizeLimit\(artifact, \{\s*omitOversizedPipeline,\s*preserveErrorForSizeLimit,[\s\S]*?maxBytes: \(\) => resolveArtifactStorageMaxBytes\(artifact\),\s*\}\)/,
    "尾部保留：注入上游的两个模块私有助手＋#217 fit-check 的阶梯真实上限（#219 起经 full 键预算解析；不复制、不循环导入）",
  ],
  [
    H.def,
    /withDefaults = alignClaudeBodyStreamFlag\(withDefaults, requestFormat, targetFormat, stream\);/,
    "claude 体 stream 印记：四个实参",
  ],
  [
    H.auth,
    /exactCooldownIsUpstreamReset:\s*exactCooldownMs === upstreamCooldownMs &&\s*\(upstreamResetDateIsAuthoritative\([^()]*\) \|\|\s*hasClaudeScopedReset \|\|\s*forkProseWallIsAuthoritative\(fallbackResult, reason\)\),/,
    "#117④ 模型锁调用点：上游谓词在前、fork 项在后",
  ],
  [
    H.accountFallback,
    /exactCooldownIsUpstreamReset:\s*upstreamResetDateIsAuthoritative\([^()]*\) \|\|\s*proseWallHintBypassesCap\(fallback\.quotaResetHintMs\),/,
    "#117④ antigravity 路径：上游谓词在前、fork 项在后",
  ],
  [
    H.base,
    /if \(!maxTokensCeilingRecovered\) \{\s*await warnUnparsedMaxTokensRejection\(\{[^}]*\}\);\s*\}/,
    "#61④ 取证 hook：受上游恢复旗标约束",
  ],
  [
    H.auth,
    /rateLimitedUntil: keepPlannedBlackout\?\.rateLimitedUntil \?\? null,/,
    "#211 成功路径保留计划封禁：clearAccountError 的 rateLimitedUntil 行不得回退成裸 null",
  ],
];

/** 新 fork 模块：文件、文件头、宿主 import 三件套。 */
const FORK_MODULES: ReadonlyArray<{
  file: string;
  header: RegExp;
  host: string;
  importLine: RegExp;
}> = [
  {
    file: H.tail,
    header: /fork-module\(#91 messagesTail\)/,
    host: H.artifacts,
    importLine:
      /import \{\s*buildMessagesTailArtifactForSizeLimit,\s*resolveCallLogArtifactMaxBytesOverride,\s*\} from "\.\/callLogTailMessages\.ts";/,
  },
  {
    file: H.poolExit,
    header: /fork-module\(#89 poolParkExit\)/,
    host: H.loop,
    importLine: /import \{ parkForBlockedPool \} from "\.\/poolBlockageExit\.ts";/,
  },
  {
    file: H.claudeDoor,
    header: /fork-module\(#37 claudeDoor\)/,
    host: H.glm,
    importLine:
      /import \{\s*glmFallbackWireMatchesBody,\s*isGlmClaudePassthroughBody,\s*resolveGlmEffortTierTransport,\s*warnGlmVariantLeakOnce,\s*\} from "\.\/glm\/claudeDoor\.ts";/,
  },
  {
    file: H.boundedDispatch,
    header: /fork-module\(#39 glmBoundedDispatch\)/,
    host: H.glm,
    importLine: /import \{ dispatchGlmRequest \} from "\.\/glm\/boundedDispatch\.ts";/,
  },
  {
    file: H.bodyStream,
    header: /fork-module\(#80 claudeBodyStream\)/,
    host: H.def,
    importLine: /import \{ alignClaudeBodyStreamFlag \} from "\.\/default\/claudeBodyStream\.ts";/,
  },
  {
    file: H.claudeDefaults,
    header: /fork-module\(#193 claudeVariantDefaults\)/,
    host: H.def,
    importLine:
      /import \{ applyZaiGlm53ClaudeDefaults \} from "\.\/default\/zaiGlm53ClaudeDefaults\.ts";/,
  },
  {
    file: H.proseTrust,
    header: /fork-module\(#117 proseResetTrust\)/,
    host: H.accountFallback,
    importLine: /import \{ proseWallHintBypassesCap \} from "\.\/proseResetTrust\.ts";/,
  },
  {
    file: H.proseTrust,
    header: /fork-module\(#117 proseResetTrust\)/,
    host: H.auth,
    importLine:
      /import \{ forkProseWallIsAuthoritative \} from "@omniroute\/open-sse\/services\/proseResetTrust\.ts";/,
  },
  {
    file: H.forensics,
    header: /fork-module\(#61 maxTokens400Forensics\)/,
    host: H.base,
    importLine: /import \{ warnUnparsedMaxTokensRejection \} from "\.\/maxTokens400Forensics\.ts";/,
  },
  {
    file: H.plannedBlackoutPreserve,
    header: /fork-module\(#211 keepPlannedBlackout\)/,
    host: H.auth,
    importLine:
      /import \{ keepPlannedBlackout as keepPlannedBlackoutFields \} from "@\/lib\/usage\/plannedBlackoutPreserve";/,
  },
  // #118 修订（#212）：快照模块由 worker（宿主入口）与两处上游读点、writer（类型）导入
  {
    file: H.piiSnapshot,
    header: /fork-module\(#118 piiRuntimeSnapshot\)/,
    host: H.artifactWorker,
    importLine:
      /import \{ runWithPiiRuntimeSnapshot, type PiiRuntimeSnapshot \} from "\.\.\/pii\/piiRuntimeSnapshot\.ts";/,
  },
  {
    file: H.piiSnapshot,
    header: /fork-module\(#118 piiRuntimeSnapshot\)/,
    host: H.piiSanitizer,
    importLine: /import \{ getPiiRuntimeSnapshot \} from "@\/lib\/pii\/piiRuntimeSnapshot";/,
  },
  {
    file: H.piiSnapshot,
    header: /fork-module\(#118 piiRuntimeSnapshot\)/,
    host: H.piiSettings,
    importLine: /import \{ getPiiRuntimeSnapshot \} from "@\/lib\/pii\/piiRuntimeSnapshot";/,
  },
  {
    file: H.piiSnapshot,
    header: /fork-module\(#118 piiRuntimeSnapshot\)/,
    host: H.artifactWriter,
    importLine: /import type \{ PiiRuntimeSnapshot \} from "\.\.\/pii\/piiRuntimeSnapshot";/,
  },
  // #219 callLogFullKeys（GitLab #338）：名单模块被多条链路导入，这里钉工件写路径的入口
  {
    file: H.fullKeys,
    header: /fork-module\(#219 callLogFullKeys\)/,
    host: H.artifacts,
    importLine:
      /import \{\s*CALL_LOG_FULL_ARTIFACT_MAX_BYTES,\s*isCallLogFullKeyName,?\s*\} from "\.\/callLogFullKeys\.ts";/,
  },
  // #220 cacheBreakpointInject（GitLab #340）：天翼云 Chat 门显式缓存断点注入模块，宿主＝default.ts
  {
    file: "../../open-sse/executors/default/cacheBreakpointInject.ts",
    header: /fork-module\(#220 cacheBreakpointInject\)/,
    host: H.def,
    importLine:
      /import \{\s*assertNoCacheBreakpointInjectOnCustomJson,\s*injectCacheBreakpoints,\s*\} from "\.\/default\/cacheBreakpointInject\.ts";/,
  },
  // 二开#436 unknownModelHint（GitLab #449）：未知模型名提示模块，宿主＝chat.ts
  {
    file: H.unknownHint,
    header: /fork-module\(#436 unknownModelHint\)/,
    host: H.chat,
    importLine:
      /import \{\s*maybeUnknownModelHintResponse,?\s*\} from "\.\.\/services\/unknownModelHint\.ts";/,
  },
];

describe("fork-hooks §14 清单：在册触点仍在宿主、写法合规、无未登记触点", () => {
  const count = (src: string, id: number, slug: string): number =>
    (src.match(new RegExp(`fork-(?:hook|module)\\(#${id} ${slug}\\)`, "g")) ?? []).length;

  test("三张表非空（表被清空则下面全部恒绿）", () => {
    assert.ok(FORK_HOOKS.length >= 23, `FORK_HOOKS 只剩 ${FORK_HOOKS.length} 行`);
    assert.ok(EXACTLY.length >= 19, `EXACTLY 只剩 ${EXACTLY.length} 行`);
    assert.ok(FORK_MODULES.length >= 9, `FORK_MODULES 只剩 ${FORK_MODULES.length} 行`);
    assert.ok(SHAPES.length >= 7, `SHAPES 只剩 ${SHAPES.length} 行`);
    assert.ok(MUST_NOT.length >= 5, `MUST_NOT 只剩 ${MUST_NOT.length} 行`);
    assert.ok(ONE_CALL_SITES.length >= 3, `ONE_CALL_SITES 只剩 ${ONE_CALL_SITES.length} 行`);
  });

  test("每个在册触点在其宿主里至少出现声明的次数（0＝被上游合并解掉）", () => {
    for (const { id, slug, host, min = 1 } of FORK_HOOKS) {
      const n = count(read(host), id, slug);
      assert.ok(n >= min, `${host}: fork-hook(#${id} ${slug}) 期望 ≥${min} 次、实际 ${n} 次`);
    }
  });

  test("上游宿主里的标记写法全部合规，且都已登记", () => {
    for (const host of new Set(FORK_HOOKS.map((h) => h.host))) {
      const src = read(host);
      // 旧写法 fork-hook(123) / fork-hook(#260) / fork-hook(#1 a · #2 b) 一律红：id 必须是 155 补丁号且带 slug
      for (const m of src.matchAll(/fork-(?:hook|module)\(([^)]*)\)/g)) {
        assert.match(
          `fork-hook(${m[1]})`,
          /^fork-hook\(#\d{1,3} [a-z][A-Za-z0-9]{0,23}\)$/,
          `${host}: 不合规标记 fork-…(${m[1]})`
        );
      }
      for (const m of src.matchAll(FORK_HOOK_RE)) {
        const listed = FORK_HOOKS.some(
          (h) => h.id === Number(m[1]) && h.slug === m[2] && h.host === host
        );
        assert.ok(listed, `${host}: fork-hook(#${m[1]} ${m[2]}) 未登记（新触点先进 FORK_HOOKS）`);
      }
      assert.doesNotMatch(
        src,
        FORK_MODULE_RE,
        `${host}: 上游文件里不该出现 fork-module 文件头标记`
      );
    }
  });

  test("fork 模块内部不写 fork-hook；文件头标记与 FORK_MODULES 一一对应", () => {
    for (const { file, header } of FORK_MODULES) {
      const src = read(file);
      assert.doesNotMatch(src, /fork-hook\(/, `${file}: 模块内部不写 fork-hook（约定见本节头注）`);
      const heads = [...src.matchAll(FORK_MODULE_RE)];
      assert.equal(heads.length, 1, `${file}: fork-module 文件头应恰好一个`);
      assert.match(src, header, `${file}: fork-module 文件头与登记不符`);
    }
  });

  test("FORK_HOOKS 里没有重复登记的 (宿主, slug)", () => {
    const seen = new Set<string>();
    for (const { id, slug, host } of FORK_HOOKS) {
      const key = `${host}::${slug}`;
      assert.ok(!seen.has(key), `${key} 重复登记（#${id}）`);
      seen.add(key);
    }
  });
});

describe("fork-hooks §15 恰好一次＋形状：易双投/易断线的调用行", () => {
  test("调用行出现次数＝声明次数", () => {
    for (const [host, pattern, expected] of EXACTLY) {
      const n = (read(host).match(pattern) ?? []).length;
      assert.equal(n, expected, `${host}: /${pattern.source}/ 期望 ${expected} 次、实际 ${n} 次`);
    }
  });

  test("关键钩子的形状各恰好一次", () => {
    for (const [host, pattern, what] of SHAPES) {
      const n = (read(host).match(pattern) ?? []).length;
      assert.equal(n, 1, `${host}: ${what} —— 期望 1 次、实际 ${n} 次`);
    }
  });

  test("不得回潮、不得接错文件", () => {
    for (const [host, pattern, why] of MUST_NOT) {
      assert.doesNotMatch(read(host), pattern, `${host}: ${why}`);
    }
    // 取证 hook 必须在上游 max_tokens 恢复调用之后（上游已动作就不再取证）。
    const base = read(H.base);
    const recoveryAt = base.search(/applyMaxTokensRecovery\s*\(/);
    const hookAt = base.indexOf("await warnUnparsedMaxTokensRejection(");
    assert.ok(
      recoveryAt > 0 && hookAt > recoveryAt,
      "executors/base.ts: 取证 hook 必须在上游恢复调用之后"
    );
  });

  test("单导出的 fork 模块在全树各恰好一个生产调用点", () => {
    for (const [name, definingFile, onlyCaller] of ONE_CALL_SITES) {
      const seen: string[] = [];
      for (const [rel, prefix] of [
        ["../../src/", "src/"],
        ["../../open-sse/", "open-sse/"],
      ] as const) {
        const rootUrl = new URL(rel, import.meta.url);
        for (const file of tsFilesUnder(rootUrl)) {
          if (file.href.endsWith(`/${definingFile.split("/").pop()}`)) continue;
          // 调用＝名字后紧跟 "("；import 行与类型引用不计。
          if (new RegExp(`\\b${name}\\(`).test(readFileSync(file, "utf8"))) {
            seen.push(prefix + file.href.slice(rootUrl.href.length));
          }
        }
      }
      assert.deepEqual(seen.sort(), [onlyCaller], `${name} 的生产调用点必须恰好是 ${onlyCaller}`);
    }
  });
});

describe("fork-hooks §16 新 fork 模块：文件在、文件头在、宿主 import 在", () => {
  test("模块三件套", () => {
    for (const { file, header, host, importLine } of FORK_MODULES) {
      assert.match(read(file), header, `${file}: fork-module 文件头缺失`);
      assert.match(read(host), importLine, `${host}: 缺 ${file} 的 import 行`);
    }
  });
});
