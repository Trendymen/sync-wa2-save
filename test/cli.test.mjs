import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { DEFAULT_CONFIG, detectSystemGitPaths } from "../src/config.mjs";
import { hashFileSha256, listSaveFiles } from "../src/save-filter.mjs";
import { GITATTRIBUTES_CONTENT } from "../src/sync-engine.mjs";
import { isMainModule, parseCliArgs, runCli } from "../src/cli.mjs";
import { GIT_EXE, SSH_EXE } from "./helpers/git-tools.mjs";

const WORKSPACE_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

// 创建临时测试目录并在结束后清理
function makeTempDir(t, prefix = "wa2-sync-t5-cli-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

// 构造内存输出流，捕获 CLI stdout / stderr
function createBufferStream() {
  let content = "";
  return {
    write(chunk) {
      content += String(chunk);
      return true;
    },
    toString() {
      return content;
    },
  };
}

// 运行真实 git 命令以准备 bare 远端与手机模拟仓
function runRawGit(cwd, args) {
  const result = spawnSync(GIT_EXE, args, {
    cwd,
    encoding: "utf8",
    windowsHide: true,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} 失败: ${result.stderr || result.stdout}`);
  }
  return result.stdout;
}

// 创建本地 bare 远端仓库
function createBareRepo(parentDir, name = "remote.git") {
  const bareDir = path.join(parentDir, name);
  fs.mkdirSync(bareDir, { recursive: true });
  runRawGit(bareDir, ["init", "--bare", "-b", "main"]);
  return bareDir;
}

// 向临时 PC 存档目录写入 .sav 与受保护的非 .sav 文件
function seedPcSaveDir(pcSaveDir) {
  fs.mkdirSync(pcSaveDir, { recursive: true });
  fs.writeFileSync(path.join(pcSaveDir, "Sys.sav"), Buffer.from("pc-sys-v1"));
  fs.writeFileSync(path.join(pcSaveDir, "save_00.sav"), Buffer.from("pc-slot00-v1"));
  fs.writeFileSync(path.join(pcSaveDir, "D3D.ini"), "[D3D]\r\nWidth=1280\r\n", "utf8");
}

// 写入隔离的临时配置文件并返回路径
function writeTempConfig(tempDir, bareDir, overrides = {}) {
  const runtimeDir = path.join(tempDir, ".runtime");
  const sshKeyPath = path.join(tempDir, "fake_id_rsa");
  fs.writeFileSync(sshKeyPath, "FAKE-KEY\n", "utf8");

  const config = {
    ...DEFAULT_CONFIG,
    remoteUrl: bareDir,
    branch: "main",
    pcSaveDir: path.join(tempDir, "pc-saves"),
    pcBackupRoot: path.join(tempDir, "pc-backups"),
    repoDir: path.join(runtimeDir, "save-repo"),
    stateFile: path.join(runtimeDir, "state.json"),
    lockFile: path.join(runtimeDir, "sync.lock"),
    logDir: path.join(runtimeDir, "logs"),
    gitExe: GIT_EXE,
    sshExe: SSH_EXE,
    sshKeyPath,
    knownHostsPath: path.join(runtimeDir, "ssh", "known_hosts"),
    stabilityChecks: 2,
    stabilityIntervalMs: 0,
    stabilityMaxRetries: 3,
    lockWaitTimeoutMs: 200,
    lockStaleTimeoutMs: 120000,
    keepBackups: 10,
    ...overrides,
  };

  const configPath = path.join(tempDir, "config.json");
  fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
  return { configPath, config };
}

// 使用手机模拟克隆向 bare 远端提交存档变更
function pushFromMobileClone(tempDir, bareDir, saves) {
  const mobileDir = path.join(tempDir, "mobile-clone");
  if (!fs.existsSync(path.join(mobileDir, ".git"))) {
    fs.mkdirSync(mobileDir, { recursive: true });
    runRawGit(mobileDir, ["init", "-b", "main"]);
    runRawGit(mobileDir, ["remote", "add", "origin", bareDir]);
    runRawGit(mobileDir, ["config", "user.name", "TestUser"]);
    runRawGit(mobileDir, ["config", "user.email", "test@example.com"]);
  }
  const heads = runRawGit(mobileDir, ["ls-remote", "--heads", "origin", "main"]).trim();
  if (heads.length > 0) {
    runRawGit(mobileDir, ["fetch", "origin", "main"]);
    runRawGit(mobileDir, ["checkout", "-f", "-B", "main", "origin/main"]);
  }
  const savesDir = path.join(mobileDir, "saves");
  fs.mkdirSync(savesDir, { recursive: true });
  for (const [name, content] of Object.entries(saves)) {
    fs.writeFileSync(path.join(savesDir, name), content);
  }
  fs.writeFileSync(path.join(mobileDir, ".gitattributes"), GITATTRIBUTES_CONTENT, "utf8");
  const files = {};
  for (const name of listSaveFiles(savesDir)) {
    const fullPath = path.join(savesDir, name);
    const stat = fs.statSync(fullPath);
    files[name] = {
      size: stat.size,
      sha256: hashFileSha256(fullPath),
      mtimeMs: stat.mtimeMs,
    };
  }
  fs.writeFileSync(
    path.join(mobileDir, "manifest.json"),
    `${JSON.stringify(
      {
        schemaVersion: 1,
        updatedAt: "2026-12-28T06:00:00.000Z",
        sourceDevice: "android",
        files,
      },
      null,
      2,
    )}\n`,
    "utf8",
  );
  runRawGit(mobileDir, ["add", "-A"]);
  runRawGit(mobileDir, ["commit", "-m", "sync(android): mobile progress"]);
  runRawGit(mobileDir, ["push", "-u", "origin", "main"]);
}

test("parseCliArgs 解析 6 个子命令与全部合法选项，并拦截未知子命令、非法选项与缺参", async () => {
  assert.deepEqual(parseCliArgs(["init", "--force", "--config", "a.json", "--json"]), {
    command: "init",
    configPath: "a.json",
    force: true,
    sshOnly: false,
    remote: false,
    acceptLocal: false,
    ignoreRunning: false,
    json: true,
  });

  assert.deepEqual(parseCliArgs(["verify", "--ssh-only", "--config=b.json"]), {
    command: "verify",
    configPath: "b.json",
    force: false,
    sshOnly: true,
    remote: false,
    acceptLocal: false,
    ignoreRunning: false,
    json: false,
  });

  assert.deepEqual(parseCliArgs(["--json", "status", "--remote"]), {
    command: "status",
    configPath: undefined,
    force: false,
    sshOnly: false,
    remote: true,
    acceptLocal: false,
    ignoreRunning: false,
    json: true,
  });

  assert.deepEqual(parseCliArgs(["push", "--accept-local"]), {
    command: "push",
    configPath: undefined,
    force: false,
    sshOnly: false,
    remote: false,
    acceptLocal: true,
    ignoreRunning: false,
    json: false,
  });

  assert.deepEqual(parseCliArgs(["pull", "--ignore-running"]), {
    command: "pull",
    configPath: undefined,
    force: false,
    sshOnly: false,
    remote: false,
    acceptLocal: false,
    ignoreRunning: true,
    json: false,
  });

  assert.deepEqual(parseCliArgs(["watch", "--config", "c.json"]), {
    command: "watch",
    configPath: "c.json",
    force: false,
    sshOnly: false,
    remote: false,
    acceptLocal: false,
    ignoreRunning: false,
    json: false,
  });

  assert.equal(parseCliArgs(["--help"]).command, "help");
  assert.equal(parseCliArgs(["push", "-h"]).command, "help");
  // Minor #2：任意位置出现 --help / -h 统一优先返回 help
  assert.equal(parseCliArgs(["--unknown", "--help"]).command, "help");
  assert.equal(parseCliArgs(["--help", "--unknown"]).command, "help");
  assert.equal(parseCliArgs(["status", "--config", "-h"]).command, "help");

  const invalidCases = [
    [],
    ["unknown"],
    ["status", "--unknown-flag"],
    ["status", "--force"],
    ["push", "--ignore-running"],
    ["pull", "--accept-local"],
    ["watch", "--remote"],
    ["status", "--config"],
    ["status", "--config", "--json"],
    ["status", "--config="],
    ["status", "extra-arg"],
  ];

  for (const argv of invalidCases) {
    assert.throws(() => parseCliArgs(argv));
    const stdout = createBufferStream();
    const stderr = createBufferStream();
    const code = await runCli(argv, { stdout, stderr });
    assert.equal(code, 2, `参数 ${JSON.stringify(argv)} 应返回退出码 2`);
    assert.match(stderr.toString(), /用法/);
  }

  // --help 返回退出码 0 并向 stdout 打印中文用法，含无强推 push --accept-local 准确描述
  const helpOut = createBufferStream();
  const helpErr = createBufferStream();
  const helpCode = await runCli(["--help"], { stdout: helpOut, stderr: helpErr });
  assert.equal(helpCode, 0);
  assert.match(helpOut.toString(), /用法/);
  assert.match(
    helpOut.toString(),
    /--accept-local 在远端历史之上以本地存档创建新提交解决冲突/,
  );
  assert.equal(helpErr.toString(), "");
});

test("isMainModule 正确处理 Windows 盘符大小写差异、空 argv1 与 POSIX 大小写敏感", () => {
  assert.equal(
    isMainModule(
      "file:///C:/path/to/sync-wa2-save/src/cli.mjs",
      "c:\\path\\to\\sync-wa2-save\\src\\cli.mjs",
      "win32",
    ),
    true,
  );
  assert.equal(
    isMainModule(
      "file:///C:/path/to/sync-wa2-save/src/cli.mjs",
      "c:/PATH/TO/SYNC-WA2-SAVE/src/cli.mjs",
      "win32",
    ),
    true,
  );
  assert.equal(
    isMainModule(
      "file:///C:/path/to/sync-wa2-save/src/cli.mjs",
      "C:\\path\\to\\sync-wa2-save\\src\\other.mjs",
      "win32",
    ),
    false,
  );
  assert.equal(
    isMainModule("file:///C:/path/to/sync-wa2-save/src/cli.mjs", undefined, "win32"),
    false,
  );
  assert.equal(
    isMainModule("file:///C:/path/to/sync-wa2-save/src/cli.mjs", "", "win32"),
    false,
  );
  assert.equal(
    isMainModule("file:///C:/path/to/sync-wa2-save/src/cli.mjs", "   ", "win32"),
    false,
  );
  assert.equal(
    isMainModule("file:///opt/wa2/src/cli.mjs", "/opt/wa2/src/cli.mjs", "linux"),
    true,
  );
  assert.equal(
    isMainModule("file:///opt/wa2/src/cli.mjs", "/opt/WA2/src/cli.mjs", "linux"),
    false,
  );
});

test("端到端 runCli：本地 bare repo 执行 init / push / status / pull 与冲突退出码映射", async (t) => {
  const tempDir = makeTempDir(t);
  const bareDir = createBareRepo(tempDir);
  const { configPath, config } = writeTempConfig(tempDir, bareDir);
  seedPcSaveDir(config.pcSaveDir);

  // 1. init
  {
    const stdout = createBufferStream();
    const stderr = createBufferStream();
    const code = await runCli(["init", "--config", configPath, "--json"], {
      stdout,
      stderr,
    });
    assert.equal(code, 0);
    const parsed = JSON.parse(stdout.toString());
    assert.equal(parsed.ok, true);
    assert.equal(parsed.repoDir, config.repoDir);
  }

  // 2. push
  {
    const stdout = createBufferStream();
    const stderr = createBufferStream();
    const code = await runCli(["push", "--config", configPath, "--json"], {
      stdout,
      stderr,
    });
    assert.equal(code, 0);
    const parsed = JSON.parse(stdout.toString());
    assert.equal(parsed.outcome, "synced");
    assert.ok(parsed.commitSha);
  }

  // 3. status
  {
    const stdout = createBufferStream();
    const stderr = createBufferStream();
    const code = await runCli(["status", "--config", configPath, "--json"], {
      stdout,
      stderr,
    });
    assert.equal(code, 0);
    const parsed = JSON.parse(stdout.toString());
    assert.equal(parsed.status, "synced");
    assert.equal(parsed.hasLocalDiff, false);
  }

  // 4. 手机端推送新进度后，status --remote 返回 remote_ahead，pull --ignore-running 拉回成功
  pushFromMobileClone(tempDir, bareDir, {
    "Sys.sav": Buffer.from("android-sys-v2"),
    "save_00.sav": Buffer.from("android-slot00-v2"),
  });

  {
    const stdout = createBufferStream();
    const stderr = createBufferStream();
    const code = await runCli(
      ["status", "--config", configPath, "--remote", "--json"],
      { stdout, stderr },
    );
    assert.equal(code, 0);
    const parsed = JSON.parse(stdout.toString());
    assert.equal(parsed.status, "remote_ahead");
  }

  {
    const stdout = createBufferStream();
    const stderr = createBufferStream();
    const code = await runCli(
      ["pull", "--config", configPath, "--ignore-running", "--json"],
      { stdout, stderr },
    );
    assert.equal(code, 0);
    const parsed = JSON.parse(stdout.toString());
    assert.equal(parsed.outcome, "synced");
    assert.equal(
      fs.readFileSync(path.join(config.pcSaveDir, "save_00.sav"), "utf8"),
      "android-slot00-v2",
    );
    assert.equal(
      fs.readFileSync(path.join(config.pcSaveDir, "D3D.ini"), "utf8"),
      "[D3D]\r\nWidth=1280\r\n",
    );
  }

  // 5. 远端与本地分叉冲突时，普通 push 返回非零退出码 1，push --accept-local 成功返回 0
  pushFromMobileClone(tempDir, bareDir, {
    "Sys.sav": Buffer.from("android-sys-v3"),
    "save_00.sav": Buffer.from("android-slot00-v3"),
  });
  fs.writeFileSync(path.join(config.pcSaveDir, "save_00.sav"), Buffer.from("pc-diverged-v3"));

  {
    const stdout = createBufferStream();
    const stderr = createBufferStream();
    const code = await runCli(["push", "--config", configPath, "--json"], {
      stdout,
      stderr,
    });
    assert.equal(code, 1);
    const parsed = JSON.parse(stdout.toString());
    assert.equal(parsed.outcome, "conflict_remote_ahead");
  }

  {
    const stdout = createBufferStream();
    const stderr = createBufferStream();
    const code = await runCli(
      ["push", "--config", configPath, "--accept-local", "--json"],
      { stdout, stderr },
    );
    assert.equal(code, 0);
    const parsed = JSON.parse(stdout.toString());
    assert.equal(parsed.outcome, "synced");
  }
});

test("真实子进程运行 node src/cli.mjs status --config <tmp> --json 与非法子命令退出码", (t) => {
  const tempDir = makeTempDir(t);
  const bareDir = createBareRepo(tempDir);
  const { configPath, config } = writeTempConfig(tempDir, bareDir);
  seedPcSaveDir(config.pcSaveDir);

  const initProc = spawnSync(
    process.execPath,
    ["src/cli.mjs", "init", "--config", configPath, "--json"],
    {
      cwd: WORKSPACE_ROOT,
      encoding: "utf8",
      windowsHide: true,
    },
  );
  assert.equal(initProc.status, 0, initProc.stderr);

  const statusProc = spawnSync(
    process.execPath,
    ["src/cli.mjs", "status", "--config", configPath, "--json"],
    {
      cwd: WORKSPACE_ROOT,
      encoding: "utf8",
      windowsHide: true,
    },
  );
  assert.equal(statusProc.status, 0, statusProc.stderr);
  const parsed = JSON.parse(statusProc.stdout);
  assert.equal(parsed.status, "local_ahead");
  assert.equal(parsed.hasLocalDiff, true);

  // Windows 盘符大小写差异的真实子进程验证（使用小写盘符绝对路径调用 cli.mjs）
  if (process.platform === "win32") {
    const cliAbsPath = path.join(WORKSPACE_ROOT, "src", "cli.mjs");
    const lowerDriveCliPath =
      cliAbsPath[0].toLowerCase() + cliAbsPath.slice(1);
    const lowerDriveProc = spawnSync(
      process.execPath,
      [lowerDriveCliPath, "status", "--config", configPath, "--json"],
      {
        cwd: WORKSPACE_ROOT,
        encoding: "utf8",
        windowsHide: true,
      },
    );
    assert.equal(lowerDriveProc.status, 0, lowerDriveProc.stderr);
    const lowerParsed = JSON.parse(lowerDriveProc.stdout);
    assert.equal(lowerParsed.status, "local_ahead");
  }

  const badProc = spawnSync(process.execPath, ["src/cli.mjs", "nonexistent-cmd"], {
    cwd: WORKSPACE_ROOT,
    encoding: "utf8",
    windowsHide: true,
  });
  assert.equal(badProc.status, 2);
  assert.match(badProc.stderr, /用法/);
});

test("runCli watch 收到 SIGINT 后优雅停机并返回退出码 0", async (t) => {
  const tempDir = makeTempDir(t);
  const bareDir = createBareRepo(tempDir);
  const { configPath } = writeTempConfig(tempDir, bareDir);

  let signalHandler = null;
  let started = false;
  let stoppedWith = null;

  const stdout = createBufferStream();
  const stderr = createBufferStream();

  const runPromise = runCli(["watch", "--config", configPath, "--json"], {
    stdout,
    stderr,
    registerSignals(handler) {
      signalHandler = handler;
      return () => {
        signalHandler = null;
      };
    },
    createWatcher(_cfg, deps) {
      let unregister = null;
      return {
        async start() {
          started = true;
          unregister = deps.registerSignals((sig) => this.stop(sig));
        },
        async stop(sig) {
          stoppedWith = sig;
          unregister?.();
        },
        triggerNow() {},
      };
    },
  });

  // 等待 watch 启动并注册信号处理器
  for (let i = 0; i < 20 && !signalHandler; i += 1) {
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.equal(started, true);
  assert.equal(typeof signalHandler, "function");

  signalHandler("SIGINT");
  const code = await runPromise;
  assert.equal(code, 0);
  assert.equal(stoppedWith, "SIGINT");
  assert.equal(stderr.toString(), "");
});

test("runCli 覆盖 init 新建未存在配置、verify/pull/status 退出码映射、人类可读输出与缺失配置报错", async (t) => {
  const tempDir = makeTempDir(t);
  const bareDir = createBareRepo(tempDir);

  // init 指向尚不存在的配置文件时使用默认配置与环境变量，不受默认 .runtime/config.json 干扰
  {
    fs.mkdirSync(path.join(tempDir, ".runtime"), { recursive: true });
    fs.writeFileSync(
      path.join(tempDir, ".runtime", "config.json"),
      "{broken-json",
      "utf8",
    );
    const newConfigPath = path.join(tempDir, "fresh", "config.json");
    const stdout = createBufferStream();
    const stderr = createBufferStream();
    const code = await runCli(["init", "--config", newConfigPath], {
      stdout,
      stderr,
      workspaceRoot: tempDir,
    });
    assert.equal(code, 0, stderr.toString());
    assert.equal(fs.existsSync(newConfigPath), true);
    const detected = detectSystemGitPaths();
    const freshWritten = JSON.parse(fs.readFileSync(newConfigPath, "utf8"));
    assert.equal(freshWritten.gitExe, detected.gitExe);
    assert.equal(freshWritten.sshExe, detected.sshExe);
    assert.match(stdout.toString(), /初始化完成/);
  }

  // 非 init 命令指定不存在的配置路径返回退出码 1
  {
    const missingConfig = path.join(tempDir, "does-not-exist.json");
    const stdout = createBufferStream();
    const stderr = createBufferStream();
    const code = await runCli(["status", "--config", missingConfig], {
      stdout,
      stderr,
    });
    assert.equal(code, 1);
    assert.match(stderr.toString(), /执行 status 失败/);
  }

  const { configPath } = writeTempConfig(tempDir, bareDir);

  // verify --ssh-only 失败返回 1，成功返回 0
  {
    const outFail = createBufferStream();
    const errFail = createBufferStream();
    const failCode = await runCli(["verify", "--ssh-only", "--config", configPath], {
      stdout: outFail,
      stderr: errFail,
      createSyncEngine: () => ({
        async verify(opts) {
          assert.deepEqual(opts, { sshOnly: true });
          return {
            ok: false,
            sshCheck: { ok: false, errorCode: "AUTH_ERROR", message: "Permission denied" },
            remoteCheck: null,
          };
        },
      }),
    });
    assert.equal(failCode, 1);
    assert.match(outFail.toString(), /校验结果: 失败/);

    const outOk = createBufferStream();
    const errOk = createBufferStream();
    const okCode = await runCli(
      ["verify", "--ssh-only", "--config", configPath, "--json"],
      {
        stdout: outOk,
        stderr: errOk,
        createSyncEngine: () => ({
          async verify() {
            return {
              ok: true,
              sshCheck: { ok: true, errorCode: "OK", message: "ok" },
              remoteCheck: null,
            };
          },
        }),
      },
    );
    assert.equal(okCode, 0);
    assert.equal(JSON.parse(outOk.toString()).ok, true);
  }

  // pull 被游戏运行拦截或回滚返回退出码 1；status --remote 遇 lock_busy 返回 1
  {
    const outPull = createBufferStream();
    const errPull = createBufferStream();
    const pullCode = await runCli(["pull", "--config", configPath], {
      stdout: outPull,
      stderr: errPull,
      createSyncEngine: () => ({
        async pull() {
          return {
            outcome: "blocked_game_running",
            message: "检测到游戏正在运行 (WA2.exe)",
          };
        },
      }),
    });
    assert.equal(pullCode, 1);
    assert.match(outPull.toString(), /blocked_game_running/);

    // pull 复用上次备份时，人类可读输出应注明已复用；新建备份时不带复用标记
    const outReused = createBufferStream();
    const errReused = createBufferStream();
    const reusedCode = await runCli(["pull", "--config", configPath], {
      stdout: outReused,
      stderr: errReused,
      createSyncEngine: () => ({
        async pull() {
          return {
            outcome: "synced",
            commitSha: "abcdef1234567890",
            backupDir: path.join(tempDir, "pc-backups", "20261228_150000"),
            backupReused: true,
            message: "拉取成功 (abcdef1)",
          };
        },
      }),
    });
    assert.equal(reusedCode, 0);
    assert.match(outReused.toString(), /本地备份: .*20261228_150000 \(与上次备份无变化，已复用\)/);

    const outFresh = createBufferStream();
    const errFresh = createBufferStream();
    const freshCode = await runCli(["pull", "--config", configPath], {
      stdout: outFresh,
      stderr: errFresh,
      createSyncEngine: () => ({
        async pull() {
          return {
            outcome: "synced",
            commitSha: "abcdef1234567890",
            backupDir: path.join(tempDir, "pc-backups", "20261228_150100"),
            backupReused: false,
            message: "拉取成功 (abcdef1)",
          };
        },
      }),
    });
    assert.equal(freshCode, 0);
    assert.match(outFresh.toString(), /本地备份: .*20261228_150100\r?\n$/);
    assert.doesNotMatch(outFresh.toString(), /已复用/);

    const outStatus = createBufferStream();
    const errStatus = createBufferStream();
    const statusCode = await runCli(
      ["status", "--remote", "--config", configPath, "--json"],
      {
        stdout: outStatus,
        stderr: errStatus,
        createSyncEngine: () => ({
          async status() {
            return {
              status: "lock_busy",
              hasLocalDiff: false,
              localHasUnpushed: false,
              localChanges: { added: [], modified: [], removed: [] },
            };
          },
        }),
      },
    );
    assert.equal(statusCode, 1);
    assert.equal(JSON.parse(outStatus.toString()).status, "lock_busy");
  }
});

test("回归（Important #2/#3 & Minor #3）：watch 启动期停机不误报 watching、stop 失败无 unhandledRejection 且保留原始启动错误", async (t) => {
  const tempDir = makeTempDir(t);
  const bareDir = createBareRepo(tempDir);
  const { configPath } = writeTempConfig(tempDir, bareDir);

  const unhandled = [];
  const onUnhandled = (reason) => {
    unhandled.push(reason);
  };
  process.on("unhandledRejection", onUnhandled);
  t.after(() => {
    process.off("unhandledRejection", onUnhandled);
  });

  // 1. 启动期间收到 SIGINT：跳过输出 watching / 监听已启动，等待停机完成返回 0
  {
    let signalHandler = null;
    let releaseStart = null;
    const stdout = createBufferStream();
    const stderr = createBufferStream();

    const runPromise = runCli(["watch", "--config", configPath, "--json"], {
      stdout,
      stderr,
      registerSignals(handler) {
        signalHandler = handler;
        return () => {
          signalHandler = null;
        };
      },
      createWatcher(_cfg, deps) {
        let unregister = null;
        return {
          async start() {
            unregister = deps.registerSignals((sig) => this.stop(sig));
            await new Promise((resolve) => {
              releaseStart = resolve;
            });
          },
          async stop() {
            unregister?.();
          },
          triggerNow() {},
        };
      },
    });

    for (let i = 0; i < 20 && !signalHandler; i += 1) {
      await new Promise((r) => setTimeout(r, 5));
    }
    signalHandler("SIGINT");
    releaseStart();

    const code = await runPromise;
    assert.equal(code, 0);
    assert.equal(stdout.toString(), "");
    assert.equal(stderr.toString(), "");
  }

  // 2. 收到停机信号但 watcher.stop() 抛错：无 unhandledRejection 且返回退出码 1 并脱敏报错
  {
    let signalHandler = null;
    const stdout = createBufferStream();
    const stderr = createBufferStream();

    const runPromise = runCli(["watch", "--config", configPath], {
      stdout,
      stderr,
      registerSignals(handler) {
        signalHandler = handler;
        return () => {};
      },
      createWatcher(_cfg, deps) {
        return {
          async start() {
            deps.registerSignals((sig) => this.stop(sig));
          },
          async stop() {
            throw new Error("stop 失败 token=ghp_SecretStopToken123456");
          },
          triggerNow() {},
        };
      },
    });

    for (let i = 0; i < 20 && !signalHandler; i += 1) {
      await new Promise((r) => setTimeout(r, 5));
    }
    signalHandler("SIGTERM");

    const code = await runPromise;
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(code, 1);
    assert.equal(unhandled.length, 0);
    assert.match(stderr.toString(), /执行 watch 失败/);
    assert.doesNotMatch(stderr.toString(), /ghp_SecretStopToken123456/);
  }

  // 3. 启动失败且 stop("startup_error") 二次失败时优先保留原始 startErr
  {
    const stdout = createBufferStream();
    const stderr = createBufferStream();
    const code = await runCli(["watch", "--config", configPath], {
      stdout,
      stderr,
      createWatcher() {
        return {
          async start() {
            throw new Error("primary start failure");
          },
          async stop() {
            throw new Error("secondary cleanup failure");
          },
          triggerNow() {},
        };
      },
    });
    assert.equal(code, 1);
    assert.match(stderr.toString(), /primary start failure/);
    assert.doesNotMatch(stderr.toString(), /secondary cleanup failure/);
  }
});

test("回归（Important #4）：init --force 重置损坏默认/显式配置，且绝不把 WA2_SYNC_SSH_KEY_PATH 固化写盘", async (t) => {
  const tempDir = makeTempDir(t);
  const overrideKeyPath = path.join(tempDir, "ephemeral_override_key");
  const env = { ...process.env, WA2_SYNC_SSH_KEY_PATH: overrideKeyPath };

  // 1. 默认配置路径损坏 JSON，执行 init --force（不传 --config）应成功重置且不固化 env
  {
    const defaultCfgPath = path.join(tempDir, ".runtime", "config.json");
    fs.mkdirSync(path.dirname(defaultCfgPath), { recursive: true });
    fs.writeFileSync(defaultCfgPath, "{corrupted-json", "utf8");

    const stdout = createBufferStream();
    const stderr = createBufferStream();
    const code = await runCli(["init", "--force"], {
      stdout,
      stderr,
      env,
      workspaceRoot: tempDir,
    });
    assert.equal(code, 0, stderr.toString());

    const detected = detectSystemGitPaths();
    const written = JSON.parse(fs.readFileSync(defaultCfgPath, "utf8"));
    assert.equal(written.sshKeyPath, DEFAULT_CONFIG.sshKeyPath);
    assert.notEqual(written.sshKeyPath, overrideKeyPath);
    assert.equal(written.gitExe, detected.gitExe);
    assert.equal(written.sshExe, detected.sshExe);
  }

  // 2. 显式 --config 路径损坏 JSON，执行 init --force 同样重置为默认配置且不固化 env
  {
    const brokenPath = path.join(tempDir, "broken-explicit.json");
    fs.writeFileSync(brokenPath, "<<<invalid>>>", "utf8");

    const stdout = createBufferStream();
    const stderr = createBufferStream();
    const code = await runCli(["init", "--force", "--config", brokenPath], {
      stdout,
      stderr,
      env,
      workspaceRoot: tempDir,
    });
    assert.equal(code, 0, stderr.toString());

    const written = JSON.parse(fs.readFileSync(brokenPath, "utf8"));
    assert.equal(written.sshKeyPath, DEFAULT_CONFIG.sshKeyPath);
    assert.notEqual(written.sshKeyPath, overrideKeyPath);
  }

  // 3. 目标配置已存在且未传 --force 时保留原 sshKeyPath，不受临时 env 污染
  {
    const bareDir = createBareRepo(tempDir, "init-keep.git");
    const { configPath, config } = writeTempConfig(tempDir, bareDir);
    let capturedEngineSshKey = null;

    const stdout = createBufferStream();
    const stderr = createBufferStream();
    const code = await runCli(["init", "--config", configPath], {
      stdout,
      stderr,
      env,
      createSyncEngine(cfg) {
        capturedEngineSshKey = cfg.sshKeyPath;
        return {
          async init() {
            return {
              ok: true,
              repoDir: cfg.repoDir,
              configPath,
              configWritten: false,
              knownHostsPath: cfg.knownHostsPath,
            };
          },
        };
      },
    });
    assert.equal(code, 0, stderr.toString());
    assert.equal(capturedEngineSshKey, config.sshKeyPath);
    assert.notEqual(capturedEngineSshKey, overrideKeyPath);
  }
});

test("回归（Important #5）：status [--remote] 与 verify 人类可读输出完整展示同步时间、冲突、远端摘要与排障项", async (t) => {
  const tempDir = makeTempDir(t);
  const bareDir = createBareRepo(tempDir);
  const { configPath } = writeTempConfig(tempDir, bareDir);

  // status --remote 冲突场景输出
  {
    const stdout = createBufferStream();
    const stderr = createBufferStream();
    const code = await runCli(["status", "--remote", "--config", configPath], {
      stdout,
      stderr,
      createSyncEngine: () => ({
        async status() {
          return {
            status: "conflict_remote_ahead",
            hasLocalDiff: true,
            localHasUnpushed: true,
            localChanges: {
              added: ["save_05.sav"],
              modified: ["Sys.sav"],
              removed: ["save_Q.sav"],
            },
            state: {
              updatedAt: "2026-12-28T07:15:00.000Z",
              lastMessage: "远端与本地均有改动",
              conflictSuppression: {
                remoteHeadSha: "deadbeef1234",
                localSnapshotHash: "cafebabe5678",
              },
            },
            remoteSummary: {
              remoteHeadSha: "deadbeef1234",
              sourceDevice: "android",
              updatedAt: "2026-12-28T07:10:00.000Z",
            },
          };
        },
      }),
    });
    assert.equal(code, 0);
    const out = stdout.toString();
    assert.match(out, /最近同步时间: 2026-12-28T07:15:00\.000Z/);
    assert.match(out, /待推送变更:.*save_05\.sav.*Sys\.sav.*save_Q\.sav/);
    assert.match(out, /冲突摘要:.*deadbeef1234.*cafebabe5678/);
    assert.match(out, /远端来源: android/);
    assert.match(out, /远端提交时间: 2026-12-28T07:10:00\.000Z/);
    assert.match(out, /远端提交: deadbeef1234/);
  }

  // verify 存在失败检查项与 remoteCheck error / unexpected_branch 详情
  {
    const outErr = createBufferStream();
    const codeErr = await runCli(["verify", "--config", configPath], {
      stdout: outErr,
      stderr: createBufferStream(),
      createSyncEngine: () => ({
        async verify() {
          return {
            ok: false,
            sshCheck: { ok: false, errorCode: "AUTH_ERROR", message: "Permission denied" },
            checks: {
              pcSaveDirExists: false,
              gitExeExists: true,
              sshExeExists: true,
              sshKeyExists: false,
              knownHostsExists: true,
              repoInitialized: false,
            },
            remoteCheck: {
              status: "error",
              errorType: "NETWORK_ERROR",
              stderr: "connection timed out",
              branches: [],
            },
          };
        },
      }),
    });
    assert.equal(codeErr, 1);
    const textErr = outErr.toString();
    assert.match(textErr, /未通过项:.*pcSaveDirExists.*sshKeyExists.*repoInitialized/);
    assert.match(textErr, /远端错误: NETWORK_ERROR - connection timed out/);

    const outBranch = createBufferStream();
    const codeBranch = await runCli(["verify", "--config", configPath], {
      stdout: outBranch,
      stderr: createBufferStream(),
      createSyncEngine: () => ({
        async verify() {
          return {
            ok: false,
            sshCheck: { ok: true, errorCode: "OK", message: "ok" },
            checks: {
              pcSaveDirExists: true,
              gitExeExists: true,
              sshExeExists: true,
              sshKeyExists: true,
              knownHostsExists: true,
              repoInitialized: true,
            },
            remoteCheck: {
              status: "unexpected_branch",
              branches: ["master", "dev"],
            },
          };
        },
      }),
    });
    assert.equal(codeBranch, 1);
    assert.match(outBranch.toString(), /远端分支: master, dev/);
  }
});

test("回归（Important #6）：文本、JSON 与错误输出全面脱敏凭据且保留本地私钥路径", async (t) => {
  const tempDir = makeTempDir(t);
  const bareDir = createBareRepo(tempDir);
  const { configPath, config } = writeTempConfig(tempDir, bareDir);

  const secretUrl = "https://alice:s3cr3tPass@gitee.com/team/wa2.git";
  const secretToken = "ghp_SuperSecretToken987654";
  const secretPem =
    "-----BEGIN OPENSSH PRIVATE KEY-----\nPRIVATE_BODY_LINE\n-----END OPENSSH PRIVATE KEY-----";

  // 1. 人类可读输出脱敏
  {
    const stdout = createBufferStream();
    const code = await runCli(["push", "--config", configPath], {
      stdout,
      stderr: createBufferStream(),
      createSyncEngine: () => ({
        async push() {
          return {
            outcome: "auth_error",
            message: `push ${secretUrl} token=${secretToken} ${secretPem}`,
          };
        },
      }),
    });
    assert.equal(code, 1);
    const out = stdout.toString();
    assert.doesNotMatch(out, /s3cr3tPass/);
    assert.doesNotMatch(out, /ghp_SuperSecretToken987654/);
    assert.doesNotMatch(out, /PRIVATE_BODY_LINE/);
    assert.match(out, /\[REDACTED\]/);
    assert.match(out, /\[REDACTED_PRIVATE_KEY\]/);
  }

  // 2. JSON 输出递归脱敏字符串，同时保护 sshKeyPath / knownHostsPath 正常路径
  {
    const stdout = createBufferStream();
    const code = await runCli(["verify", "--config", configPath, "--json"], {
      stdout,
      stderr: createBufferStream(),
      createSyncEngine: () => ({
        async verify() {
          return {
            ok: false,
            sshCheck: {
              ok: false,
              errorCode: "AUTH_ERROR",
              keyPath: config.sshKeyPath,
              message: `failed via ${secretUrl} Bearer abcdefgh12345678 ${secretToken}`,
            },
            knownHostsPath: config.knownHostsPath,
            remoteCheck: {
              status: "error",
              stderr: secretPem,
            },
          };
        },
      }),
    });
    assert.equal(code, 1);
    const raw = stdout.toString();
    assert.doesNotMatch(raw, /s3cr3tPass/);
    assert.doesNotMatch(raw, /abcdefgh12345678/);
    assert.doesNotMatch(raw, /ghp_SuperSecretToken987654/);
    assert.doesNotMatch(raw, /PRIVATE_BODY_LINE/);
    const parsed = JSON.parse(raw);
    assert.equal(parsed.sshCheck.keyPath, config.sshKeyPath);
    assert.equal(parsed.knownHostsPath, config.knownHostsPath);
  }

  // 3. 运行时异常（文本与 JSON）和参数错误均脱敏
  {
    const errText = createBufferStream();
    const codeText = await runCli(["push", "--config", configPath], {
      stdout: createBufferStream(),
      stderr: errText,
      createSyncEngine: () => ({
        async push() {
          throw new Error(`boom ${secretUrl} ${secretToken}`);
        },
      }),
    });
    assert.equal(codeText, 1);
    assert.doesNotMatch(errText.toString(), /s3cr3tPass|ghp_SuperSecretToken987654/);

    const outJson = createBufferStream();
    const codeJson = await runCli(["push", "--config", configPath, "--json"], {
      stdout: outJson,
      stderr: createBufferStream(),
      createSyncEngine: () => ({
        async push() {
          throw new Error(`boom ${secretPem}`);
        },
      }),
    });
    assert.equal(codeJson, 1);
    assert.doesNotMatch(outJson.toString(), /PRIVATE_BODY_LINE/);
    assert.match(JSON.parse(outJson.toString()).error, /\[REDACTED_PRIVATE_KEY\]/);

    const usageErr = createBufferStream();
    const codeUsage = await runCli([`--bad=${secretToken}`], {
      stdout: createBufferStream(),
      stderr: usageErr,
    });
    assert.equal(codeUsage, 2);
    assert.doesNotMatch(usageErr.toString(), /ghp_SuperSecretToken987654/);
    assert.match(usageErr.toString(), /\[REDACTED_TOKEN\]/);
  }
});
