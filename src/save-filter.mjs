import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/** 顶层合法 WA2 存档文件名正则（大小写不敏感）。 */
export const SAVE_FILE_REGEX = /^[^\\/:*?"<>|]+\.sav$/i;

const HASH_CHUNK_BYTES = 64 * 1024;
const CONTROL_CHAR_REGEX = /[\x00-\x1f]/;
const EMPTY_SNAPSHOT_HASH = crypto.createHash("sha256").digest("hex");

// 按 ASCII/UTF-16 码点升序比较字符串，避免受系统区域设置影响
function compareCodePoint(a, b) {
  if (a < b) {
    return -1;
  }
  if (a > b) {
    return 1;
  }
  return 0;
}

/**
 * 判断文件名是否为合法的顶层 .sav 存档文件名。
 * 拒绝路径分隔符、控制字符、非法字符以及非 .sav 后缀。
 * @param {string} name
 * @returns {boolean}
 */
export function isValidSaveFileName(name) {
  if (typeof name !== "string" || name.length === 0) {
    return false;
  }
  if (CONTROL_CHAR_REGEX.test(name)) {
    return false;
  }
  return SAVE_FILE_REGEX.test(name);
}

/**
 * 列出目录顶层所有合法的普通 .sav 存档文件名，并按确定顺序排序。
 * 目录不存在时返回空数组，权限或占用等其他错误照常抛出。
 * @param {string} dir
 * @returns {string[]}
 */
export function listSaveFiles(dir) {
  if (typeof dir !== "string" || dir.trim().length === 0) {
    throw new Error("dir 必须为非空字符串");
  }
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    if (err?.code === "ENOENT") {
      return [];
    }
    throw err;
  }

  const names = [];
  for (const dirent of entries) {
    if (
      dirent.isFile() &&
      !dirent.isSymbolicLink() &&
      isValidSaveFileName(dirent.name)
    ) {
      names.push(dirent.name);
    }
  }

  names.sort(compareCodePoint);
  return names;
}

/**
 * 同步分块计算指定文件的 SHA-256 十六进制摘要。
 * @param {string} filePath
 * @returns {string}
 */
export function hashFileSha256(filePath) {
  const hash = crypto.createHash("sha256");
  const buffer = Buffer.allocUnsafe(HASH_CHUNK_BYTES);
  const fd = fs.openSync(filePath, "r");
  try {
    let bytesRead = 0;
    do {
      bytesRead = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (bytesRead > 0) {
        hash.update(buffer.subarray(0, bytesRead));
      }
    } while (bytesRead > 0);
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest("hex");
}

// 通过单一文件描述符读取普通文件的大小、修改时间与 SHA-256，避免二次打开错位
function readRegularFileSnapshot(filePath) {
  const lstat = fs.lstatSync(filePath);
  if (!lstat.isFile() || lstat.isSymbolicLink()) {
    return null;
  }

  const hash = crypto.createHash("sha256");
  const buffer = Buffer.allocUnsafe(HASH_CHUNK_BYTES);
  const fd = fs.openSync(filePath, "r");
  try {
    const fstat = fs.fstatSync(fd);
    if (!fstat.isFile()) {
      return null;
    }

    let totalBytes = 0;
    let bytesRead = 0;
    do {
      bytesRead = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (bytesRead > 0) {
        totalBytes += bytesRead;
        hash.update(buffer.subarray(0, bytesRead));
      }
    } while (bytesRead > 0);

    return {
      size: totalBytes,
      sha256: hash.digest("hex"),
      mtimeMs: fstat.mtimeMs,
    };
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * 读取目录顶层 .sav 存档快照并计算确定性 snapshotHash。
 * 目录不存在时返回 exists: false 与空文件映射。
 * @param {string} dir
 * @returns {{ exists: boolean, count: number, files: Record<string, { size: number, sha256: string, mtimeMs: number }>, snapshotHash: string }}
 */
export function snapshotSaveDir(dir) {
  if (typeof dir !== "string" || dir.trim().length === 0) {
    throw new Error("dir 必须为非空字符串");
  }
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    if (err?.code === "ENOENT") {
      return {
        exists: false,
        count: 0,
        files: {},
        snapshotHash: EMPTY_SNAPSHOT_HASH,
      };
    }
    throw err;
  }

  const candidates = [];
  for (const dirent of entries) {
    if (
      dirent.isFile() &&
      !dirent.isSymbolicLink() &&
      isValidSaveFileName(dirent.name)
    ) {
      candidates.push(dirent.name);
    }
  }
  candidates.sort(compareCodePoint);

  const files = {};
  const snapshotHasher = crypto.createHash("sha256");
  let count = 0;

  for (const name of candidates) {
    const filePath = path.join(dir, name);
    const entry = readRegularFileSnapshot(filePath);
    if (entry === null) {
      continue;
    }
    files[name] = entry;
    snapshotHasher.update(`${name}:${entry.size}:${entry.sha256}\n`, "utf8");
    count += 1;
  }

  return {
    exists: true,
    count,
    files,
    snapshotHash: snapshotHasher.digest("hex"),
  };
}
