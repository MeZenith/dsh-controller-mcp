import fs from "node:fs";
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";

// 把老式回调写法转换成更好用的 async/await
const execFileAsync = promisify(execFile);
const isWin = process.platform === "win32";

// 清理子进程树：Windows 优先 taskkill，失败时立刻用 child.kill 兜底，绝不挂死
export function killProcessTree(child) {
  if (!child?.pid) return;
  const fallbackKill = () => {
    try {
      child.kill("SIGKILL");
    } catch {
      try {
        child.kill();
      } catch {
        // 进程已退出时忽略
      }
    }
  };

  try {
    if (isWin) {
      const killer = spawn("taskkill", ["/pid", String(child.pid), "/t", "/f"], {
        windowsHide: true,
        stdio: "ignore",
      });
      killer.on("error", fallbackKill);
      killer.on("exit", (code) => {
        // taskkill 在受限权限或异常环境下可能返回非 0，此时必须兜底直接强杀主进程
        if (code !== 0) {
          fallbackKill();
        }
      });
    } else {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        fallbackKill();
      }
    }
  } catch {
    fallbackKill();
  }
}

// 限制内存中的日志缓存大小：保住头部的 session 信息和尾部的 final 结果，防止狂吐日志撑爆内存
function appendCappedOutput(buf, chunk, maxBytes = 2 * 1024 * 1024) {
  const next = buf + chunk;
  if (next.length <= maxBytes) return next;
  const headSize = Math.min(64 * 1024, Math.floor(maxBytes * 0.25));
  const tailSize = maxBytes - headSize;
  const marker = "\n... [中间超长输出已丢弃以保护内存] ...\n";
  return next.slice(0, headSize) + marker + next.slice(-tailSize);
}

// 派发任务给本地 dsh（支持双定时器看门狗：空闲熔断 + 总耗时上限）
export function runDsh({
  task,
  projectDir,
  sessionId = "",
  permissionMode = "workspace-write",
  patchFile = "",          // 可选的模型补丁文件绝对路径
  idleTimeoutMs = 60_000,  // 单步空闲超时：默认 60 秒无任何输出则快速熔断
  maxTimeoutMs = 240_000,  // 总耗时硬上限：默认 240 秒（4 分钟，避开上层 MCP 5 分钟硬超时）
  timeoutMs,               // 兼容旧入参：若显式传入则作为 maxTimeoutMs
  _commandOverride = null, // 仅供自动化单元测试注入模拟命令
}) {
  const effectiveMaxMs =
    typeof timeoutMs === "number" && timeoutMs > 0 ? timeoutMs : maxTimeoutMs;
  const effectiveIdleMs = Math.min(idleTimeoutMs, effectiveMaxMs);

  return new Promise((resolve) => {
    // 门禁检查：工作区文件夹不存在，直接拦住报错
    if (!fs.existsSync(projectDir) || !fs.statSync(projectDir).isDirectory()) {
      return resolve({
        ok: false,
        exitCode: -1,
        durationSec: "0.0",
        stdout: "",
        stderr: `指定的工作区路径不存在或不是文件夹：${projectDir}`,
        timeoutKind: null,
      });
    }

    // 拼装命令行参数：先指定 headless 配置
    const args = ["headless"];

    // 如果指定了模型补丁文件，必须紧跟在 headless 后面（--patch 是启动器参数，放后面会被当成应用参数报错）
    if (patchFile && patchFile.trim()) {
      args.push("--patch", patchFile.trim());
    }

    // 再拼装 headless 应用自身的运行参数
    args.push(
      "--json",
      "--permission-mode",
      permissionMode,
      "--approval-policy",
      "never"
    );

    // 传了 sessionId 就精准续聊；没传就会自动新建一个干净对话
    if (sessionId && sessionId.trim()) {
      args.push("--session-id", sessionId.trim());
    }

    // 末尾的 "-" 代表从标准输入读取任务
    args.push("-");

    const startTime = Date.now();
    const command = _commandOverride
      ? _commandOverride.command
      : isWin
        ? "cmd.exe"
        : "dsh";
    const finalArgs = _commandOverride
      ? _commandOverride.args
      : isWin
        ? ["/d", "/c", "dsh", ...args]
        : args;

    const child = spawn(command, finalArgs, {
      cwd: projectDir, // 把 dsh 的工作目录死锁在目标项目里
      detached: !isWin,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env },
    });

    let stdout = "";
    let stderr = "";
    let timeoutKind = null; // null | "idle" | "total"
    let settled = false;

    let idleTimer = null;
    let totalTimer = null;
    let forceSettleTimer = null;

    const clearAllTimers = () => {
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
      if (totalTimer) {
        clearTimeout(totalTimer);
        totalTimer = null;
      }
      if (forceSettleTimer) {
        clearTimeout(forceSettleTimer);
        forceSettleTimer = null;
      }
    };

    const finishTimeout = (code) => {
      if (settled) return;
      settled = true;
      clearAllTimers();
      const durationSec = ((Date.now() - startTime) / 1000).toFixed(1);
      if (timeoutKind === "idle") {
        return resolve({
          ok: false,
          exitCode: code ?? -1,
          durationSec,
          stdout,
          stderr: `空闲熔断：连续 ${(effectiveIdleMs / 1000).toFixed(0)} 秒未收到任何输出（疑似服务端排队或假死），已自动终止。`,
          timeoutKind: "idle",
        });
      }
      return resolve({
        ok: false,
        exitCode: code ?? -1,
        durationSec,
        stdout,
        stderr: `总耗时超时（超过 ${(effectiveMaxMs / 1000).toFixed(0)} 秒上限），已自动终止。`,
        timeoutKind: "total",
      });
    };

    const triggerTimeout = (kind) => {
      if (settled || timeoutKind) return;
      timeoutKind = kind;
      clearAllTimers();
      killProcessTree(child);
      // 兜底保护：如果孙进程占着管道句柄导致 close 迟迟不触发，1.5 秒后强行销毁流并结束 Promise，绝不卡死 MCP
      forceSettleTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {}
        child.stdin?.destroy();
        child.stdout?.destroy();
        child.stderr?.destroy();
        finishTimeout(-1);
      }, 1500);
    };

    const resetIdleTimer = () => {
      if (settled || timeoutKind) return;
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => triggerTimeout("idle"), effectiveIdleMs);
    };

    // 启动双看门狗定时器
    totalTimer = setTimeout(() => triggerTimeout("total"), effectiveMaxMs);
    resetIdleTimer();

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");

    // 持续收集标准输出：只要模型还在流式输出事件/Token，就续期空闲看门狗
    child.stdout.on("data", (chunk) => {
      stdout = appendCappedOutput(stdout, chunk, 2 * 1024 * 1024);
      if (chunk && chunk.length > 0) {
        resetIdleTimer();
      }
    });

    child.stderr.on("data", (chunk) => {
      stderr = appendCappedOutput(stderr, chunk, 256 * 1024);
    });

    // 防止子进程意外提前关闭时写入管道抛错
    child.stdin.on("error", () => {});
    // 用纯 UTF-8 把任务送进 dsh，送完关闭输入流通知它开始干活
    child.stdin.end(task, "utf8");

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearAllTimers();
      resolve({
        ok: false,
        exitCode: -1,
        durationSec: ((Date.now() - startTime) / 1000).toFixed(1),
        stdout,
        stderr: `启动 dsh 失败：${err.message}`,
        timeoutKind: null,
      });
    });

    child.on("close", (code) => {
      if (settled) return;
      if (timeoutKind === "idle" || timeoutKind === "total") {
        return finishTimeout(code);
      }
      settled = true;
      clearAllTimers();
      const durationSec = ((Date.now() - startTime) / 1000).toFixed(1);

      resolve({
        ok: code === 0,
        exitCode: code ?? 0,
        durationSec,
        stdout,
        stderr,
        timeoutKind: null,
      });
    });
  });
}

// 通用后置校验命令执行器（与具体语言/引擎解耦，自带独立短超时）
export function runVerifyCommand({
  command,
  projectDir,
  timeoutMs = 20_000,
}) {
  return new Promise((resolve) => {
    const trimmed = (command || "").trim();
    if (!trimmed) {
      return resolve(null);
    }
    if (!fs.existsSync(projectDir) || !fs.statSync(projectDir).isDirectory()) {
      return resolve({
        ok: false,
        exitCode: -1,
        durationSec: "0.0",
        timedOut: false,
        stdout: "",
        stderr: `校验失败：工作区不存在 ${projectDir}`,
      });
    }

    const startTime = Date.now();
    // 使用 shell: true 让 Node 原生处理 Windows cmd.exe 的引号透传（避免手动传数组时双引号被转义成 \"）
    const child = spawn(trimmed, {
      cwd: projectDir,
      shell: true,
      detached: !isWin,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env },
    });

    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    let forceSettleTimer = null;

    const finishVerifyTimeout = (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (forceSettleTimer) clearTimeout(forceSettleTimer);
      const durationSec = ((Date.now() - startTime) / 1000).toFixed(1);
      return resolve({
        ok: false,
        exitCode: code ?? -1,
        durationSec,
        timedOut: true,
        stdout,
        stderr: `${stderr}\n校验命令执行超时（超过 ${(timeoutMs / 1000).toFixed(0)} 秒），已终止。`.trim(),
      });
    };

    const timer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      killProcessTree(child);
      forceSettleTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {}
        child.stdout?.destroy();
        child.stderr?.destroy();
        finishVerifyTimeout(-1);
      }, 1500);
    }, timeoutMs);

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout = appendCappedOutput(stdout, chunk, 256 * 1024);
    });
    child.stderr.on("data", (chunk) => {
      stderr = appendCappedOutput(stderr, chunk, 256 * 1024);
    });

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (forceSettleTimer) clearTimeout(forceSettleTimer);
      resolve({
        ok: false,
        exitCode: -1,
        durationSec: ((Date.now() - startTime) / 1000).toFixed(1),
        timedOut: false,
        stdout,
        stderr: `启动校验命令失败：${err.message}`,
      });
    });

    child.on("close", (code) => {
      if (settled) return;
      if (timedOut) {
        return finishVerifyTimeout(code);
      }
      settled = true;
      clearTimeout(timer);
      if (forceSettleTimer) clearTimeout(forceSettleTimer);
      const durationSec = ((Date.now() - startTime) / 1000).toFixed(1);
      resolve({
        ok: code === 0,
        exitCode: code ?? 0,
        durationSec,
        timedOut: false,
        stdout,
        stderr,
      });
    });
  });
}

// 抓取工作区里的 Git 改动清单 + 防中文文件名乱码配置
export async function getChangedFiles(projectDir) {
  try {
    const { stdout } = await execFileAsync(
      "git",
      ["-c", "core.quotepath=false", "status", "--short"],
      {
        cwd: projectDir,
        timeout: 10_000,
        maxBuffer: 4 * 1024 * 1024,
        windowsHide: true,
      }
    );
    const trimmed = stdout.trim();
    if (!trimmed) return "（无文件变动）";
    const lines = trimmed.split(/\r?\n/);
    if (lines.length > 100) {
      return `${lines.slice(0, 100).join("\n")}\n... [其余 ${lines.length - 100} 个文件已省略]`;
    }
    return trimmed;
  } catch (err) {
    if (err?.code === "ENOENT") {
      return "（未找到 git 命令，跳过改动统计）";
    }
    if (err?.killed) {
      return "（git status 执行超时，跳过改动统计）";
    }
    const msg = String(err?.stderr || err?.message || "");
    if (/not a git repository/i.test(msg)) {
      return "（当前目录非 Git 仓库，跳过改动统计）";
    }
    return `（git status 执行异常，跳过改动统计：${msg.split(/\r?\n/)[0]}）`;
  }
}