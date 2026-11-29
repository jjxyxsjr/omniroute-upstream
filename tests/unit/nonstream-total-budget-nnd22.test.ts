/**
 * nnd.22 ① (#53) — the non-stream total budget must cover the fetch layer's inner
 * two-segment worst case (pooled 45s + fresh-aligned stream budget + 5s slack), so the
 * outer deadline never kills a direct response-start window the inner layer still allows.
 *
 * Moved verbatim from tests/unit/maxtokens-clamp-nnd22.test.ts when that file was
 * retired in nnd.52 (its other six cases tested learnedMaxTokensCaps leaf functions,
 * which upstream's learned-max-tokens-caps.test.ts owns since PR #18407). This was the
 * only coverage of resolveNonStreamTotalBudgetMs, so it must not disappear with it.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveNonStreamTotalBudgetMs } from "../../open-sse/utils/directResponseStartTimeout.ts";

test("nnd.22 ① non-stream total budget covers the inner two-segment worst case", () => {
  // 生产形态：45s 池段 + 120s 流预算上限 + 5s 裕量 = 170s。
  assert.equal(resolveNonStreamTotalBudgetMs(45_000, 120_000), 170_000);
  // 流预算小于池段时：fresh=池段，总=2×池段+5s。
  assert.equal(resolveNonStreamTotalBudgetMs(45_000, 30_000), 95_000);
  // 禁用（<=0）跟随关闭。
  assert.equal(resolveNonStreamTotalBudgetMs(0, 120_000), 0);
  assert.equal(resolveNonStreamTotalBudgetMs(-1, 120_000), -1);
  // 流预算非法 → 退回 pooled+pooled+5s（不放大到无界）。
  assert.equal(resolveNonStreamTotalBudgetMs(45_000, Number.NaN), 95_000);
});
