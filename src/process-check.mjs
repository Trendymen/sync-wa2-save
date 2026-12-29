import { spawnSync } from "node:child_process";

const TASKLIST_MAX_BUFFER = 16 * 1024 * 1024;
const DEFAULT_TASKLIST_TIMEOUT_MS = 10000;

// 解析单行 CSV 的第一列带引号字段，非标准引号行返回 null
function extractFirstQuotedCsvField(line) {
  if (!line.startsWith('"')) {
    return null;
  }

  let field = "";
  let index = 1;
  while (index < line.length) {
    const ch = line[index];
    if (ch === '"') {
      if (line[index + 1] === '"') {
        field += '"';
        index += 2;
        continue;
      }
      const next = line[index + 1];
      if (next === undefined || next === ",") {
        return field;
      }
      return null;
    }
    field += ch;
    index += 1;
  }

  return null;
}

// 调用 Windows tasklist 获取无表头 CSV 进程列表
function defaultRunTasklist(
  timeoutMs = DEFAULT_TASKLIST_TIMEOUT_MS,
  spawnFn = spawnSync,
) {
  if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error("timeoutMs 必须为大于 0 的有限数值");
  }
  if (typeof spawnFn !== "function") {
    throw new TypeError("deps.spawn 必须为函数");
  }

  const result = spawnFn("tasklist", ["/FO", "CSV", "/NH"], {
    encoding: "utf8",
    windowsHide: true,
    maxBuffer: TASKLIST_MAX_BUFFER,
    timeout: timeoutMs,
  });

  if (result?.error) {
    const isTimeout = result.error.code === "ETIMEDOUT";
    const err = new Error(
      isTimeout
        ? `执行 tasklist 超时 (${timeoutMs}ms): ${result.error.message}`
        : `执行 tasklist 失败: ${result.error.message}`,
      { cause: result.error },
    );
    if (result.error.code) {
      err.code = result.error.code;
    }
    throw err;
  }
  if (result?.status !== 0) {
    const detail = (result?.stderr || result?.stdout || "").trim();
    throw new Error(`tasklist 退出异常 (exit ${result?.status}): ${detail}`);
  }
  return result.stdout ?? "";
}

/**
 * 解析 tasklist /FO CSV /NH 输出，提取每行第一列镜像名。
 * 自动跳过空行、UTF-8 BOM 及 INFO 等非 CSV 提示行。
 * @param {string} csvText
 * @returns {string[]}
 */
export function parseTasklistCsv(csvText) {
  if (csvText === null || csvText === undefined) {
    return [];
  }
  if (typeof csvText !== "string") {
    throw new TypeError("csvText 必须为字符串");
  }

  const normalized = csvText.replace(/^\uFEFF/, "");
  const lines = normalized.split(/\r?\n/);
  const imageNames = [];

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (line.length === 0) {
      continue;
    }
    const firstField = extractFirstQuotedCsvField(line);
    if (firstField !== null) {
      const name = firstField.trim();
      if (name.length > 0) {
        imageNames.push(name);
      }
    }
  }

  return imageNames;
}

/**
 * 检测指定游戏进程是否正在运行，按镜像名大小写不敏感精确匹配并去重。
 * @param {string[]} gameProcesses
 * @param {{ runTasklist?: () => string, spawn?: typeof spawnSync, timeoutMs?: number }} [deps]
 * @returns {string[]}
 */
export function findRunningGameProcesses(gameProcesses, deps = {}) {
  if (!Array.isArray(gameProcesses)) {
    throw new TypeError("gameProcesses 必须为字符串数组");
  }

  const targets = new Set();
  for (const item of gameProcesses) {
    if (typeof item === "string" && item.trim().length > 0) {
      targets.add(item.trim().toLowerCase());
    }
  }
  if (targets.size === 0) {
    return [];
  }

  const hasCustomRun = deps?.runTasklist !== undefined;
  if (hasCustomRun && typeof deps.runTasklist !== "function") {
    throw new TypeError("deps.runTasklist 必须为函数");
  }

  const csvText = hasCustomRun
    ? deps.runTasklist()
    : defaultRunTasklist(
        deps?.timeoutMs ?? DEFAULT_TASKLIST_TIMEOUT_MS,
        deps?.spawn ?? spawnSync,
      );
  const runningImages = parseTasklistCsv(csvText);
  const seen = new Set();
  const matched = [];

  for (const imageName of runningImages) {
    const key = imageName.toLowerCase();
    if (targets.has(key) && !seen.has(key)) {
      seen.add(key);
      matched.push(imageName);
    }
  }

  return matched;
}
