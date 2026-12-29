import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { isMainModule } from "../src/cli.mjs";
import { GITEE_KNOWN_HOSTS_LINE, loadConfig } from "../src/config.mjs";

const DEFAULT_WORKSPACE_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

/** 锁定单一官方源的两个 F-Droid 包名，确保 Termux 与 Termux:Widget 签名一致。 */
export const FDROID_PACKAGES = Object.freeze([
  "com.termux",
  "com.termux.widget",
]);

const FDROID_API_BASE = "https://f-droid.org/api/v1/packages/";
const FDROID_REPO_BASE = "https://f-droid.org/repo/";
const DEFAULT_STAGING_DIR = "/sdcard/Download/.wa2_sync_setup";
const DEFAULT_DOWNLOAD_DIR = "/sdcard/Download";
const APK_FILENAME_REGEX = /^[A-Za-z0-9._-]+\.apk$/;
const SAFE_ANDROID_SDCARD_PATH_REGEX = /^\/sdcard\/[A-Za-z0-9._/-]+$/;
const SHA256_HEX_REGEX = /^[0-9a-f]{64}$/i;

const MOBILE_SCRIPT_REL_PATHS = [
  path.join("mobile", "wa2-sync-common.sh"),
  path.join("mobile", "termux-bootstrap.sh"),
  path.join("mobile", "shortcuts", "WA2-拉取存档.sh"),
  path.join("mobile", "shortcuts", "WA2-上传存档.sh"),
];

const USAGE_TEXT = [
  "用法: node scripts/setup-android.mjs [选项]",
  "",
  "选项:",
  "  --prepare-only       仅生成离线准备目录 .runtime/android-bundle/（不含私钥）",
  "  --download-apks      从 F-Droid 官方源同源下载 Termux 与 Termux:Widget APK",
  "  --cleanup            立即删除手机 /sdcard/Download/.wa2_sync_setup/ 中转目录",
  "  --verify-clean       核查手机 /sdcard/Download/ 已无中转目录及私钥残留",
  "  --device <serial>    指定目标 ADB 设备序列号",
  "  --config <path>      指定 PC 端配置文件路径",
  "  --help, -h           显示此帮助信息",
  "",
].join("\n");

// 校验下载链接严格归属 F-Droid 官方仓库，防止与 GitHub Release 或第三方源混装
function assertFdroidRepoUrl(rawUrl) {
  if (typeof rawUrl !== "string" || rawUrl.trim().length === 0) {
    throw new Error("APK 下载地址为空，拒绝非 F-Droid 来源");
  }
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`非法的 F-Droid APK 地址: ${rawUrl}`);
  }
  if (
    parsed.protocol !== "https:" ||
    parsed.hostname !== "f-droid.org" ||
    !parsed.pathname.startsWith("/repo/")
  ) {
    throw new Error(`拒绝混源或非 F-Droid 官方仓库地址: ${rawUrl}`);
  }
  const fileName = parsed.pathname.slice("/repo/".length);
  if (
    fileName.includes("/") ||
    fileName.includes("..") ||
    !APK_FILENAME_REGEX.test(fileName)
  ) {
    throw new Error(`F-Droid APK 文件名非法: ${fileName}`);
  }
  return { normalizedUrl: parsed.toString(), fileName };
}

// 校验最终响应 URL 严格为 HTTPS 且位于 F-Droid 官方域名白名单，拒绝 HTTP 降级与第三方跳转
function assertFdroidResponseUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`非法的 APK 响应地址: ${String(rawUrl)}`);
  }
  const host = parsed.hostname.toLowerCase();
  if (parsed.protocol !== "https:") {
    throw new Error(`拒绝非 HTTPS 降级下载链接: ${rawUrl}`);
  }
  if (host !== "f-droid.org" && !host.endsWith(".f-droid.org")) {
    throw new Error(`拒绝跳转到非 F-Droid 官方域名: ${rawUrl}`);
  }
}

// 校验字节缓冲符合 ZIP/APK 文件头魔数 PK\x03\x04
function isValidApkMagic(buffer) {
  return (
    Buffer.isBuffer(buffer) &&
    buffer.length >= 4 &&
    buffer[0] === 0x50 &&
    buffer[1] === 0x4b &&
    buffer[2] === 0x03 &&
    buffer[3] === 0x04
  );
}

// 规范化可选 SHA-256 预期摘要，提供非法格式时直接报错
function normalizeExpectedSha256(rawHash, label) {
  if (rawHash == null || rawHash === "") {
    return null;
  }
  if (typeof rawHash !== "string" || !SHA256_HEX_REGEX.test(rawHash.trim())) {
    throw new Error(`${label} 的预期 SHA-256 摘要格式非法: ${String(rawHash)}`);
  }
  return rawHash.trim().toLowerCase();
}

// 校验手机端存储路径，严格白名单防止空格、反斜杠、通配符或路径穿越
function assertSafeStagingDir(stagingDir) {
  if (
    typeof stagingDir !== "string" ||
    !SAFE_ANDROID_SDCARD_PATH_REGEX.test(stagingDir) ||
    stagingDir.includes("..") ||
    stagingDir.includes("//") ||
    stagingDir.endsWith("/")
  ) {
    throw new Error(`非法的手机中转目录路径: ${String(stagingDir)}`);
  }
  return stagingDir;
}

// 默认 ADB 命令执行器
function defaultExecAdb(args, options = {}) {
  const adbExe = options.adbExe ?? "adb";
  const res = spawnSync(adbExe, args, {
    encoding: "utf8",
    windowsHide: true,
    timeout: options.timeoutMs ?? 120000,
  });
  return {
    status: res.status ?? (res.error ? 1 : 0),
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? (res.error ? res.error.message : ""),
    error: res.error ?? null,
  };
}

// 解析 adb devices 输出中的在线设备序列号列表
function parseOnlineDevices(stdout) {
  const devices = [];
  for (const rawLine of String(stdout ?? "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("List of devices")) {
      continue;
    }
    const parts = line.split(/\s+/);
    if (parts.length >= 2 && parts[1] === "device") {
      devices.push(parts[0]);
    }
  }
  return devices;
}

// 根据在线列表与用户指定 serial 解析目标设备；无在线设备返回 null
function selectOnlineDevice(execAdb, requestedDevice) {
  const res = execAdb(["devices"]);
  if (!res || res.status !== 0) {
    return null;
  }
  const online = parseOnlineDevices(res.stdout);
  if (online.length === 0) {
    return null;
  }
  if (requestedDevice) {
    return online.includes(requestedDevice) ? requestedDevice : null;
  }
  if (online.length === 1) {
    return online[0];
  }
  throw new Error(
    `检测到多台在线 ADB 设备 (${online.join(", ")})，请通过 --device <serial> 指定目标设备`,
  );
}

// 递归清除离线准备目录中任何误残留的私钥文件
function removeStalePrivateKeys(dir) {
  if (!fs.existsSync(dir)) {
    return;
  }
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      removeStalePrivateKeys(full);
    } else if (/^id_rsa(\.|$)/i.test(entry.name) || /^id_ed25519(\.|$)/i.test(entry.name)) {
      fs.rmSync(full, { force: true });
    }
  }
}

// 构造纯 LF 的手机端 config.env 模板（绝不含 PC 路径或私钥内容）
function buildMobileConfigTemplate(config) {
  return [
    `REMOTE_URL="${config.remoteUrl}"`,
    `BRANCH="${config.branch}"`,
    'SAVE_DIR="/sdcard/Documents/WA2Drama/save/WHITE ALBUM2 Extended Edition"',
    'BACKUP_ROOT="/sdcard/Documents/WA2Drama"',
    'SSH_KEY="$HOME/.ssh/id_rsa"',
    'KNOWN_HOSTS="$HOME/.ssh/known_hosts"',
    `GIT_AUTHOR_NAME="${config.gitAuthorName}"`,
    `GIT_AUTHOR_EMAIL="${config.gitAuthorEmail}"`,
    'AUTO_LAUNCH_GAME="0"',
    `KEEP_BACKUPS="${config.keepBackups}"`,
    "",
  ].join("\n");
}

// 构造离线部署说明文档（不含密钥或敏感凭据）
function buildDeployReadme(stagingDir) {
  return [
    "《白色相簿2》Android 端 Termux 离线部署说明",
    "==========================================",
    "",
    "1. 同签名 APK 约束",
    "   - com.termux 与 com.termux.widget 必须统一使用 F-Droid 官方源（https://f-droid.org/repo/）构建版本。",
    "   - 禁止与 Google Play 或 GitHub Release 混装，否则 sharedUserId 签名不一致会导致快捷图标无法运行。",
    "",
    "2. 本离线目录安全约束",
    "   - 本目录（.runtime/android-bundle/）严格不包含 SSH 私钥 id_rsa。",
    "   - 仅当手机通过 ADB 在线连接并运行 node scripts/setup-android.mjs 时，",
    "     工具才会直接从本机 config.sshKeyPath 临时推往手机中转目录。",
    "",
    "3. 在线一键部署步骤",
    "   1) 确认 PC 已完成首次 init 与 push（Gitee main 分支已就绪）；",
    "   2) 连接 Android 手机并开启 USB 调试，在 PC 运行：",
    "      node scripts/setup-android.mjs --download-apks",
    "   3) 在手机打开 Termux，按提示先授权：",
    "      - 执行 termux-setup-storage 并授予「所有文件访问权限（MANAGE_EXTERNAL_STORAGE）」",
    "      - 在系统设置为 Termux 授予「显示在其他应用上层 / 后台弹出界面」权限",
    "   4) 在 Termux 运行初始化命令（第 1 步立即移入私钥并删除中转目录）：",
    `      bash ${stagingDir}/termux-bootstrap.sh`,
    "   5) 在手机桌面添加两个 Termux:Widget 1x1 图标（WA2-拉取存档.sh / WA2-上传存档.sh）；",
    "   6) 回到 PC 执行残留核查：",
    "      node scripts/setup-android.mjs --verify-clean",
    "",
    "4. 中途取消或失败兜底清理",
    "   - 若在手机未执行 bootstrap 前中止部署，请在 PC 立即运行：",
    "     node scripts/setup-android.mjs --cleanup",
    "",
  ].join("\n");
}

// 在本地 apks 目录查找匹配指定包名的最新有效 APK 文件（兼容 ABI 后缀文件名）
function findLocalApkForPackage(apkDir, pkg) {
  if (!fs.existsSync(apkDir)) {
    return null;
  }
  const escaped = pkg.replace(/\./g, "\\.");
  const pattern = new RegExp(`^${escaped}_([A-Za-z0-9._-]+)\\.apk$`);
  const matched = [];
  for (const entry of fs.readdirSync(apkDir, { withFileTypes: true })) {
    if (!entry.isFile()) {
      continue;
    }
    const m = pattern.exec(entry.name);
    if (!m) {
      continue;
    }
    const filePath = path.join(apkDir, entry.name);
    try {
      const head = fs.readFileSync(filePath).subarray(0, 4);
      if (!isValidApkMagic(head)) {
        continue;
      }
    } catch {
      continue;
    }
    const verMatch = /^(\d+)/.exec(m[1]);
    matched.push({
      versionCode: verMatch ? Number.parseInt(verMatch[1], 10) : 0,
      fileName: entry.name,
      filePath,
    });
  }
  if (matched.length === 0) {
    return null;
  }
  matched.sort((a, b) => {
    if (b.versionCode !== a.versionCode) {
      return b.versionCode - a.versionCode;
    }
    return b.fileName.localeCompare(a.fileName);
  });
  return matched[0].filePath;
}

/**
 * 从 F-Droid 官方 API v1 解析指定包的推荐 APK 下载信息，并严格校验来源。
 * 拒绝白名单之外的包名与非 https://f-droid.org/repo/ 混源链接。
 * @param {string} pkg
 * @param {typeof fetch} [fetchFn]
 * @returns {Promise<{ packageName: string, versionName: string, versionCode: number, fileName: string, url: string, source: "f-droid" }>}
 */
export async function resolveFdroidApkInfo(pkg, fetchFn = globalThis.fetch) {
  if (!FDROID_PACKAGES.includes(pkg)) {
    throw new Error(`不支持的包名 (${String(pkg)})，仅允许 F-Droid 官方白名单包: ${FDROID_PACKAGES.join(", ")}`);
  }
  if (typeof fetchFn !== "function") {
    throw new TypeError("fetchFn 必须为函数");
  }

  const apiUrl = `${FDROID_API_BASE}${pkg}`;
  const response = await fetchFn(apiUrl);
  if (!response?.ok) {
    throw new Error(`请求 F-Droid API 失败 (${pkg}): HTTP ${response?.status ?? "UNKNOWN"}`);
  }

  const data = await response.json();
  if (!data || typeof data !== "object") {
    throw new Error(`F-Droid API 返回无效 JSON (${pkg})`);
  }
  if (data.packageName && data.packageName !== pkg) {
    throw new Error(`F-Droid API 返回包名不匹配: 期望 ${pkg}，实际 ${data.packageName}`);
  }
  if (!Array.isArray(data.packages) || data.packages.length === 0) {
    throw new Error(`F-Droid API 未返回可用版本列表 (${pkg})`);
  }

  const validPackages = data.packages.filter(
    (item) => item && typeof item === "object" && Number.isInteger(item.versionCode) && item.versionCode > 0,
  );
  if (validPackages.length === 0) {
    throw new Error(`F-Droid API 版本条目缺少有效 versionCode (${pkg})`);
  }

  let selected = validPackages.find((item) => item.versionCode === data.suggestedVersionCode);
  if (!selected) {
    selected = [...validPackages].sort((a, b) => b.versionCode - a.versionCode)[0];
  }

  let candidateUrl;
  const explicitUrl = selected.url ?? selected.apkUrl;
  if (typeof explicitUrl === "string" && explicitUrl.trim().length > 0) {
    candidateUrl = explicitUrl.trim();
  } else if (typeof selected.apkName === "string" && selected.apkName.trim().length > 0) {
    const apkName = selected.apkName.trim();
    if (!APK_FILENAME_REGEX.test(apkName)) {
      throw new Error(`F-Droid apkName 非法: ${apkName}`);
    }
    candidateUrl = `${FDROID_REPO_BASE}${apkName}`;
  } else {
    candidateUrl = `${FDROID_REPO_BASE}${pkg}_${selected.versionCode}.apk`;
  }

  const { normalizedUrl, fileName } = assertFdroidRepoUrl(candidateUrl);

  let expectedSha256 = null;
  if (selected.sha256 != null) {
    expectedSha256 = normalizeExpectedSha256(selected.sha256, pkg);
  } else if (selected.hash != null) {
    const hashType =
      typeof selected.hashType === "string"
        ? selected.hashType.trim().toLowerCase()
        : "sha256";
    if (hashType === "sha256") {
      expectedSha256 = normalizeExpectedSha256(selected.hash, pkg);
    }
  }

  return {
    packageName: pkg,
    versionName: String(selected.versionName ?? selected.versionCode),
    versionCode: selected.versionCode,
    fileName,
    url: normalizedUrl,
    source: "f-droid",
    expectedSha256,
  };
}

/**
 * 统一从 F-Droid 官方源下载 Termux 与 Termux:Widget APK 到目标目录。
 * 下载前先全部校验同源合法性，下载与缓存复用均校验 HTTPS/F-Droid 域名、ZIP 魔数及可选 SHA-256。
 * @param {string} apkDir
 * @param {{ fetchFn?: typeof fetch, resolveInfoFn?: typeof resolveFdroidApkInfo, packages?: readonly string[], force?: boolean, expectedHashes?: Record<string, string> }} [deps]
 * @returns {Promise<{ source: "f-droid", apkDir: string, apks: Array<object> }>}
 */
export async function downloadFdroidApks(apkDir, deps = {}) {
  if (typeof apkDir !== "string" || apkDir.trim().length === 0) {
    throw new Error("apkDir 必须为非空路径");
  }
  const fetchFn = deps.fetchFn ?? globalThis.fetch;
  const resolveInfoFn = deps.resolveInfoFn ?? resolveFdroidApkInfo;
  const packages = deps.packages ?? FDROID_PACKAGES;
  const force = Boolean(deps.force);
  const expectedHashes = deps.expectedHashes ?? {};

  if (!Array.isArray(packages) || packages.length === 0) {
    throw new Error("packages 必须为非空数组");
  }

  // 第一阶段：全部解析并校验均严格来自 F-Droid 官方源，防止混源部分落盘
  const resolvedList = [];
  for (const pkg of packages) {
    if (!FDROID_PACKAGES.includes(pkg)) {
      throw new Error(`拒绝下载白名单外的包: ${String(pkg)}`);
    }
    const info = await resolveInfoFn(pkg, fetchFn);
    if (!info || info.source !== "f-droid") {
      throw new Error(`拒绝混源 APK (${pkg}): source 必须为 f-droid`);
    }
    const { normalizedUrl, fileName } = assertFdroidRepoUrl(info.url);
    const expectedSha256 = normalizeExpectedSha256(
      expectedHashes[pkg] ?? info.expectedSha256 ?? info.sha256 ?? info.hash,
      pkg,
    );
    resolvedList.push({
      ...info,
      url: normalizedUrl,
      fileName,
      expectedSha256,
    });
  }

  // 第二阶段：校验缓存或下载，校验 HTTPS/官方域名、ZIP 魔数与摘要后原子落盘
  fs.mkdirSync(apkDir, { recursive: true });
  const apks = [];

  for (const info of resolvedList) {
    const destPath = path.join(apkDir, info.fileName);
    if (!force && fs.existsSync(destPath)) {
      const existing = fs.readFileSync(destPath);
      const existingSha = crypto.createHash("sha256").update(existing).digest("hex");
      const magicOk = isValidApkMagic(existing);
      const hashOk = !info.expectedSha256 || existingSha === info.expectedSha256;
      if (magicOk && hashOk) {
        apks.push({
          ...info,
          filePath: destPath,
          size: existing.length,
          sha256: existingSha,
          reused: true,
        });
        continue;
      }
      // 本地缓存已损坏或摘要失配，清除后重新下载
      fs.rmSync(destPath, { force: true });
    }

    const res = await fetchFn(info.url);
    if (!res?.ok) {
      throw new Error(`下载 F-Droid APK 失败 (${info.fileName}): HTTP ${res?.status ?? "UNKNOWN"}`);
    }
    if (typeof res.url === "string" && res.url.length > 0) {
      assertFdroidResponseUrl(res.url);
    }

    const bytes = Buffer.from(await res.arrayBuffer());
    if (!isValidApkMagic(bytes)) {
      throw new Error(`下载内容不是有效的 APK/ZIP 文件（缺少 PK 魔数）: ${info.fileName}`);
    }

    const actualSha = crypto.createHash("sha256").update(bytes).digest("hex");
    if (info.expectedSha256 && actualSha !== info.expectedSha256) {
      throw new Error(
        `APK SHA-256 校验失败 (${info.fileName}): 期望 ${info.expectedSha256}，实际 ${actualSha}`,
      );
    }

    const tmpPath = `${destPath}.${process.pid}.${crypto.randomUUID()}.tmp`;
    try {
      fs.writeFileSync(tmpPath, bytes);
      fs.renameSync(tmpPath, destPath);
    } catch (err) {
      fs.rmSync(tmpPath, { force: true });
      throw err;
    }

    apks.push({
      ...info,
      filePath: destPath,
      size: bytes.length,
      sha256: actualSha,
      reused: false,
    });
  }

  return {
    source: "f-droid",
    apkDir,
    apks,
  };
}

/**
 * 生成离线准备目录 .runtime/android-bundle/（含脚本、known_hosts、配置模板与说明）。
 * 严禁写入或保留私钥 id_rsa。
 * @param {{ workspaceRoot?: string, configPath?: string, config?: Record<string, unknown>, bundleDir?: string, downloadApks?: boolean, stagingDir?: string, env?: Record<string, string | undefined>, fetchFn?: typeof fetch, resolveInfoFn?: typeof resolveFdroidApkInfo }} [options]
 * @returns {Promise<{ bundleDir: string, files: string[], apks: Array<object>, hasPrivateKey: false }>}
 */
export async function prepareAndroidBundle(options = {}) {
  const workspaceRoot = options.workspaceRoot ?? DEFAULT_WORKSPACE_ROOT;
  const config =
    options.config ??
    loadConfig({
      configPath: options.configPath,
      workspaceRoot,
      env: options.env,
    });
  const stagingDir = assertSafeStagingDir(options.stagingDir ?? DEFAULT_STAGING_DIR);
  const bundleDir =
    options.bundleDir ?? path.join(workspaceRoot, ".runtime", "android-bundle");
  const scriptsDir = path.join(bundleDir, "scripts");
  const apkDir = path.join(bundleDir, "apks");

  fs.mkdirSync(scriptsDir, { recursive: true });
  fs.mkdirSync(apkDir, { recursive: true });

  // 清除任何可能误残留的私钥文件
  removeStalePrivateKeys(bundleDir);

  const writtenFiles = [];
  for (const relPath of MOBILE_SCRIPT_REL_PATHS) {
    const srcPath = path.join(workspaceRoot, relPath);
    if (!fs.existsSync(srcPath)) {
      throw new Error(`缺少手机端脚本源文件: ${srcPath}`);
    }
    const content = fs.readFileSync(srcPath, "utf8").replace(/\r\n/g, "\n");
    const dstPath = path.join(scriptsDir, path.basename(relPath));
    fs.writeFileSync(dstPath, content, "utf8");
    writtenFiles.push(dstPath);
  }

  const knownHostsPath = path.join(bundleDir, "known_hosts");
  fs.writeFileSync(knownHostsPath, `${GITEE_KNOWN_HOSTS_LINE}\n`, "utf8");
  writtenFiles.push(knownHostsPath);

  const configTemplatePath = path.join(bundleDir, "config.env.template");
  fs.writeFileSync(configTemplatePath, buildMobileConfigTemplate(config), "utf8");
  writtenFiles.push(configTemplatePath);

  const readmePath = path.join(bundleDir, "README-DEPLOY.txt");
  fs.writeFileSync(readmePath, buildDeployReadme(stagingDir), "utf8");
  writtenFiles.push(readmePath);

  let apks = [];
  if (options.downloadApks) {
    const downloaded = await downloadFdroidApks(apkDir, {
      fetchFn: options.fetchFn,
      resolveInfoFn: options.resolveInfoFn,
    });
    apks = downloaded.apks;
  }

  // 落盘后再次确认离线目录绝无私钥残留
  removeStalePrivateKeys(bundleDir);

  return {
    bundleDir,
    files: writtenFiles,
    apks,
    hasPrivateKey: false,
  };
}

/**
 * 准备离线包并在检测到在线 ADB 设备时自动安装缺失 APK、推送中转包及临时私钥。
 * 设备离线时仅落盘离线准备目录（不含私钥）并安全返回。
 * @param {{ workspaceRoot?: string, configPath?: string, config?: Record<string, unknown>, bundleDir?: string, device?: string, downloadApks?: boolean, prepareOnly?: boolean, stagingDir?: string, execAdb?: Function, fetchFn?: typeof fetch, resolveInfoFn?: typeof resolveFdroidApkInfo, env?: Record<string, string | undefined> }} [options]
 * @returns {Promise<object>}
 */
export async function deployToAndroid(options = {}) {
  const workspaceRoot = options.workspaceRoot ?? DEFAULT_WORKSPACE_ROOT;
  const config =
    options.config ??
    loadConfig({
      configPath: options.configPath,
      workspaceRoot,
      env: options.env,
    });
  const stagingDir = assertSafeStagingDir(options.stagingDir ?? DEFAULT_STAGING_DIR);
  const execAdb = options.execAdb ?? defaultExecAdb;

  const prepared = await prepareAndroidBundle({
    workspaceRoot,
    config,
    bundleDir: options.bundleDir,
    downloadApks: Boolean(options.downloadApks),
    stagingDir,
    fetchFn: options.fetchFn,
    resolveInfoFn: options.resolveInfoFn,
  });

  const bootstrapCommand = `bash ${stagingDir}/termux-bootstrap.sh`;

  if (options.prepareOnly) {
    return {
      online: false,
      preparedOnly: true,
      device: null,
      bundleDir: prepared.bundleDir,
      stagingDir,
      apks: prepared.apks,
      alreadyInstalled: [],
      installedPackages: [],
      missingPackages: [],
      pushedFiles: [],
      bootstrapCommand,
    };
  }

  const serial = selectOnlineDevice(execAdb, options.device);
  if (!serial) {
    return {
      online: false,
      preparedOnly: false,
      device: null,
      bundleDir: prepared.bundleDir,
      stagingDir,
      apks: prepared.apks,
      alreadyInstalled: [],
      installedPackages: [],
      missingPackages: [],
      pushedFiles: [],
      bootstrapCommand,
      message: "未检测到在线 ADB 设备，已生成离线准备目录（不含私钥），连线后重跑即可推送",
    };
  }

  const runDeviceAdb = (args) => execAdb(["-s", serial, ...args]);
  const apkDir = path.join(prepared.bundleDir, "apks");
  const downloadedByPkg = new Map();
  for (const apkInfo of prepared.apks) {
    if (apkInfo?.packageName && apkInfo?.filePath) {
      downloadedByPkg.set(apkInfo.packageName, apkInfo.filePath);
    }
  }

  const alreadyInstalled = [];
  const installedPackages = [];
  const missingPackages = [];

  for (const pkg of FDROID_PACKAGES) {
    const probe = runDeviceAdb(["shell", "pm", "path", pkg]);
    if (probe.status === 0 && String(probe.stdout ?? "").includes("package:")) {
      alreadyInstalled.push(pkg);
      continue;
    }

    const localApk = downloadedByPkg.get(pkg) ?? findLocalApkForPackage(apkDir, pkg);
    if (!localApk) {
      missingPackages.push(pkg);
      continue;
    }

    const installRes = runDeviceAdb(["install", "-r", localApk]);
    if (installRes.status !== 0) {
      throw new Error(
        `安装 ${pkg} 失败 (${localApk}): ${installRes.stderr || installRes.stdout}`,
      );
    }
    installedPackages.push(pkg);
  }

  // 若手机仍缺少 com.termux，无法立刻执行 bootstrap 转移私钥，拒绝将私钥推送到公共存储
  if (missingPackages.includes("com.termux")) {
    return {
      ok: false,
      online: true,
      preparedOnly: false,
      device: serial,
      bundleDir: prepared.bundleDir,
      stagingDir,
      apks: prepared.apks,
      alreadyInstalled,
      installedPackages,
      missingPackages,
      pushedFiles: [],
      keyPushed: false,
      bootstrapCommand: null,
      message:
        "手机尚未安装同源 F-Droid 版 com.termux 且本次未提供可安装的 APK，已拒绝推送私钥到公共中转目录；请附加 --download-apks 或先装好同源 Termux 后重试",
    };
  }

  if (!fs.existsSync(config.sshKeyPath)) {
    throw new Error(`找不到本机 SSH 私钥，无法临时推送到手机: ${config.sshKeyPath}`);
  }

  // 重建手机临时中转目录并逐项推送，任一步失败立即清理手机中转目录防止残留私钥
  const resetRes = runDeviceAdb(["shell", "rm", "-rf", stagingDir]);
  if (resetRes.status !== 0) {
    throw new Error(`清理旧中转目录失败: ${resetRes.stderr || resetRes.stdout}`);
  }
  const mkdirRes = runDeviceAdb(["shell", "mkdir", "-p", stagingDir]);
  if (mkdirRes.status !== 0) {
    throw new Error(`创建手机中转目录失败: ${mkdirRes.stderr || mkdirRes.stdout}`);
  }

  const pushPairs = [
    ...MOBILE_SCRIPT_REL_PATHS.map((relPath) => {
      const name = path.basename(relPath);
      return [path.join(prepared.bundleDir, "scripts", name), `${stagingDir}/${name}`];
    }),
    [path.join(prepared.bundleDir, "known_hosts"), `${stagingDir}/known_hosts`],
    [
      path.join(prepared.bundleDir, "config.env.template"),
      `${stagingDir}/config.env.template`,
    ],
    // 私钥直接从 config.sshKeyPath 临时推送，绝不经过离线准备目录
    [config.sshKeyPath, `${stagingDir}/id_rsa`],
  ];

  const pushedFiles = [];
  try {
    for (const [localPath, remotePath] of pushPairs) {
      const pushRes = runDeviceAdb(["push", localPath, remotePath]);
      if (pushRes.status !== 0) {
        throw new Error(
          `ADB 推送失败 (${path.basename(localPath)} -> ${remotePath}): ${pushRes.stderr || pushRes.stdout}`,
        );
      }
      pushedFiles.push(remotePath);
    }
  } catch (err) {
    try {
      runDeviceAdb(["shell", "rm", "-rf", stagingDir]);
    } catch {
      // 保留原始推送错误
    }
    throw err;
  }

  return {
    ok: true,
    online: true,
    preparedOnly: false,
    device: serial,
    bundleDir: prepared.bundleDir,
    stagingDir,
    apks: prepared.apks,
    alreadyInstalled,
    installedPackages,
    missingPackages,
    pushedFiles,
    keyPushed: true,
    bootstrapCommand,
  };
}

/**
 * 通过 ADB 强制删除手机公共存储中的临时中转目录，作为取消或失败时的兜底清理。
 * @param {{ device?: string, stagingDir?: string, execAdb?: Function }} [options]
 * @returns {Promise<{ ok: boolean, online: boolean, device: string | null, cleaned: boolean, stagingDir: string, message?: string }>}
 */
export async function cleanupAndroidStaging(options = {}) {
  const stagingDir = assertSafeStagingDir(options.stagingDir ?? DEFAULT_STAGING_DIR);
  const execAdb = options.execAdb ?? defaultExecAdb;

  const serial = selectOnlineDevice(execAdb, options.device);
  if (!serial) {
    return {
      ok: false,
      online: false,
      device: null,
      cleaned: false,
      stagingDir,
      message: "未检测到在线 ADB 设备，无法执行手机端清理",
    };
  }

  const rmRes = execAdb(["-s", serial, "shell", "rm", "-rf", stagingDir]);
  if (rmRes.status !== 0) {
    throw new Error(`清理手机中转目录失败: ${rmRes.stderr || rmRes.stdout}`);
  }

  // 直接传单条 POSIX 测试命令给 adb shell，避免多余 sh -c 经空格拼接破坏语法
  const verifyRes = execAdb([
    "-s",
    serial,
    "shell",
    `[ ! -e "${stagingDir}" ]`,
  ]);
  if (verifyRes.status !== 0) {
    throw new Error(`清理后手机中转目录仍然存在: ${stagingDir}`);
  }

  return {
    ok: true,
    online: true,
    device: serial,
    cleaned: true,
    stagingDir,
  };
}

/**
 * 核实手机 /sdcard/Download/ 下已无临时中转目录及任何 SSH 私钥残留。
 * 仅当命令退出码为 0 且唯一有效输出为 CLEAN 哨兵时判定干净，杜绝空输出假阳性。
 * @param {{ device?: string, stagingDir?: string, downloadDir?: string, execAdb?: Function }} [options]
 * @returns {Promise<{ ok: boolean, online: boolean, device: string | null, clean: boolean, stagingDir: string, findings: string[], message?: string }>}
 */
export async function verifyAndroidClean(options = {}) {
  const stagingDir = assertSafeStagingDir(options.stagingDir ?? DEFAULT_STAGING_DIR);
  const downloadDir = assertSafeStagingDir(options.downloadDir ?? DEFAULT_DOWNLOAD_DIR);
  const execAdb = options.execAdb ?? defaultExecAdb;

  const serial = selectOnlineDevice(execAdb, options.device);
  if (!serial) {
    return {
      ok: false,
      online: false,
      device: null,
      clean: false,
      stagingDir,
      findings: [],
      message: "未检测到在线 ADB 设备，无法执行残留核查",
    };
  }

  // adb shell 本身在远端经 /system/bin/sh -c 执行，直接下发单条规范转义命令串
  const probeScript = [
    "found=0",
    `if [ -e "${stagingDir}" ]; then echo "STAGING_EXISTS:${stagingDir}"; found=1; fi`,
    `for f in "${downloadDir}"/id_rsa* "${downloadDir}"/id_ed25519* "${stagingDir}"/id_rsa* "${stagingDir}"/id_ed25519*; do if [ -e "$f" ]; then echo "KEY_FILE:$f"; found=1; fi; done`,
    'if [ "$found" -eq 0 ]; then echo "CLEAN"; fi',
  ].join("; ");

  const res = execAdb(["-s", serial, "shell", probeScript]);
  if (res.status !== 0) {
    throw new Error(`核查手机残留失败: ${res.stderr || res.stdout}`);
  }

  const lines = String(res.stdout ?? "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  if (lines.length === 1 && lines[0] === "CLEAN") {
    return {
      ok: true,
      online: true,
      device: serial,
      clean: true,
      stagingDir,
      findings: [],
    };
  }

  const findings =
    lines.length === 0
      ? ["EMPTY_PROBE_OUTPUT"]
      : lines.filter((line) => line !== "CLEAN");

  return {
    ok: false,
    online: true,
    device: serial,
    clean: false,
    stagingDir,
    findings: findings.length > 0 ? findings : ["UNEXPECTED_PROBE_OUTPUT"],
  };
}

// 解析命令行参数
function parseArgs(argv) {
  const opts = {
    help: false,
    prepareOnly: false,
    downloadApks: false,
    cleanup: false,
    verifyClean: false,
    device: undefined,
    configPath: undefined,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const token = String(argv[i]);
    if (token === "--help" || token === "-h") {
      opts.help = true;
      continue;
    }
    if (token === "--prepare-only") {
      opts.prepareOnly = true;
      continue;
    }
    if (token === "--download-apks") {
      opts.downloadApks = true;
      continue;
    }
    if (token === "--cleanup") {
      opts.cleanup = true;
      continue;
    }
    if (token === "--verify-clean") {
      opts.verifyClean = true;
      continue;
    }
    if (token === "--device") {
      const next = argv[i + 1];
      if (!next || next.startsWith("-")) {
        throw new Error("选项 --device 缺少设备序列号");
      }
      opts.device = next;
      i += 1;
      continue;
    }
    if (token === "--config") {
      const next = argv[i + 1];
      if (!next || next.startsWith("-")) {
        throw new Error("选项 --config 缺少配置文件路径");
      }
      opts.configPath = next;
      i += 1;
      continue;
    }
    throw new Error(`未知参数: ${token}`);
  }

  return opts;
}

// CLI 主入口
async function runMain(argv) {
  const opts = parseArgs(argv);
  if (opts.help) {
    process.stdout.write(USAGE_TEXT);
    return 0;
  }

  if (opts.cleanup) {
    const res = await cleanupAndroidStaging({ device: opts.device });
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    return res.ok ? 0 : 1;
  }

  if (opts.verifyClean) {
    const res = await verifyAndroidClean({ device: opts.device });
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    return res.ok ? 0 : 1;
  }

  const res = await deployToAndroid({
    configPath: opts.configPath,
    device: opts.device,
    downloadApks: opts.downloadApks,
    prepareOnly: opts.prepareOnly,
  });

  if (res.online && res.ok === false) {
    process.stderr.write(`${res.message}\n`);
    return 1;
  }

  if (res.online) {
    process.stdout.write(
      [
        `ADB 部署完成，设备: ${res.device}`,
        `离线包目录: ${res.bundleDir}`,
        `已安装应用: ${[...res.alreadyInstalled, ...res.installedPackages].join(", ") || "无"}`,
        res.missingPackages.length > 0
          ? `未安装应用（可加 --download-apks 自动下载安装）: ${res.missingPackages.join(", ")}`
          : "应用检查: Termux 与 Termux:Widget 均已就位",
        "",
        "请在手机 Termux 中执行以下初始化命令：",
        `  ${res.bootstrapCommand}`,
        "",
        "完成后请在 PC 运行残留核查：",
        "  node scripts/setup-android.mjs --verify-clean",
        "",
      ].join("\n"),
    );
  } else {
    process.stdout.write(
      [
        `离线部署包已生成: ${res.bundleDir}（不含私钥 id_rsa）`,
        res.apks.length > 0
          ? `已下载 F-Droid APK: ${res.apks.map((item) => item.fileName).join(", ")}`
          : "未下载 APK（可附加 --download-apks 从 F-Droid 官方源同源下载）",
        res.message ?? "当前为 --prepare-only 模式，连线后重跑即可推送到手机",
        "",
      ].join("\n"),
    );
  }

  return 0;
}

if (isMainModule(import.meta.url, process.argv[1])) {
  runMain(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (err) => {
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(`执行失败: ${msg}\n`);
      process.exitCode = 1;
    },
  );
}
