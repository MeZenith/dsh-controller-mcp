# dsh-controller-mcp

一个轻量级 MCP（Model Context Protocol）桥接控制器，用于把上层 AI 编程助手（如 Antigravity 等）的编码、重构与排查任务，稳定派发给本地 **DeepSeek Harness (`dsh` CLI)** 执行，并回收精简的结果简报。

## 核心特性

- **双定时器看门狗（防假死 & 防卡死）**
  - **空闲熔断**（默认 `60s`）：`dsh` 连续无流式输出时快速终止，避免服务端排队或假死干等。
  - **总耗时上限**（默认 `240s`）：防止单次任务撞上上层 MCP 调用约 5 分钟的硬超时；触发后保留 `sessionId`，支持下一轮续跑收尾。
  - **强杀兜底**：Windows 下 `taskkill` 失败时自动回退 `SIGKILL`，并在 `1.5s` 后强制毁流结算，杜绝 MCP 进程挂死。
- **开局省时 + 续聊保缓存**
  - **新建会话**（未传 `sessionId`）：支持通过 `context` 注入轻量接口速查头、通过 `contextFiles` 安全读取项目内参考文档（自带路径越界与软链接逃逸拦截），并附带精简执行纪律，减少 `dsh` 开局全盘扫目录的耗时。
  - **续聊会话**（传入 `sessionId`）：原样透传指令，不重复注入前置模板，最大限度保护 Prompt Cache 命中率。
- **JSON 事件流清洗与内存保护**
  - 自动过滤启动杂音与 `thinking` 思考过程，提炼步数、Token 消耗 / 缓存命中与最终回复。
  - 限制进程标准输出缓存上限（保留头尾关键事件）并在异常退出时兜底保留非 JSON 错误尾部。
- **多模型预设切换**
  - 默认直连 `dsh` 原生自带模型（如 **DeepSeek-V4.1-Flash**，无需补丁）。
  - 自动扫描 `patches/` 目录下的 `.yml` / `.yaml` 补丁文件，按次通过 `preset` 参数切换模型或思考深度，新增补丁无需改代码。
- **通用后置校验与改动清单**
  - 支持传入 `verifyCmd`（如 `npm test`、`tsc --noEmit` 等），任务完成后自动在目标工作区执行校验，并附带 `git status --short` 改动清单。

---

## 环境要求

- **Node.js**：`>= 20.12.0`（使用了原生 `process.loadEnvFile`）
- **本地 `dsh` CLI**：已安装并配置好模型与 API Key，且可在终端直接执行 `dsh headless --help`

---

## 快速开始

### 1. 安装依赖

```bash
npm install
```

### 2. 配置环境变量

复制 `.env.example` 为 `.env`，按需调整配置（`.env` 已被 `.gitignore` 忽略）：

```bash
cp .env.example .env
```

常用配置项（见 [.env.example](.env.example)）：

| 变量名 | 默认值 | 说明 |
| --- | --- | --- |
| `DEFAULT_PRESET` | `deepseek` | 留空或填 `deepseek` / `ds-v4.1-flash` 使用 `dsh` 原生默认模型；也可填 `patches/` 下的文件名（如 `minimax-flash-fast`） |
| `IDLE_TIMEOUT_SEC` | `60` | 单步空闲熔断秒数（允许范围 `15 ~ 300`） |
| `MAX_TIMEOUT_SEC` | `240` | 总耗时硬上限秒数（允许范围 `60 ~ 900`，建议 `<= 240` 避开上层 MCP 超时） |
| `VERIFY_TIMEOUT_SEC` | `20` | 后置校验命令独立超时秒数（允许范围 `5 ~ 120`） |

### 3. 接入 MCP 客户端

在你的 MCP 客户端配置文件（例如 `mcp_config.json`）中添加：

```json
{
  "mcpServers": {
    "dsh-worker": {
      "command": "node",
      "args": ["D:/path/to/dsh-controller-mcp/index.js"]
    }
  }
}
```

> 请将路径替换为本仓库在你本机的实际绝对路径。

---

## 工具说明：`run_dsh_task`

| 参数 | 必填 | 说明 |
| --- | --- | --- |
| `projectDir` | 是 | 目标项目工作区的绝对路径 |
| `task` | 是 | 清晰、具体的单次任务描述（建议写明涉及文件与需求） |
| `sessionId` | 否 | 留空新建干净会话；填入上次简报中的 `sessionId` 可精准续聊并复用缓存 |
| `permissionMode` | 否 | `workspace-write`（默认，允许改文件）或 `read-only`（只查不改） |
| `preset` | 否 | 模型补丁预设名称；留空或传 `deepseek` / `ds-v4.1-flash` 走原生模型，也可传 `patches/` 下的备选预设名 |
| `context` | 否 | 轻量化项目接口速查文本（仅新建会话注入） |
| `contextFiles` | 否 | 项目内参考文件的相对路径数组（如 `["PROJECT_MAP.md"]`，仅新建会话安全读取并注入） |
| `verifyCmd` | 否 | 后置只读/测试校验命令（如 `npm test`、`tsc --noEmit`） |
| `fastDiscipline` | 否 | 默认 `true`，新建会话时附加精简执行纪律，减少无意义扫目录 |
| `idleTimeoutSec` | 否 | 覆盖默认的单步空闲熔断秒数 |
| `maxTimeoutSec` | 否 | 覆盖默认的总耗时硬上限秒数 |

---

## 自定义模型预设（`patches/`）

仓库自带两个示例补丁放在 `patches/` 目录：
- `patches/minimax-flash-fast.yml`（`reasoningEffort: low`）
- `patches/minimax-flash.yml`（`reasoningEffort: high`）

你可以按相同格式放入新的 `.yml` / `.yaml` 文件，工具每次执行时会自动扫描该目录并按文件名作为 `preset` 名称加载。

---

## 运行测试

```bash
npm test
```

使用 Node.js 内置 `node:test` 运行看门狗熔断、输出解析、路径防越界及超时校验命令的自动化单元测试。
