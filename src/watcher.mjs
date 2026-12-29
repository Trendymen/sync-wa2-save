import fs from "node:fs";
import path from "node:path";

import { validateConfig } from "./config.mjs";
import { createLogger } from "./logger.mjs";
import { isValidSaveFileName } from "./save-filter.mjs";
import { createSyncEngine } from "./sync-engine.mjs";

const DEFAULT_REWATCH_INTERVAL_MS = 5000;
const SAFE_ZERO_RETRY_FALLBACK_MS = 1000;

// 解析定时器依赖，缺省回退到全局定时器
function resolveTimers(dep) {
  return {
    setTimeout:
      dep?.setTimeout ?? ((fn, ms) => globalThis.setTimeout(fn, ms)),
    clearTimeout:
      dep?.clearTimeout ?? ((id) => globalThis.clearTimeout(id)),
    setInterval:
      dep?.setInterval ?? ((fn, ms) => globalThis.setInterval(fn, ms)),
    clearInterval:
      dep?.clearInterval ?? ((id) => globalThis.clearInterval(id)),
  };
}

// 注册默认进程 SIGINT 与 SIGTERM 处理器，返回取消注册函数
function defaultRegisterSignals(handler) {
  const invoke = (signal) => {
    Promise.resolve()
      .then(() => handler(signal))
      .catch(() => {
        // 防止进程信号回调产生未处理的 Promise 拒绝
      });
  };
  const onSigInt = () => {
    invoke("SIGINT");
  };
  const onSigTerm = () => {
    invoke("SIGTERM");
  };
  process.on("SIGINT", onSigInt);
  process.on("SIGTERM", onSigTerm);
  return () => {
    process.off("SIGINT", onSigInt);
    process.off("SIGTERM", onSigTerm);
  };
}

// 计算网络退避有效下限与上限，阻止 0 毫秒配置造成紧循环
function resolveRetryBounds(baseMs, maxMs) {
  const effectiveBaseMs =
    baseMs > 0
      ? baseMs
      : maxMs > 0
        ? Math.min(maxMs, SAFE_ZERO_RETRY_FALLBACK_MS)
        : SAFE_ZERO_RETRY_FALLBACK_MS;
  const effectiveMaxMs = Math.max(effectiveBaseMs, maxMs);
  return { effectiveBaseMs, effectiveMaxMs };
}

// 将 fs.watch 回调中的文件名参数转为字符串，缺失时返回 null
function normalizeWatchFilename(filename) {
  if (filename === null || filename === undefined) {
    return null;
  }
  if (Buffer.isBuffer(filename)) {
    return filename.toString("utf8");
  }
  return String(filename);
}

/**
 * 创建后台存档监听守护进程实例。
 * 负责启动自检、白名单防抖、串行推送、指数退避与定时巡检。
 * @param {Record<string, unknown>} rawConfig
 * @param {{ engine?: ReturnType<typeof createSyncEngine>, logger?: ReturnType<typeof createLogger>, watchFn?: typeof fs.watch, timers?: { setTimeout?: typeof setTimeout, clearTimeout?: typeof clearTimeout, setInterval?: typeof setInterval, clearInterval?: typeof clearInterval }, registerSignals?: (handler: (signal: string) => void) => (() => void) | void, rewatchIntervalMs?: number }} [deps]
 * @returns {{ start(): Promise<void>, stop(signal?: string): Promise<void>, triggerNow(reason?: string): void }}
 */
export function createWatcher(rawConfig, deps = {}) {
  const config = validateConfig(rawConfig);
  const logger =
    deps.logger ??
    createLogger({
      logFile: path.join(config.logDir, "daemon.log"),
    });
  const engine = deps.engine ?? createSyncEngine(config, { logger });
  const watchFn = deps.watchFn ?? fs.watch;
  const timers = resolveTimers(deps.timers);
  const registerSignalsFn = deps.registerSignals ?? defaultRegisterSignals;
  const rewatchIntervalMs =
    Number.isInteger(deps.rewatchIntervalMs) && deps.rewatchIntervalMs > 0
      ? deps.rewatchIntervalMs
      : DEFAULT_REWATCH_INTERVAL_MS;
  const { effectiveBaseMs, effectiveMaxMs } = resolveRetryBounds(
    config.networkRetryBaseMs,
    config.networkRetryMaxMs,
  );

  let started = false;
  let stopped = false;
  let startupPromise = null;
  let stopPromise = null;

  let fsWatcher = null;
  let unregisterSignals = null;
  let debounceTimer = null;
  let fallbackTimer = null;
  let retryTimer = null;
  let rewatchTimer = null;

  let running = false;
  let inFlightPromise = null;
  let pendingTrigger = false;
  let pendingReason = null;
  let currentRetryDelayMs = 0;

  // 安全写入日志，捕获同步写盘异常避免打断守护循环或停机流程
  function safeLog(level, event, data) {
    try {
      logger?.[level]?.(event, data);
    } catch {
      // 日志写入失败时静默降级，保证主循环与停机不受阻断
    }
  }

  // 清理全部已挂起的定时器
  function clearAllTimers() {
    if (debounceTimer !== null) {
      const id = debounceTimer;
      debounceTimer = null;
      try {
        timers.clearTimeout(id);
      } catch (err) {
        safeLog("warn", "watcher_clear_timer_failed", { timer: "debounce", error: err });
      }
    }
    if (fallbackTimer !== null) {
      const id = fallbackTimer;
      fallbackTimer = null;
      try {
        timers.clearInterval(id);
      } catch (err) {
        safeLog("warn", "watcher_clear_timer_failed", { timer: "fallback", error: err });
      }
    }
    if (retryTimer !== null) {
      const id = retryTimer;
      retryTimer = null;
      try {
        timers.clearTimeout(id);
      } catch (err) {
        safeLog("warn", "watcher_clear_timer_failed", { timer: "retry", error: err });
      }
    }
    if (rewatchTimer !== null) {
      const id = rewatchTimer;
      rewatchTimer = null;
      try {
        timers.clearTimeout(id);
      } catch (err) {
        safeLog("warn", "watcher_clear_timer_failed", { timer: "rewatch", error: err });
      }
    }
  }

  // 安全关闭当前 fs.watch 句柄
  function closeFsWatcher() {
    if (fsWatcher === null) {
      return;
    }
    const handle = fsWatcher;
    fsWatcher = null;
    try {
      handle.close?.();
    } catch (err) {
      safeLog("warn", "watcher_fs_close_failed", { error: err });
    }
  }

  // 取消信号监听注册
  function unregisterSignalHandlers() {
    if (typeof unregisterSignals !== "function") {
      unregisterSignals = null;
      return;
    }
    const fn = unregisterSignals;
    unregisterSignals = null;
    try {
      fn();
    } catch (err) {
      safeLog("warn", "watcher_signal_unregister_failed", { error: err });
    }
  }

  // 清除待触发的网络退避重试定时器
  function clearRetryTimer() {
    if (retryTimer !== null) {
      const id = retryTimer;
      retryTimer = null;
      try {
        timers.clearTimeout(id);
      } catch (err) {
        safeLog("warn", "watcher_clear_timer_failed", { timer: "retry", error: err });
      }
    }
  }

  // 调度下一次网络异常指数退避重试
  function scheduleNetworkRetry(reason) {
    if (stopped) {
      return;
    }
    clearRetryTimer();
    const delayMs =
      currentRetryDelayMs === 0
        ? effectiveBaseMs
        : Math.min(currentRetryDelayMs * 2, effectiveMaxMs);
    currentRetryDelayMs = delayMs;
    safeLog("warn", "watcher_network_retry_scheduled", { reason, delayMs });
    retryTimer = timers.setTimeout(() => {
      retryTimer = null;
      triggerSyncDetached("network_retry");
    }, delayMs);
  }

  // 执行单次引擎推送并根据结果维护退避状态
  async function executeOnePush(reason) {
    try {
      clearRetryTimer();
      const result = await engine.push({ fromWatcher: true });

      if (stopped) {
        return;
      }

      const outcome = result?.outcome;
      if (outcome === "network_retry") {
        scheduleNetworkRetry(reason);
        return;
      }

      if (
        outcome === "synced" ||
        outcome === "idle" ||
        outcome === "conflict_suppressed" ||
        outcome === "conflict_remote_ahead" ||
        outcome === "remote_ahead" ||
        outcome === "auth_error" ||
        outcome === "unexpected_remote_branch" ||
        outcome === "empty_source_guard" ||
        outcome === "git_index_lock_busy"
      ) {
        currentRetryDelayMs = 0;
      }
    } catch (err) {
      safeLog("error", "watcher_push_error", { reason, error: err });
    }
  }

  // 串行执行同步请求，把进行中到来的多次事件合并为结束后补跑一次
  async function drainSyncLoop(initialReason) {
    let currentReason = initialReason;
    try {
      while (!stopped) {
        pendingTrigger = false;
        pendingReason = null;
        await executeOnePush(currentReason);
        if (stopped || !pendingTrigger) {
          break;
        }
        currentReason = pendingReason ?? "coalesced";
      }
    } finally {
      running = false;
      inFlightPromise = null;
    }
  }

  // 请求一次串行推送，若已有推送进行中则记为结束后补跑一次
  function requestSync(reason) {
    if (stopped) {
      return null;
    }
    if (running) {
      pendingTrigger = true;
      pendingReason = reason;
      return inFlightPromise;
    }
    running = true;
    inFlightPromise = drainSyncLoop(reason);
    return inFlightPromise;
  }

  // 后台触发同步并附加异常兜底，防止产生未处理的 Promise 拒绝
  function triggerSyncDetached(reason) {
    let job;
    try {
      job = requestSync(reason);
    } catch (err) {
      safeLog("error", "watcher_trigger_error", { reason, error: err });
      return;
    }
    if (job && typeof job.catch === "function") {
      job.catch((err) => {
        safeLog("error", "watcher_sync_unhandled_error", { reason, error: err });
      });
    }
  }

  // 重置防抖定时器，窗口期满后触发串行推送
  function scheduleDebounce(reason) {
    if (stopped) {
      return;
    }
    if (debounceTimer !== null) {
      timers.clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    debounceTimer = timers.setTimeout(() => {
      debounceTimer = null;
      triggerSyncDetached(reason);
    }, config.debounceMs);
  }

  // 处理 fs.watch 文件变更事件，仅放行顶层 .sav 或未知文件名
  function onFsWatchEvent(_eventType, rawFilename) {
    if (stopped) {
      return;
    }
    const filename = normalizeWatchFilename(rawFilename);
    if (filename !== null && !isValidSaveFileName(filename)) {
      return;
    }
    scheduleDebounce("fs_watch");
  }

  // 在 fs.watch 失败或断开后定时尝试重挂
  function scheduleRewatch() {
    if (stopped || rewatchTimer !== null) {
      return;
    }
    rewatchTimer = timers.setTimeout(() => {
      rewatchTimer = null;
      attachFsWatch(true);
    }, rewatchIntervalMs);
  }

  // 挂载 fs.watch 并监听其 error 事件以支持自动重挂
  function attachFsWatch(isReattach = false) {
    if (stopped) {
      return;
    }
    closeFsWatcher();

    let handle;
    try {
      handle = watchFn(config.pcSaveDir, onFsWatchEvent);
    } catch (err) {
      safeLog("warn", "watcher_fs_attach_failed", {
        pcSaveDir: config.pcSaveDir,
        error: err,
      });
      scheduleRewatch();
      return;
    }

    fsWatcher = handle;
    if (typeof handle?.on === "function") {
      handle.on("error", (err) => {
        if (fsWatcher !== handle) {
          return;
        }
        closeFsWatcher();
        safeLog("warn", "watcher_fs_error", {
          pcSaveDir: config.pcSaveDir,
          error: err,
        });
        if (!stopped) {
          scheduleRewatch();
        }
      });
    }

    if (isReattach) {
      safeLog("info", "watcher_fs_reattached", { pcSaveDir: config.pcSaveDir });
    }
  }

  // 启动 30 秒兜底巡检，fallbackScanIntervalMs 为 0 时跳过；活跃退避期间主动避让
  function startFallbackScanner() {
    if (stopped || config.fallbackScanIntervalMs <= 0) {
      return;
    }
    fallbackTimer = timers.setInterval(() => {
      if (stopped || running || debounceTimer !== null || retryTimer !== null) {
        return;
      }
      triggerSyncDetached("fallback_scan");
    }, config.fallbackScanIntervalMs);
  }

  // 清理启动或停机过程中的所有资源句柄
  function cleanupResources() {
    clearAllTimers();
    closeFsWatcher();
    unregisterSignalHandlers();
  }

  // 执行启动序列：先注册信号，再执行 SSH 自检、远端状态探测、按需首推及挂载监听
  async function runStartup() {
    try {
      const unregister = registerSignalsFn((signal) => stop(signal));
      if (typeof unregister === "function") {
        unregisterSignals = unregister;
      }

      if (stopped) {
        cleanupResources();
        return;
      }

      try {
        const verifyRes = await engine.verify({ sshOnly: true });
        if (verifyRes && verifyRes.ok === false) {
          safeLog("warn", "watcher_startup_ssh_verify_failed", {
            errorCode: verifyRes.sshCheck?.errorCode ?? null,
            message: verifyRes.sshCheck?.message ?? "",
          });
        }
      } catch (err) {
        safeLog("error", "watcher_startup_verify_error", { error: err });
      }

      if (stopped) {
        cleanupResources();
        return;
      }

      let statusRes = null;
      try {
        statusRes = await engine.status({ remote: true });
      } catch (err) {
        safeLog("error", "watcher_startup_status_error", { error: err });
      }

      if (stopped) {
        cleanupResources();
        return;
      }

      if (statusRes && (statusRes.hasLocalDiff || statusRes.localHasUnpushed)) {
        const pushJob = requestSync("startup");
        if (pushJob) {
          await pushJob;
        }
      } else if (statusRes?.status === "remote_ahead") {
        safeLog("info", "watcher_startup_remote_ahead", {
          remoteHeadSha: statusRes.remoteSummary?.remoteHeadSha ?? null,
          sourceDevice: statusRes.remoteSummary?.sourceDevice ?? "unknown",
        });
      }

      if (stopped) {
        cleanupResources();
        return;
      }

      attachFsWatch(false);
      startFallbackScanner();

      if (stopped) {
        cleanupResources();
        return;
      }

      started = true;
      safeLog("info", "watcher_started", {
        pcSaveDir: config.pcSaveDir,
        debounceMs: config.debounceMs,
        fallbackScanIntervalMs: config.fallbackScanIntervalMs,
      });
    } catch (err) {
      cleanupResources();
      throw err;
    }
  }

  /**
   * 启动后台监听守护进程。
   * 先注册停机信号，再执行 SSH 自检、远端状态检查与按需推送，最后挂载文件监听和巡检。
   * @returns {Promise<void>}
   */
  function start() {
    if (stopped) {
      return Promise.resolve();
    }
    if (started) {
      return Promise.resolve();
    }
    if (startupPromise !== null) {
      return startupPromise;
    }
    startupPromise = runStartup().finally(() => {
      startupPromise = null;
    });
    return startupPromise;
  }

  /**
   * 幂等停止监听守护进程。
   * 立即拒绝新事件并清理定时器、监听句柄与信号监听，等未完成的推送结束后返回。
   * @param {string} [signal]
   * @returns {Promise<void>}
   */
  function stop(signal) {
    if (stopPromise !== null) {
      return stopPromise;
    }

    stopped = true;
    pendingTrigger = false;
    pendingReason = null;
    cleanupResources();

    stopPromise = (async () => {
      while (startupPromise !== null || inFlightPromise !== null) {
        const pendingStartup = startupPromise;
        if (pendingStartup !== null) {
          try {
            await pendingStartup;
          } catch {
            // 停机流程忽略启动阶段异常
          }
        }
        const pendingPush = inFlightPromise;
        if (pendingPush !== null) {
          try {
            await pendingPush;
          } catch {
            // 停机流程忽略进行中的推送异常
          }
        }
      }
      cleanupResources();
      safeLog("info", "watcher_stopped", { signal: signal ?? null });
    })();

    return stopPromise;
  }

  /**
   * 立即取消待执行防抖并触发一次同步检查。
   * @param {string} [reason]
   */
  function triggerNow(reason = "manual") {
    if (stopped) {
      return;
    }
    if (debounceTimer !== null) {
      timers.clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    triggerSyncDetached(reason);
  }

  return {
    start,
    stop,
    triggerNow,
  };
}
