import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { runDsh, runVerifyCommand, getChangedFiles } from "./runner.js";
import { parseDshEvents, stripAnsi, limitLength } from "./parser.js";
import { buildDshPrompt } from "./prompt-builder.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const envPath = path.join(__dirname, ".env");
if (fs.existsSync(envPath)) {
  process.loadEnvFile(envPath);
}

// 从 .env 读取数字配置（带安全兜底）
function readEnvInt(key, fallback, min, max) {
  const raw = Number.parseInt(process.env[key] || "", 10);
  if (Number.isNaN(raw)) return fallback;
  return Math.max(min, Math.min(max, raw));
}

// 原生模型别名（走 dsh 原生自带默认模型如 DeepSeek-V4.1-Flash，不附带 --patch）
const NATIVE_PRESET_ALIASES = new Set([
  "deepseek",
  "ds-v4.1-flash",
  "deepseek-v4.1-flash",
  "deepseek-flash",
]);

function isNativeAlias(name) {
  return NATIVE_PRESET_ALIASES.has(name.trim().toLowerCase());
}

// 从 .env 读取默认模型预设（留空或填 deepseek / ds-v4.1-flash 则走 dsh 原生默认模型）
const rawDefaultPreset = (process.env.DEFAULT_PRESET || "").trim();
const defaultPreset = isNativeAlias(rawDefaultPreset) ? "" : rawDefaultPreset;

const defaultIdleTimeoutSec = readEnvInt("IDLE_TIMEOUT_SEC", 60, 15, 300);
const defaultMaxTimeoutSec = readEnvInt("MAX_TIMEOUT_SEC", 240, 60, 900);
const defaultVerifyTimeoutSec = readEnvInt("VERIFY_TIMEOUT_SEC", 20, 5, 120);

const patchesDir = path.join(__dirname, "patches");

// 自动扫描 patches/ 目录，把所有 .yml/.yaml 文件名变成可选的模型预设
function listPresets() {
  if (!fs.existsSync(patchesDir)) return {};
  const map = {};
  for (const file of fs.readdirSync(patchesDir)) {
    if (file.endsWith(".yml") || file.endsWith(".yaml")) {
      const name = file.replace(/\.ya?ml$/, "");
      map[name] = path.join(patchesDir, file);
    }
  }
  return map;
}

// 1. 创建 MCP 服务实例
const server = new McpServer({
  name: "any-dshcontroller-mcp",
  version: "1.1.0",
});

// 2. 注册工具：这就是反重力以后能看到并点击的“按钮”
const presetMap = listPresets();
const presetNames = Object.keys(presetMap);
const defaultLabel = defaultPreset || "原生 DeepSeek-V4.1-Flash（dsh 默认）";
const presetHint =
  presetNames.length > 0
    ? `可选模型补丁预设（留空或传 deepseek / ds-v4.1-flash 默认用 ${defaultLabel}；备选补丁：${presetNames.join(" / ")}）`
    : `可选模型补丁预设（当前 patches 目录为空，留空默认用 ${defaultLabel}）`;

server.tool(
  "run_dsh_task",
  "将具体的代码编写、文件修改或代码排查任务外包给本地 dsh 执行。支持空闲假死快速熔断、活跃任务长时限运行、新建会话注入轻量项目接口速查头，以及执行后自动运行通用只读校验命令。",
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
      .describe(
        "留空则新建干净对话；若要针对上次结果打回修 Bug，填入上次简报中的 sessionId"
      ),
    permissionMode: z
      .enum(["workspace-write", "read-only"])
      .optional()
      .describe(
        "权限模式：默认 workspace-write（允许修改工作区文件）；只查代码不改文件可传 read-only"
      ),
    preset: z.string().optional().describe(presetHint),
    context: z
      .string()
      .optional()
      .describe(
        "可选：轻量化项目接口速查头或关键背景（仅新建会话时自动注入，续聊时不重复注入以保缓存），可大幅减少 dsh 开局翻目录耗时"
      ),
    contextFiles: z
      .array(z.string())
      .optional()
      .describe(
        "可选：项目内参考索引文件的相对路径列表（例如 [\"PROJECT_MAP.md\"]），仅新建会话时由 MCP 安全读取并注入"
      ),
    verifyCmd: z
      .string()
      .optional()
      .describe(
        "可选：通用后置校验命令（例如 npm test、tsc --noEmit 或 godot --headless --check-only --script xxx.gd）。dsh 写完后自动在工作区执行并附带结果"
      ),
    fastDiscipline: z
      .boolean()
      .optional()
      .describe(
        "可选：默认 true。新建会话时附加精简执行纪律，减少 dsh 无意义全盘扫描目录的热身耗时"
      ),
    idleTimeoutSec: z
      .number()
      .int()
      .min(15)
      .max(300)
      .optional()
      .describe(
        `可选：单步空闲熔断秒数（默认 ${defaultIdleTimeoutSec}s）。连续无输出/0 Token 假死时快速终止`
      ),
    maxTimeoutSec: z
      .number()
      .int()
      .min(60)
      .max(900)
      .optional()
      .describe(
        `可选：总耗时硬上限秒数（默认 ${defaultMaxTimeoutSec}s）。建议不超过 240s，避免撞上上层 MCP 调用约 5 分钟的硬超时`
      ),
  },
  async ({
    projectDir,
    task,
    sessionId = "",
    permissionMode = "workspace-write",
    preset = "",
    context = "",
    contextFiles = [],
    verifyCmd = "",
    fastDiscipline = true,
    idleTimeoutSec = defaultIdleTimeoutSec,
    maxTimeoutSec = defaultMaxTimeoutSec,
  }) => {
    // 每次调用时实时查一下 patches 目录，以后新增补丁甚至不用重启服务
    const currentPresets = listPresets();
    const rawPreset = preset.trim();
    // 传原生别名代表显式走原生 DeepSeek；留空则自动用 .env 里的默认预设
    const useNativeDeepSeek = isNativeAlias(rawPreset);
    const activePreset = useNativeDeepSeek ? "" : rawPreset || defaultPreset;
    let patchFile = "";

    if (activePreset) {
      patchFile = currentPresets[activePreset] || "";
      if (!patchFile) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `❌ 找不到名为 "${activePreset}" 的补丁预设。当前可用：${Object.keys(currentPresets).join("、") || "无"}（或传 deepseek 使用原生 DeepSeek）`,
            },
          ],
        };
      }
    }

    // 第一步：组装任务文本（新建会话按需注入接口速查头与执行纪律，续聊保缓存）
    const built = buildDshPrompt({
      task,
      projectDir,
      sessionId,
      context,
      contextFiles,
      fastDiscipline,
    });

    // 第二步：后台派活给 dsh（双定时器看门狗）
    const res = await runDsh({
      task: built.prompt,
      projectDir,
      sessionId,
      permissionMode,
      patchFile,
      idleTimeoutMs: idleTimeoutSec * 1000,
      maxTimeoutMs: maxTimeoutSec * 1000,
    });

    // 第三步：把杂乱 JSON 事件洗干净
    const parsed = parseDshEvents(res.stdout);

    // 第四步：如果传了通用校验命令，且 dsh 至少正常跑完或有实际步骤，则执行校验
    let verifyRes = null;
    if (verifyCmd && verifyCmd.trim() && (res.ok || parsed.steps > 0)) {
      verifyRes = await runVerifyCommand({
        command: verifyCmd.trim(),
        projectDir,
        timeoutMs: defaultVerifyTimeoutSec * 1000,
      });
    }

    // 第五步：顺手抓一份 Git 改动清单
    const changedFiles = await getChangedFiles(projectDir);

    // 第六步：组装成排版清爽、极省 Token 的 Markdown 简报
    const isSuccess = res.ok && parsed.errorMessages.length === 0;
    const verifyFailed = Boolean(verifyRes && !verifyRes.ok);
    let statusText = verifyFailed ? "⚠️ 执行完成（校验未通过）" : "✅ 执行完成";
    let actionHint = "";

    if (!isSuccess) {
      if (res.timeoutKind === "idle") {
        statusText = "⏱️ 空闲熔断（疑似排队/假死）";
        actionHint =
          parsed.steps === 0
            ? "（0 步无响应，建议丢弃本次 sessionId 直接重试或切换预设）"
            : "（中途停滞，可尝试换预设或带 sessionId 续跑）";
      } else if (res.timeoutKind === "total") {
        statusText = "⏱️ 总耗时触顶";
        actionHint =
          "（模型仍在工作中但已达总时限，可传入下方 sessionId 续跑收尾）";
      } else {
        statusText = "❌ 执行异常";
      }
    }

    const { inputTokens, outputTokens, cacheReadTokens } = parsed.usage;
    const tokenSummary = `新输入 ${inputTokens} | 缓存命中 ${cacheReadTokens} | 输出 ${outputTokens}`;

    const report = [
      `### dsh 执行简报（${statusText} | 耗时 ${res.durationSec}s）`,
      `- **会话 ID**：\`${parsed.sessionId || sessionId || "未获取到"}\` ${actionHint || "（如需继续修改请传入此 ID）"}`,
      `- **工作区**：\`${parsed.actualCwd || projectDir}\``,
      `- **模型预设**：\`${activePreset || "原生 DeepSeek-V4.1-Flash"}\``,
      `- **执行统计**：共 ${parsed.steps} 步 | Token：${tokenSummary}`,
    ];

    if (built.injectedFiles.length > 0 || built.skippedFiles.length > 0) {
      const parts = [];
      if (built.injectedFiles.length > 0) {
        parts.push(`已注入：${built.injectedFiles.join("、")}`);
      }
      if (built.skippedFiles.length > 0) {
        parts.push(`已跳过：${built.skippedFiles.join("、")}`);
      }
      report.push(`- **预注入文件**：${parts.join("；")}`);
    }

    report.push(
      "",
      "#### 改动文件清单",
      "```text",
      changedFiles,
      "```",
      "",
      "#### dsh 核心回复",
      limitLength(parsed.reply, 6000)
    );

    // 通用后置校验结果
    if (verifyRes) {
      const verifyBadge = verifyRes.ok
        ? `✅ 校验通过（耗时 ${verifyRes.durationSec}s）`
        : verifyRes.timedOut
          ? `⏱️ 校验超时（耗时 ${verifyRes.durationSec}s）`
          : `❌ 校验未通过（退出码 ${verifyRes.exitCode} | 耗时 ${verifyRes.durationSec}s）`;
      const verifyOutput = [
        stripAnsi(verifyRes.stdout),
        stripAnsi(verifyRes.stderr),
      ]
        .filter(Boolean)
        .join("\n");

      report.push(
        "",
        `#### 校验命令结果（${verifyBadge}）`,
        `- 命令：\`${verifyCmd.trim()}\``,
        "```text",
        limitLength(verifyOutput || "（无控制台输出）", 2500),
        "```"
      );
    }

    // 只有真正出错时才附上精简报错，平时保持零噪音
    const errList = [...parsed.errorMessages];
    if (!res.ok && res.stderr) {
      errList.push(stripAnsi(res.stderr).slice(-1200));
    }
    if (!isSuccess && errList.length === 0 && parsed.nonJsonTail) {
      errList.push(parsed.nonJsonTail);
    }
    if (!isSuccess && sessionId && sessionId.trim()) {
      errList.push("（提示：若报错与旧会话无效或过期有关，请去掉 sessionId 重开新会话）");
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