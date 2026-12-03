# Progress

agy-base 的项目记忆。本仓自 v3.0.0 起升级为 cc-base 的**纯软链（Zero-Copy Link）跨平台 Antigravity 发行版**：上游 `.claude/` 唯一真源由 `cc-base` 维护，本仓只维护极薄的 `.agents/` 运行时适配层与 `scripts/` 跨平台事务安装器。`v2.2.0-legacy`（早期独立引擎时代）的记忆原样留在 `progress.archive.md`，内置 `.claude/` 拷贝时代的最终快照留在 tag `v2.3.0-bundled-backup`。

## Pinned（必守）

- **单一真源、零拷贝 `.claude/`**：本仓不再拷贝 `.claude/` 下的 500+ 个原件文件，也不再使用 `sync-from-cc-base.sh`；上游能力契约统一由 `cc-base-contract.json` 声明并由 `scripts/lib/cc-dep.mjs` 校验。
- **根目录零文件侵入（`seeded: []`）**：宿主差异说明自 v3.0.0 起内聚于 `.agents/rules/cc-base-agy-host.md`（`trigger: always_on`，`< 6 KB`），安装器绝不向目标项目根写入 `GEMINI.md` / `AGENTS.md` / `CLAUDE.md`，实现 Claude Code + Cursor + CodeAgent + Antigravity 四端零冲突共存。
- **零外部依赖与 Windows PowerShell 一等公民**：全仓仅使用 Node.js `>= 20.0.0` 内置模块；子进程调用一律 `shell: false, windowsHide: true`；`setup.ps1` 保持纯 7-bit ASCII 无 UTF-8 BOM。
- **软链/Junction 绝对安全**：`.agents/skills` 在 Windows 用免管理员 NTFS Junction、在 POSIX 用相对软链 `../.claude/skills`，与 `.agents/skills.json` 构成双保险；拆链与卸载严禁递归删除目标，确保 `.claude/` 100% 毫发无损。
- **子代理按需生成与毫秒级指纹自愈**：`.agents/agents/*.md` 由 `.agents/scripts/gen-agents.mjs` 按需生成（`model: inherit` + Antigravity 规范内部工具名 `view_file` / `write_to_file` / `replace_file_content` / `run_command`）并记录 `.agents/.runtime/agents-gen.sha256`；源仓不跟踪生成物，下游由安装器与 `SessionStart` 自动自愈。
- 新增任何适配层控制之前先在本机实测证明它会响；所有测试写操作均在临时目录隔离执行，不污染工作树。

## Done

- 2026-12-03 **独立审查（`REQUIRED=7` + `ADVISORY=5`）与独立红锁测试（4 项安全/端到端红锁）二轮加固清零**：
  - **复审三项结构收口（`REQUIRED=3 -> 0`）**：`checkInterpreterHeredoc` 新增引号奇偶无关的字面 `SECRET_NAMES` 边界扫描（堵死 JS 正则 `/'/`/`` /`/ `` 翻转引号与 Perl `q(.env)`/Ruby `%q(.env)`，同时免疫 `process.env` 与 `self.key`）；`filterArchiveExcludeTokens` 反转成 fail-closed 布尔选项白名单（未知选项一律保守吞掉下一参数校验，堵死 `rsync --suffix`/`-T` 与 `tar -g`/`--index-file`）；shell 解包/carrier 递归重置 `codeStringContext: false` 并将 `isRegexLikeString` 否定字符类豁免收窄为纯通配文件名段（堵死 `os.system("bash -c 'cat .[^\\s]nv'")`、`.[^\\s]nv`、`*.[^\\s]em`、`id_rs[^\\s]`）。
  - **端到端协调上游 `secret-exfil-guard.mjs`**：`ps-floor.mjs` 新增导出 `checkSecretExfilWithMeta(cmd)`，仅在无危险/密钥命中且实际触发 4 类经审计安全形态之一（PowerShell 安全 `.env`、安全解释器 heredoc、解释器代码串正则安全豁免、经冒充与参数校验的 `rsync`/`tar` `--exclude`）时返回 `skipLegacyPosixSecretGuard: true`，彻底消除下游 `cc-base` `secret-exfil-guard.mjs` 端到端二次误拦；
  - **堵死 `globHits`、heredoc 与归档 `--exclude` 全部安全旁路**：从 `globHits()` 移除字符类转义豁免并将 `isRegexLikeString` 收窄为仅在代码字面量上下文对否定字符类（`[^\s]` 等）生效且永不豁免 Windows 相对/盘符路径（`.\d\.en*`、`..\d\.en*`、`foo\d\.en*`）；收紧 heredoc（禁用无效 `<<~`、跨行引号追踪、`ownerPrefix` 禁用含命令替换 / `-c`/`-e`/`-r`/`-m`/`--eval` 及 `| bash`/`sh`/`xargs` 等管道、解释器 heredoc 字符串内 `os.system`/`execSync`/`perl open('<.env')` 递归 `codeStringContext` 扫描、三引号 f-string、嵌套 JS 模板字面量 `${...}`、彻底移除 `/* ... */` 块注释跳过防止 JS 正则 `/\/*/` 致盲）；`filterArchiveExcludeTokens` 补齐 `rsync`/`tar` 裸动词与函数/别名/PATH 冒充校验及全部带值选项（`-cf`/`--file`/`--log-file` 等）消费；
  - **多工作区让位、跨轮去重与队列/诊断抛光**：`shouldYieldToPrimaryAdapter` 改为直接遍历 `ev.workspacePaths` 选取首个同时存在 `hook-adapter.mjs` 且 `.agents/hooks.json` 引用它的工作区（不受 `CLAUDE_PROJECT_DIR` 干扰）；`agy-last-prompt.json` 跨轮互相清空 `sig`/`relSig` 且对 `pending` 排序规范化；`stop-gate` 陈旧自动丢弃仅限待审类文案（保留 harness 回执/缺失告警）；`pending-advise.json` 与 `agy-last-prompt.json` 切换临时文件原子 rename（含 Windows `EPERM`/`EBUSY` 降级）、去重刷新时间戳、单条限 2,000 字符；`sanitizeTriggerPreview` 脱敏 URL userinfo 与任意 `key=val`；`doctor.mjs` 与 `agy-base.mjs` 补齐 `.agents/*` 忽略识别、F-03 外层父 `.git` 防误报及重复 `--target`/`--root` 拒收；同步更新 `ARCHITECTURE.md` §3 并重生成 `.agents/FRAMEWORK-MANIFEST.json`。
- 2026-12-03 **生产运行日志实测审计与 6 项缺陷全面修复（P0-1 ~ P2-6）**：
  - 基于 2026-11-25 ~ 12-02 真实 Antigravity CLI 运行日志（29 份日志、19.5 MB，覆盖 4 个生产项目 82 个近期会话），一次性闭环 6 项实测缺陷：
    1. **P0-1（5,003 B 规则截断与 `.claude/CLAUDE.md` 双倍注入，6 天触发 568 次）**：移除 `.agents/rules/cc-base-agy-host.md` 第 8 行反引号内的文件内联语法（宿主 `rules.go` 在反引号内也会展开导致膨胀至 28,803 B > 24,000 B 单规则上限并截断 §1–§5），并同步在 `doctor.mjs` 新增对 `cc-base-agy-host.md` 内联语法的硬判红（`bad`）检查与对 `.claude/CLAUDE.md` ≥ 22,000 B 接近 24,000 B 上限的提前告警（`note`）；
    2. **P0-2（`ps-floor.mjs` 误拦合法 Python / `rsync` 命令且缺少命中诊断）**：在 `checkSecretExfil` 新增 POSIX heredoc 解析（Python/Node/Ruby/Perl/PHP/Deno/Bun 等非 shell 解释器 heredoc 体不喂给 shell `splitSimple`，保留 `SECRET_RULES`、未加引号 heredoc 的 `$(...)`/反引号命令替换扫描与引号字符串内 `SECRET_PATH` + 非正则 glob 拦截；`sh`/`bash`/`cat` 等保持原 shell 扫描）、正则字符类转义（`[^\s]*` 等）与正则量词/断言免疫 `globHits`、`rsync`/`tar` 仅放行 `--exclude <pat>`/`--exclude=<pat>`（严守 `--exclude-from`/`--files-from`/`-T`/`--include` 及源/目标路径不放行），并在 `ARG_REASON` 追加脱敏后的 `命中动词=` 与 `触发片段=`（限 40 字符）；
    3. **P1-3（`advise` 提醒落入 `cli.log` 静默蒸发）**：在 `hook-adapter.mjs` 新增跨步 `advise` 队列 `.agents/.runtime/pending-advise.json`（按 `conversationId` 分桶、TTL 30 min、每会话上限 5 条、按 `sha256(source\0text)` 去重、最多 50 会话、I/O fail-open）；主 Agent 的 `PreToolUse(invoke_subagent)`（`tdd-gate`）、`PreToolUse(write/edit)`（`no-direct-code-guard`）与 `Stop`（`systemMessage`）的非阻断提醒入队，下次主 Agent `PreInvocation` 统一消费并通过 `injectSteps` 注入可见（`stop-gate` 在 `.needs-review` 已清零时自动丢弃防陈旧干扰）；`runUninstall` 同步纳入清理；
    4. **P1-4（`agy-release-gate` 每步刷屏 22 次 + 多工作区双 `hooks.json` 双倍执行）**：在 `agy-last-prompt.json` 新增 `relSig = sha256(prompt\0pending)` 对 `/release-builder` 去重（待审状态变化即自动重发）；新增 `shouldYieldToPrimaryAdapter(ev, root)`，多工作区同时打开且主工作区 `workspacePaths[0]` 装有 `hook-adapter.mjs` 时非主工作区适配器直接让位放行；
    5. **P1-5（未忽略 `.agents/` 导致 61 次 `E repo.go:478` 与 `three-file-sync-gate` 误报）**：在 `doctor.mjs` Mode B 与 `scripts/agy-base.mjs` 安装报告中检测 git 仓库下 `.agents` 既未被 `.gitignore` 忽略又未被跟踪时，给出加入 `/.agents/` 的明确建议提示；
    6. **P2-6（CLI 易用性与 `gate-block.log` 双写归一）**：`doctor.mjs` 兼容 `--target <dir>` / `--target=<dir>`，`--source-check` 无显式目录时在 `doctor.mjs` 与 `scripts/agy-base.mjs` 中均默认指向框架源仓根而非 `process.cwd()`；`appendGateBlockLog` 在存在 `.claude/` 时仅追加 `.claude/evidence/gate-block.log`（对齐 `cc-base` `gatelog.mjs`，消除 `.claude/.runtime/gate-block.log` 冗余双写）。
  - 重新生成 `.agents/FRAMEWORK-MANIFEST.json`，跑通 `ps-floor --selftest`、`manifest --check`、`doctor --source-check`（含跨目录 `/tmp` 调用 `setup.sh doctor --source-check`）、`pack-check` 与 `.agents/tests/run-all.mjs --level all`。
- 2026-11-27 **原地升级为 v3.0.0 纯软链（Zero-Copy Link）跨平台发行版**：
  - 备份打标 `v2.3.0-bundled-backup` 并移除 521 个 `.claude/` 拷贝文件、`docs/`、`GEMINI.md`、`make-release.sh` 与 `sync-from-cc-base.sh`，切换为标准 `.gitignore` / `.gitattributes` / `.editorconfig` / `package.json`（v3.0.0）与 `cc-base-contract.json`；
  - 落地零依赖跨平台安装器内核 `scripts/agy-base.mjs` 与 `scripts/lib/{path-guard,link-manager,cc-dep,hooks-merge,manifest}.mjs`，配齐纯 ASCII 无 BOM `setup.ps1`（含 `COMMON_TYPO_SUBCOMMANDS` 裸词误输退 2 守卫）、POSIX `setup.sh` 及向后兼容薄壳 `setup-agy.sh`；
  - 实现三层解耦 `cc-base` 自动寻源联装（Tier 1 已有合规 `.claude/` 直接复用或 `--with-cc` 升级；Tier 2 按 `--cc-base` -> `.bundled-cc-base` -> `$CC_BASE_DIR` -> `../cc-base` 自动联装；Tier 3 `--no-auto-cc` 延迟安装退 0）及 `release <ver> --bundle-cc <dir>` 单包离线制品能力；
  - 根级 `GEMINI.md` 迁入 `.agents/rules/cc-base-agy-host.md`（`< 6 KB`）实现零根文件侵入，安装器对旧版 v2 框架生成的 `GEMINI.md` 自动平滑归档至 `.agents/.runtime/migrated-v2-<ts>/GEMINI.md`（用户手写 `GEMINI.md` 绝不触碰）；
  - 加固 `.agents/scripts/{hook-adapter,gen-agents,ps-floor,doctor}.mjs`：接入 F-01..F-11 全部防御项（外层父目录 `.git` `GIT_CEILING_DIRECTORIES` 串仓隔离、`SessionStart` 软链与 `agents-gen.sha256` 毫秒级自愈、`PreInvocation` `/release-builder` 待审阻断警告补位、`ps-floor.mjs` 双壳安全地板与 F-05.1 `isSafePowerShellEnvCommand` 防误杀、写路径 POSIX 相对归一化与 `.agents/` 免标 `.needs-review`、双模 `doctor.mjs` 智能 `selfRoot` 回退），替换 `.github/workflows/gate.yml` 为自包含 Ubuntu + Windows 跨平台门禁，并通过 `pack-check` 与 `/tmp` 全生命周期实测。
- 2026-11-25 **同步 `cc-base ce100eb` + 修复跨仓 `git commit` 误触发**：拉入 `readable-docs` 第四期（`page-shots.mjs`、`readable/structure.mjs`、`collect-feedback-docs.mjs` 等 521 文件），自动重生成 `.agents/agents/implementer.md`；`hook-adapter.mjs` 新增 `resolveGitCommitRoot` 识别 `cd <dir> && git commit` / `git -C <dir> commit`，避免误在当前会话仓库跑 `pre-commit-check` / `auto-push`（自测 35/35 PASS）。
- 2026-11-24 **补充跨仓软链技能说明**：实测指向 `workspaceDirs` 之外的 `.claude/skills/<名>` 软链默认被工作区边界跳过，启动带 `agy --add-dir <外部仓库>` 原生生效，已记入宿主说明。
- 2026-11-24 **验收通过**：`.agents/tests/test-adapter.sh` 34/34 PASS（0 FAIL / 0 SKIP）；`setup-agy.sh` 装到空项目后真机 `agy -p` 端到端验证通过：自动内联 `.claude/CLAUDE.md`（SiteMaster 中文 + 七字段派单）✓；`SessionStart` 注入 `tier: standard` + 「🔒 CC框架核心铁律」✓；`.agents/skills.json` 挂载 cc-base 技能且原生隐藏 `release-builder` / `branch-finisher` ✓；`read_file .env` 被 `agy-secret-guard` 拦截 ✓；主 Agent `write_file src/main.ts` 被 `no-direct-code-guard` 拦截 ✓；`implementer` 子代理拉起并成功写入 `src/sub.ts` + 跑通 `node --check`（exit 0）+ `PostToolUse` 登记进 `.claude/.needs-review` ✓。
- 2026-11-24 **彻底淘汰旧版独立引擎并 100% 基于最新 cc-base 重建**：旧版打 tag `v2.2.0-legacy` 留档、旧 `progress.md` 归档至 `progress.archive.md`；同步基线 `cc-base 8e13f6c`（514 文件 + 8 生成子代理）；落地薄适配层（`GEMINI.md`、`.agents/rules/cc-base-claude.md`、`.agents/skills.json`、`.agents/hooks.json`、`.agents/scripts/gen-agents.mjs`、`.agents/scripts/hook-adapter.mjs`、`setup-agy.sh`、`sync-from-cc-base.sh`、`.agents/tests/test-adapter.sh`）。

## Decisions

- 2026-12-03 **跨步 `advise` 队列落盘 `.agents/.runtime/pending-advise.json` 并由主 Agent 下次 `PreInvocation` 消费**。依据：Antigravity 官方 Hook 契约下 `PreToolUse(allow)` 与 `Stop(allow)` 均不支持 `injectSteps` 且 `stderr` 仅写入 `cli.log` 不可见；利用主 Agent `PreInvocation` 原生支持 `injectSteps` 透传非阻断治理提醒，并加 30 分钟 TTL、内容哈希去重与 `stop-gate` 已清零自动丢弃守卫，兼顾可见性与零陈旧噪音。适用范围：`.agents/scripts/hook-adapter.mjs`、`scripts/agy-base.mjs`（卸载清理）。取代：仅 `say('[agy-stop-advise] ...')` 写 `stderr` 及丢弃 `PreToolUse` exit-0 提醒。
- 2026-12-03 **多工作区双适配器冲突采用主工作区优先让位策略，`/release-builder` 按 `(prompt, pending)` 签名去重，`gate-block.log` 统一单写 `.claude/evidence/gate-block.log`**。依据：多工作区并开时宿主加载每个工作区的 `.agents/hooks.json` 并均以 `workspacePaths[0]` 为目标，导致双倍执行与重复记账；让非主工作区适配器在主工作区存在 `hook-adapter.mjs` 时直接放行让位即可零侵入消除双跑；`/release-builder` 按 `(prompt, pending)` 签名去重既消除单轮 22 次刷屏又确保 `.needs-review` 状态变更立即重新提示；单写 `.claude/evidence/gate-block.log` 与 `cc-base` `gatelog.mjs` 完全对齐。适用范围：`.agents/scripts/hook-adapter.mjs`。取代：无条件双跑与双路径写 `gate-block.log`。
- 2026-12-03 **`ps-floor.mjs` 区分非 shell 解释器 heredoc 与 shell heredoc，并在保留全部密钥安全拦截的前提下免疫正则字符类与 `rsync/tar --exclude`**。依据：实测日志中 Python heredoc 的 `*a`、正则 `[^\s]*` 与 `rsync --exclude '.*'` 均被 shell 级 `globHits` 误判为匹配 `id_rsa`/`.env`；解析 heredoc 归属动词后仅对非 shell 解释器体改为「`SECRET_RULES` + 未引号 heredoc 命令替换扫描 + 引号字面量 `SECRET_PATH`/非正则 glob 扫描」，对 `sh`/`bash`/`cat` 等保持全量 shell 扫描，并仅跳过 `rsync`/`tar` 的 `--exclude` 过滤模式而不放行 `--exclude-from`/`--files-from`/`-T`/`--include`，同时在拦停文案追加脱敏后的 `命中动词` 与 `触发片段` 便于事后排障。适用范围：`.agents/scripts/ps-floor.mjs`。取代：所有多行命令一刀切按 shell 分段触发 `globHits` 且无诊断细节。
- 2026-11-27 **原地升级为 v3.0.0 纯软链（Zero-Copy Link）+ 三层解耦 `cc-base` 自动联装 + 零根文件侵入架构**。依据：在 `agy-base` 内重复拷贝 521 个 `.claude/` 文件造成跨仓手工同步负担与双份维护成本；改为三层解耦寻源联装（复用已有 `.claude/` / 自动发现同级或环境变量或 `.bundled-cc-base` 一键联装 / `--no-auto-cc` 延迟自愈）兼顾新老用户一键体验与零拷贝纯洁性；同时将原根级 `GEMINI.md` 迁入 `.agents/rules/cc-base-agy-host.md`（`trigger: always_on`），彻底释放项目根目录，支持四端工具链零冲突共存。适用范围：全仓 `scripts/`、`.agents/`、`setup.{ps1,sh}`。取代：v2.3.0 内置 `.claude/` 全量拷贝、`sync-from-cc-base.sh` 与根级 `GEMINI.md` 投放方案。
- 2026-11-27 **`.agents/skills` OS 软链/Junction 与 `.agents/skills.json` 双保险并存，子代理按 `agents-gen.sha256` 动态自愈**。依据：Windows Junction + POSIX 相对软链提供标准文件系统级目录映射，`.agents/skills.json` 确保即使团队成员 Git 克隆未还原软链也能开箱加载技能；`.agents/agents/*.md` 需转换为 Antigravity 专属内部工具名白名单，不宜直接软链 `.claude/agents`，故采用安装时生成 + `SessionStart` 联合 SHA-256 指纹毫秒级自愈。适用范围：`link-manager.mjs`、`gen-agents.mjs`、`hook-adapter.mjs`。取代：源仓静态提交 `.agents/agents/*.md` 方案。
- 2026-11-24 **用 `GEMINI.md` 而非 `AGENTS.md` 作为宿主说明，用 `.agents/rules/cc-base-claude.md` 内联 `.claude/CLAUDE.md`**（注：2026-11-27 v3.0.0 起根级 `GEMINI.md` 已进一步迁入 `.agents/rules/cc-base-agy-host.md` 实现零根文件侵入，`.agents/rules/cc-base-claude.md` 内联机制保持不变）。
- 2026-11-24 **`.agents/skills.json` 直接指向 `.claude/skills`，零复制**。依据：2026-11-24 `agy -p` 实测挂载全部 20 个模型可调技能，且原生遵守 `disable-model-invocation: true`（自动隐藏 `release-builder` 与 `branch-finisher`）。适用范围：`.agents/skills.json`。取代：旧版复制改写 18 个 skill（含多个 300B 空壳）。
- 2026-11-24 **子代理 `tools:` 使用 Antigravity 规范内部工具名，并按 `disallowedTools` 硬裁剪**。依据：2026-11-24 `agy -p` 实测：① 不写 `tools:` 时子代理仅拿到只读工具；② 写 `create_file` 报 tool not found、写 CLI 展示名 `write_file`/`edit_file` 触发已知挂起 bug；③ 写 `view_file` / `write_to_file` / `replace_file_content` / `run_command` 稳定映射为 CLI 的 `read_file` / `write_file` / `edit_file` / `run_command` + `manage_task`；④ 含 `Bash` 禁令的 3 个记录员直接去掉 `run_command`，且所有子代理不给 `start_subagent`/`invoke_subagent`，由运行时硬禁。适用范围：`.agents/scripts/gen-agents.mjs`。取代：无（旧版无 `.agents/agents/`）。
- 2026-11-24 **通过薄适配器 `hook-adapter.mjs` 桥接真 `.claude/hooks/*.mjs`，按 `lastUserInput` 区分主 Agent 与子代理**。依据：2026-11-24 `agy -p` 实测：Antigravity 全部 6 个事件均触发但 payload 无 `agent_id`，主 Agent 在工具/调用/停止事件中 `lastUserInput` 恒非空而子代理恒为 `""`；据此放行子代理的 `no-direct-code-guard` 与 `Stop`；`Stop` 同时校验 `fullyIdle !== false`、`terminationReason === 'NO_TOOL_CALL'` 与 `executionNum < 3`；`PreToolUse` 就地补齐仓库级密钥读写拦截与发布命令 `force_ask`。适用范围：`.agents/hooks.json` 与 `.agents/scripts/hook-adapter.mjs`。取代：旧版 77 行空壳 `hook-handlers.js`。
- 2026-11-24 **不接入 `harness-async-verify.mjs`（同步阻塞限制）**。依据：Antigravity `hooks.md` 明确所有 hook 均同步阻塞且 `PostToolUse` 不支持回注上下文，接入 300s 校验会卡死每次文件编辑。适用范围：`.agents/hooks.json`。取代：无。

## 当前断点（2026-12-03）

基于 2026-11-25 ~ 12-02 真实生产日志审计发现的 6 项缺陷（P0-1 ~ P2-6）以及独立审查（`REQUIRED=7` + `ADVISORY=5`）与独立红锁测试发现的安全/端到端缺陷已全部修复清零，`.agents/FRAMEWORK-MANIFEST.json` 已重生成，`ARCHITECTURE.md` §3 已同步，待独立 `agy-reviewer` 复审确认 `REQUIRED=0` 后统一提交并同步下游项目。

## TODO

- [ ] #1 P3 交互模式（TUI）下确认 `SessionStart` 首次启动时 `lastUserInput` 与状态栏 `statusLine` 的实际显示效果。
- [x] #2 P3 Windows（PowerShell）下的 `setup.ps1` 跨平台安装器（已在 v3.0.0 通过纯 ASCII 无 BOM `setup.ps1` + 零依赖 `scripts/agy-base.mjs` 完整落地）。

## In Progress

- 无。

## 明确不做（防过度工程）

- 不在本仓拷贝或手改 `.claude/` 原件。
- 不为 Antigravity 另写一套 skills / rules / feedback / 独立治理引擎。
- 不复活旧 `v2.2.0-legacy` 的任何空壳部件（`arch-checker.js`、`dfx-validator.js`、`mcp_config.json`、`hook-handlers.js`）。
