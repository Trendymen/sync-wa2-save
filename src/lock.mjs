import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const DEFAULT_LOCK_WAIT_TIMEOUT_MS = 15000;
const DEFAULT_LOCK_STALE_TIMEOUT_MS = 120000;
const DEFAULT_POLL_INTERVAL_MS = 100;
const MAX_STALE_RECLAIM_ATTEMPTS = 3;
const MAX_ENOENT_RACE_RETRIES = 5;
const LOCK_READ_BUSY_CODES = new Set(["EBUSY", "EACCES", "EPERM"]);

/** 跨进程锁正被其他进程持有且等待超时时抛出的错误。 */
export class LockBusyError extends Error {
  constructor(message = "同步锁正被其他进程持有", details = undefined) {
    super(message);
    this.name = "LockBusyError";
    this.code = "LOCK_BUSY";
    if (details !== undefined) {
      this.details = details;
    }
  }
}

// 获取当前进程所属用户名，读取失败时回退到环境变量
function getCurrentAccount() {
  try {
    return os.userInfo().username;
  } catch {
    return process.env.USERNAME || process.env.USER || "unknown";
  }
}

// 延时等待指定毫秒
function delay(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

// 解析 JSON 锁元数据，解析失败或非对象时返回 null
function parseLockMetadata(raw) {
  try {
    const parsed = JSON.parse(raw);
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed;
    }
  } catch {
    // 损坏或半写入的锁内容交由调用方按陈旧超时规则处理
  }
  return null;
}

/**
 * 探测指定 PID 对应的进程是否存活。
 * 无异常或抛出 EPERM（跨账户无权限）均判为 alive，仅 ESRCH 或无效 PID 判为 dead。
 * @param {number} pid
 * @param {typeof process.kill} [killFn]
 * @returns {"alive" | "dead"}
 */
export function defaultPidProbe(pid, killFn = process.kill) {
  if (typeof killFn !== "function") {
    throw new TypeError("killFn 必须为函数");
  }
  if (!Number.isInteger(pid) || pid <= 0) {
    return "dead";
  }
  try {
    killFn(pid, 0);
    return "alive";
  } catch (err) {
    if (err?.code === "ESRCH") {
      return "dead";
    }
    if (err?.code === "EPERM") {
      return "alive";
    }
    return "alive";
  }
}

// 使用 wx 标志独占创建锁文件并写入元数据（要求父目录已提前创建）
function tryCreateLockFile(lockFile, content) {
  const fd = fs.openSync(lockFile, "wx");
  try {
    fs.writeFileSync(fd, content, "utf8");
  } catch (err) {
    try {
      fs.closeSync(fd);
    } catch {
      // 忽略关闭错误，保留原始写入错误
    }
    try {
      fs.unlinkSync(lockFile);
    } catch {
      // 忽略清理失败
    }
    throw err;
  }
  fs.closeSync(fd);
}

// 读取现有锁文件的状态和原始内容，区分文件消失、瞬态或跨账户占用与其他错误
function defaultReadExistingLock(lockFile) {
  try {
    const stat = fs.statSync(lockFile);
    const raw = fs.readFileSync(lockFile, "utf8");
    return { status: "ok", stat, raw };
  } catch (err) {
    if (err?.code === "ENOENT") {
      return { status: "missing" };
    }
    if (err && typeof err.code === "string" && LOCK_READ_BUSY_CODES.has(err.code)) {
      return { status: "busy", error: err };
    }
    throw err;
  }
}

// 按锁实例 token 安全释放锁文件，仅在确认删除、文件已不存在或归属已变更后置位 released
function createSafeRelease(lockFile, token) {
  let released = false;
  return function release() {
    if (released) {
      return;
    }

    let raw;
    try {
      raw = fs.readFileSync(lockFile, "utf8");
    } catch (err) {
      if (err?.code === "ENOENT") {
        released = true;
        return;
      }
      throw err;
    }

    const parsed = parseLockMetadata(raw);
    if (parsed?.token !== token) {
      released = true;
      return;
    }

    try {
      fs.unlinkSync(lockFile);
      released = true;
    } catch (err) {
      if (err?.code === "ENOENT") {
        released = true;
        return;
      }
      throw err;
    }
  };
}

// 独占获取回收专用锁（${lockFile}.reclaim），并在其自身超时陈旧时清理后重试一次
function tryAcquireReclaimLock(reclaimFile, reclaimStaleTimeoutMs, pidProbe) {
  const reclaimToken = crypto.randomUUID();
  const reclaimContent = JSON.stringify({
    pid: process.pid,
    startedAt: new Date().toISOString(),
    token: reclaimToken,
  });

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      tryCreateLockFile(reclaimFile, reclaimContent);
      return createSafeRelease(reclaimFile, reclaimToken);
    } catch (err) {
      if (err?.code !== "EEXIST") {
        return null;
      }
    }

    if (attempt > 0) {
      return null;
    }

    // 仅当回收锁自身已失效（持有进程退出或超期）时才清理它
    const existingReclaim = defaultReadExistingLock(reclaimFile);
    if (existingReclaim.status === "missing") {
      continue;
    }
    if (existingReclaim.status !== "ok") {
      return null;
    }

    const meta = parseLockMetadata(existingReclaim.raw);
    const hasValidPid =
      meta !== null && Number.isInteger(meta.pid) && meta.pid > 0;
    const isReclaimDead = hasValidPid && pidProbe(meta.pid) === "dead";
    const isReclaimExpired =
      Date.now() - existingReclaim.stat.mtimeMs > reclaimStaleTimeoutMs;

    if (!isReclaimDead && !isReclaimExpired) {
      return null;
    }

    try {
      const checkStat = fs.statSync(reclaimFile);
      const checkRaw = fs.readFileSync(reclaimFile, "utf8");
      if (
        checkStat.mtimeMs === existingReclaim.stat.mtimeMs &&
        checkRaw === existingReclaim.raw
      ) {
        fs.unlinkSync(reclaimFile);
      }
    } catch (err) {
      if (err?.code !== "ENOENT") {
        return null;
      }
    }
  }

  return null;
}

// 通过独立 .reclaim 锁串行化陈旧主锁回收，在回收锁保护下核对 mtime 与内容一致后再删除主锁
function reclaimObservedLock(
  lockFile,
  expectedRaw,
  expectedMtimeMs,
  reclaimStaleTimeoutMs,
  pidProbe,
) {
  const reclaimFile = `${lockFile}.reclaim`;
  const releaseReclaim = tryAcquireReclaimLock(
    reclaimFile,
    reclaimStaleTimeoutMs,
    pidProbe,
  );
  if (releaseReclaim === null) {
    return "busy";
  }

  try {
    const current = defaultReadExistingLock(lockFile);
    if (current.status === "missing") {
      return "removed";
    }
    if (current.status === "busy") {
      return "busy";
    }
    if (current.stat.mtimeMs !== expectedMtimeMs || current.raw !== expectedRaw) {
      return "changed";
    }
    try {
      fs.unlinkSync(lockFile);
      return "removed";
    } catch (err) {
      if (err?.code === "ENOENT") {
        return "removed";
      }
      return "failed";
    }
  } finally {
    try {
      releaseReclaim();
    } catch {
      // 忽略回收锁释放过程中的瞬态错误，保留主锁回收结果
    }
  }
}

/**
 * 获取跨进程文件互斥锁。
 * 遇到存活进程持锁绝不回收；遇到已退出进程或超时损坏锁时经独立回收锁串行清理并重试。
 * @param {string} lockFile
 * @param {{ command?: string, lockWaitTimeoutMs?: number, lockStaleTimeoutMs?: number, pollIntervalMs?: number, pidProbe?: (pid: number) => "alive" | "dead", onStaleReclaim?: (info: Record<string, unknown>) => void, readLockFile?: (lockFile: string) => { stat: fs.Stats, raw: string } | null }} [options]
 * @returns {Promise<{ lockFile: string, release: () => void }>}
 */
export async function acquireLock(lockFile, options = {}) {
  if (typeof lockFile !== "string" || lockFile.trim().length === 0) {
    throw new Error("lockFile 必须为非空字符串");
  }

  const {
    command = "sync",
    lockWaitTimeoutMs = DEFAULT_LOCK_WAIT_TIMEOUT_MS,
    lockStaleTimeoutMs = DEFAULT_LOCK_STALE_TIMEOUT_MS,
    pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
    pidProbe = defaultPidProbe,
    onStaleReclaim,
    readLockFile,
  } = options;

  if (!Number.isFinite(lockWaitTimeoutMs) || lockWaitTimeoutMs < 0) {
    throw new Error("lockWaitTimeoutMs 必须为大于等于 0 的有限数值");
  }
  if (!Number.isFinite(lockStaleTimeoutMs) || lockStaleTimeoutMs <= 0) {
    throw new Error("lockStaleTimeoutMs 必须为大于 0 的有限数值");
  }
  if (!Number.isFinite(pollIntervalMs) || pollIntervalMs <= 0) {
    throw new Error("pollIntervalMs 必须为大于 0 的有限数值");
  }
  if (typeof pidProbe !== "function") {
    throw new TypeError("pidProbe 必须为函数");
  }
  if (onStaleReclaim !== undefined && typeof onStaleReclaim !== "function") {
    throw new TypeError("onStaleReclaim 必须为函数");
  }
  if (readLockFile !== undefined && typeof readLockFile !== "function") {
    throw new TypeError("readLockFile 必须为函数");
  }

  // 在进入 EEXIST 判锁循环前提前确保父目录存在，避免目录创建错误被误判为锁占用
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });

  const token = crypto.randomUUID();
  const payload = {
    pid: process.pid,
    startedAt: new Date().toISOString(),
    command,
    account: getCurrentAccount(),
    token,
  };
  const content = JSON.stringify(payload, null, 2);
  const deadline = Date.now() + lockWaitTimeoutMs;

  let staleReclaims = 0;
  let raceRetries = 0;

  // 统一读取现有锁，并将瞬态或跨账户读取错误映射为 busy 状态
  function inspectExistingLock() {
    if (readLockFile === undefined) {
      return defaultReadExistingLock(lockFile);
    }
    try {
      const result = readLockFile(lockFile);
      if (result === null) {
        return { status: "missing" };
      }
      return { status: "ok", stat: result.stat, raw: result.raw };
    } catch (err) {
      if (err?.code === "ENOENT") {
        return { status: "missing" };
      }
      if (err && typeof err.code === "string" && LOCK_READ_BUSY_CODES.has(err.code)) {
        return { status: "busy", error: err };
      }
      throw err;
    }
  }

  while (true) {
    try {
      tryCreateLockFile(lockFile, content);
      return {
        lockFile,
        release: createSafeRelease(lockFile, token),
      };
    } catch (err) {
      if (err?.code !== "EEXIST") {
        throw err;
      }
    }

    const existing = inspectExistingLock();
    if (existing.status === "missing") {
      raceRetries += 1;
      if (raceRetries <= MAX_ENOENT_RACE_RETRIES) {
        continue;
      }
      if (lockWaitTimeoutMs === 0 || Date.now() >= deadline) {
        throw new LockBusyError(`无法获取锁文件: ${lockFile}`);
      }
      await delay(Math.min(pollIntervalMs, Math.max(1, deadline - Date.now())));
      continue;
    }

    if (existing.status === "busy") {
      const remainingMs = deadline - Date.now();
      if (lockWaitTimeoutMs === 0 || remainingMs <= 0) {
        throw new LockBusyError(`锁文件正被其他进程或跨账户占用: ${lockFile}`, {
          code: existing.error?.code,
        });
      }
      await delay(Math.min(pollIntervalMs, remainingMs));
      continue;
    }

    const meta = parseLockMetadata(existing.raw);
    const hasValidPid =
      meta !== null && Number.isInteger(meta.pid) && meta.pid > 0;

    if (hasValidPid) {
      const state = pidProbe(meta.pid);
      if (state === "dead") {
        if (staleReclaims < MAX_STALE_RECLAIM_ATTEMPTS) {
          const outcome = reclaimObservedLock(
            lockFile,
            existing.raw,
            existing.stat.mtimeMs,
            lockStaleTimeoutMs,
            pidProbe,
          );
          if (outcome === "removed") {
            staleReclaims += 1;
            onStaleReclaim?.({
              reason: "dead_pid",
              lockFile,
              pid: meta.pid,
              command: meta.command,
              account: meta.account,
              startedAt: meta.startedAt,
            });
            continue;
          }
          if (outcome === "changed") {
            raceRetries += 1;
            if (raceRetries <= MAX_ENOENT_RACE_RETRIES) {
              continue;
            }
          }
        }
        const remainingMs = deadline - Date.now();
        if (lockWaitTimeoutMs === 0 || remainingMs <= 0) {
          throw new LockBusyError(`无法回收已退出进程的锁文件: ${lockFile}`, meta);
        }
        await delay(Math.min(pollIntervalMs, remainingMs));
        continue;
      }
    } else {
      const ageMs = Date.now() - existing.stat.mtimeMs;
      if (ageMs > lockStaleTimeoutMs) {
        if (staleReclaims < MAX_STALE_RECLAIM_ATTEMPTS) {
          const outcome = reclaimObservedLock(
            lockFile,
            existing.raw,
            existing.stat.mtimeMs,
            lockStaleTimeoutMs,
            pidProbe,
          );
          if (outcome === "removed") {
            staleReclaims += 1;
            onStaleReclaim?.({
              reason: "corrupted_stale",
              lockFile,
              ageMs,
              mtimeMs: existing.stat.mtimeMs,
            });
            continue;
          }
          if (outcome === "changed") {
            raceRetries += 1;
            if (raceRetries <= MAX_ENOENT_RACE_RETRIES) {
              continue;
            }
          }
        }
        const remainingMs = deadline - Date.now();
        if (lockWaitTimeoutMs === 0 || remainingMs <= 0) {
          throw new LockBusyError(`无法回收超时的损坏锁文件: ${lockFile}`);
        }
        await delay(Math.min(pollIntervalMs, remainingMs));
        continue;
      }
    }

    const remainingMs = deadline - Date.now();
    if (lockWaitTimeoutMs === 0 || remainingMs <= 0) {
      throw new LockBusyError(`获取锁超时，锁正被占用: ${lockFile}`, meta ?? undefined);
    }

    await delay(Math.min(pollIntervalMs, remainingMs));
  }
}

/**
 * 在互斥锁保护下执行异步回调，无论成功或抛错均自动释放锁。
 * @template T
 * @param {string} lockFile
 * @param {Parameters<typeof acquireLock>[1]} options
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 */
export async function withLock(lockFile, options, fn) {
  if (typeof fn !== "function") {
    throw new TypeError("fn 必须为函数");
  }
  const handle = await acquireLock(lockFile, options);
  try {
    return await fn();
  } finally {
    handle.release();
  }
}
