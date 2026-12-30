# OmniRoute 生产运维指南（nnd fork）

> 本文件常驻 AI 上下文，只放"放在哪里都有用"的内容（操作员判据）；怎么干某件事的指南一律在 skill，去处随段注明。

## 一仓两制

主仓 `/home/nnd/omniroute-src`＝上游展厅（只读）、二开在 `worktrees/`、运维正源在 `ops-gateways/`、会话开工目录 `~/dev/omniroute`——**跨仓 git 一律显式 `git -C <绝对路径>`**；拓扑/真身/车间规矩/生产线细则全文见 `omniroute-map` skill `references/repo-topology.md`。

## 生产线

- 生产 VPS 172.16.90.229，容器 `omniroute`，端口 20128。现役版本以 `docker ps` 实测为准——现役 **nnd.73**（＝白名单 403 三笔（#430 拨前 key allowlist gate＋#431 终错聚合按跳计＋#432 全 blocked＋冷却→429+Retry-After）＋#433 GLM 配额烧尽整号锁（quota_exhausted 改 provider×连接 账户级锁）＋#434 凭据健康探针模态分流＋#435 能力硬滤 400 文案按实际缺失能力分流，2026-12-30 12:22 白天窗上线 READY 48s·操作员「12 点搞」＋「可以，到时候直接切」；随车 env OMNIROUTE_GLM53_FLASH_CACHE_MARKERS=1（#238 常态·#424 note 55530 定谳）＋OMNIROUTE_CALL_LOG_FULL_RETENTION_DAYS=0＝app 线全量 I/O 工件永久层＋UPSTREAM_RESET_LOCKOUT_GUARD_ENABLED=true，env 断言正源十键在册（六笔零新 env）；#240 粘性在产（nnd.71 起，无临时开关），回滚锚 nnd.72）。
- 切换走 `gw-release release`（12-30 发版流水线化：一条命令从预检到归档，`--dry-run` 预演、`--yes` 才实弹；签收记录 `ops-gateways/omniroute/config/releases/nndNN.json` 为正源——per-version 切换脚本已退役）。

## Skill 体系

- `omniroute-map`：项目地图与知识库入口，新会话先读
- `omniroute-config`：供应商与网关配置（连接/key/名册/价目/配额）
- `omniroute-ask`：查数/调查取证/成本用量（契约 CLI 的家）
- `omniroute-check`：体检/巡检/守卫/备份
- `omniroute-cast`：企微播报全族
- `omniroute-dev`：发版/补丁/上游合并/上游 PR
- 用户级 `zcode-config-doctor`：ZCode 配置诊断（替代官方 zcode-guide 全家）
- 用户级 `zcode-session-guide`：会话编排与定时
- 技能正源 `ops-gateways/omniroute/skills/`，post-commit hook 自动同步房间级——只改正源别改副本（同步链全文：omniroute-map `references/doc-governance.md`）

## 硬纪律

1. **写操作先报批**：改生产配置/重启/发版 → 报操作员（nnd）批准
2. **上游无错公理**：URL 正确前提下上游永远无错，一切差值是我们的缺陷
3. **发版必过四象限**：工具/视觉/思考/非流式 × claude/openai 八格全绿才准切生产
4. **测试 key 用完必删**，不留禁用态同前缀 key
5. **构建后清缓存**：`docker builder prune --all -f`（普通 `-f` 清不掉 cache mount 盲区）
6. **重启窗口**：工作时段 08:00-19:00 禁止；例行自动重启=每日 BJ 07:15，发版切换默认晚间安静窗（非晚间须报操作员批准）；构建、旁路试跑、批量清盘等吃资源的步骤一律放晚上
7. **操作留痕＝commit＋issue**：账不手写——补丁账问 patch-ledger、生产操作账问 ops-log（两 CLI live 查询；060/155 冻结本在 docs/archive/）；踩坑经验→skill
8. **配合上游、在上游之上发展**：不额外单开平行功能——一直空转的旋钮、与上游重复的自有实现一律退役；上游的家规（如文件大小基线）照着守；通用改动优先回贡献上游（PR）
9. **查数据走契约 CLI**：用量/成本/流量/key/配额/对话一律用 `omniroute-ask` 的契约 CLI（`--help`/`--schema` 自描述）；手搓 SQL 只做 CLI 覆盖不到的兜底，且必须先查 schema
10. **历史归 Git**：废弃的代码/文档/脚本直接删，不留"已废弃"注释和编年史；"为什么这么做"写进 commit 或 ADR，不进常驻文档

## 上游 docs-sync 门禁锚点

上游把根 AGENTS.md 当 agent 指令文件扫描；下面两行是门禁锚点，原样保留。

- **Combo routing** (`open-sse/services/combo.ts`): the public strategies are `ROUTING_STRATEGY_VALUES` in `src/shared/constants/routingStrategies.ts` (`quota-share` is internal).
- Auto-Combo (scoring factors, strategy table) — `docs/routing/AUTO-COMBO.md`
