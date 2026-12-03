import fs from 'node:fs'
import { spawn,execFile } from 'node:child_process'
import { promisify } from 'node:util'

// 把老式回调写法转换成更好用的 async/await
const execFileAsync = promisify(execFile);
const isWin = process.platform === "win32";

//超强三代打胎王
function killProcessTree(child) {
  if (!child?.pid) return;
  if (isWin) {
    spawn("taskkill", ["/pid", String(child.pid), "/t", "/f"], {
      windowsHide: true,
    });
  } else {
    child.kill("SIGKILL");
  }
}

//派任务
export function runDsh({
  task,
  projectDir,
  sessionId = "",
  permissionMode = "workspace-write",
  timeoutMs = 240_000, // 默认最多等 4 分钟
}) {
  return new Promise((resolve) => {
    // 门禁检查：工作区文件夹不存在，直接拦住报错
    if (!fs.existsSync(projectDir) || !fs.statSync(projectDir).isDirectory()) {
      return resolve({
        ok: false,
        exitCode: -1,
        durationSec: "0.0",
        stdout: "",
        stderr: `指定的工作区路径不存在或不是文件夹：${projectDir}`,
      });
    }

    // 拼装命令行参数
    const args = [
      "headless",
      "--json",
      "--permission-mode",
      permissionMode,
      "--approval-policy",
      "never",
    ];

    // 传了 sessionId 就精准续聊；没传就会自动新建一个干净对话
    if (sessionId && sessionId.trim()) {
      args.push("--session-id", sessionId.trim());
    }

    // 末尾的 "-" 代表从标准输入读取任务，彻底避开 Windows 命令行引号、换行和中文坑
    args.push("-");

    const startTime = Date.now();
    const command = isWin ? "cmd.exe" : "dsh";
    const finalArgs = isWin ? ["/d", "/c", "dsh", ...args] : args;

    const child = spawn(command, finalArgs, {
      cwd: projectDir, // 把 dsh 的工作目录死锁在目标项目里
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env },
    });

    let stdout = "";
    let stderr = "";
    let timedOut = false;

    // 启动超时倒计时
    const timer = setTimeout(() => {
      timedOut = true;
      killProcessTree(child);
    }, timeoutMs);

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");

    // 持续收集标准输出和报错输出
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });

    // 防止子进程意外提前关闭时写入管道抛错
    child.stdin.on("error", () => {});
    // 用纯 UTF-8 把任务送进 dsh，送完关闭输入流通知它开始干活
    child.stdin.end(task, "utf8");

    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({
        ok: false,
        exitCode: -1,
        durationSec: ((Date.now() - startTime) / 1000).toFixed(1),
        stdout,
        stderr: `启动 dsh 失败：${err.message}`,
      });
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      const durationSec = ((Date.now() - startTime) / 1000).toFixed(1);

      if (timedOut) {
        return resolve({
          ok: false,
          exitCode: code ?? -1,
          durationSec,
          stdout,
          stderr: `任务执行超时（超过 ${timeoutMs / 1000} 秒），已自动终止。`,
        });
      }

      resolve({
        ok: code === 0,
        exitCode: code ?? 0,
        durationSec,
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
        windowsHide: true,
      }
    );
    return stdout.trim() || "（无文件变动）";
  } catch {
    return "（当前目录非 Git 仓库，跳过改动统计）";
  }
}