import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const DEFAULT_WORKSPACE_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

const DEFAULT_GIT_EXE = "C:\\Program Files\\Git\\bin\\git.exe";
const DEFAULT_SSH_EXE = "C:\\Program Files\\Git\\usr\\bin\\ssh.exe";
const DEFAULT_POSIX_GIT_EXE = "/usr/bin/git";
const DEFAULT_POSIX_SSH_EXE = "/usr/bin/ssh";
const WINDOWS_COMMON_GIT_ROOTS = [
  "C:\\Program Files\\Git",
  "C:\\Program Files (x86)\\Git",
];

/** Gitee ED25519 主机公钥记录。 */
export const GITEE_KNOWN_HOSTS_LINE =
  "gitee.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIEKxHSJ7084RmkJ4YdEi5tngynE8aZe2uEoVVsB/OvYN";

const REQUIRED_STRING_FIELDS = [
  "remoteUrl",
  "branch",
  "pcSaveDir",
  "pcBackupRoot",
  "repoDir",
  "stateFile",
  "lockFile",
  "logDir",
  "gitExe",
  "sshExe",
  "sshKeyPath",
  "knownHostsPath",
  "gitAuthorName",
  "gitAuthorEmail",
];

const INTEGER_FIELD_MIN = {
  debounceMs: 0,
  stabilityChecks: 1,
  stabilityIntervalMs: 0,
  stabilityMaxRetries: 1,
  fallbackScanIntervalMs: 0,
  networkRetryBaseMs: 0,
  networkRetryMaxMs: 0,
  lockWaitTimeoutMs: 0,
  lockStaleTimeoutMs: 1,
  keepBackups: 1,
};

const DANGEROUS_KEYS = new Set(["__proto__", "constructor", "prototype"]);

// 判断值是否为非空普通对象
function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// 按平台路径规则从 git 可执行文件路径或 exec-path 推导安装根目录
function inferGitRootFromDir(dirPath, pathApi) {
  const normalized = pathApi.normalize(dirPath).replace(/[\\/]+$/, "");
  const base = pathApi.basename(normalized).toLowerCase();
  const parent = pathApi.dirname(normalized);
  const parentBase = pathApi.basename(parent).toLowerCase();

  if (base === "git-core" && parentBase === "libexec") {
    const libexecParent = pathApi.dirname(parent);
    const libexecParentBase = pathApi.basename(libexecParent).toLowerCase();
    if (libexecParentBase === "mingw64" || libexecParentBase === "mingw32") {
      return pathApi.dirname(libexecParent);
    }
    return libexecParent;
  }

  if (base === "bin" && (parentBase === "mingw64" || parentBase === "mingw32")) {
    return pathApi.dirname(parent);
  }

  if (base === "cmd" || base === "bin") {
    return parent;
  }

  return normalized;
}

// 校验推导出的路径在目标平台下为有效绝对目录路径
function isValidPlatformAbsolutePath(candidatePath, platform, pathApi) {
  if (typeof candidatePath !== "string" || candidatePath.trim().length === 0) {
    return false;
  }
  if (platform === "win32") {
    return /^[A-Za-z]:[\\/]/.test(candidatePath) || /^\\\\[^\\]+\\[^\\]+/.test(candidatePath);
  }
  return pathApi.isAbsolute(candidatePath);
}

// 解析单行或多行命令定位工具输出的真实存在文件列表
function locateExecutables(command, args, spawnSyncFn, existsSync) {
  const res = spawnSyncFn(command, args, {
    encoding: "utf8",
    windowsHide: true,
    timeout: 3000,
  });
  if (!res || res.status !== 0 || typeof res.stdout !== "string") {
    return [];
  }
  return res.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && existsSync(line));
}

/**
 * 从 git 可执行文件路径推导 Git 安装根目录，兼容符号链接与常见目录布局。
 * @param {string} gitExePath
 * @param {{ platform?: string, realpathSync?: typeof fs.realpathSync }} [options]
 * @returns {string}
 */
export function inferGitRoot(gitExePath, options = {}) {
  const platform = options.platform ?? process.platform;
  const realpathSync = options.realpathSync ?? fs.realpathSync;
  const pathApi = platform === "win32" ? path.win32 : path.posix;

  let effectivePath = gitExePath;
  try {
    const resolved = realpathSync(gitExePath);
    if (typeof resolved === "string" && resolved.trim().length > 0) {
      effectivePath = resolved;
    }
  } catch {
    // 非真实文件或权限受限时沿用原始路径推导
  }

  return inferGitRootFromDir(pathApi.dirname(effectivePath), pathApi);
}

// 在候选 Git 安装根目录下解析配套 git.exe 与 ssh.exe
function resolveWindowsGitPairFromRoot(root, existsSync) {
  const binGit = path.win32.join(root, "bin", "git.exe");
  const cmdGit = path.win32.join(root, "cmd", "git.exe");
  const mingwGit = path.win32.join(root, "mingw64", "bin", "git.exe");
  const gitExe = [binGit, mingwGit, cmdGit].find((item) => existsSync(item)) ?? null;

  const usrSsh = path.win32.join(root, "usr", "bin", "ssh.exe");
  const binSsh = path.win32.join(root, "bin", "ssh.exe");
  const sshExe = [usrSsh, binSsh].find((item) => existsSync(item)) ?? null;

  return { gitExe, sshExe };
}

// 通过 `<git> --exec-path` 推导真实安装根目录（适配 Scoop/Chocolatey 等 shim 包装）
function inferGitRootViaExecPath(gitCandidate, platform, pathApi, spawnSyncFn) {
  const res = spawnSyncFn(gitCandidate, ["--exec-path"], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 3000,
  });
  if (!res || res.status !== 0 || typeof res.stdout !== "string") {
    return null;
  }
  const rawExecPath = res.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);
  if (!rawExecPath || !isValidPlatformAbsolutePath(rawExecPath, platform, pathApi)) {
    return null;
  }
  return inferGitRootFromDir(rawExecPath, pathApi);
}

/**
 * 探测当前机器可用的 git 与 ssh 可执行路径，探测不到时按平台返回默认回退路径。
 * @param {{ platform?: string, spawnSyncFn?: typeof spawnSync, existsSync?: typeof fs.existsSync, realpathSync?: typeof fs.realpathSync }} [options]
 * @returns {{ gitExe: string, sshExe: string }}
 */
export function detectSystemGitPaths(options = {}) {
  const platform = options.platform ?? process.platform;
  const spawnSyncFn = options.spawnSyncFn ?? spawnSync;
  const existsSync = options.existsSync ?? fs.existsSync;
  const realpathSync = options.realpathSync ?? fs.realpathSync;
  const pathApi = platform === "win32" ? path.win32 : path.posix;

  if (platform !== "win32") {
    const gitCandidates = locateExecutables("which", ["git"], spawnSyncFn, existsSync);
    const gitExe = gitCandidates[0] ?? DEFAULT_POSIX_GIT_EXE;
    const sshCandidates = [];
    if (gitCandidates[0]) {
      sshCandidates.push(pathApi.join(pathApi.dirname(gitCandidates[0]), "ssh"));
    }
    sshCandidates.push("/usr/bin/ssh", "/usr/local/bin/ssh");
    let sshExe = sshCandidates.find((item) => existsSync(item)) ?? null;
    if (!sshExe) {
      const locatedSsh = locateExecutables("which", ["ssh"], spawnSyncFn, existsSync);
      sshExe = locatedSsh[0] ?? DEFAULT_POSIX_SSH_EXE;
    }
    return { gitExe, sshExe };
  }

  const gitCandidates = locateExecutables("where.exe", ["git"], spawnSyncFn, existsSync);
  let fallbackGitExe = null;

  for (const candidate of gitCandidates) {
    const roots = new Set();
    roots.add(inferGitRootFromDir(pathApi.dirname(candidate), pathApi));
    roots.add(inferGitRoot(candidate, { platform, realpathSync }));

    let matchedGit = null;
    let matchedSsh = null;
    for (const root of roots) {
      const pair = resolveWindowsGitPairFromRoot(root, existsSync);
      if (!matchedGit && pair.gitExe) {
        matchedGit = pair.gitExe;
      }
      if (!matchedSsh && pair.sshExe) {
        matchedSsh = pair.sshExe;
      }
    }

    if (!matchedSsh) {
      const execRoot = inferGitRootViaExecPath(candidate, platform, pathApi, spawnSyncFn);
      if (execRoot) {
        const pair = resolveWindowsGitPairFromRoot(execRoot, existsSync);
        if (pair.gitExe) {
          matchedGit = pair.gitExe;
        }
        if (pair.sshExe) {
          matchedSsh = pair.sshExe;
        }
      }
    }

    const effectiveGit = matchedGit ?? candidate;
    if (!fallbackGitExe) {
      fallbackGitExe = effectiveGit;
    }
    if (matchedSsh) {
      return {
        gitExe: effectiveGit,
        sshExe: matchedSsh,
      };
    }
  }

  for (const commonRoot of WINDOWS_COMMON_GIT_ROOTS) {
    const pair = resolveWindowsGitPairFromRoot(commonRoot, existsSync);
    if (!fallbackGitExe && pair.gitExe) {
      fallbackGitExe = pair.gitExe;
    }
    if (pair.sshExe) {
      return {
        gitExe: fallbackGitExe ?? pair.gitExe ?? DEFAULT_GIT_EXE,
        sshExe: pair.sshExe,
      };
    }
  }

  const sshCandidates = locateExecutables("where.exe", ["ssh"], spawnSyncFn, existsSync);
  return {
    gitExe: fallbackGitExe ?? DEFAULT_GIT_EXE,
    sshExe: sshCandidates[0] ?? DEFAULT_SSH_EXE,
  };
}

/**
 * 生成指定工作区根目录对应的默认配置对象。
 * @param {string} [workspaceRoot]
 * @returns {Record<string, unknown>}
 */
export function createDefaultConfig(workspaceRoot = DEFAULT_WORKSPACE_ROOT) {
  if (typeof workspaceRoot !== "string" || workspaceRoot.trim().length === 0) {
    throw new Error("workspaceRoot 必须为非空字符串");
  }
  const runtimeDir = path.join(workspaceRoot, ".runtime");
  return {
    remoteUrl: "git@gitee.com:your-username/wa2-saves.git",
    branch: "main",
    pcSaveDir: "C:\\Users\\YourUser\\Documents\\Leaf\\WHITE ALBUM2 Extended Edition",
    pcBackupRoot: path.join(runtimeDir, "backups"),
    repoDir: path.join(runtimeDir, "save-repo"),
    stateFile: path.join(runtimeDir, "state.json"),
    lockFile: path.join(runtimeDir, "sync.lock"),
    logDir: path.join(runtimeDir, "logs"),
    gitExe: DEFAULT_GIT_EXE,
    sshExe: DEFAULT_SSH_EXE,
    sshKeyPath: "C:\\Users\\YourUser\\.ssh\\id_rsa",
    knownHostsPath: path.join(runtimeDir, "ssh", "known_hosts"),
    gitAuthorName: "YourName",
    gitAuthorEmail: "you@example.com",
    debounceMs: 4000,
    stabilityChecks: 2,
    stabilityIntervalMs: 800,
    stabilityMaxRetries: 5,
    fallbackScanIntervalMs: 30000,
    networkRetryBaseMs: 15000,
    networkRetryMaxMs: 300000,
    lockWaitTimeoutMs: 15000,
    lockStaleTimeoutMs: 120000,
    keepBackups: 10,
    gameProcesses: ["WA2.exe", "WA2_JP.exe"],
  };
}

const initialDefaults = createDefaultConfig(DEFAULT_WORKSPACE_ROOT);

/** 只读默认配置快照。 */
export const DEFAULT_CONFIG = Object.freeze({
  ...initialDefaults,
  gameProcesses: Object.freeze([...initialDefaults.gameProcesses]),
});

/**
 * 校验配置字段的类型和取值范围，合法时返回配置副本。
 * @param {Record<string, unknown>} config
 * @returns {Record<string, unknown>}
 */
export function validateConfig(config) {
  if (!isPlainObject(config)) {
    throw new Error("配置必须为普通对象");
  }

  for (const field of REQUIRED_STRING_FIELDS) {
    const value = config[field];
    if (typeof value !== "string" || value.trim().length === 0) {
      throw new Error(`配置项 ${field} 必须为非空字符串`);
    }
  }

  for (const [field, minValue] of Object.entries(INTEGER_FIELD_MIN)) {
    const value = config[field];
    if (!Number.isInteger(value) || value < minValue) {
      throw new Error(`配置项 ${field} 必须为大于等于 ${minValue} 的整数`);
    }
  }

  if (config.networkRetryMaxMs < config.networkRetryBaseMs) {
    throw new Error("配置项 networkRetryMaxMs 不能小于 networkRetryBaseMs");
  }

  if (
    !Array.isArray(config.gameProcesses) ||
    config.gameProcesses.length === 0 ||
    config.gameProcesses.some(
      (item) => typeof item !== "string" || item.trim().length === 0,
    )
  ) {
    throw new Error("配置项 gameProcesses 必须为非空字符串数组");
  }

  return {
    ...config,
    gameProcesses: [...config.gameProcesses],
  };
}

/**
 * 读取配置文件、合并默认值并应用环境变量覆盖。
 * 仅在 env.WA2_SYNC_SSH_KEY_PATH 非空时覆盖 sshKeyPath，不修改磁盘文件。
 * @param {{ configPath?: string, env?: Record<string, string | undefined>, workspaceRoot?: string }} [options]
 * @returns {Record<string, unknown>}
 */
export function loadConfig(options = {}) {
  const workspaceRoot = options.workspaceRoot ?? DEFAULT_WORKSPACE_ROOT;
  const env = options.env ?? process.env;
  const defaults = createDefaultConfig(workspaceRoot);
  const hasExplicitPath = options.configPath != null;
  if (
    hasExplicitPath &&
    (typeof options.configPath !== "string" || options.configPath.trim().length === 0)
  ) {
    throw new Error("options.configPath 必须为非空字符串");
  }
  const configPath = hasExplicitPath
    ? options.configPath
    : path.join(workspaceRoot, ".runtime", "config.json");

  let fileConfig = {};
  try {
    const raw = fs.readFileSync(configPath, "utf8");
    const parsed = JSON.parse(raw);
    if (!isPlainObject(parsed)) {
      throw new Error(`配置文件内容必须为 JSON 对象: ${configPath}`);
    }
    fileConfig = parsed;
  } catch (err) {
    if (!hasExplicitPath && err?.code === "ENOENT") {
      fileConfig = {};
    } else {
      throw err;
    }
  }

  const merged = { ...defaults };
  for (const [key, value] of Object.entries(fileConfig)) {
    if (value !== undefined && !DANGEROUS_KEYS.has(key)) {
      merged[key] = value;
    }
  }

  const envSshKeyPath = env?.WA2_SYNC_SSH_KEY_PATH;
  if (typeof envSshKeyPath === "string" && envSshKeyPath.trim().length > 0) {
    merged.sshKeyPath = envSshKeyPath.trim();
  }

  return validateConfig(merged);
}
