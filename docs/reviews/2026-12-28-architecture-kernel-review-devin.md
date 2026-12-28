# Nango V2 架构与内核审查意见（Devin · 第三轮：含 Owner 决策）

- 日期：2026-12-28
- 范围：`packages/kernel`、`packages/runtime`（harness / gateway / 组装入口）、`packages/domains/*` 与内核相关的接缝、`packages/shared` 扩展点契约；对照 V1（`Nango-v1`）的已知问题与本轮用户反馈。
- 方法：逐文件阅读核心代码 + 运行 `pnpm typecheck` / `pnpm test:unit` + 针对性最小复现脚本。所有结论均附代码位置，未验证的推断会显式标注。
- 原则：务实、不过度理论化/工程化；硬边界从严、软风险从宽；不推倒重写。

---

## Owner 决策记录（2026-12-28，第三轮）

以下决策已由 Owner 确认，正文相关章节已按此改写；本轮仍不改代码。

| # | 议题 | 决策 | 影响章节 |
|---|---|---|---|
| D1 | `host.shell.enabled` 默认值 | **`false`**，与 AGENTS.md 硬规则 6 一致；由运维/用户在 Settings 显式开启 | §2.6 |
| D2 | 风险分级 | **只有两级：`low` / `high`**，含义即“是否需要审批”；破坏性写按 `high`。删除 `critical`，`requiresApproval` 并入 `riskLevel` | §2.7 |
| D3 | 会话审批覆盖作用范围 | 仅作用于用户交互式提交的 task（及其同步委托子任务）；**不作用于调度任务**（Schedule / Heartbeat / Webhook / 唤醒） | §2.2 |
| D4 | workingDir 与 authorized_paths 的语义 | **workingDir = 用户为当前会话显式选择的临时读写工作目录**（CLI agent endpoint 可设默认值，建议 `~`），不受 `authorized_paths` 限制；**`authorized_paths` = 所有 agent 的全局可访问目录**，实际能读/写/执行由 agent 的工具列表决定。与 Claude Code / Codex / Gemini CLI / OpenCode / Cline 的模型一致（调研见 §2.1） | §2.1 |
| D5 | MCP 授权语义 | **必须显式授权**：只允许 agent 挂载的 MCP 服务器/工具组；`mcpServers` 与 `toolGroups` 都为空 = 不挂载任何 MCP 工具 | §2.8 |
| D6 | 本地数据库 | **允许删除重建** `nango.db`；迁移合并为单一基线可与批次 2 一起执行 | §4、附录 E |
| D7 | 允许根组成 | `~/Nango/space` 始终在允许根内：允许根 = space（rw）+ workingDir（rw）+ `authorized_paths`（按 ro/rw）；控制目录写保护与 blockedPaths 优先级不变 | §2.1 |

---

## 0. 结论摘要

1. **总体判断不变：不需要推倒重写。** 7 表 SQLite 账本 + `task/run/interaction/inbox/outbox` 主干、文件优先资产、自控 AI SDK 循环、持久化 HITL、崩溃不盲目重放，这些底座与业界实践（OpenClaw Session Lane、Codex / Claude Code 持久化 rollout + 中断回填、Temporal 式持久状态机）一致，能承载 V1 全部功能与规划能力。
2. **本轮新增一个必须立即修的能力性缺陷（P0）**：上下文压缩在**每个 step 都把所有工具结果截到 2,000 字符**，模型从来看不到完整的 `read_file` / SQL / MCP 输出（已用最小脚本复现，见 §2.5）。这对编码 agent 与数据分析是致命的，优先级高于所有重构。
3. **结构性重点仍是“收口”**：持久化（`RunJournal`）与工具调用（`ToolInvoker`）各收口为**一条核心管线**；但根据调研，这条管线需要按“调用来源（origin）”区分策略，存在 5 类合理特例，不能做成一条僵硬路径（§3）。
4. 根据用户反馈校准：
   - **H1 workingDir**：按 Owner 语义保留用户自由选择的临时读写工作目录（与业界一致），服务端只做规范化、blockedPaths 与 critical paths 硬约束（§2.1，D4）。
   - **H2 会话审批覆盖**：**接受用户设计**（用户有最终决定权，可临时改为 `never`）；问题从“设计风险”改判为“**实现缺陷 + 契约文档冲突**”——覆盖值根本没进入安全判定，且未持久化（§2.2）。
5. `host.shell.enabled` 代码默认 `true` 与 AGENTS.md 冲突，Owner 决定改为 `false`（§2.6，D1）。
6. 风险分级收敛为 `low` / `high` 两级（D2）；MCP 改为显式授权（D5）；允许重建数据库（D6）。

---

## 1. 校准对照表

| 编号 | 第一轮判断 | 用户反馈 | 第二轮校准结论 | 优先级 |
|---|---|---|---|---|
| H1 | 客户端 workingDir 成为任意可写根 | workingDir = 用户显式选择的临时读写目录；authorized_paths = 全局可访问目录，能力由工具列表决定 | 与业界一致，保留自由选择；服务端规范化 + blockedPaths 优先 + critical paths 拦截；space 始终在允许根内（D7）；明确 shell 与 CLI agent 的边界 | P1 |
| H2 | 会话覆盖可能被用来绕过 HITL | 用户有最终决定权，允许临时 `never` | 设计接受；但当前**覆盖值从未生效**（UI 与行为不一致）、重启即丢、无审计；需修实现并更新 AGENTS.md 规则 3 | P0 |
| H3 | 路径 Jail 靠参数名嗅探 | 同意 | 维持：统一 `PathJail` 注入 `ToolExecContext` | P1 |
| H4 | 终态非原子，join_all 可能永久挂起 | 基本同意 | 维持：`finishRun` 单事务 + 启动对账 | P0 |
| A1 | Executor 契约漏，双持久化路径 | 基本同意 | 维持：`RunJournal` + executor 返回 outcome | P1 |
| A2 | 工具调用 3 条路径 | 担心统一过死板 | **一条核心管线 + origin 策略**；列出 5 类合理特例 | P1 |
| A3 | Kernel 膨胀 | 单独讨论；迁移后续合并 | 给出“留/迁”清单与机制，不急于执行 | P2 |
| A4 | 策略硬编码 | 后续重点单独讨论 | 只列出**现在不能做错**的约束，避免堵死后续设计 | — |
| A5 | 组装入口在 dev-server | 不确定 prompt 应集中还是分散 | **片段分散、组装集中**（含缓存分层）；组装根 `createRuntime` 是独立且无争议的问题 | P1 |
| A6 | 策略判定缺 userId | 同意 | 维持 | P2 |
| C1 | 外置 blob 后模型读不到全文 | 同意 | 维持：`read_blob` | P1 |
| C2 | 压缩粗糙、破坏缓存 | 修复 | **升级为 P0**：每步截断所有工具结果（§2.5） | P0 |
| C3 | 断线重连丢失进行中会话 | — | 维持：`subscribe(afterSeq)` 续传 | P1 |
| 新 | — | — | `host.shell.enabled` 默认 `true` 与 AGENTS.md 冲突 → 改 `false`（D1） | P0 |
| 新 | — | — | 风险分级三级 + `requiresApproval` 并存 → 收敛为 `low`/`high`（D2） | P0 |
| 新 | — | — | MCP 未配置时默认全授权 → 显式授权（D5） | P0 |
| 新 | — | — | HITL 恢复执行冻结参数时**不重新做策略判定** | P1 |
| 新 | — | — | MCP Tasks（异步工具）未接入 agent loop 的 sleep/wake | P2 |

---

## 2. 硬边界与 P0 问题

### 2.1 H1：workingDir 与可访问目录 —— 按 Owner 语义 + 业界做法校准

**Owner 语义（D4）**
- **workingDir**：用户为当前会话选择的**临时读写工作目录**，在输入框工具栏常驻显示以提醒“这是当前可写目录”，可随时切换；外部 CLI agent 的 endpoint 可配置默认值（建议 `~`）。安全责任由选择它的用户承担一部分。
- **`host.authorized_paths`**：**所有 agent 的全局可访问目录**（`ro` / `rw`）。某个 agent 实际能否读、写、执行，由它工具列表中的 `read_file` / `write_file` / `run_cmd` 决定；没有读工具即不可访问。
- 即“**目录决定在哪里（where），工具列表决定能做什么（what）**”。

**业界做法调研（来源：各项目官方文档，经 context7 检索）**

| 项目 | 工作目录 | 额外可访问目录 | 能做什么 | 工作目录外 | shell / 子进程 | 敏感路径 |
|---|---|---|---|---|---|---|
| Claude Code | 启动目录为会话主工作目录，`/cd` 可移动 | `--add-dir` / `/add-dir`（单会话）+ `permissions.additionalDirectories`（持久） | permission rules + permission mode；额外目录与主目录同规则 | 文件工具拒绝/询问 | OS 沙箱：默认可写 = 工作目录 + 额外目录 + temp | 默认隐藏常见凭据位置；`rm` 对根目录/家目录/工作目录等 critical paths 不可被 allow 规则放行 |
| Codex CLI | `cwd`（明确说明 cwd **不限制读取**） | `writable_roots` / `additionalDirectories` | `sandbox_mode`（read-only / workspace-write / full）× `approval_policy` | 写需审批 | Seatbelt（mac）/ bubblewrap+seccomp（Linux）强制 | 可写根下 `.git`、`.codex` 保持只读 |
| Gemini CLI | 当前项目 workspace | `--include-directories`（最多 5 个）/ `/directory add` | 工具确认 + Trusted Folders（信任某文件夹或其父目录，持久化） | 沙箱内不可见 | Seatbelt / Docker；额外挂载默认 `ro` | 不受信文件夹进入受限 safe mode |
| OpenCode | 项目 Location / worktree | `external_directory` 权限规则（**默认 allow**，可改为 ask/deny） | 按 agent 配置 `read` / `edit` / `shell` 等权限 | 先检查 `external_directory` 再检查 read/edit | shell 检查其工作目录与推断路径 | 靠规则 |
| Cline | IDE 工作区 | — | 自动批准分级：读项目文件 / 读所有文件 / 改项目文件 / 改所有文件 / 安全命令 / 所有命令 | “所有文件”需单独开关 | 明确声明：ignore 规则**不是安全边界**，shell 可绕过 | — |
| OpenHands | 工作区挂载进沙箱 | 挂载配置 | 确认模式 | 沙箱外不可见 | 安全性由部署后端决定：本地进程后端 = 运行用户的全部权限；Docker/K8s 每会话隔离 | 容器隔离 |

**共识**
1. **工作目录由用户自由选择，并在界面上明确可见**；没有一家要求它落在某个预先配置的白名单内（本地个人工具里，选目录的人就是 OS 用户）。→ Owner 的设计与业界一致，**撤回**第二、三轮“workingDir 必须位于 space 或 `authorized_paths` rw 条目内”的建议。
2. **目录（where）与能力（what）分离**：工作目录 + 额外目录决定范围，工具权限/模式决定动作。→ 与 Owner 的“authorized_paths + agent 工具列表”一致。
3. **路径规则只约束文件工具；shell 的隔离靠 OS 沙箱**（Claude Code、Codex、Gemini 都如此；Cline 明确说明 ignore 不是边界）。→ Nango 文档需写明：agent 一旦拥有 `run_cmd`，`authorized_paths` 的 `ro` 与路径 Jail 对 shell 不构成边界。
4. **工作目录内仍保护少数高价值路径**：凭据位置默认隐藏，删除根目录/家目录/工作目录本身被硬拦截，部分项目把 `.git`、自身配置目录设为只读。
5. **团队/服务端场景的隔离来自部署**（OpenHands 的每会话容器），而不是更复杂的目录白名单。

**据此校准后的建议（不新增配置项）**
1. **保留用户自由选择 workingDir**，服务端只做规范化与硬约束：`realpath` 解析、必须存在且为目录；**不能位于 blockedPaths 内，也不能是文件系统根**。选择 `~` 允许（CLI endpoint 默认值），但 UI 给出“当前工作目录为家目录，范围较大”的提示。
2. **blockedPaths 始终优先于 workingDir**（现状已如此），并补齐默认凭据位置：`~/.kube`、`~/.docker`、`~/.config/gh`、`~/.config/gcloud`、`~/.netrc`、`~/.git-credentials`、`~/Library/Keychains`。这样即使 workingDir = `~`，凭据仍不可达。
3. **critical paths 硬拦截**：删除类操作（`delete_file`、以及 `run_cmd` 中可识别的 `rm -r`）的目标若是文件系统根、家目录、workingDir 本身或 `~/Nango/space` 根，一律 `deny`（参考 Claude Code）。
4. **`~/Nango/space` 始终在允许根内（D7，Owner 已确认）**。现状：`SecurityGateway` 只有在 workingDir、agent `allowedDirs`、`authorized_paths` **全部为空**时才回退到 space（`security.ts:174-184`），即一旦选择了 workingDir 或配置了任一 `authorized_paths`，内置文件工具就访问不到 space。改为固定组成：**允许根 = `~/Nango/space`（rw）+ workingDir（rw）+ `authorized_paths`（按 ro/rw）**。space 内的 `config/`、`agents/` 等控制目录仍保持写保护，blockedPaths 仍优先于所有允许根。
5. 工作目录外的访问保持 **deny**（比 Codex/Cline 的“询问”更简单可预期）；用户需要时切换 workingDir 或加入 `authorized_paths`。
6. **文档写明 shell 边界**：`run_cmd` 不受路径 Jail 约束；需要强隔离时，后续为 `run_cmd` 接入 OS 沙箱（macOS Seatbelt / Linux bubblewrap，与 Codex 相同思路，允许写 = workingDir + rw 根），作为可选增强而不是现在的前置条件。团队服务器若需更强隔离，走容器化 sandbox（OpenHands 思路）。
7. **外部 CLI / ACP 编码 agent**：在 workingDir 中启动后，其文件与命令权限由它们自己的权限/沙箱参数决定（如 Codex 的 `sandbox_mode`、Claude Code 的 permission mode），Nango 只负责启动闸门（`host.shell.enabled` + workingDir 规范化与 blockedPaths 检查）。文档写明，并建议 CLI preset 默认使用各自的“工作区可写”模式而非全权限模式。

### 2.2 H2：会话审批覆盖 —— 接受设计，修实现

**用户设计（接受）**：输入框审批模式默认取 agent 配置，用户可在会话内临时覆盖（含 `never`），不改 agent 配置；用户对后果负责。场景合理（例如重跑一串已审过的 skill 操作）。

**但当前实现并未生效**（已核实）
- UI 发送 `approvalMode`（`ChatPanel.tsx:213-244, 292`），网关存入内存 Map（`gateway/server.ts:620-624`）。
- 该值只被传入 `tools.buildToolSet(caps)`（`dev-server.ts:290-293`），而**没有任何 ToolProvider 读取 `caps.approvalMode`**。
- 真正的判定 `SecurityGateway.evaluateToolCall` 读取的是 `replaceGrants` 写入的 agent 配置（`workspace/watcher.ts:63-75`，`security.ts:278-281`）。
- 结论：UI 显示 `never` 时仍然会弹审批；UI 显示 `auto` 而 agent 配置为 `never` 时则不弹。**界面与行为不一致**。此外覆盖值只在内存中，重启/HITL 恢复/重试后语义漂移，且无审计记录。

**建议**
1. 把有效审批模式**固化到 task**：新增 `task.approval_mode`（提交时 = 会话覆盖 ?? agent 配置），HITL 恢复、重试、崩溃恢复都按 task 上的值执行，可审计、可复现。
2. `ToolPolicyRequest` 增加 `approvalMode`（以及 A6 的 `userId/taskId`），`SecurityGateway` 以请求值优先、grant 值兜底。删除 `caps.approvalMode` 这条无效传递。
3. 作用范围（**D3 已确认**）：覆盖只作用于**该用户交互式提交的 task 及其同步委托的子任务**；**不作用于** Schedule / Heartbeat / Webhook / 唤醒等调度任务，它们只看 agent 配置。
4. `never` 仍不能绕过 Layer 1（路径 Jail、敏感路径、显式 deny、domain hard guard）——当前代码已满足，保持。
5. 每次以覆盖值运行时写一条 `run_event`（`policy.approval_mode`），看板/Trace 可见。
6. 同步修改 AGENTS.md 硬规则 3 与 `security-and-guardrails.md`：从“只有 agent 显式配置 `never` 才可跳过”改为“agent 配置或**会话所有者的显式临时覆盖**”。

### 2.3 H3：统一 PathJail

维持第一轮建议（用户已同意）：
- kernel 提供唯一 `PathJail`（合并 `kernel/security.ts` 与 `local-fs` 中重复的 `resolveRealPath / isWithin / BLOCKED_*`），通过 `ToolExecContext.fs.resolve(path, "r" | "w")` 注入，所有触碰宿主机路径的 provider（local-fs、datasource sqlite/文件源、sandbox 挂载、KB/Skills 导入、SSH 的本地 SFTP 路径）必须调用。
- `SecurityGateway` 的参数名嗅探（`security.ts:189`）保留为辅助检查，不再是唯一防线。
- `run_cmd` 的命令文本敏感词检测只是尽力而为（`cd ~ && cat .ssh/id_rsa` 可绕过）。在文档中写明：**一旦开启 `run_cmd`，路径 Jail 对 shell 只具参考意义**；真正隔离需 OS 级沙箱（macOS `sandbox-exec` / Linux bubblewrap 或 Landlock），列为后续可选增强。

### 2.4 H4：终态原子化 + 启动对账

维持（用户基本同意）。核实点：
- 完成路径：agent-loop 自己 `commitStepCheckpoint(taskStatus: completed)`；kernel 若发现仍 `running` 再兜底置 `completed`（`kernel.ts:500-519`）；之后 `handleTaskTerminal`（`kernel.ts:587-630`）在**事务外**写 outbox、join 汇总 inbox、唤醒父任务。
- 崩溃窗口：子任务已终态 → 父任务永远 `sleeping`；`wait_for_join` 无超时（`strategies.ts` supervisor 工具）。

建议：
- kernel 唯一 `finishRun(runId, outcome)`：单事务完成 run/task 状态、outbox、join 汇总、父任务唤醒，事务提交后再 `scheduleTask`。
- `recoverOnBoot` 增加对账：父任务 `sleeping` 且等待的 join 组已全部终态 → 重新发出 `join_group.completed`（dedupeKey 天然幂等）。
- `wait_for` 一律带默认超时（如 24h，可配置），超时进入 inbox 由父任务决定。

### 2.5 C2（升级为 P0）：工具结果被逐步截断到 2,000 字符

**复现**：`compactMessages` 先对**所有** tool-result 做 `toolResultMaxChars = 2000` 截断，再判断是否超预算，且无论是否超预算都返回截断后的消息（`harness/compaction.ts:60-79`）；`prepareStep` 每一步都调用它（`agent-loop.ts:618-642`）。最小脚本：3 条消息、一个 5,000 字符的 `read_file` 结果 → 返回 `compacted: true`，输出被替换为 2,064 字符文本。

**影响**：
- 编码 agent 读文件、数据 agent 看 SQL 结果、MCP 返回 JSON，**在紧接着的下一步就被截断**，模型看到的是半截内容；
- 截断文本声称 “full output in BlobStore”，但 8KB 以下根本未外置，8KB 以上也没有读取工具（C1）——提示是假的；
- 预算 `maxChars = 32_000`（约 8k token）对当代 128k–1M 上下文模型过于激进。

**建议（修复，不做大改）**
1. **最近 N 轮（至少当前 step 与上一 step）的工具结果永不截断**；只截断“已被后续 assistant 消费过且较旧”的结果。
2. 预算改为**按模型上下文窗口的比例**（如 60%），以 provider 返回的 `usage.inputTokens` 作为真实水位；字符估算只作冷启动兜底。agent 配置可覆盖。
3. 截断时引用真实的 `blobRef` 并提供 `read_blob`（C1），否则不写“full output in BlobStore”。
4. 超水位时用 LLM 生成滚动摘要（失败回退到当前确定性摘要），摘要作为一条**尾部消息**而非拼入 system（见 §6 缓存分层）。
5. 补一个回归测试：单个 10KB 工具结果在下一步完整可见。

### 2.6 `host.shell.enabled` 默认改为 `false`（D1）

- 现状：`shared/src/config.ts:31-35` 默认 `true`；文档 `local-tools-ssh-sandbox.md` 写 “code default `true`”；AGENTS.md 硬规则 6 写“默认关闭”。
- 决策：代码默认改为 `false`，同步修正文档。
- 影响面：该开关同时控制 `run_cmd` 是否挂载和外部 CLI agent 是否可启动（`cli/executor.ts:456-462`）。关闭时，UI 选择 CLI agent 或 agent 需要 `run_cmd` 时应给出“请在 Settings 开启本地命令执行”的明确提示，而不是静默缺工具。

### 2.7 风险两级：`low` / `high`（D2）

**现状**：`ToolRiskLevel = "low" | "high" | "critical"`，另有独立的 `requiresApproval` 布尔；`needsApproval` 的条件是 `requiresApproval || critical || ((isWrite || high) && (unattended || !allowWrites))`（`security.ts:287-292`）。结果：`high` 在“有人在场 + `allowWrites: true`”时不审批，与 AGENTS.md“high 一律挂起”不符；`critical` 与 `requiresApproval` 是同一件事的两种写法。

**决策后的模型**：`riskLevel` 只有两级，直接表示“`auto` 模式下是否需要审批”。`isWrite` 保留为独立事实（读写屏障与无人值守规则需要它）。

| 条件（`auto` 模式，Layer 1 已放行之后） | 结果 |
|---|---|
| `riskLevel === "high"`（破坏性写：删除/覆盖、非只读 `run_cmd`、SSH 写类命令、SQL DML/DDL、外部系统变更类 MCP 工具等） | **审批** |
| `isWrite && unattended`（调度/唤醒/子任务中的任何写） | **审批**（硬规则 3 不变） |
| `isWrite && !allowWrites`（agent 未被授予写权限） | **审批** |
| 其它（读操作；有人在场且 `allowWrites` 的普通写，如在 workingDir 内新建/编辑文件） | 放行 |

`approvalMode: "never"`（agent 配置或会话覆盖）跳过以上全部审批，但不跳过 Layer 1（路径 Jail、敏感路径、显式 `deny`、domain hard guard）。

**落地要点**
- 删除 `critical`（现有 2 处改为 `high`）与 `requiresApproval` 字段；`ToolDefinition` / `ToolPolicyRequest` 只保留 `isWrite` + `riskLevel`。
- 风险可以按参数动态判定：`run_cmd`、`run_ssh_command`、SQL 工具由护栏根据命令/SQL 分类返回 `low` 或 `high`（只读命令白名单与 SQL AST 只读判断为 `low`，其余为 `high`），替代当前“`run_cmd` 一律按写处理”。
- MCP 工具：`annotations.destructiveHint === true` → `high`；`readOnlyHint === true` → `low` 且非写；无注解 → 视为写、`low`（有人在场且 `allowWrites` 时放行，无人值守时审批）；服务器/工具组配置可显式覆盖为 `high`。
- 同步修改 AGENTS.md 硬规则 3 的措辞：“`auto` 模式下 `high` 风险调用与无人值守写调用挂起审批……”。

### 2.8 MCP 显式授权（D5）

- 现状：agent 未配置 `mcpServers` / `toolGroups` 时，`hasExplicitScope = false`，获得**全部已启用** MCP 服务器的工具（`mcp-hub/src/index.ts:255-278, 317`）。
- 决策：只允许 agent 挂载的 MCP 服务器与工具组；两者都为空 = 不挂载任何 MCP 工具（包括 Smart 模式下的 `search_tools` / `call_tool`）。
- 落地：删除 `hasExplicitScope` 分支；`call_tool` 执行时也必须校验目标工具在该 agent 的授权集合内（防止通过名称调用未挂载工具）；内置默认 agent（如 supervisor）需要的 MCP 在其 agent 文件中显式列出；UI agent 编辑器中“MCP 为空”提示为“未挂载 MCP”。

---

## 3. A1 + A2：执行路径收口 —— 一条核心管线，按 origin 区分策略

### 3.1 现状：工具调用的实际路径（已核实）

| # | 路径 | 策略判定 | 持久化 `tool.call` | 脱敏/超时 | 问题 |
|---|---|---|---|---|---|
| 1 | agent loop 正常调用 | `toolApproval` 回调内（`agent-loop.ts:529-580`） | 包装 `execute` 内（`:475-528`） | 有 | 判定与执行分在两处 |
| 2 | HITL 批准后恢复 | **无**（`agent-loop.ts:353-420`） | 有 | 有 | 审批与执行可能相隔数小时，期间 deny 规则/授权变更不生效 |
| 3 | MCP Inspector REST | 无（人工发起） | 写 `mcp_tool_history` | 部分 | 合理特例，但脱敏/超时与 1 不一致 |
| 4 | Plan-Execute 合成阶段 | 无工具 | — | — | — |
| 5 | 外部 executor（A2A/CLI/AG-UI/REST） | 无法判定（远端执行） | kernel 代为落盘观测事件 | redact | 合理特例 |

规划中还会增加：Code-Mode `nango.*`、三大测试执行器、Web Auto 驱动、异步 MCP Task。

### 3.2 调研：为什么不能是“一条僵硬路径”

参考业界做法（Claude Code 的统一权限判定 + hooks、Codex 的统一 exec policy + sandbox、Temporal / Restate 的 journaled activity），可以归纳出“**不变量统一、决策按来源**”的模式。Nango 中确有以下合理特例：

| 特例 | 为何需要差异 | 仍必须保留的不变量 |
|---|---|---|
| **人工直调**（MCP Inspector、Verification 测试手动运行、SSH 控制台、数据源预览） | 人本身就是审批者，HITL 无意义；结果写入工具历史/测试报告而非 `run_event` | Layer 1、凭据按 `userId` 解析、超时、输出脱敏、审计 |
| **编排控制工具**（`spawn` / `ask` / `wait_for` / `update_plan` / `handoff`） | 它们改变 run 自身状态（挂起/休眠），不能被读写屏障串行化，也不应走风险审批 | 持久化与原子提交（由 `RunJournal` 负责） |
| **客户端工具**（`propose_page_edit` 等 WS RPC） | 执行端在浏览器；写屏障由人工 Save 完成 | 持久化 `tool.call/result`、超时 |
| **外部 executor 的内部工具** | 在远端/外部进程执行，Nango 只能观测 | 启动闸门、观测事件落盘、redact、HITL 映射（`input_required` → `interaction`） |
| **Code-Mode 脚本内调用** | QuickJS 执行栈无法持久化，**无法在脚本中途挂起等审批** | 每次调用仍走同一管线；需审批时用“**重放 + 记忆化**”：脚本在审批后从头重跑，已完成调用按 `(scriptRunId, callIndex, argsHash)` 从账本取结果（Temporal / Cloudflare Workflows `step.do` 模式）；或运行前对整个脚本做一次性预审批 |
| **异步工具**（MCP Tasks、长 Sandbox） | 调用立即返回句柄，结果经 poller → inbox 唤醒 | 句柄落盘、超时、结果作为不可信数据注入 |

结论：统一的是**一个 `ToolInvoker` 与其不变量**，差异由 `origin` 决定的**策略表**表达，而不是多套实现。

### 3.3 建议接口（最小化）

```ts
type InvokeOrigin = "agent" | "code" | "human" | "test" | "client";

interface ToolInvoker {
  // 唯一入口：解包 call_tool → Layer1 → 审批策略(按 origin) → 落盘 tool.call →
  // 读写屏障(仅 agent/code) → 超时 → 执行 → 脱敏 → 落盘 tool.result
  invoke(call: { name: string; args: unknown; callId: string }, ctx: InvokeContext): Promise<ToolOutcome>;
}

type ToolOutcome =
  | { kind: "result"; output: unknown; isError: boolean }
  | { kind: "needs_approval"; reason: string }      // agent/code origin 才可能返回
  | { kind: "denied"; reason: string }
  | { kind: "async"; handle: AsyncHandle };          // MCP Task / 长 Sandbox

interface RunJournal {                                 // 由 kernel 提供给 executor
  append(events: NewRunEvent[]): RunEventRecord[];
  checkpoint(input: { events: NewRunEvent[]; usage?: TokenUsage }): void;
}
// executor 只返回 RunOutcome；状态迁移、outbox、join、唤醒只在 kernel.finishRun 内发生
type RunOutcome =
  | { status: "completed"; summary: string; usage?: TokenUsage }
  | { status: "failed"; error: string }
  | { status: "waiting"; interactions: NewInteraction[] }
  | { status: "sleeping"; waitFor: WaitForCondition };
```

- AI SDK 的 `toolApproval` 回调只做一件事：调用 `invoker.preflight()` 判定是否挂起；执行统一走 `invoker.invoke()`。
- HITL 恢复路径调用 `invoker.invoke(..., { preApproved: interactionId })`：**跳过审批但重新执行 Layer 1 判定**（修复 3.1 #2）。
- runtime 不再 import `KernelStore`（当前 agent-loop 33 处、strategies 12 处直接调用）。
- 外部 executor 继续 yield `CanonicalEvent`，由 kernel 统一写入 journal；`kernel.ts` 中为外部 executor 写的特殊分支（`staleWakes`、补用户首条消息，`kernel.ts:407-474`）移入一个共享的外部 executor 适配器。

---

## 4. A3：Kernel 边界（供单独讨论）

**判断标准**：kernel 只保留“离开它就无法保证持久性/安全不变量”的东西。

| 保留在 kernel | 迁出到 runtime（同一 DB 文件，各自迁移） |
|---|---|
| 7 张主表 + `BlobStore` | `mcp_tool_history` 及其 CRUD（`store.ts:990-1145`） |
| 状态机迁移（`finishRun` / `suspend` / `requeue`） | FTS5 会话检索与上下文窗口（`store.ts:1145-1358`） |
| `RunJournal`、Step 检查点 | Markdown 导出 |
| LaneScheduler、Inbox/Outbox、恢复与对账 | `schedule_state`（属于 trigger） |
| 7 原语 | |
| `PathJail` + `SecurityGateway` 判定契约 | 具体 domain guards（已在 runtime，保持） |

- 机制：kernel 提供 `registerSchema(namespace, migrations)`，用一张 `schema_migrations(namespace, version)` 表替代单一 `PRAGMA user_version`；runtime 模块各自登记。
- 迁移合并按用户意见延后；届时一次性合并为基线并删除测试库（需再次确认）。
- 目标体量：`store.ts` 从 1,387 行降到约 900 行；`kernel.ts` 去掉所有直接 SQL 与外部 executor 特殊分支。

---

## 5. A4：编排（只列“现在不能做错”的约束）

用户计划单独讨论 Supervisor / 子 agent / Router / Handoff / 同步与异步委托 / 看板 / 唤醒。为不堵死后续设计，当前代码应保持：

1. **策略是 agent 的属性**（agent 定义中的 `strategy: react | plan_execute | ...`），而不是每条消息由 UI 传入；当前 `run.start` 允许客户端传 `strategy`（`gateway/server.ts`），后续应以 agent 定义为准、UI 仅可在 agent 允许时覆盖。
2. **委托 = spawn 子任务**，同步/异步只是 `deliveryMode` 与父任务是否 `wait_for` 的组合；不要为“同步委托”另造执行路径（V1 的教训）。
3. 子任务的独立 `internal` session 设计正确（并行不被父会话 lane 串行），保持；`notify` 子任务共享父会话 lane 的语义需要在讨论中明确。
4. 现存缺口，讨论时一并处理：
   - router 策略未在组装入口注册；
   - plan_execute 用正则从自由文本抽 JSON（`strategies.ts:300-324`），应改结构化输出；
   - 异步 MCP Task 仅 Inspector 可用，未接入 agent loop 的 sleep/wake；poller 只注册了 `a2a`（`dev-server.ts:417`）。

---

## 6. A5：Prompt 组装 —— 片段分散，组装集中

### 6.1 调研结论

主流 agent harness 的共同做法：
- **工具相关的使用说明写在工具自身的 description 中**（随 tools 参数下发，与工具同生共灭）；Claude Code、OpenCode 都是每个工具一份描述文件。
- **系统提示由中心模块组装**，按稳定性分层：基础指令 → 项目/用户指令（AGENTS.md / CLAUDE.md / 记忆）→ 环境与动态上下文；动态部分通常作为消息（如 `<system-reminder>`、environment context）注入，而不是改写 system 前缀，以保护提示词缓存。
- “可用资源目录”（skills、KB、主机、数据源）采用**渐进披露**：只给名称+一句描述，详情由工具按需读取。

### 6.2 对 Nango 的建议

- **分散**：每个 ToolProvider 可选实现 `promptFragment(caps): PromptFragment | null`，返回 `{ id, text, tier: "static" | "session" | "turn" }`。现有 `formatAvailableSkillsPrompt / KbsPrompt / SshHostsPrompt / DataSourcesPrompt` 直接迁为各自 provider 的片段。具体工具用法继续写在 `ToolDefinition.description`。
- **集中**：`PromptComposer` 负责排序、预算与缓存分层：
  - `static`（system 前缀，跨会话稳定）：agent 提示词、工具/资源目录；
  - `session`（system 末尾，会话内冻结）：记忆冻结快照、用户称呼、交接摘要；
  - `turn`（**尾部消息**，不进 system）：工作区上下文（`wsCtx`）、压缩摘要、inbox 数据。
- 当前问题：`wsCtx` JSON 与压缩摘要都拼进 system（`dev-server.ts:398-401`，`agent-loop.ts:584-593`），几乎每轮都使缓存失效，按上表调整即可。

### 6.3 组装根（与 prompt 无关，无争议）

`dev-server.ts` 同时承担依赖装配、prompt 组装、协同编辑工具定义、工具解析。建议拆为：
- `runtime/src/app.ts`：`createRuntime(opts) → { kernel, gateway, start, stop }`，纯装配；
- `runtime/src/harness/prompt-composer.ts`：§6.2；
- `runtime/src/tools/coedit.ts`：`propose_page_edit` / `discard_page_edit`；
- `dev-server.ts` / 将来的 headless daemon / 桌面 sidecar 都只解析参数并调用 `createRuntime`；集成测试也复用它。

---

## 7. C1 / C3 与其他

- **C1**：新增 `read_blob(ref, offset, limit)`（按 `userId` 校验 blob 来源于本人会话），`reconstructHistory` 对外置结果注入 `{ preview, blobRef, hint: "use read_blob" }`。
- **C3**：`session.subscribe({ sessionId, afterSeq })` 先补发已落盘事件再接实时流；服务端为每个活跃 run 缓存当前 step 的增量文本，供晚加入的客户端使用；UI 重连后恢复当前会话而不是清空（`useNangoChat.ts:519-525`）。WS token 改为首帧鉴权或一次性短 ticket，避免出现在 URL/日志中。
- **A6**：`ToolPolicyRequest` 增加 `userId`、`taskId`、`approvalMode`。
- **测试**：`pnpm test:unit` 当前 2 个失败：
  - `primitives-security.test.ts` 使用 Windows 路径，在 POSIX 上 `resolve("D:\\workspace\\repo", "../../etc/passwd")` 落在 cwd 内而被允许——测试不可移植，应按平台构造路径；
  - `workspace.test.ts` 文件监听热重载在 macOS 上超时，需排查 watcher（或测试等待条件）。

---

## 8. 建议执行顺序

| 阶段 | 内容 | 说明 |
|---|---|---|
| 1（立即） | §2.5 工具结果截断修复；§2.2 审批覆盖生效；§2.6 shell 默认 `false`；§2.7 风险两级；§2.8 MCP 显式授权；修复 2 个失败测试 | 改动小、收益大 |
| 2 | §2.1 workingDir 规范化 + blockedPaths 补齐 + critical paths；§2.4 `finishRun` + 对账；§2.3 PathJail | 硬边界 |
| 3 | §3 `ToolInvoker` + `RunJournal`；`task.approval_mode`；迁移合并为基线并重建 `nango.db`（D6）；§6.3 `createRuntime`；§6.2 `PromptComposer` | 在 Code-Mode / 测试平台之前完成 |
| 4 | §4 kernel 瘦身；C1 / C3；A6 | 可与编排讨论并行 |
| 5 | 编排专题（A4）、迁移合并 | 单独讨论 |

---

## 附：对另一份审查意见（`2026-12-28-architecture-kernel-review.md`）的复核与综合

本节在本文独立完成后撰写。对其每个结论做了代码核实，标记为：✅ 核实成立 / ⚠️ 部分成立或需调整 / ❌ 与代码不符 / ⏸ 本轮未独立核实。

### A. 两份审查一致的结论（相互印证，可直接采纳）

| 议题 | 对方 | 本文 | 说明 |
|---|---|---|---|
| 不推倒重写 | §0 | §0 | 一致 |
| 每步截断全部工具结果到 2,000 字符 | §8（P0） | §2.5（P0） | 双方独立发现；修复方向一致：结果在产生时处理、只修剪旧结果、按 `inputTokens` 与模型窗口触发 LLM 摘要、提供回读工具（`read_tool_output` ≈ `read_blob`） |
| 工具执行唯一入口 + 合理特例 | §1 | §3 | 接口几乎相同；对方按“行为主体”划定边界，本文按 `origin` 列特例，结论等价 |
| `host.shell.enabled` 默认值冲突 | B4 | §2.6 | 一致；Owner 已决定 `false`（D1） |
| kernel 领域表迁出、`registerSchema` | §9 | §4 | 一致 |
| Prompt：定义就近、组装集中、按稳定性分层 | §11 | §6 | 一致；对方额外建议“组装预览”UI，赞同 |
| `createRuntime()` 组装根 | §11 | §6.3 | 一致 |
| Agent YAML `strategy` 被忽略、router 未注册、plan_execute 正则解析 | B7/B8 | §5 | 一致 |

### B. 对方发现、本文遗漏且核实成立（应纳入）

1. ✅ **对话记录与 UI 事件混用（对方 §3）**：`tool.call` 在执行时落盘（seq 早），同 step 的 assistant 文本在 `onStepEnd` 落盘（seq 晚），`reconstructHistory` 回放时顺序错乱、并行调用被拆成多条 assistant 消息；reasoning 与 provider metadata 不回放。在 HITL 恢复（跨 run 重建）时，对开启 extended thinking 的 Anthropic 模型、OpenAI Responses reasoning 等会出错或降质。**采纳**：每步持久化 AI SDK 原生 `step.response.messages` 作为权威对话记录。补充一点：大工具结果在该记录中以 `blobRef` 引用，避免与 `tool.result` 事件重复存储。
2. ✅ **空闲会话不会被唤醒（对方 §5）**：`continue` 子任务结果只在父任务 `sleeping` 且 `waitFor` 匹配时唤醒（`inbox-outbox.ts` `enqueue`），父 run 已结束则结果滞留到用户下一条消息。这是 always-on 的核心缺口。**采纳**其 inbox 分级 + `SessionWaker`（防抖、去重、`unattended`、频率与 token 预算、防环）方案；`notify` 子任务改用独立 internal 会话也赞同。
3. ✅ **outbox 永不投递（B1）**：runtime 从未调用 `registerDeliveryChannel`，`desktop` 通道的 outbox 永久 `pending`。小改动、应立即修（注册 WS 推送通道）。
4. ✅ **MCP 默认全授权（B3）**：agent 未配置 `mcpServers` / `toolGroups` 时获得全部已启用服务器的工具（`mcp-hub/src/index.ts:255-278`），与 skills/KB/SSH/数据源的显式绑定语义不一致。**已按 D5 决策**：显式授权，空 = 禁用（§2.8）。
5. ✅ **`ask` 的答案以用户消息注入且未绑定 `toolCallId`（对方 §4）**：恢复时非审批类交互被拼成用户消息（`agent-loop.ts:353-420` 的 else 分支）。**采纳**“一切人类介入 = 延迟工具结果”的契约；交互形态（A2UI / WebMCP）留待专题。
6. ✅ **`maxSteps` 默认值不一致（§12）**：schema 默认 30、loop 兜底 12（`agent-loop.ts:300`）。小项，统一常量。
7. ✅ **`auto` 模式下交互式 high 写操作不审批（B5）**：`needsApproval` 在“有人在场 + `allowWrites: true`”时放行 high（`security.ts:287-292`），与 AGENTS.md“high/critical 一律挂起”不符。**已按 D2 决策**：风险只有 `low` / `high` 两级，`high` = 需要审批，破坏性写按 `high`；普通写为 `low`，由 `isWrite` + `unattended` / `allowWrites` 规则决定是否审批（§2.7）。
8. ⏸ B9（调度 workflow/test_suite 目标运行时报错）、B10（A2A 超时唤醒误判失败）、B13（probe SSRF、凭据 serviceType、unlock、流式脱敏、`0700`）、B14（注释旧路径）：本轮未逐项独立核实，描述合理，建议按其附录排期并在修复时补测试确认。

### C. 对方结论与代码不符或需调整

1. ❌ **审批模式临时覆盖“已按会话覆盖 → agent 配置 → auto 生效”（对方 §6）**：与代码不符。`dev-server.ts:290-293` 的解析结果只写进 `buildToolSet(caps)`，没有任何 ToolProvider 读取 `caps.approvalMode`；`SecurityGateway.evaluateToolCall` 只读 `replaceGrants` 写入的 agent 配置（`security.ts:278-281`），`ToolPolicyRequest` 也没有 `approvalMode` 字段。因此**覆盖从未生效**，UI 显示与实际行为不一致。双方都接受这个设计，但它是需要修复的缺陷，不是“仅剩文档小项”（见本文 §2.2）。另外，“重启后回落到 agent 配置是更保守方向”不一定成立：agent 配置为 `never`、用户临时改为 `auto` 时，回落反而更宽松——这也是本文建议把有效值固化到 `task.approval_mode` 的原因。
2. ⚠️ **“工具声明 effects、护栏集中决策”作为路径安全主方案（对方 §2）**：方向好（集中视图、按效果类型挂检查器、便于做 V1 式节点图），但单靠事前声明有缺陷：`effects(args)` 与实际 I/O 可能不一致（声明了 A，实现打开了 B），外部 MCP 工具无法自描述。**综合建议**：
   - 文件系统隔离以**使用点强制**的 `PathJail`（`ctx.fs.resolve`）为底线（本文 §2.3）；
   - `ToolEffect` 声明用于**策略决策与可视化**（风险分级、SQL 只读、SSH 命令分级、网络/SSRF、审批理由）；
   - 分步落地：先覆盖已有硬编码守卫的内置工具（fs、`run_cmd`、ssh、datasource），MCP 工具用服务器配置 + annotations 兜底，不要求一次性全量改造。
   - `run_cmd` 的命令分级只能对一小份已知只读命令白名单可靠；其余一律按写处理。
3. ⚠️ **批次 A 范围过大（对方 §15）**：把 Invoker、effects、`llm.messages`、压缩修复、kernel 瘦身、迁移合并打进一次删库批次，风险集中、周期长。2,000 字符截断、outbox 未注册、审批覆盖不生效、`maxSteps` 不一致等都是**不需要 schema 变更**的小补丁，应先于批次 A 立即修复。

### D. 对方未覆盖、本文认为必须保留的项

| 项 | 本文位置 | 理由 |
|---|---|---|
| workingDir 无服务端校验（任意目录成为可写根） | §2.1 | 硬边界；对方全文未提及 workingDir |
| 任务终态非原子 → join_all 父任务可能永久 sleeping；`wait_for` 无超时 | §2.4 | 持久性硬边界；对方未提及 |
| HITL 恢复执行冻结参数时不重新做 Layer 1 判定 | §3.1 #2、§3.3 | 安全；Invoker 设计应显式包含 |
| 外部 CLI 编码 agent 不受 Nango 路径 Jail / 审批模式约束，需文档写明 | §2.1 | 与 workingDir 产品语义直接相关 |
| WS 断线重连清空会话、无 `afterSeq` 续传；token 在 URL | §7 C3 | 多端 / 长任务体验 |
| 2 个失败的单元测试（Windows 路径不可移植、watcher 超时） | §7 | 质量门禁当前为红 |

### E. 综合后的优先级（取代本文 §8 与对方 §15 的单独排序）

| 批次 | 内容 | 是否需要删库 |
|---|---|---|
| **0 · 立即小补丁** | 2,000 字符截断（最近结果不截断 + 预算按模型窗口）；审批覆盖真正进入 `SecurityGateway`（仅交互式 task）；注册 outbox 投递通道；`maxSteps` 常量；MCP 显式授权（D5）；`host.shell.enabled = false`（D1）；风险两级（D2）；修 2 个失败测试 | 否 |
| **1 · 硬边界** | workingDir 规范化 + critical paths 拦截 + 补全 blockedPaths（D4）+ space 始终在允许根内（D7）；`finishRun` 单事务 + 启动对账 + `wait_for` 默认超时；`PathJail` 使用点强制；HITL 恢复重新做 Layer 1 判定 | 否 |
| **2 · 执行收口（删库重建，D6 已允许）** | `ToolInvoker`（origin / 可挂起 vs 预检授权）+ `RunJournal` + `finishRun`；原生对话记录 `llm.messages`；结果外置 + `read_blob`；`task.approval_mode`；kernel 领域表迁出 + 迁移合并为基线 | **是（已允许）** |
| **3 · Always-on 与组装** | inbox 分级 + `SessionWaker` + Heartbeat；`ask` 改为延迟工具结果；`createRuntime` + `PromptComposer`（含预览）；WS `afterSeq` 续传 | 否 |
| **4 · 专题** | 编排（supervisor / 委托 / router / handoff / 看板）；HITL 交互形态（A2UI / WebMCP）；`ToolEffect` 声明与护栏节点图 | — |
| 之后 | 测试平台、Code-Mode（预检授权清单为默认，重放记忆化为后续选项）、Artifacts | — |

### Owner 决策状态

第三轮已全部确认，见文首“Owner 决策记录”（D1–D6）。仍待后续专题讨论的事项：编排（A4）、HITL 交互形态（A2UI / WebMCP）、kernel 瘦身细节（A3）、`ToolEffect` 声明与护栏节点图。
