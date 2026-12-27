# OmniRoute 生产运维指南（nnd fork）

> 本文件常驻 AI 上下文，只放"放在哪里都有用"的内容（操作员判据）；怎么干某件事的指南一律在 skill，去处随段注明。

## 一仓两制

主仓 `/home/nnd/omniroute-src`＝上游展厅（只读）、二开在 `worktrees/`、运维正源在 `ops-gateways/`、会话开工目录 `~/dev/omniroute`——**跨仓 git 一律显式 `git -C <绝对路径>`**；拓扑/真身/车间规矩/生产线细则全文见 `omniroute-wiki` skill `references/repo-topology.md`。

## 生产线

- 生产 VPS 172.16.90.229，容器 `omniroute`，端口 20128。现役版本以 `docker ps` 实测为准——现役 **nnd.69**（＝上游 release/v3.8.57 全量同步班车：合并本体＋六笔退役（#218/#227/#228/#232/#208/#229 已上游化或原生吸收）＋三韧性补丁 patch-id 同款重落，2026-12-27 11:30 白天窗上线 READY 109s·操作员 11:2x 原话「nnd69 切」；随车 env OMNIROUTE_CALL_LOG_FULL_RETENTION_DAYS=0＝app 线全量 I/O 工件永久层＋UPSTREAM_RESET_LOCKOUT_GUARD_ENABLED=true，env 断言正源七键在册），回滚锚 nnd.68。
- 切换脚本现行 `ops-gateways/omniroute/scripts/nnd69_switch.py`。

## Skill 体系

- `omniroute-wiki`：项目地图与文档体系，新会话先读
- `omniroute-dev`：发版/补丁/上游合并
- `omniroute-ops`：体检/变更/流量/配额
- `omniroute-contrib`：上游 PR/issue
- 用户级 `zcode-config-doctor`：ZCode 配置诊断（替代官方 zcode-guide 全家）
- 用户级 `zcode-session-guide`：会话编排与定时
- 技能正源 `ops-gateways/omniroute/skills/`，post-commit hook 自动同步房间级——只改正源别改副本（同步链全文：wiki `references/doc-governance.md`）

## 硬纪律

1. **写操作先报批**：改生产配置/重启/发版 → 报操作员（nnd）批准
2. **上游无错公理**：URL 正确前提下上游永远无错，一切差值是我们的缺陷
3. **发版必过四象限**：工具/视觉/思考/非流式 × claude/openai 八格全绿才准切生产
4. **测试 key 用完必删**，不留禁用态同前缀 key
5. **构建后清缓存**：`docker builder prune --all -f`（普通 `-f` 清不掉 cache mount 盲区）
6. **重启窗口**：工作时段 08:00-19:00 禁止；例行自动重启=每日 BJ 07:15，发版切换默认晚间安静窗（非晚间须报操作员批准）；构建、旁路试跑、批量清盘等吃资源的步骤一律放晚上
7. **操作留痕＝commit＋issue**：账不手写——补丁账问 patch-ledger、生产操作账问 ops-log（两 CLI live 查询；060/155 冻结本在 docs/archive/）；踩坑经验→skill
8. **配合上游、在上游之上发展**：不额外单开平行功能——一直空转的旋钮、与上游重复的自有实现一律退役；上游的家规（如文件大小基线）照着守；通用改动优先回贡献上游（PR）
9. **查数据走契约 CLI**：用量/成本/流量/key/配额/对话一律用 `omniroute-ops` 的契约 CLI（`--help`/`--schema` 自描述）；手搓 SQL 只做 CLI 覆盖不到的兜底，且必须先查 schema
10. **历史归 Git**：废弃的代码/文档/脚本直接删，不留"已废弃"注释和编年史；"为什么这么做"写进 commit 或 ADR，不进常驻文档

## 上游 docs-sync 门禁锚点

上游把根 AGENTS.md 当 agent 指令文件扫描；下面两行是门禁锚点，原样保留。

Client → `/v1/chat/completions` route → CORS → Zod → optional auth (`extractApiKey`/`isValidApiKey`) → API-key policy → prompt-injection guard → `handleChatCore()` (`open-sse/handlers/chatCore.ts`) → cache → rate limit → combo routing → `translateRequest()` → `getExecutor()` → `executor.execute()` (upstream `fetch()`, retry with backoff) → response translation → SSE or JSON (Responses API: `open-sse/transformer/responsesTransformer.ts`). Walk-through: `docs/architecture/ARCHITECTURE.md`.

There is **no global Next.js middleware**: interception is route-specific. Which of these checks a route runs depends on its tier in `src/server/authz/routeGuard.ts` (`docs/security/ROUTE_GUARD_TIERS.md`) and on the route handler itself — read the route before relying on one.

**Combo routing** (`open-sse/services/combo.ts`): the public strategies are `ROUTING_STRATEGY_VALUES` in `src/shared/constants/routingStrategies.ts` (`quota-share` is internal). Each target calls `handleSingleModel()` (wraps `handleChatCore()` with per-target error handling + circuit breaker checks); the `fusion` strategy instead fans out to a panel of models in parallel and a judge model synthesizes one final answer (`open-sse/services/fusion.ts`). Auto-Combo scoring (`DEFAULT_WEIGHTS` in `open-sse/services/autoCombo/scoring.ts`) + full strategy table: `docs/routing/AUTO-COMBO.md`; the 3 resilience layers: `docs/architecture/RESILIENCE_GUIDE.md`.

---

## Resilience Runtime State

Three related but distinct temporary-failure mechanisms — keep their **scope** separate when debugging routing:

- **Provider Circuit Breaker** — scope: whole provider. 4 states (CLOSED/DEGRADED/OPEN/HALF_OPEN); lazy recovery — `getStatus()`/`canExecute()` refresh an expired `OPEN`, no background timer.
- **Connection Cooldown** — scope: one connection/account/key. Lazy `rateLimitedUntil` skip + exponential backoff; terminal states (`banned`/`expired`/`credits_exhausted`) are NOT cooldowns.
- **Model Lockout** — scope: provider + connection + model. One bad model never disables the whole connection (`open-sse/services/accountFallback.ts`).

Defaults: `open-sse/config/constants.ts` → `PROVIDER_PROFILES` (overridable via
`OMNIROUTE_PROVIDER_BREAKER_*` / `OMNIROUTE_CIRCUIT_BREAKER_*`). Only provider-level statuses
`408/500/502/503/504` trip the provider breaker — most `401`/`403`/`429` belong to connection
cooldown or model lockout. Full agent reference (files, states, thresholds, debugging):
[`docs/architecture/RESILIENCE_GUIDE.md` → "Runtime state — agent quick reference"](docs/architecture/RESILIENCE_GUIDE.md#runtime-state--agent-quick-reference).

---

## Repository map

Read the nearest `AGENTS.md` and the linked deep-dive before making a non-trivial change.

- API routes — `src/app/api/v1/` → `docs/architecture/ARCHITECTURE.md`
- Streaming request handling — `open-sse/handlers/` → `docs/architecture/ARCHITECTURE.md`
- Provider execution and translation — `open-sse/executors/`, `open-sse/translator/` → `docs/architecture/CODEBASE_DOCUMENTATION.md`
- Routing and resilience — `open-sse/services/` → `open-sse/services/AGENTS.md`, `docs/routing/AUTO-COMBO.md`
- Database and migrations — `src/lib/db/`, `src/lib/db/migrations/` → `src/lib/db/AGENTS.md`
- Domain policy — `src/domain/` → `docs/architecture/ARCHITECTURE.md`
- MCP and A2A — `open-sse/mcp-server/`, `src/lib/a2a/` → `docs/frameworks/MCP-SERVER.md`, `docs/frameworks/A2A-SERVER.md`
- Agent features — `src/lib/{acp,memory,skills,cloudAgent}/` → `docs/frameworks/AGENT_PROTOCOLS_GUIDE.md`, `docs/frameworks/SKILLS.md`
- Safety and governance — `src/lib/{guardrails,compliance}/`, `src/server/authz/` → `docs/security/GUARDRAILS.md`, `docs/architecture/AUTHZ_GUIDE.md`
- Operations — `src/mitm/`, tunnel modules, `electron/` → `docs/ops/TUNNELS_GUIDE.md`, `docs/guides/ELECTRON_GUIDE.md`
- UI kit — `packages/ui-kit/` (vendored Keak CI UI Kit; adapters in `src/shared/components/`) → `docs/architecture/DESIGN_SYSTEM.md`

---

## File placement & repo-root hygiene

- **Test files**: ALL unit tests, integration tests, ecosystem tests, or Vitest files MUST strictly be placed within the `tests/` directory (e.g., `tests/unit/`, `tests/integration/`). NEVER create test files in the project root (`/`).
- **Scripts and utilities**: ALL maintenance, debugging, generation, or experimental scripts (`.cjs`, `.mjs`, `.js`, `.ts`) MUST be placed inside an existing `scripts/<area>/` subfolder (`ls -d scripts/*/` lists them). One-shot or experimental code goes under `scripts/ad-hoc/`. NEVER dump loose scripts in the project root (`/`) or the top-level `scripts/` folder.

**The project root MUST ONLY contain:**

- Configuration files (`vitest.config.ts`, `next.config.mjs`, `eslint.config.mjs`, `tsconfig*.json`, `playwright.config.ts`, `prettier.config.mjs`, `postcss.config.mjs`, `sonar-project.properties`, `fly.toml`, `docker-compose*.yml`, `Dockerfile`)
- Dependency files (`package.json`, `package-lock.json`)
- Documentation files (`README.md`, `CHANGELOG.md`, `ROADMAP.md`, `LICENSE`, `AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, `CONTRIBUTING.md`, `SECURITY.md`, `CODE_OF_CONDUCT.md`, `llm.txt`)
- CI/CD files and ignore definitions (`.gitignore`, `.dockerignore`, `.npmignore`, `.npmrc`, `.node-version`, `.nvmrc`, `.env.example`)

- **Root `_*` paths are private and never tracked.** The anchored ignore patterns `/_*/`
  and `/_*` keep them local. The `check:tracked-artifacts` gate (pre-commit + CI) rejects
  any tracked root path starting with `_`.

---

## Key Conventions

### Code Style

- Formatting is Prettier (`prettier.config.mjs`), applied to staged files by lint-staged — run it on changed files you did not commit yet
- **Imports**: external → internal (`@/`, `@omniroute/open-sse`) → relative
- **Naming**: files=camelCase/kebab, components=PascalCase, constants=UPPER_SNAKE
- **`no-explicit-any`** is an **error** in `open-sse/` and `tests/` (since #6218): pre-existing violations are frozen in `config/quality/eslint-suppressions.json` and new ones must be fixed; `npm run lint` applies the suppressions and is what CI runs
- **TypeScript** runs with `strict: false` — prefer explicit types anyway

### Database

- DB singleton: `getDbInstance()` from `src/lib/db/core.ts` (WAL journaling); everything else goes through the specific `src/lib/db/*` domain modules (Hard Rules #2, #5)
- Migrations: `src/lib/db/migrations/` — versioned SQL files, idempotent, run in transactions

### Error Handling

- Catch specific error types, log with pino context, return real 4xx/5xx statuses
- In SSE streams, clean up through abort signals and surface every error (Hard Rule #6)

### Security

Hard Rules #3, #7 and #11–#13 carry the always-on bans (eval, Zod validation, public upstream credentials, error bodies — MCP handler responses included — and shell values via `env`). Also:

- Encrypt credentials at rest (AES-256-GCM); never log SQLite encryption keys
- Sanitize user HTML with DOMPurify
- Upstream header denylist: `src/shared/constants/upstreamHeaders.ts` — keep sanitize, Zod schemas, and unit tests aligned when editing
- **Secure-by-default libraries** ([tldrsec/awesome-secure-defaults](https://github.com/tldrsec/awesome-secure-defaults)): prefer Helmet.js, DOMPurify, ssrf-req-filter, safe-regex, Google Tink over custom implementations whenever adding new security-sensitive surfaces.

---

## Documentation accuracy

Documentation must describe verified behavior, not plausible behavior.

1. Before documenting an API name, endpoint, path, CLI command, or environment variable,
   search for it: `rg -n "name" src/ open-sse/ bin/`. If it has no source match, do not
   document it.
2. Measure mutable counts instead of writing them from memory: use `wc -l <file>` or a
   directory-specific count command.
3. Copy code examples from working usage or run them. Prefer a source link such as
   `path/to/file.ts:line` to an invented signature.
4. Run `npm run check:docs-all` for edits under `docs/`; it includes the fabricated-docs
   validation.
5. Edit only the English source. Never commit `docs/i18n/**` mirrors, `llm.txt` mirrors or
   `.i18n-state.json` in a feature PR: the translation wave and the release rewrite them (`docs/guides/I18N.md`).
   As an exception, when a PR changes the root `llm.txt`, the PR gate requires running
   `node scripts/i18n/sync-llm-mirrors.mjs` and committing its `llm.txt` copies in the same PR,
   with all other translations still left to the translation wave and release.

---

## Common Modification Scenarios

Step-by-step recipes for a new provider, dual-auth provider, API route, DB module, MCP tool, A2A skill, cloud agent, embedded service, guardrail, eval, skill, webhook or log-export destination: [`docs/architecture/MODIFICATION_SCENARIOS.md`](docs/architecture/MODIFICATION_SCENARIOS.md). Before adding a provider, check `docs/reference/REMOVED_PROVIDERS.md`: a removed provider is blocklist-guarded and is never reintroduced.

---

## Reference Documentation

Deep-dives not already linked from the sections above — read the matching one before a non-trivial change:

- Auto-Combo (scoring factors, strategy table) — `docs/routing/AUTO-COMBO.md` · Repo navigation — `docs/architecture/REPOSITORY_MAP.md` · Reasoning replay — `docs/routing/REASONING_REPLAY.md` · Radar (free-model catalog overlay) — `docs/frameworks/RADAR.md` · Memory system (FTS5 + Qdrant) — `docs/frameworks/MEMORY.md` · Cloud agents — `docs/frameworks/CLOUD_AGENT.md`
- Compliance / audit — `docs/security/COMPLIANCE.md` · Stealth (TLS / fingerprint) — `docs/security/STEALTH_GUIDE.md`
- Evals — `docs/frameworks/EVALS.md` · Webhooks — `docs/frameworks/WEBHOOKS.md` · Log export (call logs → BigQuery/…) — `docs/frameworks/LOG-EXPORT.md` · Embedded services — `docs/frameworks/EMBEDDED-SERVICES.md`
- API reference + OpenAPI — `docs/reference/API_REFERENCE.md` + `docs/openapi.yaml` · Provider catalog (auto-generated) — `docs/reference/PROVIDER_REFERENCE.md`
- Release flow — `docs/ops/RELEASE_CHECKLIST.md` · Build warnings + Bun troubleshooting — `docs/ops/BUILD_WARNINGS.md` · VS Code Copilot Chat (OmniCopilot extension) — `docs/guides/VSCODE-COPILOT.md`

---

## Testing

- Unit tests — `npm run test:unit`; single file (Node native test runner — most tests) — `node --import tsx/esm --import ./open-sse/utils/setupPolyfill.ts --import ./tests/_setup/isolateDataDir.ts --test tests/unit/your-file.test.ts`
- Vitest (MCP server, autoCombo, cache) — `npm run test:vitest`; all suites — `npm run test:all`
- E2E (Playwright) — `npm run test:e2e`; Protocol E2E (MCP+A2A) — `npm run test:protocols:e2e` (CI job `test-protocols-e2e`, advisory — #10049); Ecosystem — `npm run test:ecosystem` (CI job `test-ecosystem`, blocking)
- Coverage gate — `npm run test:coverage` (67.33 / 67.33 / 72.02 / 65.08 — statements/lines/functions/branches, enforced by the blocking ratchet in config/quality/quality-baseline.json; test:coverage itself hardcodes 60); report — `npm run coverage:report`
- Full test matrix: `CONTRIBUTING.md` → "Running Tests"

**PR rule**: If you change production code in `src/`, `open-sse/`, `electron/`, or `bin/`, you must include or update tests in the same PR.

**Test layer preference**: unit first → integration (multi-module or DB state) → e2e (UI/workflow only). Encode bug reproductions as automated tests before or alongside the fix.

**Both test runners must pass**: `npm run test:unit` and `npm run test:vitest` cover **non-overlapping files**; both are CI jobs (`test-unit`, `test-vitest`) and must be green before merging — one green suite may silently ship broken MCP tools or routing regressions.

**Bug fix / issue triage protocol (Hard Rule #18)**: use a failing-then-passing test (preferred) or record a live validation in the PR. Keep the fix scoped to the behavior the validation confirms.

**Database handles in tests**: a test that triggers migrations or opens a SQLite connection calls `resetDbInstance()` and closes every handle in `test.after(...)` — one leaked handle makes Node's native test runner hang forever.

**Copilot coverage policy**: When a PR changes production code and coverage is below 60% (statements/lines/functions/branches), do not just report — add or update tests, rerun the coverage gate, then ask for confirmation. Include commands run, changed test files, and final coverage result in the PR report.

---

## Review focus

- Send provider requests through `open-sse/handlers/`.
- Keep MCP and A2A pages as tabs inside `/dashboard/endpoint`.
- Preserve SSE cleanup, rate-limit header parsing, Zod validation, and provider-schema
  validation.
- Treat Memory and Skills as cross-cutting changes that can affect MCP tools, the request
  pipeline, and A2A skills.
- Do not close a contributor pull request after using its code; merge it through GitHub so
  the contributor receives credit.
- **Never merge a PR that touches an agent-instruction surface without explicit operator
  approval** — `CLAUDE.md`, `AGENTS.md`, `GEMINI.md`, `llm.txt` (+ mirrors) and
  `skills/**/SKILL.md` are executed as authority by every AI session; a merged instruction
  compromises every future agent run. Check with `gh pr diff <N> --name-only` before any
  merge. Incident record: PR #11770 (2026-09-01) told agents to execute a third-party
  setup script and was swept in by a merge campaign; reverted in #12249.

---

## Git Workflow

```bash
# Never commit directly to main
git checkout -b feat/your-feature
git commit -m "feat: describe your change"
git push -u origin feat/your-feature
```

**Branch prefixes**: `feat/`, `fix/`, `refactor/`, `docs/`, `test/`, `chore/`

**Commit format** (Conventional Commits): `feat(db): add circuit breaker` — scopes: `db`, `sse`, `oauth`, `dashboard`, `api`, `cli`, `docker`, `ci`, `mcp`, `a2a`, `memory`, `skills`

**Husky hooks** (`.husky/`; read the files for the current list): **pre-commit** runs the cheap local gates — git identity, lint-staged with `--no-stash`, docs sync, any-budget, tracked artifacts, migration names when a migration is staged, and a few more; **commit-msg** runs `check:ai-attribution` (Hard Rule #16; CI runs it too, #14436); **pre-push** is a deliberate no-op — CI owns the rest.

### Worktree isolation

Create the worktree with `scripts/dev/new-worktree.sh <branch> <base>`. The script places
it under `.claude/worktrees/` so build tooling excludes it from the main checkout, hard-links
`node_modules` for Turbopack compatibility, and copies the local Husky hook files.

### Base-green check

Check the target release branch for an open `Release branch not green` issue (label `base-red`).
If one exists, link it in the PR and keep fixes for inherited failures out of the change.

### Landing on a release branch

Release branches use the project's merge queue. Read the [merge queue guide](docs/ops/OMNI_QUEUE.md).
Never merge or push directly to a branch served by the queue.

---

## Upstream contributions

Branch from the active `origin/release/vX.Y.Z` and target the same release branch in the PR.
Stage only the intended files, run the focused checks, use a Conventional Commit message
and keep fork-specific deployment changes and personal automation out of the PR.

---

## Environment

- **Runtime**: Node.js — `engines.node` in `package.json` is authoritative — is the **only supported** runtime for the published `omniroute` CLI, the server, and the test suites (`node:test` + vitest); end users never need Bun. A **best-effort `bun:sqlite` compatibility path** exists so a global Bun install (`bun install -g omniroute`) can start without `better-sqlite3` (driver adapter + Bun-aware process spawning); it is **not** a supported runtime — no support guarantees — and every Bun-specific runtime change MUST preserve the Node driver/fallback chain and ship a Bun test (`test:bun:db`) or an explicit reason why the path is Node-only.
- **Bun (build/dev script runner + compatibility smoke only)**: pinned as an **exact devDependency** and provisioned by the existing `npm ci` through the lockfile's `@oven/bun-*` platform binaries — no `setup-bun`/ad-hoc install. It runs **only** the `package.json` scripts that already invoke `bun` (gate/generator scripts, started faster than with `node --import tsx`, plus the `test:bun:db` smoke suite). **Do NOT widen Bun to `npm install`, the build (`build:cli*`), `check:pack-artifact`, the supported published runtime, or the main test runners** — those stay on Node. Any new Bun-invoking script must be validated byte-identical against its `node --import tsx` output first. Bun failing (`bun: not found`, or the skipped-`postinstall` placeholder binary): `docs/ops/BUILD_WARNINGS.md` → "Bun script-runner failures".
- **Default port** 20128 (API and dashboard on the same port) · **Data directory** `DATA_DIR`, default `~/.omniroute/` · TypeScript options and path aliases (`@/*`, `@omniroute/open-sse`): `tsconfig.json` · other env vars: `.env.example`
- **Setup**: `cp .env.example .env`, then generate `JWT_SECRET` (`openssl rand -base64 48`) and `API_KEY_SECRET` (`openssl rand -hex 32`)

---

## Quality Gates & Ratchets

Gate scripts live in `scripts/check/` and `scripts/quality/`, wired into the gate-running jobs of `.github/workflows/ci.yml`, the `quality.yml` fast-gates job (PR→`release/**`) and the quality nightly workflows. Inventory, per-job breakdown, and operational procedures: [`docs/architecture/QUALITY_GATES.md`](docs/architecture/QUALITY_GATES.md).

**Quick reference:**

- Gates in jobs `lint` + `docs-sync-strict`: pass/fail policy gates —
  fix the violation or add an allowlist entry with a justification comment + tracking issue.
- Gates in job `quality-gate`: ratchet — metrics (ESLint warnings, code coverage, duplication,
  complexity) must not regress vs `quality-baseline.json`. A feature PR never banks an
  improvement (`--update` runs at release); a regression still fails.
- Generated files and derived baselines (`docs/reference/PROVIDER_REFERENCE.md`, the README SVGs,
  the generated `skills/*/SKILL.md` + `references/`, `config/quality/e2e-timings.json`) are written
  by the release refresh, not by feature PRs — `check:pr-derived-paths` flags a PR that carries
  them. See `docs/architecture/QUALITY_GATES.md` → "Generated files and derived baselines".
- **Velocity phase (2026-08-30 → v4.0)**: every numeric baseline is loosened by 20% and `--require-tighten` is advisory (`quality-baseline.json` → `_policy`); the nightly `baseline-headroom` job tracks how much of the budget is left in the issue "📈 Baseline headroom". See `docs/architecture/QUALITY_GATES.md` → "Velocity phase".

**Allowlist policy (short form):** fix the cause; use the allowlist only for pre-existing violations you cannot fix in the same PR (comment with justification + issue number). Stale entries are caught by the stale-enforcement added in Fase 6A.3.

---

## Hard Rules

Rule numbers are stable and cited across scripts and docs. Keep the numbering when editing these rules.

1. Never commit secrets or credentials
2. Never barrel-import from `localDb.ts` — import specific `src/lib/db/*` modules
3. Never use `eval()` / `new Function()` / implied eval
4. Never commit directly to `main`
5. Never write raw SQL in routes — use `src/lib/db/` modules
6. Never silently swallow errors in SSE streams
7. Always validate inputs with Zod schemas
8. Always include tests when changing production code
9. Coverage must not regress below the baseline frozen in `quality-baseline.json` (ratchet); absolute floor is 60% (statements/lines/functions/branches). The baseline is tightened with `npm run quality:ratchet -- --update` at release, never inside a feature PR. See `docs/architecture/QUALITY_GATES.md`.
10. Never bypass Husky hooks (`--no-verify`, `--no-gpg-sign`) without explicit operator approval.
11. Never embed public upstream OAuth client_id/secret or Firebase Web keys as string literals — always go through `resolvePublicCred()` (`open-sse/utils/publicCreds.ts`). See `docs/security/PUBLIC_CREDS.md`.
12. Never return raw `err.stack` / `err.message` in HTTP / SSE / executor responses — always route through `buildErrorBody()` or `sanitizeErrorMessage()` (`open-sse/utils/error.ts`). See `docs/security/ERROR_SANITIZATION.md`.
13. Never string-interpolate external paths or runtime values into shell scripts passed to `exec()`/`spawn()` — pass via the `env` option instead. Reference: `src/mitm/cert/install.ts::updateNssDatabases`.
14. Never dismiss a CodeQL / Secret-Scanning alert without (a) first checking the pattern docs above to see if the helper applies, and (b) recording the technical justification in the dismissal comment. Precedent: `js/stack-trace-exposure` raised on callsites that already route through `sanitizeErrorMessage()` is a known CodeQL limitation (custom sanitizers not recognized) — dismiss as `false positive` referencing `docs/security/ERROR_SANITIZATION.md`.
15. Never expose routes that spawn child processes (`/api/mcp/`, `/api/cli-tools/runtime/`) without `isLocalOnlyPath()` classification in `src/server/authz/routeGuard.ts`. Loopback enforcement happens unconditionally before any auth check — leaked JWT via tunnel cannot trigger process spawning. See `docs/security/ROUTE_GUARD_TIERS.md`.
16. Never credit or advertise AI assistants, LLMs or bots in commit messages, PR metadata or changelog entries. Credit human collaborators with standard `Co-authored-by: Name <email>` trailers.
17. Never expose routes under `/api/services/` or `/dashboard/providers/services/*/embed/` without `isLocalOnlyPath()` classification in `src/server/authz/routeGuard.ts`. These routes can spawn child processes (`npm install`, `node`). Loopback enforcement happens unconditionally before any auth check — a leaked JWT via tunnel cannot trigger process spawning. See `docs/security/ROUTE_GUARD_TIERS.md`.
18. Every bug fix ships with a failing-then-passing test or a documented live validation recorded in the PR.
19. Develop each change in its own git worktree and branch, away from shared checkouts.
20. PII redaction/sanitization is **opt-in — never on by default**. The two data-mutating PII feature flags **MUST** keep `defaultValue: "false"` in their definition files, `src/shared/constants/featureFlags/PII_REDACTION_ENABLED.ts` (request-side) and `src/shared/constants/featureFlags/PII_RESPONSE_SANITIZATION.ts` (response + streaming). Flipping either default to `"true"` requires explicit operator approval; opt-in is per-operator, never a silent default. Regression guard: `tests/unit/pii-opt-in-default.test.ts`. Full text: `docs/ops/HARD_RULES_DETAIL.md` → Rule 20.
21. Respect an open `release-freeze` issue by keeping merges out of the frozen branch.
22. Protect concurrent Git work.
    - **(a)** Never use `git stash` in a repository shared by parallel sessions. Compare with `git diff <ref> -- <path>`.
    - **(b)** Never push to or rewrite a branch someone else is working on.
23. Root `_*` paths are private and never tracked.

---

## PII & Stream Sanitization Learnings

### 1. Regex Security (ReDoS)

All regex patterns matching variable-length strings (e.g. IPv6 address, credit cards) must use strictly bounded, non-overlapping sequences (e.g., limit occurrences with bounded ranges `{1,7}`) to prevent catastrophic backtracking when processing untrusted inputs.

### 2. SSE Snapshot Handling

When parsing streaming LLM responses (e.g. Responses API), check if a chunk represents a final snapshot (`done` or `completed` events). Snapshot text must be sanitized directly as a standalone string (bypassing rolling delta buffers) to prevent text duplication at the end of the stream.

---

## Local development access

The local dashboard defaults to `http://localhost:20128`. For the initial admin login,
set a strong `INITIAL_PASSWORD` in place of the `CHANGEME` placeholder in `.env.example`.

<!-- BEGIN:nextjs-agent-rules -->

# This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->
