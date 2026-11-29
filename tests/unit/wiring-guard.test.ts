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

// ── 3. lastResortDispatch → comboAttemptLoop.ts（#213，:61 import；exit A :702 / exit B :848）
test("wiring: lastResortDispatch import + both exits in comboAttemptLoop", () => {
  const src = read("../../open-sse/services/combo/comboAttemptLoop.ts");
  assert.match(
    src,
    /import \{ tryLastResortDispatch \} from "\.\/lastResortDispatch\.ts";/,
    "lastResortDispatch import 消失——A/B 两出口全哑"
  );
  assert.match(
    src,
    /await tryLastResortDispatch\(\{\s*state,\s*deps,\s*exit: "A",/,
    "last-resort 出口 A（终态错误前）接线行消失"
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
  assert.match(
    src,
    /const gateDecision = await poolGate\.parkFor\(earliestLockReadyAtMs\);/,
    "parkFor 薄调用行消失——有界挂起机制与调用方断线（260⑱ 并桩拆桩回归）"
  );
  assert.match(
    src,
    /errorResponseWithComboDiagnostics\(\s*resolveBlockedPoolStatus\(\),/,
    "受阻池诚实 429/503 出口（ALL_TARGETS_SKIPPED）未走 resolveBlockedPoolStatus"
  );
  assert.match(
    src,
    /const blockedPoolStatus = resolveBlockedPoolStatus\(\s*process\.env,\s*skippedRateLimitedUntil\s*\);/,
    "终局 #161 融合参（瞬态429/硬墙503＋显式 env 覆盖）未走 resolveBlockedPoolStatus 单源——env 双读回流"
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
    /const upstreamStream =\s*stream \|\| isClaudeCodeCompatible \|\| providerRequiresStreaming \|\|\s*forceUpstreamStreaming;/,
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

// ── 14. proseResetTrust → accountFallback.ts + src/sse/services/auth.ts（nnd.52，#117④）
// 散文墙信任（nnd.42b ④ 的 fork 裁定，nnd.48 加闸）从两处内联项搬进 fork 模块；上游文件里
// 只剩"上游谓词在前 + 一行 fork 项"。任一项消失＝对应路径的散文墙回到 30 分钟 cap
// （2026-11-06 实证：ark 月墙 30 分钟重撞循环）。
test("wiring: proseResetTrust — one OR term beside upstream's predicate at each of the two call sites", () => {
  const authSrc = read("../../src/sse/services/auth.ts");
  assert.match(
    authSrc,
    /import \{ forkProseWallIsAuthoritative \} from "@omniroute\/open-sse\/services\/proseResetTrust\.ts";/,
    "proseResetTrust import 消失——模型锁调用点的散文墙项（#117④）断线"
  );
  assert.match(
    authSrc,
    /exactCooldownIsUpstreamReset:\s*exactCooldownMs === upstreamCooldownMs &&\s*\(upstreamResetDateIsAuthoritative\([^()]*\) \|\|\s*hasClaudeScopedReset \|\|\s*forkProseWallIsAuthoritative\(fallbackResult, reason\)\),/,
    "模型锁调用点的 fork 第三项消失，或上游谓词/顺序被改（上游在前）"
  );
  const af = read("../../open-sse/services/accountFallback.ts");
  assert.match(
    af,
    /import \{ proseWallHintBypassesCap \} from "\.\/proseResetTrust\.ts";/,
    "proseResetTrust import 消失——antigravity 路径的散文墙项（#117④）断线"
  );
  assert.match(
    af,
    /exactCooldownIsUpstreamReset:\s*upstreamResetDateIsAuthoritative\([^()]*\) \|\|\s*proseWallHintBypassesCap\(fallback\.quotaResetHintMs\),/,
    "antigravity 路径的 fork 项消失，或上游谓词/顺序被改（上游在前）"
  );
  // 裁定只住 fork 模块：上游文件里不得回潮内联函数，两种形态也不得接错文件
  // （antigravity 路径本来就没有闸；带闸形态只属于模型锁调用点）。
  assert.doesNotMatch(
    af,
    /proseResetHintBypassesMaxCooldownMs/,
    "accountFallback.ts 不得回潮 #117④ 内联函数"
  );
  assert.doesNotMatch(
    af,
    /forkProseWallIsAuthoritative/,
    "带闸形态只接 auth.ts——antigravity 路径接上它会改变行为（多出两道闸）"
  );
  assert.doesNotMatch(authSrc, /proseWallHintBypassesCap/, "无闸形态只接 accountFallback.ts");
});

/** `dir` 下的全部 TypeScript 源文件（递归；只读文本扫描用）。 */
function* tsFilesUnder(dir: URL): Generator<URL> {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const url = new URL(`${entry.name}${entry.isDirectory() ? "/" : ""}`, dir);
    if (entry.isDirectory()) yield* tsFilesUnder(url);
    else if (/\.tsx?$/.test(entry.name) && !/\.d\.ts$/.test(entry.name)) yield url;
  }
}

test("wiring: proseResetTrust — each export has exactly one production call site", () => {
  // 一个新的调用点＝一处没有评审过的接线；两个导出都只该在登记的那一处被调用。
  const expected: Record<string, string> = {
    forkProseWallIsAuthoritative: "src/sse/services/auth.ts",
    proseWallHintBypassesCap: "open-sse/services/accountFallback.ts",
  };
  const seen: Record<string, string[]> = {
    forkProseWallIsAuthoritative: [],
    proseWallHintBypassesCap: [],
  };
  for (const [rel, prefix] of [
    ["../../src/", "src/"],
    ["../../open-sse/", "open-sse/"],
  ] as const) {
    const rootUrl = new URL(rel, import.meta.url);
    for (const file of tsFilesUnder(rootUrl)) {
      if (file.href.endsWith("/proseResetTrust.ts")) continue;
      const src = readFileSync(file, "utf8");
      for (const name of Object.keys(expected)) {
        // 调用＝名字后紧跟 "("；import 行与类型引用不计。
        if (new RegExp(`\\b${name}\\(`).test(src)) {
          seen[name].push(prefix + file.href.slice(rootUrl.href.length));
        }
      }
    }
  }
  for (const [name, hosts] of Object.entries(seen)) {
    assert.deepEqual(
      [...hosts].sort(),
      [expected[name]],
      `${name} 的生产调用点必须恰好是 ${expected[name]}`
    );
  }
});

// ── 15. maxTokens400Forensics → open-sse/executors/base.ts（nnd.52，#61④；import 与 hook 各一处）
// #54 内联钳制重试块退役后，唯一上游没有的能力是"提到 max_tokens 但解析不出天花板"的取证
// warn（9-11 压制的教训）。锚的是上游 applyMaxTokensRecovery 调用之后的那一处 hook；同时锚
// "内联块不回潮"——base.ts 里只许上游恢复路径解析/记录天花板。
test("wiring: warnUnparsedMaxTokensRejection import + single hook after upstream max_tokens recovery in executors/base", () => {
  const src = read("../../open-sse/executors/base.ts");
  assert.match(
    src,
    /import \{ warnUnparsedMaxTokensRejection \} from "\.\/maxTokens400Forensics\.ts";(?: \/\/ fork-hook\(#61 maxTokens400Forensics\))?/,
    "maxTokens400Forensics import 消失——max_tokens 解析失败重新变哑（9-11 形态）"
  );
  assert.match(
    src,
    /if \(!maxTokensCeilingRecovered\) \{\s*await warnUnparsedMaxTokensRejection\(\{[^}]*\}\);\s*\}/,
    "取证 hook 调用行消失，或不再受上游恢复旗标约束"
  );
  const recoveryAt = src.search(/applyMaxTokensRecovery\s*\(/); // 不依赖上游的局部变量名
  const hookAt = src.indexOf("await warnUnparsedMaxTokensRejection(");
  assert.ok(recoveryAt > 0 && hookAt > recoveryAt, "hook 必须在上游恢复调用之后");
  assert.doesNotMatch(src, /maxTokensClamped/, "#54 内联块的私有旗标不得回潮");
  assert.doesNotMatch(
    src,
    /\b(?:recordLearnedMaxTokensCap|parseMaxTokensCeiling)\(/,
    "#54 内联块不得回潮：base.ts 里只许上游恢复路径解析/记录天花板"
  );
  assert.equal(
    (src.match(/\bwarnUnparsedMaxTokensRejection\(/g) ?? []).length,
    1,
    "取证 hook 只许一处调用"
  );
});

test("wiring: maxTokens400Forensics — its one export has exactly one production call site", () => {
  const name = "warnUnparsedMaxTokensRejection";
  const seen: string[] = [];
  for (const [rel, prefix] of [
    ["../../src/", "src/"],
    ["../../open-sse/", "open-sse/"],
  ] as const) {
    const rootUrl = new URL(rel, import.meta.url);
    for (const file of tsFilesUnder(rootUrl)) {
      if (file.href.endsWith("/maxTokens400Forensics.ts")) continue;
      if (new RegExp(`\\b${name}\\(`).test(readFileSync(file, "utf8"))) {
        seen.push(prefix + file.href.slice(rootUrl.href.length));
      }
    }
  }
  assert.deepEqual(seen.sort(), ["open-sse/executors/base.ts"]);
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
