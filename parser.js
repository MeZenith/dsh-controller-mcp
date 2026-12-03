//清除颜色乱码，主要用于清理报错信息
const ANSI_REGEX = /\x1B\[[0-?]*[ -/]*[@-~]|\x1B\][^\x07]*\x07/g;

export function stripAnsi(text = ''){
    return text.replace(ANSI_REGEX,"").trim();
}

// 核心清洗器 把dsh --json 吐出来的杂乱事件日志 提炼为干净的数据对象
export function parseDshEvents(rawStdout = ''){
    const lines = rawStdout.split(/\r?\n/);
    //会话ID
    let sessionId = "";
    //当前的工作目录
    let actualCwd = "";
    //最终文本
    let finalText = "";
    //结束原因
    let finishReason = "";
    //步骤
    let steps = 0;
    const textChunks = [];     // 兜底 如果中途崩了没走到 final 用过程片段拼回复
    const errorMessages = [];  // 专门收集报错事件

    //汇总每一步的Token和缓存命中数据
    const usage = {
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        totalTokens: 0,
    }

    for (const rawLine of lines) {
    const line = rawLine.trim();
    // 忽略 [llm-deepseek-api-key] 等杂音
    if (!line || !line.startsWith("{")) continue;

    let event;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }

    switch (event.type) {
      case "session":
        if (event.sessionId) sessionId = event.sessionId;
        if (event.cwd) actualCwd = event.cwd;
        break;

      case "text":
        // 只收正文，跳过 thinking 思考过程
        if (typeof event.text === "string") textChunks.push(event.text);
        break;

      case "status":
        if (event.phase === "step_end" && event.usage) {
          steps += 1;
          usage.inputTokens += event.usage.inputTokens || 0;
          usage.outputTokens += event.usage.outputTokens || 0;
          usage.cacheReadTokens += event.usage.cacheReadTokens || 0;
          usage.cacheWriteTokens += event.usage.cacheWriteTokens || 0;
          usage.totalTokens += event.usage.totalTokens || 0;
        }
        break;

      case "final":
        if (event.sessionId) sessionId = event.sessionId;
        if (typeof event.text === "string") finalText = event.text;
        if (event.reason?.kind) finishReason = event.reason.kind;
        break;

      case "error":
        if (event.message) errorMessages.push(event.message);
        break;
    }
  }

  // 把提炼好的干净数据返回出去
  return {
    sessionId,
    actualCwd,
    reply: (finalText || textChunks.join("")).trim(),
    finishReason: finishReason || "unknown",
    steps,
    usage,
    errorMessages,
  };
}

// 字数保护：防止极端情况输出太长撑爆反重力上下文
export function limitLength(text, maxChars = 6000) {
  if (!text) return "（无回复内容）";
  if (text.length <= maxChars) return text;

  const head = text.slice(0, 1500);
  const tail = text.slice(-(maxChars - 1500));
  const omitted = text.length - maxChars;
  return `${head}\n\n... [中间省略约 ${omitted} 字] ...\n\n${tail}`;
}