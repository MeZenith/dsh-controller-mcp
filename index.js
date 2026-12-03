import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { runDsh, getChangedFiles } from "./runner.js";
import { parseDshEvents, stripAnsi, limitLength } from "./parser.js";

const envPath = path.join(path.dirname(fileURLToPath(import.meta.url)), ".env");
if (fs.existsSync(envPath)) {
  process.loadEnvFile(envPath);
}

// 1. 创建 MCP 服务实例
const server = new McpServer({
  name: "any-dshcontroller-mcp",
  version: "1.0.0",
});

// 2. 注册工具：这就是反重力以后能看到并点击的“按钮”
server.tool(
  "run_dsh_task",
  "将具体的代码编写、文件修改或代码排查任务外包给本地 dsh 执行。不传 sessionId 时会在指定工作区新建干净对话；传入上次返回的 sessionId 可精准续聊修改并复用缓存。",
  {
    projectDir: z
      .string()
      .describe("当前项目工作区的绝对路径（例如 D:/projects/my-app）"),
    task: z
      .string()
      .describe("清晰、具体的单次任务描述（写明涉及的文件路径和实现要求）"),
    sessionId: z
      .string()
      .optional()
      .describe("留空则新建干净对话；若要针对上次结果打回修 Bug，填入上次简报中的 sessionId"),
    permissionMode: z
      .enum(["workspace-write", "read-only"])
      .optional()
      .describe("权限模式：默认 workspace-write（允许修改工作区文件）；只查代码不改文件可传 read-only"),
  },
  async ({ projectDir, task, sessionId, permissionMode = "workspace-write" }) => {
    // 第一步：后台派活给 dsh
    const res = await runDsh({
      task,
      projectDir,
      sessionId,
      permissionMode,
    });

    // 第二步：把杂乱 JSON 事件洗干净
    const parsed = parseDshEvents(res.stdout);

    // 第三步：顺手抓一份 Git 改动清单
    const changedFiles = await getChangedFiles(projectDir);

    // 第四步：组装成排版清爽、极省 Token 的 Markdown 简报
    const isSuccess = res.ok && parsed.errorMessages.length === 0;
    const statusText = isSuccess ? "✅ 执行完成" : "❌ 执行异常";

    const { inputTokens, outputTokens, cacheReadTokens } = parsed.usage;
    const tokenSummary = `新输入 ${inputTokens} | 缓存命中 ${cacheReadTokens} | 输出 ${outputTokens}`;

    const report = [
      `### dsh 执行简报（${statusText} | 耗时 ${res.durationSec}s）`,
      `- **会话 ID**：\`${parsed.sessionId || sessionId || "未获取到"}\`（如需继续修改请传入此 ID）`,
      `- **工作区**：\`${parsed.actualCwd || projectDir}\``,
      `- **执行统计**：共 ${parsed.steps} 步 | Token：${tokenSummary}`,
      "",
      "#### 改动文件清单",
      "```text",
      changedFiles,
      "```",
      "",
      "#### dsh 核心回复",
      limitLength(parsed.reply, 6000),
    ];

    // 只有真正出错时才附上精简报错，平时保持零噪音
    const errList = [...parsed.errorMessages];
    if (!res.ok && res.stderr) {
      errList.push(stripAnsi(res.stderr).slice(-1200));
    }
    if (errList.length > 0) {
      report.push("", "#### 错误诊断", "```text", errList.join("\n"), "```");
    }

    return {
      isError: !isSuccess,
      content: [{ type: "text", text: report.join("\n") }],
    };
  }
);

// 3. 接通命令行标准输入输出通道（切记：此文件绝对不要用 console.log）
const transport = new StdioServerTransport();
await server.connect(transport);