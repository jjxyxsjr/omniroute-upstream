# OmniRoute 生产运维指南（nnd fork）

> 本仓是 cheaper-inference/OmniRoute（原 diegosouzapw/OmniRoute，2026-10-28 实测易主、旧地址重定向）的生产 fork（编号至 nnd.55=#210 GLM 重置卡回满放墙锁＋#224 重启回放防倒退（iid 277 重开；155 §五十六），2026-12-03 21:29 上线；上一版 nnd.54=#209 配额系策略 prompt-cache affinity 限定模型内（兜底席不再被前缀哈希提到第一；iid 262/274；上游 PR #21914 在飞；155 §五十四），2026-12-02 22:25 上线；再前一版 nnd.53=usage 记账修复（流式 Claude 客户端保留全量 prompt；iid 265；上游 PR #21862 在飞）＋ floorfix，2026-12-01 20:10 上线；nnd.52=降侵入度手术批（迁移 9214–9216 退役、#117④ 搬迁、#54 恢复路径退役、四件抽离为 fork 自有模块、fork-hook 标记约定＋仓内守卫；零功能，155 §五十三），2026-11-30 21:17 上线；上一版 nnd.51=上游同步批（+1826 提交/3121 文件）＋补丁 011a 退役（DR-002，配置行 `outputLimitAdvisory=true` 承担）＋Dockerfile 整取上游（Wolfi 基底），2026-11-29 19:34 上线；补丁 #1-#210 在册，批次分节见 155 §四十六～§五十六；nnd.2 镜像曾构建但从未上线——生产 nnd.1→nnd.3；#95-#101=51 合并重放丢失族+观测保真，见 155 §二十三；51 合并批收编/重放清单见 155 §十九；#90 错峰生产禁用——GLM 七账号窗同步是操作员故意设计）。
> 上游的代码贡献规范见 `UPSTREAM-GUIDE.md`（拉上游更新时参考）。

## 仓库拓扑（本仓实际结构）

| 仓库              | 远端                                   | 用途                                                                                                         |
| ----------------- | -------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| 主仓（本目录）    | github.com/cheaper-inference/OmniRoute | 上游基线（只读；原 diegosouzapw 旧地址仍重定向）                                                             |
| `deploy/`         | git.nndrobot.com:ai/code-gateways.git  | **运维正源**（单一仓，2026-10-30 改名自 ai/OmniRoute）：docs/skills/scripts/backups 全在 `omniroute/` 子目录 |
| ~~GitLab src 仓~~ | ~~ai/OmniRoute-src.git~~               | **已删除**（2026-10-30）：issue 已迁 code-gateways；6 个独有旧分支以 `archive/744/` 前缀保 GitHub fork       |

## 一仓两制：会话开工先认清自己在哪个区（ZCode 必读）

**ZCode 会话开工目录＝`~/dev/omniroute`**（多项目总工作区 `~/dev` 的 omniroute 房间，兄弟房间＝higress/unla）：`cd ~/dev/omniroute` 再开 ZCode——指针有 `showroom`/`rooms`/`ops`/`prod-env`（含密钥，仅导航）/`build`/`prod-data` + 本地图的符号链接（正源仍在本文件，零漂移）；总工作区地图＝`~/dev/AGENTS.md`（跨项目索引+通则）。老入口 `/home/nnd/OmniRoute` 仍可用（＝展厅本体）。

主仓一个目录承载两个身份，别在错的区干活：

- **上游展厅**＝主仓工作区（`/home/nnd/OmniRoute`，永远停最新上游基线，当前 `release/v3.8.55`）：只读参照——看上游源码、当 diff 基线；**绝不在主仓工作区做二开提交**。上游出新 release 后 `git checkout --no-track -b release/vX.Y.Z origin/release/vX.Y.Z` 刷新展厅并随身带 AGENTS.md（勿设 origin 跟踪，防误推上游）。
- **二开车间**＝`rooms/<房间>`（根目录可见，一任务一 worktree 一分支）：所有 nnd 补丁改码只在这里；推 `fork`（GitHub）备份；PR 脚本（`pr-scaffold.py`/`pr-screen.py`，契约 CLI；老 `.sh` wrapper 按 iid 266 逐个退役，`pr-screen.sh` 2026-12-01 已删）必须在 worktree 内跑。
- **运维后院**＝`deploy/`（独立 git 仓）：台账/skills/脚本全在这里。

**地图同步规矩**：AGENTS.md 规矩变更＝主仓成文提交后，须覆盖同步到活跃 nnd 车间分支——车间会话只看见自己房间的 AGENTS.md 快照（ZCode 实测：工作区 AGENTS.md 按请求热生效，改完下一请求即达）。**版本类事实（现役版/回滚锚/切换脚本/上线提交号）改完必跑 `python3 deploy/omniroute/skills/omniroute-dev/scripts/gw-release.py facts-check`**——它拿 docker ps／盘上脚本／git 现测当正源，逐处比对本文件与技能副本，drifted 即红（12-03 夜 nnd.55 上线后地图停 nnd.54 的教训；发版收尾五件套首件）。建车间用 `deploy/omniroute/skills/omniroute-dev/scripts/fork-worktree.py new <名>`（契约 CLI：new/ls/rm/plan，`--help`/`--schema` 自描述；老 `.sh` wrapper 已按 iid 266 于 2026-12-01 全部退役（五个：pr-screen/pr-scaffold/fork-worktree/fork-manifest/upstream-impact）；自动带入主仓权威版、默认基线取最新 nnd 批次分支），`ls`/`rm` 管查与拆。

**cwd 铁律**：跨仓 git 一律显式 `git -C /home/nnd/OmniRoute`（或先 cd 进目标 worktree）——裸 `git` 在 deploy 子仓里会误当主仓操作、在主仓跑会拿错分支，实战已踩坑多次。各 worktree 内的 AGENTS.md 是分支快照，以主仓这份为权威。

## 生产线

- 生产 VPS：172.16.90.229（容器 `omniroute`，端口 20128；**当前版本以 `docker ps` 实测为准**——2026-12-03 21:29 起 **nnd.55**（#210 GLM 重置卡回满放墙锁＋#224 回放防倒退，155 §五十六；上游 v3.8.55 基线 @ddb7708d73），回滚锚 nnd.54；切换锚库 db_backups/anchors/storage-20261203-nnd55-switch-hot.sqlite；**全局 `promptCacheAffinityEnabled=true`（12-02 22:26 回开；A 止血期 08:23–22:26 为 false）**；**容器参数正典＝`--memory=16g --memory-swap=16g`，切换一律走带门禁的、按版派生的切换脚本（现行 `deploy/omniroute/scripts/nnd55-switch.sh`——由上一版脚本派生，只改新旧 tag 与日志名，门禁逻辑不动）**（nnd.49 切换时曾照抄旧容器的 32g，见 060 2026-11-24 00:45 勘正条））
- 发版镜像：`omniroute:v3.8.55-nnd.N`（229 本地构建；⚠️ tag 前缀随上游基线版本走——nnd.31/32 曾沿用旧模板打成 v3.8.50-nnd.N 后重打，大合并后构建命令的 tag 前缀必须同步改；上游大版本合并后需 `--build-arg OMNIROUTE_BUILD_MEMORY_MB=14336`，默认 6G 堆会 OOM）
- 补丁台账：`deploy/docs/155-source-fork-patches.md`（内容账；**上游化状态正源=GitLab `ai/code-gateways` issues**（`gw:omniroute` 标签），标题 `[二开#N]`，见 omniroute-contrib skill）
- 生产台账：`deploy/docs/060-production.md`（每笔操作必记）
- 上游合并 SOP：`deploy/skills/omniroute-dev/upstream-merge-sop.md`（**大版本合并必读**，nnd.31 实战定型；51 预案研究档已删、git 历史可查）

## Skill 体系（5 个）

| Skill               | 触发词                                |
| ------------------- | ------------------------------------- |
| `omniroute-dev`     | 发版/上线/补丁/测上游/直连对比        |
| `omniroute-ops`     | 查日志/改配置/内存/很慢/配额/MCP      |
| `omniroute-wiki`    | 项目/文档/用量/协作                   |
| `omniroute-contrib` | 提PR/提issue/上游贡献/PR候选/上游反馈 |
| `zcode-tools`       | ZCode/cron/插件                       |

正源在 `deploy/omniroute/skills/`（四件套→房间级 `~/dev/omniroute/.zcode/skills/`）与 `deploy/shared/skills/`（跨网关通用→用户级 `~/.zcode/skills/`），post-commit hook 自动同步；`.agents/` 不再放技能（2026-12-03 起单轨 `.zcode`）。

## 硬纪律

1. **写操作先报批**：改生产配置/重启/发版 → 报操作员（nnd）批准
2. **上游无错公理**：URL 正确前提下上游永远无错，一切差值是我们的缺陷
3. **发版必过四象限**：工具/视觉/思考/非流式 × claude/openai 八格全绿才准切生产
4. **测试 key 用完必删**；不留禁用态同前缀 key
5. **构建后清缓存**：`docker builder prune --all -f`（cache mount 盲区曾积 108G；普通 -f 清不掉）
6. **重启窗口**：工作时段 08:00-19:00 禁止；例行自动重启=每日 BJ 07:15，发版切换默认晚间安静窗（非晚间须报操作员批准）；发版的构建、旁路试跑、批量清盘等吃资源的步骤一律放晚上做（操作员 2026-11-30）
7. **所有操作记台账**：源码改动→155，生产操作→060，踩坑经验→skill
8. **配合上游、在上游之上发展**：尽量配合上游，在其基础上做高一级的发展，最好做成可回贡献上游（PR）的发展；不额外单开平行功能——一直空转的旋钮、与上游重复的自有实现一律退役，上游的家规（如文件大小基线）照着守（操作员 2026-11-30）

## 拉上游更新

```bash
git fetch origin            # ⚠️ 远端名是 origin（无 upstream 远端）
# 小版本：git merge origin/release/vX.Y.Z，AGENTS.md 冲突 → `git checkout --ours AGENTS.md`
# 大版本（>5000 文件）：必读 deploy/skills/omniroute-dev/upstream-merge-sop.md，勿逐块手工解
```

## 详细文档

- 运维手册：`deploy/docs/060-production.md`
- 补丁清单：`deploy/docs/155-source-fork-patches.md`
- 上游代码规范：`UPSTREAM-GUIDE.md`

## 二开审计工具

- **全量清单**：`python3 deploy/skills/omniroute-dev/scripts/fork-manifest.py summary` — 所有改动文件 × 哪些补丁碰的（⚠️ 51 大合并后全量模式基线口径失真——会把上游合并计入改动面且逐文件模式在大规模下不可用，以 155 台账为准）
- **单文件审计**：`python3 deploy/skills/omniroute-dev/scripts/fork-manifest.py file <file>` — 该文件被哪些补丁改过 + 与上游的完整 diff
- **上游影响检查**：`python3 deploy/skills/omniroute-dev/scripts/upstream-impact.py` — 拉上游前跑，看会不会打到我们改过的文件（冲突预警；⚠️ 须显式传参指定新上游区间——NEW 默认值 origin/release/v3.8.51 是已并入基线，裸跑输出纯噪音）

## 上游 docs-sync 门禁锚点（fork 侧同步义务）

上游把根 AGENTS.md 当贡献者参考文档，多个 docs-sync 门禁（`scripts/check/check-docs-counts-sync.mjs`、`tests/unit/routing-strategy-docs-sync-15159.test.ts`）在本文件锚定代码实测数字。本文件是 fork 运维指南，不承载上游贡献者内容，但锚点行必须保留且与代码同步（上游无错公理）——**每次合并上游/数字变动后随迁移计数一起更新**（nnd.48 起；数字正源=代码/`docs/reference/PROVIDER_REFERENCE.md`，本段只做镜像）：

- **OmniRoute** — unified AI proxy/router. One endpoint, hundreds of LLM providers, auto-fallback.
- **Combo routing** (`open-sse/services/combo.ts`): the public strategies are `ROUTING_STRATEGY_VALUES` in `src/shared/constants/routingStrategies.ts` (`quota-share` is internal).
- Auto-Combo (scoring factors, strategy table) — `docs/routing/AUTO-COMBO.md`

锚点契约（2026-11-29 勘正，nnd.51 研究实测）：上面三行须与上游 AGENTS.md 对应行**逐字同源**——上游自 2026-11-13「phase 2」起，agent 指令文件一律**不带派生计数、不列策略清单，只指向注册表**（`tests/unit/routing-strategy-docs-sync-15159.test.ts` 的 DOC-01 逐字断言这三行；nnd.49 起 fork 沿用旧式"count: npm run facts"写法，该测试在 fork 上一直是 1 红）。每次合并上游后对照上游同三行。
