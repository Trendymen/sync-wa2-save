import fs from "node:fs";
import path from "node:path";

import { hashFileSha256, listSaveFiles } from "./save-filter.mjs";

/** PC 备份目录名匹配正则（兼容 13 位历史分钟格式与 15 位秒级格式）。 */
export const PC_BACKUP_DIR_REGEX = /^\d{8}_\d{4}(\d{2})?$/;

/** 手机备份目录名匹配正则（兼容历史分钟格式与秒级格式）。 */
export const MOBILE_BACKUP_DIR_REGEX = /^save_backup_\d{8}_\d{4}(\d{2})?$/;

const DEFAULT_KEEP_BACKUPS = 10;
const MAX_TIMESTAMP_BUMP_SECONDS = 86400;
const TIMESTAMP_TAIL_REGEX = /(\d{8})_(\d{4})(\d{2})?$/;
const TIMESTAMP_ANY_REGEX = /(\d{8})_(\d{4})(\d{2})?/;

// 将数字补齐为两位字符串
function pad2(value) {
  return String(value).padStart(2, "0");
}

// 统一跨平台文件名比较键，避免 Windows 大小写不敏感导致误删刚还原的文件
function normalizeFileKey(name) {
  return process.platform === "win32" ? name.toLowerCase() : name;
}

// 统一跨平台路径比较格式，Windows 下忽略大小写差异
function normalizePathForCompare(targetPath) {
  const resolved = path.resolve(targetPath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

// 解析已存在路径的规范真实路径，不存在时返回 null
function resolveRealPathIfExists(targetPath) {
  try {
    return fs.realpathSync(targetPath);
  } catch (err) {
    if (err?.code === "ENOENT") {
      return null;
    }
    throw err;
  }
}

// 从受管备份目录名提取 14 位数字排序键，12 位分钟格式末尾补 00 秒
function extractTimestampSortKey(dirName) {
  const match =
    TIMESTAMP_TAIL_REGEX.exec(dirName) ?? TIMESTAMP_ANY_REGEX.exec(dirName);
  if (!match) {
    return null;
  }
  const seconds = match[3] ?? "00";
  return `${match[1]}${match[2]}${seconds}`;
}

/**
 * 将日期格式化为本地时间 YYYYMMDD_HHMMSS 字符串。
 * @param {Date} [date]
 * @returns {string}
 */
export function formatBackupTimestamp(date = new Date()) {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) {
    throw new Error("date 必须为有效的 Date 对象");
  }

  const year = String(date.getFullYear()).padStart(4, "0");
  const month = pad2(date.getMonth() + 1);
  const day = pad2(date.getDate());
  const hour = pad2(date.getHours());
  const minute = pad2(date.getMinutes());
  const second = pad2(date.getSeconds());
  return `${year}${month}${day}_${hour}${minute}${second}`;
}

// 在 backupRoot 下按时间戳独占创建目录，同秒撞名时自动递增 1 秒
function createUniqueBackupDir(backupRoot, now, prefix) {
  let candidateMs = now.getTime();
  for (let offset = 0; offset < MAX_TIMESTAMP_BUMP_SECONDS; offset += 1) {
    const dirName = `${prefix}${formatBackupTimestamp(new Date(candidateMs))}`;
    const candidatePath = path.join(backupRoot, dirName);
    try {
      fs.mkdirSync(candidatePath);
      return candidatePath;
    } catch (err) {
      if (err?.code === "EEXIST") {
        candidateMs += 1000;
        continue;
      }
      throw err;
    }
  }
  throw new Error(`无法在 ${backupRoot} 创建唯一时间戳备份目录`);
}

// 转义字符串中的正则元字符，用于按 prefix 构造受管备份目录匹配正则
function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// 构造受管备份目录名正则，未传 pattern 时按 prefix 匹配时间戳目录
function resolveManagedPattern(prefix, pattern) {
  if (pattern !== undefined) {
    if (!(pattern instanceof RegExp)) {
      throw new Error("options.pattern 必须为 RegExp 对象");
    }
    return new RegExp(pattern.source, pattern.flags.replace(/[gy]/g, ""));
  }
  if (prefix === "") {
    return PC_BACKUP_DIR_REGEX;
  }
  return new RegExp(`^${escapeRegExp(prefix)}\\d{8}_\\d{4}(\\d{2})?$`);
}

// 列出 backupRoot 下所有匹配正则的受管备份目录，按时间戳倒序排列
function listManagedBackupDirs(backupRoot, pattern) {
  const safePattern = new RegExp(pattern.source, pattern.flags.replace(/[gy]/g, ""));

  let entries;
  try {
    entries = fs.readdirSync(backupRoot, { withFileTypes: true });
  } catch (err) {
    if (err?.code === "ENOENT") {
      return [];
    }
    throw err;
  }

  const matched = [];
  for (const dirent of entries) {
    if (!dirent.isDirectory() || dirent.isSymbolicLink()) {
      continue;
    }
    if (!safePattern.test(dirent.name)) {
      continue;
    }
    const sortKey = extractTimestampSortKey(dirent.name);
    if (sortKey === null) {
      continue;
    }
    matched.push({ name: dirent.name, sortKey });
  }

  matched.sort((a, b) => {
    if (b.sortKey > a.sortKey) {
      return 1;
    }
    if (b.sortKey < a.sortKey) {
      return -1;
    }
    if (b.name > a.name) {
      return 1;
    }
    if (b.name < a.name) {
      return -1;
    }
    return 0;
  });

  return matched.map((item) => item.name);
}

// 校验指定历史备份目录的顶层 .sav 文件集合、大小与 SHA-256 是否与当前快照完全一致
function matchesBackupSnapshot(saveDir, saveFiles, sourceFiles, candidateDir) {
  try {
    const candidateStat = fs.lstatSync(candidateDir);
    if (!candidateStat.isDirectory() || candidateStat.isSymbolicLink()) {
      return false;
    }

    const candidateRealPath = fs.realpathSync(candidateDir);
    const saveRealPath = resolveRealPathIfExists(saveDir);
    if (
      normalizePathForCompare(candidateDir) === normalizePathForCompare(saveDir) ||
      (saveRealPath !== null &&
        normalizePathForCompare(candidateRealPath) === normalizePathForCompare(saveRealPath))
    ) {
      return false;
    }

    const backupFiles = listSaveFiles(candidateDir);
    if (backupFiles.length !== saveFiles.length) {
      return false;
    }

    for (let i = 0; i < saveFiles.length; i += 1) {
      const name = saveFiles[i];
      if (backupFiles[i] !== name) {
        return false;
      }
      const expected = sourceFiles[name];
      const backupFilePath = path.join(candidateDir, name);
      const backupStat = fs.lstatSync(backupFilePath);
      if (!backupStat.isFile() || backupStat.isSymbolicLink()) {
        return false;
      }
      if (backupStat.size !== expected.size) {
        return false;
      }
      if (hashFileSha256(backupFilePath) !== expected.sha256) {
        return false;
      }
    }

    return true;
  } catch {
    return false;
  }
}

/**
 * 将存档目录顶层 .sav 文件备份到独立时间戳目录，并逐文件校验 SHA-256。
 * 源目录不存在或无 .sav 文件时返回 backupDir: null 且不创建空目录。
 * 启用 deduplicate 时，若与最新一份受管备份完全一致，则直接复用该目录且不新建文件夹。
 * @param {string} saveDir
 * @param {string} backupRoot
 * @param {{ now?: Date, prefix?: string, copyFileSync?: typeof fs.copyFileSync, deduplicate?: boolean, pattern?: RegExp }} [options]
 * @returns {{ backupDir: string | null, files: Record<string, { size: number, sha256: string }>, reused: boolean }}
 */
export function createSaveBackup(saveDir, backupRoot, options = {}) {
  const {
    now = new Date(),
    prefix = "",
    copyFileSync = fs.copyFileSync,
    deduplicate = false,
    pattern,
  } = options;

  if (typeof backupRoot !== "string" || backupRoot.trim().length === 0) {
    throw new Error("backupRoot 必须为非空字符串");
  }
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) {
    throw new Error("options.now 必须为有效的 Date 对象");
  }
  if (typeof prefix !== "string" || /[\\/\0]/.test(prefix) || prefix.includes("..")) {
    throw new Error("options.prefix 必须为不含路径分隔符或相对路径段的字符串");
  }
  if (typeof copyFileSync !== "function") {
    throw new TypeError("options.copyFileSync 必须为函数");
  }
  if (typeof deduplicate !== "boolean") {
    throw new TypeError("options.deduplicate 必须为布尔值");
  }
  const dedupPattern = deduplicate
    ? resolveManagedPattern(prefix, pattern)
    : null;

  const saveFiles = listSaveFiles(saveDir);
  if (saveFiles.length === 0) {
    return {
      backupDir: null,
      files: {},
      reused: false,
    };
  }

  const sourceFiles = {};
  for (const name of saveFiles) {
    const srcPath = path.join(saveDir, name);
    const srcStat = fs.lstatSync(srcPath);
    if (!srcStat.isFile() || srcStat.isSymbolicLink()) {
      throw new Error(`备份源文件不是普通文件: ${name}`);
    }
    sourceFiles[name] = {
      size: srcStat.size,
      sha256: hashFileSha256(srcPath),
    };
  }

  if (deduplicate) {
    const managedDirs = listManagedBackupDirs(backupRoot, dedupPattern);
    if (managedDirs.length > 0) {
      const latestBackupDir = path.join(backupRoot, managedDirs[0]);
      if (matchesBackupSnapshot(saveDir, saveFiles, sourceFiles, latestBackupDir)) {
        return {
          backupDir: latestBackupDir,
          files: sourceFiles,
          reused: true,
        };
      }
    }
  }

  fs.mkdirSync(backupRoot, { recursive: true });
  const backupDir = createUniqueBackupDir(backupRoot, now, prefix);
  const files = {};

  try {
    for (const name of saveFiles) {
      const srcPath = path.join(saveDir, name);
      const destPath = path.join(backupDir, name);
      const expected = sourceFiles[name];

      copyFileSync(srcPath, destPath);

      const destStat = fs.lstatSync(destPath);
      const destHash = hashFileSha256(destPath);
      if (destStat.size !== expected.size || destHash !== expected.sha256) {
        throw new Error(`备份文件校验失败: ${name}`);
      }

      files[name] = {
        size: destStat.size,
        sha256: destHash,
      };
    }
  } catch (err) {
    try {
      fs.rmSync(backupDir, { recursive: true, force: true });
    } catch {
      // 保留原始复制或校验错误，不让清理异常覆盖它
    }
    throw err;
  }

  return {
    backupDir,
    files,
    reused: false,
  };
}

/**
 * 从备份目录恢复 .sav 文件到目标存档目录，并移除不在备份中的新 .sav。
 * 全程不触碰 D3D.ini、SYSTEM.ini、wa2-preload.dat 及其他非 .sav 文件。
 * @param {string | null} backupDir
 * @param {string} saveDir
 * @returns {{ restored: string[], removed: string[] }}
 */
export function restoreFromBackup(backupDir, saveDir) {
  if (typeof saveDir !== "string" || saveDir.trim().length === 0) {
    throw new Error("saveDir 必须为非空字符串");
  }

  const restored = [];
  const removed = [];

  if (backupDir === null) {
    const currentFiles = listSaveFiles(saveDir);
    for (const name of currentFiles) {
      fs.unlinkSync(path.join(saveDir, name));
      removed.push(name);
    }
    return { restored, removed };
  }

  if (typeof backupDir !== "string" || backupDir.trim().length === 0) {
    throw new Error("backupDir 必须为 null 或非空字符串");
  }

  let backupStat;
  try {
    backupStat = fs.lstatSync(backupDir);
  } catch (err) {
    throw new Error(`备份目录不可访问: ${backupDir}`, { cause: err });
  }
  if (backupStat.isSymbolicLink()) {
    throw new Error(`备份路径不能为符号链接: ${backupDir}`);
  }
  if (!backupStat.isDirectory()) {
    throw new Error(`备份路径不是目录: ${backupDir}`);
  }

  const backupRealPath = fs.realpathSync(backupDir);
  const saveRealPath = resolveRealPathIfExists(saveDir);
  if (
    normalizePathForCompare(backupDir) === normalizePathForCompare(saveDir) ||
    (saveRealPath !== null &&
      normalizePathForCompare(backupRealPath) === normalizePathForCompare(saveRealPath))
  ) {
    throw new Error("backupDir 与 saveDir 不能指向同一目录");
  }

  const backupFiles = listSaveFiles(backupDir);
  if (backupFiles.length === 0) {
    throw new Error(`备份目录不包含任何 .sav 文件: ${backupDir}`);
  }
  const backupKeySet = new Set(backupFiles.map(normalizeFileKey));

  fs.mkdirSync(saveDir, { recursive: true });

  for (const name of backupFiles) {
    const srcPath = path.join(backupDir, name);
    const destPath = path.join(saveDir, name);

    const srcStat = fs.lstatSync(srcPath);
    if (!srcStat.isFile() || srcStat.isSymbolicLink()) {
      throw new Error(`备份源文件不是普通文件: ${name}`);
    }
    const expectedHash = hashFileSha256(srcPath);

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

    fs.copyFileSync(srcPath, destPath);

    const actualHash = hashFileSha256(destPath);
    if (actualHash !== expectedHash) {
      throw new Error(`回滚文件校验失败: ${name}`);
    }
    restored.push(name);
  }

  const currentFiles = listSaveFiles(saveDir);
  for (const name of currentFiles) {
    if (!backupKeySet.has(normalizeFileKey(name))) {
      fs.unlinkSync(path.join(saveDir, name));
      removed.push(name);
    }
  }

  return { restored, removed };
}

/**
 * 按时间戳倒序保留最新指定份数的受管备份目录，并删除更旧的目录。
 * 仅处理匹配 pattern 的真实目录，跳过文件、符号链接及不匹配的同级目录。
 * @param {string} backupRoot
 * @param {{ keepBackups?: number, pattern?: RegExp }} [options]
 * @returns {{ kept: string[], deleted: string[] }}
 */
export function pruneOldBackups(backupRoot, options = {}) {
  if (typeof backupRoot !== "string" || backupRoot.trim().length === 0) {
    throw new Error("backupRoot 必须为非空字符串");
  }

  const { keepBackups = DEFAULT_KEEP_BACKUPS, pattern = PC_BACKUP_DIR_REGEX } =
    options;

  if (!Number.isInteger(keepBackups) || keepBackups < 1) {
    throw new Error("keepBackups 必须为大于等于 1 的整数");
  }
  if (!(pattern instanceof RegExp)) {
    throw new Error("pattern 必须为 RegExp 对象");
  }

  const matched = listManagedBackupDirs(backupRoot, pattern);

  const kept = matched.slice(0, keepBackups);
  const deleted = matched.slice(keepBackups);

  for (const dirName of deleted) {
    fs.rmSync(path.join(backupRoot, dirName), { recursive: true, force: true });
  }

  return { kept, deleted };
}
