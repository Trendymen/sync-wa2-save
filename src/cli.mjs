import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  createDefaultConfig,
  detectSystemGitPaths,
  loadConfig,
  validateConfig,
} from "./config.mjs";
import { createLogger, sanitizeLogText } from "./logger.mjs";
import { createSyncEngine } from "./sync-engine.mjs";
import { createWatcher } from "./watcher.mjs";

const VALID_COMMANDS = new Set([
  "init",
  "verify",
  "status",
  "push",
  "pull",
  "watch",
]);

const COMMAND_OPTIONS = {
  init: new Set(["--force"]),
  verify: new Set(["--ssh-only"]),
  status: new Set(["--remote"]),
  push: new Set(["--accept-local"]),
  pull: new Set(["--ignore-running"]),
  watch: new Set(),
};

const REMOTE_STATUS_ERROR_CODES = new Set([
  "auth_error",
  "network_retry",
  "lock_busy",
  "git_index_lock_busy",
  "unexpected_remote_branch",
]);

const CHECK_LABELS = {
  pcSaveDirExists: "存档目录",
  gitExeExists: "Git 可执行文件",
  sshExeExists: "SSH 可执行文件",
  sshKeyExists: "SSH 私钥文件",
  knownHostsExists: "known_hosts 文件",
  repoInitialized: "本地镜像仓库",
};

const USAGE_TEXT = [
  "用法: node src/cli.mjs <子命令> [选项]",
  "",
  "子命令:",
  "  init [--force]             初始化运行目录、known_hosts、配置与本地镜像仓",
  "  verify [--ssh-only]        检查本地前提、SSH 连通性与远端分支状态",
  "  status [--remote]          查看本地与云端存档同步状态",
  "  push [--accept-local]      校验并推送本地存档（--accept-local 在远端历史之上以本地存档创建新提交解决冲突）",
  "  pull [--ignore-running]    备份本地存档并从云端安全拉回",
  "  watch                      启动后台存档监听守护进程（SIGINT/SIGTERM 优雅停机）",
  "",
  "全局选项:",
  "  --config <path>            指定配置文件路径",
  "  --json                     以 JSON 格式输出结果",
  "  --help, -h                 显示此帮助信息",
  "",
].join("\n");

// 参数校验失败错误，统一映射退出码 2
class CliUsageError extends Error {
  constructor(message) {
    super(message);
    this.name = "CliUsageError";
    this.code = "CLI_USAGE_ERROR";
    this.exitCode = 2;
  }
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

/**
 * 解析命令行参数并校验子命令与选项组合。
 * 任意位置出现 --help/-h 直接返回 help；参数缺失或非法时抛出退出码为 2 的错误。
 * @param {string[]} argv
 * @returns {{ command: string, configPath?: string, force: boolean, sshOnly: boolean, remote: boolean, acceptLocal: boolean, ignoreRunning: boolean, json: boolean }}
 */
export function parseCliArgs(argv) {
  if (!Array.isArray(argv)) {
    throw new CliUsageError("命令行参数必须为字符串数组");
  }

  const parsed = {
    command: "",
    configPath: undefined,
    force: false,
    sshOnly: false,
    remote: false,
    acceptLocal: false,
    ignoreRunning: false,
    json: false,
  };

  if (argv.some((item) => String(item) === "--help" || String(item) === "-h")) {
    return {
      ...parsed,
      command: "help",
    };
  }

  const usedCommandFlags = [];

  for (let i = 0; i < argv.length; i += 1) {
    const token = String(argv[i]);

    if (token === "--json") {
      parsed.json = true;
      continue;
    }

    if (token === "--config") {
      const next = argv[i + 1];
      if (
        typeof next !== "string" ||
        next.trim().length === 0 ||
        next.startsWith("-")
      ) {
        throw new CliUsageError("选项 --config 缺少有效的配置文件路径");
      }
      parsed.configPath = next;
      i += 1;
      continue;
    }

    if (token.startsWith("--config=")) {
      const value = token.slice("--config=".length);
      if (value.trim().length === 0) {
        throw new CliUsageError("选项 --config= 缺少有效的配置文件路径");
      }
      parsed.configPath = value;
      continue;
    }

    if (token === "--force") {
      parsed.force = true;
      usedCommandFlags.push(token);
      continue;
    }
    if (token === "--ssh-only") {
      parsed.sshOnly = true;
      usedCommandFlags.push(token);
      continue;
    }
    if (token === "--remote") {
      parsed.remote = true;
      usedCommandFlags.push(token);
      continue;
    }
    if (token === "--accept-local") {
      parsed.acceptLocal = true;
      usedCommandFlags.push(token);
      continue;
    }
    if (token === "--ignore-running") {
      parsed.ignoreRunning = true;
      usedCommandFlags.push(token);
      continue;
    }

    if (token.startsWith("-")) {
      throw new CliUsageError(`未知选项: ${token}`);
    }

    if (parsed.command === "") {
      parsed.command = token;
      continue;
    }

    throw new CliUsageError(`多余的参数: ${token}`);
  }

  if (parsed.command === "") {
    throw new CliUsageError("缺少子命令");
  }

  if (!VALID_COMMANDS.has(parsed.command)) {
    throw new CliUsageError(`未知子命令: ${parsed.command}`);
  }

  const allowedFlags = COMMAND_OPTIONS[parsed.command];
  for (const flag of usedCommandFlags) {
    if (!allowedFlags.has(flag)) {
      throw new CliUsageError(`子命令 ${parsed.command} 不支持选项 ${flag}`);
    }
  }

  return parsed;
}

/**
 * 判断当前模块是否作为 Node 主入口直接运行。
 * 在 Windows 平台下忽略盘符与路径大小写差异，argv1 为空时返回 false。
 * @param {string} metaUrl
 * @param {string} [argv1]
 * @param {string} [platform]
 * @returns {boolean}
 */
export function isMainModule(metaUrl, argv1, platform = process.platform) {
  if (typeof metaUrl !== "string" || metaUrl.trim().length === 0) {
    return false;
  }
  if (typeof argv1 !== "string" || argv1.trim().length === 0) {
    return false;
  }

  const isWin32 = platform === "win32";
  let modulePath;
  try {
    modulePath = fileURLToPath(metaUrl, { windows: isWin32 });
  } catch {
    return false;
  }

  const pathApi = isWin32 ? path.win32 : path.posix;
  const resolvedModule = pathApi.resolve(modulePath);
  const resolvedArgv1 = pathApi.resolve(argv1);

  if (isWin32) {
    return resolvedModule.toLowerCase() === resolvedArgv1.toLowerCase();
  }
  return resolvedModule === resolvedArgv1;
}

// 递归脱敏待输出对象中的字符串文本，保留 sshKeyPath 等路径字段
function sanitizeOutputValue(value, seen = new WeakSet()) {
  if (typeof value === "string") {
    return sanitizeLogText(value);
  }
  if (typeof value === "bigint") {
    return value.toString();
  }
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (Buffer.isBuffer(value)) {
    return sanitizeLogText(value.toString("utf8"));
  }
  if (ArrayBuffer.isView(value)) {
    const view = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
    return sanitizeLogText(view.toString("utf8"));
  }
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? "Invalid Date" : value.toISOString();
  }
  if (seen.has(value)) {
    return "[Circular]";
  }
  seen.add(value);

  try {
    if (value instanceof Error) {
      return {
        name: sanitizeLogText(value.name),
        message: sanitizeLogText(value.message),
      };
    }
    if (Array.isArray(value)) {
      return value.map((item) => sanitizeOutputValue(item, seen));
    }
    const sanitized = {};
    for (const [key, item] of Object.entries(value)) {
      if (item !== undefined) {
        sanitized[key] = sanitizeOutputValue(item, seen);
      }
    }
    return sanitized;
  } finally {
    seen.delete(value);
  }
}

// 输出脱敏后的格式化 JSON 到指定流
function writeJson(stream, payload) {
  stream.write(`${JSON.stringify(sanitizeOutputValue(payload), null, 2)}\n`);
}

// 构造移除临时 WA2_SYNC_SSH_KEY_PATH 的环境变量副本，避免 init 固化写入磁盘
function omitSshKeyEnv(env) {
  if (!env || typeof env !== "object") {
    return {};
  }
  return {
    ...env,
    WA2_SYNC_SSH_KEY_PATH: undefined,
  };
}

// 加载配置；init 遇 --force 或目标文件不存在时直接生成默认配置，且绝不固化临时环境变量
function loadCliConfig(parsed, env, workspaceRoot) {
  if (parsed.command === "init") {
    const defaults = createDefaultConfig(workspaceRoot);
    const targetConfigPath =
      parsed.configPath ??
      path.join(path.dirname(defaults.stateFile), "config.json");
    if (parsed.force || !fs.existsSync(targetConfigPath)) {
      const detected = detectSystemGitPaths();
      return validateConfig({
        ...defaults,
        gitExe: detected.gitExe,
        sshExe: detected.sshExe,
      });
    }
    return loadConfig({
      configPath: parsed.configPath,
      env: omitSshKeyEnv(env),
      workspaceRoot,
    });
  }

  return loadConfig({
    configPath: parsed.configPath,
    env,
    workspaceRoot,
  });
}

// 汇总 verify 检查结果中的未通过项
function formatFailedChecks(checks) {
  if (!checks || typeof checks !== "object") {
    return [];
  }
  const failed = [];
  for (const [key, passed] of Object.entries(checks)) {
    if (passed === false) {
      const label = CHECK_LABELS[key];
      failed.push(label ? `${label}(${key})` : key);
    }
  }
  return failed;
}

// 生成人类可读并脱敏后的子命令文本输出
function formatHumanOutput(command, result) {
  let text;
  if (command === "init") {
    text = [
      `初始化完成: ${result.repoDir}`,
      `配置文件: ${result.configPath} (${result.configWritten ? "已写入" : "已保留"})`,
      `known_hosts: ${result.knownHostsPath}`,
    ].join("\n");
  } else if (command === "verify") {
    const lines = [
      `校验结果: ${result.ok ? "通过" : "失败"}`,
      `SSH 检测: ${result.sshCheck?.ok ? "通过" : "失败"} (${result.sshCheck?.errorCode ?? "UNKNOWN"}) ${result.sshCheck?.message ?? ""}`.trim(),
    ];
    const failedChecks = formatFailedChecks(result.checks);
    if (failedChecks.length > 0) {
      lines.push(`未通过项: ${failedChecks.join(", ")}`);
    }
    if (result.remoteCheck) {
      lines.push(`远端仓库: ${result.remoteCheck.status}`);
      if (result.remoteCheck.status === "error") {
        const details = [
          result.remoteCheck.errorType,
          result.remoteCheck.stderr,
        ].filter(Boolean);
        if (details.length > 0) {
          lines.push(`远端错误: ${details.join(" - ")}`);
        }
      } else if (result.remoteCheck.status === "unexpected_branch") {
        const branches = Array.isArray(result.remoteCheck.branches)
          ? result.remoteCheck.branches.join(", ")
          : "";
        lines.push(`远端分支: ${branches || "无"}`);
      }
    }
    text = lines.join("\n");
  } else if (command === "status") {
    const changes = result.localChanges ?? {
      added: [],
      modified: [],
      removed: [],
    };
    const lines = [
      `当前状态: ${result.status}`,
      `最近同步时间: ${result.state?.updatedAt ?? "无"}`,
      `本地差异: ${result.hasLocalDiff ? "有" : "无"} (新增 ${changes.added.length} / 修改 ${changes.modified.length} / 删除 ${changes.removed.length})`,
      `未推送提交: ${result.localHasUnpushed ? "有" : "无"}`,
    ];
    if (result.hasLocalDiff) {
      const detailParts = [];
      if (changes.added.length > 0) {
        detailParts.push(`新增[${changes.added.join(", ")}]`);
      }
      if (changes.modified.length > 0) {
        detailParts.push(`修改[${changes.modified.join(", ")}]`);
      }
      if (changes.removed.length > 0) {
        detailParts.push(`删除[${changes.removed.join(", ")}]`);
      }
      if (detailParts.length > 0) {
        lines.push(`待推送变更: ${detailParts.join("; ")}`);
      }
    }
    const suppression = result.state?.conflictSuppression;
    if (suppression && typeof suppression === "object") {
      lines.push(
        `冲突摘要: 远端提交 ${suppression.remoteHeadSha ?? "未知"}, 本地快照 ${suppression.localSnapshotHash ?? "未知"}`,
      );
    }
    if (result.remoteSummary && typeof result.remoteSummary === "object") {
      lines.push(
        `远端来源: ${result.remoteSummary.sourceDevice ?? "unknown"}`,
        `远端提交时间: ${result.remoteSummary.updatedAt ?? "未知"}`,
        `远端提交: ${result.remoteSummary.remoteHeadSha ?? "未知"}`,
      );
    }
    if (result.state?.lastMessage) {
      lines.push(`最近说明: ${result.state.lastMessage}`);
    }
    text = lines.join("\n");
  } else if (command === "push" || command === "pull") {
    const lines = [`操作结果: ${result.outcome}`];
    if (result.message) {
      lines.push(`说明: ${result.message}`);
    }
    if (result.commitSha) {
      lines.push(`提交: ${result.commitSha}`);
    }
    if (result.backupDir) {
      lines.push(
        `本地备份: ${result.backupDir}${result.backupReused ? " (与上次备份无变化，已复用)" : ""}`,
      );
    }
    text = lines.join("\n");
  } else {
    text = JSON.stringify(sanitizeOutputValue(result));
  }
  return sanitizeLogText(text);
}

// 运行 watch 子命令并等待信号优雅停机
async function runWatchCommand({
  config,
  engine,
  logger,
  parsed,
  stdout,
  watcherFactory,
  registerSignalsBase,
}) {
  let resolveStopped;
  const stoppedPromise = new Promise((resolve) => {
    resolveStopped = resolve;
  });
  let stopSignal = null;
  let stopError = null;
  let watcher = null;

  watcher = watcherFactory(config, {
    engine,
    logger,
    registerSignals(onSignal) {
      return registerSignalsBase((signal) => {
        stopSignal = signal;
        Promise.resolve()
          .then(() => onSignal(signal))
          .then(() => watcher?.stop(signal))
          .catch((err) => {
            stopError = err;
          })
          .finally(() => {
            resolveStopped();
          });
      });
    },
  });

  try {
    await watcher.start();
  } catch (startErr) {
    try {
      await watcher.stop("startup_error");
    } catch {
      // 停机清理异常不覆盖原始启动错误
    }
    throw startErr;
  }

  if (stopSignal === null) {
    if (parsed.json) {
      writeJson(stdout, {
        command: "watch",
        status: "watching",
        pcSaveDir: config.pcSaveDir,
      });
    } else {
      stdout.write(sanitizeLogText(`监听已启动: ${config.pcSaveDir}\n`));
    }
  }

  await stoppedPromise;

  if (stopError !== null) {
    throw stopError;
  }

  if (!parsed.json) {
    stdout.write(
      sanitizeLogText(`监听已停止${stopSignal ? ` (${stopSignal})` : ""}\n`),
    );
  }
  return 0;
}

// 将各子命令结果映射为进程退出码
function mapExitCode(command, parsed, result) {
  if (command === "init" || command === "verify") {
    return result?.ok ? 0 : 1;
  }
  if (command === "status") {
    if (parsed.remote && REMOTE_STATUS_ERROR_CODES.has(result?.status)) {
      return 1;
    }
    return 0;
  }
  if (command === "push") {
    return result?.outcome === "synced" || result?.outcome === "idle" ? 0 : 1;
  }
  if (command === "pull") {
    return result?.outcome === "synced" ? 0 : 1;
  }
  return 0;
}

/**
 * 执行 CLI 主流程并返回进程退出码。
 * 成功返回 0，参数错误返回 2，业务拦截、冲突或运行错误返回 1。
 * @param {string[]} argv
 * @param {{ stdout?: { write(chunk: string): unknown }, stderr?: { write(chunk: string): unknown }, env?: Record<string, string | undefined>, workspaceRoot?: string, createSyncEngine?: typeof createSyncEngine, createWatcher?: typeof createWatcher, registerSignals?: (handler: (signal: string) => void) => (() => void) | void }} [deps]
 * @returns {Promise<number>}
 */
export async function runCli(argv, deps = {}) {
  const stdout = deps.stdout ?? process.stdout;
  const stderr = deps.stderr ?? process.stderr;
  const env = deps.env ?? process.env;
  const engineFactory = deps.createSyncEngine ?? createSyncEngine;
  const watcherFactory = deps.createWatcher ?? createWatcher;
  const registerSignalsBase = deps.registerSignals ?? defaultRegisterSignals;

  let parsed;
  try {
    parsed = parseCliArgs(argv);
  } catch (err) {
    if (err instanceof CliUsageError) {
      stderr.write(`参数错误: ${sanitizeLogText(err.message)}\n\n${USAGE_TEXT}`);
      return 2;
    }
    throw err;
  }

  if (parsed.command === "help") {
    stdout.write(USAGE_TEXT);
    return 0;
  }

  try {
    const config = loadCliConfig(parsed, env, deps.workspaceRoot);
    const logger = createLogger({
      logFile: path.join(config.logDir, "daemon.log"),
    });
    const engine = engineFactory(config, { logger });

    if (parsed.command === "watch") {
      return await runWatchCommand({
        config,
        engine,
        logger,
        parsed,
        stdout,
        watcherFactory,
        registerSignalsBase,
      });
    }

    let result;
    if (parsed.command === "init") {
      result = await engine.init({
        force: parsed.force,
        configPath: parsed.configPath,
      });
    } else if (parsed.command === "verify") {
      result = await engine.verify({ sshOnly: parsed.sshOnly });
    } else if (parsed.command === "status") {
      result = await engine.status({ remote: parsed.remote });
    } else if (parsed.command === "push") {
      result = await engine.push({
        acceptLocal: parsed.acceptLocal,
        fromWatcher: false,
      });
    } else if (parsed.command === "pull") {
      result = await engine.pull({
        ignoreRunning: parsed.ignoreRunning,
      });
    }

    if (parsed.json) {
      writeJson(stdout, result);
    } else {
      stdout.write(`${formatHumanOutput(parsed.command, result)}\n`);
    }

    return mapExitCode(parsed.command, parsed, result);
  } catch (err) {
    const message = sanitizeLogText(
      err instanceof Error ? err.message : String(err),
    );
    if (parsed.json) {
      writeJson(stdout, {
        command: parsed.command,
        ok: false,
        error: message,
      });
    } else {
      stderr.write(`执行 ${parsed.command} 失败: ${message}\n`);
    }
    return 1;
  }
}

if (isMainModule(import.meta.url, process.argv[1])) {
  runCli(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (err) => {
      const message = sanitizeLogText(
        err instanceof Error ? err.message : String(err),
      );
      process.stderr.write(`运行失败: ${message}\n`);
      process.exitCode = 1;
    },
  );
}
