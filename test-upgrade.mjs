import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runDsh, runVerifyCommand } from "./runner.js";
import { buildDshPrompt } from "./prompt-builder.js";
import { parseDshEvents, limitLength } from "./parser.js";

test("runDsh: 0 输出假死会触发 idle 空闲熔断并快速退出", async () => {
  const start = Date.now();
  const res = await runDsh({
    task: "hang",
    projectDir: process.cwd(),
    idleTimeoutMs: 250,
    maxTimeoutMs: 5000,
    _commandOverride: {
      command: process.execPath,
      args: ["-e", "setTimeout(() => {}, 5000)"],
    },
  });

  const elapsed = Date.now() - start;
  assert.equal(res.ok, false);
  assert.equal(res.timeoutKind, "idle");
  assert.match(res.stderr, /空闲熔断/);
  assert.ok(elapsed < 2500, `熔断应该快速结束，实际耗时 ${elapsed}ms`);
});

test("runDsh: 持续活跃输出超过 idleTimeoutMs 不会被误杀", async () => {
  const script = `
    let count = 0;
    const iv = setInterval(() => {
      count += 1;
      process.stdout.write(JSON.stringify({ type: "text", text: "ok-" + count + " " }) + "\\n");
      if (count >= 4) {
        clearInterval(iv);
        process.stdout.write(JSON.stringify({ type: "final", sessionId: "s-1", text: "全部完成" }) + "\\n");
        process.exit(0);
      }
    }, 100);
  `;

  const res = await runDsh({
    task: "stream",
    projectDir: process.cwd(),
    idleTimeoutMs: 250,
    maxTimeoutMs: 2000,
    _commandOverride: {
      command: process.execPath,
      args: ["-e", script],
    },
  });

  assert.equal(res.ok, true);
  assert.equal(res.timeoutKind, null);
  const parsed = parseDshEvents(res.stdout);
  assert.equal(parsed.sessionId, "s-1");
  assert.equal(parsed.reply, "全部完成");
});

test("runDsh: 持续输出但超过 maxTimeoutMs 会触发 total 总耗时熔断", async () => {
  const script = `
    setInterval(() => {
      process.stdout.write('{"type":"text","text":"."}\\n');
    }, 80);
  `;

  const res = await runDsh({
    task: "infinite-stream",
    projectDir: process.cwd(),
    idleTimeoutMs: 300,
    maxTimeoutMs: 450,
    _commandOverride: {
      command: process.execPath,
      args: ["-e", script],
    },
  });

  assert.equal(res.ok, false);
  assert.equal(res.timeoutKind, "total");
  assert.match(res.stderr, /总耗时超时/);
});

test("runVerifyCommand: 正常通过、失败返回非零退出码、超时自动终止", async () => {
  const pass = await runVerifyCommand({
    command: `"${process.execPath}" -e "console.log('verify-ok')"`,
    projectDir: process.cwd(),
    timeoutMs: 3000,
  });
  assert.equal(pass.ok, true);
  assert.equal(pass.exitCode, 0);
  assert.match(pass.stdout, /verify-ok/);

  const fail = await runVerifyCommand({
    command: `"${process.execPath}" -e "console.error('syntax err'); process.exit(2)"`,
    projectDir: process.cwd(),
    timeoutMs: 3000,
  });
  assert.equal(fail.ok, false);
  assert.equal(fail.exitCode, 2);
  assert.match(fail.stderr, /syntax err/);

  const timedOut = await runVerifyCommand({
    command: `"${process.execPath}" -e "setTimeout(() => {}, 3000)"`,
    projectDir: process.cwd(),
    timeoutMs: 250,
  });
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.timedOut, true);
});

test("buildDshPrompt: 新建会话注入速查头与文件并拦截路径越界，续聊保持原样保缓存", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-mcp-test-"));
  try {
    fs.writeFileSync(path.join(tmpDir, "PROJECT_MAP.md"), "# API\n- move()", "utf8");

    const fresh = buildDshPrompt({
      task: "修复移动函数",
      projectDir: tmpDir,
      sessionId: "",
      context: "Player.hp: int",
      contextFiles: ["PROJECT_MAP.md", "../outside.txt"],
      fastDiscipline: true,
    });

    assert.match(fresh.prompt, /【执行纪律】/);
    assert.match(fresh.prompt, /Player\.hp: int/);
    assert.match(fresh.prompt, /# API/);
    assert.match(fresh.prompt, /修复移动函数/);
    assert.deepEqual(fresh.injectedFiles, ["PROJECT_MAP.md"]);
    assert.equal(fresh.skippedFiles.length, 1);
    assert.match(fresh.skippedFiles[0], /路径越界/);

    const resumed = buildDshPrompt({
      task: "顺便改一下跳跃高度",
      projectDir: tmpDir,
      sessionId: "session-abc",
      context: "Player.hp: int",
      contextFiles: ["PROJECT_MAP.md"],
      fastDiscipline: true,
    });

    assert.equal(resumed.prompt, "顺便改一下跳跃高度");
    assert.deepEqual(resumed.injectedFiles, []);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("parseDshEvents & limitLength: 保留非 JSON 崩溃日志兜底且短截断不会产生负数切片", () => {
  const parsed = parseDshEvents(
    `[llm-deepseek-api-key] loaded 2 models\nFatal: connection refused\n{"type":"final","text":"done"}`
  );
  assert.equal(parsed.reply, "done");
  assert.equal(parsed.nonJsonTail, "Fatal: connection refused");

  const shortClipped = limitLength("abcdefghij".repeat(200), 800);
  assert.ok(shortClipped.includes("中间省略"));
  assert.ok(shortClipped.length < 900);

  const tinyClipped = limitLength("0123456789".repeat(30), 100);
  assert.equal(tinyClipped.length, 100);
});

test("buildDshPrompt: 拦截指向工作区外部的软链接/目录联接", () => {
  const outerDir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-mcp-outer-"));
  const innerDir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-mcp-inner-"));
  try {
    const secretFile = path.join(outerDir, "secret.txt");
    fs.writeFileSync(secretFile, "TOP_SECRET_KEY", "utf8");
    const linkPath = path.join(innerDir, "escape-link");
    let linked = false;
    try {
      fs.symlinkSync(outerDir, linkPath, "junction");
      linked = true;
    } catch {
      // 无权创建 symlink/junction 时跳过
    }
    if (linked) {
      const res = buildDshPrompt({
        task: "读取配置",
        projectDir: innerDir,
        contextFiles: ["escape-link/secret.txt"],
      });
      assert.equal(res.injectedFiles.length, 0);
      assert.equal(res.skippedFiles.length, 1);
      assert.match(res.skippedFiles[0], /路径越界/);
      assert.doesNotMatch(res.prompt, /TOP_SECRET_KEY/);
    }
  } finally {
    fs.rmSync(outerDir, { recursive: true, force: true });
    fs.rmSync(innerDir, { recursive: true, force: true });
  }
});
