import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

import { GITEE_KNOWN_HOSTS_LINE } from "./config.mjs";
import { findRunningGameProcesses } from "./process-check.mjs";

const DEFAULT_CONNECT_TIMEOUT_SEC = 15;
const DEFAULT_SERVER_ALIVE_INTERVAL_SEC = 10;
const DEFAULT_SERVER_ALIVE_COUNT_MAX = 2;
const DEFAULT_SSH_TIMEOUT_MS = 30000;
const DEFAULT_LS_REMOTE_TIMEOUT_MS = 30000;
const DEFAULT_GIT_REMOTE_TIMEOUT_MS = 120000;
const DEFAULT_STALE_LOCK_TIMEOUT_MS = 120000;
const DEFAULT_GC_TIMEOUT_MS = 15000;
const GIT_MAX_BUFFER = 32 * 1024 * 1024;
const INDEX_LOCK_BUSY_CODES = new Set(["EBUSY", "EPERM", "EACCES"]);
const ANSI_CSI_PATTERN = /\x1B\[[0-9;?]*[ -/]*[@-~]/g;

const SSH_KEY_ACCESS_PATTERNS = [
  /load key\b[^\r\n]*?(?:permission denied|bad permissions|no such file or directory|cannot open|unable to open|invalid format)/i,
  /unprotected private key file/i,
  /permissions\s+0?\d+\s+for\s+.+?\s+are too open/i,
  /\bbad permissions\b/i,
  /identity file\s+.+?\s+not accessible/i,
  /no such identity:[^\r\n]*?(?:permission denied|no such file)/i,
];

const SSH_HOST_KEY_PATTERNS = [
  /host key verification failed/i,
  /remote host identification has changed/i,
  /offending\b[^\r\n]*?\bkey in/i,
  /no\s+\S+\s+host key is known for/i,
  /failed to add the host to the list of known hosts/i,
];

const SSH_AUTH_PATTERNS = [
  /permission denied\s*\(publickey/i,
  /authentication failed/i,
  /no more authentication methods to try/i,
  /too many authentication failures/i,
  /publickey[^\r\n]*denied/i,
];

const SSH_NETWORK_PATTERNS = [
  /connection timed out/i,
  /operation timed out/i,
  /\betimedout\b/i,
  /could not resolve hostname/i,
  /name or service not known/i,
  /temporary failure in name resolution/i,
  /connection refused/i,
  /connection reset/i,
  /connection closed by remote host/i,
  /network is unreachable/i,
  /no route to host/i,
  /software caused connection abort/i,
  /kex_exchange_identification/i,
  /banner exchange/i,
];

const GIT_NON_FAST_FORWARD_PATTERNS = [
  /\[rejected\][\s\S]*?(?:non-fast-forward|fetch first)/i,
  /\bnon-fast-forward\b/i,
  /\bfetch first\b/i,
  /updates were rejected because the (?:remote contains work|tip of your current branch is behind)/i,
  /cannot lock ref\b[^\r\n]*is at\b[^\r\n]*but expected/i,
];

const GIT_REPO_NOT_FOUND_PATTERNS = [
  /\b404\b[^\r\n]*not found/i,
  /not found[^\r\n]*\b404\b/i,
  /\brepository\b[^\r\n]*not found/i,
  /\bproject\b[^\r\n]*not found/i,
  /does not appear to be a git repository/i,
  /remote:[^\r\n]*(?:\b404\b|\.git[^\r\n]*not found)/i,
  /仓库不存在/,
];

const GIT_AUTH_PATTERNS = [
  /permission denied/i,
  /authentication failed/i,
  /host key verification failed/i,
  /unprotected private key file/i,
  /load key\b/i,
  /access denied/i,
  /you do not have permission/i,
  /deploy key/i,
  /(?:http|status|error|returned|code)[^0-9\r\n]{0,12}\b(?:401|403)\b/i,
  /\b401\s+unauthorized\b/i,
  /\b403\s+forbidden\b/i,
  /\bunauthorized\b|\bforbidden\b/i,
];

const GIT_NETWORK_PATTERNS = [
  /connection timed out/i,
  /operation timed out/i,
  /\btimed out\b/i,
  /\betimedout\b/i,
  /could not resolve host/i,
  /name or service not known/i,
  /temporary failure in name resolution/i,
  /connection refused/i,
  /connection reset/i,
  /connection closed/i,
  /network is unreachable/i,
  /no route to host/i,
  /software caused connection abort/i,
  /kex_exchange_identification/i,
  /banner exchange/i,
  /early eof/i,
  /the remote end hung up unexpectedly/i,
  /broken pipe/i,
  /unable to access/i,
];

const GIT_OBJECT_MISSING_PATTERNS = [
  /exists on disk, but not in/i,
  /does not exist in/i,
  /path .* does not exist/i,
  /invalid object name/i,
  /not a valid object name/i,
  /not a tree object/i,
  /unknown revision/i,
];

// 判断文本是否命中任意一条模式
function matchesAny(text, patterns) {
  return patterns.some((pattern) => pattern.test(text));
}

// 校验字符串参数为非空字符串
function requireNonEmptyString(value, fieldName) {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`${fieldName} 必须为非空字符串`);
  }
  return value;
}

// 校验 SSH 路径参数为非空字符串且不含双引号或控制字符
function assertSafePathArg(value, fieldName) {
  const valid = requireNonEmptyString(value, fieldName);
  if (/["\r\n\0]/.test(valid)) {
    throw new Error(`${fieldName} 不能包含双引号或控制字符`);
  }
  return valid;
}

// 校验并返回生效的子进程超时毫秒数
function resolveTimeoutMs(overrideValue, configValue, fallbackValue, fieldName) {
  const candidate = overrideValue ?? configValue ?? fallbackValue;
  if (
    typeof candidate !== "number" ||
    !Number.isFinite(candidate) ||
    candidate <= 0
  ) {
    throw new Error(`${fieldName} 必须为大于 0 的有限数值`);
  }
  return candidate;
}

// 按 Windows/MSYS2 命令行规则转义单个参数，防止单引号吞并后续参数或触发通配符展开
function quoteMsysWinArg(arg) {
  if (arg.length > 0 && /^[A-Za-z0-9_./:=,@+-]+$/.test(arg)) {
    return arg;
  }
  const escaped = arg
    .replace(/(\\*)"/g, '$1$1\\"')
    .replace(/(\\+)$/, "$1$1");
  return `"${escaped}"`;
}

// 按码点升序比较字符串，避免受系统区域设置影响
function compareCodePoint(a, b) {
  if (a < b) {
    return -1;
  }
  if (a > b) {
    return 1;
  }
  return 0;
}

// 判断远端地址是否为 SSH 协议（git@... 或 ssh://...）
function isSshRemoteUrl(remoteUrl) {
  if (typeof remoteUrl !== "string") {
    return false;
  }
  const trimmed = remoteUrl.trim();
  if (/^ssh:\/\//i.test(trimmed)) {
    return true;
  }
  return /^[A-Za-z0-9._-]+@[A-Za-z0-9._-]+:.+/.test(trimmed);
}

// 从远端 SSH 地址中解析目标主机和可选端口
function parseSshTarget(remoteUrl) {
  const trimmed = typeof remoteUrl === "string" ? remoteUrl.trim() : "";
  if (/^ssh:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      const host = parsed.hostname;
      if (host) {
        const target = parsed.username ? `${parsed.username}@${host}` : host;
        return { target, port: parsed.port || null };
      }
    } catch {
      // URL 非标准时回退到默认 Gitee 目标
    }
  }

  const scpMatch = trimmed.match(/^([A-Za-z0-9._-]+@[A-Za-z0-9._-]+):/);
  if (scpMatch) {
    return { target: scpMatch[1], port: null };
  }

  return { target: "git@gitee.com", port: null };
}

// 规范化 safe.directory 路径：转为正斜杠并去除非根目录的尾部斜杠
function formatSafeDirectory(repoDir) {
  const posix = normalizePosixPath(path.resolve(repoDir)).replace(/\/+$/, "");
  if (posix.length === 0) {
    return "/";
  }
  if (/^[A-Za-z]:$/.test(posix)) {
    return `${posix}/`;
  }
  return posix;
}

// 剥离输出文本中的 ANSI CSI 转义序列
function stripAnsi(text) {
  return text.replace(ANSI_CSI_PATTERN, "");
}

// 拼接多行输出为简洁的单行摘要
function formatSummaryMessage(text, fallback) {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length === 0) {
    return fallback;
  }
  return lines.join(" | ");
}

// 默认检测本机是否存在活跃 git.exe，探测异常时保守视为存活
function defaultIsGitProcessRunning() {
  try {
    return findRunningGameProcesses(["git.exe"]).length > 0;
  } catch {
    return true;
  }
}

/**
 * 将路径中的所有反斜杠统一转换为正斜杠。
 * @param {string} filePath
 * @returns {string}
 */
export function normalizePosixPath(filePath) {
  if (typeof filePath !== "string") {
    throw new TypeError("filePath 必须为字符串");
  }
  return filePath.replace(/\\/g, "/");
}

/**
 * 使用 POSIX 单引号严格转义字符串，内部单引号转义为 '\''。
 * @param {string} value
 * @returns {string}
 */
export function shellQuotePosix(value) {
  if (typeof value !== "string") {
    throw new TypeError("value 必须为字符串");
  }
  return `'${value.replace(/'/g, "'\\''")}'`;
}

/**
 * 生成供 GIT_SSH_COMMAND 使用的隔离 SSH 命令字符串。
 * 所有路径统一转为正斜杠并经 POSIX 单引号转义，UserKnownHostsFile 采用内层双引号兼容 OpenSSH 解析。
 * @param {{ sshExe: string, sshKeyPath: string, knownHostsPath: string, connectTimeoutSec?: number }} options
 * @returns {string}
 */
export function buildGitSshCommand(options) {
  if (options === null || typeof options !== "object" || Array.isArray(options)) {
    throw new TypeError("options 必须为对象");
  }
  const sshExe = assertSafePathArg(options.sshExe, "sshExe");
  const sshKeyPath = assertSafePathArg(options.sshKeyPath, "sshKeyPath");
  const knownHostsPath = assertSafePathArg(
    options.knownHostsPath,
    "knownHostsPath",
  );
  const connectTimeoutSec =
    options.connectTimeoutSec ?? DEFAULT_CONNECT_TIMEOUT_SEC;

  if (!Number.isInteger(connectTimeoutSec) || connectTimeoutSec < 1) {
    throw new Error("connectTimeoutSec 必须为大于等于 1 的整数");
  }

  const normalizedKnownHosts = normalizePosixPath(knownHostsPath);

  return [
    shellQuotePosix(normalizePosixPath(sshExe)),
    "-i",
    shellQuotePosix(normalizePosixPath(sshKeyPath)),
    "-o",
    "IdentitiesOnly=yes",
    "-o",
    "BatchMode=yes",
    "-o",
    "StrictHostKeyChecking=yes",
    "-o",
    shellQuotePosix(`UserKnownHostsFile="${normalizedKnownHosts}"`),
    "-o",
    `ConnectTimeout=${connectTimeoutSec}`,
    "-o",
    `ServerAliveInterval=${DEFAULT_SERVER_ALIVE_INTERVAL_SEC}`,
    "-o",
    `ServerAliveCountMax=${DEFAULT_SERVER_ALIVE_COUNT_MAX}`,
  ].join(" ");
}

/**
 * 根据 ssh -T 的退出码与输出分类连通性结果。
 * 私钥访问/权限错误优先于通用的 publickey 认证失败判定。
 * @param {number | null} status
 * @param {string} stdout
 * @param {string} stderr
 * @returns {{ ok: boolean, errorCode: "OK" | "SSH_KEY_ACCESS_DENIED" | "SSH_HOST_KEY_FAILED" | "SSH_AUTH_FAILED" | "NETWORK_ERROR", message: string }}
 */
export function classifySshResult(status, stdout = "", stderr = "") {
  const out = stripAnsi(
    typeof stdout === "string" ? stdout : String(stdout ?? ""),
  );
  const err = stripAnsi(
    typeof stderr === "string" ? stderr : String(stderr ?? ""),
  );
  const combined = [out.trim(), err.trim()].filter(Boolean).join("\n");

  if (status === 0 && /successfully authenticated/i.test(combined)) {
    return {
      ok: true,
      errorCode: "OK",
      message: formatSummaryMessage(combined, "SSH 认证成功"),
    };
  }

  if (matchesAny(combined, SSH_KEY_ACCESS_PATTERNS)) {
    return {
      ok: false,
      errorCode: "SSH_KEY_ACCESS_DENIED",
      message: formatSummaryMessage(combined, "无法读取 SSH 私钥或权限不符合要求"),
    };
  }

  if (matchesAny(combined, SSH_HOST_KEY_PATTERNS)) {
    return {
      ok: false,
      errorCode: "SSH_HOST_KEY_FAILED",
      message: formatSummaryMessage(combined, "SSH 主机公钥校验失败"),
    };
  }

  if (matchesAny(combined, SSH_AUTH_PATTERNS)) {
    return {
      ok: false,
      errorCode: "SSH_AUTH_FAILED",
      message: formatSummaryMessage(combined, "SSH 公钥认证被拒绝"),
    };
  }

  if (status === null || matchesAny(combined, SSH_NETWORK_PATTERNS)) {
    return {
      ok: false,
      errorCode: "NETWORK_ERROR",
      message: formatSummaryMessage(combined, "SSH 网络连接失败或超时"),
    };
  }

  if (status === 0) {
    return {
      ok: false,
      errorCode: "SSH_AUTH_FAILED",
      message: formatSummaryMessage(
        combined,
        "SSH 退出码为 0 但未检测到认证成功消息",
      ),
    };
  }

  if (/permission denied/i.test(combined)) {
    return {
      ok: false,
      errorCode: "SSH_AUTH_FAILED",
      message: formatSummaryMessage(combined, "SSH 公钥认证被拒绝"),
    };
  }

  return {
    ok: false,
    errorCode: "NETWORK_ERROR",
    message: formatSummaryMessage(combined, `SSH 执行失败 (exit ${status})`),
  };
}

/**
 * 根据 git 远端命令的 stderr 文本分类错误类型。
 * @param {string} stderr
 * @returns {"NON_FAST_FORWARD" | "AUTH_ERROR" | "REPO_NOT_FOUND" | "NETWORK_ERROR" | "UNKNOWN"}
 */
export function classifyGitRemoteError(stderr = "") {
  const text = typeof stderr === "string" ? stderr : String(stderr ?? "");
  if (text.trim().length === 0) {
    return "UNKNOWN";
  }

  if (matchesAny(text, GIT_NON_FAST_FORWARD_PATTERNS)) {
    return "NON_FAST_FORWARD";
  }
  if (matchesAny(text, GIT_REPO_NOT_FOUND_PATTERNS)) {
    return "REPO_NOT_FOUND";
  }
  if (matchesAny(text, GIT_AUTH_PATTERNS)) {
    return "AUTH_ERROR";
  }
  if (matchesAny(text, GIT_NETWORK_PATTERNS)) {
    return "NETWORK_ERROR";
  }
  return "UNKNOWN";
}

/**
 * 创建隔离运行环境的 Git/SSH 客户端。
 * 每次调用 git 固定附带 safe.directory 与作者身份参数，仅对 SSH 远端注入 GIT_SSH_COMMAND。
 * @param {Record<string, unknown>} config
 * @param {{ spawn?: typeof spawnSync, isGitProcessRunning?: () => boolean, logger?: { warn?: (event: string, data?: unknown) => void }, now?: () => number }} [deps]
 */
export function createGitClient(config, deps = {}) {
  if (config === null || typeof config !== "object" || Array.isArray(config)) {
    throw new TypeError("config 必须为对象");
  }

  const repoDir = requireNonEmptyString(config.repoDir, "config.repoDir");
  const remoteUrl = requireNonEmptyString(config.remoteUrl, "config.remoteUrl");
  const branch = requireNonEmptyString(config.branch ?? "main", "config.branch");
  const gitExe = requireNonEmptyString(config.gitExe, "config.gitExe");
  const gitAuthorName = requireNonEmptyString(
    config.gitAuthorName,
    "config.gitAuthorName",
  );
  const gitAuthorEmail = requireNonEmptyString(
    config.gitAuthorEmail,
    "config.gitAuthorEmail",
  );
  const sshExe = typeof config.sshExe === "string" ? config.sshExe : "";
  const sshKeyPath =
    typeof config.sshKeyPath === "string" ? config.sshKeyPath : "";
  const knownHostsPath =
    typeof config.knownHostsPath === "string" ? config.knownHostsPath : "";
  const defaultStaleTimeoutMs =
    typeof config.lockStaleTimeoutMs === "number" &&
    Number.isFinite(config.lockStaleTimeoutMs) &&
    config.lockStaleTimeoutMs >= 0
      ? config.lockStaleTimeoutMs
      : DEFAULT_STALE_LOCK_TIMEOUT_MS;

  const spawnFn = deps?.spawn ?? spawnSync;
  const isGitProcessRunningFn =
    deps?.isGitProcessRunning ?? defaultIsGitProcessRunning;
  const logger = deps?.logger;
  const nowFn = deps?.now ?? Date.now;

  if (typeof spawnFn !== "function") {
    throw new TypeError("deps.spawn 必须为函数");
  }
  if (typeof isGitProcessRunningFn !== "function") {
    throw new TypeError("deps.isGitProcessRunning 必须为函数");
  }

  const resolvedRepoDir = path.resolve(repoDir);
  const ceilingDir = path.dirname(resolvedRepoDir);
  const hasCeilingDir = ceilingDir !== resolvedRepoDir;
  const safeRepoDir = formatSafeDirectory(resolvedRepoDir);
  const remoteUsesSsh = isSshRemoteUrl(remoteUrl);
  const baseGitArgs = [
    "-c",
    `safe.directory=${safeRepoDir}`,
    "-c",
    `user.name=${gitAuthorName}`,
    "-c",
    `user.email=${gitAuthorEmail}`,
  ];

  // 校验镜像仓库根目录中已存在 .git，阻断未初始化时向上穿透到父代码仓
  function assertRepoInitialized(action) {
    const gitMarker = path.join(repoDir, ".git");
    if (!fs.existsSync(gitMarker)) {
      throw new Error(
        `镜像仓库尚未初始化（缺少 .git）: ${repoDir}，拒绝执行 ${action}`,
      );
    }
  }

  // 构造单次 git 子进程环境变量，阻断上级仓库探测并仅对 SSH 远端命令注入 GIT_SSH_COMMAND
  function buildGitEnv(isRemote) {
    const env = {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
    };
    delete env.GIT_DIR;
    delete env.GIT_WORK_TREE;
    delete env.GIT_COMMON_DIR;
    delete env.GIT_INDEX_FILE;
    if (hasCeilingDir) {
      env.GIT_CEILING_DIRECTORIES = ceilingDir;
    } else {
      delete env.GIT_CEILING_DIRECTORIES;
    }

    if (isRemote && remoteUsesSsh) {
      env.GIT_SSH_COMMAND = buildGitSshCommand({
        sshExe,
        sshKeyPath,
        knownHostsPath,
      });
    } else {
      delete env.GIT_SSH_COMMAND;
    }
    return env;
  }

  // 执行带隔离参数的 git 命令并归一化输出字段
  function execGit(args, options = {}) {
    const isRemote = Boolean(options.isRemote);
    const raw = spawnFn(gitExe, [...baseGitArgs, ...args], {
      cwd: options.cwd ?? repoDir,
      encoding: "utf8",
      windowsHide: true,
      maxBuffer: GIT_MAX_BUFFER,
      env: buildGitEnv(isRemote),
      ...(options.timeout !== undefined ? { timeout: options.timeout } : {}),
    });

    return {
      status: raw?.status ?? null,
      stdout: typeof raw?.stdout === "string" ? raw.stdout : "",
      stderr: typeof raw?.stderr === "string" ? raw.stderr : "",
      error: raw?.error ?? null,
    };
  }

  // 校验 git 命令退出码为 0，否则抛出附带输出详情的错误
  function assertGitOk(result, action) {
    if (result.error) {
      throw new Error(`${action} 失败: ${result.error.message}`, {
        cause: result.error,
      });
    }
    if (result.status !== 0) {
      const detail = (result.stderr || result.stdout || "").trim();
      throw new Error(`${action} 失败 (exit ${result.status}): ${detail}`);
    }
    return result;
  }

  // 合并 stderr 与底层 spawn 错误消息，供远端错误分类使用
  function extractErrorText(result) {
    const parts = [];
    if (typeof result.stderr === "string" && result.stderr.trim().length > 0) {
      parts.push(result.stderr.trim());
    }
    if (result.error) {
      const msg =
        typeof result.error.message === "string" ? result.error.message.trim() : "";
      const code =
        typeof result.error.code === "string" ? result.error.code.trim() : "";
      if (msg.length > 0) {
        parts.push(
          code.length > 0 && !msg.includes(code) ? `${msg} (${code})` : msg,
        );
      } else if (code.length > 0) {
        parts.push(code);
      }
    }
    return parts.join("\n").trim();
  }

  // 对远端 git 命令的失败结果分类，优先将 spawnSync ETIMEDOUT 归类为 NETWORK_ERROR
  function classifyRemoteFailure(result) {
    const stderr = extractErrorText(result);
    if (
      result.error?.code === "ETIMEDOUT" ||
      (result.status === null &&
        (stderr.length === 0 || /timed out|etimedout/i.test(stderr)))
    ) {
      return { errorType: "NETWORK_ERROR", stderr };
    }
    return {
      errorType: classifyGitRemoteError(stderr),
      stderr,
    };
  }

  // 安全调用 git 进程探测函数，异常时保守返回 true
  function safeIsGitRunning() {
    try {
      return Boolean(isGitProcessRunningFn());
    } catch {
      return true;
    }
  }

  // 校验指定引用对应的完整 SHA，不存在或 unborn 时返回 null
  function revParseVerify(ref) {
    const result = execGit(["rev-parse", "--verify", ref]);
    if (result.error || result.status !== 0) {
      return null;
    }
    const sha = result.stdout.trim();
    return sha.length > 0 ? sha : null;
  }

  /**
   * 执行 ssh -T 探测目标主机认证连通性。
   * 在 Windows 下采用 windowsVerbatimArguments 显式转义参数，避免 MSYS2 ssh.exe 吞并含单引号路径的后续安全选项。
   * @param {{ timeoutMs?: number }} [options]
   * @returns {{ ok: boolean, errorCode: "OK" | "SSH_KEY_ACCESS_DENIED" | "SSH_HOST_KEY_FAILED" | "SSH_AUTH_FAILED" | "NETWORK_ERROR", message: string }}
   */
  function testSsh(options = {}) {
    const validSshExe = assertSafePathArg(sshExe, "config.sshExe");
    const validSshKeyPath = assertSafePathArg(sshKeyPath, "config.sshKeyPath");
    const validKnownHostsPath = assertSafePathArg(
      knownHostsPath,
      "config.knownHostsPath",
    );
    const timeoutMs = resolveTimeoutMs(
      options?.timeoutMs,
      config.sshTimeoutMs,
      DEFAULT_SSH_TIMEOUT_MS,
      "sshTimeoutMs",
    );
    const { target, port } = parseSshTarget(remoteUrl);

    const normalizedKeyPath = normalizePosixPath(validSshKeyPath);
    const normalizedKnownHosts = normalizePosixPath(validKnownHostsPath);
    const rawArgs = [
      "-T",
      "-i",
      normalizedKeyPath,
      "-o",
      "IdentitiesOnly=yes",
      "-o",
      "BatchMode=yes",
      "-o",
      "StrictHostKeyChecking=yes",
      "-o",
      `UserKnownHostsFile="${normalizedKnownHosts}"`,
      "-o",
      `ConnectTimeout=${DEFAULT_CONNECT_TIMEOUT_SEC}`,
      "-o",
      `ServerAliveInterval=${DEFAULT_SERVER_ALIVE_INTERVAL_SEC}`,
      "-o",
      `ServerAliveCountMax=${DEFAULT_SERVER_ALIVE_COUNT_MAX}`,
    ];
    if (port) {
      rawArgs.push("-p", String(port));
    }
    rawArgs.push(target);

    const isWindows = process.platform === "win32";
    const spawnArgs = isWindows ? rawArgs.map(quoteMsysWinArg) : rawArgs;
    const spawnOptions = {
      encoding: "utf8",
      windowsHide: true,
      maxBuffer: GIT_MAX_BUFFER,
      timeout: timeoutMs,
      ...(isWindows ? { windowsVerbatimArguments: true } : {}),
    };

    const raw = spawnFn(validSshExe, spawnArgs, spawnOptions);

    const stdout = typeof raw?.stdout === "string" ? raw.stdout : "";
    const stderr = extractErrorText({
      stderr: typeof raw?.stderr === "string" ? raw.stderr : "",
      error: raw?.error ?? null,
    });

    if (raw?.error?.code === "ETIMEDOUT") {
      return classifySshResult(null, stdout, stderr || "ETIMEDOUT");
    }

    return classifySshResult(raw?.status ?? null, stdout, stderr);
  }

  /**
   * 写入本地 origin 远端地址及仓库级作者身份配置。
   * @returns {{ ok: true, remoteUrl: string, gitAuthorName: string, gitAuthorEmail: string }}
   */
  function ensureRemoteAndIdentity() {
    assertRepoInitialized("ensureRemoteAndIdentity");

    const existingRemote = execGit(["remote", "get-url", "origin"]);
    if (existingRemote.error || existingRemote.status !== 0) {
      assertGitOk(
        execGit(["remote", "add", "origin", remoteUrl]),
        "git remote add origin",
      );
    } else if (existingRemote.stdout.trim() !== remoteUrl) {
      assertGitOk(
        execGit(["remote", "set-url", "origin", remoteUrl]),
        "git remote set-url origin",
      );
    }

    assertGitOk(
      execGit(["config", "user.name", gitAuthorName]),
      "git config user.name",
    );
    assertGitOk(
      execGit(["config", "user.email", gitAuthorEmail]),
      "git config user.email",
    );

    return {
      ok: true,
      remoteUrl,
      gitAuthorName,
      gitAuthorEmail,
    };
  }

  /**
   * 初始化独立镜像仓库，强制创建指定主分支并按需写入默认 known_hosts。
   * @returns {{ ok: true, repoDir: string, branch: string }}
   */
  function initRepo() {
    fs.mkdirSync(repoDir, { recursive: true });

    if (knownHostsPath.trim().length > 0 && !fs.existsSync(knownHostsPath)) {
      fs.mkdirSync(path.dirname(knownHostsPath), { recursive: true });
      fs.writeFileSync(knownHostsPath, `${GITEE_KNOWN_HOSTS_LINE}\n`, "utf8");
    }

    if (!fs.existsSync(path.join(repoDir, ".git"))) {
      assertGitOk(execGit(["init", "-b", branch]), `git init -b ${branch}`);
    } else if (getHeadSha() === null) {
      assertGitOk(
        execGit(["symbolic-ref", "HEAD", `refs/heads/${branch}`]),
        `git symbolic-ref HEAD refs/heads/${branch}`,
      );
    }

    ensureRemoteAndIdentity();
    return { ok: true, repoDir, branch };
  }

  /**
   * 检查 .git/index.lock，仅在无活跃 git.exe 且超期时安全清理。
   * @param {number} [staleTimeoutMs]
   * @returns {{ status: "ok" | "healed" | "git_index_lock_busy", lockPath?: string }}
   */
  function checkAndHealIndexLock(staleTimeoutMs = defaultStaleTimeoutMs) {
    if (
      typeof staleTimeoutMs !== "number" ||
      !Number.isFinite(staleTimeoutMs) ||
      staleTimeoutMs < 0
    ) {
      throw new Error("staleTimeoutMs 必须为大于等于 0 的有限数值");
    }

    const lockPath = path.join(repoDir, ".git", "index.lock");
    let statBefore;
    try {
      statBefore = fs.statSync(lockPath);
    } catch (err) {
      if (err?.code === "ENOENT") {
        return { status: "ok" };
      }
      if (err && typeof err.code === "string" && INDEX_LOCK_BUSY_CODES.has(err.code)) {
        return { status: "git_index_lock_busy", lockPath };
      }
      throw err;
    }

    // 先判断 mtime 是否超期，未超期直接返回忙锁，避免无意义的 tasklist 进程探测
    if (nowFn() - statBefore.mtimeMs <= staleTimeoutMs) {
      return { status: "git_index_lock_busy", lockPath };
    }

    if (safeIsGitRunning()) {
      return { status: "git_index_lock_busy", lockPath };
    }

    // 删除前复核文件 mtime 和进程状态，防止清理刚被新 git 进程重建的锁
    let statConfirm;
    try {
      statConfirm = fs.statSync(lockPath);
    } catch (err) {
      if (err?.code === "ENOENT") {
        return { status: "ok" };
      }
      if (err && typeof err.code === "string" && INDEX_LOCK_BUSY_CODES.has(err.code)) {
        return { status: "git_index_lock_busy", lockPath };
      }
      throw err;
    }

    if (
      statConfirm.mtimeMs !== statBefore.mtimeMs ||
      nowFn() - statConfirm.mtimeMs <= staleTimeoutMs ||
      safeIsGitRunning()
    ) {
      return { status: "git_index_lock_busy", lockPath };
    }

    try {
      fs.unlinkSync(lockPath);
      return { status: "healed", lockPath };
    } catch (err) {
      if (err?.code === "ENOENT") {
        return { status: "ok" };
      }
      if (err && typeof err.code === "string" && INDEX_LOCK_BUSY_CODES.has(err.code)) {
        return { status: "git_index_lock_busy", lockPath };
      }
      throw err;
    }
  }

  /**
   * 探测远端所有分支头并区分空仓、主分支就绪、异常分支和远端错误。
   * @param {{ timeoutMs?: number }} [options]
   * @returns {{ status: "empty" | "main_exists" | "unexpected_branch" | "error", branches: string[], mainSha: string | null, errorType?: string, stderr?: string }}
   */
  function lsRemoteHeads(options = {}) {
    assertRepoInitialized("lsRemoteHeads");
    const timeoutMs = resolveTimeoutMs(
      options?.timeoutMs,
      config.lsRemoteTimeoutMs,
      DEFAULT_LS_REMOTE_TIMEOUT_MS,
      "lsRemoteTimeoutMs",
    );

    const result = execGit(["ls-remote", "--heads", "origin"], {
      isRemote: true,
      timeout: timeoutMs,
    });
    if (result.error || result.status !== 0) {
      const { errorType, stderr } = classifyRemoteFailure(result);
      return {
        status: "error",
        branches: [],
        mainSha: null,
        errorType,
        stderr,
      };
    }

    const branches = [];
    const unparsedLines = [];
    let mainSha = null;
    const lines = result.stdout.split(/\r?\n/);

    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (line.length === 0) {
        continue;
      }
      const match = line.match(/^([0-9a-f]{40,64})\s+refs\/heads\/(.+)$/i);
      if (!match) {
        unparsedLines.push(line);
        continue;
      }
      const [, sha, branchName] = match;
      branches.push(branchName);
      if (branchName === branch) {
        mainSha = sha;
      }
    }

    if (branches.length === 0 && unparsedLines.length > 0) {
      return {
        status: "error",
        branches: [],
        mainSha: null,
        errorType: "UNKNOWN",
        stderr: unparsedLines.join("\n"),
      };
    }

    if (branches.length === 0) {
      return { status: "empty", branches: [], mainSha: null };
    }
    if (mainSha !== null) {
      return { status: "main_exists", branches, mainSha };
    }
    return { status: "unexpected_branch", branches, mainSha: null };
  }

  /**
   * 只读拉取远端主分支引用到 refs/remotes/origin/<branch>。
   * @param {{ timeoutMs?: number }} [options]
   * @returns {{ ok: true, remoteMainSha: string | null } | { ok: false, errorType: string, stderr: string }}
   */
  function fetchMain(options = {}) {
    assertRepoInitialized("fetchMain");
    const timeoutMs = resolveTimeoutMs(
      options?.timeoutMs,
      config.gitRemoteTimeoutMs,
      DEFAULT_GIT_REMOTE_TIMEOUT_MS,
      "gitRemoteTimeoutMs",
    );

    const refspec = `+refs/heads/${branch}:refs/remotes/origin/${branch}`;
    const result = execGit(["fetch", "origin", refspec], {
      isRemote: true,
      timeout: timeoutMs,
    });
    if (result.error || result.status !== 0) {
      const { errorType, stderr } = classifyRemoteFailure(result);
      return {
        ok: false,
        errorType,
        stderr,
      };
    }
    return {
      ok: true,
      remoteMainSha: getRemoteMainSha(),
    };
  }

  /**
   * 获取本地 HEAD 提交 SHA，仓库处于 unborn 状态时返回 null。
   * @returns {string | null}
   */
  function getHeadSha() {
    assertRepoInitialized("getHeadSha");
    return revParseVerify("HEAD");
  }

  /**
   * 获取远端跟踪分支 origin/<branch> 的提交 SHA，不存在时返回 null。
   * @returns {string | null}
   */
  function getRemoteMainSha() {
    assertRepoInitialized("getRemoteMainSha");
    return revParseVerify(`refs/remotes/origin/${branch}`);
  }

  /**
   * 判断 ancestorRef 是否为 descendantRef 的祖先提交（包含两者相同）。
   * @param {string} ancestorRef
   * @param {string} descendantRef
   * @returns {boolean}
   */
  function isAncestor(ancestorRef, descendantRef) {
    assertRepoInitialized("isAncestor");
    const ancestor = requireNonEmptyString(ancestorRef, "ancestorRef");
    const descendant = requireNonEmptyString(descendantRef, "descendantRef");
    const result = execGit([
      "merge-base",
      "--is-ancestor",
      ancestor,
      descendant,
    ]);
    if (result.error) {
      throw new Error(`git merge-base --is-ancestor 失败: ${result.error.message}`, {
        cause: result.error,
      });
    }
    if (result.status === 0) {
      return true;
    }
    if (result.status === 1) {
      return false;
    }
    const detail = (result.stderr || result.stdout || "").trim();
    throw new Error(
      `git merge-base --is-ancestor 失败 (exit ${result.status}): ${detail}`,
    );
  }

  /**
   * 读取指定 Git 引用中的文本文件内容，引用或路径不存在时返回 null。
   * @param {string} ref
   * @param {string} relPath
   * @returns {string | null}
   */
  function readRefFile(ref, relPath) {
    assertRepoInitialized("readRefFile");
    const validRef = requireNonEmptyString(ref, "ref");
    const validRelPath = requireNonEmptyString(relPath, "relPath");
    const cleanPath = normalizePosixPath(validRelPath).replace(/^(?:\.\/|\/)+/, "");

    const result = execGit(["show", `${validRef}:${cleanPath}`]);
    if (!result.error && result.status === 0) {
      return result.stdout;
    }
    if (
      !result.error &&
      matchesAny(result.stderr, GIT_OBJECT_MISSING_PATTERNS)
    ) {
      return null;
    }
    assertGitOk(result, `git show ${validRef}:${cleanPath}`);
    return null;
  }

  /**
   * 列出指定 Git 引用某目录下的所有文件路径（相对 dirPath），目录不存在时返回空数组。
   * @param {string} ref
   * @param {string} [dirPath]
   * @returns {string[]}
   */
  function listRefTree(ref, dirPath = "") {
    assertRepoInitialized("listRefTree");
    const validRef = requireNonEmptyString(ref, "ref");
    if (typeof dirPath !== "string") {
      throw new TypeError("dirPath 必须为字符串");
    }
    const cleanDir = normalizePosixPath(dirPath)
      .replace(/^(?:\.\/|\/)+/, "")
      .replace(/\/+$/, "");
    const treeSpec = cleanDir.length > 0 ? `${validRef}:${cleanDir}` : validRef;

    const result = execGit(["ls-tree", "-r", "-z", treeSpec]);
    if (!result.error && result.status === 0) {
      if (result.stdout.length === 0) {
        return [];
      }
      const entries = [];
      for (const record of result.stdout.split("\0")) {
        if (record.length === 0) {
          continue;
        }
        const tabIndex = record.indexOf("\t");
        if (tabIndex <= 0) {
          continue;
        }
        const meta = record.slice(0, tabIndex).trim().split(/\s+/);
        const entryPath = record.slice(tabIndex + 1);
        const mode = meta[0];
        const type = meta[1];
        if (type === "blob" && (mode === "100644" || mode === "100755")) {
          entries.push(entryPath);
        } else {
          // 非普通文件（如 120000 符号链接或 160000 子模块）附加非法前缀，确保被顶层白名单拦截
          entries.push(`nonfile:${mode}:${entryPath}`);
        }
      }
      return entries.sort(compareCodePoint);
    }

    if (
      !result.error &&
      matchesAny(result.stderr, GIT_OBJECT_MISSING_PATTERNS)
    ) {
      return [];
    }

    assertGitOk(result, `git ls-tree ${treeSpec}`);
    return [];
  }

  /**
   * 获取工作区简明状态文本，无变更时返回空字符串。
   * @returns {string}
   */
  function statusPorcelain() {
    assertRepoInitialized("statusPorcelain");
    const result = assertGitOk(
      execGit(["-c", "core.quotepath=false", "status", "--porcelain", "-uall"]),
      "git status --porcelain",
    );
    return result.stdout.trimEnd();
  }

  /**
   * 将镜像仓库内全部增删改纳入暂存区。
   */
  function addAll() {
    assertRepoInitialized("addAll");
    assertGitOk(execGit(["add", "-A"]), "git add -A");
  }

  /**
   * 提交已暂存变更并返回新的 HEAD SHA。
   * @param {string} message
   * @returns {string}
   */
  function commit(message) {
    assertRepoInitialized("commit");
    const validMessage = requireNonEmptyString(message, "message");
    assertGitOk(execGit(["commit", "-m", validMessage]), "git commit");
    const sha = getHeadSha();
    if (!sha) {
      throw new Error("git commit 后未能读取有效 HEAD SHA");
    }
    return sha;
  }

  /**
   * 以非强推方式推送主分支到 origin。
   * @param {{ setUpstream?: boolean, timeoutMs?: number }} [options]
   * @returns {{ ok: true, stdout: string, stderr: string } | { ok: false, errorType: string, stderr: string }}
   */
  function pushMain(options = {}) {
    assertRepoInitialized("pushMain");
    const setUpstream = Boolean(options?.setUpstream);
    const timeoutMs = resolveTimeoutMs(
      options?.timeoutMs,
      config.gitRemoteTimeoutMs,
      DEFAULT_GIT_REMOTE_TIMEOUT_MS,
      "gitRemoteTimeoutMs",
    );

    const args = setUpstream
      ? ["push", "-u", "origin", branch]
      : ["push", "origin", branch];
    const result = execGit(args, { isRemote: true, timeout: timeoutMs });
    if (result.error || result.status !== 0) {
      const { errorType, stderr } = classifyRemoteFailure(result);
      return {
        ok: false,
        errorType,
        stderr,
      };
    }
    return {
      ok: true,
      stdout: result.stdout.trim(),
      stderr: result.stderr.trim(),
    };
  }

  /**
   * 将工作区与索引硬重置到指定引用，并清理未追踪文件与目录。
   * @param {string} ref
   */
  function resetHardAndClean(ref) {
    assertRepoInitialized("resetHardAndClean");
    const validRef = requireNonEmptyString(ref, "ref");
    assertGitOk(execGit(["reset", "--hard", validRef]), `git reset --hard ${validRef}`);
    assertGitOk(execGit(["clean", "-fd"]), "git clean -fd");
  }

  /**
   * 将本地主分支强制切齐到 origin/<branch> 并清理未追踪残留。
   */
  function checkoutForceMainFromOrigin() {
    assertRepoInitialized("checkoutForceMainFromOrigin");
    assertGitOk(
      execGit(["checkout", "-f", "-B", branch, `origin/${branch}`]),
      `git checkout -f -B ${branch} origin/${branch}`,
    );
    assertGitOk(execGit(["clean", "-fd"]), "git clean -fd");
  }

  /**
   * 撤销本地主分支引用、清空索引并删除工作区除 .git 外全部文件，回到 unborn 状态。
   */
  function resetUnbornMain() {
    assertRepoInitialized("resetUnbornMain");
    assertGitOk(
      execGit(["update-ref", "-d", `refs/heads/${branch}`]),
      `git update-ref -d refs/heads/${branch}`,
    );
    assertGitOk(
      execGit(["symbolic-ref", "HEAD", `refs/heads/${branch}`]),
      `git symbolic-ref HEAD refs/heads/${branch}`,
    );
    assertGitOk(
      execGit(["rm", "-rf", "--cached", "--ignore-unmatch", "."]),
      "git rm -rf --cached --ignore-unmatch .",
    );

    const entries = fs.readdirSync(repoDir);
    for (const entry of entries) {
      if (entry === ".git") {
        continue;
      }
      fs.rmSync(path.join(repoDir, entry), { recursive: true, force: true });
    }
  }

  /**
   * 静默容错执行 git gc --auto，失败仅记日志不抛异常。
   * @returns {{ ok: boolean, stderr?: string }}
   */
  function gcAuto() {
    try {
      assertRepoInitialized("gcAuto");
      const result = execGit(["-c", "gc.autoDetach=false", "gc", "--auto"], {
        timeout: DEFAULT_GC_TIMEOUT_MS,
      });
      if (result.error || result.status !== 0) {
        const stderr = extractErrorText(result);
        logger?.warn?.("git_gc_auto_failed", {
          status: result.status,
          stderr,
        });
        return { ok: false, stderr };
      }
      return { ok: true };
    } catch (err) {
      const stderr = err instanceof Error ? err.message : String(err);
      logger?.warn?.("git_gc_auto_failed", { stderr });
      return { ok: false, stderr };
    }
  }

  return {
    testSsh,
    initRepo,
    ensureRemoteAndIdentity,
    checkAndHealIndexLock,
    lsRemoteHeads,
    fetchMain,
    getHeadSha,
    getRemoteMainSha,
    isAncestor,
    readRefFile,
    listRefTree,
    statusPorcelain,
    addAll,
    commit,
    pushMain,
    resetHardAndClean,
    checkoutForceMainFromOrigin,
    resetUnbornMain,
    gcAuto,
  };
}
