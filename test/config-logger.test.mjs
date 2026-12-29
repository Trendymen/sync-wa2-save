import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_CONFIG,
  GITEE_KNOWN_HOSTS_LINE,
  createDefaultConfig,
  detectSystemGitPaths,
  inferGitRoot,
  loadConfig,
  validateConfig,
} from "../src/config.mjs";
import { createLogger, sanitizeLogText } from "../src/logger.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// 创建临时测试目录并在测试结束后自动清理
function makeTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wa2-sync-t1-"));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

test("导出常量与 createDefaultConfig 提供完整默认配置", () => {
  assert.equal(
    GITEE_KNOWN_HOSTS_LINE,
    "gitee.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIEKxHSJ7084RmkJ4YdEi5tngynE8aZe2uEoVVsB/OvYN",
  );
  assert.equal(Object.isFrozen(DEFAULT_CONFIG), true);
  assert.equal(Object.isFrozen(DEFAULT_CONFIG.gameProcesses), true);

  const customRoot = path.join("D:\\", "mock-workspace");
  const defaults = createDefaultConfig(customRoot);
  assert.equal(defaults.pcBackupRoot, path.join(customRoot, ".runtime", "backups"));
  assert.equal(defaults.repoDir, path.join(customRoot, ".runtime", "save-repo"));
  assert.equal(defaults.stateFile, path.join(customRoot, ".runtime", "state.json"));
  assert.equal(defaults.lockFile, path.join(customRoot, ".runtime", "sync.lock"));
  assert.equal(defaults.logDir, path.join(customRoot, ".runtime", "logs"));
  assert.equal(
    defaults.knownHostsPath,
    path.join(customRoot, ".runtime", "ssh", "known_hosts"),
  );
  assert.equal(defaults.keepBackups, 10);
  assert.equal(defaults.lockWaitTimeoutMs, 15000);
  assert.equal(defaults.lockStaleTimeoutMs, 120000);
  assert.deepEqual(defaults.gameProcesses, ["WA2.exe", "WA2_JP.exe"]);

  // config.example.json 应与示例工作区默认配置逐字段一致且通过校验
  const exampleRaw = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, "config.example.json"), "utf8"),
  );
  assert.deepEqual(exampleRaw, createDefaultConfig("C:\\path\\to\\sync-wa2-save"));
  const exampleConfig = loadConfig({
    configPath: path.join(REPO_ROOT, "config.example.json"),
    env: {},
  });
  assert.deepEqual(exampleConfig.gameProcesses, ["WA2.exe", "WA2_JP.exe"]);
  assert.equal(exampleConfig.keepBackups, 10);
});

test("loadConfig 处理 null/非法 configPath 与忽略原型污染危险键", (t) => {
  const tempDir = makeTempDir(t);
  const fallbackUndefined = loadConfig({ workspaceRoot: tempDir, env: {} });
  assert.equal(fallbackUndefined.repoDir, path.join(tempDir, ".runtime", "save-repo"));

  const fallbackNull = loadConfig({ configPath: null, workspaceRoot: tempDir, env: {} });
  assert.equal(fallbackNull.repoDir, path.join(tempDir, ".runtime", "save-repo"));

  assert.throws(
    () => loadConfig({ configPath: "", workspaceRoot: tempDir, env: {} }),
    /configPath/,
  );
  assert.throws(
    () => loadConfig({ configPath: "   ", workspaceRoot: tempDir, env: {} }),
    /configPath/,
  );
  assert.throws(
    () => loadConfig({ configPath: 123, workspaceRoot: tempDir, env: {} }),
    /configPath/,
  );
  assert.throws(
    () =>
      loadConfig({
        configPath: path.join(tempDir, "missing.json"),
        env: {},
        workspaceRoot: tempDir,
      }),
    { code: "ENOENT" },
  );

  const dangerousPath = path.join(tempDir, "dangerous.json");
  fs.writeFileSync(
    dangerousPath,
    '{"__proto__":{"polluted":true},"constructor":{"bad":1},"prototype":{"bad":2},"keepBackups":12}',
    "utf8",
  );
  const safeLoaded = loadConfig({
    configPath: dangerousPath,
    workspaceRoot: tempDir,
    env: {},
  });
  assert.equal(safeLoaded.keepBackups, 12);
  assert.equal(Object.getPrototypeOf(safeLoaded), Object.prototype);
  assert.equal(Object.hasOwn(safeLoaded, "__proto__"), false);
  assert.equal(Object.hasOwn(safeLoaded, "constructor"), false);
  assert.equal(Object.hasOwn(safeLoaded, "prototype"), false);
  assert.equal({}.polluted, undefined);
});

test("loadConfig 从临时 JSON 读取配置并补齐缺失默认值", (t) => {
  const tempDir = makeTempDir(t);
  const configPath = path.join(tempDir, "config.json");
  fs.writeFileSync(
    configPath,
    JSON.stringify({
      remoteUrl: "git@gitee.com:example-user/custom-wa2.git",
      pcSaveDir: path.join(tempDir, "saves"),
    }),
    "utf8",
  );

  const loaded = loadConfig({
    configPath,
    env: {},
    workspaceRoot: tempDir,
  });

  assert.equal(loaded.remoteUrl, "git@gitee.com:example-user/custom-wa2.git");
  assert.equal(loaded.pcSaveDir, path.join(tempDir, "saves"));
  assert.equal(loaded.keepBackups, 10);
  assert.equal(loaded.debounceMs, 4000);
  assert.equal(loaded.branch, "main");
  assert.equal(loaded.lockWaitTimeoutMs, 15000);
  assert.equal(loaded.lockStaleTimeoutMs, 120000);
  assert.equal(loaded.repoDir, path.join(tempDir, ".runtime", "save-repo"));
  assert.deepEqual(loaded.gameProcesses, ["WA2.exe", "WA2_JP.exe"]);
});

test("WA2_SYNC_SSH_KEY_PATH 环境变量覆盖 sshKeyPath 且不修改磁盘文件", (t) => {
  const tempDir = makeTempDir(t);
  const configPath = path.join(tempDir, "config.json");
  const diskKeyPath = "C:\\Users\\YourUser\\.ssh\\id_rsa";
  const envKeyPath = path.join(tempDir, ".runtime", "ssh", "id_rsa");
  const rawJson = JSON.stringify({ sshKeyPath: diskKeyPath }, null, 2);
  fs.writeFileSync(configPath, rawJson, "utf8");

  const overridden = loadConfig({
    configPath,
    env: { WA2_SYNC_SSH_KEY_PATH: envKeyPath },
    workspaceRoot: tempDir,
  });
  assert.equal(overridden.sshKeyPath, envKeyPath);
  assert.equal(fs.readFileSync(configPath, "utf8"), rawJson);

  // 空或纯空白环境变量不得覆盖配置中的 sshKeyPath
  const unchanged = loadConfig({
    configPath,
    env: { WA2_SYNC_SSH_KEY_PATH: "   " },
    workspaceRoot: tempDir,
  });
  assert.equal(unchanged.sshKeyPath, diskKeyPath);
});

test("validateConfig 拒绝非法参数", () => {
  const base = createDefaultConfig();

  assert.throws(() => validateConfig({ ...base, keepBackups: 0 }), /keepBackups/);
  assert.throws(() => validateConfig({ ...base, keepBackups: -3 }), /keepBackups/);
  assert.throws(() => validateConfig({ ...base, keepBackups: 1.5 }), /keepBackups/);
  assert.throws(() => validateConfig({ ...base, keepBackups: Number.NaN }), /keepBackups/);
  assert.throws(() => validateConfig({ ...base, debounceMs: -1 }), /debounceMs/);
  assert.throws(
    () => validateConfig({ ...base, debounceMs: Number.POSITIVE_INFINITY }),
    /debounceMs/,
  );
  assert.throws(() => validateConfig({ ...base, remoteUrl: "" }), /remoteUrl/);
  assert.throws(() => validateConfig({ ...base, remoteUrl: "   " }), /remoteUrl/);
  assert.throws(() => validateConfig({ ...base, gameProcesses: [] }), /gameProcesses/);
  assert.throws(
    () => validateConfig({ ...base, gameProcesses: "WA2.exe" }),
    /gameProcesses/,
  );
  assert.throws(
    () => validateConfig({ ...base, gameProcesses: ["WA2.exe", ""] }),
    /gameProcesses/,
  );
  assert.throws(
    () => validateConfig({ ...base, networkRetryBaseMs: 20000, networkRetryMaxMs: 10000 }),
    /networkRetryMaxMs/,
  );
});

test("sanitizeLogText 自动屏蔽私钥块与令牌类敏感片段", () => {
  const pemBlock = [
    "before",
    "-----BEGIN OPENSSH PRIVATE KEY-----",
    "b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQ==",
    "FAKE_PRIVATE_KEY_BODY_LINE_2",
    "-----END OPENSSH PRIVATE KEY-----",
    "after",
  ].join("\n");

  const sanitizedPem = sanitizeLogText(pemBlock);
  assert.equal(sanitizedPem.includes("BEGIN OPENSSH PRIVATE KEY"), false);
  assert.equal(sanitizedPem.includes("FAKE_PRIVATE_KEY_BODY_LINE_2"), false);
  assert.equal(sanitizedPem.includes("[REDACTED_PRIVATE_KEY]"), true);
  assert.equal(sanitizedPem.includes("before"), true);
  assert.equal(sanitizedPem.includes("after"), true);

  const truncatedPem = "err: -----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA_FAKE";
  const sanitizedTruncated = sanitizeLogText(truncatedPem);
  assert.equal(sanitizedTruncated.includes("MIIEowIBAAKCAQEA_FAKE"), false);
  assert.equal(sanitizedTruncated.includes("[REDACTED_PRIVATE_KEY]"), true);

  const tokenText = [
    "gho_FakeToken123456789",
    "url=https://gitee.com/api?token=secretValue99&access_token=xyz987",
    '{"private_token":"jsonSecret42"}',
    "GITEE_TOKEN=envGiteeSecret01",
    "SSH_PASSPHRASE=envPassphrase02",
    "USER_PASSWORD=envUserPass03",
    "X-Api-Key: headerApiSecret04",
    "private-token: headerPrivateTok05",
    'token="abc\\"defSecret06"',
    "password='x\\'ySecret07'",
    "Authorization: Bearer eyJhbGciOiJIUzI1NiJ9",
    "Authorization: Basic dXNlcjpzZWNyZXQ5OQ==",
    "http://:onlyPassword123@gitee.com/repo.git",
    "https://user:urlPass456@gitee.com/repo.git",
  ].join(" ");
  const sanitizedTokens = sanitizeLogText(tokenText);
  for (const leaked of [
    "gho_FakeToken123456789",
    "secretValue99",
    "xyz987",
    "jsonSecret42",
    "envGiteeSecret01",
    "envPassphrase02",
    "envUserPass03",
    "headerApiSecret04",
    "headerPrivateTok05",
    "defSecret06",
    "ySecret07",
    "eyJhbGciOiJIUzI1NiJ9",
    "dXNlcjpzZWNyZXQ5OQ==",
    "onlyPassword123",
    "urlPass456",
  ]) {
    assert.equal(sanitizedTokens.includes(leaked), false, `不应泄露: ${leaked}`);
  }
  assert.equal(sanitizedTokens.includes("http://[REDACTED]@gitee.com/repo.git"), true);
  assert.equal(sanitizedTokens.includes("Basic [REDACTED]"), true);

  // 正常的 SSH 仓库地址、文件名与路径字段不应被误伤
  const safeText =
    "sync git@gitee.com:example-user/wa2-saves.git file=Sys.sav sshKeyPath=C:\\Users\\YourUser\\.ssh\\id_rsa";
  assert.equal(sanitizeLogText(safeText), safeText);
});

test("createLogger 脱敏结构化敏感键名、Buffer、Error.cause、Invalid Date 与循环引用", () => {
  const chunks = [];
  const consoleStream = new Writable({
    write(chunk, _encoding, callback) {
      chunks.push(chunk.toString("utf8"));
      callback();
    },
  });

  const logger = createLogger({ consoleStream });
  const circular = { name: "node" };
  circular.self = circular;

  const fullBytes = Buffer.from("XX-----BEGIN RSA PRIVATE KEY-----\nUINT8_SECRET\n-----END RSA PRIVATE KEY-----YY");
  const slicedView = new Uint8Array(fullBytes.buffer, fullBytes.byteOffset + 2, fullBytes.length - 4);
  const rootCause = new Error("cause with token=nestedCauseSecret88");
  const topErr = new Error("top failure", { cause: rootCause });

  logger.error("structured_audit", {
    token: "plainToken01",
    access_token: "plainAccess02",
    private_token: "plainPrivate03",
    password: "plainPassword04",
    passphrase: "plainPassphrase05",
    secret: "plainSecret06",
    privateKey: "plainPrivKey07",
    apiKey: "plainApiKey08",
    authorization: "rawAuthValue09",
    cookie: "sid=plainCookie10",
    credential: "plainCred11",
    sshKeyPath: "C:\\Users\\YourUser\\.ssh\\id_rsa",
    knownHostsPath: "C:\\path\\to\\sync-wa2-save\\.runtime\\ssh\\known_hosts",
    tokenCount: 3,
    hasToken: true,
    rawBuf: Buffer.from(
      "-----BEGIN OPENSSH PRIVATE KEY-----\nBUF_SECRET_BODY\n-----END OPENSSH PRIVATE KEY-----",
    ),
    rawUint8: slicedView,
    badDate: new Date("not-a-date"),
    err: topErr,
    circular,
  });

  const output = chunks.join("");
  for (const leaked of [
    "plainToken01",
    "plainAccess02",
    "plainPrivate03",
    "plainPassword04",
    "plainPassphrase05",
    "plainSecret06",
    "plainPrivKey07",
    "plainApiKey08",
    "rawAuthValue09",
    "plainCookie10",
    "plainCred11",
    "BUF_SECRET_BODY",
    "UINT8_SECRET",
    "nestedCauseSecret88",
  ]) {
    assert.equal(output.includes(leaked), false, `结构化日志不应泄露: ${leaked}`);
  }

  const record = JSON.parse(output.trim());
  assert.equal(record.data.token, "[REDACTED]");
  assert.equal(record.data.access_token, "[REDACTED]");
  assert.equal(record.data.private_token, "[REDACTED]");
  assert.equal(record.data.password, "[REDACTED]");
  assert.equal(record.data.passphrase, "[REDACTED]");
  assert.equal(record.data.secret, "[REDACTED]");
  assert.equal(record.data.privateKey, "[REDACTED]");
  assert.equal(record.data.apiKey, "[REDACTED]");
  assert.equal(record.data.authorization, "[REDACTED]");
  assert.equal(record.data.cookie, "[REDACTED]");
  assert.equal(record.data.credential, "[REDACTED]");
  assert.equal(record.data.sshKeyPath, "C:\\Users\\YourUser\\.ssh\\id_rsa");
  assert.equal(
    record.data.knownHostsPath,
    "C:\\path\\to\\sync-wa2-save\\.runtime\\ssh\\known_hosts",
  );
  assert.equal(record.data.tokenCount, 3);
  assert.equal(record.data.hasToken, true);
  assert.equal(record.data.rawBuf, "[REDACTED_PRIVATE_KEY]");
  assert.equal(record.data.rawUint8, "[REDACTED_PRIVATE_KEY]");
  assert.equal(record.data.badDate, "Invalid Date");
  assert.equal(record.data.err.cause.message, "cause with token=[REDACTED]");
  assert.equal(record.data.circular.self, "[Circular]");
});

test("createLogger 按 UTF-8 字节数在中文多字节跨界时正确轮转", (t) => {
  const tempDir = makeTempDir(t);
  const logFile = path.join(tempDir, "logs", "utf8.log");
  const rotatedFile = `${logFile}.1`;

  // 单条含 26 个汉字的 JSONL 字符数约 122，但 UTF-8 字节数约 174
  const maxBytes = 260;
  const logger = createLogger({ logFile, maxBytes });
  const zhText = "白色相簿二存档同步测试日志记录中文内容验证字节统计边界";

  logger.info("zh_line_1", { msg: zhText });
  const sizeAfterFirst = fs.statSync(logFile).size;
  assert.equal(fs.existsSync(rotatedFile), false);
  assert.ok(sizeAfterFirst > 150 && sizeAfterFirst < maxBytes);

  // 第 2 条总字符数 <= maxBytes 但总 UTF-8 字节数 > maxBytes，应按字节数触发轮转
  logger.info("zh_line_2", { msg: zhText });
  assert.equal(fs.existsSync(rotatedFile), true);
  const rotatedRaw = fs.readFileSync(rotatedFile, "utf8");
  const mainRaw = fs.readFileSync(logFile, "utf8");
  assert.ok(rotatedRaw.length + mainRaw.length <= maxBytes);
  assert.ok(
    Buffer.byteLength(rotatedRaw, "utf8") + Buffer.byteLength(mainRaw, "utf8") > maxBytes,
  );
  assert.equal(JSON.parse(rotatedRaw.trim()).event, "zh_line_1");
  assert.equal(JSON.parse(mainRaw.trim()).event, "zh_line_2");

  // 第 3 条再次轮转，验证 Windows 下已存在 .1 时覆盖轮转正常
  logger.info("zh_line_3", { msg: zhText });
  assert.equal(JSON.parse(fs.readFileSync(rotatedFile, "utf8").trim()).event, "zh_line_2");
  assert.equal(JSON.parse(fs.readFileSync(logFile, "utf8").trim()).event, "zh_line_3");
});

test("createLogger 写入脱敏 JSONL 并在超过 maxBytes 时轮转到 .1 备份文件", (t) => {
  const tempDir = makeTempDir(t);
  const logFile = path.join(tempDir, "logs", "daemon.log");
  const rotatedFile = `${logFile}.1`;
  const streamChunks = [];
  const consoleStream = new Writable({
    write(chunk, _encoding, callback) {
      streamChunks.push(chunk.toString("utf8"));
      callback();
    },
  });

  const logger = createLogger({
    logFile,
    maxBytes: 260,
    consoleStream,
  });

  logger.info("sync_start", {
    remote: "git@gitee.com:example-user/wa2-saves.git",
    leak: "gho_FakeLeakToken0001",
  });
  logger.warn("auth_warn", {
    nested: {
      url: "https://gitee.com/repo?token=topSecretVal",
    },
  });
  logger.error("ssh_error", {
    err: new Error("-----BEGIN PRIVATE KEY-----\nFAKE_BODY\n-----END PRIVATE KEY-----"),
    detail: "padding_text_to_trigger_rotation_0123456789",
  });
  logger.info("sync_after_rotate", {
    step: 4,
    detail: "final_entry_after_rotation_0123456789",
  });

  assert.equal(fs.existsSync(logFile), true);
  assert.equal(fs.existsSync(rotatedFile), true);

  const mainContent = fs.readFileSync(logFile, "utf8");
  const rotatedContent = fs.readFileSync(rotatedFile, "utf8");
  const combinedText = `${rotatedContent}${mainContent}${streamChunks.join("")}`;

  // 所有输出通道均不得泄露敏感片段
  assert.equal(combinedText.includes("gho_FakeLeakToken0001"), false);
  assert.equal(combinedText.includes("topSecretVal"), false);
  assert.equal(combinedText.includes("FAKE_BODY"), false);

  const mainLines = mainContent.trim().split("\n").map((line) => JSON.parse(line));
  const rotatedLines = rotatedContent.trim().split("\n").map((line) => JSON.parse(line));

  assert.ok(mainLines.length >= 1);
  assert.ok(rotatedLines.length >= 1);
  assert.equal(mainLines.at(-1).event, "sync_after_rotate");
  assert.equal(mainLines.at(-1).level, "info");
  assert.match(mainLines.at(-1).timestamp, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  assert.equal(streamChunks.length, 4);
});

test("detectSystemGitPaths 与 inferGitRoot 覆盖非标准 Windows 安装、多候选、POSIX 与失败回退", () => {
  // 1) Windows Scoop shim：通过 --exec-path 推导真实安装根及同源 ssh.exe
  {
    const existing = new Set([
      "C:\\Users\\Demo\\scoop\\shims\\git.exe",
      "C:\\Users\\Demo\\scoop\\apps\\git\\current\\bin\\git.exe",
      "C:\\Users\\Demo\\scoop\\apps\\git\\current\\usr\\bin\\ssh.exe",
    ]);
    const res = detectSystemGitPaths({
      platform: "win32",
      existsSync: (p) => existing.has(p),
      realpathSync: (p) => p,
      spawnSyncFn: (cmd, args) => {
        if (cmd === "where.exe" && args[0] === "git") {
          return { status: 0, stdout: "C:\\Users\\Demo\\scoop\\shims\\git.exe\r\n" };
        }
        if (cmd === "C:\\Users\\Demo\\scoop\\shims\\git.exe" && args[0] === "--exec-path") {
          return {
            status: 0,
            stdout: "C:/Users/Demo/scoop/apps/git/current/mingw64/libexec/git-core\n",
          };
        }
        return { status: 1, stdout: "" };
      },
    });
    assert.equal(res.gitExe, "C:\\Users\\Demo\\scoop\\apps\\git\\current\\bin\\git.exe");
    assert.equal(res.sshExe, "C:\\Users\\Demo\\scoop\\apps\\git\\current\\usr\\bin\\ssh.exe");
  }

  // 2) Windows 多候选：首项无配套 ssh.exe 时继续探测，优先选择带同源 ssh.exe 的 mingw64 安装
  {
    const existing = new Set([
      "D:\\Wrapper\\bin\\git.exe",
      "D:\\PortableGit\\mingw64\\bin\\git.exe",
      "D:\\PortableGit\\bin\\git.exe",
      "D:\\PortableGit\\usr\\bin\\ssh.exe",
    ]);
    assert.equal(
      inferGitRoot("D:\\PortableGit\\mingw64\\bin\\git.exe", {
        platform: "win32",
        realpathSync: (p) => p,
      }),
      "D:\\PortableGit",
    );
    const res = detectSystemGitPaths({
      platform: "win32",
      existsSync: (p) => existing.has(p),
      realpathSync: (p) => p,
      spawnSyncFn: (cmd, args) => {
        if (cmd === "where.exe" && args[0] === "git") {
          return {
            status: 0,
            stdout: "D:\\Wrapper\\bin\\git.exe\r\nD:\\PortableGit\\mingw64\\bin\\git.exe\r\n",
          };
        }
        return { status: 1, stdout: "" };
      },
    });
    assert.equal(res.gitExe, "D:\\PortableGit\\bin\\git.exe");
    assert.equal(res.sshExe, "D:\\PortableGit\\usr\\bin\\ssh.exe");
  }

  // 3) POSIX：同目录与 /usr/bin/ssh 缺失时回退 which ssh，全部失败时返回 POSIX 路径而非 Windows 路径
  {
    const existing = new Set(["/opt/homebrew/bin/git", "/opt/openssh/bin/ssh"]);
    const posixRes = detectSystemGitPaths({
      platform: "darwin",
      existsSync: (p) => existing.has(p),
      spawnSyncFn: (cmd, args) => {
        if (cmd === "which" && args[0] === "git") {
          return { status: 0, stdout: "/opt/homebrew/bin/git\n" };
        }
        if (cmd === "which" && args[0] === "ssh") {
          return { status: 0, stdout: "/opt/openssh/bin/ssh\n" };
        }
        return { status: 1, stdout: "" };
      },
    });
    assert.equal(posixRes.gitExe, "/opt/homebrew/bin/git");
    assert.equal(posixRes.sshExe, "/opt/openssh/bin/ssh");

    const posixFallback = detectSystemGitPaths({
      platform: "linux",
      existsSync: () => false,
      spawnSyncFn: () => ({ status: 1, stdout: "" }),
    });
    assert.equal(posixFallback.gitExe, "/usr/bin/git");
    assert.equal(posixFallback.sshExe, "/usr/bin/ssh");
  }

  // 4) Windows 全部探测失败时回退默认占位路径
  {
    const winFallback = detectSystemGitPaths({
      platform: "win32",
      existsSync: () => false,
      spawnSyncFn: () => ({ status: 1, stdout: "" }),
    });
    assert.equal(winFallback.gitExe, DEFAULT_CONFIG.gitExe);
    assert.equal(winFallback.sshExe, DEFAULT_CONFIG.sshExe);
  }
});
