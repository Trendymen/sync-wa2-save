import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

import { DEFAULT_CONFIG, GITEE_KNOWN_HOSTS_LINE } from "../src/config.mjs";
import {
  buildGitSshCommand,
  classifyGitRemoteError,
  classifySshResult,
  createGitClient,
  normalizePosixPath,
  shellQuotePosix,
} from "../src/git-client.mjs";
import { GIT_EXE, SH_EXE, SSH_EXE } from "./helpers/git-tools.mjs";

// 将 ssh -G 输出解析为 key -> values[] 映射，便于离线断言生效配置
function parseSshEffectiveConfig(stdout) {
  const map = new Map();
  for (const rawLine of String(stdout || "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0) {
      continue;
    }
    const spaceIdx = line.indexOf(" ");
    if (spaceIdx <= 0) {
      continue;
    }
    const key = line.slice(0, spaceIdx).toLowerCase();
    const value = line.slice(spaceIdx + 1).trim();
    const list = map.get(key) ?? [];
    list.push(value);
    map.set(key, list);
  }
  return map;
}

// 创建临时目录并在当前测试结束后自动清理
function makeTempDir(t, prefix = "wa2-sync-t3-git-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

// 在指定目录运行真实 git 命令（用于搭建 bare 远端与测试夹具）
function runRawGit(cwd, args, extraEnv = {}) {
  const result = spawnSync(GIT_EXE, args, {
    cwd,
    encoding: "utf8",
    windowsHide: true,
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      ...extraEnv,
    },
  });
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    throw new Error(
      `git ${args.join(" ")} 失败 (exit ${result.status}): ${result.stderr || result.stdout}`,
    );
  }
  return result.stdout;
}

// 创建本地 bare 仓库目录
function createBareRepo(t, parentDir, name = "remote.git", defaultBranch = "main") {
  const bareDir = path.join(parentDir, name);
  fs.mkdirSync(bareDir, { recursive: true });
  runRawGit(bareDir, ["init", "--bare", "-b", defaultBranch]);
  return bareDir;
}

// 构造指向本地临时目录与 bare 仓库的客户端配置
function createLocalClientConfig(tempDir, remoteUrl, overrides = {}) {
  return {
    ...DEFAULT_CONFIG,
    remoteUrl,
    branch: "main",
    repoDir: path.join(tempDir, "save-repo"),
    knownHostsPath: path.join(tempDir, "ssh", "known_hosts"),
    gitExe: GIT_EXE,
    sshExe: SSH_EXE,
    gitAuthorName: "TestUser",
    gitAuthorEmail: "test@example.com",
    lockStaleTimeoutMs: 120000,
    ...overrides,
  };
}

test("normalizePosixPath 与 shellQuotePosix 规范路径并严格转义单引号", () => {
  assert.equal(
    normalizePosixPath("D:\\Tools\\Git\\usr\\bin\\ssh.exe"),
    "D:/Tools/Git/usr/bin/ssh.exe",
  );
  assert.equal(
    normalizePosixPath("C:\\Users\\O'Brien\\My Saves\\id_rsa"),
    "C:/Users/O'Brien/My Saves/id_rsa",
  );
  assert.equal(normalizePosixPath("E:/already/posix"), "E:/already/posix");
  assert.throws(() => normalizePosixPath(null), TypeError);

  assert.equal(shellQuotePosix("simple"), "'simple'");
  assert.equal(shellQuotePosix(""), "''");
  assert.equal(
    shellQuotePosix("C:/Users/O'Brien/My Saves/$HOME `id`"),
    "'C:/Users/O'\\''Brien/My Saves/$HOME `id`'",
  );
  assert.throws(() => shellQuotePosix(123), TypeError);
});

test("buildGitSshCommand 转换含空格和单引号路径并包含固定安全与保活参数", () => {
  const exact = buildGitSshCommand({
    sshExe: "D:\\Tools\\Git\\usr\\bin\\ssh.exe",
    sshKeyPath: "C:\\Users\\YourUser\\.ssh\\id_rsa",
    knownHostsPath: "C:\\path\\to\\sync-wa2-save\\.runtime\\ssh\\known_hosts",
  });
  assert.equal(
    exact,
    "'D:/Tools/Git/usr/bin/ssh.exe' -i 'C:/Users/YourUser/.ssh/id_rsa' -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=yes -o 'UserKnownHostsFile=\"C:/path/to/sync-wa2-save/.runtime/ssh/known_hosts\"' -o ConnectTimeout=15 -o ServerAliveInterval=10 -o ServerAliveCountMax=2",
  );

  const tricky = buildGitSshCommand({
    sshExe: "C:\\Program Files\\O'Brien Git\\usr\\bin\\ssh.exe",
    sshKeyPath: "C:\\Users\\O'Brien\\My Keys\\id_rsa",
    knownHostsPath: "D:\\WA2 Sync\\O'Brien\\known_hosts",
    connectTimeoutSec: 25,
  });
  assert.equal(
    tricky,
    "'C:/Program Files/O'\\''Brien Git/usr/bin/ssh.exe' -i 'C:/Users/O'\\''Brien/My Keys/id_rsa' -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=yes -o 'UserKnownHostsFile=\"D:/WA2 Sync/O'\\''Brien/known_hosts\"' -o ConnectTimeout=25 -o ServerAliveInterval=10 -o ServerAliveCountMax=2",
  );

  assert.throws(
    () =>
      buildGitSshCommand({
        sshExe: "",
        sshKeyPath: "C:\\a",
        knownHostsPath: "C:\\b",
      }),
    /sshExe/,
  );
  assert.throws(
    () =>
      buildGitSshCommand({
        sshExe: "E:\\ssh.exe",
        sshKeyPath: "C:\\a",
        knownHostsPath: 'C:\\bad"path\\known_hosts',
      }),
    /双引号/,
  );
  assert.throws(
    () =>
      buildGitSshCommand({
        sshExe: "E:\\ssh.exe",
        sshKeyPath: 'C:\\bad"key\\id_rsa',
        knownHostsPath: "C:\\b",
      }),
    /双引号/,
  );
  assert.throws(
    () =>
      buildGitSshCommand({
        sshExe: "E:\\ssh.exe",
        sshKeyPath: "C:\\a",
        knownHostsPath: "C:\\b",
        connectTimeoutSec: 0,
      }),
    /connectTimeoutSec/,
  );
});

test("buildGitSshCommand 经真实 MSYS2 sh.exe -c 与 ssh -G 离线解析含空格和单引号路径", (t) => {
  const tempDir = makeTempDir(t, "wa2-sync-t3-sh-");
  const cases = [
    { label: "space-only", subDir: "My Space Dir" },
    { label: "quote-only", subDir: "O'Brien" },
    { label: "space-and-quote", subDir: "O'Brien Space Dir" },
  ];

  for (const item of cases) {
    const dir = path.join(tempDir, item.subDir);
    fs.mkdirSync(dir, { recursive: true });
    const keyPath = path.join(dir, "id_rsa");
    const knownHostsPath = path.join(dir, "known_hosts");
    fs.writeFileSync(keyPath, "dummy-key\n", "utf8");
    fs.writeFileSync(knownHostsPath, `${GITEE_KNOWN_HOSTS_LINE}\n`, "utf8");

    const sshCmd = buildGitSshCommand({
      sshExe: SSH_EXE,
      sshKeyPath: keyPath,
      knownHostsPath,
    });
    const result = spawnSync(SH_EXE, ["-c", `${sshCmd} -G git@gitee.com`], {
      encoding: "utf8",
      windowsHide: true,
    });

    assert.equal(
      result.status,
      0,
      `${item.label} 解析失败: ${result.stderr || result.stdout}`,
    );
    const parsed = parseSshEffectiveConfig(result.stdout);
    assert.deepEqual(parsed.get("userknownhostsfile"), [
      normalizePosixPath(knownHostsPath),
    ]);
    assert.deepEqual(parsed.get("identityfile"), [normalizePosixPath(keyPath)]);
    assert.deepEqual(parsed.get("identitiesonly"), ["yes"]);
    assert.deepEqual(parsed.get("batchmode"), ["yes"]);
    assert.match(parsed.get("stricthostkeychecking")?.[0] ?? "", /^(?:yes|true)$/i);
    assert.deepEqual(parsed.get("connecttimeout"), ["15"]);
    assert.deepEqual(parsed.get("serveraliveinterval"), ["10"]);
    assert.deepEqual(parsed.get("serveralivecountmax"), ["2"]);
  }
});

test("testSsh 直接调用真实 MSYS2 ssh.exe 离线 -G 不吞并仅单引号或含空格路径参数", (t) => {
  const tempDir = makeTempDir(t, "wa2-sync-t3-ssh-");
  const cases = [
    { label: "quote-only", subDir: "O'Brien" },
    { label: "space-only", subDir: "My Space Dir" },
    { label: "space-and-quote", subDir: "O'Brien Space Dir" },
  ];

  for (const item of cases) {
    const dir = path.join(tempDir, item.subDir);
    fs.mkdirSync(dir, { recursive: true });
    const keyPath = path.join(dir, "id_rsa");
    const knownHostsPath = path.join(dir, "known_hosts");
    fs.writeFileSync(keyPath, "dummy-key\n", "utf8");
    fs.writeFileSync(knownHostsPath, `${GITEE_KNOWN_HOSTS_LINE}\n`, "utf8");

    const cfg = createLocalClientConfig(
      tempDir,
      "git@gitee.com:example-user/wa2-saves.git",
      {
        sshExe: SSH_EXE,
        sshKeyPath: keyPath,
        knownHostsPath,
      },
    );

    let capturedResult = null;
    const client = createGitClient(cfg, {
      spawn: (cmd, args, options) => {
        // 将生产代码构造的 -T 替换为离线 -G 后交由真实 ssh.exe 执行验证
        const patchedArgs = args.map((arg) => (arg === "-T" ? "-G" : arg));
        capturedResult = spawnSync(cmd, patchedArgs, options);
        return {
          status: 0,
          stdout: "Hi TestUser! You've successfully authenticated.",
          stderr: "",
        };
      },
    });

    const sshRes = client.testSsh();
    assert.equal(sshRes.ok, true);
    assert.ok(capturedResult);
    assert.equal(
      capturedResult.status,
      0,
      `${item.label} ssh -G 失败: ${capturedResult.stderr || capturedResult.stdout}`,
    );

    const parsed = parseSshEffectiveConfig(capturedResult.stdout);
    assert.deepEqual(parsed.get("identityfile"), [normalizePosixPath(keyPath)]);
    assert.deepEqual(parsed.get("userknownhostsfile"), [
      normalizePosixPath(knownHostsPath),
    ]);
    assert.deepEqual(parsed.get("identitiesonly"), ["yes"]);
    assert.deepEqual(parsed.get("batchmode"), ["yes"]);
    assert.match(parsed.get("stricthostkeychecking")?.[0] ?? "", /^(?:yes|true)$/i);
    assert.deepEqual(parsed.get("connecttimeout"), ["15"]);
    assert.deepEqual(parsed.get("serveraliveinterval"), ["10"]);
    assert.deepEqual(parsed.get("serveralivecountmax"), ["2"]);
  }

  // 拒绝包含双引号的非法私钥或 known_hosts 路径
  const badKeyClient = createGitClient(
    createLocalClientConfig(tempDir, "git@gitee.com:example-user/wa2-saves.git", {
      sshKeyPath: 'C:\\bad"dir\\id_rsa',
    }),
    { spawn: () => ({ status: 0, stdout: "", stderr: "" }) },
  );
  assert.throws(() => badKeyClient.testSsh(), /双引号/);

  const badKhClient = createGitClient(
    createLocalClientConfig(tempDir, "git@gitee.com:example-user/wa2-saves.git", {
      knownHostsPath: 'C:\\bad"dir\\known_hosts',
    }),
    { spawn: () => ({ status: 0, stdout: "", stderr: "" }) },
  );
  assert.throws(() => badKhClient.testSsh(), /双引号/);
});

test("classifySshResult 精准区分成功、私钥权限、主机指纹、认证与网络错误", () => {
  const okRes = classifySshResult(
    0,
    "Hi TestUser(@TestUser)! You've successfully authenticated, but GITEE.COM does not provide shell access.\n",
    "",
  );
  assert.equal(okRes.ok, true);
  assert.equal(okRes.errorCode, "OK");
  assert.match(okRes.message, /successfully authenticated/i);

  // 真实 Gitee 输出含 ANSI 颜色转义码，剥离后应判定成功且摘要不残留转义字符
  const ansiOut =
    "Hi \u001b[36;01mTestUser(@TestUser)\u001b[0m! You've \u001b[32msuccessfully\u001b[0m authenticated, but GITEE.COM does not provide shell access.\n";
  const ansiOkRes = classifySshResult(0, ansiOut, "");
  assert.equal(ansiOkRes.ok, true);
  assert.equal(ansiOkRes.errorCode, "OK");
  assert.equal(ansiOkRes.message.includes("\u001b"), false);
  assert.match(
    ansiOkRes.message,
    /Hi TestUser\(@TestUser\)! You've successfully authenticated/,
  );

  const ansiAuthErr = classifySshResult(
    255,
    "",
    "\u001b[31mgit@gitee.com: Permission denied (publickey).\u001b[0m\n",
  );
  assert.equal(ansiAuthErr.ok, false);
  assert.equal(ansiAuthErr.errorCode, "SSH_AUTH_FAILED");
  assert.equal(ansiAuthErr.message.includes("\u001b"), false);

  // OpenSSH 读密钥失败时常同时尾随 Permission denied (publickey)，必须优先判 SSH_KEY_ACCESS_DENIED
  const loadKeyDenied = classifySshResult(
    255,
    "",
    'Load key "C:/Users/YourUser/.ssh/id_rsa": Permission denied\ngit@gitee.com: Permission denied (publickey).\n',
  );
  assert.equal(loadKeyDenied.ok, false);
  assert.equal(loadKeyDenied.errorCode, "SSH_KEY_ACCESS_DENIED");

  const unprotectedKey = classifySshResult(
    255,
    "",
    "@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@\n@         WARNING: UNPROTECTED PRIVATE KEY FILE!          @\n@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@\nPermissions 0644 for 'C:/Users/YourUser/.ssh/id_rsa' are too open.\ngit@gitee.com: Permission denied (publickey).\n",
  );
  assert.equal(unprotectedKey.ok, false);
  assert.equal(unprotectedKey.errorCode, "SSH_KEY_ACCESS_DENIED");

  const hostKeyFailed = classifySshResult(
    255,
    "",
    "No ED25519 host key is known for gitee.com and you have requested strict checking.\nHost key verification failed.\n",
  );
  assert.equal(hostKeyFailed.ok, false);
  assert.equal(hostKeyFailed.errorCode, "SSH_HOST_KEY_FAILED");

  const authFailed = classifySshResult(
    255,
    "",
    "git@gitee.com: Permission denied (publickey).\n",
  );
  assert.equal(authFailed.ok, false);
  assert.equal(authFailed.errorCode, "SSH_AUTH_FAILED");

  const timeoutErr = classifySshResult(
    255,
    "",
    "ssh: connect to host gitee.com port 22: Connection timed out\n",
  );
  assert.equal(timeoutErr.ok, false);
  assert.equal(timeoutErr.errorCode, "NETWORK_ERROR");

  const dnsErr = classifySshResult(
    255,
    "",
    "ssh: Could not resolve hostname gitee.com: Name or service not known\n",
  );
  assert.equal(dnsErr.ok, false);
  assert.equal(dnsErr.errorCode, "NETWORK_ERROR");

  const spawnErr = classifySshResult(null, "", "spawnSync ETIMEDOUT");
  assert.equal(spawnErr.ok, false);
  assert.equal(spawnErr.errorCode, "NETWORK_ERROR");

  // 退出码 0 但无成功认证标志，不得误判 OK
  const fakeZero = classifySshResult(0, "", "");
  assert.equal(fakeZero.ok, false);
  assert.equal(fakeZero.errorCode, "SSH_AUTH_FAILED");
});

test("classifyGitRemoteError 精准区分非快进、仓库不存在、认证、网络与未知错误", () => {
  assert.equal(
    classifyGitRemoteError(
      "To gitee.com:example-user/wa2-saves.git\n ! [rejected]        main -> main (non-fast-forward)\nerror: failed to push some refs to 'gitee.com:example-user/wa2-saves.git'\n",
    ),
    "NON_FAST_FORWARD",
  );
  assert.equal(
    classifyGitRemoteError(
      "! [rejected] main -> main (fetch first)\nhint: Updates were rejected because the remote contains work that you do not have locally.\n",
    ),
    "NON_FAST_FORWARD",
  );
  assert.equal(
    classifyGitRemoteError(
      "remote: [session-abc] 404 not found!\nfatal: Could not read from remote repository.\n",
    ),
    "REPO_NOT_FOUND",
  );
  assert.equal(
    classifyGitRemoteError(
      "fatal: 'E:/missing/repo.git' does not appear to be a git repository\nfatal: Could not read from remote repository.\n",
    ),
    "REPO_NOT_FOUND",
  );
  assert.equal(
    classifyGitRemoteError(
      "git@gitee.com: Permission denied (publickey).\nfatal: Could not read from remote repository.\n",
    ),
    "AUTH_ERROR",
  );
  assert.equal(
    classifyGitRemoteError(
      "Host key verification failed.\nfatal: Could not read from remote repository.\n",
    ),
    "AUTH_ERROR",
  );
  assert.equal(
    classifyGitRemoteError(
      "remote: Deploy key not found\nfatal: Could not read from remote repository.\n",
    ),
    "AUTH_ERROR",
  );
  assert.equal(
    classifyGitRemoteError(
      "fatal: unable to access 'https://gitee.com/example-user/wa2-saves.git/': The requested URL returned error: 403\n",
    ),
    "AUTH_ERROR",
  );
  assert.equal(
    classifyGitRemoteError("HTTP 401 Unauthorized\n"),
    "AUTH_ERROR",
  );
  assert.equal(
    classifyGitRemoteError("remote: [session-403] unexpected internal fault\n"),
    "UNKNOWN",
  );
  assert.equal(
    classifyGitRemoteError(
      "ssh: connect to host gitee.com port 22: Connection timed out\nfatal: Could not read from remote repository.\n",
    ),
    "NETWORK_ERROR",
  );
  assert.equal(
    classifyGitRemoteError(
      "ssh: Software caused connection abort\nfatal: Could not read from remote repository.\n",
    ),
    "NETWORK_ERROR",
  );
  assert.equal(
    classifyGitRemoteError("fatal: some obscure git failure"),
    "UNKNOWN",
  );
  assert.equal(classifyGitRemoteError(""), "UNKNOWN");
});

test("createGitClient 每次调用附带 safe.directory/身份/天花板目录参数，并仅对 SSH 远端注入 GIT_SSH_COMMAND", (t) => {
  const tempDir = makeTempDir(t);
  const calls = [];
  const fakeSpawn = (cmd, args, options) => {
    calls.push({ cmd, args, options });
    return { status: 0, stdout: "", stderr: "" };
  };

  // 构造宿主环境污染，验证 GIT_DIR / GIT_WORK_TREE 被剥离且设置了 GIT_CEILING_DIRECTORIES
  const prevGitDir = process.env.GIT_DIR;
  const prevGitWorkTree = process.env.GIT_WORK_TREE;
  process.env.GIT_DIR = "C:\\leaked\\.git";
  process.env.GIT_WORK_TREE = "C:\\leaked";
  t.after(() => {
    if (prevGitDir === undefined) {
      delete process.env.GIT_DIR;
    } else {
      process.env.GIT_DIR = prevGitDir;
    }
    if (prevGitWorkTree === undefined) {
      delete process.env.GIT_WORK_TREE;
    } else {
      process.env.GIT_WORK_TREE = prevGitWorkTree;
    }
  });

  // SSH 地址应仅对远端命令注入 GIT_SSH_COMMAND，本地命令不注入
  const sshConfig = createLocalClientConfig(
    tempDir,
    "git@gitee.com:example-user/wa2-saves.git",
  );
  fs.mkdirSync(path.join(sshConfig.repoDir, ".git"), { recursive: true });
  const sshClient = createGitClient(sshConfig, { spawn: fakeSpawn });
  sshClient.lsRemoteHeads();
  sshClient.fetchMain();
  sshClient.pushMain();
  sshClient.statusPorcelain();

  assert.equal(calls.length, 5);
  const expectedSshCmd = buildGitSshCommand({
    sshExe: sshConfig.sshExe,
    sshKeyPath: sshConfig.sshKeyPath,
    knownHostsPath: sshConfig.knownHostsPath,
  });
  const firstCall = calls[0];
  assert.equal(firstCall.cmd, sshConfig.gitExe);
  const expectedSafeDir = normalizePosixPath(path.resolve(sshConfig.repoDir));
  assert.deepEqual(firstCall.args.slice(0, 6), [
    "-c",
    `safe.directory=${expectedSafeDir}`,
    "-c",
    `user.name=${sshConfig.gitAuthorName}`,
    "-c",
    `user.email=${sshConfig.gitAuthorEmail}`,
  ]);
  assert.equal(firstCall.options.env.GIT_TERMINAL_PROMPT, "0");
  assert.equal(firstCall.options.env.GIT_DIR, undefined);
  assert.equal(firstCall.options.env.GIT_WORK_TREE, undefined);
  assert.equal(
    firstCall.options.env.GIT_CEILING_DIRECTORIES,
    path.dirname(path.resolve(sshConfig.repoDir)),
  );
  // calls[0]=ls-remote, calls[1]=fetch, calls[2]=rev-parse(本地), calls[3]=push, calls[4]=status(本地)
  assert.equal(calls[0].options.env.GIT_SSH_COMMAND, expectedSshCmd);
  assert.equal(calls[1].options.env.GIT_SSH_COMMAND, expectedSshCmd);
  assert.equal(calls[2].options.env.GIT_SSH_COMMAND, undefined);
  assert.equal(calls[3].options.env.GIT_SSH_COMMAND, expectedSshCmd);
  assert.equal(calls[4].options.env.GIT_SSH_COMMAND, undefined);

  // ssh:// URL 也应注入 GIT_SSH_COMMAND，且 testSsh 解析端口
  calls.length = 0;
  const sshUrlConfig = createLocalClientConfig(
    tempDir,
    "ssh://git@gitee.com:2222/example-user/wa2-saves.git",
  );
  const sshUrlClient = createGitClient(sshUrlConfig, {
    spawn: (cmd, args, options) => {
      calls.push({ cmd, args, options });
      return {
        status: 0,
        stdout: "Hi TestUser! You've successfully authenticated.",
        stderr: "",
      };
    },
  });
  sshUrlClient.lsRemoteHeads();
  assert.equal(typeof calls[0].options.env.GIT_SSH_COMMAND, "string");
  const sshTestResult = sshUrlClient.testSsh();
  assert.equal(sshTestResult.ok, true);
  assert.equal(sshTestResult.errorCode, "OK");
  assert.equal(calls[1].cmd, sshUrlConfig.sshExe);
  assert.ok(calls[1].args.includes("-T"));
  assert.ok(calls[1].args.includes("-p"));
  assert.ok(calls[1].args.includes("2222"));
  assert.equal(calls[1].args.at(-1), "git@gitee.com");

  // 本地路径远端不得注入 GIT_SSH_COMMAND（即使宿主环境已存在该变量）
  calls.length = 0;
  const prevEnvSsh = process.env.GIT_SSH_COMMAND;
  process.env.GIT_SSH_COMMAND = "should-not-leak";
  t.after(() => {
    if (prevEnvSsh === undefined) {
      delete process.env.GIT_SSH_COMMAND;
    } else {
      process.env.GIT_SSH_COMMAND = prevEnvSsh;
    }
  });

  const localConfig = createLocalClientConfig(
    tempDir,
    path.join(tempDir, "bare.git"),
  );
  const localClient = createGitClient(localConfig, { spawn: fakeSpawn });
  localClient.lsRemoteHeads();
  assert.equal(calls[0].options.env.GIT_SSH_COMMAND, undefined);
});

test("网络子进程附带默认与可覆盖超时，并将 ETIMEDOUT 准确归类为 NETWORK_ERROR", (t) => {
  const tempDir = makeTempDir(t);
  const config = createLocalClientConfig(
    tempDir,
    "git@gitee.com:example-user/wa2-saves.git",
  );
  fs.mkdirSync(path.join(config.repoDir, ".git"), { recursive: true });

  const calls = [];
  const client = createGitClient(config, {
    spawn: (cmd, args, options) => {
      calls.push({ cmd, args, options });
      const err = new Error("spawnSync timed out");
      err.code = "ETIMEDOUT";
      return {
        status: null,
        signal: "SIGTERM",
        stdout: "",
        stderr: "",
        error: err,
      };
    },
  });

  const sshTimeoutRes = client.testSsh();
  assert.equal(sshTimeoutRes.ok, false);
  assert.equal(sshTimeoutRes.errorCode, "NETWORK_ERROR");
  assert.equal(calls[0].options.timeout, 30000);

  const lsTimeoutRes = client.lsRemoteHeads();
  assert.equal(lsTimeoutRes.status, "error");
  assert.equal(lsTimeoutRes.errorType, "NETWORK_ERROR");
  assert.equal(calls[1].options.timeout, 30000);

  const fetchTimeoutRes = client.fetchMain();
  assert.equal(fetchTimeoutRes.ok, false);
  assert.equal(fetchTimeoutRes.errorType, "NETWORK_ERROR");
  assert.equal(calls[2].options.timeout, 120000);

  const pushTimeoutRes = client.pushMain();
  assert.equal(pushTimeoutRes.ok, false);
  assert.equal(pushTimeoutRes.errorType, "NETWORK_ERROR");
  assert.equal(calls[3].options.timeout, 120000);

  // 支持配置级与单次选项级超时覆盖
  calls.length = 0;
  const customClient = createGitClient(
    {
      ...config,
      sshTimeoutMs: 12000,
      lsRemoteTimeoutMs: 18000,
      gitRemoteTimeoutMs: 45000,
    },
    {
      spawn: (cmd, args, options) => {
        calls.push({ cmd, args, options });
        return {
          status: 0,
          stdout: "Hi TestUser! You've successfully authenticated.",
          stderr: "",
        };
      },
    },
  );
  customClient.testSsh();
  customClient.lsRemoteHeads({ timeoutMs: 9000 });
  customClient.fetchMain();
  customClient.pushMain({ timeoutMs: 25000 });
  assert.equal(calls[0].options.timeout, 12000);
  assert.equal(calls[1].options.timeout, 9000);
  assert.equal(calls[2].options.timeout, 45000);
  assert.equal(calls[4].options.timeout, 25000);
});

test("嵌套于父 Git 仓内的未初始化 repoDir 绝不向上穿透读取或破坏父仓", (t) => {
  const tempDir = makeTempDir(t, "wa2-sync-t3-nested-");
  const parentBare = createBareRepo(t, tempDir, "parent-origin.git", "main");
  const parentRepo = path.join(tempDir, "parent-workspace");
  fs.mkdirSync(parentRepo, { recursive: true });

  runRawGit(parentRepo, ["init", "-b", "main"]);
  runRawGit(parentRepo, ["config", "user.name", "ParentAuthor"]);
  runRawGit(parentRepo, ["config", "user.email", "parent@example.com"]);
  runRawGit(parentRepo, ["remote", "add", "origin", parentBare]);
  fs.writeFileSync(path.join(parentRepo, "README.md"), "parent-keep\n", "utf8");
  runRawGit(parentRepo, ["add", "-A"]);
  runRawGit(parentRepo, ["commit", "-m", "parent initial"]);
  const parentHeadBefore = runRawGit(parentRepo, ["rev-parse", "HEAD"]).trim();
  const parentOriginBefore = runRawGit(parentRepo, [
    "remote",
    "get-url",
    "origin",
  ]).trim();

  // 模拟 .runtime/save-repo 存在但尚未初始化 .git
  const nestedRepoDir = path.join(parentRepo, ".runtime", "save-repo");
  fs.mkdirSync(nestedRepoDir, { recursive: true });
  const childBare = createBareRepo(t, tempDir, "child-origin.git", "main");
  const client = createGitClient(
    createLocalClientConfig(tempDir, childBare, { repoDir: nestedRepoDir }),
  );

  // 未初始化时所有仓内读写与查询方法必须显式拒绝，绝不穿透到父仓
  assert.throws(() => client.getHeadSha(), /尚未初始化/);
  assert.throws(() => client.getRemoteMainSha(), /尚未初始化/);
  assert.throws(() => client.ensureRemoteAndIdentity(), /尚未初始化/);
  assert.throws(() => client.resetUnbornMain(), /尚未初始化/);
  assert.throws(() => client.resetHardAndClean("HEAD"), /尚未初始化/);
  assert.throws(() => client.checkoutForceMainFromOrigin(), /尚未初始化/);
  assert.throws(() => client.addAll(), /尚未初始化/);
  assert.throws(() => client.commit("should fail"), /尚未初始化/);
  assert.throws(() => client.statusPorcelain(), /尚未初始化/);
  assert.throws(() => client.lsRemoteHeads(), /尚未初始化/);
  assert.throws(() => client.fetchMain(), /尚未初始化/);
  assert.throws(() => client.pushMain(), /尚未初始化/);
  assert.equal(client.gcAuto().ok, false);

  // 确认父仓 HEAD、origin 与工作区文件完好无损
  assert.equal(
    runRawGit(parentRepo, ["rev-parse", "HEAD"]).trim(),
    parentHeadBefore,
  );
  assert.equal(
    runRawGit(parentRepo, ["remote", "get-url", "origin"]).trim(),
    parentOriginBefore,
  );
  assert.equal(
    fs.readFileSync(path.join(parentRepo, "README.md"), "utf8"),
    "parent-keep\n",
  );

  // initRepo 后应独立初始化子仓 main 分支，依然不影响父仓
  client.initRepo();
  assert.equal(client.getHeadSha(), null);
  assert.equal(
    runRawGit(nestedRepoDir, ["remote", "get-url", "origin"]).trim(),
    childBare,
  );
  assert.equal(
    runRawGit(parentRepo, ["rev-parse", "HEAD"]).trim(),
    parentHeadBefore,
  );
  assert.equal(
    runRawGit(parentRepo, ["remote", "get-url", "origin"]).trim(),
    parentOriginBefore,
  );
});

test("initRepo 强制创建 main 分支（覆盖全局默认 master）并按需落盘 known_hosts", (t) => {
  const tempDir = makeTempDir(t);
  const bareDir = createBareRepo(t, tempDir, "bare.git", "main");

  // 构造全局 gitconfig 强制默认分支为 master
  const fakeGlobalConfig = path.join(tempDir, "global.gitconfig");
  fs.writeFileSync(fakeGlobalConfig, "[init]\n\tdefaultBranch = master\n", "utf8");
  const prevGlobalConfig = process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_GLOBAL = fakeGlobalConfig;
  t.after(() => {
    if (prevGlobalConfig === undefined) {
      delete process.env.GIT_CONFIG_GLOBAL;
    } else {
      process.env.GIT_CONFIG_GLOBAL = prevGlobalConfig;
    }
  });

  const config = createLocalClientConfig(tempDir, bareDir);
  const client = createGitClient(config);

  client.initRepo();

  const branchName = runRawGit(config.repoDir, ["symbolic-ref", "--short", "HEAD"]).trim();
  assert.equal(branchName, "main");
  assert.equal(
    runRawGit(config.repoDir, ["remote", "get-url", "origin"]).trim(),
    bareDir,
  );
  assert.equal(
    runRawGit(config.repoDir, ["config", "--local", "user.name"]).trim(),
    config.gitAuthorName,
  );
  assert.equal(
    runRawGit(config.repoDir, ["config", "--local", "user.email"]).trim(),
    config.gitAuthorEmail,
  );
  assert.equal(
    fs.readFileSync(config.knownHostsPath, "utf8").trim(),
    GITEE_KNOWN_HOSTS_LINE,
  );

  // 重复调用 initRepo 幂等，且不覆盖已有自定义 known_hosts
  fs.writeFileSync(config.knownHostsPath, "custom-host-line\n", "utf8");
  client.initRepo();
  assert.equal(
    fs.readFileSync(config.knownHostsPath, "utf8"),
    "custom-host-line\n",
  );
});

test("lsRemoteHeads 区分 empty、main_exists、unexpected_branch 与 error", (t) => {
  const tempDir = makeTempDir(t);

  // 1. 空仓
  const emptyBare = createBareRepo(t, tempDir, "empty.git", "main");
  const config = createLocalClientConfig(tempDir, emptyBare);
  const client = createGitClient(config);
  client.initRepo();

  assert.deepEqual(client.lsRemoteHeads(), {
    status: "empty",
    branches: [],
    mainSha: null,
  });

  // 2. 仅有 master 分支的远端 -> unexpected_branch
  const masterBare = createBareRepo(t, tempDir, "master-only.git", "master");
  const seeder = path.join(tempDir, "seeder-master");
  fs.mkdirSync(seeder, { recursive: true });
  runRawGit(seeder, ["init", "-b", "master"]);
  runRawGit(seeder, ["config", "user.name", "Seeder"]);
  runRawGit(seeder, ["config", "user.email", "seeder@example.com"]);
  fs.writeFileSync(path.join(seeder, "README.md"), "init\n", "utf8");
  runRawGit(seeder, ["add", "-A"]);
  runRawGit(seeder, ["commit", "-m", "seed master"]);
  runRawGit(seeder, ["remote", "add", "origin", masterBare]);
  runRawGit(seeder, ["push", "-u", "origin", "master"]);

  const masterClient = createGitClient(
    createLocalClientConfig(tempDir, masterBare, {
      repoDir: config.repoDir,
    }),
  );
  masterClient.ensureRemoteAndIdentity();
  const unexpected = masterClient.lsRemoteHeads();
  assert.equal(unexpected.status, "unexpected_branch");
  assert.deepEqual(unexpected.branches, ["master"]);
  assert.equal(unexpected.mainSha, null);

  // 3. 切回空仓并推送 main -> main_exists
  client.ensureRemoteAndIdentity();
  fs.mkdirSync(path.join(config.repoDir, "saves"), { recursive: true });
  fs.writeFileSync(path.join(config.repoDir, "saves", "Sys.sav"), "save-v1");
  client.addAll();
  const firstSha = client.commit("sync(pc): Sys.sav");
  const pushRes = client.pushMain({ setUpstream: true });
  assert.equal(pushRes.ok, true);

  const mainExists = client.lsRemoteHeads();
  assert.equal(mainExists.status, "main_exists");
  assert.deepEqual(mainExists.branches, ["main"]);
  assert.equal(mainExists.mainSha, firstSha);

  // 4. 远端路径不存在 -> error + REPO_NOT_FOUND
  const missingClient = createGitClient(
    createLocalClientConfig(tempDir, path.join(tempDir, "does-not-exist.git"), {
      repoDir: config.repoDir,
    }),
  );
  missingClient.ensureRemoteAndIdentity();
  const errRes = missingClient.lsRemoteHeads();
  assert.equal(errRes.status, "error");
  assert.equal(errRes.errorType, "REPO_NOT_FOUND");
  assert.deepEqual(errRes.branches, []);
  assert.equal(errRes.mainSha, null);
  assert.ok(typeof errRes.stderr === "string" && errRes.stderr.length > 0);

  // 5. 非空且无法解析的 stdout 必须返回 error 而非误判 empty
  const malformedClient = createGitClient(config, {
    spawn: () => ({
      status: 0,
      stdout: "unexpected proxy banner line\nnot-a-valid-ref-line\n",
      stderr: "",
    }),
  });
  const malformedRes = malformedClient.lsRemoteHeads();
  assert.equal(malformedRes.status, "error");
  assert.equal(malformedRes.errorType, "UNKNOWN");
  assert.deepEqual(malformedRes.branches, []);
  assert.equal(malformedRes.mainSha, null);
  assert.match(malformedRes.stderr, /unexpected proxy banner line/);
});

test("完整本地 bare repo 读写、祖先判断、只读树检查、非快进拒推与重置方法", (t) => {
  const tempDir = makeTempDir(t);
  const bareDir = createBareRepo(t, tempDir, "sync.git", "main");

  const pcConfig = createLocalClientConfig(tempDir, bareDir, {
    repoDir: path.join(tempDir, "pc-repo"),
  });
  const pc = createGitClient(pcConfig);
  pc.initRepo();

  assert.equal(pc.getHeadSha(), null);
  assert.equal(pc.getRemoteMainSha(), null);
  assert.equal(pc.statusPorcelain(), "");

  // 首提交并推送
  fs.mkdirSync(path.join(pcConfig.repoDir, "saves"), { recursive: true });
  fs.writeFileSync(path.join(pcConfig.repoDir, "saves", "Sys.sav"), "pc-v1");
  fs.writeFileSync(
    path.join(pcConfig.repoDir, "manifest.json"),
    JSON.stringify({ schemaVersion: 1, sourceDevice: "pc" }),
    "utf8",
  );
  assert.ok(pc.statusPorcelain().length > 0);

  pc.addAll();
  const sha1 = pc.commit("sync(pc): initial");
  assert.match(sha1, /^[0-9a-f]{40}$/);
  assert.equal(pc.getHeadSha(), sha1);
  assert.equal(pc.pushMain({ setUpstream: true }).ok, true);

  const fetch1 = pc.fetchMain();
  assert.equal(fetch1.ok, true);
  assert.equal(pc.getRemoteMainSha(), sha1);
  assert.equal(pc.isAncestor("origin/main", "HEAD"), true);

  assert.equal(
    JSON.parse(pc.readRefFile("origin/main", "manifest.json")).sourceDevice,
    "pc",
  );
  assert.equal(pc.readRefFile("origin/main", "not-exists.json"), null);
  assert.deepEqual(pc.listRefTree("origin/main", "saves"), ["Sys.sav"]);
  assert.deepEqual(pc.listRefTree("origin/main", "no-such-dir"), []);

  // 另一端提交并推送（包含一个嵌套目录用于验证 listRefTree 暴露异常条目）
  const mobileConfig = createLocalClientConfig(tempDir, bareDir, {
    repoDir: path.join(tempDir, "mobile-repo"),
  });
  const mobile = createGitClient(mobileConfig);
  mobile.initRepo();
  assert.equal(mobile.fetchMain().ok, true);
  mobile.checkoutForceMainFromOrigin();
  fs.writeFileSync(path.join(mobileConfig.repoDir, "saves", "Sys.sav"), "mobile-v2");
  fs.writeFileSync(path.join(mobileConfig.repoDir, "saves", "save_Q.sav"), "q-v2");
  mobile.addAll();
  const sha2 = mobile.commit("sync(android): Sys.sav, save_Q.sav");
  assert.equal(mobile.pushMain().ok, true);

  // PC 本地产生分叉提交并尝试推送 -> NON_FAST_FORWARD
  fs.writeFileSync(path.join(pcConfig.repoDir, "saves", "Sys.sav"), "pc-conflict");
  fs.writeFileSync(path.join(pcConfig.repoDir, "untracked.tmp"), "junk");
  pc.addAll();
  const conflictSha = pc.commit("sync(pc): conflict");
  const rejected = pc.pushMain();
  assert.equal(rejected.ok, false);
  assert.equal(rejected.errorType, "NON_FAST_FORWARD");

  // resetHardAndClean 回退到 sha1 并清除未追踪文件
  fs.writeFileSync(path.join(pcConfig.repoDir, "extra-dirty.tmp"), "dirty");
  pc.resetHardAndClean(sha1);
  assert.equal(pc.getHeadSha(), sha1);
  assert.equal(pc.statusPorcelain(), "");
  assert.equal(fs.existsSync(path.join(pcConfig.repoDir, "extra-dirty.tmp")), false);
  assert.notEqual(pc.getHeadSha(), conflictSha);

  // fetch 后检查祖先关系与切齐 origin/main
  assert.equal(pc.fetchMain().ok, true);
  assert.equal(pc.getRemoteMainSha(), sha2);
  assert.equal(pc.isAncestor("origin/main", "HEAD"), false);
  assert.equal(pc.isAncestor("HEAD", "origin/main"), true);
  assert.deepEqual(pc.listRefTree("origin/main", "saves"), [
    "Sys.sav",
    "save_Q.sav",
  ]);

  fs.writeFileSync(path.join(pcConfig.repoDir, "dirty-before-checkout.tmp"), "x");
  pc.checkoutForceMainFromOrigin();
  assert.equal(pc.getHeadSha(), sha2);
  assert.equal(pc.statusPorcelain(), "");
  assert.equal(
    fs.existsSync(path.join(pcConfig.repoDir, "dirty-before-checkout.tmp")),
    false,
  );
  assert.equal(
    fs.readFileSync(path.join(pcConfig.repoDir, "saves", "Sys.sav"), "utf8"),
    "mobile-v2",
  );

  // 验证 listRefTree 暴露嵌套路径与 git symlink（mode 120000）以便上层白名单拦截
  fs.mkdirSync(path.join(mobileConfig.repoDir, "saves", "nested"), {
    recursive: true,
  });
  fs.writeFileSync(
    path.join(mobileConfig.repoDir, "saves", "nested", "bad.sav"),
    "nested",
  );
  mobile.addAll();
  const linkBlob = spawnSync(GIT_EXE, ["hash-object", "-w", "--stdin"], {
    cwd: mobileConfig.repoDir,
    input: "../D3D.ini",
    encoding: "utf8",
    windowsHide: true,
  }).stdout.trim();
  runRawGit(mobileConfig.repoDir, [
    "update-index",
    "--add",
    "--cacheinfo",
    `120000,${linkBlob},saves/link.sav`,
  ]);
  mobile.commit("test: add nested file and symlink");
  assert.equal(mobile.pushMain().ok, true);
  assert.equal(pc.fetchMain().ok, true);
  const inspected = pc.listRefTree("origin/main", "saves");
  assert.ok(inspected.includes("nested/bad.sav"));
  assert.ok(inspected.includes("nonfile:120000:link.sav"));
});

test("resetUnbornMain 完整清除首提交、暂存区与工作区文件并回到 unborn main 状态", (t) => {
  const tempDir = makeTempDir(t);
  const bareDir = createBareRepo(t, tempDir, "unborn.git", "main");
  const config = createLocalClientConfig(tempDir, bareDir);
  const client = createGitClient(config);
  client.initRepo();

  fs.mkdirSync(path.join(config.repoDir, "saves"), { recursive: true });
  fs.writeFileSync(path.join(config.repoDir, "saves", "Sys.sav"), "first");
  fs.writeFileSync(path.join(config.repoDir, "manifest.json"), "{}");
  fs.writeFileSync(path.join(config.repoDir, ".gitattributes"), "*.sav binary\n");
  client.addAll();
  const sha = client.commit("sync(pc): first");
  assert.equal(client.getHeadSha(), sha);

  // 再放一个未追踪目录确认也会被清空
  fs.mkdirSync(path.join(config.repoDir, "temp-dir"), { recursive: true });
  fs.writeFileSync(path.join(config.repoDir, "temp-dir", "junk.txt"), "junk");

  client.resetUnbornMain();

  assert.equal(client.getHeadSha(), null);
  assert.equal(client.statusPorcelain(), "");
  assert.deepEqual(fs.readdirSync(config.repoDir), [".git"]);
  assert.equal(
    runRawGit(config.repoDir, ["symbolic-ref", "--short", "HEAD"]).trim(),
    "main",
  );

  // 空仓重复执行 resetUnbornMain 也应幂等不报错
  client.resetUnbornMain();
  assert.equal(client.getHeadSha(), null);
});

test("checkAndHealIndexLock 仅在无 git 进程且超期时清理残留 index.lock", (t) => {
  const tempDir = makeTempDir(t);
  const bareDir = createBareRepo(t, tempDir, "lock-test.git", "main");
  const config = createLocalClientConfig(tempDir, bareDir);

  let gitRunning = false;
  let probeCount = 0;
  const client = createGitClient(config, {
    isGitProcessRunning: () => {
      probeCount += 1;
      return gitRunning;
    },
  });
  client.initRepo();

  const indexLockPath = path.join(config.repoDir, ".git", "index.lock");

  // 1. 不存在 -> ok
  assert.deepEqual(client.checkAndHealIndexLock(120000), { status: "ok" });
  assert.equal(probeCount, 0);

  // 2. 存在且未超期 -> 拒绝清理，且不触发无意义的 git 进程探测
  fs.writeFileSync(indexLockPath, "lock", "utf8");
  const freshRes = client.checkAndHealIndexLock(120000);
  assert.deepEqual(freshRes, {
    status: "git_index_lock_busy",
    lockPath: indexLockPath,
  });
  assert.equal(fs.existsSync(indexLockPath), true);
  assert.equal(probeCount, 0);

  // 将 mtime 调回 5 分钟前（已超期）
  const past = new Date(Date.now() - 300000);
  fs.utimesSync(indexLockPath, past, past);

  // 3. 已超期但存在活跃 git.exe -> 拒绝清理
  gitRunning = true;
  const busyRes = client.checkAndHealIndexLock(120000);
  assert.deepEqual(busyRes, {
    status: "git_index_lock_busy",
    lockPath: indexLockPath,
  });
  assert.equal(fs.existsSync(indexLockPath), true);

  // 4. 探测 git 进程抛错时保守拒绝清理
  const throwingClient = createGitClient(config, {
    isGitProcessRunning: () => {
      throw new Error("probe error");
    },
  });
  assert.deepEqual(throwingClient.checkAndHealIndexLock(120000), {
    status: "git_index_lock_busy",
    lockPath: indexLockPath,
  });
  assert.equal(fs.existsSync(indexLockPath), true);

  // 5. 无 git.exe 且已超期 -> 自动清理并返回 healed
  gitRunning = false;
  const healedRes = client.checkAndHealIndexLock(120000);
  assert.deepEqual(healedRes, {
    status: "healed",
    lockPath: indexLockPath,
  });
  assert.equal(fs.existsSync(indexLockPath), false);
});

test("gcAuto 正常执行与失败静默容错", (t) => {
  const tempDir = makeTempDir(t);
  const bareDir = createBareRepo(t, tempDir, "gc-test.git", "main");
  const config = createLocalClientConfig(tempDir, bareDir);

  const client = createGitClient(config);
  client.initRepo();
  assert.equal(client.gcAuto().ok, true);

  const warnings = [];
  const failingClient = createGitClient(config, {
    spawn: () => ({ status: 1, stdout: "", stderr: "gc failed" }),
    logger: {
      warn(event, data) {
        warnings.push({ event, data });
      },
    },
  });
  const failRes = failingClient.gcAuto();
  assert.equal(failRes.ok, false);
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].event, "git_gc_auto_failed");
});
