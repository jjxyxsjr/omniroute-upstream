/**
 * poolBlockageGate.ts — nnd.30 受阻池自适应闸门（161 设计件 A+B/C）。
 *
 * 背景（两场事故，2026-09-21）：combo 全部目标被"短暂"阻碍（模型冷却 /
 * 连接限流暂停 / 并发帽 / 配额窗尾）时，主河道 0.2s 秒拒 503
 * ALL_TARGETS_SKIPPED——无 Retry-After、无排队、service_unavailable 语义
 * 诱导客户端立刻硬重试 → 幸存席位持续饱和 → 错误自我放大（胡健荣钉扎
 * 25 连发；GLM 七账号同步撞墙后九用户 140 笔）。
 *
 * 契约：席位受阻是网关内部状态，客户端最多感知"慢"，不感知错误风暴。
 * 本模块只回答一个问题：**现在全池最早恢复时刻在等待帽之内吗？**
 *   - 在 → 请求有界挂起，到点唤醒重走派发（"redispatch"）
 *   - 不在 / 帽关闭 / 队列满 / 客户端断开 → 交给调用方走诚实错误出口
 *     （429 + Retry-After，见 comboAttemptLoop 的零尝试受阻分支）
 *
 * iid 260 ⑱ 并桩（双实现合一）：comboAttemptLoop 的 .53 融合内联块只保留
 * 请求态部分（零尝试门槛、earliest 锁扫描、决策映射），有界等待机制全部
 * 归宿本模块——per-request gate 在 dispatchWithCooldownRetry 顶部创建，
 * 决策映射契约：redispatch → 重走派发；abort → 499；engaged 下的 timeout →
 * lastResort exit A 先行、再落诚实 429（exit A 失败体不外露）；**未启用
 * （opt-in 未设）下的 timeout → 调用方原样落穿到 .53 融合终局路径**——
 * 这是生产默认零行为变化的锚。
 *
 * env 语义（260⑱ 翻转，与 .53 内联版逐形态一致）：OMNIROUTE_POOL_WAIT_CAP_MS
 * 是 opt-in 总闸——未设/空串/非数（NaN）＝禁用（静默，无 warn）；设了有限数
 * ＝启用（0/负数＝"启用但永不 park"，秒禁形态，镜像内联 past-cap 恒真）。
 * 约束：单请求只消费自己的等待预算（不做循环重挂——重挂由 combo 的
 * setTry 循环重入驱动，每次重入重新评估）；挂起不占任何席位信号量；
 * 每 combo 挂起数有上限（默认 64，防洪峰变停车场）；全程感知客户端
 * abort（→ "abort"，499 账本语义由调用方落）。
 */

type GateLog = {
  info?: (tag: string, msg: string, extra?: unknown) => void;
  warn?: (tag: string, msg: string, extra?: unknown) => void;
} | null;

export const DEFAULT_POOL_PARK_MAX = 64;
/** Poll slice ceiling: wake at least this often so concurrency-cap releases
 * (no wall-clock readyAt) are picked up without event wiring. */
const PARK_POLL_SLICE_MS = 1_000;

/**
 * Opt-in wait cap (iid 260 ⑱). Parse mirrors the .53-fused inline form
 * verbatim: unset/empty → null; `Number(raw)` finite → that value with NO
 * range check (0/negative stay as-is — the gate treats capMs <= 0 as "never
 * park", which is exactly the inline's always-true past-cap comparison);
 * NaN → null. Disabled is SILENT (the inline never warned) — no fallback
 * default: the old "unset = 10s park" default is retired; park is opt-in.
 */
export function resolvePoolWaitCapMs(
  env: Record<string, string | undefined> = process.env
): number | null {
  const raw = env.OMNIROUTE_POOL_WAIT_CAP_MS;
  if (raw == null || raw === "") return null;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : null;
}

export function resolvePoolParkMax(
  env: Record<string, string | undefined> = process.env
): number {
  const raw = env.OMNIROUTE_POOL_PARK_MAX;
  if (raw == null || raw.trim() === "") return DEFAULT_POOL_PARK_MAX;
  const parsed = Number(raw);
  if (Number.isFinite(parsed) && parsed >= 0) return Math.floor(parsed);
  return DEFAULT_POOL_PARK_MAX;
}

/**
 * Terminal status for the blocked-pool exit: 429 (default, rate-limit
 * semantics that engage client SDK backoff) or 503 (hot rollback anchor).
 *
 * `transientLockUntil` (iid 260 ⑱, #161 fusion sink): the combo terminal's
 * three-way, moved here so the loop no longer reads the env var itself (the
 * old form read OMNIROUTE_BLOCKED_POOL_STATUS twice — once for presence,
 * once inside this resolver). Semantics preserved exactly:
 *   - anchor set to "503" (any case/whitespace) → 503 (operator override)
 *   - anchor set to anything else non-empty → 429 (operator override)
 *   - anchor unset/empty + no fusion arg (=== undefined, the plain call) →
 *     legacy 429 default
 *   - anchor unset/empty + fusion: transient wall → 429, hard wall → 503
 */
export function resolveBlockedPoolStatus(
  env: Record<string, string | undefined> = process.env,
  transientLockUntil?: string | null
): 429 | 503 {
  const raw = (env.OMNIROUTE_BLOCKED_POOL_STATUS || "").trim().toLowerCase();
  if (raw === "503") return 503;
  if (raw !== "" || transientLockUntil === undefined) return 429;
  return transientLockUntil ? 429 : 503;
}

export type PoolGateDecision = "redispatch" | "timeout" | "abort";

/** Per-combo parked-request registry (bounded queue). */
const parkedPerCombo = new Map<string, number>();

export function resetPoolGateStateForTests(): void {
  parkedPerCombo.clear();
}

export function parkedCountForCombo(comboName: string): number {
  return parkedPerCombo.get(comboName) ?? 0;
}

function sleepAbortable(ms: number, signal?: AbortSignal | null): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve(false);
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve(true);
    }, Math.max(0, ms));
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Per-request gate. `parkFor` may be called multiple times across combo
 * setTry re-entries (each re-entry re-evaluates); the wait budget is shared
 * across those calls so total park time stays under the cap.
 *
 * ⚠️ 语义更正（iid 260 R1 评审）：实现与上行注释不符——本 gate 是
 * per-invocation 的（redispatch 是递归新调用 → 预算每轮重置为满 capMs，无跨轮
 * 总上限；旧 .53 waiter 有共享预算＋maxAttempts 双界）。当前生产三旋钮未设＝
 * disabled，差异不可达；若将来显式设 OMNIROUTE_POOL_WAIT_CAP_MS，须先过
 * 四象限并在此实现真跨轮共享预算。
 *
 * 分支注记（iid 260 R4 评审）：本分支（feat/antipattern-cleanup）的
 * comboAttemptLoop 尚未接线本 gate——生产路径仍是 :655-671 的内联 past-cap
 * 块；接线形态见 feat/pool-gate-consolidation（8111b17274），该分支合并后
 * 本注自动消解。
 */
export function createPoolBlockageGate(args: {
  comboName: string;
  log?: GateLog;
  signal?: AbortSignal | null;
  env?: Record<string, string | undefined>;
  /** Test seam (iid 260 ⑰): injectable clock. Default = Date.now. A fake clock
   * must be advanced by the injected wait (below) or the poll loop spins. */
  now?: () => number;
  /** Test seam (iid 260 ⑰): injectable abortable wait. Default = the real
   * setTimeout-based sleepAbortable; resolves `true` on natural wake, `false`
   * on client abort. Omitted args keep byte-identical production behavior. */
  wait?: (ms: number, signal?: AbortSignal | null) => Promise<boolean>;
}): {
  parkFor: (earliestReadyAtMs: number | null) => Promise<PoolGateDecision>;
  /** True if at least one park happened (for logging/observability). */
  parkedOnce: () => boolean;
  /** iid 260 ⑱: true iff the operator opted in (OMNIROUTE_POOL_WAIT_CAP_MS
   * holds a finite number, 0/negative included). When false, parkFor returns
   * "timeout" immediately without parking, and the CALLER must fall through
   * to the pre-existing terminal paths (never the honest 429) — that is what
   * keeps the production default (no env set) byte-identical. */
  engaged: boolean;
} {
  const capMs = resolvePoolWaitCapMs(args.env);
  const parkMax = resolvePoolParkMax(args.env);
  const comboName = args.comboName;
  const log = args.log ?? null;
  const signal = args.signal ?? null;
  const nowMs = args.now ?? Date.now;
  const wait = args.wait ?? sleepAbortable;
  let budgetLeftMs = capMs ?? 0;
  let parked = false;

  const releaseSlot = () => {
    const cur = parkedPerCombo.get(comboName) ?? 0;
    if (cur <= 1) parkedPerCombo.delete(comboName);
    else parkedPerCombo.set(comboName, cur - 1);
  };

  const parkFor = async (earliestReadyAtMs: number | null): Promise<PoolGateDecision> => {
    if (capMs == null || capMs <= 0) return "timeout";
    if (earliestReadyAtMs == null || !Number.isFinite(earliestReadyAtMs)) return "timeout";
    const remaining = earliestReadyAtMs - nowMs();
    if (remaining > budgetLeftMs) return "timeout";
    const cur = parkedPerCombo.get(comboName) ?? 0;
    if (cur >= parkMax) {
      log?.warn?.(
        "COMBO",
        `Pool gate park queue full for ${comboName} (${cur}/${parkMax}) — falling to error exit`
      );
      return "timeout";
    }
    parkedPerCombo.set(comboName, cur + 1);
    parked = true;
    try {
      log?.info?.(
        "COMBO",
        `Pool gate parking request for ${comboName} — earliest seat ready in ${(
          Math.max(0, remaining) / 1000
        ).toFixed(1)}s (budget ${(budgetLeftMs / 1000).toFixed(1)}s)`
      );
      // Poll slices: wake early for abort + pick up cap-slot releases whose
      // readyAt is unknown (the skip site reports a 1s poll signal).
      while (true) {
        const left = earliestReadyAtMs - nowMs();
        if (left <= 0) break;
        const slice = Math.min(left, PARK_POLL_SLICE_MS, budgetLeftMs);
        if (slice <= 0) break;
        const sliceStart = nowMs();
        const woke = await wait(slice, signal);
        budgetLeftMs = Math.max(0, budgetLeftMs - (nowMs() - sliceStart));
        if (!woke) return "abort";
        if (earliestReadyAtMs - nowMs() <= 0) break;
        if (budgetLeftMs <= 0) break;
      }
      const ready = earliestReadyAtMs - nowMs() <= 0;
      if (!ready && budgetLeftMs <= 0) return "timeout";
      log?.info?.("COMBO", `Pool gate woke for ${comboName} — redispatching`);
      return "redispatch";
    } finally {
      releaseSlot();
    }
  };

  return { parkFor, parkedOnce: () => parked, engaged: capMs != null };
}
