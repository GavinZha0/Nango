<div align="center">
  <img src="public/logo.png" alt="Nango" width="120" />

  <h1>Nango</h1>

  <p><strong>面向小团队的 AI 原生协作工作空间</strong></p>

  <p>
    与 <strong>Nango</strong> 聊天，你的 AI 队友。将一次性答案转化为
    可刷新、可共享的数据产品，让整个团队都能在此基础上构建。
  </p>

  <p>
    <img alt="Next.js"     src="https://img.shields.io/badge/Next.js-16-black?logo=next.js" />
    <img alt="React"       src="https://img.shields.io/badge/React-19-149eca?logo=react" />
    <img alt="TypeScript"  src="https://img.shields.io/badge/TypeScript-5-3178c6?logo=typescript" />
    <img alt="PostgreSQL"  src="https://img.shields.io/badge/PostgreSQL-18-336791?logo=postgresql" />
    <img alt="Drizzle ORM" src="https://img.shields.io/badge/Drizzle-ORM-C5F74F" />
    <img alt="Tailwind"    src="https://img.shields.io/badge/Tailwind-4-38bdf8?logo=tailwindcss" />
    <img alt="CopilotKit"  src="https://img.shields.io/badge/CopilotKit-AG--UI-7c3aed" />
    <img alt="License"     src="https://img.shields.io/badge/License-MIT-blue" />
  </p>

  <p>
    <a href="https://github.com/GavinZha0/nango/actions/workflows/lint-and-type-check.yml"><img alt="Lint" src="https://github.com/GavinZha0/nango/actions/workflows/lint-and-type-check.yml/badge.svg?branch=main" /></a>
    <a href="https://github.com/GavinZha0/nango/actions/workflows/e2e-tests.yml"><img alt="E2E" src="https://github.com/GavinZha0/nango/actions/workflows/e2e-tests.yml/badge.svg?branch=main" /></a>
    <a href="https://github.com/GavinZha0/nango/actions/workflows/release-please.yml"><img alt="Release" src="https://github.com/GavinZha0/nango/actions/workflows/release-please.yml/badge.svg" /></a>
    <a href="https://github.com/GavinZha0/nango/pkgs/container/nango"><img alt="GHCR" src="https://img.shields.io/badge/ghcr.io-nango-2496ed?logo=docker&logoColor=white" /></a>
    <a href="https://github.com/GavinZha0/nango/releases"><img alt="Release version" src="https://img.shields.io/github/v/release/GavinZha0/nango?include_prereleases&sort=semver&color=green" /></a>
  </p>

  <p>
    <a href="#快速开始docker"><strong>快速开始</strong></a> ·
    <a href="#开发设置">开发设置</a> ·
    <a href="#桌面端应用-electron">桌面端</a> ·
    <a href="#架构概览">架构概览</a> ·
    <a href="docs/">文档</a>
  </p>
</div>

---

Nango 的功能设计围绕 **AI Engine（智能协作）** 与 **Artifact Engine（交付物管理）** 两大产品支柱展开，它们相辅相成：

* **多源智能接入与协议统一**：支持桥接外部代理平台（agno, Mastra, Dify）或直接基于 raw LLM（OpenAI, DeepSeek, Ollama 等）构建内置代理，并在服务端统一转换为 **AG-UI 协议** 输送至前端，保持一致的交互体验。
* **内置语音识别与常开麦 (SenseVoice / OpenAI / Deepgram / FunASR)**：原生支持基于前端 Client-VAD 的连续语音活动检测与快捷键触发（`Ctrl+Shift+M` / `Cmd+Shift+M`）。预置集成 **SenseVoice ASR**（`markgzhou/sensevoice-asr-server`）本地离线语音识别服务。
* **多代理编排协作 (Supervisor-Specialist)**：主管代理（Nango）能自动编排、分发或移交任务给其他专家代理，支持同步调用、工具路由和异步处理。
* **丰富的工具生态**：原生支持并将 **MCP（Model Context Protocol）** 服务、数据库常驻 **Skills（脚本技能）**、**SSH 主机连接** 以及 **数据源 (Data Sources)** 作为扩展工具绑定至代理。
* **Credential 凭证统一管理与安全使用**：所有第三方服务凭证（如 API 密钥、数据库账密、SSH 密钥等）在后台使用 **AES-256-GCM** 加密存储，仅在服务端解密使用，支持零停机密钥轮转，保证敏感凭证绝不暴露给浏览器或客户端。
* **受控数据访问与双模代码沙箱**：提供只读及表级黑白名单安全策略，SQL 解析校验后缓存为 Parquet 供代码沙箱复用。支持 `dify-sandbox` 容器沙箱（Docker 默认）与内置 **Pyodide WebAssembly** Python 沙箱（桌面端默认，零 Docker 依赖）。
* **异步调度与统一历史审计**：支持一键或周期性定时调度触发任务，异步执行结果自动推送至通知中心。内置与外部会话共享同一 PostgreSQL 存储，并提供管理员 run-forensics 页面审计运行 timeline。
* **交付物管理与一键保存 (Artifacts)**：提供类似文件系统的目录树，分类管理 AI 产出的图表、代码、HTML、图片、PPT、报告等交付物（Artifacts），支持从聊天会话中一键保存并保留溯源。
* **动态看板组装 (Dashboard)**：支持将多个 Artifacts 组合为网格布局的看板，发布并共享稳定 URL。
* **工作流驱动与活态更新 (Workflow-backed refresh & Re-creation)**：保存的交付物后端绑定了重放工作流。用户无需重新向 AI 对话提问，即可直接应用时间或维度过滤器过滤图表，或者重跑工作流以刷新实时数据；亦可在编辑器中借助 AI 二次微调工作流以调整并保存新版本。
* **Web 自动化测试 (Web Auto)**：基于 Playwright 的确定性浏览器自动化回归测试体系，具备两层断言评估（Node.js VM 沙箱表达式断言 + LLM 语义视觉评估），支持 SSE 实时运行进度流式广播。
* **断言验证与质量评估 (Verification & Evaluation)**：为 MCP 工具/工作流提供确定性输出断言测试，为 AI 对话代理提供基于 LLM-as-Judge 的对话质量评估。

---

![Nango architecture diagram](public/image/nango-ui.png)

## 快速开始（Docker）

运行 Nango 的最快路径。仅需要 **Docker**（≥ 20.10）和
**Docker Compose** v2。

### 1. 克隆

```bash
git clone https://github.com/GavinZha0/Nango.git
cd nango
```

### 2. 创建 `.env`

```bash
cp .env.example .env
```

在应用启动之前，你**必须**设置两个加密变量：

```bash
# 生成一个 32 字节的十六进制密钥
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
# → 例如 c60f15a2dd1bdecd92bca72728ec8104c0570832e9d8827592bfa865ba35fc5a
```

将其放入 `.env`：

```dotenv
CREDENTIAL_ENCRYPTION_ACTIVE_KEY_ID=k1
CREDENTIAL_ENCRYPTION_KEYRING=k1=<你刚刚生成的64位十六进制>

# 还要设置一个长随机会话密钥（32+ 字符）
BETTER_AUTH_SECRET=<另一个长随机字符串>
NO_HTTPS=1
```

### 3. 启动所有内容

从 GitHub Container Registry 拉取发布的多架构镜像：

```bash
docker compose up -d
```

或从源代码本地构建（开发者模式）：

```bash
docker compose up -d --build
```

要升级到更新的发布镜像：

```bash
docker compose pull && docker compose up -d
```

这将启动：

| 容器 | 用途 | 宿主机端口（仅回环） | Docker 内网地址 |
|---|---|---|---|
| `nango-app` | Nango Next.js 服务器（启动时自动运行 DB 迁移） | `9300` | — |
| `nango-db`  | PostgreSQL 18 | `127.0.0.1:5433` → `5432` | `nango-db:5432` |
| `sandbox`   | dify-sandbox（隔离的 Python/Node.js 代码执行沙箱） | `127.0.0.1:8194` | `http://sandbox:8194` |
| `playwright`| Playwright MCP（浏览器自动化） | `127.0.0.1:8931` | `http://playwright:8931/mcp` |
| `sensevoice`| SenseVoice ASR 语音识别服务 | `127.0.0.1:10085` → `8000` | `http://sensevoice:8000` |
| `searxng`   | SearXNG 自托管网页搜索 | `127.0.0.1:8680` → `8080` | `http://searxng:8080` |

然后打开 **http://localhost:9300**。

> 💡 **内置伴生服务注册说明**：
> 系统不会在启动时自动预注册上述凭证或 MCP，请根据你实际启用的服务在 **管理后台 → 凭证 / MCP** 中自行添加（SenseVoice、SearXNG 无鉴权，密钥填 `none` 即可；Dify Sandbox 默认密钥为 `dify-sandbox`）。`nango-app` 运行在 Docker 内时填写 **Docker 内网地址**；宿主机运行 `pnpm dev` 时填写 `http://127.0.0.1:<端口>`。

**第一个注册的用户自动成为管理员**。从
管理员用户管理页面，你可以将队友提升为 `editor`
（资源构建者）或保持为 `user`（消费者）。

兼容 **Podman**：在每个命令中将 `docker` 替换为 `podman`。

---

## 开发设置

用于贡献或针对热重载开发服务器运行。

### 先决条件

| 工具 | 版本 |
|---|---|
| Node.js | **≥ 24** (LTS) |
| pnpm    | **≥ 12**（通过 `packageManager` 固定） |
| Docker  | 需要用于捆绑的 Postgres **以及**代码执行工具使用的 Python 沙盒镜像 |
| PostgreSQL | 18（或使用捆绑的 `pnpm docker:db`） |

### 运行它

```bash
npm install -g pnpm@12   # corepack ≤ 0.36 暂不支持 pnpm 12 原生二进制
pnpm install

cp .env.example .env     # 设置 CREDENTIAL_ENCRYPTION_KEYRING、
                         # CREDENTIAL_ENCRYPTION_ACTIVE_KEY_ID
                         # 和 BETTER_AUTH_SECRET — 见上面的快速开始

pnpm docker:db           # localhost:5433 上的 Postgres 18
pnpm db:migrate          # 应用架构

pnpm dev                 # http://localhost:9300 上的 Next.js with Turbopack
```

---

## 桌面端应用 (Electron)

Nango 提供完全自包含的本地桌面应用程序（支持 **Windows NSIS x64** 与 **macOS DMG arm64/x64**），与 Docker 部署 100% 共享核心代码和 PostgreSQL 18 数据模型，终端用户**无需安装 Docker、PostgreSQL 或管理员提权**即可开箱使用。

### 桌面端核心特性

- **开箱即用的自包含运行时**：内置便携版 PostgreSQL 18、独立 Node.js 24 LTS 与 DuckDB 2.0 离线扩展；主密钥通过操作系统密钥链（Windows DPAPI / macOS Keychain）加密存储；支持关闭到系统托盘后台常驻，保证定时调度与异步任务持续执行。
- **内置 Pyodide WASM Python 沙箱**：默认启用 `sandbox.mode = "wasm"`，每次运行在独立的 Node 24 `--permission` 隔离子进程 + 纯内存 MEMFS 中执行 Python 代码（覆盖 `run_code_in_sandbox`、`run_skill_script` 与工作流 Python 节点）；支持在配置中指定 Pyodide 版本（`sandbox.wasm.pyodide_version`，默认 `314.0.8`），并按脚本 `import` 自动按需下载缓存 `numpy`、`pandas`、`pyarrow`、`pytz`、`scikit-learn`、`duckdb` 等计算包。
- **原生 `stdio` MCP 与精选 MCP 市场**：桌面端默认开启 `stdio` MCP（复用内置 Node 运行时），并在 MCP 面板内置可搜索的 **MCP Market**，支持一键安装 `@playwright/mcp`、`uvx` 等本机工具进程并自动托管进程树清理。
- **本地工作空间与受控宿主机工具**：预置路径监狱保护的文件工具（默认指向 `<文档>/nango_space`）与原生系统目录选择器；支持本地 Skill 目录直读导入（自动记录源路径并在重名覆盖时对比版本）；提供受安全守卫与人工审批保护的本地命令执行工具（`run_local_command`）。

### 桌面端本地开发

无需打包 `standalone.tar`，一条命令即可用 Electron 窗口直连热重载 Next.js 开发服务器（自动注入 `NANGO_DESKTOP=1`）：

```bash
pnpm desktop:dev
```

### 桌面端打包流程

#### 1. 获取预置运行时二进制文件

下载当前平台对应的便携版 PostgreSQL 18、Node.js 24 LTS 以及 DuckDB 2.0 离线扩展文件：

```bash
# 自动检测当前操作系统与架构（亦可显式指定 --platform=win32|darwin --arch=x64|arm64）
pnpm desktop:fetch-binaries
```

下载产物将存放在 `desktop/resources/` 目录下（`pg/`、`node/`、`duckdb-extensions/`）。

#### 2. 构建独立运行时并打包归档

以独立模式（Standalone）编译 Next.js，自动修补补全 `.pnpm` 运行时依赖闭包，并将 `.next/standalone` 打包归档为 `desktop/resources/standalone.tar`：

```bash
pnpm desktop:build-standalone
```

该命令将生成 `desktop/resources/standalone.tar`（包含 `server.js`、数据库迁移脚本、静态资源及完整的 `node_modules` 运行时闭包）。

#### 3. 生成安装程序

使用 `electron-builder` 生成最终的桌面安装程序：

```bash
pnpm desktop:dist
```

打包产物位于 `dist/desktop/` 目录下：
- **Windows**: `dist/desktop/Nango Setup <version>.exe`
- **macOS**: `dist/desktop/Nango-<version>.dmg`

终端用户首次启动时，应用会自动解压运行时至用户数据目录（Windows 为 `%APPDATA%\nango`，macOS 为 `~/Library/Application Support/nango`），自动就地实体化依赖联接并启动内置 PostgreSQL 18 完成数据库迁移，**全程无需管理员提权**。详细架构见 [`docs/desktop-architecture.md`](docs/desktop-architecture.md)。

---

## 架构概览

![Nango 架构图](docs/diagrams/architecture-diagram.png)

---

## 贡献

欢迎贡献。在打开 PR 之前：

1. 浏览 [`docs/`](docs) 下与你接触的子系统相关的设计说明。
2. 运行 lint、type-check 和测试（见 `package.json`）。
3. 对于架构更改，生成 Drizzle 迁移并提交**两者**
   SQL 文件和快照。

---

## 许可证

[MIT](LICENSE) © Nango 贡献者。

<p align="right"><sub>Nango 故意保持小众、有主见且团队导向。我们希望它让你的 AI 感觉像一个同事，而不是自动售货机。</sub></p>
