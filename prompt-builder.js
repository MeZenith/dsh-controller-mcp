import fs from "node:fs";
import path from "node:path";

const MAX_CONTEXT_FILE_CHARS = 6000;
const MAX_TOTAL_CONTEXT_CHARS = 12000;

// 安全校验：确保相对路径不会通过 .. 或软链接逃逸出 projectDir
function isSubPath(rootDir, targetPath) {
  const relative = path.relative(rootDir, targetPath);
  return (
    relative !== "" &&
    !relative.startsWith("..") &&
    !path.isAbsolute(relative)
  );
}

function resolveInsideProject(projectDir, relPath) {
  const root = path.resolve(projectDir);
  const target = path.resolve(root, relPath);
  if (!isSubPath(root, target)) {
    return null;
  }
  // 若目标已存在，继续解析真实物理路径以防止软链接/目录联接逃逸
  if (fs.existsSync(target)) {
    try {
      const realRoot = fs.realpathSync(root);
      const realTarget = fs.realpathSync(target);
      if (!isSubPath(realRoot, realTarget)) {
        return null;
      }
      return realTarget;
    } catch {
      return null;
    }
  }
  return target;
}

/**
 * 组装发送给 dsh 的最终任务文本：
 * - 新建会话（无 sessionId）：可注入轻量接口速查头（context / contextFiles）与执行纪律，避免开局盲扫目录浪费几分钟。
 * - 续聊会话（有 sessionId）：原样传递 task，不重复注入，保护 Prompt Cache 命中率。
 */
export function buildDshPrompt({
  task,
  projectDir,
  sessionId = "",
  context = "",
  contextFiles = [],
  fastDiscipline = true,
}) {
  const isResumed = Boolean(sessionId && sessionId.trim());
  if (isResumed) {
    return {
      prompt: task,
      injectedFiles: [],
      skippedFiles: [],
    };
  }

  const sections = [];
  const injectedFiles = [];
  const skippedFiles = [];
  let usedChars = 0;

  // 1. 执行纪律（压缩开局无意义热身与全盘遍历）
  if (fastDiscipline) {
    sections.push(
      [
        "【执行纪律】",
        "- 上层已完成前期规划，请直奔任务指定的目标文件与需求开工。",
        "- 若下方已提供接口速查或关键上下文，请直接使用，不要反复遍历全项目目录或通读千行无关文件。",
        "- 修改完成后简明汇报改动点即可，无需长篇复述过程。",
      ].join("\n")
    );
  }

  // 2. 文本型接口速查头
  const trimmedContext = (context || "").trim();
  if (trimmedContext) {
    const clipped =
      trimmedContext.length > MAX_TOTAL_CONTEXT_CHARS
        ? `${trimmedContext.slice(0, MAX_TOTAL_CONTEXT_CHARS)}\n... [速查上下文已截断]`
        : trimmedContext;
    usedChars += clipped.length;
    sections.push(`【项目接口速查 / 预注入上下文】\n${clipped}`);
  }

  // 3. 文件型速查头（如 PROJECT_MAP.md 等）
  if (Array.isArray(contextFiles) && contextFiles.length > 0 && projectDir) {
    const fileBlocks = [];
    for (const rawFile of contextFiles) {
      const rel = String(rawFile || "").trim();
      if (!rel) continue;

      if (MAX_TOTAL_CONTEXT_CHARS - usedChars < 100) {
        skippedFiles.push(`${rel}（超出总字数上限）`);
        continue;
      }

      const fullPath = resolveInsideProject(projectDir, rel);
      if (!fullPath) {
        skippedFiles.push(`${rel}（路径越界已拦截）`);
        continue;
      }

      if (!fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) {
        skippedFiles.push(`${rel}（文件不存在）`);
        continue;
      }

      try {
        let content = fs.readFileSync(fullPath, "utf8");
        const remaining = MAX_TOTAL_CONTEXT_CHARS - usedChars;
        const limit = Math.min(MAX_CONTEXT_FILE_CHARS, remaining);
        if (content.length > limit) {
          content = `${content.slice(0, limit)}\n... [文件已截断，仅展示前 ${limit} 字]`;
        }
        usedChars += content.length;
        injectedFiles.push(rel);
        fileBlocks.push(`--- 文件：${rel} ---\n${content}`);
      } catch {
        skippedFiles.push(`${rel}（读取失败）`);
      }
    }

    if (fileBlocks.length > 0) {
      sections.push(`【预注入参考文件】\n${fileBlocks.join("\n\n")}`);
    }
  }

  if (sections.length === 0) {
    return { prompt: task, injectedFiles, skippedFiles };
  }

  sections.push(`【本次任务】\n${task}`);
  return {
    prompt: sections.join("\n\n"),
    injectedFiles,
    skippedFiles,
  };
}
