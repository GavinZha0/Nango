# Nango V2 架构与内核审查意见（校准版）

- 日期：2026-12-28
- 范围：`packages/kernel`、`packages/runtime`（harness / tools / guardrails / gateway / dev-server）、与 V1（`Nango-v1`）的差异与规划功能承载能力
- 性质：审查意见稿，供 Owner 审阅；除文档漂移同步外，本轮**不改代码**
- 证据格式：`文件:行号` 以本次审查时的代码为准

---

## 0. 总体结论

**不需要推翻重写。** 内核骨架（task / run / run_event / interaction / inbox / outbox、先持久化后执行、单事务步骤检查点、不盲目重放、去重 inbox、`join_all` 单次唤醒、`userId` 隔离、严格单向依赖、kernel 零三方依赖）与业内优秀实践（pi-agent-core、OpenCode、Codex、Claude Code、OpenClaw）一致。

需要修的是 **kernel 与 runtime 之间的接缝**，按 Owner 反馈重新排序如下：

| # | 问题 | 校准后结论 | 优先级 |
|---|---|---|---|
| 1 | 工具执行无唯一入口 | 确认，且是设计初衷被破坏；给出"何时允许第二路径"的判定规则 | **P0** |
| 2 | 安全策略靠工具名/参数名猜测 | 确认；方案调整为"事实就近声明、决策集中在护栏、视图集中展示"，保留 V1 式检查点视图 | **P0** |
| 3 | 事件流与 LLM 对话记录混用 | 确认，需修复 | **P0** |
| 4 | `ask` 结果以用户消息注入 | 确认为 V1/CopilotKit 遗留形态；交互形态（A2UI / WebMCP）后续讨论，但底层"延迟工具结果"契约可先定 | P1（契约）/ 待讨论（形态） |
| 5 | 无空闲会话自动唤醒 | 确认，always-on 的核心缺口；本文给出完整方案 | **P0** |
| 6 | 审批模式临时覆盖 | **撤回"绕过 HITL"判定**：属设计内的会话级临时覆盖；仅剩文档与小幅加固建议 | P2 |
| 7 | 编排策略浅 | 规划中能力，后续单独调研；本文仅给调研方向与约束 | 后续专题 |
| 8 | 上下文压缩为占位实现 | 确认，且发现一个**严重缺陷**：每步都把所有 >2000 字符的工具结果截断 | **P0** |
| 9 | kernel 边界被领域逻辑渗透 | 确认，需改进 | P1 |
| 10 | 迁移脚本 | 后续合并，与 P0 的 schema 变更同批处理 | P1 |
| 11 | dev-server 承担组装根 + 提示词分散 | 同意拆分；给出"定义就近、组装集中、可预览"的提示词方案 | P1 |
| 12 | `maxSteps` | 已确认：agent schema 默认 30，但 loop 兜底仍为 12，需统一 | P2 |
| 13 | 文档漂移 | 本轮已同步（见第 13 节） | 已处理 |
| 新 | `host.shell.enabled` 代码默认 `true`，与 AGENTS.md 硬规则 `false` 冲突 | 已决策：默认 `false`（附录 C1） | P1 |
| 新 | 通知 outbox 无已注册投递通道，永不送达；MCP 未配置时默认全授权 | 见附录 B（B1）、附录 D（B3） | **P0/P1** |

贯穿全文的一个原则（同时回答第 2、11 条的"集中 vs 分散"困惑）：

> **定义就近，决策集中，视图集中。**
> 工具/领域模块只声明"事实"（我访问什么资源、我需要什么提示词片段）；护栏模块与提示词组装器集中做"决策"（是否放行、如何排序与预算）；UI 从集中注册表生成"视图"（护栏节点图、提示词预览）。

---

## 1. 工具执行唯一入口（P0）

### 现状
`SecurityGateway.evaluateToolCall` 只挂在 agent-loop 的 `toolApproval` 上；`ToolRegistry` 的 `execute` 直接调用 `provider.invoke`。旁路或各自零散调用网关的位置：

- `packages/runtime/src/gateway/routes/mcp.ts:109`：MCP Inspector 直接 `mcpHub.callTool` / `invokeDirect`
- `packages/runtime/src/gateway/routes/datasources.ts:67`、`packages/runtime/src/dev-server.ts:194`、`packages/domains/executors/src/cli/executor.ts:471`：各自调用 `evaluateToolCall`
- HITL 恢复路径：审批通过后由 agent-loop 直接执行冻结的调用
- 规划中的测试 Runner、Code-Mode、MCP Apps iframe 调用目前没有约束，大概率再开新路径（即 V1 的"多执行路径"问题）

### 关于"强求统一会不会过于死板"——判定规则
统一的对象是**"代表 agent 或自动化执行的有副作用/有外部访问的动作"**，而不是所有 I/O。按"谁是行为主体"划分：

| 场景 | 是否必须走 `ToolInvoker` | 理由 |
|---|---|---|
| Agent loop 调用工具 | 必须 | 核心路径 |
| 自动化：调度、测试 Runner、Code-Mode 脚本、外部 executor 回调、唤醒 turn | 必须（`unattended`） | 无人值守，正是护栏最需要生效的地方 |
| 控制面工具：`spawn` / `update_plan` / `ask` / memory | 必须，但效果为 `control`、风险 `none` | 不审批，但统一 trace / 审计 / 超时 / 取消 |
| 人在 UI 上调用某个 agent 工具（MCP Inspector、SQL 试运行、Skill 试运行） | **建议走**，`origin: "inspector"`，审批视为已由操作者本人给出 | 复用 Layer 1 硬约束、脱敏、大结果外置、历史记录；现在的 `saveMcpToolHistory` 即可变为 Invoker 的通用审计 |
| 人在 UI 上管理资产：编辑 agent/skill/KB 文件、浏览 workspace、配置 MCP/SSH/数据源、凭据 CRUD | **不走**，走领域服务 + REST 鉴权 + 路径约束 | 这不是"工具调用"，而是资产管理；强行建模为工具会很别扭 |
| 交互式流：人用的 SSH 终端（PTY）、日志 tail、Canvas 实时渲染 | **不走** | 长连接双向流，不是请求/响应式调用；由领域服务自己做鉴权与主机约束 |
| LLM 调用、Embedding、ASR/TTS | 不走 | 不是工具；由 `llm` 模块统一（后续可加 usage/cost 埋点） |
| MCP 反向请求（sampling / elicitation） | 不走 Invoker，但走同一套 interaction / LLM 通道 | 方向相反，本质是"外部请求我们的 LLM/用户" |

**真正需要"第二种模式"的地方不是第二条路径，而是 Invoker 的两种挂起语义**：

- **可挂起（suspendable）**：agent loop——需要审批时持久化 interaction，run 进入 `waiting`。
- **不可挂起（non-suspendable）**：Code-Mode 脚本、测试断言执行、Inspector——执行中的 JS/WASM 栈无法持久化，因此"需要审批"必须转为**预检授权**：脚本/测试计划在启动时声明所需能力清单（manifest），启动前一次性审批；运行中每次调用仍经 Invoker 校验"在授权清单内"，超出直接 `deny`（不挂起）。

这样既不死板，也没有绕过点。

### 建议接口（草图）
```ts
// packages/runtime/src/tools/invoker.ts
interface InvokeCtx {
  userId: string; sessionId: string; taskId: string; runId: string; agentId: string;
  origin: "agent" | "automation" | "test" | "workflow" | "inspector" | "client";
  unattended: boolean;
  suspend: "interaction" | "deny";     // 可挂起 vs 预检授权
  grant?: CapabilityGrant;            // 预检授权清单（workflow/test）
  signal: AbortSignal;
}
interface ToolInvoker {
  invoke(ctx: InvokeCtx, call: { toolCallId: string; name: string; args: unknown }): Promise<ToolOutcome>;
}
// 固定管道：resolve → effects → guardrail decide → (suspend|deny) → persist tool.call
//          → execute(timeout, abort) → sanitize/redact → externalize large → persist tool.result → trace
```
`ToolRegistry` 只负责"有哪些工具、给模型看什么 schema"；执行一律回到 Invoker。AI SDK 的 `toolApproval` 只是 Invoker 决策结果在 agent loop 中的映射，而不再是唯一的安全挂载点。

---

## 2. 安全策略：集中视图 vs 就近定义（P0）

### 现状问题
- 领域守卫按工具名硬编码（如 `run_ssh_command`、`extract_dataset_by_sql`，见 `packages/runtime/src/guardrails/index.ts`）；新增工具或 MCP 工具同名/改名即失效。
- 路径隔离按参数键名扫描 `path/targetPath/from/to/cwd`（`packages/kernel/src/security.ts`）：KB/MCP 工具的业务字段 `path` 会被误拒，而 `file`/`dir`/`src` 可以逃逸。
- `run_cmd` 的敏感目录判断为子串匹配（`security.ts:235` 附近），易误报也易绕过。

### Owner 关切
希望像 V1 一样以"一次完整的用户—agent 对话流程"为主线，把安全检查集中管理，并用节点图展示各检查点与配置；担心守卫散落到各工具后从安全视角看太分散。

### 校准后的方案：工具声明事实，护栏集中决策
把"守卫"拆为两类东西：

1. **事实（Facts）——就近声明**：工具只回答"这次调用会碰什么"，不做放行判断。
   ```ts
   interface ToolEffect {
     kind: "fs" | "proc" | "ssh" | "db" | "net" | "credential" | "control";
     target: string;          // 绝对路径 / host / datasourceId / URL
     mode: "read" | "write" | "exec";
     detail?: unknown;        // 如 SQL 文本、命令行，供护栏分析
   }
   interface ToolSpec { effects(args: unknown, ctx): ToolEffect[]; baseRisk?: RiskLevel }
   ```
   MCP 外部工具无法自描述时，由 MCP Hub 按服务器配置给出默认效果（`net` + `annotations.readOnlyHint/destructiveHint`）。

2. **决策（Checks）——集中在 guardrails 模块**：按**效果类型**而非工具名挂检查器，全部注册到一个护栏注册表：
   ```ts
   interface GuardCheck {
     id: string;                    // "fs.path-jail", "db.sql-readonly", "ssh.command-policy", "net.ssrf"
     checkpoint: 1 | 2 | 3 | 4 | 5; // 与现有五检查点管道一致
     stage: "hard" | "policy";
     appliesTo: ToolEffect["kind"][];
     configKey?: string;            // 对应 settings/policies 中的配置
     evaluate(effect, ctx): Verdict | null;
   }
   ```
   SQL AST 分析、SSH 命令分级、SSRF 防护、路径约束这些"领域安全知识"仍住在 `guardrails/` 下（安全视角完整），只是输入从"工具名 + 猜参数"变成"结构化效果"。

3. **视图（View）——集中展示**：UI 的护栏页从注册表生成 V1 式节点图：五个检查点 → 每个检查点下的 checks → 每个 check 的配置与最近命中记录（来自 `policy.denied` / interaction 事件）。

这同时满足"从工具角度紧密相关"（工具只写 `effects()`，几行）和"从安全角度集中"（所有判断、配置、可视化都在护栏模块）。业内对照：Claude Code 的权限规则集中在 settings（`Bash(git:*)`、`Read(path)`），工具只提供可匹配的说明符；OpenCode 的 `permission` 配置集中按类别（edit/bash/webfetch）；Kubernetes admission 中资源声明事实、准入控制器集中决策。

---

## 3. 对话记录与事件流分离（P0，确认修复）

### 现状
`packages/runtime/src/harness/agent-loop.ts` 的 `reconstructHistory` 从 UI 事件（`text.message` / `tool.call` / `tool.result`）反推 `ModelMessage[]`：

- **顺序错乱**：`tool.call` 在执行时写入（seq 较早），同步骤文本在 `onStepEnd` 写入（seq 较晚）；回放后文本出现在工具调用之后，且每个调用各成一条 assistant 消息。
- **信息丢失**：reasoning、thinking 签名、`providerOptions`/provider metadata 不回放。Anthropic extended thinking + 工具、OpenAI Responses reasoning items 在多轮时会报错或降质。

### 建议
- 每步在 `onStepEnd` 把 `step.response.messages`（AI SDK 原生 `ModelMessage`，含 reasoning part 与 provider metadata）作为一条 `llm.messages` 事件写入 `run_event`，作为**权威对话记录**；用户输入同样以 `ModelMessage` 形式存一份。
- UI 事件（`text.delta`、`tool.call`、`tool.result` 等）保留，仅用于展示、审计与 FTS。
- `tool.call` 的"执行前持久化"保留（崩溃恢复依赖它）；恢复时为未配对调用合成 `tool` 消息即可。
- 压缩水位线、HITL 恢复、inbox 注入都以对话记录为准，不再依赖 `historyEventIds` 下标对齐。
- 业内对照：pi-agent-core 以 AgentMessage JSONL 为会话真源；OpenCode 用 message + parts 表；Codex 的 rollout JSONL 存原生 ResponseItem。三者都"存模型原生消息，UI 派生"。

Schema 影响：不新增表即可（新增事件类型），但需清理旧测试数据（见第 10 节）。

---

## 4. `ask` / HITL 问答（契约先行，形态后议）

### 现状
`ask` 只在 supervisor 策略的编排工具集中暴露（`packages/runtime/src/harness/strategies.ts:114`），返回 `{interactionId}` 作为工具结果；用户回答后在恢复时以**用户消息**注入，且未绑定 `toolCallId`。这是 V1 CopilotKit `useHumanInTheLoop` 模式的直接移植：模型难以把答案对应到提问，且用户/外部内容以指令身份进入上下文。

### 可以先定的底层契约（与 UI 形态无关）
- **一切人类介入 = 延迟工具结果（deferred tool result）**：interaction 绑定 `toolCallId`，run 挂起；回答作为该工具调用的 `tool-result` 返回。审批（approve/deny）已经是这个形态，`ask` 应与之统一。
- 持久化、重启后存活、`assertInteractionOwner` 校验保持不变。

### 交互形态候选（后续专题讨论）
| 方案 | 适合场景 | 要点 |
|---|---|---|
| A2UI 表面 | 表单、选择、计划确认、富交互 | agent 产出 A2UI 组件描述作为 interaction payload，用户的 `userAction` 作为工具结果；与 Canvas / Artifact 的 A2UI 目录复用 |
| WebMCP / client tool | 与前端页面状态强相关的操作（共编辑、页面选择） | 现有 `client_tool.request/result` 通道；需补持久化（用户离线时降级为 interaction） |
| 纯文本问题 | 简单澄清 | 最小 payload，同样走延迟工具结果 |

建议讨论时以"三种形态共用一个延迟工具结果契约"为前提，避免再次出现多条交互路径。

---

## 5. 空闲会话自动唤醒与 always-on（P0，完整方案）

### 现状缺口
- `deliveryMode: "continue"` 的子任务结果进入父会话 inbox，只有父任务处于 `sleeping` 且 `waitFor` 匹配才唤醒（`packages/kernel/src/inbox-outbox.ts`）。父 run 已结束时，结果滞留到用户下一次发消息。
- 运行中只 drain `source=steering`；其它 inbox 只在 run 启动时以 `read_inbox` 注入。
- 无 HeartbeatTrigger、无 webhook/file-watch 触发器实现；`deliveryMode: "notify"` 子任务复用父会话 lane（`packages/kernel/src/primitives.ts:33`），会排在父任务后串行。

### 方案
**(1) Inbox 条目分级（决定"是否需要 LLM 回合"）**

| 类别 | 例子 | 会话空闲时的处理 |
|---|---|---|
| `steering` | 用户在运行中插话 | 运行中在 `prepareStep` 注入；空闲时等同 followup |
| `followup` | 用户排队的下一条消息 | 立即开新 turn |
| `event.wake` | `continue` 子任务结果、join 完成、外部 agent 回调、webhook、需要处理的调度事件 | 防抖后开**唤醒 turn** |
| `event.notify` | `notify` 子任务结果、纯状态变化 | 只写 outbox 通知 + 看板，不开 LLM 回合 |

**(2) 内核唤醒器（`SessionWaker`，属于 kernel，纯机制）**
- 触发点：`InboxManager.enqueue` 事务提交后；以及启动恢复时扫描"空闲且有未读 wake 条目"的会话（inbox 是持久的，崩溃不丢唤醒）。
- 条件：会话无 running/queued/waiting 任务，且存在未读 `event.wake`。
- 合并：同一会话同一时刻最多一个唤醒任务（dedupe key `wake:<sessionId>:<inboxHighWatermark>`）；防抖窗口（如 2–5 秒）合并批量到达的子任务结果。
- 提交：创建 `task(kind="wake", unattended=true, goal=系统合成的简短说明)`；executor 启动时照常经 `read_inbox` + `formatInboxAsData()` 注入，内容仍是**不可信数据**，不是指令。
- 若会话正 `waiting_interaction`：不唤醒，只累积；交互解决后的恢复 run 会一并 drain。

**(3) 护栏与预算（runtime 策略，可配置的少量选项）**
- 唤醒 turn 一律 `unattended`：写操作按现有规则进入持久审批 + 通知，不会无人值守地执行高危动作。
- 每会话唤醒频率上限与每日 token 预算；唤醒 turn 自身产生的事件不再触发唤醒（防环），子任务链设深度上限。

**(4) Heartbeat（OpenClaw 实践）**
- `HeartbeatTrigger` 按间隔向指定的 always-on 会话投递 `event.wake`，携带 `HEARTBEAT.md`（workspace 文件，用户维护的巡检清单）。
- 无事可做时 agent 回复约定标记（如 `HEARTBEAT_OK`），该回合从对话记录中折叠/丢弃，避免心跳污染上下文与消耗缓存。

**(5) 子任务 lane**
- `notify` 子任务也使用独立 `internal` 会话，使其与父任务并行；结果通过 inbox 回到父会话。

这套机制同时支撑：异步长周期任务（外部 agent / MCP Tasks 完成后回调唤醒）、调度触发后的跟进、多 agent 并行汇总、以及无人值守巡检。

---

## 6. 审批模式临时覆盖（撤回原判定）

已按 Owner 说明重读：

- 打开 agent 对话时，输入框工具栏默认值取自 agent 配置（`packages/ui/src/components/ChatPanel.tsx:242`）。
- 用户可临时切换 `auto`/`never`，随 `run.start.approvalMode` 发送（`packages/runtime/src/gateway/server.ts:620`），仅在内存中按会话覆盖，不修改 agent 配置。
- 解析顺序为"会话覆盖 → agent 配置 → `auto`"（`packages/runtime/src/dev-server.ts:290`）。

这是设计内的、由会话所有者本人发起的临时决定，**不构成绕过**。原 P0 判定撤回。剩余建议（均为小项）：
- **文档**：AGENTS.md 的硬规则 3 只写了"agent 显式配置 `never`"，未提及会话临时覆盖，需补一句（已决策同意补充，见附录 C3）。
- **语义确认**：覆盖仅存内存——进程重启后，恢复执行的任务回落到 agent 配置（更保守方向，可接受）；调度/唤醒等无人值守会话不会继承覆盖（正确）。
- **可选加固**：`never` 下 Layer 1 硬约束与显式 `deny` 规则仍生效（`security.ts:278` 之前已判定），无需改动；如希望"灾难性操作"在 `never` 下也拦截，应通过显式 `deny` 规则表达，而不是改审批模式语义。

---

## 7. 编排策略（后续专题）

Owner 说明 plan / supervisor 尚在规划。本文只给后续调研的约束与方向：

- **约束**：策略不应成为与 agent loop 平行的第二套执行路径；所有工具调用仍经 Invoker（第 1 节），所有挂起仍是 interaction / waitFor。
- **调研对象**：Claude Code 子代理（Task 工具 + TodoWrite，编排即工具）；OpenAI Agents SDK handoffs；Anthropic "orchestrator-workers / evaluator-optimizer" 模式；LangGraph supervisor；OpenClaw 多会话协作。
- **初步倾向（待验证）**：
  - react / supervisor / router 收敛为"同一个 loop + 不同角色预设（系统提示 + 被授予的编排工具）"；
  - 真正需要确定性驱动的 plan_execute（DAG、依赖、重试）交给 Code-Mode 脚本或一个小型计划执行器，计划经 `plan_confirm` 交互确认后执行。
- 当前 `plan_execute` 的已知缺陷（供专题参考）：正则解析 JSON；全部步骤并行无依赖；子任务只拿到"Execute plan step: title"；汇总阶段丢失 agent 系统提示与工具。

---

## 8. 上下文压缩（P0，含严重缺陷）

### 严重缺陷（新发现）
`compactMessages` 在**每次** `prepareStep` 都执行，且 Tier 1 无条件把所有 >2,000 字符的工具结果截断（`packages/runtime/src/harness/compaction.ts` 中 `trimmed` 的计算不受总量阈值约束，`agent-loop.ts` 的 `prepareStep` 直接返回该结果）。由于工具结果在下一步才第一次被模型看到，**模型实际上永远看不到任何工具结果超过 2,000 字符的部分**——读文件、KB 文档、SQL 结果、MCP 返回都受影响。截断提示写着 "full output in BlobStore"，但压缩并未外置，模型也没有工具可以读取。

### 其它问题
- Tier 2 是非 LLM 摘要：每条消息截取 160 字符拼成 digest；再次压缩时旧 digest 又被截断，信息快速衰减。
- 阈值按字符数（默认 32,000），不看模型上下文窗口，也不看已知的 `usage.inputTokens`。
- 水位线用 `compactedCount` 映射 `historyEventIds` 下标，但 inbox/steering 注入的消息没有 event id、一次工具调用对应两条消息，映射错位（第 3 节修复后自然消失）。

### 建议（对照 Claude Code / OpenCode / Codex 的实践）
1. **结果预算在产生时处理（Invoker 层）**：超过预算（如约 8K tokens）的工具结果外置到 BlobStore，模型拿到"头部 + 尾部 + `blobRef` + 总大小"；提供 `read_tool_output(blobRef, offset, limit)` 工具按需读取。
2. **旧工具结果修剪（prune）**：只修剪 K 个回合之前的工具结果为存根（保留调用与 `blobRef`），最近回合原样保留（OpenCode 的 prune 做法）。不在每步重写最新结果。
3. **LLM 摘要（compact）**：触发条件为"上一步实际 `inputTokens` ≥ 模型窗口 × 比例（如 0.8）"；用一次独立模型调用生成结构化摘要（目标、已做决定、涉及文件/资源、未完成事项、关键事实）；以 `compaction` 事件写入对话记录；保留最近 N 个回合原文。
4. **模型窗口元数据**：在 `llm` provider 目录中为每个模型记录 `contextWindow`（缺省保守值），供触发判断。
5. 手动 `/compact` 与压缩可视化（UI 显示"已压缩至何处"）作为后续体验项。

---

## 9. kernel 边界（P1）

### 现状
- kernel schema 内含领域表：`mcp_tool_history`、`schedule_state`、`session_message_fts`（`packages/kernel/src/db/schema.ts`）。
- `KernelStore.appendRunEvent` 内硬编码 FTS 同步（`packages/kernel/src/store.ts:571-592`）。
- kernel 硬编码 `desktop` outbox 通道与通知 payload；`executeTask` 中有外部 executor 专属逻辑（陈旧唤醒消费、外部事件落库）。
- runtime 中约 70 处直接访问 `kernel.store.*`；`packages/runtime/src/triggers/schedule-trigger.ts:320` 自行开 `db.tx` 手工建 session + task。

### 建议
- kernel 提供 `registerSchema(owner, ddl)`（或 runtime 自有迁移列表），领域表归 runtime / domains 所有。
- FTS 改为 runtime 订阅事件写入（或由 kernel 暴露通用 `onEventsCommitted` 钩子，runtime 在同一事务内写入）。
- 通知渠道与 payload 由 runtime 注册的 `DeliveryChannel` 决定，kernel 只写"谁、什么事件、关联哪个 task"。
- executor 差异下沉到 executor 自身；kernel 只负责通用的 run 驱动（持久化事件、检查点、挂起/唤醒）。
- runtime 通过 kernel 门面 API（`submitTask`、`createSession`、`scheduleTask` 等）操作，`store` 只读查询可保留；禁止 runtime 自行开 kernel 事务拼状态。

---

## 10. 迁移脚本（P1，后续合并）

同意后续合并。建议与第 3、8、9 节的 schema 变更**同一批**处理：合并为单一 v1 schema，领域表迁出 kernel，删除重建本地测试数据（按 AGENTS.md，执行前需 Owner 确认）。

---

## 11. 组装根与提示词管理（P1）

### 现状
`packages/runtime/src/dev-server.ts`（466 行）同时承担：目录解析、各模块实例化、工具 provider 构造、执行器注册、system prompt 组装（`resolveSystem`，约 350–405 行）、共编辑工具定义。各领域的提示词函数分散在 `skills/provider.ts`、`kb/provider.ts`、`domains/ssh/src/provider.ts`、`domains/datasource/src/provider.ts`、`domains/executors/src/hub.ts`。

### 业内做法
- **Claude Code**：每个工具目录自带 `prompt` 文件（工具描述与使用说明随工具走）；系统提示由集中函数按段组装。
- **OpenCode**：工具描述放在工具旁的 `.txt`；按模型族的基础系统提示集中在 `session/prompt/`；集中的 `SystemPrompt` 组装环境信息与自定义指令（AGENTS.md）。
- **Codex**：基础指令集中（`prompt.md`），工具 spec 随工具定义。
- **共同点**：工具的使用说明写进**工具描述**（只在工具启用时出现），而不是系统提示；系统提示只放身份、原则、动态目录与环境；为提示缓存，按"稳定 → 易变"排序（tools → system 稳定段 → 会话级段 → 每回合易变段）。

### 建议
1. **工具级文本就近**：工具描述、使用要点、示例与工具 provider 放在一起（可用同目录 `*.prompt.md` 或常量），只随工具启用而出现。目前 `run_ssh_command` 之类的使用约束如果写在系统提示里，应迁入工具描述。
2. **上下文段由 provider 提供、集中注册**：
   ```ts
   interface PromptSection {
     id: string;                                   // "skills.catalog", "kb.catalog", "memory.snapshot", "workspace.context"
     stability: "static" | "session" | "turn";     // 决定位置与缓存
     order: number;
     budgetTokens?: number;
     render(ctx: PromptCtx): string | undefined;
   }
   ```
   skills / KB / SSH / 数据源 / 外部 agent 目录 / memory / 用户信息 / workspace 上下文各自注册一个 section。
3. **集中组装器 `PromptComposer`**（`packages/runtime/src/harness/prompt-composer.ts`）：负责排序（`static` → `session` → `turn`）、预算截断、去重，并提供"组装预览"API，UI 可显示某 agent 当前完整提示词与各段来源（与护栏节点图同一思路：定义就近、视图集中）。
4. **组装根**：`packages/runtime/src/app/create-runtime.ts` 负责实例化与装配，`dev-server.ts` 只解析参数并启动；后续桌面/服务端安装包复用同一 `createRuntime()`。

当前 `resolveSystem` 的顺序（agent 提示 → 冻结 memory → 目录 → 用户名 → workspace 上下文）已大体符合缓存友好原则，迁移时保持。

---

## 12. `maxSteps`（P2）

已确认：agent YAML schema 默认 30（`packages/shared/src/workspace.ts:34`，上限 200）；但 `runAgentLoop` 兜底为 12（`packages/runtime/src/harness/agent-loop.ts:300`），当 agent 未在快照中（如默认/内置 agent 未落盘、策略内部调用）时生效。建议在 `@nango/shared` 定义单一常量 `DEFAULT_MAX_STEPS = 30`，两处共用。

长任务方向（后续）：从单纯步数改为"步数 + token + 时长"预算；耗尽时转入 `sleeping` 并以 interaction 询问是否继续，而不是直接结束。

---

## 13. 文档漂移（本轮已处理）

本轮已将以下文档与当前代码对齐：未实现功能保留为路线图，并明确标注为 planned；不改设计意图；ADR 只补状态说明。具体变更与发现见下方附录（由同步过程汇总）。

### 需要 Owner 决策的代码 vs 规则冲突
见附录 C。同步过程中发现的代码问题见附录 B。

---

## 14. 规划功能的承载方式（不新建平行体系）

| 功能 | 承载方式 |
|---|---|
| 三类自动化测试 | TestRun = kernel task（`executorKind: "test"`），用例 = 子任务；不可变 manifest 存 `task.input`；断言与证据为 `run_event`（`test.assertion` / `test.evidence`）；"执行状态"与"判定结果"分字段；MCP 验证 / Agent Eval / Web Auto 只是三种用例执行器，工具调用全部经 Invoker（`origin: "test"`，预检授权） |
| Code-Mode 替代 workflow | 脚本为 workspace 文件；沙箱内只能经 RPC 回调 Invoker（`origin: "workflow"`，预检授权，超清单即拒绝）；由调度或 agent 触发 |
| 生成物（Artifacts） | 文件 + runtime 自有索引表（id、session/task、kind、path 或 blobRef、title）；工具返回 `artifactRef` |
| Trace / 用量 / 成本 | `run_event` 即 trace；补 `step.usage`（模型、tokens、缓存命中、成本）与 provider 价格表 |
| Always-on / 异步长任务 | 第 5 节唤醒机制 + 现有 sleeping/waitFor + 外部 executor 轮询 |
| 记忆 | 现有 `USER.md`/`MEMORY.md` + FTS 召回方向正确；注入位置固定在 `PromptComposer` 的 `session` 段 |
| 语音 | ASR/TTS 作为边缘适配，转写后即普通 `run.start`，不进内核 |

---

## 15. 建议实施顺序

1. **批次 A（schema 变更，一次性删库重建，需确认）**：Invoker + 效果声明 + 护栏注册表（1、2）；对话记录 `llm.messages`（3）；压缩修复与结果外置（8）；领域表迁出 kernel 与迁移合并（9、10）。
2. **批次 B**：空闲唤醒 + inbox 分级 + `notify` 子任务独立 lane + Heartbeat（5）；`ask` 改为延迟工具结果（4 的契约部分）。
3. **批次 C**：`createRuntime()` + `PromptComposer` + 护栏节点图 / 提示词预览 UI（11、2 的视图）；`maxSteps` 常量与预算（12）。
4. **专题**：编排策略调研（7）、HITL 交互形态（A2UI / WebMCP，4）。
5. 之后再进入测试平台、Code-Mode、Artifacts。

---

## 附录 A：文档同步记录

已修改 30 个文档文件（仅 `docs/`，未改代码，未提交）。共性处理：

- 全局：删除不存在的 `deploymentMode`，改为配置驱动描述（`host.shell.enabled` 等）；修正 `~/NangoSpace`、`<AppData>`、`~/.nango` 等旧路径为 `~/Nango/space` / `~/Nango/data`；团队规模统一为 1–20；Node 26。
- 内核：schema 描述改为"7 张核心表 + `mcp_tool_history` / `schedule_state` / `session_message_fts`，8 个迁移"，修正各表列；BlobStore 外置仅针对 `tool.result` 且 > 8 KB；恢复矩阵、inbox 两处 drain、无空闲唤醒、outbox 重试（1000·2^n ms，最多 3 次）与"无已注册投递通道"如实描述。
- harness：压缩按真实行为描述（每步 2,000 字符截断、32,000 阈值、keepRecent 8、160 字符 digest），LLM 摘要标为 planned；`maxSteps` 写明 YAML 默认 30 / loop 兜底 12；strategies 路径修正，supervisor / plan_execute 标为 early，router 标为"已实现但未注册"。
- 协议：executors 模块布局、A2A JSON-RPC 方法、轮询参数、`ExternalRunRef.pollEventType`；MCP Tasks 仅 Inspector 使用；ACP、MCP Apps、交互式 OAuth、mTLS、sqlite-vec 等标为 planned。
- 安全与凭据：五检查点标注实现状态（Checkpoint 4 已实现，5 部分实现，Input Guard / Moderation planned）；会话级审批临时覆盖写入文档；凭据库为 AES-256-GCM 文件 + 数据目录 `.master.key`，OS Keychain planned；`oauth_client` 等真实枚举名。
- 特性文档：每篇增加 `Status:` 行。测试平台、Canvas/Artifacts、Workflow/Code-Mode、语音服务端、Teams 运行、Heartbeat/Webhook/File-watch 触发器、通知中心、Trace 视图均标为 planned；工具表、YAML 示例、提示词组装顺序按代码修正。
- 主架构文档（中文）：新增当前实现概况；路线图加状态列（P0 完成、P1/P2/P3 部分、P2.5 未开始、P4 planned）。
- ADR：仅为 0003、0005 增加状态说明（0005 的 `deploymentMode` 决策已被取代），不改历史决策内容。

## 附录 B：同步过程中发现的代码问题（未修复，需排期）

按严重度排序，均已在文档中如实描述现状：

| # | 问题 | 证据 | 建议 |
|---|---|---|---|
| B1 | **通知永远不会投递**：kernel 写入 `channel: "desktop"` 的 outbox，但 runtime 从未调用 `registerDeliveryChannel`，记录永久 `pending` | `packages/kernel/src/kernel.ts:83`，runtime 无调用方 | 注册 WS 推送通道（在线时推送到用户 socket，离线保留），并接入看板/通知 UI |
| B2 | **压缩每步截断所有 >2,000 字符的工具结果**，且无工具可回读 | 见第 8 节 | 第 8 节方案 |
| B3 | **MCP 默认全授权**（已决策：空 = 不授予，C4）：agent 未配置 `mcpServers`/`toolGroups` 时获得所有已启用 MCP 服务器的工具；与 skills/KB/SSH/数据源"显式绑定"的语义不一致 | `packages/domains/mcp-hub/src/index.ts:255-258` | 改为默认不授权（或显式 `"*"`）；预发布阶段可直接改语义 |
| B4 | `host.shell.enabled` 代码默认 `true`，与 AGENTS.md 硬规则 6 冲突 | `packages/shared/src/config.ts` | 已决策：默认 `false`（C1） |
| B5 | `auto` 模式下 `high` 风险写操作在"有人在场 + agent `allowWrites: true`"时不审批；AGENTS.md 写"high/critical 一律挂起" | `packages/kernel/src/security.ts` 中 `needsApproval` | 已决策：仅破坏性写操作需审批（C2） |
| B6 | `run_cmd` 一律视为写操作，只读命令在 `allowWrites: false` 时也需审批 | `guardrails` / 工具元数据 | 随第 2 节效果声明一并解决（命令分级） |
| B7 | Agent YAML 的 `strategy` 字段被忽略，策略只取自 `run.start`；`router` 策略存在但未注册 | `packages/runtime/src/gateway/server.ts:639`、`dev-server.ts` 注册处 | 并入第 7 节专题 |
| B8 | `plan_execute` 子任务失败也标记 `done`；汇总步无工具与 agent 提示 | `strategies.ts` | 并入第 7 节专题 |
| B9 | 调度 `targetType: workflow / test_suite` 校验通过但运行时报 "No executor registered" | schedule 校验 + executor 注册 | 未实现前在校验层拒绝 |
| B10 | A2A 任务因超时被唤醒但远端仍在运行时，被取消并失败，而非继续 sleeping | `packages/runtime/src/triggers/async-poller.ts` / `recovery.ts` | 超时唤醒时先查询远端状态再决定 |
| B11 | `appendRunEvent` 只外置 `tool.result`；超大文本/参数仍内联入库 | `packages/kernel/src/store.ts:546` | 随第 3、8 节统一处理 |
| B12 | `local-fs` 复制了 kernel 的路径约束函数而非复用 | `packages/domains/local-fs` | 统一从 kernel 导入（第 2 节后由护栏统一判定） |
| B13 | 安全细项：`/api/credentials/probe` 无云元数据 SSRF 防护；SSH/数据源凭据查找未按 `serviceType` 限制；unlock 复用单一全局密码并签发新 token；流式 LLM 文本与日志未做密钥脱敏；数据目录未设置 `0700` | 见 `docs/01-architecture/security-and-guardrails.md`、`credentials-and-auth.md` | 按安全硬规则逐项修复；`0700` 与 SSRF 为低成本高收益项 |
| B14 | 代码注释中残留旧路径（`vault.ts` 的 `~/.nango/.master.key`，`vault.ts` / `config/store.ts` 的 `~/NangoSpace`） | 对应文件 | 顺手修正 |


## 附录 C：Owner 决策记录（2026-12-28）

| # | 事项 | 决策 | 后续落地（本轮均不改代码） |
|---|---|---|---|
| C1 | `host.shell.enabled` 默认值（B4） | **默认 `false`**，以 AGENTS.md 为准 | 修改 `packages/shared/src/config.ts` 默认值；同步 `security-and-guardrails.md`、`team-and-distributed-workbench.md`、`local-tools-ssh-sandbox.md` 中"代码默认 `true`"的描述 |
| C2 | `auto` 模式下的写操作审批（B5、B6） | **只有个别破坏性写操作需要审批**；普通写操作在有人值守、agent 已授予写权限时直接执行 | 审批依据从"是否写操作"改为"是否破坏性"：在第 2 节效果声明中增加 `destructive` 标记（如删除/覆盖文件、`rm`/`DROP`/`TRUNCATE`、远程覆盖推送、MCP `destructiveHint`），由护栏风险分级统一判定；`run_cmd` 需命令分级，只读命令不再一律视为写。无人值守时的写操作仍按硬规则挂起审批。同步修订 AGENTS.md 硬规则 3 的表述 |
| C3 | AGENTS.md 补充会话级审批临时覆盖（第 6 节） | **同意补充** | AGENTS.md 硬规则 3 增加：聊天输入框可对当前会话临时覆盖 `approvalMode`，不修改 agent 配置，不影响无人值守会话，Layer 1 硬约束与显式 `deny` 始终生效 |
| C4 | MCP 默认授权（B3） | **两个字段都为空时，agent 没有任何 MCP 工具**（显式授予才可用，与 skills/KB/SSH/数据源一致） | 按附录 D 建议实施：修改 `McpHub.listTools` 判定、需要全部时显式写 `mcpServers: ["*"]`、只对授予范围内的服务器做发现、检查现有 agent 文件；同步 `mcp-hub.md` 与 agent 相关文档 |
| C5 | 批次 A 的 schema 变更需重建本地 `nango.db` | **同意重建**，不做迁移兼容 | 批次 A 实施时将 8 个迁移合并为单一 schema，领域表迁出 kernel |

## 附录 D：MCP 授权问题说明（B3）

### 现状
Agent 通过 YAML 中两个字段获得 MCP 工具：
- `mcpServers`：直接授予整个服务器的全部工具；
- `toolGroups`：按工具组授予（可细到单个工具）。

两者在 schema 中默认都是空数组（`packages/shared/src/workspace.ts:41-42`）。`McpHub.listTools` 的判定逻辑（`packages/domains/mcp-hub/src/index.ts:255-277`）：

```ts
const hasExplicitScope = caps.mcpServers?.length > 0 || caps.toolGroups?.length > 0;
const targetServers = hasExplicitScope
  ? enabledServers.filter((s) => grantedServers.has(s.id))
  : enabledServers; // 两个字段都为空 = 所有已启用服务器
```

即 **"什么都没选"被解释为"全部授予"**，而不是"一个都不授予"。

### 为什么是问题
1. **与其它资源语义相反**：skills、KB、SSH 主机、数据源都是"显式绑定才可用"，唯独 MCP 是"未绑定 = 全部"。同一个 agent 编辑界面里，"不勾选"在不同区块含义相反。
2. **授权随环境悄悄扩大**：同权团队中任一成员新增并启用一个 MCP 服务器后，所有未显式配置 MCP 的 agent（包括调度、无人值守运行的 agent）都会自动获得它的全部工具，含写类与外网类工具——而没有人对这些 agent 做过授权决定。
3. **"取消最后一个勾选"反而扩权**：agent 原先只授予 1 个服务器，用户取消该勾选、意图是"去掉 MCP"，结果变成授予全部服务器。
4. **副作用与性能**：构建工具集时会对目标服务器执行发现（`discoverServerTools`）；未限定范围时会连接/拉起所有已启用服务器（含 `stdio` 子进程），即使该 agent 用不到。
5. **上下文膨胀**：`toolDiscoveryMode: "direct"` 下所有服务器的工具定义都进入模型上下文，降低工具选择准确度并破坏提示缓存；`smart` 模式虽只暴露 `search_tools`/`call_tool`，可检索、可调用的范围仍是全部服务器。

这不突破 Layer 1 硬约束（审批与路径约束仍生效），但违背"能力按 agent 显式授予"的最小权限原则，属于 Capability 层的默认值问题。

### 建议（已采纳，见 C4）
- **默认不授予**：两个字段都为空时，agent 没有任何 MCP 工具，与 skills/KB/SSH/数据源一致。
- **需要"全部"时显式表达**：支持 `mcpServers: ["*"]`，UI 提供"全部服务器"选项并提示"包括今后新增的服务器"，让扩权成为有意的选择。
- **范围外不发现**：只对授予范围内的服务器执行工具发现，避免无关连接与子进程。
- **不做兼容**：预发布阶段直接改语义；实施时检查 `~/Nango/space/agents/` 下依赖"空 = 全部"的 agent，改为 `["*"]` 或列出具体服务器。
- 改动很小，可归入批次 C，也可提前单独处理。
