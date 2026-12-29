import { snapshotSaveDir } from "./save-filter.mjs";

const DEFAULT_STABILITY_CHECKS = 2;
const DEFAULT_STABILITY_INTERVAL_MS = 800;
const DEFAULT_STABILITY_MAX_RETRIES = 5;
const TRANSIENT_ERROR_CODES = new Set(["EBUSY", "EACCES", "ENOENT"]);

// 默认延时等待函数
function defaultSleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

// 校验两份目录快照的文件列表、大小、mtimeMs 与 SHA-256 是否全部一致
function areSnapshotsEqual(a, b) {
  if (
    a.exists !== b.exists ||
    a.count !== b.count ||
    a.snapshotHash !== b.snapshotHash
  ) {
    return false;
  }

  const keysA = Object.keys(a.files);
  const keysB = Object.keys(b.files);
  if (keysA.length !== keysB.length) {
    return false;
  }

  for (const name of keysA) {
    if (!Object.hasOwn(b.files, name)) {
      return false;
    }
    const metaA = a.files[name];
    const metaB = b.files[name];
    if (
      !metaA ||
      !metaB ||
      metaA.size !== metaB.size ||
      metaA.mtimeMs !== metaB.mtimeMs ||
      metaA.sha256 !== metaB.sha256
    ) {
      return false;
    }
  }
  return true;
}

// 判断错误码是否属于读取中可重试的短暂文件占用或变更错误
function isTransientReadError(err) {
  return Boolean(err && typeof err.code === "string" && TRANSIENT_ERROR_CODES.has(err.code));
}

/**
 * 连续读取目录快照，确认存档文件停止写入后再放行。
 * 目录不存在或无 .sav 文件时返回 empty_source_guard；读取遇到短暂占用错误时按次数重试。
 * @param {string} dir
 * @param {{ stabilityChecks?: number, stabilityIntervalMs?: number, stabilityMaxRetries?: number, sleep?: (ms: number) => Promise<void>, snapshotFn?: typeof snapshotSaveDir }} [options]
 * @returns {Promise<{ ok: boolean, reason: "ok" | "empty_source_guard" | "unstable_after_retries" | "read_error", snapshot: ReturnType<typeof snapshotSaveDir> | null, attempts: number, error?: Error }>}
 */
export async function readStableSnapshot(dir, options = {}) {
  const {
    stabilityChecks = DEFAULT_STABILITY_CHECKS,
    stabilityIntervalMs = DEFAULT_STABILITY_INTERVAL_MS,
    stabilityMaxRetries = DEFAULT_STABILITY_MAX_RETRIES,
    sleep = defaultSleep,
    snapshotFn = snapshotSaveDir,
  } = options;

  if (!Number.isInteger(stabilityChecks) || stabilityChecks < 1) {
    throw new Error("stabilityChecks 必须为大于等于 1 的整数");
  }
  if (!Number.isFinite(stabilityIntervalMs) || stabilityIntervalMs < 0) {
    throw new Error("stabilityIntervalMs 必须为大于等于 0 的有限数值");
  }
  if (!Number.isInteger(stabilityMaxRetries) || stabilityMaxRetries < 1) {
    throw new Error("stabilityMaxRetries 必须为大于等于 1 的整数");
  }
  if (typeof sleep !== "function") {
    throw new TypeError("sleep 必须为函数");
  }
  if (typeof snapshotFn !== "function") {
    throw new TypeError("snapshotFn 必须为函数");
  }

  let sawNonEmpty = false;
  let carriedSnapshot = null;
  let lastSnapshot = null;
  let lastError = null;
  let lastFailureReason = "unstable_after_retries";

  for (let attempt = 1; attempt <= stabilityMaxRetries; attempt += 1) {
    let baseline;
    if (carriedSnapshot !== null) {
      baseline = carriedSnapshot;
      carriedSnapshot = null;
    } else {
      try {
        baseline = snapshotFn(dir);
      } catch (err) {
        if (!isTransientReadError(err)) {
          return {
            ok: false,
            reason: "read_error",
            snapshot: null,
            attempts: attempt,
            error: err,
          };
        }
        lastError = err;
        lastFailureReason = "read_error";
        if (attempt < stabilityMaxRetries) {
          await sleep(stabilityIntervalMs);
        }
        continue;
      }
    }

    if (!baseline.exists || baseline.count === 0) {
      if (!sawNonEmpty) {
        return {
          ok: false,
          reason: "empty_source_guard",
          snapshot: baseline,
          attempts: attempt,
        };
      }
      lastSnapshot = baseline;
      lastError = null;
      lastFailureReason = "empty_source_guard";
      if (attempt < stabilityMaxRetries) {
        await sleep(stabilityIntervalMs);
      }
      continue;
    }

    sawNonEmpty = true;

    if (stabilityChecks === 1) {
      return {
        ok: true,
        reason: "ok",
        snapshot: baseline,
        attempts: attempt,
      };
    }

    let stable = true;
    for (let check = 1; check < stabilityChecks; check += 1) {
      await sleep(stabilityIntervalMs);

      let next;
      try {
        next = snapshotFn(dir);
      } catch (err) {
        if (!isTransientReadError(err)) {
          return {
            ok: false,
            reason: "read_error",
            snapshot: null,
            attempts: attempt,
            error: err,
          };
        }
        lastError = err;
        lastFailureReason = "read_error";
        carriedSnapshot = null;
        stable = false;
        if (attempt < stabilityMaxRetries) {
          await sleep(stabilityIntervalMs);
        }
        break;
      }

      if (!next.exists || next.count === 0) {
        lastSnapshot = next;
        lastError = null;
        lastFailureReason = "empty_source_guard";
        carriedSnapshot = null;
        stable = false;
        if (attempt < stabilityMaxRetries) {
          await sleep(stabilityIntervalMs);
        }
        break;
      }

      if (!areSnapshotsEqual(baseline, next)) {
        lastSnapshot = next;
        lastError = null;
        lastFailureReason = "unstable_after_retries";
        carriedSnapshot = next;
        stable = false;
        break;
      }

      baseline = next;
    }

    if (stable) {
      return {
        ok: true,
        reason: "ok",
        snapshot: baseline,
        attempts: attempt,
      };
    }
  }

  if (lastFailureReason === "read_error") {
    return {
      ok: false,
      reason: "read_error",
      snapshot: null,
      attempts: stabilityMaxRetries,
      error: lastError,
    };
  }

  if (lastFailureReason === "empty_source_guard") {
    return {
      ok: false,
      reason: "empty_source_guard",
      snapshot: lastSnapshot,
      attempts: stabilityMaxRetries,
    };
  }

  return {
    ok: false,
    reason: "unstable_after_retries",
    snapshot: lastSnapshot,
    attempts: stabilityMaxRetries,
  };
}
