import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import {
  PC_BACKUP_DIR_REGEX,
  createSaveBackup,
  pruneOldBackups,
  restoreFromBackup,
} from "./backup.mjs";
import { GITEE_KNOWN_HOSTS_LINE, validateConfig } from "./config.mjs";
import { createGitClient } from "./git-client.mjs";
import { LockBusyError, defaultPidProbe, withLock } from "./lock.mjs";
import { createLogger } from "./logger.mjs";
import { findRunningGameProcesses } from "./process-check.mjs";
import {
  hashFileSha256,
  isValidSaveFileName,
  listSaveFiles,
  snapshotSaveDir,
} from "./save-filter.mjs";
import { readStableSnapshot } from "./stability.mjs";

/** 存档仓库 .gitattributes 固定内容，强制按二进制处理 .sav 文件。 */
export const GITATTRIBUTES_CONTENT = "*.sav binary -text -diff -merge\n";

const DANGEROUS_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const TRANSIENT_FS_RETRY_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);
const MAX_FS_RETRIES = 5;
const MAX_STATE_LOCK_UNLINK_RETRIES = 10;
const FS_RETRY_DELAY_MS = 15;
const STATE_LOCK_WAIT_TIMEOUT_MS = 2000;
const STATE_LOCK_STALE_TIMEOUT_MS = 10000;
const STATE_LOCK_RETRY_MS = 10;
const ALLOWED_REPO_ROOT_ENTRIES = new Set([
  ".git",
  ".gitattributes",
  "manifest.json",
  "saves",
]);
const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));

// 判断值是否为非空普通对象
function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// 按码点升序比较字符串，保证跨区域排序稳定
function compareCodePoint(a, b) {
  if (a < b) {
    return -1;
  }
  if (a > b) {
    return 1;
  }
  return 0;
}

// 归一化跨平台文件名比较键，避免 Windows 大小写差异导致误删
function normalizeFileKey(name) {
  return process.platform === "win32" ? name.toLowerCase() : name;
}

// 统一按小写归一化文件名，用于跨 Windows/Android 大小写不敏感存储的重名碰撞检查
function normalizeCaseInsensitiveKey(name) {
  return name.toLowerCase();
}

// 同步等待极短时间，用于 Windows 文件瞬态占用重试与状态短锁等待
function sleepSync(ms) {
  Atomics.wait(SLEEP_BUFFER, 0, 0, ms);
}

// 带瞬态错误重试的同步文件读取，兼容 Windows 原子替换时的短暂占用
function readFileWithRetrySync(targetFile, readFileFn = fs.readFileSync) {
  for (let attempt = 0; attempt <= MAX_FS_RETRIES; attempt += 1) {
    try {
      return readFileFn(targetFile, "utf8");
    } catch (err) {
      if (
        attempt < MAX_FS_RETRIES &&
        err &&
        typeof err.code === "string" &&
        TRANSIENT_FS_RETRY_CODES.has(err.code)
      ) {
        sleepSync(FS_RETRY_DELAY_MS);
        continue;
      }
      throw err;
    }
  }
  return "";
}

// 通过同目录临时文件与 renameSync 原子写入文本文件
function writeFileAtomicSync(targetFile, content) {
  const dir = path.dirname(targetFile);
  fs.mkdirSync(dir, { recursive: true });
  const tmpFile = path.join(
    dir,
    `.${path.basename(targetFile)}.${process.pid}.${crypto.randomUUID()}.tmp`,
  );

  try {
    fs.writeFileSync(tmpFile, content, "utf8");
    for (let attempt = 0; attempt <= MAX_FS_RETRIES; attempt += 1) {
      try {
        fs.renameSync(tmpFile, targetFile);
        return;
      } catch (err) {
        if (
          attempt < MAX_FS_RETRIES &&
          err &&
          typeof err.code === "string" &&
          TRANSIENT_FS_RETRY_CODES.has(err.code)
        ) {
          sleepSync(FS_RETRY_DELAY_MS);
          continue;
        }
        throw err;
      }
    }
  } catch (err) {
    try {
      fs.rmSync(tmpFile, { force: true });
    } catch {
      // 保留原始写入或重命名错误
    }
    throw err;
  }
}

// 带瞬态错误重试的同步文件删除，遇 ENOENT 视为已删除
function unlinkWithRetrySync(
  targetFile,
  unlinkFn = fs.unlinkSync,
  maxRetries = MAX_STATE_LOCK_UNLINK_RETRIES,
) {
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    try {
      unlinkFn(targetFile);
      return;
    } catch (err) {
      if (err?.code === "ENOENT") {
        return;
      }
      if (
        attempt < maxRetries &&
        err &&
        typeof err.code === "string" &&
        TRANSIENT_FS_RETRY_CODES.has(err.code)
      ) {
        sleepSync(FS_RETRY_DELAY_MS);
        continue;
      }
      throw err;
    }
  }
}

// 解析状态短锁的 JSON 元数据，损坏时返回 null
function parseStateLockMeta(raw) {
  try {
    const parsed = JSON.parse(raw);
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

// 获取 state.json 专用毫秒级同步短锁，串行化跨进程与无锁 verify 的读-改-写临界区
function acquireStateLockSync(stateLockFile, options = {}) {
  const unlinkFn = options?.unlinkSync ?? fs.unlinkSync;
  if (typeof unlinkFn !== "function") {
    throw new TypeError("options.unlinkSync 必须为函数");
  }
  const staleTimeoutMs =
    typeof options?.staleTimeoutMs === "number" &&
    Number.isFinite(options.staleTimeoutMs) &&
    options.staleTimeoutMs > 0
      ? options.staleTimeoutMs
      : STATE_LOCK_STALE_TIMEOUT_MS;

  fs.mkdirSync(path.dirname(stateLockFile), { recursive: true });
  const token = crypto.randomUUID();
  const payload = JSON.stringify({
    pid: process.pid,
    token,
    startedAt: new Date().toISOString(),
  });
  const deadline = Date.now() + STATE_LOCK_WAIT_TIMEOUT_MS;

  while (true) {
    try {
      const fd = fs.openSync(stateLockFile, "wx");
      try {
        fs.writeFileSync(fd, payload, "utf8");
      } catch (writeErr) {
        try {
          fs.closeSync(fd);
        } catch {
          // 忽略关闭异常，保留原始写入错误
        }
        try {
          unlinkWithRetrySync(stateLockFile, unlinkFn);
        } catch {
          // 忽略清理异常，保留原始写入错误
        }
        throw writeErr;
      }
      fs.closeSync(fd);

      return function releaseStateLock() {
        let currentRaw;
        try {
          currentRaw = readFileWithRetrySync(stateLockFile);
        } catch (err) {
          if (err?.code === "ENOENT") {
            return;
          }
          throw err;
        }
        const meta = parseStateLockMeta(currentRaw);
        if (meta?.token !== token) {
          return;
        }
        unlinkWithRetrySync(stateLockFile, unlinkFn);
      };
    } catch (err) {
      if (err?.code === "EEXIST") {
        // 检查已有锁是否属于本进程残余自锁、已退出进程或超期陈旧锁，并发活跃进程锁绝不误删
        let shouldReclaim = false;
        let expectedRaw = null;
        let expectedMtimeMs = null;
        try {
          const stat = fs.statSync(stateLockFile);
          const raw = readFileWithRetrySync(stateLockFile);
          expectedRaw = raw;
          expectedMtimeMs = stat.mtimeMs;
          const meta = parseStateLockMeta(raw);
          const hasValidPid =
            meta !== null && Number.isInteger(meta.pid) && meta.pid > 0;
          const isExpired = Date.now() - stat.mtimeMs > staleTimeoutMs;
          if (hasValidPid) {
            if (
              meta.pid === process.pid ||
              defaultPidProbe(meta.pid) === "dead" ||
              isExpired
            ) {
              shouldReclaim = true;
            }
          } else if (isExpired) {
            shouldReclaim = true;
          }
        } catch (inspectErr) {
          if (inspectErr?.code === "ENOENT") {
            continue;
          }
        }

        if (shouldReclaim) {
          try {
            const checkStat = fs.statSync(stateLockFile);
            const checkRaw = readFileWithRetrySync(stateLockFile);
            if (
              checkStat.mtimeMs === expectedMtimeMs &&
              checkRaw === expectedRaw
            ) {
              unlinkWithRetrySync(stateLockFile, unlinkFn);
              continue;
            }
          } catch (unlinkErr) {
            if (unlinkErr?.code === "ENOENT") {
              continue;
            }
          }
        }
      } else if (
        !err ||
        typeof err.code !== "string" ||
        !TRANSIENT_FS_RETRY_CODES.has(err.code)
      ) {
        throw err;
      }

      if (Date.now() >= deadline) {
        throw new Error(`获取 state.json 写锁超时: ${stateLockFile}`);
      }
      sleepSync(STATE_LOCK_RETRY_MS);
    }
  }
}

// 剥除 git status --porcelain 单条路径外层双引号并做基础反转义
function unquotePorcelainPath(rawPath) {
  if (rawPath.length >= 2 && rawPath.startsWith('"') && rawPath.endsWith('"')) {
    return rawPath
      .slice(1, -1)
      .replace(/\\"/g, '"')
      .replace(/\\\\/g, "\\");
  }
  return rawPath;
}

// 提取 git status --porcelain 中将写入新提交树的路径（跳过纯删除行，重命名/复制仅校验目标路径）
function extractPorcelainPaths(porcelainText) {
  if (typeof porcelainText !== "string" || porcelainText.length === 0) {
    return [];
  }
  const paths = [];
  for (const rawLine of porcelainText.split(/\r?\n/)) {
    if (rawLine.trim().length === 0) {
      continue;
    }
    const xy = rawLine.slice(0, 2);
    if (xy === "D " || xy === " D" || xy === "DD") {
      continue;
    }
    const body = rawLine.slice(3);
    if (body.length === 0) {
      continue;
    }
    if ((xy.includes("R") || xy.includes("C")) && body.includes(" -> ")) {
      const arrowIndex = body.indexOf(" -> ");
      const right = unquotePorcelainPath(body.slice(arrowIndex + 4));
      paths.push(right);
    } else {
      paths.push(unquotePorcelainPath(body));
    }
  }
  return paths;
}

// 校验镜像仓内相对路径是否严格命中允许提交的白名单
function isAllowedRepoRelPath(relPath) {
  if (typeof relPath !== "string" || relPath.length === 0) {
    return false;
  }
  const normalized = relPath.replace(/\\/g, "/");
  if (normalized === ".gitattributes" || normalized === "manifest.json") {
    return true;
  }
  if (normalized.startsWith("saves/")) {
    return isValidSaveFileName(normalized.slice("saves/".length));
  }
  return false;
}

// 生成默认 state.json 结构
function createDefaultState() {
  return {
    schemaVersion: 1,
    status: "idle",
    updatedAt: null,
    lastCommitSha: null,
    lastMessage: "",
    conflictSuppression: null,
    remoteSummary: null,
    sshCheck: null,
  };
}

// 将补丁对象安全浅合并到基础状态对象，跳过 undefined 与原型污染键
function mergeStateObject(base, patch) {
  const next = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    if (value !== undefined && !DANGEROUS_KEYS.has(key)) {
      next[key] = value;
    }
  }
  return next;
}

// 判断路径是否为已存在的目录
function isExistingDir(targetPath) {
  try {
    return fs.statSync(targetPath).isDirectory();
  } catch {
    return false;
  }
}

// 判断路径是否为已存在的普通文件
function isExistingFile(targetPath) {
  try {
    return fs.statSync(targetPath).isFile();
  } catch {
    return false;
  }
}

// 判断远端错误类型是否属于认证拒绝或仓库不可访问
function isAuthOrRepoError(errorType) {
  return errorType === "AUTH_ERROR" || errorType === "REPO_NOT_FOUND";
}

// 对比本地存档快照与镜像仓快照，返回新增、修改与删除的文件名列表
function diffSaveSnapshots(localSnap, repoSnap) {
  const localFiles = localSnap?.files ?? {};
  const repoFiles = repoSnap?.files ?? {};
  const added = [];
  const modified = [];
  const removed = [];

  for (const name of Object.keys(localFiles)) {
    if (!Object.hasOwn(repoFiles, name)) {
      added.push(name);
      continue;
    }
    const localMeta = localFiles[name];
    const repoMeta = repoFiles[name];
    if (localMeta.size !== repoMeta.size || localMeta.sha256 !== repoMeta.sha256) {
      modified.push(name);
    }
  }

  for (const name of Object.keys(repoFiles)) {
    if (!Object.hasOwn(localFiles, name)) {
      removed.push(name);
    }
  }

  added.sort(compareCodePoint);
  modified.sort(compareCodePoint);
  removed.sort(compareCodePoint);

  return {
    added,
    modified,
    removed,
    hasDiff: added.length > 0 || modified.length > 0 || removed.length > 0,
  };
}

// 生成简洁的 Git 提交摘要消息
function buildCommitMessage(diff, allFiles) {
  const changed = [...diff.added, ...diff.modified];
  const parts = [];
  if (changed.length > 0) {
    parts.push(changed.slice(0, 5).join(", "));
    if (changed.length > 5) {
      parts.push(`+${changed.length - 5}`);
    }
  }
  if (diff.removed.length > 0) {
    parts.push(`removed ${diff.removed.slice(0, 3).join(", ")}`);
  }
  if (parts.length === 0) {
    const fallback = allFiles.slice(0, 5).join(", ");
    return `sync(pc): ${fallback || "update saves"}`;
  }
  return `sync(pc): ${parts.join("; ")}`;
}

// 构建按文件名排序的 manifest.json 对象
function buildManifestObject(localSnap, updatedAt) {
  const sortedNames = Object.keys(localSnap.files).sort(compareCodePoint);
  const files = {};
  for (const name of sortedNames) {
    const meta = localSnap.files[name];
    files[name] = {
      size: meta.size,
      sha256: meta.sha256,
      mtimeMs: meta.mtimeMs,
    };
  }
  return {
    schemaVersion: 1,
    updatedAt,
    sourceDevice: "pc",
    files,
  };
}

// 统一解析可注入的进程检查依赖（支持函数或对象形式）
function resolveProcessCheckFn(dep) {
  if (dep === undefined) {
    return findRunningGameProcesses;
  }
  if (typeof dep === "function") {
    return dep;
  }
  if (isPlainObject(dep) && typeof dep.findRunningGameProcesses === "function") {
    return dep.findRunningGameProcesses;
  }
  throw new TypeError("deps.processCheck 必须为函数或包含 findRunningGameProcesses 的对象");
}

// 统一解析可注入的稳定性校验依赖（支持函数或对象形式）
function resolveStabilityFn(dep) {
  if (dep === undefined) {
    return readStableSnapshot;
  }
  if (typeof dep === "function") {
    return dep;
  }
  if (isPlainObject(dep) && typeof dep.readStableSnapshot === "function") {
    return dep.readStableSnapshot;
  }
  throw new TypeError("deps.stability 必须为函数或包含 readStableSnapshot 的对象");
}

// 统一解析可注入的跨进程锁依赖（支持函数或对象形式）
function resolveWithLockFn(dep) {
  if (dep === undefined) {
    return withLock;
  }
  if (typeof dep === "function") {
    return dep;
  }
  if (isPlainObject(dep) && typeof dep.withLock === "function") {
    return dep.withLock;
  }
  throw new TypeError("deps.lock 必须为函数或包含 withLock 的对象");
}

// 统一解析可注入的备份与回滚依赖
function resolveBackupDeps(dep) {
  if (dep === undefined) {
    return {
      createSaveBackup,
      restoreFromBackup,
      pruneOldBackups,
    };
  }
  if (!isPlainObject(dep)) {
    throw new TypeError("deps.backup 必须为对象");
  }
  return {
    createSaveBackup: dep.createSaveBackup ?? createSaveBackup,
    restoreFromBackup: dep.restoreFromBackup ?? restoreFromBackup,
    pruneOldBackups: dep.pruneOldBackups ?? pruneOldBackups,
  };
}

/**
 * 读取同步状态文件，文件缺失或损坏时回退默认状态结构。
 * 读取遇到 Windows 瞬态占用错误（EPERM/EBUSY/EACCES）时自动短重试。
 * @param {string} stateFile
 * @param {{ readFileSync?: typeof fs.readFileSync }} [options]
 * @returns {Record<string, unknown>}
 */
export function readState(stateFile, options = {}) {
  if (typeof stateFile !== "string" || stateFile.trim().length === 0) {
    throw new Error("stateFile 必须为非空字符串");
  }
  const readFileFn = options?.readFileSync ?? fs.readFileSync;
  if (typeof readFileFn !== "function") {
    throw new TypeError("options.readFileSync 必须为函数");
  }

  const defaults = createDefaultState();
  let raw;
  try {
    raw = readFileWithRetrySync(stateFile, readFileFn);
  } catch (err) {
    if (err?.code === "ENOENT") {
      return defaults;
    }
    throw err;
  }

  try {
    const parsed = JSON.parse(raw);
    if (!isPlainObject(parsed)) {
      return defaults;
    }
    return mergeStateObject(defaults, parsed);
  } catch {
    return defaults;
  }
}

/**
 * 在独立短锁保护下合并未修改字段，并通过同目录临时文件原子更新 state.json。
 * @param {string} stateFile
 * @param {Record<string, unknown>} patch
 * @param {{ unlinkSync?: typeof fs.unlinkSync, logger?: { warn?: (event: string, data?: unknown) => void }, staleTimeoutMs?: number }} [options]
 * @returns {Record<string, unknown>}
 */
export function writeStateAtomic(stateFile, patch, options = {}) {
  if (typeof stateFile !== "string" || stateFile.trim().length === 0) {
    throw new Error("stateFile 必须为非空字符串");
  }
  if (!isPlainObject(patch)) {
    throw new TypeError("patch 必须为普通对象");
  }

  const stateLockFile = `${stateFile}.lock`;
  const releaseLock = acquireStateLockSync(stateLockFile, options);
  let mainError = null;
  let result;
  try {
    const current = readState(stateFile);
    const next = mergeStateObject(current, patch);
    next.schemaVersion = 1;
    next.updatedAt =
      typeof patch.updatedAt === "string" && patch.updatedAt.trim().length > 0
        ? patch.updatedAt
        : new Date().toISOString();

    writeFileAtomicSync(stateFile, `${JSON.stringify(next, null, 2)}\n`);
    result = next;
  } catch (err) {
    mainError = err;
    throw err;
  } finally {
    try {
      releaseLock();
    } catch (releaseErr) {
      options?.logger?.warn?.("state_lock_release_failed", {
        stateLockFile,
        error: releaseErr instanceof Error ? releaseErr.message : String(releaseErr),
      });
      if (mainError === null) {
        throw new Error(
          `释放 state.json 写锁失败: ${stateLockFile} (${releaseErr instanceof Error ? releaseErr.message : String(releaseErr)})`,
          { cause: releaseErr },
        );
      }
    }
  }
  return result;
}

/**
 * 创建核心存档同步状态机实例，封装 init、verify、status、push 与 pull。
 * @param {Record<string, unknown>} rawConfig
 * @param {{ logger?: { info(event: string, data?: unknown): void, warn(event: string, data?: unknown): void, error(event: string, data?: unknown): void }, git?: ReturnType<typeof createGitClient>, processCheck?: typeof findRunningGameProcesses | { findRunningGameProcesses: typeof findRunningGameProcesses }, stability?: typeof readStableSnapshot | { readStableSnapshot: typeof readStableSnapshot }, backup?: { createSaveBackup?: typeof createSaveBackup, restoreFromBackup?: typeof restoreFromBackup, pruneOldBackups?: typeof pruneOldBackups }, lock?: typeof withLock | { withLock: typeof withLock }, afterCopyHook?: (ctx: { backupDir: string | null, files: string[], pcSaveDir: string, repoSavesDir: string }) => void | Promise<void> }} [deps]
 */
export function createSyncEngine(rawConfig, deps = {}) {
  const config = validateConfig(rawConfig);
  const logger =
    deps.logger ??
    createLogger({
      logFile: path.join(config.logDir, "daemon.log"),
    });
  const git = deps.git ?? createGitClient(config, { logger });
  const processCheckFn = resolveProcessCheckFn(deps.processCheck);
  const stabilityFn = resolveStabilityFn(deps.stability);
  const withLockFn = resolveWithLockFn(deps.lock);
  const backupDeps = resolveBackupDeps(deps.backup);
  const afterCopyHook = deps.afterCopyHook;

  if (afterCopyHook !== undefined && typeof afterCopyHook !== "function") {
    throw new TypeError("deps.afterCopyHook 必须为函数");
  }

  const remoteRef = `origin/${config.branch}`;
  const repoSavesDir = path.join(config.repoDir, "saves");

  // 判断镜像仓库是否已完成 git init
  function isRepoInitialized() {
    return fs.existsSync(path.join(config.repoDir, ".git"));
  }

  // 安全写入 state.json
  function patchState(patch) {
    return writeStateAtomic(config.stateFile, patch, { logger });
  }

  // 判断本地 HEAD 是否存在未推送到 origin/<branch> 的提交
  function computeLocalHasUnpushed(headSha, remoteMainSha) {
    if (headSha === null) {
      return false;
    }
    if (remoteMainSha === null) {
      return true;
    }
    if (headSha === remoteMainSha) {
      return false;
    }
    return !git.isAncestor(headSha, remoteMainSha);
  }

  // 从 origin/<branch> 只读读取 manifest.json 与文件列表摘要
  function readRemoteSummary(remoteHeadSha) {
    let sourceDevice = "unknown";
    let updatedAt = null;
    let files = [];

    try {
      const rawManifest = git.readRefFile(remoteRef, "manifest.json");
      if (typeof rawManifest === "string" && rawManifest.trim().length > 0) {
        const parsed = JSON.parse(rawManifest);
        if (isPlainObject(parsed)) {
          if (parsed.sourceDevice === "pc" || parsed.sourceDevice === "android") {
            sourceDevice = parsed.sourceDevice;
          }
          if (typeof parsed.updatedAt === "string" && parsed.updatedAt.trim().length > 0) {
            updatedAt = parsed.updatedAt;
          }
          if (isPlainObject(parsed.files)) {
            files = Object.keys(parsed.files).sort(compareCodePoint);
          }
        }
      }
    } catch {
      // manifest 解析失败时回退到远端树列表
    }

    if (files.length === 0) {
      try {
        files = git.listRefTree(remoteRef, "saves");
      } catch {
        files = [];
      }
    }

    return {
      remoteHeadSha,
      sourceDevice,
      updatedAt,
      files,
    };
  }

  // 在跨进程互斥锁保护下执行临界区，捕获锁忙异常并记录陈旧锁回收告警
  async function runLocked(command, lockWaitTimeoutMs, fn) {
    try {
      const value = await withLockFn(
        config.lockFile,
        {
          command,
          lockWaitTimeoutMs,
          lockStaleTimeoutMs: config.lockStaleTimeoutMs,
          onStaleReclaim: (info) => {
            logger.warn("lock_stale_reclaimed", info);
          },
        },
        fn,
      );
      return { locked: true, value };
    } catch (err) {
      if (err instanceof LockBusyError || err?.code === "LOCK_BUSY") {
        return { locked: false, error: err };
      }
      throw err;
    }
  }

  // 检查并按需自愈 .git/index.lock，活跃锁返回中止标记
  function ensureIndexLockHealthy(action) {
    const check = git.checkAndHealIndexLock(config.lockStaleTimeoutMs);
    if (check.status === "healed") {
      logger.warn("git_index_lock_healed", { action, lockPath: check.lockPath });
      return { ok: true };
    }
    if (check.status === "git_index_lock_busy") {
      const message = `检测到活跃 .git/index.lock，中止 ${action}`;
      logger.error("git_index_lock_busy", { action, lockPath: check.lockPath });
      patchState({
        status: "git_index_lock_busy",
        lastMessage: message,
      });
      return { ok: false, message };
    }
    return { ok: true };
  }

  // 强制清理镜像仓根目录与 saves/ 中所有非白名单文件、子目录或符号链接
  function sanitizeRepoWorktree(localSnap) {
    const desiredNames = Object.keys(localSnap.files).sort(compareCodePoint);
    const desiredExactSet = new Set(desiredNames);
    const desiredKeySet = new Set(desiredNames.map(normalizeFileKey));

    // 根目录仅保留 .git、.gitattributes、manifest.json 与 saves 目录
    const rootEntries = fs.readdirSync(config.repoDir, { withFileTypes: true });
    for (const dirent of rootEntries) {
      if (dirent.name === ".git") {
        continue;
      }
      const entryPath = path.join(config.repoDir, dirent.name);
      if (!ALLOWED_REPO_ROOT_ENTRIES.has(dirent.name) || dirent.isSymbolicLink()) {
        fs.rmSync(entryPath, { recursive: true, force: true });
        continue;
      }
      if (dirent.name === "saves" && !dirent.isDirectory()) {
        fs.rmSync(entryPath, { recursive: true, force: true });
      } else if (dirent.name !== "saves" && !dirent.isFile()) {
        fs.rmSync(entryPath, { recursive: true, force: true });
      }
    }

    if (!fs.existsSync(repoSavesDir)) {
      return;
    }

    // saves/ 目录仅保留本次稳定快照中的合法顶层普通 *.sav 文件
    const saveEntries = fs.readdirSync(repoSavesDir, { withFileTypes: true });
    for (const dirent of saveEntries) {
      const entryPath = path.join(repoSavesDir, dirent.name);
      const isExpectedRegularFile =
        dirent.isFile() &&
        !dirent.isSymbolicLink() &&
        isValidSaveFileName(dirent.name) &&
        desiredExactSet.has(dirent.name) &&
        desiredKeySet.has(normalizeFileKey(dirent.name));
      if (!isExpectedRegularFile) {
        fs.rmSync(entryPath, { recursive: true, force: true });
      }
    }
  }

  // 将已稳定的 PC 存档精确镜像到镜像仓 saves/，并写入 .gitattributes 与 manifest.json
  function mirrorSnapshotToRepo(localSnap, updatedAt) {
    sanitizeRepoWorktree(localSnap);
    fs.mkdirSync(repoSavesDir, { recursive: true });
    const desiredNames = Object.keys(localSnap.files).sort(compareCodePoint);

    // 复制新增或内容发生变化的 .sav 并核对哈希，防止复制中源档突变
    for (const name of desiredNames) {
      const expected = localSnap.files[name];
      const srcPath = path.join(config.pcSaveDir, name);
      const destPath = path.join(repoSavesDir, name);

      let needsCopy = true;
      try {
        const destStat = fs.lstatSync(destPath);
        if (
          destStat.isFile() &&
          !destStat.isSymbolicLink() &&
          destStat.size === expected.size &&
          hashFileSha256(destPath) === expected.sha256
        ) {
          needsCopy = false;
        }
      } catch (err) {
        if (err?.code !== "ENOENT") {
          throw err;
        }
      }

      if (needsCopy) {
        fs.copyFileSync(srcPath, destPath);
        const actualHash = hashFileSha256(destPath);
        if (actualHash !== expected.sha256) {
          throw new Error(`镜像文件校验不一致（源文件可能正在写入）: ${name}`);
        }
      }
    }

    fs.writeFileSync(
      path.join(config.repoDir, ".gitattributes"),
      GITATTRIBUTES_CONTENT,
      "utf8",
    );
    const manifest = buildManifestObject(localSnap, updatedAt);
    fs.writeFileSync(
      path.join(config.repoDir, "manifest.json"),
      `${JSON.stringify(manifest, null, 2)}\n`,
      "utf8",
    );
  }

  // 检查镜像仓的 .gitattributes 与 manifest.json 是否已存在且格式正常
  function repoMetadataReady() {
    const attrsPath = path.join(config.repoDir, ".gitattributes");
    const manifestPath = path.join(config.repoDir, "manifest.json");
    try {
      const attrs = fs.readFileSync(attrsPath, "utf8");
      if (attrs !== GITATTRIBUTES_CONTENT) {
        return false;
      }
      const manifestRaw = fs.readFileSync(manifestPath, "utf8");
      const parsed = JSON.parse(manifestRaw);
      return isPlainObject(parsed) && parsed.schemaVersion === 1;
    } catch {
      return false;
    }
  }

  // 从镜像仓已有 manifest.json 读取更新时间，缺失时回退当前 UTC 时间
  function readLocalManifestUpdatedAt() {
    try {
      const raw = fs.readFileSync(path.join(config.repoDir, "manifest.json"), "utf8");
      const parsed = JSON.parse(raw);
      if (isPlainObject(parsed) && typeof parsed.updatedAt === "string") {
        return parsed.updatedAt;
      }
    } catch {
      // 读取失败时回退当前时间
    }
    return new Date().toISOString();
  }

  // 安全还原镜像仓到拉取前基线，不吞掉异常，由调用方决定阻断状态与返回码
  function restoreRepoBaseline(prevRepoHead) {
    try {
      if (prevRepoHead !== null) {
        git.resetHardAndClean(prevRepoHead);
      } else {
        git.resetUnbornMain();
      }
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err };
    }
  }

  // 执行镜像、白名单终验、提交、非强推推送及失败回滚/保留闭环
  function commitAndPushSaves(localSnap, options) {
    const { isRemoteEmpty, acceptLocal, unstableResetTarget } = options;
    const prevHead = git.getHeadSha();
    const mirrorFallbackHead =
      unstableResetTarget !== undefined ? unstableResetTarget : prevHead;

    // 无论是否需要重新镜像，提交前均先强制清理根目录与 saves/ 中的非白名单残留
    sanitizeRepoWorktree(localSnap);

    const currentRepoSnap = snapshotSaveDir(repoSavesDir);
    const mirrorDiff = diffSaveSnapshots(localSnap, currentRepoSnap);
    const needsMirror = mirrorDiff.hasDiff || !repoMetadataReady();
    const nowIso = new Date().toISOString();

    if (needsMirror) {
      try {
        mirrorSnapshotToRepo(localSnap, nowIso);
      } catch (err) {
        // 镜像复制中发现源文件变动时恢复镜像仓工作区，返回 unstable 延后重试
        if (mirrorFallbackHead !== null) {
          git.resetHardAndClean(mirrorFallbackHead);
        } else {
          git.resetUnbornMain();
        }
        logger.warn("push_mirror_unstable", { message: err.message });
        return {
          outcome: "unstable",
          message: err.message,
        };
      }
    }

    let commitSha = prevHead;
    let createdNewCommit = false;
    if (git.statusPorcelain().length > 0) {
      git.addAll();

      // commit 前基于 git status --porcelain 终验全部待提交路径严格命中白名单
      const stagedStatus = git.statusPorcelain();
      const disallowedPaths = extractPorcelainPaths(stagedStatus).filter(
        (relPath) => !isAllowedRepoRelPath(relPath),
      );
      if (disallowedPaths.length > 0) {
        if (mirrorFallbackHead !== null) {
          git.resetHardAndClean(mirrorFallbackHead);
        } else {
          git.resetUnbornMain();
        }
        const blockedMsg = `检测到非白名单待提交路径，已拒绝提交: ${disallowedPaths.join(", ")}`;
        patchState({
          status: "error",
          lastMessage: blockedMsg,
        });
        logger.error("push_non_whitelist_blocked", { disallowedPaths });
        throw new Error(blockedMsg);
      }

      if (stagedStatus.length > 0) {
        const message = buildCommitMessage(mirrorDiff, Object.keys(localSnap.files));
        commitSha = git.commit(message);
        createdNewCommit = true;
      }
    }

    if (commitSha === null) {
      return {
        outcome: "idle",
        message: "没有可提交或推送的本地存档变更",
      };
    }

    // 仅清理了未追踪杂项且本地提交与远端完全一致时，直接返回 idle 不发无意义推送
    const currentRemoteSha = isRemoteEmpty ? null : git.getRemoteMainSha();
    if (
      !createdNewCommit &&
      !isRemoteEmpty &&
      currentRemoteSha !== null &&
      commitSha === currentRemoteSha
    ) {
      const remoteSummary = readRemoteSummary(commitSha);
      const message = "本地存档与云端一致，无需推送";
      patchState({
        status: "synced",
        lastCommitSha: commitSha,
        lastMessage: message,
        conflictSuppression: null,
        remoteSummary,
      });
      return {
        outcome: "idle",
        commitSha,
        message,
        remoteSummary,
      };
    }

    const pushRes = git.pushMain({ setUpstream: isRemoteEmpty || prevHead === null });
    if (pushRes.ok) {
      const remoteSummary =
        !createdNewCommit && !isRemoteEmpty && prevHead === git.getRemoteMainSha()
          ? readRemoteSummary(commitSha)
          : {
              remoteHeadSha: commitSha,
              sourceDevice: "pc",
              updatedAt: needsMirror ? nowIso : readLocalManifestUpdatedAt(),
              files: Object.keys(localSnap.files).sort(compareCodePoint),
            };
      const message = `推送成功 (${commitSha.slice(0, 7)})`;
      patchState({
        status: "synced",
        lastCommitSha: commitSha,
        lastMessage: message,
        conflictSuppression: null,
        remoteSummary,
      });
      logger.info("push_synced", {
        commitSha,
        fileCount: localSnap.count,
        acceptLocal,
      });

      try {
        git.gcAuto();
      } catch (err) {
        logger.warn("git_gc_auto_failed", {
          stderr: err instanceof Error ? err.message : String(err),
        });
      }

      return {
        outcome: "synced",
        commitSha,
        message,
        remoteSummary,
      };
    }

    if (pushRes.errorType === "NON_FAST_FORWARD") {
      if (prevHead !== null) {
        git.resetHardAndClean(prevHead);
      } else {
        git.resetUnbornMain();
      }

      const refetch = git.fetchMain();
      const latestRemoteSha = refetch.ok
        ? (refetch.remoteMainSha ?? git.getRemoteMainSha())
        : null;
      const latestSummary = latestRemoteSha
        ? readRemoteSummary(latestRemoteSha)
        : null;
      const message =
        "远端在推送瞬间出现新提交（non-fast-forward），已安全回滚本地提交，请执行 pull 或 push --accept-local";

      patchState({
        status: "conflict_remote_ahead",
        lastMessage: message,
        conflictSuppression: {
          localSnapshotHash: localSnap.snapshotHash,
          remoteHeadSha: latestRemoteSha,
        },
        remoteSummary: latestSummary,
      });
      logger.warn("push_non_fast_forward_rolled_back", {
        prevHead,
        latestRemoteSha,
        acceptLocal,
        refetchOk: refetch.ok,
      });

      return {
        outcome: "conflict_remote_ahead",
        message,
        ...(latestSummary ? { remoteSummary: latestSummary } : {}),
      };
    }

    if (isAuthOrRepoError(pushRes.errorType)) {
      const message = `推送认证或仓库访问失败 (${pushRes.errorType}): ${pushRes.stderr}`;
      patchState({
        status: "auth_error",
        lastMessage: message,
      });
      logger.error("push_auth_error", {
        commitSha,
        errorType: pushRes.errorType,
        stderr: pushRes.stderr,
      });
      return {
        outcome: "auth_error",
        commitSha,
        message,
      };
    }

    // 网络或超时错误绝不回滚本地已生成的提交，保留待下次重推
    const message = `推送遇网络异常，已保留本地提交等待重试: ${pushRes.stderr}`;
    patchState({
      status: "network_retry",
      lastMessage: message,
    });
    logger.warn("push_network_retry", {
      commitSha,
      errorType: pushRes.errorType,
      stderr: pushRes.stderr,
    });
    return {
      outcome: "network_retry",
      commitSha,
      message,
    };
  }

  /**
   * 初始化运行时目录、固定 known_hosts、配置文件与 main 分支独立镜像仓库。
   * @param {{ force?: boolean, configPath?: string }} [options]
   */
  async function init(options = {}) {
    const force = Boolean(options.force);
    let configPath;
    if (options.configPath !== undefined) {
      if (typeof options.configPath !== "string" || options.configPath.trim().length === 0) {
        throw new Error("options.configPath 必须为非空字符串");
      }
      configPath = options.configPath;
    } else {
      configPath = path.join(path.dirname(config.stateFile), "config.json");
    }

    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.mkdirSync(path.dirname(config.stateFile), { recursive: true });
    fs.mkdirSync(path.dirname(config.lockFile), { recursive: true });
    fs.mkdirSync(config.logDir, { recursive: true });
    fs.mkdirSync(path.dirname(config.knownHostsPath), { recursive: true });
    fs.mkdirSync(config.repoDir, { recursive: true });

    if (force || !fs.existsSync(config.knownHostsPath)) {
      writeFileAtomicSync(config.knownHostsPath, `${GITEE_KNOWN_HOSTS_LINE}\n`);
    }

    let configWritten = false;
    if (force || !fs.existsSync(configPath)) {
      writeFileAtomicSync(configPath, `${JSON.stringify(config, null, 2)}\n`);
      configWritten = true;
    }

    git.initRepo();
    logger.info("init_completed", {
      repoDir: config.repoDir,
      configPath,
      configWritten,
      knownHostsPath: config.knownHostsPath,
      force,
    });

    return {
      ok: true,
      repoDir: config.repoDir,
      configPath,
      configWritten,
      knownHostsPath: config.knownHostsPath,
    };
  }

  /**
   * 校验本地运行前提、SSH 认证连通性与远端仓库状态，并将最新 sshCheck 原子持久化到 state.json。
   * @param {{ sshOnly?: boolean }} [options]
   */
  async function verify(options = {}) {
    const sshOnly = Boolean(options.sshOnly);
    const checks = {
      pcSaveDirExists: isExistingDir(config.pcSaveDir),
      gitExeExists: isExistingFile(config.gitExe),
      sshExeExists: isExistingFile(config.sshExe),
      sshKeyExists: isExistingFile(config.sshKeyPath),
      knownHostsExists: isExistingFile(config.knownHostsPath),
      repoInitialized: isRepoInitialized(),
    };

    const rawSsh = git.testSsh();
    const sshCheck = {
      ok: Boolean(rawSsh.ok),
      errorCode: rawSsh.errorCode,
      message: rawSsh.message,
      checkedAt: new Date().toISOString(),
      pid: process.pid,
      keyPath: config.sshKeyPath,
    };

    patchState({ sshCheck });

    if (sshOnly) {
      logger.info("verify_completed", {
        sshOnly: true,
        ok: sshCheck.ok,
        errorCode: sshCheck.errorCode,
      });
      return {
        ok: sshCheck.ok,
        sshCheck,
        remoteCheck: null,
        checks,
      };
    }

    let remoteCheck;
    if (!checks.repoInitialized) {
      remoteCheck = {
        status: "error",
        branches: [],
        mainSha: null,
        errorType: "REPO_NOT_INITIALIZED",
        stderr: "镜像仓库尚未初始化，请先运行 init",
      };
    } else {
      remoteCheck = git.lsRemoteHeads();
    }

    const remoteReady =
      remoteCheck.status === "empty" || remoteCheck.status === "main_exists";
    const ok =
      sshCheck.ok &&
      checks.pcSaveDirExists &&
      checks.gitExeExists &&
      checks.sshExeExists &&
      checks.sshKeyExists &&
      checks.knownHostsExists &&
      checks.repoInitialized &&
      remoteReady;

    logger.info("verify_completed", {
      sshOnly: false,
      ok,
      errorCode: sshCheck.errorCode,
      remoteStatus: remoteCheck.status,
    });

    return {
      ok,
      sshCheck,
      remoteCheck,
      checks,
    };
  }

  /**
   * 查询本地与云端同步状态；remote: false 纯离线对比，remote: true 获锁执行只读远端探测。
   * @param {{ remote?: boolean }} [options]
   */
  async function status(options = {}) {
    const remote = Boolean(options.remote);

    const buildOfflineResult = () => {
      const localSnap = snapshotSaveDir(config.pcSaveDir);
      const repoSnap = snapshotSaveDir(repoSavesDir);
      const diff = diffSaveSnapshots(localSnap, repoSnap);
      const localChanges = {
        added: diff.added,
        modified: diff.modified,
        removed: diff.removed,
      };
      const state = readState(config.stateFile);

      let headSha = null;
      let remoteMainSha = null;
      let localHasUnpushed = false;
      if (isRepoInitialized()) {
        headSha = git.getHeadSha();
        remoteMainSha = git.getRemoteMainSha();
        localHasUnpushed = computeLocalHasUnpushed(headSha, remoteMainSha);
      }

      let computedStatus;
      if (
        state.status === "conflict_remote_ahead" ||
        state.status === "unexpected_remote_branch" ||
        state.status === "auth_error" ||
        state.status === "network_retry" ||
        state.status === "git_index_lock_busy"
      ) {
        computedStatus = state.status;
      } else if (state.status === "remote_ahead") {
        computedStatus =
          diff.hasDiff || localHasUnpushed ? "conflict_remote_ahead" : "remote_ahead";
      } else if (diff.hasDiff || localHasUnpushed) {
        computedStatus = "local_ahead";
      } else if (headSha !== null && state.status === "synced") {
        computedStatus = "synced";
      } else {
        computedStatus = "idle";
      }

      return {
        status: computedStatus,
        hasLocalDiff: diff.hasDiff,
        localHasUnpushed,
        localChanges,
        state,
        remoteSummary: state.remoteSummary ?? null,
      };
    };

    if (!remote) {
      return buildOfflineResult();
    }

    const lockedResult = await runLocked("status", config.lockWaitTimeoutMs, async () => {
      const localSnap = snapshotSaveDir(config.pcSaveDir);
      const repoSnap = snapshotSaveDir(repoSavesDir);
      const diff = diffSaveSnapshots(localSnap, repoSnap);
      const localChanges = {
        added: diff.added,
        modified: diff.modified,
        removed: diff.removed,
      };

      const indexHealth = ensureIndexLockHealthy("status");
      if (!indexHealth.ok) {
        const state = readState(config.stateFile);
        return {
          status: "git_index_lock_busy",
          hasLocalDiff: diff.hasDiff,
          localHasUnpushed: false,
          localChanges,
          state,
          remoteSummary: state.remoteSummary ?? null,
        };
      }

      const lsRes = git.lsRemoteHeads();
      const headSha = git.getHeadSha();

      if (lsRes.status === "error") {
        const mapped = isAuthOrRepoError(lsRes.errorType)
          ? "auth_error"
          : "network_retry";
        const state = patchState({
          status: mapped,
          lastMessage: `探测远端失败 (${lsRes.errorType}): ${lsRes.stderr}`,
        });
        const localHasUnpushed = computeLocalHasUnpushed(
          headSha,
          git.getRemoteMainSha(),
        );
        return {
          status: mapped,
          hasLocalDiff: diff.hasDiff,
          localHasUnpushed,
          localChanges,
          state,
          remoteSummary: state.remoteSummary ?? null,
        };
      }

      if (lsRes.status === "unexpected_branch") {
        const state = patchState({
          status: "unexpected_remote_branch",
          lastMessage: `远端缺少 ${config.branch} 分支，现有分支: ${lsRes.branches.join(", ")}`,
        });
        return {
          status: "unexpected_remote_branch",
          hasLocalDiff: diff.hasDiff,
          localHasUnpushed: headSha !== null,
          localChanges,
          state,
          remoteSummary: null,
        };
      }

      if (lsRes.status === "empty") {
        const localHasUnpushed = headSha !== null;
        const state = patchState({
          status: diff.hasDiff || localHasUnpushed ? "local_ahead" : "idle",
          lastMessage: "远端仓库为空",
          conflictSuppression: null,
          remoteSummary: null,
        });
        return {
          status: "empty_remote",
          hasLocalDiff: diff.hasDiff,
          localHasUnpushed,
          localChanges,
          state,
          remoteSummary: null,
        };
      }

      const fetchRes = git.fetchMain();
      if (!fetchRes.ok) {
        const mapped = isAuthOrRepoError(fetchRes.errorType)
          ? "auth_error"
          : "network_retry";
        const state = patchState({
          status: mapped,
          lastMessage: `拉取远端引用失败 (${fetchRes.errorType}): ${fetchRes.stderr}`,
        });
        const localHasUnpushed = computeLocalHasUnpushed(
          headSha,
          git.getRemoteMainSha(),
        );
        return {
          status: mapped,
          hasLocalDiff: diff.hasDiff,
          localHasUnpushed,
          localChanges,
          state,
          remoteSummary: state.remoteSummary ?? null,
        };
      }

      const remoteHeadSha = fetchRes.remoteMainSha ?? git.getRemoteMainSha();
      if (!remoteHeadSha) {
        const state = patchState({
          status: "network_retry",
          lastMessage: `拉取远端 ${config.branch} 后未能解析有效提交 SHA`,
        });
        const localHasUnpushed = computeLocalHasUnpushed(headSha, null);
        return {
          status: "network_retry",
          hasLocalDiff: diff.hasDiff,
          localHasUnpushed,
          localChanges,
          state,
          remoteSummary: state.remoteSummary ?? null,
        };
      }
      const remoteSummary = readRemoteSummary(remoteHeadSha);
      const remoteAhead =
        headSha === null ||
        (headSha !== remoteHeadSha && !git.isAncestor(remoteHeadSha, headSha));
      const localHasUnpushed = computeLocalHasUnpushed(headSha, remoteHeadSha);
      const localDirty = diff.hasDiff || localHasUnpushed;

      let computedStatus;
      let statePatch;
      if (remoteAhead && localDirty) {
        computedStatus = "conflict_remote_ahead";
        const currentState = readState(config.stateFile);
        const keepSuppression =
          currentState.conflictSuppression?.remoteHeadSha === remoteHeadSha
            ? currentState.conflictSuppression
            : null;
        statePatch = {
          status: "conflict_remote_ahead",
          lastMessage: "检测到远端与本地均有新变更，需手工处理冲突",
          remoteSummary,
          conflictSuppression: keepSuppression,
        };
      } else if (remoteAhead) {
        computedStatus = "remote_ahead";
        statePatch = {
          status: "remote_ahead",
          lastMessage: `远端领先 (${remoteSummary.sourceDevice})，可执行 pull 拉回`,
          remoteSummary,
          conflictSuppression: null,
        };
      } else if (localDirty) {
        computedStatus = "local_ahead";
        statePatch = {
          status: "local_ahead",
          lastMessage: "本地存在待推送存档变更",
          remoteSummary,
          conflictSuppression: null,
        };
      } else {
        computedStatus = "synced";
        statePatch = {
          status: "synced",
          lastCommitSha: headSha,
          lastMessage: "本地与远端已同步",
          remoteSummary,
          conflictSuppression: null,
        };
      }

      const state = patchState(statePatch);
      return {
        status: computedStatus,
        hasLocalDiff: diff.hasDiff,
        localHasUnpushed,
        localChanges,
        state,
        remoteSummary,
      };
    });

    if (!lockedResult.locked) {
      const offline = buildOfflineResult();
      logger.info("status_lock_busy", { remote: true });
      return {
        ...offline,
        status: "lock_busy",
      };
    }

    return lockedResult.value;
  }

  /**
   * 执行 PC 存档稳定性校验、冲突防护检查与非强推上传。
   * @param {{ acceptLocal?: boolean, fromWatcher?: boolean }} [options]
   */
  async function push(options = {}) {
    const acceptLocal = Boolean(options.acceptLocal);
    const fromWatcher = Boolean(options.fromWatcher);
    const waitTimeoutMs = fromWatcher ? 0 : config.lockWaitTimeoutMs;

    const lockedResult = await runLocked("push", waitTimeoutMs, async () => {
      const indexHealth = ensureIndexLockHealthy("push");
      if (!indexHealth.ok) {
        return {
          outcome: "git_index_lock_busy",
          message: indexHealth.message,
        };
      }

      const stableRes = await stabilityFn(config.pcSaveDir, {
        stabilityChecks: config.stabilityChecks,
        stabilityIntervalMs: config.stabilityIntervalMs,
        stabilityMaxRetries: config.stabilityMaxRetries,
      });

      if (!stableRes.ok) {
        if (stableRes.reason === "empty_source_guard") {
          const message = "存档目录无 .sav 文件，已触发空目录熔断拒绝提交";
          patchState({
            status: "empty_source_guard",
            lastMessage: message,
          });
          logger.warn("push_empty_source_guard", {
            pcSaveDir: config.pcSaveDir,
          });
          return {
            outcome: "empty_source_guard",
            message,
          };
        }

        const message =
          stableRes.reason === "read_error"
            ? `读取存档文件遇占用或错误: ${stableRes.error?.message ?? "unknown"}`
            : `存档文件仍在写入中（重试 ${stableRes.attempts} 次未稳定），延后推送`;
        logger.warn("push_unstable", {
          reason: stableRes.reason,
          attempts: stableRes.attempts,
          error: stableRes.error,
        });
        return {
          outcome: "unstable",
          message,
        };
      }

      const localSnap = stableRes.snapshot;
      const repoSnap = snapshotSaveDir(repoSavesDir);
      const diff = diffSaveSnapshots(localSnap, repoSnap);
      const headSha = git.getHeadSha();
      const remoteMainSha = git.getRemoteMainSha();
      const localHasUnpushed = computeLocalHasUnpushed(headSha, remoteMainSha);
      const state = readState(config.stateFile);

      // 监听稳态巡检下，本地无变更且无未推送提交时直接返回 idle，避免无谓请求远端
      if (
        fromWatcher &&
        !acceptLocal &&
        !diff.hasDiff &&
        !localHasUnpushed &&
        headSha !== null &&
        git.statusPorcelain() === ""
      ) {
        if (state.status === "empty_source_guard") {
          const recoveredStatus =
            remoteMainSha !== null && headSha === remoteMainSha
              ? "synced"
              : "idle";
          patchState({
            status: recoveredStatus,
            lastCommitSha: headSha,
            lastMessage: "存档已恢复并与镜像仓库一致",
          });
        }
        return {
          outcome: "idle",
          commitSha: headSha,
          message: "本地存档无变化，巡检跳过",
        };
      }

      // 冲突去重抑制：本地快照未再变化时，30 秒巡检不重复探测远端
      if (
        fromWatcher &&
        !acceptLocal &&
        state.status === "conflict_remote_ahead" &&
        state.conflictSuppression?.localSnapshotHash === localSnap.snapshotHash
      ) {
        logger.info("push_conflict_suppressed", {
          localSnapshotHash: localSnap.snapshotHash,
          remoteHeadSha: state.conflictSuppression.remoteHeadSha,
        });
        return {
          outcome: "conflict_suppressed",
          message: "本地存档自上次冲突以来未再变更，已抑制重复远端巡检",
          ...(state.remoteSummary ? { remoteSummary: state.remoteSummary } : {}),
        };
      }

      const lsRes = git.lsRemoteHeads();
      if (lsRes.status === "error") {
        const outcome = isAuthOrRepoError(lsRes.errorType)
          ? "auth_error"
          : "network_retry";
        const message = `探测远端分支失败 (${lsRes.errorType}): ${lsRes.stderr}`;
        patchState({
          status: outcome,
          lastMessage: message,
        });
        if (outcome === "auth_error") {
          logger.error("push_auth_error", {
            errorType: lsRes.errorType,
            stderr: lsRes.stderr,
          });
        } else {
          logger.warn("push_network_retry", {
            errorType: lsRes.errorType,
            stderr: lsRes.stderr,
          });
        }
        return { outcome, message };
      }

      if (lsRes.status === "unexpected_branch") {
        const message = `远端缺少 ${config.branch} 分支，现有分支: ${lsRes.branches.join(", ")}`;
        patchState({
          status: "unexpected_remote_branch",
          lastMessage: message,
        });
        logger.error("push_unexpected_remote_branch", {
          branches: lsRes.branches,
        });
        return {
          outcome: "unexpected_remote_branch",
          message,
        };
      }

      if (lsRes.status === "empty") {
        return commitAndPushSaves(localSnap, {
          isRemoteEmpty: true,
          acceptLocal,
        });
      }

      const fetchRes = git.fetchMain();
      if (!fetchRes.ok) {
        const outcome = isAuthOrRepoError(fetchRes.errorType)
          ? "auth_error"
          : "network_retry";
        const message = `拉取远端 ${config.branch} 失败 (${fetchRes.errorType}): ${fetchRes.stderr}`;
        patchState({
          status: outcome,
          lastMessage: message,
        });
        if (outcome === "auth_error") {
          logger.error("push_auth_error", {
            errorType: fetchRes.errorType,
            stderr: fetchRes.stderr,
          });
        } else {
          logger.warn("push_network_retry", {
            errorType: fetchRes.errorType,
            stderr: fetchRes.stderr,
          });
        }
        return { outcome, message };
      }

      const remoteHeadSha = fetchRes.remoteMainSha ?? git.getRemoteMainSha();
      if (!remoteHeadSha) {
        const message = `拉取远端 ${config.branch} 后未能解析有效提交 SHA`;
        patchState({
          status: "network_retry",
          lastMessage: message,
        });
        logger.warn("push_missing_remote_head", { branch: config.branch });
        return { outcome: "network_retry", message };
      }
      const remoteSummary = readRemoteSummary(remoteHeadSha);
      const curHeadSha = git.getHeadSha();
      const canFastForward =
        curHeadSha !== null &&
        (curHeadSha === remoteHeadSha || git.isAncestor(remoteHeadSha, curHeadSha));

      if (!canFastForward) {
        if (!acceptLocal) {
          const hasUnpushed = computeLocalHasUnpushed(curHeadSha, remoteHeadSha);
          if (curHeadSha !== null && !diff.hasDiff && !hasUnpushed) {
            const message = `远端已有更新 (${remoteSummary.sourceDevice})，本地无改动，可执行 pull 拉回`;
            patchState({
              status: "remote_ahead",
              lastMessage: message,
              conflictSuppression: null,
              remoteSummary,
            });
            logger.info("push_remote_ahead", {
              remoteHeadSha,
              sourceDevice: remoteSummary.sourceDevice,
            });
            return {
              outcome: "remote_ahead",
              message,
              remoteSummary,
            };
          }

          const message = `检测到远端已有新提交 (${remoteSummary.sourceDevice}) 且本地存在改动，拒绝覆盖，请执行 pull 或 push --accept-local`;
          patchState({
            status: "conflict_remote_ahead",
            lastMessage: message,
            conflictSuppression: {
              localSnapshotHash: localSnap.snapshotHash,
              remoteHeadSha,
            },
            remoteSummary,
          });
          logger.warn("push_conflict_remote_ahead", {
            remoteHeadSha,
            sourceDevice: remoteSummary.sourceDevice,
            localSnapshotHash: localSnap.snapshotHash,
          });
          return {
            outcome: "conflict_remote_ahead",
            message,
            remoteSummary,
          };
        }

        // 无强推解决冲突：先将本地分支切齐到 origin/main，再以当前 PC 存档创建新前向提交
        git.checkoutForceMainFromOrigin();
        return commitAndPushSaves(localSnap, {
          isRemoteEmpty: false,
          acceptLocal: true,
          unstableResetTarget: curHeadSha,
        });
      }

      const hasUnpushedNow = computeLocalHasUnpushed(curHeadSha, remoteHeadSha);
      if (
        !diff.hasDiff &&
        !hasUnpushedNow &&
        git.statusPorcelain() === "" &&
        repoMetadataReady()
      ) {
        if (state.status !== "synced" || state.conflictSuppression !== null) {
          patchState({
            status: "synced",
            lastCommitSha: curHeadSha,
            lastMessage: "本地存档与云端一致，无需推送",
            conflictSuppression: null,
            remoteSummary,
          });
        }
        return {
          outcome: "idle",
          commitSha: curHeadSha,
          message: "本地存档与云端一致，无需推送",
          remoteSummary,
        };
      }

      return commitAndPushSaves(localSnap, {
        isRemoteEmpty: false,
        acceptLocal,
      });
    });

    if (!lockedResult.locked) {
      logger.info("push_lock_busy", { fromWatcher });
      return {
        outcome: "lock_busy",
        message: "同步锁正被其他进程占用，本次推送已让步",
      };
    }

    return lockedResult.value;
  }

  /**
   * 执行 PC 手动安全拉回：进程拦截、白名单前置校验、覆盖前备份、SHA-256 校验、失败回滚与滚动清理。
   * @param {{ ignoreRunning?: boolean }} [options]
   */
  async function pull(options = {}) {
    const ignoreRunning = Boolean(options.ignoreRunning);

    if (!ignoreRunning) {
      const running = processCheckFn(config.gameProcesses);
      if (Array.isArray(running) && running.length > 0) {
        const message = `检测到游戏正在运行 (${running.join(", ")})，请先彻底退出游戏再拉取存档`;
        logger.warn("pull_blocked_game_running", { running });
        return {
          outcome: "blocked_game_running",
          message,
        };
      }
    }

    const lockedResult = await runLocked("pull", config.lockWaitTimeoutMs, async () => {
      const indexHealth = ensureIndexLockHealthy("pull");
      if (!indexHealth.ok) {
        return {
          outcome: "git_index_lock_busy",
          message: indexHealth.message,
        };
      }

      const lsRes = git.lsRemoteHeads();
      if (lsRes.status === "error") {
        const mapped = isAuthOrRepoError(lsRes.errorType)
          ? "auth_error"
          : "network_retry";
        const message = `拉取前探测远端失败 (${lsRes.errorType}): ${lsRes.stderr}`;
        patchState({
          status: mapped,
          lastMessage: message,
        });
        logger.error("pull_remote_error", {
          errorType: lsRes.errorType,
          stderr: lsRes.stderr,
        });
        return { outcome: "error", message };
      }

      if (lsRes.status === "empty") {
        const message = "远端仓库为空，没有可拉取的存档";
        logger.warn("pull_invalid_remote", { reason: "empty_remote" });
        return { outcome: "invalid_remote", message };
      }

      if (lsRes.status === "unexpected_branch") {
        const message = `远端缺少 ${config.branch} 分支，现有分支: ${lsRes.branches.join(", ")}`;
        patchState({
          status: "unexpected_remote_branch",
          lastMessage: message,
        });
        logger.error("pull_invalid_remote", {
          reason: "unexpected_branch",
          branches: lsRes.branches,
        });
        return { outcome: "invalid_remote", message };
      }

      const fetchRes = git.fetchMain();
      if (!fetchRes.ok) {
        const mapped = isAuthOrRepoError(fetchRes.errorType)
          ? "auth_error"
          : "network_retry";
        const message = `拉取远端 ${config.branch} 失败 (${fetchRes.errorType}): ${fetchRes.stderr}`;
        patchState({
          status: mapped,
          lastMessage: message,
        });
        logger.error("pull_fetch_error", {
          errorType: fetchRes.errorType,
          stderr: fetchRes.stderr,
        });
        return { outcome: "error", message };
      }

      const remoteHeadSha = fetchRes.remoteMainSha ?? git.getRemoteMainSha();
      if (!remoteHeadSha) {
        const message = `拉取远端 ${config.branch} 后未能解析有效提交 SHA`;
        patchState({
          status: "error",
          lastMessage: message,
        });
        logger.error("pull_missing_remote_head", { branch: config.branch });
        return { outcome: "error", message };
      }

      const remoteEntries = git.listRefTree(remoteRef, "saves");
      if (remoteEntries.length === 0) {
        const message = "远端 saves/ 目录为空或不存在，拒绝拉取";
        patchState({
          status: "error",
          lastMessage: message,
        });
        logger.error("pull_invalid_remote", { reason: "empty_saves" });
        return { outcome: "invalid_remote", message };
      }

      const invalidEntries = remoteEntries.filter((name) => !isValidSaveFileName(name));
      if (invalidEntries.length > 0) {
        const message = `远端 saves/ 包含非法或非 .sav 条目，拒绝拉取: ${invalidEntries.join(", ")}`;
        patchState({
          status: "error",
          lastMessage: message,
        });
        logger.error("pull_invalid_remote", {
          reason: "invalid_entries",
          invalidEntries,
        });
        return { outcome: "invalid_remote", message };
      }

      // 跨 Windows 与 Android 大小写不敏感存储，无条件按小写检查同名碰撞
      const caseInsensitiveKeys = new Set(
        remoteEntries.map(normalizeCaseInsensitiveKey),
      );
      if (caseInsensitiveKeys.size !== remoteEntries.length) {
        const message = "远端 saves/ 存在大小写碰撞的同名存档，拒绝拉取";
        patchState({
          status: "error",
          lastMessage: message,
        });
        logger.error("pull_invalid_remote", {
          reason: "case_collision",
          remoteEntries,
        });
        return { outcome: "invalid_remote", message };
      }
      const normalizedKeys = new Set(remoteEntries.map(normalizeFileKey));

      // 覆盖前备份当前 PC *.sav 并逐文件校验备份 SHA-256；与上次备份完全一致时复用旧目录
      let backupDir = null;
      let backupReused = false;
      try {
        const backupResult = backupDeps.createSaveBackup(
          config.pcSaveDir,
          config.pcBackupRoot,
          {
            deduplicate: true,
            pattern: PC_BACKUP_DIR_REGEX,
          },
        );
        backupDir = backupResult.backupDir;
        backupReused = Boolean(backupResult.reused);
      } catch (err) {
        const message = `覆盖前备份失败，未改动本地存档: ${err instanceof Error ? err.message : String(err)}`;
        patchState({
          status: "error",
          lastMessage: message,
        });
        logger.error("pull_backup_failed", { error: err });
        return { outcome: "error", message };
      }

      // 记录切齐前镜像仓基线，拉取回滚时同步还原，防止后台监听将回滚后的旧档误推覆盖远端
      const prevRepoHead = git.getHeadSha();

      // 切齐镜像仓到 origin/main，并读取签出文件的预期 SHA-256
      let expectedFiles;
      try {
        git.checkoutForceMainFromOrigin();
        expectedFiles = new Map();
        for (const name of remoteEntries) {
          const srcPath = path.join(repoSavesDir, name);
          const srcStat = fs.lstatSync(srcPath);
          if (!srcStat.isFile() || srcStat.isSymbolicLink()) {
            throw new Error(`签出后的远端存档不是普通文件: ${name}`);
          }
          expectedFiles.set(name, {
            size: srcStat.size,
            sha256: hashFileSha256(srcPath),
          });
        }
      } catch (err) {
        const checkoutReason = err instanceof Error ? err.message : String(err);
        const repoReset = restoreRepoBaseline(prevRepoHead);
        if (!repoReset.ok) {
          const resetReason =
            repoReset.error instanceof Error
              ? repoReset.error.message
              : String(repoReset.error);
          const currentPcSnap = snapshotSaveDir(config.pcSaveDir);
          const fatalMsg = `准备远端签出文件失败且还原镜像仓基线失败，已写入冲突保护阻断自动推送，请人工检查: ${checkoutReason}; 镜像仓还原失败: ${resetReason}`;
          patchState({
            status: "conflict_remote_ahead",
            lastMessage: fatalMsg,
            conflictSuppression: {
              localSnapshotHash: currentPcSnap.snapshotHash,
              remoteHeadSha,
            },
            remoteSummary: readRemoteSummary(remoteHeadSha),
          });
          logger.error("pull_checkout_repo_reset_failed", {
            backupDir,
            backupReused,
            prevRepoHead,
            remoteHeadSha,
            checkoutReason,
            resetReason,
          });
          return { outcome: "error", backupDir, backupReused, message: fatalMsg };
        }

        const message = `准备远端签出文件失败，未改动本地存档: ${checkoutReason}`;
        patchState({
          status: "error",
          lastMessage: message,
        });
        logger.error("pull_checkout_failed", { backupDir, backupReused, error: err });
        return { outcome: "error", backupDir, backupReused, message };
      }

      // 覆写 PC *.sav 并逐文件校验 SHA-256；任一异常立刻从本次备份完整回滚
      try {
        fs.mkdirSync(config.pcSaveDir, { recursive: true });
        const existingPcSaves = listSaveFiles(config.pcSaveDir);
        const existingByKey = new Map(
          existingPcSaves.map((item) => [normalizeFileKey(item), item]),
        );

        for (const name of remoteEntries) {
          const srcPath = path.join(repoSavesDir, name);
          const destPath = path.join(config.pcSaveDir, name);
          const existingSameKey = existingByKey.get(normalizeFileKey(name));

          if (existingSameKey && existingSameKey !== name) {
            fs.unlinkSync(path.join(config.pcSaveDir, existingSameKey));
          } else {
            try {
              const destStat = fs.lstatSync(destPath);
              if (destStat.isSymbolicLink()) {
                fs.unlinkSync(destPath);
              }
            } catch (err) {
              if (err?.code !== "ENOENT") {
                throw err;
              }
            }
          }

          fs.copyFileSync(srcPath, destPath);
        }

        // 移除不在远端快照中的旧 *.sav，绝不触碰 .ini / .dat
        const currentPcSaves = listSaveFiles(config.pcSaveDir);
        for (const name of currentPcSaves) {
          if (!normalizedKeys.has(normalizeFileKey(name))) {
            fs.unlinkSync(path.join(config.pcSaveDir, name));
          }
        }

        if (afterCopyHook !== undefined) {
          await afterCopyHook({
            backupDir,
            files: [...remoteEntries],
            pcSaveDir: config.pcSaveDir,
            repoSavesDir,
          });
        }

        // 逐文件终验：普通文件、体积和 SHA-256 全部匹配
        for (const name of remoteEntries) {
          const destPath = path.join(config.pcSaveDir, name);
          const expected = expectedFiles.get(name);
          const destStat = fs.lstatSync(destPath);
          if (!destStat.isFile() || destStat.isSymbolicLink()) {
            throw new Error(`目标存档不是普通文件: ${name}`);
          }
          const actualHash = hashFileSha256(destPath);
          if (destStat.size !== expected.size || actualHash !== expected.sha256) {
            throw new Error(`拉取后文件 SHA-256 校验失败: ${name}`);
          }
        }
      } catch (applyErr) {
        const applyReason =
          applyErr instanceof Error ? applyErr.message : String(applyErr);
        try {
          backupDeps.restoreFromBackup(backupDir, config.pcSaveDir);
        } catch (restoreErr) {
          const restoreReason =
            restoreErr instanceof Error ? restoreErr.message : String(restoreErr);
          const currentPcSnap = snapshotSaveDir(config.pcSaveDir);
          const fatalMsg = `拉取失败且自动回滚失败，请手工从备份恢复 (${backupDir ?? "无备份"}): ${applyReason}; 回滚错误: ${restoreReason}`;
          patchState({
            status: "conflict_remote_ahead",
            lastMessage: fatalMsg,
            conflictSuppression: {
              localSnapshotHash: currentPcSnap.snapshotHash,
              remoteHeadSha,
            },
            remoteSummary: readRemoteSummary(remoteHeadSha),
          });
          logger.error("pull_rollback_failed", {
            backupDir,
            backupReused,
            applyReason,
            restoreReason,
          });
          return {
            outcome: "error",
            backupDir,
            backupReused,
            files: [...remoteEntries],
            commitSha: remoteHeadSha,
            message: fatalMsg,
          };
        }

        // 同步还原镜像仓到拉取前基线；若还原失败则写入冲突阻断保护并返回 error，严禁吞错
        const repoReset = restoreRepoBaseline(prevRepoHead);
        if (!repoReset.ok) {
          const repoResetReason =
            repoReset.error instanceof Error
              ? repoReset.error.message
              : String(repoReset.error);
          const restoredPcSnap = snapshotSaveDir(config.pcSaveDir);
          const fatalMsg = `拉取校验失败已还原本地存档，但还原镜像仓基线失败，已写入冲突保护阻断自动推送，请人工检查并重新 pull: ${applyReason}; 镜像仓还原失败: ${repoResetReason}`;
          patchState({
            status: "conflict_remote_ahead",
            lastMessage: fatalMsg,
            conflictSuppression: {
              localSnapshotHash: restoredPcSnap.snapshotHash,
              remoteHeadSha,
            },
            remoteSummary: readRemoteSummary(remoteHeadSha),
          });
          logger.error("pull_rollback_repo_reset_failed", {
            backupDir,
            backupReused,
            prevRepoHead,
            remoteHeadSha,
            applyReason,
            repoResetReason,
          });
          return {
            outcome: "error",
            backupDir,
            backupReused,
            files: [...remoteEntries],
            commitSha: remoteHeadSha,
            message: fatalMsg,
          };
        }

        // 回滚成功后跳过 pruneOldBackups，完整保留本次备份
        const rolledBackMsg = `拉取写入或校验失败，已从备份自动回滚: ${applyReason}`;
        patchState({
          status: "error",
          lastMessage: rolledBackMsg,
        });
        logger.error("pull_rolled_back", {
          backupDir,
          backupReused,
          commitSha: remoteHeadSha,
          reason: applyReason,
        });
        return {
          outcome: "rolled_back",
          backupDir,
          backupReused,
          files: [...remoteEntries],
          commitSha: remoteHeadSha,
          message: rolledBackMsg,
        };
      }

      // 仅在全部文件校验通过后执行受管旧备份滚动清理
      let prunedCount = 0;
      try {
        const pruneRes = backupDeps.pruneOldBackups(config.pcBackupRoot, {
          keepBackups: config.keepBackups,
          pattern: PC_BACKUP_DIR_REGEX,
        });
        prunedCount = pruneRes?.deleted?.length ?? 0;
      } catch (err) {
        logger.warn("pull_prune_backups_failed", {
          error: err instanceof Error ? err.message : String(err),
        });
      }

      const remoteSummary = readRemoteSummary(remoteHeadSha);
      const message = `拉取成功 (${remoteHeadSha.slice(0, 7)})`;
      patchState({
        status: "synced",
        lastCommitSha: remoteHeadSha,
        lastMessage: message,
        conflictSuppression: null,
        remoteSummary,
      });
      logger.info("pull_synced", {
        commitSha: remoteHeadSha,
        backupDir,
        backupReused,
        files: remoteEntries,
        prunedCount,
      });

      return {
        outcome: "synced",
        backupDir,
        backupReused,
        files: [...remoteEntries],
        commitSha: remoteHeadSha,
        message,
      };
    });

    if (!lockedResult.locked) {
      logger.info("pull_lock_busy");
      return {
        outcome: "lock_busy",
        message: "获取同步锁超时，另一个同步操作正在运行",
      };
    }

    return lockedResult.value;
  }

  return {
    init,
    verify,
    status,
    push,
    pull,
  };
}
