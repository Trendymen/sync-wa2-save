import fs from "node:fs";
import path from "node:path";

const DEFAULT_MAX_BYTES = 5 * 1024 * 1024;

const PEM_COMPLETE_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const PEM_TRUNCATED_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*/g;
const TOKEN_PREFIX_RE = /\b(?:gh[pousr]_[A-Za-z0-9_]{4,}|github_pat_[A-Za-z0-9_]{4,})\b/g;
const AUTH_SCHEME_RE = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi;
const SECRET_KV_RE =
  /(\b[A-Za-z0-9_-]*(?:token|api[_-]?key|apikey|private[_-]?key|secret|password|passwd|passphrase)["']?\s*[=:]\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s&,;'"`}\]]+)/gi;
const URL_CREDENTIAL_RE =
  /(https?:\/\/)(?:[^:@/\s]+(?::[^@/\s]*)?|:[^@/\s]+)@/gi;

const NON_SECRET_KEY_SUFFIXES = new Set([
  "path",
  "dir",
  "file",
  "count",
  "length",
  "size",
  "bytes",
  "ms",
  "timeout",
  "enabled",
  "disabled",
  "exists",
  "valid",
  "ok",
  "required",
]);
const NON_SECRET_KEY_PREFIXES = new Set([
  "is",
  "has",
  "use",
  "enable",
  "disable",
  "allow",
  "require",
]);
const SENSITIVE_SINGLE_WORDS = new Set([
  "token",
  "secret",
  "secrets",
  "password",
  "passwd",
  "passphrase",
  "apikey",
  "authorization",
  "cookie",
  "cookies",
  "credential",
  "credentials",
]);
const SENSITIVE_KEY_MODIFIERS = new Set([
  "private",
  "api",
  "secret",
  "auth",
  "access",
  "signing",
  "encryption",
]);

// 将驼峰、下划线与连字符键名拆分为小写词元
function splitKeyTokens(key) {
  return String(key)
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

// 判断对象键名是否为敏感凭据字段，排除路径和状态类非凭据字段
function isSensitiveKey(key) {
  const tokens = splitKeyTokens(key);
  if (tokens.length === 0) {
    return false;
  }
  const first = tokens[0];
  const last = tokens[tokens.length - 1];
  if (NON_SECRET_KEY_SUFFIXES.has(last) || NON_SECRET_KEY_PREFIXES.has(first)) {
    return false;
  }
  for (let i = 0; i < tokens.length; i += 1) {
    if (SENSITIVE_SINGLE_WORDS.has(tokens[i])) {
      return true;
    }
    if (tokens[i] === "key" && i > 0 && SENSITIVE_KEY_MODIFIERS.has(tokens[i - 1])) {
      return true;
    }
  }
  return false;
}

// 判断值是否为应直接整值脱敏的标量或二进制视图
function isSensitiveScalarOrBinary(value) {
  return (
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean" ||
    typeof value === "bigint" ||
    Buffer.isBuffer(value) ||
    ArrayBuffer.isView(value)
  );
}

/**
 * 屏蔽日志文本中的私钥块、令牌和凭据片段。
 * @param {string} input
 * @returns {string}
 */
export function sanitizeLogText(input) {
  if (input === null || input === undefined) {
    return "";
  }
  return String(input)
    .replace(PEM_COMPLETE_RE, "[REDACTED_PRIVATE_KEY]")
    .replace(PEM_TRUNCATED_RE, "[REDACTED_PRIVATE_KEY]")
    .replace(TOKEN_PREFIX_RE, "[REDACTED_TOKEN]")
    .replace(AUTH_SCHEME_RE, "$1 [REDACTED]")
    .replace(SECRET_KV_RE, "$1[REDACTED]")
    .replace(URL_CREDENTIAL_RE, "$1[REDACTED]@");
}

// 递归脱敏任意日志数据中的字符串值，避免循环引用导致序列化失败
function sanitizeValue(value, seen = new WeakSet()) {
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
      const result = {
        name: sanitizeLogText(value.name),
        message: sanitizeLogText(value.message),
      };
      if (value.code !== undefined) {
        result.code = sanitizeValue(value.code, seen);
      }
      if (value.cause !== undefined) {
        result.cause = sanitizeValue(value.cause, seen);
      }
      if (value.stack) {
        result.stack = sanitizeLogText(value.stack);
      }
      return result;
    }

    if (Array.isArray(value)) {
      return value.map((item) => sanitizeValue(item, seen));
    }

    const sanitized = {};
    for (const [key, item] of Object.entries(value)) {
      if (item === undefined) {
        continue;
      }
      if (isSensitiveKey(key) && isSensitiveScalarOrBinary(item)) {
        sanitized[key] = "[REDACTED]";
      } else {
        sanitized[key] = sanitizeValue(item, seen);
      }
    }
    return sanitized;
  } finally {
    seen.delete(value);
  }
}

// 读取文件字节大小，文件不存在时返回 0
function getFileSize(filePath) {
  try {
    return fs.statSync(filePath).size;
  } catch (err) {
    if (err?.code === "ENOENT") {
      return 0;
    }
    throw err;
  }
}

// 将主日志重命名为 .1，兼容并发轮转和目标已存在错误
function rotateLogFile(logFile, rotatedFile) {
  try {
    fs.renameSync(logFile, rotatedFile);
  } catch (err) {
    if (err?.code === "ENOENT") {
      return;
    }
    if (err?.code === "EEXIST" || err?.code === "EPERM") {
      fs.rmSync(rotatedFile, { force: true });
      try {
        fs.renameSync(logFile, rotatedFile);
      } catch (retryErr) {
        if (retryErr?.code === "ENOENT") {
          return;
        }
        throw retryErr;
      }
      return;
    }
    throw err;
  }
}

// 同步追加日志行并在体积达到上限前轮转旧文件到 .1
function appendLineWithRotation(logFile, line, maxBytes) {
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  const currentSize = getFileSize(logFile);
  const lineBytes = Buffer.byteLength(line, "utf8");

  if (currentSize > 0 && (currentSize >= maxBytes || currentSize + lineBytes > maxBytes)) {
    rotateLogFile(logFile, `${logFile}.1`);
  }

  fs.appendFileSync(logFile, line, "utf8");
}

/**
 * 创建带脱敏与按体积轮转能力的 JSONL 日志记录器。
 * @param {{ logFile?: string, maxBytes?: number, consoleStream?: import("node:stream").Writable }} [options]
 * @returns {{ info(event: string, data?: unknown): void, warn(event: string, data?: unknown): void, error(event: string, data?: unknown): void }}
 */
export function createLogger(options = {}) {
  const { logFile, maxBytes = DEFAULT_MAX_BYTES, consoleStream } = options;

  if (!Number.isInteger(maxBytes) || maxBytes < 1) {
    throw new Error("maxBytes 必须为大于等于 1 的整数");
  }

  // 组装脱敏后的 JSONL 记录并输出到配置的目标通道
  function writeEntry(level, event, data) {
    const entry = {
      timestamp: new Date().toISOString(),
      level,
      event: sanitizeLogText(event),
    };
    if (data !== undefined) {
      entry.data = sanitizeValue(data);
    }

    const line = `${JSON.stringify(entry)}\n`;
    if (logFile) {
      appendLineWithRotation(logFile, line, maxBytes);
    }
    if (consoleStream) {
      consoleStream.write(line);
    }
  }

  return {
    info(event, data) {
      writeEntry("info", event, data);
    },
    warn(event, data) {
      writeEntry("warn", event, data);
    },
    error(event, data) {
      writeEntry("error", event, data);
    },
  };
}
