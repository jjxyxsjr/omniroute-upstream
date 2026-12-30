// fork-module(#436 unknownModelHint) — 写错模型名落进未配置凭据的内置目录通道
// （如 g4f-pollinations 这类 passthroughModels 条目接住裸名）时，原答案
// 401「No active credentials for provider: …」对成员是无指路噪音。本模块把
// 「非 combo＋纯缺凭据＋内置目录条目＋零配置连接＋无节点遮蔽」的组合改答
// 404 model_not_found「未知模型名 '<model>'；可用：…」——组合清单＝运行时
// combos（二开新增组合自动出现），直连名＝getCombinedModelAliases 键集（解析
// 器自身词表）。已配置过的 provider 凭据缺失（真·运维状态）与 combo 落道的
// 404 fallback 语义不动。触点宿主 src/sse/handlers/chat.ts（同号 fork-hook 在册），
// wiring-guard FORK_MODULES/FORK_HOOKS 双表登记（GitLab #449）。

import { errorResponse } from "@omniroute/open-sse/utils/error.ts";
import { HTTP_STATUS } from "@omniroute/open-sse/config/constants.ts";
import { getRegistryEntry } from "@omniroute/open-sse/config/providerRegistry.ts";
import { getCombos } from "@/lib/db/combos";
import { getProviderConnectionsCount } from "@/lib/db/providers";
import { getCombinedModelAliases } from "./model";

/** 每组清单最多列出的名字数（超帽截断带「等 N 个」，防止报错刷屏）。 */
const HINT_CAP = 8;

/** 门与取数的可注入面（测试换桩；缺省走运行时真源）。 */
export type UnknownModelHintDeps = {
  getRegistryEntry: (id: string) => { id?: unknown; alias?: unknown } | null | undefined;
  listComboNames: () => Promise<string[]>;
  listDirectModelNames: () => Promise<string[]>;
  countConfiguredConnections: (provider: string) => number;
};

const defaultDeps: UnknownModelHintDeps = {
  getRegistryEntry,
  listComboNames: async () =>
    (await getCombos())
      .map((c) =>
        typeof (c as Record<string, unknown>)?.name === "string"
          ? ((c as Record<string, unknown>).name as string)
          : ""
      )
      .filter(Boolean),
  listDirectModelNames: async () => Object.keys(await getCombinedModelAliases()),
  countConfiguredConnections: (provider: string) => getProviderConnectionsCount({ provider }),
};

/** 清单截断装配：去空去重、前 cap 个「、」连接，超帽缀「等 N 个」；空组返回 null。 */
function capList(names: unknown, cap: number): string | null {
  if (!Array.isArray(names)) return null;
  const clean = [
    ...new Set(names.filter((n): n is string => typeof n === "string" && n.trim().length > 0)),
  ];
  if (clean.length === 0) return null;
  const shown = clean.slice(0, cap).join("、");
  return clean.length > cap ? `${shown}（等 ${clean.length} 个）` : shown;
}

/**
 * 未知模型名提示文案（纯函数）：区分「二开组合」与「上游直连」两组可用名。
 * 两组全空时明说暂无可用名，不留空句子。
 */
export function formatUnknownModelHint(
  model: string,
  provider: string,
  comboNames: unknown,
  directNames: unknown,
  cap: number = HINT_CAP
): string {
  const combos = capList(comboNames, cap);
  const direct = capList(directNames, cap);
  const segments: string[] = [];
  if (combos) segments.push(`可用组合（二开）：${combos}`);
  if (direct) segments.push(`可用上游直连：${direct}`);
  const tail = segments.length > 0 ? `。${segments.join("；")}` : "。当前实例暂无可用组合或直连名";
  return `未知模型名 '${model}'（命中未配置凭据的内置通道 '${provider}'）${tail}`;
}

export type UnknownModelHintInput = {
  provider: string | null | undefined;
  model: string | null | undefined;
  credentials: Record<string, unknown> | null | undefined;
  isCombo: boolean;
  shadowedNode?: unknown;
};

/**
 * 命中→404 未知模型名提示；不命中→null（调用面回落原 handleNoCredentials 文案）。
 *
 * 门（五条全过才抢，任一不过即让路）：
 * ① 非 combo（combo 落道的 404 是 fallback 信号，语义不能动）；
 * ② 凭据是「纯缺」——无任何状态旗标（限速/过期/封锁/连接在册/模型不可用）；
 * ③ provider 是内置目录条目（REGISTRY 命中）；
 * ④ 该 provider 零配置连接（配置过的内置通道凭据缺失是运维事实，原 401 才诚实）；
 * ⑤ 无节点前缀遮蔽（#11943 的 shadowHint 场景不抢）。
 */
export async function maybeUnknownModelHintResponse(
  input: UnknownModelHintInput,
  deps: UnknownModelHintDeps = defaultDeps
): Promise<Response | null> {
  if (input.isCombo) return null;
  if (input.shadowedNode) return null;
  const provider = typeof input.provider === "string" ? input.provider.trim() : "";
  const model = typeof input.model === "string" ? input.model.trim() : "";
  if (!provider || !model) return null;
  const credentials = (input.credentials ?? {}) as Record<string, unknown>;
  const flagged = [
    "modelUnavailable",
    "allRateLimited",
    "allExpired",
    "blockedByKeyPolicy",
    "blockedCount",
    "connectionId",
  ].some((key) => Boolean(credentials[key]));
  if (flagged) return null;
  if (!deps.getRegistryEntry(provider)) return null;
  if (deps.countConfiguredConnections(provider) > 0) return null;
  const [comboNames, directNames] = await Promise.all([
    deps.listComboNames(),
    deps.listDirectModelNames(),
  ]);
  return errorResponse(
    HTTP_STATUS.NOT_FOUND,
    formatUnknownModelHint(model, provider, comboNames, directNames),
    { code: "model_not_found" }
  );
}
