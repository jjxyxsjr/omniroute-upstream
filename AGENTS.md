# OmniRoute 生产运维指南（nnd fork）

> 生产 fork（cheaper-inference/OmniRoute）；上游贡献规范见上游 release 分支 `AGENTS.md`。本文件只放开工该知道的事实，流程/清单在 skill。

## 一仓两制

主仓 `/home/nnd/omniroute-src`＝上游展厅（只读，**二开绝不在主仓工作区**）；二开车间＝`worktrees/<房间>`；运维后院＝`ops-gateways/`（台账/skills/脚本/配置正源）。会话开工目录 `~/dev/omniroute`。**cwd 铁律：跨仓 git 一律显式 `git -C <绝对路径>`**。拓扑/真身/车间规矩见 `omniroute-wiki` skill `references/repo-topology.md`。

## 生产线

- 生产 VPS 172.16.90.229，容器 `omniroute`（端口 20128）。现役以 `docker ps` 为准——现役 **nnd.63**，回滚锚 nnd.62。
- 切换脚本现行 `ops-gateways/omniroute/scripts/nnd63-switch.sh`；容器参数 `--memory=16g --memory-swap=16g --memory-reservation=6g`（末项护页面缓存，#321）。
- **容器由 systemd 单元 `omniroute.service` 托管**：重启＝`sudo systemctl restart omniroute.service`，别用 `docker stop/rm/run/restart` 动网关容器；换镜像＝改 `/etc/omniroute/image.env` 的 `IMAGE=` 行再 restart；单元正源 `ops-gateways/omniroute/config/systemd/`。
- 发版镜像 `omniroute:vX.Y.Z-nnd.N`（229 构建）。台账＝155（补丁）/060（生产操作，每笔必记），正源在 `ops-gateways/omniroute/docs/`；上游化状态＝GitLab `ai/code-gateways` issues（`gw:omniroute` 标签）。
- 版本类事实改动后必跑 `gw-release.py facts-check`。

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

上游把根 AGENTS.md 当 agent 指令文件扫描；下面两行是门禁锚点，原样保留。

- **Combo routing** (`open-sse/services/combo.ts`): the public strategies are `ROUTING_STRATEGY_VALUES` in `src/shared/constants/routingStrategies.ts` (`quota-share` is internal).
- Auto-Combo (scoring factors, strategy table) — `docs/routing/AUTO-COMBO.md`
