# Nango Next：个人桌面 AI 工程工作台架构与微内核设计方案

> **状态**：架构基线与需求规格 v1.4（2026-12-20，补充新仓库分层文档体系规划；需求、微内核、架构、扩展、验证与文档规划全部定稿）
> **定位**：面向正式开发与验收的新一代架构基线文档
> **关联文档**：[`desktop-refactoring-plan.md`](./desktop-refactoring-plan.md) · [`core-runtime-research.md`](./core-runtime-research.md) · [`workflow-improvement.md`](./workflow-improvement.md) · [`auto-test-improvement.md`](./auto-test-improvement.md) · [`shared-state.md`](./shared-state.md) · [`a2a-compatibility.md`](./a2a-compatibility.md) · [`test-automation-copilot.md`](./test-automation-copilot.md)

---

## 0. 一页核心结论摘要

| 决策维度 | 最终建议 | 核心理由 |
|---|---|---|
| **重建策略** | **新建仓库、全新干净实现**（旧版仅作需求与避坑参考，不直接搬运冗余代码） | 旧版作为原型验证了产品价值，但存在黑盒耦合、6 套易脏缓存、3 套测试割裂与冗余多租户包袱，重新设计模块与算法成本更低、质量更高 |
| **技术栈与语言** | **全栈 TypeScript（Node 24 LTS + Electron + React 19 / Vite）** 为首选 | 桌面 AI 工作台 99% 耗时在 I/O 而非 CPU；TS 在 LLM/MCP/A2A/ACP 协议、Pyodide 零 Docker 沙箱、企业数据库驱动（含 Vertica）与 QuickJS WASM 断言沙箱上原生闭环；UI 采用自研 `useNangoChat` + WebSocket Shared State/`client_tool` RPC + 标准 A2UI v1.0（零 CopilotKit 依赖） |
| **内核路线** | **复用成熟底层原语（Vercel AI SDK 自控循环）+ 自研轻量微内核** | 开源界无同时满足“持久任务 + HITL + 多范式编排 + 持续在线 Inbox/Outbox + TS 桌面嵌入”的整机底座；微内核控制在 ~2,500–3,500 行纯 TS，完全可控且可无头单测 |
| **架构形态** | **微内核 + 8 大一等扩展点（含 UI 自动化驱动、生成物存储与分享）+ 单向依赖 Monorepo** | 内核只负责状态机、调度、检查点、HITL、Inbox/Outbox、7 个编排原语与安全网关契约；外部协议、工具、触发器、通知渠道、UI 渲染、UI 自动化驱动、生成物存储与分享全部插件化 |
| **协议与前沿能力** | **MCP 2026-07-28**（Tasks 异步任务 / MCP Apps / Skills over MCP）+ **A2A v1.0+**（同步 SSE / 异步 Task / `input_required` / Push 通知）+ **ACP / AG-UI / REST / CLI** | 协议层直接对齐最新标准，异步任务与人工介入统一映射到微内核 `task` / `wait_for` / `interaction` / `inbox` |
| **工作区模型** | **全局默认工作区 + 可选任务级代码工作目录** | 通用资产（Agents / Teams / Skills / KB / MCP / SSH / DataSource / Workflows / Tests / Artifacts）集中放在单一默认工作区；执行本地 CLI 或未来接入 ACP 编码 Agent 时再按任务挂载 `workingDir`（及可选 `gitWorktree`） |
| **存储分层** | **`node:sqlite`（WAL：7 张运行态主表承载对话历史与工具调用事件流 + 大载荷自动落盘外部化 + 可选 `sqlite-vec`/`FTS5`）+ 本地文件资产 + 可插拔 `ArtifactStorage`（一期本地，后续支持 S3/MinIO 与一键 Web 分享）+ 嵌入式 DuckDB 2.0/Parquet（OLAP）+ OS Keychain** | 彻底放弃 Docker、PostgreSQL 18、RBAC、多用户登录、CopilotKit 与历史兼容 |

---

## 1. 需求全景、边界与质量目标

### 1.1 重构动因与产品定位

- **背景与动因**：旧版 Nango 以中小团队 Docker 共享部署为初衷，实际使用中服务端部署限制多、复杂度高，个人桌面使用需求更强。更重要的是，旧版属于原型试验品，代码存在不少冗余与耦合，且其运行时内核无法支撑长周期任务、多范式编排和 AI 持续在线。
- **新定位**：**单人本地优先的个人桌面 AI 工程工作台**（`Local-First Personal AI Engineering Workbench`）。
- **目标用户**：软件工程师、AI Agent 项目开发者、数据分析工程师、测试工程师。
- **部署平台**：**macOS 与 Windows** 桌面端应用；彻底放弃 Docker 与服务端多租户部署。
- **历史负担**：旧凭证、旧配置、旧运行记录全部丢弃，**零兼容性负担、零数据迁移脚本**。

### 1.2 分组功能需求与验收基准（G1–G8）

本节将重构需求按功能域分为 8 组（`G1`–`G8`），每条需求均有明确编号与验收口径，作为后续开发与测试验收的唯一依据。

#### G1. 微内核与持久化任务运行时

| 编号 | 需求项 | 验收口径 |
|---|---|---|
| F1.1 | **同步流式与执行中干预** | 对话实时流式输出；支持执行中途插话纠偏（Steering，下一 step 注入）与完成后自动追加队列（Follow-up） |
| F1.2 | **异步后台执行** | 后台任务不阻塞当前对话；关闭主窗口后托盘常驻进程继续运行并完成任务 |
| F1.3 | **对话与工具持久化、检查点与崩溃恢复** | **对话历史与工具调用记录的持久化属于微内核核心职责**：主账本落盘 SQLite `run_event`（WAL 单事务 ACID 保证检查点与回放），大载荷/截图自动外部化至本地 Blob 文件系统，支持导出为 Markdown/JSONL；优雅停机重启自动无感续跑；崩溃强杀重启后对结果未知的副作用工具回填中断提示，绝不盲目重放 |
| F1.4 | **零内存占用持久化 HITL** | 审批、提问、表单、计划确认全部落盘至 `interaction` 并立即释放连接与内存；关闭重启应用后仍可处理并携带原冻结参数续跑 |
| F1.5 | **任务看板** | 实时展示状态、计划进度、待处理审批/输入、产物预览、Token/耗时统计；支持取消（级联子任务）与重试 |
| F1.6 | **分层上下文压缩** | 大工具输出（如 > 8 KB）外部化落盘，上下文仅留摘要与路径；会话 Token 超阈值时在 step 边界自动滚动摘要压缩 |

#### G2. 多范式编排与 AI 持续在线

| 编号 | 需求项 | 验收口径 |
|---|---|---|
| F2.1 | **7 原语与多范式编排** | 基于 `spawn / join / send / handoff / wait_for / update_plan / ask` 组合支持 **ReAct、Plan-Execute（含计划确认与有限次 Re-plan）、Router、Supervisor、运行时 Handoff、并行 Fan-out/Join**，并可扩展群聊/辩论策略 |
| F2.2 | **Supervisor 增强** | 可混编内置与外部 Agent，可查询/取消/重试子任务；子任务终态后自动写入 `inbox` 并按 `continue` / `join_all` 策略唤醒接力（`join_all` 仅唤醒一次） |
| F2.3 | **统一 Event Inbox 与防注入** | 用户消息、子任务终态、Cron/Heartbeat、外部 Webhook/回调统一进入带 `dedupe_key` 去重的 `inbox`；平时零常驻提示词税，唤醒时合成 `read_inbox` 工具返回并严格作为**不可信数据**注入 |
| F2.4 | **`wait_for`、Cron 与 Heartbeat** | Agent 可主动声明等待事件或超时进入 `sleeping` 释放槽位；支持定时调度与后台心跳检查 |
| F2.5 | **事务性 Outbox 通知** | 与状态变更同事务写入 `outbox`，保障失败重试；一期交付桌面系统通知，后续通过 `DeliveryChannel` 平滑扩展 Slack / Teams / 邮件 / Webhook |

#### G3. 协议互联：MCP 2026-07-28、A2A v1.0+ 与外部执行器

| 编号 | 需求项 | 验收口径 |
|---|---|---|
| F3.1 | **MCP 2026-07-28 完整宿主** | 支持 `stdio` / `SSE` / `Streamable HTTP`、连接池复用与 `<prefix>_<tool>` 命名空间隔离；鉴权一期支持 OAuth 2.1 PKCE + 静态凭证（按需扩 Pre-registered / CIMD / DCR / mTLS / 白名单 Exec Auth）；原生支持三大新扩展：① **MCP Tasks**（`io.modelcontextprotocol/tasks`，Call-Now/Fetch-Later 异步句柄映射到微内核 `task`/`wait_for`/`inbox`）；② **MCP Apps**（`ui://` 沙箱 iframe + 声明 CSP + `postMessage` JSON-RPC 回流安全审批）；③ **Skills over MCP**（`skills/list`、`skills/get` + SHA-256 摘要校验 + Resources 按需拉取 `SKILL.md` 与辅助文件，与本地 `skills/` 统一装配） |
| F3.2 | **A2A v1.0+ 完整客户端** | 基于官方 `@a2a-js/sdk`，支持两阶段发现（`.well-known/agent-card.json` → 鉴权 `GetExtendedAgentCard` 动态切换端点与技能）；支持同步 `SendMessage` 与 SSE 流式（`SendStreamingMessage`）、异步长周期 `Task` 生命周期与 `input_required` 映射到微内核持久化 `interaction`；支持 **Push Notifications**（Webhook 接收端验签后写入 `inbox` 唤醒）与断线重订阅 / `GetTask` 轮询兜底；支持 `CancelTask` |
| F3.3 | **统一外部执行器** | 外部 Agent 平台（AG-UI / REST / A2A）与本地工具/编码 Agent（CLI / ACP）一视同仁，**不设独立 Coding Agent 子系统**；全部实现统一 `Executor` 接口并归一为保留 `raw` 的 `CanonicalEvent` |
| F3.4 | **Agent 与 Team 资产管理** | 支持可视化表单与本地文件双轨配置模型、提示词、能力授权、拓扑模式与最大并发数；外部 A2A / MCP / ACP 能力可发现、可检视 |

#### G4. 共享状态协同（Shared State）与人机共编工作流

| 编号 | 需求项 | 验收口径 |
|---|---|---|
| F4.1 | **实时左侧页面感知** | 右侧 Chatbot 随时感知左侧当前视图、资源 ID 及编辑器实时草稿；支持 **Editor Registration Stack**（抽屉/子面板关闭自动回退父上下文）、150ms 防抖与敏感字段脱敏（`apiKey` / `password` / `token` / `privateKey`）；多元素页面（Skills / KB / 三类测试套件）采用**三层渐进快照**（容器 / 清单 / 当前聚焦项）；Trace 详情采用 L1 摘要 + L2 `get_trace_details` 按需钻取 |
| F4.2 | **非破坏性双向协同编辑** | AI 可通过 `propose_page_edit` / `discard_page_edit` 对当前打开的表单提出经 Zod `.strict()` 校验的草稿修改；UI 计算真实 Diff 预览并高亮琥珀色 **Save** 按钮，**写屏障始终由人工点击确认**，支持一键基线回滚 |
| F4.3 | **全资源共编场景覆盖** | 完整支持 AI 辅助构建/修改 Agent 配置、调试执行 MCP 工具、编写更新 Skills 与 KB、设计/执行/诊断/修复 MCP / Agent / UI 自动化测试用例并生成测试报告，以及辅助编辑 Schedule / DataSource / SSH / Workflow |
| F4.4 | **零 Token 视图级快捷建议** | 根据当前打开的页面与资源状态展示静态快捷引导语，不产生额外 LLM 调用 |

#### G5. 本地优先工程资产与数据分析引擎

| 编号 | 需求项 | 验收口径 |
|---|---|---|
| F5.1 | **文件优先资产管理** | Agents、Teams、Skills、KB、Workflows、Dashboards、Tests 全部落盘为本地可读文件（IDE 直改、Git 友好）；无复杂数据库双向同步 |
| F5.2 | **本地文件与 CLI** | 受控路径范围（Jail，拒软链逃逸）的宿主机文件读写与本地 CLI 命令执行；支持任务级 `workingDir` / `gitWorktree` 隔离 |
| F5.3 | **多源数据库与 DuckDB 引擎** | 直连 Postgres / MySQL / MariaDB / Vertica；**嵌入式 DuckDB 2.0 + Parquet 只读 generation 缓存**专职 OLAP 分析；明确 SQL 策略解析方言与执行方言一致性（吸取 Workflow v2 **RV-1** 教训） |
| F5.4 | **受控 SSH 主机访问** | 支持主密钥指纹固定、正则命令白名单/黑名单策略、凭证隔离注入 |
| F5.5 | **断网代码执行沙箱** | 支持 Pyodide WASM（零 Docker 优先）/ 本地受控环境 / 按需容器切换；强制关闭网络（`enable_network: false`，吸取 **RV-2** 教训），执行超时上限前后端对齐，输入表只读挂载 |

#### G6. 确定性数据 DAG 工作流（Workflow v2）与独立成果画布

| 编号 | 需求项 | 验收口径 |
|---|---|---|
| F6.1 | **Agent 直接构建动态数据 DAG** | 彻底放弃“从嘈杂聊天记录反推血缘”的旧提取器；由 Agent 通过 `create_workflow` / `patch_workflow` / `validate_workflow` / `test_run_workflow` 直接编写、校验和试跑声明式 `WorkflowSpec`（强契约 `sql` / `code` / `chart` 三类节点 + `input_schema` 参数与 Filter 绑定，契约预留多步 Code 大中间表传递与分析结果驱动补充查询的预定义 DAG 分支） |
| F6.2 | **脱离 LLM 确定性独立运行** | 保存后的 Workflow 由纯 TS DAG 执行器脱离大模型零 Token 独立运行、参数化刷新与定时调度；**Refresh 异步化**（立即返回 `runId`、流式进度、支持显式取消、同资源新 Apply 自动取消旧 run、并发上限）；`RunResult` 短期持久化 |
| F6.3 | **数据与配置分离 + 完整数据与预览分离** | 图表与报表严格分离“**数据通道**（完整小表 JSON 或不可变 Parquet generation 引用，带 GC）”与“**展示配置模板**（如 ECharts `optionTemplate` + `dataModel` 路径）”，支持数据单独更新；LLM 工具仅返回 schema、行数、少量预览与句柄（句柄旁路，**RV-6**），严禁将截断预览当完整数据画图 |
| F6.4 | **显式快照语义** | `Refresh` 只获取新数据并预览，绝不自动覆盖历史快照；**仅在用户明确点击 Save Snapshot 时**固化刚看到的那次结果与参数 |
| F6.5 | **Outcomes / Artifacts 与 AI Dashboard** | 成果独立归档至 Outcomes/Artifacts 面板；统一采用**自控标准 A2UI v1.0**（注册 `EChartWidget` 自定义组件）、**MCP Apps** 沙箱 iframe、Bento 幻灯片（16:9 增量编辑）、AI 辅助声明式组合 Dashboard（引用 Artifact/Workflow ID 并透传全局 Filter）与离线静态 HTML 导出 |
| F6.6 | **生成物对象存储持久化与一键 Web 分享** | 通过可插拔 `ArtifactStorage` 持久化生成物（一期默认本地文件系统 `~/NangoWorkspace/artifacts/`，后续无缝接入 **S3 / MinIO / Cloudflare R2 / Aliyun OSS** 等对象存储归档与跨设备同步）；支持**一键 Web 分享链接**（首选发布自包含只读静态快照包至 S3/MinIO 或静态托管，本机关机/休眠仍可访问，支持过期时间、可选口令与一键撤销；另提供局域网轻量只读路由 `http://<lan-ip>:<port>/s/<token>`，**绝不暴露控制面、不触发 LLM 或查询数据库**） |

#### G7. 统一自动化测试平台与 QA Copilot

| 编号 | 需求项 | 验收口径 |
|---|---|---|
| F7.1 | **统一测试平台与不可变计划** | Verification（MCP）、Evaluation（Agent）、Web Auto（经 `UIAutomationDriver` 解耦，默认 Playwright MCP）共享一套 `TestSuite` 文件契约、编译期**不可变执行计划**、统一 `Evidence` 证据模型、`ExecResult` 分类（业务报错 `targetError` vs 基础设施故障 `infra_error`）与微内核 Task/Event 流；**Playground 试跑与批量运行走同一条管线**；支持定时回归（`schedule`）与真取消（`AbortSignal`） |
| F7.2 | **统一双层断言与判决引擎** | **Layer 1 确定性断言**：JSON Schema（规范化内容哈希有界缓存防内存泄漏）、JSONPath、文本匹配、工具调用检查、**QuickJS WASM 隔离沙箱 JS 表达式**（严格布尔返回、内存与中断上限、不执行 pending jobs，关闭 `node:vm` 安全隐患，**R8-4**）；**Layer 2 语义评估**：无工具结构化 `generateObject` LLM Judge（生成针对当前断言列表的强校验 Schema，支持二元 `rule` / `accuracy` 判决与 1–5 分质量维度，**R8-3 / R8-13**） |
| F7.3 | **MCP Verification 开放 Agent/LLM 评估** | 打破旧版 MCP 测试仅限确定性断言的限制；允许 MCP 用例在确定性断言之后**按需挂载 LLM / Agent 语义评估断言**，覆盖分析型、文本型或非结构化 MCP 工具输出的质量判决 |
| F7.4 | **隔离与敏感信息防护** | UI 自动化套件持有独占驱动锁与结束清理；严格分离 `PrivateExecutionContext` 与允许外显的 `PublicExecutionResult`，防凭证通过输入快照/错误栈泄露 |
| F7.5 | **闭环 QA Copilot（Tester Agent）** | 结合 G4 共享页面上下文实现完整闭环：感知当前用例与输出 → 检视 MCP/Agent/断言 Schema → 规划等价类/边界值/负向矩阵 → 批量生成用例（默认禁用待人工审阅）→ 单条调试/批量执行 → 根因分析（RCA）→ 修复用例 → 输出结构化测试报告；**删除用例仅限人工操作** |

#### G8. 安全边界与桌面非功能需求

| 编号 | 需求项 | 验收口径 |
|---|---|---|
| F8.1 | **Local Capability Security** | 四层安全（Credential / Capability / Policy / Approval）强制收口于工具调用网关；无人值守/定时任务触碰写操作强制挂起待审批 |
| F8.2 | **桌面体验、常驻与多端接入** | 支持 macOS / Windows；托盘常驻、后台守护、系统通知、自动更新、OS Keychain 安全托管；Daemon + HTTP/WS 协议天然支持**多端接入**（桌面端为主；本人可按需用带 Token 鉴权的 Web 端接入控制面，外部访客仅限只读分享链接） |
| F8.3 | **可观测与可回放** | 每次执行均有结构化事件时间线与耗时/Token 统计，支持 Trace 详情钻取与离线排错日志（脱敏） |
| F8.4 | **本地向量检索预留** | `node:sqlite` 构造预留 `allowExtension: true`，支持未来按需挂载 `sqlite-vec` + `FTS5`（中小规模）或复用 DuckDB `vss`（百万级派生索引） |

### 1.3 工作区模型（关键澄清）

采用 **“全局默认工作区 + 可选任务级代码工作目录”** 双层模型，不从第一天引入重型多 Project 隔离：

| 层级 | 职责 | 适用范围 |
|---|---|---|
| **默认全局工作区**（`~/NangoWorkspace/`） | 集中存放所有跨任务共享的资产与配置 | `agents/`、`teams/`、`skills/`、`kb/`、`workflows/`、`tests/`、`mcp.json`、`datasources.yaml`、`ssh.yaml`、`artifacts/`、`exports/` |
| **任务级代码工作目录**（可选字段 `workingDir` / `gitWorktree`） | 当任务需要操作某个本地代码仓库（本地 CLI 或未来接入 ACP 编码 Agent）时，挂载在 `session` 或 `task` 上 | 仅约束该任务的宿主机文件读写、CLI `cwd` 与外部 Coding Agent 执行根目录；**MCP / Skills / KB / SSH / DataSource 仍从全局默认工作区读取，不随项目重复配置** |

### 1.4 工程质量目标（针对旧版痛点）

1. **零冗余抽象**：不为假想的分布式或多人场景预建空壳层；同类职责全仓库只有一个权威实现。
2. **单一事实来源（Single Source of Truth）**：用户资产以本地文件为唯一真相，运行态以 SQLite 为唯一真相；彻底消除旧版 6 套易脏进程缓存与手动 invalidation 链。
3. **严格单向模块依赖**：底层微内核不反向依赖任何上层领域、外部协议、UI 或 Electron API。
4. **微内核无头可测**：不启动界面、不启动桌面壳、不连真实 LLM，即可通过自动化测试完整验证“并发、挂起、强杀重启、恢复、唤醒、安全拦截”。
5. **显式错误与硬安全红线**：避免吞错的 `try/catch` 兜底链；路径隔离、密钥隔离、SQL/SSH 策略、SSRF 防护与无人值守审批门禁全部收口至单一安全网关。

### 1.5 非目标

- 多副本、分布式集群、云端多租户部署与在线 RBAC。
- 在线实时团队协作（分享通过 Git 或离线静态导出包实现）。
- 自研重型底层 Coding Agent。
- 兼容旧版 Nango 的数据库、配置格式、凭证或历史记录。

---

## 2. 技术栈评估：Rust vs TypeScript 与内核路线拍板

### 2.1 客观回答：“要不要用 Rust？”

你的直觉是对的：**Rust 在原生性能、内存占用、包体积与编译期严谨性上确实显著优于 Node.js**。但对于“个人桌面 AI 工程工作台”这类软件，选型不能只看语言基准测试，而要看**真实瓶颈位置、生态闭环与研发回报比**。

#### 事实对照

| 维度 | TypeScript + Node 24（Electron） | 混合方案（Tauri v2 + Node 24 Sidecar） | 纯 Rust（Tauri v2 + Rust 内核） |
|---|---|---|---|
| **常驻后台内存** | 偏高（约 120–250 MB，含 Chromium/Node） | 中等（UI 用系统 WebView，但仍带 Node 运行时约 80–150 MB） | **极低**（约 20–50 MB） |
| **安装包体积** | 偏大（约 150–220 MB） | 中等（约 70–110 MB） | **极小**（约 15–30 MB） |
| **AI 工作台真实体感速度** | 极快（99% 时间在等 LLM/网络/DB/子进程 I/O，Node 异步 I/O 无瓶颈） | 极快 | 极快（**体感几乎无差异**，仅重 CPU 本地索引/解析有优势） |
| **AI 与协议生态** | **第一梯队**：Vercel AI SDK（30+ Provider）、`@modelcontextprotocol/sdk`、`@agentclientprotocol/sdk`、`@a2a-js/sdk` 最先更新 | 同左 | 偏弱（`rmcp` 已可用，但多 LLM Provider 企业网关、最新协议特性普遍滞后于 TS/Python） |
| **Nango 关键依赖匹配度** | **全原生闭环**：`Pyodide`（Node 24 `--permission` 零 Docker 沙箱）、`vertica-nodejs` / `pg` / `mysql2` / `@duckdb/node-api`、**QuickJS WASM 隔离断言沙箱**（Web Auto 经 MCP 协议接入，不绑定语言） | 全原生闭环，但增加 Sidecar 跨进程打包与更新复杂度 | **多处断层**：Vertica 等企业驱动薄弱（需系统 ODBC）、Pyodide 无法直接运行、AI/MCP 最新协议滞后 |
| **前后端契约共享** | **零成本**：Zod Schema / Canonical Event 类型直享 | 同左 | 需维护跨语言 Schema 生成（如 `ts-rs`） |
| **开发效率与维护门槛** | **高**（与你现有经验完全衔接，AI 辅助重构效率极高） | 中 | **低**（不熟悉 Rust 时，`tokio` 异步生命周期/所有权/跨平台打包会把大量精力耗在胶水层而非内核设计） |

#### 结论：首选 **全栈 TypeScript（Electron + Node 24 LTS）**

1. **代码质量差是架构与纪律问题，不是语言问题**：旧版 Nango 的混乱源于职责边界模糊、黑盒框架嵌套和多租户包袱。用干净的 TypeScript `strict` + 严格单向依赖 + 微内核架构重新写，完全能达到工业级清晰度。
2. **避免在“胶水层”反复踩坑**：虽然 Web Auto 通过 MCP 协议接入、本身不绑定语言（消除了一条 Rust 顾虑），但工作台仍重度依赖 **Pyodide（零 Docker Python 沙箱）、企业 DB 驱动（含 Vertica）、QuickJS WASM 断言沙箱、Vercel AI SDK 原生挂起审批与最新 MCP 2026-07-28 / A2A v1.0+ / ACP 协议生态**；再叠加你不熟悉 Rust 的学习与排错成本，纯 Rust 的回报比仍低于全栈 TS。
3. **架构不锁死未来**：本方案强制 **“Daemon 常驻进程 + WebSocket 协议解耦”**。前端 UI 与桌面壳只认标准 WS/HTTP 协议：
   - 未来若觉得 Electron 内存偏高，可以**不动内核与 UI**，单独把壳换成 Tauri v2；
   - 未来若某个 CPU 密集模块（如大文件检索或代码索引）成为瓶颈，可以单独用 Rust 写原生插件/CLI 接入，甚至按同一协议重写内核。

### 2.2 开源内核路线拍板：“复用成熟底层原语 + 自研微内核”

经过对主流开源项目（[`core-runtime-research.md`](./core-runtime-research.md) 与 [`desktop-refactoring-plan.md`](./desktop-refactoring-plan.md)）的交叉核验，结论非常明确：**没有一个现成的开源 Harness 能直接当整机底座满足你的全部需求。**

| 开源项目 | 语言 / 许可 | 最强处 | 为什么不直接作为整体底座 | 精准借鉴点 |
|---|---|---|---|---|
| **OpenClaw** | TS / MIT | 常驻 Gateway、Session Lane、Heartbeat/Cron、多 IM 通道 | 产品是重型消息助理，无持久任务状态机/看板与 Plan-Execute，难作为库嵌入 | **单进程 Gateway、Session Lane 串行、Cron/Heartbeat、未来 IM 通道参考** |
| **DeepSeek Harness (`dsh`)** | TS (Cordis) / MIT | 插件微内核，一切皆插件 | 公开预览期且声明频繁破坏兼容；强绑 Cordis 范式；持续在线与 Inbox 能力不明 | 插件扩展契约思想 |
| **OpenCode** | TS + Bun / MIT | 成熟 Coding Agent Loop、压缩、权限、ACP | 单会话编码心智；Bun 与原生依赖存疑；SolidJS UI；无多范式编排与常驻 | 未来仅作可选外接 ACP 执行器 |
| **Holon** | Rust / Apache-2.0 | **WorkItem、`wait_for`、独立 Inbox、唤醒提示** | Rust 跨语言承载 TS 领域成本高；多 Agent 编排覆盖有限 | **微内核最核心的数据模型与唤醒设计蓝本** |
| **Goose** | Rust + Electron / Apache-2.0 | MCP 一等公民、OAuth 2.1、ACP | 跨语言割裂；持续在线与 Inbox 弱 | 未来可选外接 ACP 执行器 |
| **LangGraph.js** | TS / MIT | 图式编排、checkpointer、interrupt | 强绑 LangChain 抽象、静态图编译、无常驻/Inbox/Outbox | 不引入（避免重演黑盒绑架） |
| **`pi-agent-core` / `pi-ai`** | TS / MIT | 极简稳定循环、Steering/Follow-up 队列 | 不原生提供可序列化的跨重启挂起审批原语；替换 AI SDK 会失去现有企业 Provider 生态 | **借鉴 Steering / Follow-up 双队列与上下文压缩思路**（P0 仅作 1 天可选对照） |
| **Vercel AI SDK (6.x / 7.x)** | TS / Apache-2.0 | 统一多 Provider + 自定义 OpenAI-compatible 网关 + **原生 `needsApproval` / `toolApproval` 无状态挂起** + Zod v4 | 只是底层调用原语，不包含任务/编排/Inbox | **首选底层 LLM 与步骤原语**，在其上自写约 400 行可控 Loop |

> **关键取舍说明**：相比直接换用 `pi-agent-core`，采用 **Vercel AI SDK + 约 400 行自控循环** 有三大硬优势：
> 1. **持久化审批天生契合**：AI SDK 6 的 `needsApproval`（7.x 演进为调用级 `toolApproval`）在步骤边界自然结束流并返回 `tool-approval-request`，内核可直接落盘 `interaction` 并释放全部内存与连接，重启后批准再续跑；
> 2. **零重写保留企业 Provider 能力**：自定义网关 URL、动态 Auth Header、`includeUsage`、Ollama/DeepSeek/OpenRouter/Anthropic/OpenAI 全部开箱即用；
> 3. **代码透明可控**：Steering 注入、上下文压缩、step 检查点原子提交全掌握在自己手里的 400 行代码里，不再被上层框架（如旧版 CopilotKit）升级牵着走。

---

## 3. 微内核详细设计

### 3.1 微内核边界与设计铁律

微内核是 Nango Next 的心脏，目标体量控制在 **约 2,500–3,500 行高内聚纯 TypeScript**。

| 严格属于微内核 | 严禁进入微内核 |
|---|---|
| Task / Run / Session / Interaction 状态机 | 具体 LLM Provider 构造与提示词模板 |
| Step 检查点事务提交与崩溃恢复算法 | 具体 MCP / DB / SSH / Sandbox / UI 自动化驱动实现 |
| Session Lane 串行与全局并发调度器 | 外部协议（AG-UI / ACP / A2A / REST / CLI）解析细节 |
| Event Inbox / Outbox 持久化队列与去重 | 具体 UI 状态、React 组件、Electron API |
| 7 个编排原语（`spawn`/`join`/`send`/`handoff`/`wait_for`/`update_plan`/`ask`） | 桌面系统通知、Slack / Teams / 邮件 SDK |
| 安全网关接口与审批挂起裁决钩子 | 具体文件格式（YAML/Markdown）解析器 |

**核心铁律**：微内核**仅依赖** `packages/shared` 与 SQLite 存储接口，可完全脱离网络、UI 和 Electron 在 Vitest 中毫秒级跑通全套崩溃恢复与并发编排测试。

### 3.2 核心数据流与闭环架构

**一切工作走同一条主干路径：`Event Inbox → Scheduler → Task / Run → Orchestration & Executor → Security Gateway → Step Checkpoint → Outbox`。** 同步对话、异步委派、长任务挂起、定时任务和外部事件不再分叉为两套引擎，区别仅在于“谁在等待结果”以及 `delivery_mode`。

```mermaid
flowchart TD
    UI["UI / Remote Client (WebSocket)"] --> GW["Runtime Gateway (Hono + WS)"]
    Trig["Triggers (Cron / Heartbeat / Watcher / Webhook)"] --> Inbox["Event Inbox (SQLite, Dedupe)"]
    GW --> Inbox
    GW --> Inter["Interaction Resolver (Approve / Answer / Cancel)"]
    Inter --> Inbox

    subgraph Kernel["Micro-Kernel (Pure TypeScript, Zero UI/Electron Deps)"]
        Inbox --> Sched["Scheduler (Session Lane + Global Concurrency Slots)"]
        Sched --> SM["Task / Run State Machine"]
        SM --> Orch["7 Orchestration Primitives & Strategy Engine"]
        Orch --> Exec["Executor Interface (Builtin / AG-UI / REST / CLI / ACP / A2A / DAG)"]
        Exec --> Sec["Local Capability Security Gateway (4-Layer Policy + Approval)"]
        Sec --> Ckpt["Step Checkpoint Commit (Single SQLite WAL Tx)"]
        Ckpt --> Inbox
        Ckpt --> Outbox["Transactional Outbox"]
    end

    Sec --> Domains["Tool Providers (MCP / Skills / KB / DB / SSH / Sandbox / Local FS)"]
    Outbox --> Notify["Delivery Channels (Desktop Notify -> Slack / Teams / Email)"]
    Ckpt --> GW
```

### 3.3 精简 7 表 SQLite 数据模型（`drizzle-orm/node-sqlite`，WAL 模式）

在“最小够用”与“支撑持续在线”之间取得精确平衡——相比旧版 42 张 PG 表大幅瘦身，同时避免过度压缩导致职责混乱。**砍掉独立的复杂 `subscription` 规则表和双向文件索引表**（唤醒规则直接挂在 `task` 上，资产配置直接读盘 + 轻量内存缓存）。

```mermaid
erDiagram
    session ||--o{ task : hosts
    task ||--o{ task : spawns
    task ||--o{ run : attempts
    run ||--o{ run_event : records
    run ||--o{ interaction : suspends
    session ||--o{ inbox : receives
    task ||--o{ outbox : emits
```

| 表名 | 核心字段（精要） | 职责说明 |
|---|---|---|
| **`session`** | `id`, `active_agent_id`, `state` (`idle/busy/sleeping`), `working_dir`, `summary`, `steering_cursor`, `followup_cursor`, `updated_at` | 对话与执行上下文。`active_agent_id` 让 Handoff 成为真正的运行时状态切换；`working_dir` 按需挂载代码目录 |
| **`task`** | `id`, `session_id`, `parent_task_id`, `title`, `goal`, `strategy`, `plan_json`, `join_group_id`, `delivery_mode` (`notify/continue/join_all`), `wait_for_json`, `working_dir`, `status`, `outcome_summary`, `error`, `created_at`, `completed_at` | 跨重试/跨恢复稳定的**工作主键**（相当于 Holon 的 WorkItem）。记录编排策略、计划树、父子汇聚组与交付唤醒策略 |
| **`run`** | `id`, `task_id`, `executor_kind`, `agent_id`, `attempt_no`, `step_cursor`, `usage_json`, `status`, `started_at`, `finished_at`, `error` | 单次执行尝试。记录当前执行器与已提交的最后 step 游标 |
| **`run_event`** | `id`, `run_id`, `step_no`, `seq`, `event_type`, `payload_json`, `raw_json`, `created_at` | 追加写入的规范化事件时间线。**每个 step 结束事务性提交**，支撑前端实时流、回放、崩溃恢复与取证审计 |
| **`interaction`** | `id`, `task_id`, `run_id`, `tool_call_id`, `kind` (`approval/question/form/plan_confirm`), `title`, `payload_json`, `decision_json`, `status` (`pending/resolved/expired/cancelled`), `expires_at`, `created_at` | 持久化人工介入挂起点。冻结待执行参数摘要与用户决策，重启不丢 |
| **`inbox`** | `id`, `session_id`, `source` (`user/task_result/cron/heartbeat/trigger/interaction`), `event_type`, `dedupe_key`, `payload_json`, `status` (`unread/injected/consumed`), `created_at` | 统一入站事件队列。`dedupe_key` 唯一约束防止重复回调或重复触发 |
| **`outbox`** | `id`, `task_id`, `channel` (`desktop/slack/teams/email/webhook`), `payload_json`, `status` (`pending/sent/failed`), `attempts`, `next_retry_at`, `last_error`, `created_at` | 事务性出站通知队列。与任务终态/挂起在同一事务写入，保证“任务变了就一定发得出通知” |

> **注**：仅保留少量辅助运行表（如 `schedule` 定时配置状态、`artifact_index` 导出产物元数据索引），所有资产定义（Agents / Teams / Skills / KB / Workflows / Tests / MCP / DataSource / SSH）**不入库**，全部由本地文件承载。

#### 3.3.1 双存储引擎分工（SQLite vs DuckDB）与本地向量检索方案

- **OLTP vs OLAP 明确分工（DuckDB 角色完全保留且更纯粹）**：
  - **`node:sqlite`（OLTP 状态引擎）**：专职微内核 7 张高并发小事务表（WAL 模式），保障原子检查点、挂起审批、Inbox/Outbox 与崩溃恢复。
  - **嵌入式 DuckDB 2.0 + Parquet（OLAP 数据分析引擎）**：重构后定位**不变**——继续承担多源数据库（Postgres / MySQL / MariaDB / Vertica）抽取与只读 Parquet generation 缓存、本地大文件（CSV / Parquet / JSONL）零拷贝分析，以及确定性 3 节点数据 DAG（`sql` → `code` → `chart`）的数据通道。严禁用 DuckDB 承载微内核高频小事务，也不用 SQLite 存储大分析表。
- **迁到 SQLite 后的向量检索：无需独立向量数据库**（无需为向量保留 PG18，也无需额外引入 Qdrant / Milvus / Chroma 等常驻服务）：
  - **首选方案（中小规模，约 10k–100k 向量）：`node:sqlite` + `sqlite-vec` + `FTS5`**：Node 24 的 `DatabaseSync` 在构造时开启 `{ allowExtension: true }` 即可加载 `sqlite-vec`（纯 C 扩展，MIT/Apache-2.0），与 SQLite 内置 `FTS5` 在单库单事务内完成 **Hybrid Search（BM25 关键词 + 向量相似度）**，个人桌面规模下毫秒级响应，且天然享受 SQLite WAL 崩溃恢复。
  - **大规模分析备选（百万级语料）：DuckDB `vss`（HNSW）+ `fts`**：直接复用工作台已内置的 DuckDB。需注意 DuckDB 磁盘持久化 HNSW（`hnsw_enable_experimental_persistence = true`）的异常崩溃 WAL 恢复尚未完全稳健，因此**必须把原始文件 / Parquet 作为唯一真相，将 HNSW 索引视为可随时重建的派生加速结构**。
- **一期克制与架构预留**：一期 KB 坚持本地文件目录 + Markdown 读取，不强上 Embedding；微内核仅在构造 `DatabaseSync` 时预留 `allowExtension: true`，并约定未来所有向量索引均存放在 `<AppData>/nango/` 下，作为**可删除、可重建的派生缓存**（后续通过极薄的 `VectorIndex` 接口接入）。

#### 3.3.2 对话历史、工具调用与生成物的持久化分工

| 数据类别 | 归属层 | 主存储介质与策略 | 设计理由 |
|---|---|---|---|
| **对话历史与工具调用记录** | **微内核核心职责** | **SQLite 主账本（`session` / `task` / `run` / `run_event` / `interaction`，WAL 单事务 ACID）+ 文件系统 Blob 外部化**（> 8 KB 文本/JSON 或截图/二进制自动落盘 `<AppData>/nango/blobs/<YYYY-MM>/<sha256>`，SQLite 仅存摘要与引用指针）；支持按需导出为 Markdown / JSONL | 必须与 `step_cursor`、`interaction`、`outbox` 处于**同一个原子事务**内，保障并发安全、崩溃恢复与看板查询；**不采用纯 JSONL 作主存储**（易出现半写撕裂且难做事务关联查询） |
| **用户配置与知识资产** | 工作区资产层 | 默认全局工作区纯文件（Agents / Teams / Skills / KB / Workflows / Tests） | 人类可读、IDE 直改、Git 天然版本管理 |
| **生成物本体与分享快照（Artifacts）** | 生成物存储层 | 可插拔 **`ArtifactStorage`**：一期默认本地文件系统（`~/NangoWorkspace/artifacts/`），后续扩展 **S3 / MinIO / R2 / OSS** 对象存储归档、跨设备同步与一键 Web 分享发布；SQLite `artifact_index` 仅存轻量元数据与分享链接状态 | 生成物属于可独立留存、分发与复用的终态成果，解耦底层存储后既支持纯本地离线，也可平滑升级云/私有对象存储 |
| **数据分析大表与缓存** | OLAP 分析层 | 嵌入式 DuckDB 2.0 + 只读 Parquet generation 缓存（带自动 GC） | 大表零拷贝分析，避免撑爆 SQLite |

### 3.4 状态机、Step 检查点与恢复算法

```mermaid
stateDiagram-v2
    [*] --> queued
    queued --> running : "Scheduler acquires lane + slot"
    running --> waiting_interaction : "Approval / Ask / Plan Confirm"
    running --> sleeping : "wait_for(event | timeout)"
    waiting_interaction --> queued : "Interaction resolved via Inbox"
    sleeping --> queued : "Matched Inbox event or timeout"
    running --> completed : "Goal finished"
    running --> failed : "Fatal error or crash (await retry)"
    running --> cancelled : "User cancel (cascade children)"
    waiting_interaction --> cancelled : "User cancel"
    sleeping --> cancelled : "User cancel"
    failed --> queued : "Manual / Supervisor retry"
    completed --> [*]
    cancelled --> [*]
```

#### 三大执行语义保证

1. **Step 边界原子检查点**：
   - 每个 LLM Step 结束后，在**同一个 SQLite 事务**中完成：追加 `run_event`（消息、工具调用与工具结果）→ 更新 `run.step_cursor` 与 Token 统计 → 按需写入 `interaction` / `outbox` / `inbox`。
   - 严禁在内存里攒完整轮对话再落盘。
2. **优雅停机 vs 进程崩溃恢复**：
   - **优雅停机**（退出应用/系统关机）：置停机标志，通知所有活跃 `run` 通过 `AbortSignal` 在当前 step 边界安全退出，对应 `task` 置回 `queued`；下次启动自动从 `step_cursor` 接着跑，对用户完全无感。
   - **进程崩溃/强杀**：启动时扫描仍为 `running` 的残留 `run`。**绝不盲目自动重放副作用未知的工具调用**——对日志中“已发出 `tool_call` 但无对应 `tool_result`”的条目统一回填结构化合成结果：
     > `{"status": "interrupted", "message": "进程中断导致本次工具执行结果未知，请先核实外部状态，再决定是否重试。"}`
   - 随后将 `task` 置为 `failed(process_crashed)` 并在看板给出明确的 `[继续]` / `[核实后重试]` 入口。对于外部只读/已确认幂等的 `task`，Supervisor 可按策略自动续跑。
3. **无内存占用的持久化 HITL**：
   - 工具调用命中安全网关审批策略 → AI SDK 在步骤边界返回 `tool-approval-request` → 事务写入 `interaction(status='pending')` 与 `outbox(channel='desktop')` → `run` 结束并**立即释放全部连接、Promise 与上下文内存** → `task` 进入 `waiting_interaction`。
   - 数小时或重启应用后，用户点击 `[批准]` / `[拒绝]`（或填写表单）→ 决策写入 `interaction` 并投递一条唤醒事件到 `inbox` → 调度器拉起新的 `run` 从最新检查点携带原冻结参数与决定继续执行。

### 3.5 7 个编排原语与多范式策略

内核**不为每种编排模式写一套独立引擎**，而是只提供 **7 个正交原语**，上层所有范式均为原语的组合策略：

| 原语 | 语义 |
|---|---|
| `spawn(spec)` | 派发子 `task`（可指定内置/外部执行器、策略、`workingDir`、`delivery_mode: sync_wait \| continue \| join_all`） |
| `join(groupId)` | 汇聚同一 `join_group_id` 下的子任务，全部进入终态后**仅向父会话投递一条汇总 Inbox 事件**，避免重复唤醒（后续按需扩展 `any/n`） |
| `send(targetTaskId, msg)` | 向运行中或休眠中的子任务发送消息（分别进对方 Steering 或 Inbox） |
| `handoff(targetAgentId, summary)` | 修改 `session.active_agent_id` 并写入结构化交接摘要，实现**真正的运行时会话移交** |
| `wait_for(eventSpec, timeout)` | 声明等待某类事件或超时，主动将当前 `task` 置为 `sleeping` 并释放计算槽位 |
| `update_plan(steps)` | 原子更新 `task.plan_json`，实时推送到任务看板进度视图 |
| `ask(interactionSpec)` | 主动向用户发起提问、结构化表单或计划确认（走同一套持久化 `interaction` 机制） |

**多范式零硬编码组合表**：

| 编排模式 | 原语组合方式 |
|---|---|
| **ReAct** | 单个 `run` 的自控循环（默认模式） |
| **Plan-Execute** | Planner 输出计划 → `update_plan` →（可选）`ask` 等用户确认 → 按 DAG 依赖 `spawn` 子任务 → `join` → 失败时有限次 Re-plan |
| **Router** | 规则或低成本小模型做一次分类 → 直接 `handoff`（接管对话）或 `spawn`（后台委派） |
| **Multi-Agent / Supervisor** | Supervisor 同步 `spawn(sync_wait)` 或异步 `spawn(continue)` → 子任务完成自动写 `inbox` 唤醒 Supervisor 接力 |
| **运行时 Handoff** | 调用 `handoff` 切换 `session.active_agent_id`，后续用户消息直接由新 Agent 携带摘要承接，不触发 UI 整树重挂载 |
| **并行 Fan-out / Join** | 一次性 `spawn` 多个子任务共享同一 `join_group_id` + `join` → 全部完成后只唤醒一次并汇总 |
| **群聊 / 辩论（扩展）** | 协调器策略循环：选下一发言者 → `send` / `spawn` → 汇总裁决（无需改内核） |

### 3.6 AI 持续在线、调度与防注入机制

1. **Session Lane + 全局并发槽**（借鉴 OpenClaw）：
   - 每个 `session` 拥有一条严格串行的 Lane，彻底杜绝同一会话并发写入导致上下文错乱；
   - 全局维护可配置并发槽位（默认如 4 个活跃 `run`）与按 Provider 的并发限流，超出任务在 `queued` 状态排队。
2. **Steering / Follow-up 双队列**（借鉴 `pi-agent-core`）：
   - 用户在任务运行中发来的新消息标记为 **Steering**，在自控 Loop 下一个 step 的 `prepareStep` 钩子内注入模型上下文实现实时纠偏；
   - 明确需要“等当前任务完成后再做”的消息进入 **Follow-up**，在当前 `run` 进入终态后自动作为新 `task` 出队。
3. **零常驻提示词税 + 安全数据注入**（借鉴 Holon）：
   - 平时普通对话的系统提示词中**不常驻** Inbox 规则，节省 Token 并降低干扰；
   - 仅当 `inbox` 存在未读事件并触发唤醒时，内核在新 `run` 顶部合成一次 `read_inbox` 工具调用及其 JSON 返回值；
   - **安全铁律**：Inbox 返回内容明确包裹为“外部事件数据（不可信）”，绝不拼接进 `system` 或 `user` 指令通道，从根源降低无人值守 Prompt Injection 风险。
4. **分层 Context Compaction（长任务防爆策略）**：
   - **第一层（外部化大输出）**：工具返回超过阈值（如 8 KB）时，原文落盘至 `<AppData>/nango/tool-outputs/<runId>/`，上下文仅保留头尾摘要 + 文件路径引用（Agent 可按行按需回读）；
   - **第二层（滚动摘要）**：当会话 Token 超过模型窗口阈值（如 70%），在 step 边界将早期历史压缩为结构化摘要并保留最近关键轮次与当前 `plan_json`。

### 3.7 四层 Local Capability Security（内建于工具调用网关）

放弃多人 RBAC **绝不等于放弃安全**——本地桌面端拥有真实文件、CLI、SSH、数据库与自动唤醒能力，安全边界必须比 Web 端更硬：

| 安全层级 | 核心约束 | 落地点 |
|---|---|---|
| **1. Credential（凭证层）** | 所有 API Key、DB 密码、SSH 私钥口令、OAuth Token 托管于 OS Keychain（Windows DPAPI / macOS Keychain）；SQLite 与日志零明文，永不注入 LLM 上下文 | `runtime/vault` |
| **2. Capability（能力层）** | 每个 Agent / Team 文件显式声明允许的工具、MCP 服务、数据库、SSH 主机与目录访问权限（默认最小权限） | `agents/*.md` + 安全网关 |
| **3. Policy（策略层）** | 宿主机路径 Jail（严格限制在 `workingDir` + 授权目录，拒软链逃逸）、SQL AST 只读/表白名单、SSH 命令正则、Sandbox 默认断网、SSRF 防护（重定向逐跳校验）、MCP Apps 沙箱 CSP | 内核安全网关中间件 |
| **4. Approval（审批层）** | 基于**调用参数**动态判定风险。写库、高危 SSH、删除文件、未知外部写操作 MCP、以及**无人值守/定时任务**触碰的任何写操作，强制进入持久化 `waiting_interaction`，**绝不静默放行** | `interaction` 挂起管线 |

---

## 4. 总体分层架构、模块划分与旧版深度改进

### 4.1 Monorepo 分层与严格单向依赖

```mermaid
flowchart TD
    Desktop["apps/desktop (Electron Shell: Tray, Notify, Keychain, AutoUpdate, Sidecar Lifecycle)"]
    UI["packages/ui (React 19 + Vite + TanStack Router + Zustand + WS Client)"]
    Runtime["packages/runtime (Node 24 Daemon: Hono HTTP/WS, AI SDK Loop, File Watcher, Cron/Heartbeat)"]
    Domains["packages/domains/* (mcp-hub, executors, workflow-dag, datasource, sandbox, ssh, local-fs, testing, outcomes)"]
    Kernel["packages/kernel (Pure TS Micro-Kernel: StateMachine, Scheduler, Checkpoint, Inbox/Outbox, 7 Primitives, Security Contract)"]
    Shared["packages/shared (Canonical Events, Zod Schemas, Protocol Types)"]

    Desktop --> Runtime
    Desktop --> UI
    UI --> Shared
    Runtime --> Kernel
    Runtime --> Domains
    Runtime --> Shared
    Domains --> Kernel
    Domains --> Shared
    Kernel --> Shared
```

**模块边界规则**：
- `packages/shared`：零运行时重依赖，纯类型与 Zod 契约；前后端与各领域共享。
- `packages/kernel`：仅依赖 `shared` 与 SQLite 存储接口；CI 强制禁止导入 `react`、`electron`、`hono`、`@modelcontextprotocol/*`、`ai` 等上层依赖。
- `packages/domains/*`：每个领域独立子模块、独立单测，彼此通过明确契约通信，禁止网状互相引用。
- `packages/ui`：单一 WebSocket 客户端连接 `runtime`，**彻底移除 Next.js SSR/App Router 与 CopilotKit**。
- `apps/desktop`：极薄原生壳（目标 < 600 行），只负责拉起/守护 Node 24 Runtime Sidecar、托盘、系统通知、OS Keychain 与自动更新。

### 4.2 默认全局工作区与本地数据目录规范

```text
~/NangoWorkspace/                        # 默认全局工作区（资产单一真相，Git 友好）
├── config/
│   ├── mcp.json                         # MCP Server 连接定义（密钥仅存 Keychain 引用）
│   ├── datasources.yaml                 # 数据库连接与只读策略
│   ├── ssh.yaml                         # SSH 主机与命令策略
│   └── policies.yaml                    # 全局安全策略与默认审批规则
├── agents/                              # 内置与外部 Agent 定义（*.md, frontmatter + prompt）
├── teams/                               # Agent Team 拓扑与能力范围（*.yaml）
├── skills/                              # 标准技能目录（<name>/SKILL.md + scripts/）
├── kb/                                  # 知识库目录（纯 Markdown 文件树，IDE 直改）
├── workflows/                           # 声明式 3 节点数据 DAG（*.workflow.json）
├── dashboards/                          # AI 组合 Dashboard 声明（*.dashboard.json）
├── tests/                               # 统一测试套件（verification/ evaluation/ web-auto/）
├── artifacts/                           # 持久化产物（按 <YYYY-MM>/<task-slug>/ 归档）
└── exports/                             # 离线 HTML / Bento / Dashboard 导出包

<AppDataDir>/nango/                      # 系统应用数据目录（运行态与缓存，不入 Git）
├── nango.db                             # SQLite WAL（7 张核心运行表 + 轻量辅助表）
├── blobs/                               # 对话与工具大载荷外部化（>8KB 输出/DOM/截图，按 <YYYY-MM>/<sha256> 存放）
├── cache/datasource/                    # DuckDB 只读 Parquet generation 缓存（自动 GC）
├── runtime/pyodide/                     # 本地 WASM 沙箱缓存
└── logs/                                # 结构化脱敏日志

<任意本地代码仓库>/                       # 按需通过 task.workingDir（或 gitWorktree）挂载
```

### 4.3 针对旧版 Nango 的深度重设计清单（为何重新实现而非直搬）

| 领域 | 旧版原型痛点 | 新版干净重设计方案 |
|---|---|---|
| **配置与缓存** | 6 套进程内缓存 + 手动 invalidation 钩子，易出现脏读与漏失效 | **文件即唯一真相**：启动读盘入轻量只读快照，文件 watcher 防抖后整体原子替换快照，零手动失效 |
| **Chatbot UI 与共享状态** | 依赖 CopilotKit 做传输胶水与前端工具桥接，存在 Provider 重挂载与缓存泄漏 QUIRK | **去掉 CopilotKit**，保留自有 Zustand 编辑器栈 / Zod `.strict()` 校验 / 真实 Diff 预览，以 **`useNangoChat` + WebSocket `client_tool` RPC（~200 行）** 替代（详见 §4.4） |
| **Agent 循环与审批** | CopilotKit 黑盒包住循环；内存等待审批最长 300s；后台任务碰审批直接失败 | **Vercel AI SDK 自控 ~400 行循环**：step 边界原子检查点 + 持久化 `interaction`，零内存挂起 |
| **Handoff 机制** | 前端工具触发 React Provider 重新挂载，仅属于 UI 视图切换 | 运行时修改 `session.active_agent_id` + 写入交接摘要，前端无缝跟随事件流 |
| **数据 DAG 工作流** | 旧版从嘈杂聊天记录反推血缘；同步 Refresh 易超时；`forceFresh` 语义混杂 | **Workflow v2**：Agent 直接通过 4 工具构建声明式 3 节点 DAG；数据与配置分离、完整数据与预览分离；**异步可取消 Refresh + 显式 Save Snapshot**（RV-1~RV-8） |
| **三层自动化测试** | 3 套各自为政（run 表/通知/进度割裂）；`node:vm` 无隔离；Judge 挂工具；MCP 无 LLM 评估 | **统一 `TestSuite` + `TestRunner` + 不可变计划**：QuickJS WASM 隔离断言沙箱（R8-4）+ 无工具结构化 `generateObject` Judge（R8-3/R8-13）+ **向 MCP Verification 开放语义评估** + `UIAutomationDriver` 解耦 |
| **成果展示与图表** | 成果混杂在对话流中；A2UI 绑定 `@copilotkit/*/generative-ui` | 独立 **Outcomes / Artifacts** 面板；**自控标准 A2UI v1.0**（含 `EChartWidget` 自定义组件）+ **MCP Apps** 沙箱 iframe + AI 声明式组合 Dashboard |
| **存储与安全** | 42 张 PostgreSQL 表 + 多租户字段 + Portable PG18 集群启停守护 | 7 张核心 SQLite 运行表（`node:sqlite` WAL，零外部进程）+ 四层 Local Capability Security |

### 4.4 去 CopilotKit 后的前端 Chatbot、共享状态（Co-Editing）与 A2UI 替代架构

**核心结论：完全不需要从头重建共享状态系统。** 核查旧代码后确认，`src/components/` + `src/hooks/`（158 个文件）中引用 `@copilotkit/` 的仅 **11 处**；旧版共享状态最核心的 90% 代码（编辑器注册栈 `EditorRegistration[]`、150ms 防抖 `useCopilotDraft`、三层渐进快照、`sanitizeData` 脱敏、10+ 资源 Zod `.strict()` Schema、真实 Diff 计算、琥珀色 Save 写屏障与 `discardDraft` 基线回滚）**本来就是 Nango 自有的纯 React/Zustand 代码**。CopilotKit 只承担了两层很薄的胶水：`useAgentContext`（发上下文）和前端工具回调（调 `propose_page_edit`）。

#### 1. Chatbot 通信替代：`useNangoChat` + WebSocket

自建轻量 `useNangoChat` Hook（约 250–350 行），直接连接 Runtime WebSocket 并按 `CanonicalEvent` 驱动消息流、工具进度、审批挂起卡片、产物卡片与 Steering / Follow-up 输入队列——彻底消除旧版 Provider 重挂载、流式状态错位以及 `SuggestionEngine.removeSuggestionsConfig` 缓存残留等上游 QUIRK。

#### 2. 双向协同编辑机制：`workspaceContext` + `client_tool` over WebSocket

```mermaid
sequenceDiagram
    autonumber
    participant Editor as Left Editor (Zustand Stack)
    participant Chat as Right Chatbot (useNangoChat)
    participant RT as Runtime Daemon (WS Gateway)
    participant LLM as Builtin Agent (AI SDK Loop)

    Editor->>Editor: 150ms debounce + sanitizeData()
    Editor->>Chat: Update workspaceContext snapshot
    Chat->>RT: ws: run.start { message, workspaceContext }
    RT->>LLM: Inject read-only "## Active Workspace Context"
    LLM->>RT: Tool call: propose_page_edit(resourceType, draftData)
    RT->>Chat: ws: client_tool.request { callId, name, args }
    Chat->>Editor: 6 guards + Zod .strict() + real diff preview
    Editor-->>Chat: Apply draft (highlight amber Save button)
    Chat-->>RT: ws: client_tool.result { callId, appliedFields }
    RT-->>LLM: Continue step with tool result
    LLM-->>Chat: Ask user to review & click Save (human write barrier)
```

- 除 `propose_page_edit` / `discard_page_edit` 外，Trace 钻取工具 `get_trace_details` 直接作为服务端工具读取 `run_event`，视图级静态快捷建议直接由前端按当前路由本地计算（零 LLM 开销）。

#### 3. A2UI v1.0 独立渲染层

不再依赖 `@copilotkit/*/generative-ui`，而是按标准 A2UI v1.0 协议实现精简的自控渲染器：
- **组件目录**：基于现有 shadcn/ui + `ECharts` 封装核心展示与交互组件（`EChartWidget`、`KpiCard`、`DataTable`、`Filter`、布局/文本/Tabs/Form），免除 `wrapWithRenderUiNormalizer` 等适配补丁。
- **双模式运行**：Live 模式（当前活跃会话可回传表单/按钮事件至 `useNangoChat`）与 Snapshot 模式（历史会话、切换 Agent、保存的 `/artifacts/[id]` 视图均降级为只读独立渲染）。
- **收益**：整个前端彻底零 CopilotKit 依赖，升级与主题定制 100% 自主可控。

---

## 5. 功能扩展体系（8 大一等扩展点）

所有未来扩展均通过**显式注册契约**接入，**新增能力时不需要修改微内核核心代码**：

### 5.1 `Executor`（统一执行器扩展点）

内置 Agent、外部平台、Coding Agent 与确定性 DAG 在内核眼里**完全平等**：

```ts
export interface Executor {
  readonly kind: "builtin" | "agui" | "rest" | "cli" | "acp" | "a2a" | "workflow";
  discoverCapabilities?(config: ExecutorConfig): Promise<ExecutorCapabilities>;
  start(ctx: RunContext, signal: AbortSignal): AsyncIterable<CanonicalEvent>;
  respond?(interactionId: string, decision: unknown): Promise<void>;
  cancel(runId: string): Promise<void>;
  resume?(run: RunRecord): Promise<"resumed" | "unsupported">;
}
```

- 所有上游异构输出归一为 `CanonicalEvent` 并保留 `raw` 字段，避免信息丢失。
- **A2A v1.0+ 适配器要点**：基于 `@a2a-js/sdk`，支持两阶段 AgentCard 发现（`GetExtendedAgentCard` 动态切端点与技能）、同步 `SendMessage` / SSE 流式、异步 `Task` 生命周期与 `input_required` 映射为微内核持久化 `interaction`、**Push Notifications（Webhook 验签写入 `inbox` 唤醒）** 与断线重订阅 / `GetTask` 轮询兜底、以及 `CancelTask`。
- **未来接入 ACP 编码 Agent 时**：仅需新增 `executors/acp` 适配器，将 `ctx.workingDir`（或可选 `gitWorktree` 隔离目录）传给子进程，它仍共享默认工作区的 MCP、Skills、KB、Task 看板与审批管线。

### 5.2 `OrchestrationStrategy`（编排策略扩展点）

```ts
export interface OrchestrationStrategy {
  readonly id: "react" | "plan_execute" | "router" | "supervisor" | "workflow" | string;
  execute(task: TaskRecord, primitives: KernelPrimitives, signal: AbortSignal): Promise<StrategyResult>;
}
```

未来如需新增“多 Agent 辩论”“投票审查”“流水线迭代优化”等模式，只需组合 `primitives` 注册新策略。

### 5.3 `ToolProvider`（工具与资源扩展点）

```ts
export interface ToolProvider {
  readonly namespace: string; // 如 "mcp:github" | "skill" | "kb" | "db:analytics" | "ssh" | "fs"
  listTools(agentCaps: CapabilityGrant): Promise<ToolDefinition[]>;
  invoke(toolName: string, args: unknown, ctx: ToolExecContext): Promise<ToolResult>;
}
```

统一纳管 MCP Hub、Skills、KB、DataSource/DuckDB、SSH、Sandbox 与本地文件/Shell；**所有 `invoke` 强制经由安全网关拦截审查**。
- **MCP 2026-07-28 原生支持**：
  - 命名空间沿用 `<prefix>_<rawToolName>` 防冲突；鉴权按 **OAuth 2.1 PKCE（一期）→ Pre-registered / CIMD / DCR / mTLS / 白名单 Exec Auth（按需扩展）** 演进。
  - **MCP Tasks（`io.modelcontextprotocol/tasks`）**：工具返回异步任务句柄时，映射为微内核长周期 `task` / `wait_for` 并在完成后写入 `inbox` 唤醒，避免阻塞连接与超时。
  - **MCP Apps（`ui://`）**：发现阶段识别 `_meta.ui.resourceUri` 与 CSP，交由 `OutcomeRenderer` 在沙箱 iframe 中渲染。
  - **Skills over MCP（`io.modelcontextprotocol/skills`）**：通过 `skills/list`、`skills/get` 获取清单与 SHA-256 摘要，按需经 Resources 拉取 `SKILL.md` 与辅助文件，与本地 `skills/` 统一注入 Agent 上下文。

### 5.4 `Trigger`（Inbox 入站事件源扩展点）

```ts
export interface Trigger {
  readonly kind: "cron" | "heartbeat" | "file_watch" | "webhook" | "git_ci" | string;
  start(emit: (event: NewInboxEvent) => Promise<void>, signal: AbortSignal): Promise<void>;
}
```

所有外部世界变化统一转化为带 `dedupe_key` 的标准 `InboxEvent` 投递进微内核。

### 5.5 `DeliveryChannel`（Outbox 出站通知通道扩展点）

```ts
export interface DeliveryChannel {
  readonly id: "desktop" | "slack" | "teams" | "email" | "webhook" | string;
  send(item: OutboxRecord): Promise<void>; // 抛出错误由 Outbox 按退避策略重试
}
```

一期只实现 `desktop`；后续接入 Slack / Teams / 邮件无需改动任何任务或调度逻辑。

### 5.6 `OutcomeRenderer`（UI 渲染与交互扩展点）

在前端 `packages/ui` 按产物/事件类型注册独立渲染器，支持平滑增加：
- **A2UI v1.0 Renderer（自控、零 CopilotKit 依赖）**：内置 `EChartWidget`、KPI、Table、Filter 与 AI 组合 Dashboard，支持 Live / Snapshot 双模式
- **MCP Apps Host**（`sandbox="allow-scripts"` iframe + 声明 CSP + `postMessage` JSON-RPC 桥接；iframe 发起的 `tools/call` 必须回流内核安全网关审批）
- **Bento Slides Renderer**（16:9 增量编辑与演示）
- **Diff / Terminal / Report Renderer**（服务于未来 CLI / ACP 执行器与测试报告）
- **Offline Exporter**（导出单文件 HTML / 静态分享包）

### 5.7 `UIAutomationDriver`（Web / UI 自动化驱动扩展点）

```ts
export interface UIAutomationDriver {
  readonly id: string; // 如 "playwright-mcp" | "chrome-devtools-mcp" | "puppeteer-mcp" | "stagehand"
  readonly kind: "mcp" | "cli" | "native";
  execute(stepSpec: UIAutomationSpec, ctx: ToolExecContext): Promise<UIAutomationResult>;
}

export interface UIAutomationResult {
  output: unknown;
  screenshots: Array<{ mimeType: string; path: string }>;
  domSnapshot?: string;
  logs?: string[];
  metadata?: Record<string, unknown>;
}
```

- **解耦 Playwright**：旧版将 `browser_run_code_unsafe` 及 Markdown 返回解析写死在测试子系统中；新版通过 `UIAutomationDriver` 把**动作执行**与统一双层断言引擎（**QuickJS WASM 隔离沙箱 / JSONPath / JSON Schema + 无工具结构化 `generateObject` LLM Judge**）彻底分离。
- **Playwright MCP 仅作为初期默认驱动**：由于其通过 MCP 协议接入，未来平滑增加 **Chrome DevTools MCP、Puppeteer MCP、Stagehand / Browser Use、Appium / 原生桌面 UI MCP** 时，零改动 `TestRunner`、用例格式与断言引擎。

### 5.8 `ArtifactStorage` & `SharePublisher`（生成物持久化与一键 Web 分享扩展点）

```ts
export interface ArtifactStorage {
  readonly kind: "local-fs" | "s3";
  put(key: string, body: Uint8Array | ReadableStream, meta: ArtifactMeta): Promise<StoredRef>;
  get(key: string): Promise<ReadableStream>;
  delete(key: string): Promise<void>;
  list(prefix?: string): Promise<ArtifactMeta[]>;
}

export interface SharePublisher {
  readonly kind: "s3-link" | "lan-http";
  publish(artifactId: string, opts?: ShareOptions): Promise<{ shareId: string; url: string; expiresAt?: string; token: string }>;
  revoke(shareId: string): Promise<void>;
}
```

- **存储策略（Local-First + 对象存储扩展）**：一期仅实现 `local-fs`；后续通过 `@aws-sdk/client-s3` 接入 **S3 / MinIO / Cloudflare R2 / Aliyun OSS**，支持“本地先落盘保证秒开、后台经 Outbox 异步备份同步至对象存储”。
- **一键 Web 分享边界（只读静态快照，零控制面暴露）**：
  - **首选 `s3-link`**：一键打包自包含静态 HTML / JSON 快照并上传至 S3/MinIO 或静态托管，生成只读访问链接（支持过期时间、可选口令与一键撤销）；即使本机休眠或关机，接收人仍可在浏览器打开。
  - **备选 `lan-http`**：内置轻量局域网只读路由（`http://<lan-ip>:<port>/s/<token>`），严格只返回已发布快照的静态资源，绝不暴露 API 控制面、绝不触发 LLM 或查询源数据库。

---

## 6. 技术验证（P0）与分阶段演进路线

### 6.1 P0：聚焦式技术验证（1 周，砍掉发散对比）

不再同时对 OpenClaw、DeepSeek Harness、LangGraph.js 写 4 套改造原型，而是**精准验证自研微内核**：

- **Day 1（源码精读吸收）**：精读 OpenClaw（Gateway / Session Lane / Heartbeat）与 Holon（WorkItem / WaitFor / Inbox 注入防提示词税）关键源码，确认无遗漏边缘情况。
- **Day 2–5（最小无头微内核 Spike）**：用 **Vercel AI SDK + 自控 Loop + `node:sqlite`** 实现原型，跑通以下**统一验收场景**：
  1. Supervisor 用 **Plan-Execute** 生成计划并挂起等待用户确认计划；
  2. 确认后**并行 `spawn` 3 个子任务**，其中 1 个调用高危需审批工具；
  3. **执行中途强杀进程**，重启应用；
  4. 崩溃状态正确呈现（未完成副作用工具不盲目重放，审批挂起点完整恢复）；
  5. 批准挂起审批后子任务继续完成；
  6. 3 个子任务全部终态后，`join_all` **仅唤醒 Supervisor 一次**汇总报告并写入 `outbox`；
  7. 验证运行中 **Steering 插话**生效，以及一次 **Router → 运行时 Handoff** 会话切换。
  - *（可选：如对 `pi-agent-core` 仍有疑虑，Day 5 用同一接口做半天至 1 天循环层对比。）*
- **Day 6–7（契约冻结）**：定稿 7 表 Schema、验证 `node:sqlite` `{ allowExtension: true }` 扩展加载能力、冻结 `CanonicalEvent` 与 WebSocket RPC 协议、8 大扩展点 TypeScript 接口与新仓库 `AGENTS.md`（保留所有硬安全规则）。

### 6.2 分阶段实施路线

| 阶段 | 周期 | 核心交付 | 验收里程碑 |
|---|---|---|---|
| **P1：新骨架 + 微内核 + 共享状态 UI** | 3–4 周 | 新 Monorepo（`shared/kernel/runtime/domains/ui/desktop`）；完整 7 表微内核与 7 原语；四层安全网关；Keychain；默认工作区文件加载（Agents/Teams/Skills）+ watcher；基础 MCP Hub（含 OAuth PKCE）；本地文件/CLI；**自研 `useNangoChat` + WebSocket Shared State（`workspaceContext` + `client_tool` Co-Editing，首批接入 Agent/Skills/MCP 编辑器）**；任务看板 / Inbox 审批；桌面通知 | P0 统一验收场景与“右侧 AI 共编左侧表单并亮起琥珀色 Save”在桌面应用中端到端通过，关窗托盘后台持续跑任务 |
| **P2：编排深化 + 最新 MCP/A2A 协议** | 2–3 周 | 完善全部 6 种编排策略；Cron 与 Heartbeat 常驻；**MCP 2026-07-28** 异步 **MCP Tasks** 与 **Skills over MCP**；统一 `Executor` 实现：AG-UI、REST、CLI 与 **A2A v1.0+（两阶段发现 / 同步 SSE / 异步 Task / `input_required` / Push Webhook 进 Inbox）** | Supervisor 可混合编排内置 Agent、异步 MCP Task 与外部 A2A/REST/CLI Agent 完成跨阶段并行任务 |
| **P3：Workflow v2 + A2UI + 统一测试平台** | 4–5 周 | DataSource + DuckDB/Parquet（解决 RV-1 方言一致）；**Workflow v2**（Agent authoring 4 工具 + 数据与配置分离 + 异步可取消 Refresh + 显式 Save Snapshot）；断网 Pyodide/本地 Sandbox（RV-2）；SSH；文件化 KB；**自控标准 A2UI v1.0** + `EChartWidget` + **MCP Apps** + Bento + Dashboard + 静态导出 + **`ArtifactStorage`（本地实现）与局域网只读分享路由 `/s/<token>`**；**统一三层测试引擎**（QuickJS WASM 断言沙箱 + 无工具结构化 `generateObject` Judge 并**向 MCP Verification 开放语义评估** + `UIAutomationDriver` 默认 Playwright MCP + 闭环 Tester Copilot） | 旧版全部核心护城河能力及两大改进文档（Workflow v2 / Auto-Test）在新版完整验收 |
| **P4：常驻生态与云存储多端增强** | 按需 | ACP（含 `workingDir`/`gitWorktree` 隔离）执行器；更多 `UIAutomationDriver`（如 Chrome DevTools MCP / Stagehand）；按需启用 `sqlite-vec` + `FTS5` 混合向量检索（或百万级 DuckDB `vss`）；**`S3CompatibleArtifactStore`（S3 / MinIO / R2 / OSS 持久化与异步备份）+ 一键 Web 分享链接发布（公开/预签名 URL、过期与撤销）+ 本人多端 Web 控制面接入（带鉴权 Token）**；企业级 MCP 鉴权（CIMD/DCR/mTLS/白名单 Exec Auth）；File Watcher / Webhook / Git 触发器；Outbox 的 Slack / Teams / 邮件通道；按实际内存痛点评估桌面壳切 Tauri v2 | 外部事件触发后台任务并推送至 IM，生成物一键发布 Web 分享链接，可随时挂载本地代码仓库协作 |

---

## 7. 新仓库文档体系规划（从架构到各功能）

### 7.1 为什么重构文档体系

旧版 `docs/` 积累了 **46 篇扁平文档**：现行架构、未落地的改进提案、重复的运行时子文档以及已废弃的 Docker / RBAC / CopilotKit 文档混杂在一起，检索困难且极易与代码漂移。新仓库文档遵循 4 条原则：

1. **按抽象层级分目录**：分为 `01-architecture`、`02-kernel`、`03-protocols`、`04-features`、`05-guides` 与 `adr` 六层，精选约 **25 篇**高密度文档，职责零重叠。
2. **活文档与决策记录分离**：`01`–`05` 只描述**当前已生效的契约与行为**；选型理由、方案对比与历史取舍一律归档至 `docs/adr/`（只增不改），绝不在主文档中堆叠“改进提案”或大段待办草稿。
3. **随阶段同步交付**：每篇文档锚定到 P0–P4 交付阶段，功能验收时对应文档同步落地，避免集中补文档导致失真。
4. **面向人与 AI 助手双受众**：根目录保留精简的 `AGENTS.md` + `docs/README.md` 作为统一索引；源码文件头仅保留 ≤ 3 行的文档指针。

### 7.2 未来文档完整目录树

```text
<nango-next-repo>/
├── README.md                                  # 项目定位、快速启动、目录导览
├── AGENTS.md                                  # AI 协作规则、硬安全红线、构建测试命令
└── docs/
    ├── README.md                              # 文档总索引（按角色与任务导航）
    ├── 01-architecture/                       # 【全局架构层】5 篇
    │   ├── overview.md                        # Monorepo 分层、单向依赖图与核心数据流
    │   ├── workspace-and-storage.md           # 双层工作区、SQLite/DuckDB/Blob/S3 分工与向量预留
    │   ├── security-model.md                  # 四层 Local Capability Security 与审批红线
    │   ├── protocol-and-gateway.md            # CanonicalEvent、Hono + WS RPC 与多端接入边界
    │   └── desktop-shell.md                   # Electron 壳职责、托盘常驻、Keychain 与自动更新
    ├── 02-kernel/                             # 【微内核层】5 篇
    │   ├── state-machine-and-recovery.md      # 7 表 Schema、状态机、Step 检查点与崩溃恢复算法
    │   ├── orchestration.md                   # 7 原语与多范式策略（ReAct/Plan-Exec/Router/Supervisor/Handoff）
    │   ├── always-on-inbox-outbox.md          # Inbox/Outbox、Session Lane、Cron/Heartbeat 与防注入
    │   ├── agent-loop-and-context.md          # 自控 AI SDK Loop、Steering/Follow-up 与分层压缩
    │   └── hitl-interactions.md               # 零内存挂起审批、提问/表单与计划确认闭环
    ├── 03-protocols/                          # 【外部协议层】3 篇
    │   ├── executors.md                       # 统一 Executor 契约（AG-UI / REST / CLI / ACP）
    │   ├── mcp-hub.md                         # MCP 2026-07-28（Tasks / Apps / Skills over MCP）与 OAuth
    │   └── a2a-client.md                      # A2A v1.0+（两阶段发现 / SSE / 异步 Task / Push Webhook）
    ├── 04-features/                           # 【功能子系统层】8 篇
    │   ├── agents-and-teams.md                # 文件化 Agent/Team 配置、能力授权与管理 UI
    │   ├── skills-and-kb.md                   # 本地文件化 Skills（SKILL.md）与 KB 目录树
    │   ├── local-tools-and-sandbox.md         # 受控本地文件/CLI、SSH 与断网沙箱（Pyodide/本地/容器）
    │   ├── datasources-and-duckdb.md          # 多源库连接、SQL 方言策略与 DuckDB/Parquet 缓存
    │   ├── workflow-dag.md                    # Workflow v2（3 节点 DAG、数据/配置分离、异步 Refresh、快照）
    │   ├── outcomes-and-sharing.md            # A2UI v1.0、ECharts、Bento、Dashboard、ArtifactStorage 与一键 Web 分享
    │   ├── shared-state-coediting.md          # useNangoChat、编辑器注册栈、client_tool 双向共编
    │   └── testing-platform.md                # 统一测试引擎、QuickJS 断言、无工具 Judge（含 MCP 评估）、UIAutomationDriver 与 QA Copilot
    ├── 05-guides/                             # 【开发与扩展指南】3 篇
    │   ├── extension-development.md           # 8 大一等扩展点开发手册（含最小示例）
    │   ├── testing-and-verification.md        # 无头内核崩溃测试、适配器契约测试与 E2E 规范
    │   └── coding-conventions.md              # TS strict、错误处理、注释标记与 Commit 规范
    └── adr/                                   # 【架构决策记录】只增不改
        ├── 0000-template.md
        ├── 0001-ts-microkernel-and-electron.md
        ├── 0002-sqlite-duckdb-blob-storage.md
        ├── 0003-replace-copilotkit-with-ws.md
        └── 0004-unified-testing-quickjs-judge.md
```

### 7.3 文档职责、需求映射与分阶段交付表

| 目录 / 文档 | 核心契约内容 | 覆盖需求组 | 首次落盘 |
|---|---|---|---|
| `README.md` / `AGENTS.md` / `docs/README.md` | 项目入口、硬安全边界、命令清单与文档导航 | 全局 | **P0** |
| `docs/adr/0001` – `0004` | 技术栈（TS vs Rust）、存储分工、去 CopilotKit 与统一测试决策依据 | 全局 | **P0** |
| `01-architecture/overview.md` · `workspace-and-storage.md` · `protocol-and-gateway.md` | 分层边界、双层工作区、SQLite/DuckDB/Blob 分工、CanonicalEvent 与 WS 契约 | G1 / G5 / G8 | **P0**（P1 补全实现细节） |
| `01-architecture/security-model.md` · `desktop-shell.md` | 四层能力授权、审批红线、Electron Sidecar 守护与 Keychain | G8 | **P1** |
| `02-kernel/*`（全部 5 篇） | 7 表模型、状态机恢复、7 原语、Inbox/Outbox、Loop 与 HITL 契约 | G1 / G2 | **P0**（草案）→ **P1**（定稿） |
| `04-features/shared-state-coediting.md` · `agents-and-teams.md` | `useNangoChat`、编辑器栈、`client_tool` 共编与 Agent/Team 文件格式 | G3 / G4 | **P1** |
| `04-features/local-tools-and-sandbox.md`（本地 FS/CLI 部分） | 路径 Jail、`workingDir` 挂载与本地 CLI 执行策略 | G5 | **P1**（P3 补 SSH/Sandbox） |
| `03-protocols/*`（全部 3 篇） | `Executor`、MCP 2026-07-28（Tasks / Apps / Skills over MCP）、A2A v1.0+ | G3 | **P2**（P4 补 ACP 与企业鉴权） |
| `04-features/datasources-and-duckdb.md` · `workflow-dag.md` | SQL 方言一致性（RV-1）、Parquet GC、3 节点 DAG 与异步 Refresh | G5 / G6 | **P3** |
| `04-features/skills-and-kb.md` · `outcomes-and-sharing.md` | Skills/KB 文件规范、自控 A2UI v1.0、MCP Apps、局域网只读分享 | G5 / G6 | **P3**（P4 补 S3/MinIO 分享） |
| `04-features/testing-platform.md` | 统一测试平台、QuickJS 断言、无工具 Judge（含 MCP）、`UIAutomationDriver`、Tester Copilot | G7 | **P3** |
| `05-guides/*`（全部 3 篇） | 8 大扩展点接入模板、无头恢复测试指南、代码与注释规范 | 全局 | **P1**（随 P2–P4 增量补充） |

### 7.4 文档治理与防漂移守则

- **契约改动同 PR 同步**：凡修改数据库 Schema、WS 协议、扩展点接口或安全策略的 PR，必须同步更新对应活文档；功能细节未变动时不刷无关文档。
- **活文档禁写“规划态”长文**：未来设想一律放进 GitHub Issue 或 `adr/`，避免读者混淆“已实现”与“计划中”。
- **沿用简洁注释标记**：保留 `// QUIRK:`、`// SECURITY:`、`// CONTRACT:` 三类标记，遇到复杂设计直接链向对应 `docs/` 文档路径，不再在代码注释里复制长篇规格。

---

## 8. 基线确认清单（Review Checklist）

以下 9 项核心决策已于 2026-12-20 汇总成 v1.4 定稿基线，作为新仓库开发与验收的统一依据：

- [x] **1. 语言与桌面壳**：首期采用 **全栈 TypeScript（Node 24 LTS + Electron + React 19/Vite）**，通过 Daemon + WS 解耦保留未来换壳 Tauri v2 的自由度。
- [x] **2. 微内核边界与数据模型**：采用 **7 张核心 SQLite 表 + 7 个编排原语 + 单一主干 `inbox → task → run → outbox`**，以及 **“Vercel AI SDK 自控 ~400 行循环 + 自研微内核”** 路线。
- [x] **3. 工作区双层模型**：采用 **全局默认工作区（全部资产共享）+ 任务级可选 `workingDir`/`gitWorktree`（代码开发按需挂载）**。
- [x] **4. 安全红线**：**所有 Inbox 唤醒事件只作为不可信数据注入**，且**无人值守/定时任务触碰写操作强制持久化挂起待审批**。
- [x] **5. 启动节奏**：按 **P0（1 周聚焦验证）→ P1 → P2 → P3 → P4** 推进。
- [x] **6. 存储与自动化解耦**：`node:sqlite`（OLTP + 按需 `sqlite-vec`/`FTS5` 派生向量索引）与嵌入式 **DuckDB 2.0 + Parquet**（专职 OLAP）分工明确；Web Auto 抽象为 **`UIAutomationDriver`**（第 7 大扩展点）。
- [x] **7. v1.2 基线能力**：**G1–G8 分组需求与验收基准**；去 CopilotKit 后的 **`useNangoChat` + WebSocket `client_tool` 共享状态与自控 A2UI v1.0**；**MCP 2026-07-28（Tasks / Apps / Skills over MCP）与 A2A v1.0+（异步 Task / Push Webhook）**；**Workflow v2**；**统一测试平台（QuickJS WASM + 无工具 `generateObject` Judge 并向 MCP Verification 开放语义评估）**。
- [x] **8. v1.3 持久化与分享定稿**：对话历史与工具调用由**微内核通过 SQLite WAL + `blobs/` 文件系统外部化**混合持久化（支持导出 Markdown/JSONL）；生成物抽象为 **`ArtifactStorage` & `SharePublisher`**（第 8 大扩展点），一期本地存储 + 局域网只读分享 `/s/<token>`，后续支持 **S3 / MinIO** 归档同步与**一键 Web 分享链接**（零控制面暴露）。
- [ ] **9. v1.4 文档体系规划待过目**：新仓库按 6 层目录重构约 **25 篇活文档 + `adr/` 决策记录**，与 P0–P4 随代码同步交付，彻底替代旧版 46 篇扁平混杂文档。
