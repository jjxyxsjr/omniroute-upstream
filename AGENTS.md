# OmniRoute 生产运维指南（nnd fork）

> 本仓是 cheaper-inference/OmniRoute 的生产 fork。上游代码贡献规范见上游各 release 分支自带的 `AGENTS.md`（展厅里 `git show release/v<版本>:AGENTS.md`）。
> 本文件只放每次开工都该知道的事实；流程、清单、可复用步骤一律在 skill 里。

## 一仓两制：仓库拓扑与分区

| 位置                                                              | 远端                                                                   | 用途                                                                                                      |
| ----------------------------------------------------------------- | ---------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| 主仓 `/home/nnd/omniroute-src`                                    | `origin`＝github.com/cheaper-inference/OmniRoute（无 `upstream` 远端） | 上游展厅：只读参照、diff 基线，停在最近一次刷新到的上游 release（刷新时点的快照，上游分支此后会继续前进） |
| `worktrees/<房间>`                                                | `fork`（GitHub fork，备份用）                                          | 二开车间：一任务一 worktree 一分支，nnd 补丁改码只在这里                                                  |
| `ops-gateways/`（`/home/nnd/ops-gateways`，独立目录、不在主仓内） | git.nndrobot.com:ai/code-gateways.git                                  | 运维后院：台账/skills/脚本/配置正源（独立 git 仓；cron 直接跑仓内程序）                                   |

会话开工目录 `~/dev/omniroute`（指针房间：`upstream`（→主仓展厅，目录名；git 远端里刻意没有叫 upstream 的远端）／`worktrees`／`ops`／`prod-env`（含密钥，仅导航）／`build`／`prod-data`），总工作区地图 `~/dev/AGENTS.md`。

真身位置（2026-12-08 家目录正名完成，#290）：源码 `/home/nnd/omniroute-src`、生产数据 `/home/nnd/omniroute-data`、钥匙 `/home/nnd/omniroute-env`、运维仓 `/home/nnd/ops-gateways`、发版台 `/home/nnd/omniroute-build`。

- **绝不在主仓工作区做二开提交。** 上游出新 release 后刷新展厅：`git checkout --no-track -b release/vX.Y.Z origin/release/vX.Y.Z`（勿设 origin 跟踪，防误推上游），本文件随身带走。
- **cwd 铁律**：跨仓 git 一律显式 `git -C <绝对路径>`——会话站在指针房间里，裸 `git` 操作的是房间自己的小仓，既不是主仓也不是运维仓。
- **本文件是唯一权威地图**：改动＝主仓提交后同步到二开车间（车间只看见自己 worktree 里的快照）。**活跃车间**＝当前在干活的 fork 车间：生产血脉车间 `git merge <主仓提交>`，其余用主仓版覆盖后提交；`fork-worktree new` 新建的车间自动带入；上游 PR 脚手架车间保持上游自己的 agent guide，不覆盖。建/查/拆车间走 `omniroute-dev`。

## 生产线

- 生产 VPS 172.16.90.229，容器 `omniroute`，端口 20128。现役版本以 `docker ps` 实测为准——现役 **nnd.63**，回滚锚 nnd.62。
- 切换脚本现行 `ops-gateways/omniroute/scripts/nnd63-switch.sh`（由上一版派生，只改新旧 tag 与日志名，门禁逻辑不动）；容器参数 `--memory=16g --memory-swap=16g --memory-reservation=6g`（最后一项护住网关的页面缓存，#321）。
- **容器由 systemd 单元 `omniroute.service` 托管**（2026-12-12 起，#298 A0）：前台 `docker run --rm`＋`Restart=always`——容器被删／崩溃后几秒内自动重拉并向企微测试群发通知。单元正源 `ops-gateways/omniroute/config/systemd/`（单元＋`image.env`，装在 `/etc/systemd/system/` 与 `/etc/omniroute/`）。现役镜像记在 `/etc/omniroute/image.env` 的 `IMAGE=` 行。**重启＝`sudo systemctl restart omniroute.service`，别再用 `docker stop/rm/run/restart` 动网关容器**（会和单元的重拉抢）；换镜像＝改 image.env 的 IMAGE 行再 restart，改容器参数＝改单元正源。
- 发版镜像 `omniroute:vX.Y.Z-nnd.N`：tag 前缀＝上游基线版本，229 本地构建。
- 台账：补丁内容 `ops-gateways/omniroute/docs/155-source-fork-patches.md`，生产操作 `ops-gateways/omniroute/docs/060-production.md`（每笔必记）；上游化状态正源＝GitLab `ai/code-gateways` issues（`gw:omniroute` 标签）。
- 版本类事实（现役版/现役镜像/回滚锚/切换脚本/上线提交号）改动后必跑 `omniroute-dev` 的 `gw-release.py facts-check`。

## Skill 体系

四个项目 skill 按需触发：`omniroute-wiki`（项目地图与文档体系，新会话先读）、`omniroute-dev`（发版/补丁/上游合并）、`omniroute-ops`（体检/变更/流量/配额）、`omniroute-contrib`（上游 PR/issue）。用户级另有 `zcode-config-doctor`（ZCode 配置诊断，替代官方 zcode-guide 全家）与 `zcode-session-guide`（会话编排与定时）。
正源 `ops-gateways/omniroute/skills/`（→房间级 `~/dev/omniroute/.zcode/skills/`），运维仓 post-commit hook 自动同步——只改正源，别改副本（副本下次同步即被覆盖）；两个用户级 skill 不在运维仓，各机各一份。

## 硬纪律

1. **写操作先报批**：改生产配置/重启/发版 → 报操作员（nnd）批准
2. **上游无错公理**：URL 正确前提下上游永远无错，一切差值是我们的缺陷
3. **发版必过四象限**：工具/视觉/思考/非流式 × claude/openai 八格全绿才准切生产
4. **测试 key 用完必删**，不留禁用态同前缀 key
5. **构建后清缓存**：`docker builder prune --all -f`（普通 `-f` 清不掉 cache mount 盲区）
6. **重启窗口**：工作时段 08:00-19:00 禁止；例行自动重启=每日 BJ 07:15，发版切换默认晚间安静窗（非晚间须报操作员批准）；构建、旁路试跑、批量清盘等吃资源的步骤一律放晚上
7. **所有操作记台账**：源码改动→155，生产操作→060，踩坑经验→skill
8. **配合上游、在上游之上发展**：不额外单开平行功能——一直空转的旋钮、与上游重复的自有实现一律退役；上游的家规（如文件大小基线）照着守；通用改动优先回贡献上游（PR）
9. **查数据走契约 CLI**：用量/成本/流量/key/配额/对话一律用 `omniroute-ops` 的契约 CLI（`--help`/`--schema` 自描述）；手搓 SQL 只做 CLI 覆盖不到的兜底，且必须先查 schema
10. **历史归 Git**：废弃的代码/文档/脚本直接删，不留"已废弃"注释和编年史；"为什么这么做"写进 commit 或 ADR，不进常驻文档

## 上游 docs-sync 门禁锚点

上游把根 AGENTS.md 当 agent 指令文件扫描：`scripts/check/check-docs-counts-sync.mjs`（不得出现策略数/供应商数/迁移数等派生计数）与 `tests/unit/routing-strategy-docs-sync-15159.test.ts`（DOC-01：必须指向策略注册表、不得列策略清单）。本文件是 fork 运维指南，不承载上游贡献者内容；下面两行是门禁锚点，改本文件时原样保留，合并上游后重跑这两个门禁。

- **Combo routing** (`open-sse/services/combo.ts`): the public strategies are `ROUTING_STRATEGY_VALUES` in `src/shared/constants/routingStrategies.ts` (`quota-share` is internal).
- Auto-Combo (scoring factors, strategy table) — `docs/routing/AUTO-COMBO.md`
