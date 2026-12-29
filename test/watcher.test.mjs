import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

import { DEFAULT_CONFIG } from "../src/config.mjs";
import { createGitClient } from "../src/git-client.mjs";
import { hashFileSha256, listSaveFiles } from "../src/save-filter.mjs";
import {
  GITATTRIBUTES_CONTENT,
  createSyncEngine,
  readState,
} from "../src/sync-engine.mjs";
import { createWatcher } from "../src/watcher.mjs";
import { GIT_EXE, SSH_EXE } from "./helpers/git-tools.mjs";

// 创建临时目录并在测试结束时清理
function makeTempDir(t, prefix = "wa2-sync-t5-watcher-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

// 构造隔离测试配置
function createTestConfig(tempDir, remoteUrl = "git@gitee.com:test/repo.git", overrides = {}) {
  const runtimeDir = path.join(tempDir, ".runtime");
  const sshKeyPath = path.join(tempDir, "fake_id_rsa");
  if (!fs.existsSync(sshKeyPath)) {
    fs.writeFileSync(sshKeyPath, "FAKE-KEY\n", "utf8");
  }
  return {
    ...DEFAULT_CONFIG,
    remoteUrl,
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
    debounceMs: 4000,
    stabilityChecks: 2,
    stabilityIntervalMs: 0,
    stabilityMaxRetries: 3,
    fallbackScanIntervalMs: 30000,
    networkRetryBaseMs: 15000,
    networkRetryMaxMs: 300000,
    lockWaitTimeoutMs: 200,
    lockStaleTimeoutMs: 120000,
    keepBackups: 10,
    gameProcesses: ["WA2.exe", "WA2_JP.exe"],
    ...overrides,
  };
}

// 构造内存日志收集器
function createMemoryLogger() {
  const entries = [];
  return {
    entries,
    info(event, data) {
      entries.push({ level: "info", event, data });
    },
    warn(event, data) {
      entries.push({ level: "warn", event, data });
    },
    error(event, data) {
      entries.push({ level: "error", event, data });
    },
  };
}

// 构造确定性虚拟时钟，支持推进毫秒并观察调度延迟
function createFakeTimers() {
  let now = 0;
  let nextId = 1;
  const tasks = new Map();
  const timeoutDelays = [];
  const intervalDelays = [];

  const timers = {
    setTimeout(fn, delay = 0) {
      const id = nextId++;
      const ms = Number(delay);
      timeoutDelays.push(ms);
      tasks.set(id, {
        id,
        type: "timeout",
        fn,
        delay: ms,
        runAt: now + Math.max(0, ms),
      });
      return id;
    },
    clearTimeout(id) {
      tasks.delete(id);
    },
    setInterval(fn, delay = 0) {
      const id = nextId++;
      const ms = Number(delay);
      intervalDelays.push(ms);
      tasks.set(id, {
        id,
        type: "interval",
        fn,
        delay: ms,
        runAt: now + Math.max(1, ms),
      });
      return id;
    },
    clearInterval(id) {
      tasks.delete(id);
    },
  };

  async function flushMicrotasks(rounds = 8) {
    for (let i = 0; i < rounds; i += 1) {
      await Promise.resolve();
    }
  }

  async function advanceBy(ms) {
    const target = now + ms;
    while (true) {
      let nextTask = null;
      for (const task of tasks.values()) {
        if (task.runAt <= target) {
          if (
            nextTask === null ||
            task.runAt < nextTask.runAt ||
            (task.runAt === nextTask.runAt && task.id < nextTask.id)
          ) {
            nextTask = task;
          }
        }
      }
      if (nextTask === null) {
        break;
      }
      now = nextTask.runAt;
      if (nextTask.type === "timeout") {
        tasks.delete(nextTask.id);
      } else {
        nextTask.runAt = now + Math.max(1, nextTask.delay);
      }
      nextTask.fn();
      await flushMicrotasks();
    }
    now = target;
    await flushMicrotasks();
  }

  return {
    timers,
    timeoutDelays,
    intervalDelays,
    activeCount: () => tasks.size,
    activeTasks: () => [...tasks.values()],
    advanceBy,
    flushMicrotasks,
  };
}

// 构造可控 mock fs.watch 工厂
function createMockWatchFactory() {
  const instances = [];

  function watchFn(dir, listener) {
    const emitter = new EventEmitter();
    const record = {
      dir,
      listener,
      emitter,
      closed: false,
      emitChange(eventType, filename) {
        if (!record.closed) {
          listener(eventType, filename);
        }
      },
      emitError(err) {
        emitter.emit("error", err);
      },
    };
    emitter.close = () => {
      record.closed = true;
    };
    instances.push(record);
    return emitter;
  }

  return { watchFn, instances };
}

// 构造可控 mock 信号注册器
function createMockSignals() {
  let activeHandler = null;
  let registerCalls = 0;
  let unregisterCalls = 0;

  function registerSignals(handler) {
    registerCalls += 1;
    activeHandler = handler;
    return () => {
      unregisterCalls += 1;
      if (activeHandler === handler) {
        activeHandler = null;
      }
    };
  }

  return {
    registerSignals,
    emit(signal) {
      return activeHandler?.(signal);
    },
    get active() {
      return activeHandler !== null;
    },
    get registerCalls() {
      return registerCalls;
    },
    get unregisterCalls() {
      return unregisterCalls;
    },
  };
}

// 运行真实 git 命令以准备 bare 仓库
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

// 通过模拟手机克隆向 bare 远端提交存档更新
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
        updatedAt: "2026-12-28T05:00:00.000Z",
        sourceDevice: "android",
        files,
      },
      null,
      2,
    )}\n`,
    "utf8",
  );
  runRawGit(mobileDir, ["add", "-A"]);
  runRawGit(mobileDir, ["commit", "-m", "sync(android): update saves"]);
  runRawGit(mobileDir, ["push", "-u", "origin", "main"]);
}

test("启动自检：先 verify({ sshOnly: true }) 再 status({ remote: true })，按本地差异或未推送提交决定是否推送", async (t) => {
  const tempDir = makeTempDir(t);

  // 情况 1：hasLocalDiff 为 true 时触发 1 次 fromWatcher 推送
  {
    const calls = [];
    const engine = {
      async verify(opts) {
        calls.push(["verify", opts]);
        return { ok: true, sshCheck: { ok: true, errorCode: "OK" } };
      },
      async status(opts) {
        calls.push(["status", opts]);
        return { status: "local_ahead", hasLocalDiff: true, localHasUnpushed: false };
      },
      async push(opts) {
        calls.push(["push", opts]);
        return { outcome: "synced", commitSha: "abc1234" };
      },
    };
    const fakeTimers = createFakeTimers();
    const watchMock = createMockWatchFactory();
    const signals = createMockSignals();
    const watcher = createWatcher(createTestConfig(tempDir), {
      engine,
      logger: createMemoryLogger(),
      watchFn: watchMock.watchFn,
      timers: fakeTimers.timers,
      registerSignals: signals.registerSignals,
    });

    await watcher.start();
    assert.deepEqual(calls, [
      ["verify", { sshOnly: true }],
      ["status", { remote: true }],
      ["push", { fromWatcher: true }],
    ]);
    assert.equal(watchMock.instances.length, 1);
    assert.equal(signals.registerCalls, 1);
    await watcher.stop("SIGINT");
  }

  // 情况 2：localHasUnpushed 为 true 时触发 1 次 fromWatcher 推送
  {
    const calls = [];
    const engine = {
      async verify(opts) {
        calls.push(["verify", opts]);
        return { ok: true, sshCheck: { ok: true, errorCode: "OK" } };
      },
      async status(opts) {
        calls.push(["status", opts]);
        return { status: "local_ahead", hasLocalDiff: false, localHasUnpushed: true };
      },
      async push(opts) {
        calls.push(["push", opts]);
        return { outcome: "synced", commitSha: "def5678" };
      },
    };
    const fakeTimers = createFakeTimers();
    const watchMock = createMockWatchFactory();
    const signals = createMockSignals();
    const watcher = createWatcher(createTestConfig(tempDir), {
      engine,
      logger: createMemoryLogger(),
      watchFn: watchMock.watchFn,
      timers: fakeTimers.timers,
      registerSignals: signals.registerSignals,
    });

    await watcher.start();
    assert.deepEqual(calls, [
      ["verify", { sshOnly: true }],
      ["status", { remote: true }],
      ["push", { fromWatcher: true }],
    ]);
    await watcher.stop("SIGTERM");
  }

  // 情况 3：仅 remote_ahead 时保持状态不推送
  {
    const calls = [];
    const engine = {
      async verify(opts) {
        calls.push(["verify", opts]);
        return { ok: true, sshCheck: { ok: true, errorCode: "OK" } };
      },
      async status(opts) {
        calls.push(["status", opts]);
        return { status: "remote_ahead", hasLocalDiff: false, localHasUnpushed: false };
      },
      async push(opts) {
        calls.push(["push", opts]);
        return { outcome: "synced" };
      },
    };
    const fakeTimers = createFakeTimers();
    const watchMock = createMockWatchFactory();
    const signals = createMockSignals();
    const watcher = createWatcher(createTestConfig(tempDir), {
      engine,
      logger: createMemoryLogger(),
      watchFn: watchMock.watchFn,
      timers: fakeTimers.timers,
      registerSignals: signals.registerSignals,
    });

    await watcher.start();
    assert.deepEqual(calls, [
      ["verify", { sshOnly: true }],
      ["status", { remote: true }],
    ]);
    await watcher.stop("SIGINT");
  }
});

test("Review Focus #2 联动：真实 SyncEngine 启动落盘 sshCheck、保留 remote_ahead 且冲突后巡检静默抑制", async (t) => {
  const tempDir = makeTempDir(t);
  const bareDir = createBareRepo(tempDir);
  const config = createTestConfig(tempDir, bareDir, {
    debounceMs: 500,
    fallbackScanIntervalMs: 30000,
  });
  fs.mkdirSync(config.pcSaveDir, { recursive: true });
  fs.writeFileSync(path.join(config.pcSaveDir, "Sys.sav"), Buffer.from("pc-sys-v1"));
  fs.writeFileSync(path.join(config.pcSaveDir, "save_00.sav"), Buffer.from("pc-slot00-v1"));

  const logger = createMemoryLogger();
  const realGit = createGitClient(config, { logger });
  let lsRemoteCalls = 0;
  const git = {
    ...realGit,
    testSsh: () => ({
      ok: true,
      errorCode: "OK",
      message: "authenticated",
    }),
    lsRemoteHeads() {
      lsRemoteCalls += 1;
      return realGit.lsRemoteHeads();
    },
  };

  const baseEngine = createSyncEngine(config, { logger, git });
  await baseEngine.init();
  const initialPush = await baseEngine.push();
  assert.equal(initialPush.outcome, "synced");

  // 包装 push 以便精准等待真实异步稳定校验与锁释放完成
  const observedOutcomes = [];
  let pendingPushPromises = [];
  const engine = {
    verify: (opts) => baseEngine.verify(opts),
    status: (opts) => baseEngine.status(opts),
    push(opts) {
      const p = baseEngine.push(opts).then((res) => {
        observedOutcomes.push(res.outcome);
        return res;
      });
      pendingPushPromises.push(p);
      return p;
    },
  };
  async function waitForAllPushes() {
    while (pendingPushPromises.length > 0) {
      const batch = pendingPushPromises;
      pendingPushPromises = [];
      await Promise.all(batch);
      await fakeTimers.flushMicrotasks();
    }
  }

  // 手机端推送新进度，本地无改动
  pushFromMobileClone(tempDir, bareDir, {
    "Sys.sav": Buffer.from("android-sys-v2"),
    "save_00.sav": Buffer.from("android-slot00-v2"),
  });

  const fakeTimers = createFakeTimers();
  const watchMock = createMockWatchFactory();
  const signals = createMockSignals();
  const watcher = createWatcher(config, {
    engine,
    logger,
    watchFn: watchMock.watchFn,
    timers: fakeTimers.timers,
    registerSignals: signals.registerSignals,
  });

  await watcher.start();
  const stateAfterStart = readState(config.stateFile);
  assert.equal(stateAfterStart.sshCheck?.ok, true);
  assert.equal(stateAfterStart.sshCheck?.errorCode, "OK");
  assert.equal(stateAfterStart.status, "remote_ahead");
  assert.deepEqual(observedOutcomes, []);

  // 本地修改 .sav 触发一次冲突，随后连续 3 次 30 秒巡检应命中 conflict_suppressed 且不再探测远端
  fs.writeFileSync(path.join(config.pcSaveDir, "save_00.sav"), Buffer.from("pc-diverged-v2"));
  watchMock.instances[0].emitChange("change", "save_00.sav");
  await fakeTimers.advanceBy(500);
  await waitForAllPushes();

  const stateAfterConflict = readState(config.stateFile);
  assert.equal(stateAfterConflict.status, "conflict_remote_ahead");
  assert.deepEqual(observedOutcomes, ["conflict_remote_ahead"]);
  const lsCountAfterConflict = lsRemoteCalls;

  for (let i = 0; i < 3; i += 1) {
    await fakeTimers.advanceBy(30000);
    await waitForAllPushes();
  }
  assert.deepEqual(observedOutcomes, [
    "conflict_remote_ahead",
    "conflict_suppressed",
    "conflict_suppressed",
    "conflict_suppressed",
  ]);
  assert.equal(lsRemoteCalls, lsCountAfterConflict);
  assert.equal(
    fakeTimers.activeTasks().filter((task) => task.type === "timeout").length,
    0,
  );

  await watcher.stop("SIGTERM");
});

test("start 幂等与启动中途收到 stop 不泄漏监听句柄或定时器", async (t) => {
  const tempDir = makeTempDir(t);

  // 重复调用 start 只挂载一次 watch 与信号
  {
    let verifyCalls = 0;
    let statusCalls = 0;
    const engine = {
      async verify() {
        verifyCalls += 1;
        return { ok: true };
      },
      async status() {
        statusCalls += 1;
        return { status: "synced", hasLocalDiff: false, localHasUnpushed: false };
      },
      async push() {
        return { outcome: "idle" };
      },
    };
    const fakeTimers = createFakeTimers();
    const watchMock = createMockWatchFactory();
    const signals = createMockSignals();
    const watcher = createWatcher(createTestConfig(tempDir), {
      engine,
      logger: createMemoryLogger(),
      watchFn: watchMock.watchFn,
      timers: fakeTimers.timers,
      registerSignals: signals.registerSignals,
    });

    await Promise.all([watcher.start(), watcher.start()]);
    await watcher.start();
    assert.equal(verifyCalls, 1);
    assert.equal(statusCalls, 1);
    assert.equal(watchMock.instances.length, 1);
    assert.equal(signals.registerCalls, 1);
    await watcher.stop("SIGINT");
  }

  // 启动阶段 verify 尚未完成时通过信号回调停机：等待 verify 完成、注销信号且不挂载 watch 与定时器
  {
    let releaseVerify;
    let statusCalled = false;
    const engine = {
      verify() {
        return new Promise((resolve) => {
          releaseVerify = resolve;
        });
      },
      async status() {
        statusCalled = true;
        return { status: "synced", hasLocalDiff: false, localHasUnpushed: false };
      },
      async push() {
        throw new Error("stop 后不应再调用 push");
      },
    };
    const fakeTimers = createFakeTimers();
    const watchMock = createMockWatchFactory();
    const signals = createMockSignals();
    const watcher = createWatcher(createTestConfig(tempDir), {
      engine,
      logger: createMemoryLogger(),
      watchFn: watchMock.watchFn,
      timers: fakeTimers.timers,
      registerSignals: signals.registerSignals,
    });

    const startPromise = watcher.start();
    assert.equal(signals.registerCalls, 1);
    assert.equal(signals.active, true);

    let stopDone = false;
    const stopPromise = Promise.resolve(signals.emit("SIGINT")).then(() => {
      stopDone = true;
    });
    await fakeTimers.flushMicrotasks();
    assert.equal(stopDone, false);
    assert.equal(signals.active, false);
    assert.equal(signals.unregisterCalls, 1);

    releaseVerify({ ok: true });
    await Promise.all([startPromise, stopPromise]);

    assert.equal(stopDone, true);
    assert.equal(statusCalled, false);
    assert.equal(watchMock.instances.length, 0);
    assert.equal(fakeTimers.activeCount(), 0);
  }

  // 启动阶段 status 尚未完成时通过信号回调停机：等待 status 完成、跳过首推、注销信号且不挂载监听
  {
    let releaseStatus;
    let pushCalled = false;
    const engine = {
      async verify() {
        return { ok: true };
      },
      status() {
        return new Promise((resolve) => {
          releaseStatus = resolve;
        });
      },
      async push() {
        pushCalled = true;
        return { outcome: "synced" };
      },
    };
    const fakeTimers = createFakeTimers();
    const watchMock = createMockWatchFactory();
    const signals = createMockSignals();
    const watcher = createWatcher(createTestConfig(tempDir), {
      engine,
      logger: createMemoryLogger(),
      watchFn: watchMock.watchFn,
      timers: fakeTimers.timers,
      registerSignals: signals.registerSignals,
    });

    const startPromise = watcher.start();
    await fakeTimers.flushMicrotasks();
    assert.equal(signals.active, true);

    const stopPromise = Promise.resolve(signals.emit("SIGTERM"));
    releaseStatus({ status: "local_ahead", hasLocalDiff: true, localHasUnpushed: false });
    await Promise.all([startPromise, stopPromise]);

    assert.equal(pushCalled, false);
    assert.equal(signals.active, false);
    assert.equal(signals.unregisterCalls, 1);
    assert.equal(watchMock.instances.length, 0);
    assert.equal(fakeTimers.activeCount(), 0);
  }
});

test("fs.watch 白名单过滤：忽略 D3D.ini、SYSTEM.ini、wa2-preload.dat，仅对 .sav 或 filename == null 触发防抖", async (t) => {
  const tempDir = makeTempDir(t);
  const pushCalls = [];
  const engine = {
    async verify() {
      return { ok: true };
    },
    async status() {
      return { status: "synced", hasLocalDiff: false, localHasUnpushed: false };
    },
    async push(opts) {
      pushCalls.push(opts);
      return { outcome: "synced" };
    },
  };

  const fakeTimers = createFakeTimers();
  const watchMock = createMockWatchFactory();
  const signals = createMockSignals();
  const watcher = createWatcher(
    createTestConfig(tempDir, "git@gitee.com:test/repo.git", {
      debounceMs: 4000,
      fallbackScanIntervalMs: 0,
    }),
    {
      engine,
      logger: createMemoryLogger(),
      watchFn: watchMock.watchFn,
      timers: fakeTimers.timers,
      registerSignals: signals.registerSignals,
    },
  );

  await watcher.start();
  const handle = watchMock.instances[0];

  // 非存档文件连续写入零次触发防抖与同步
  handle.emitChange("change", "D3D.ini");
  handle.emitChange("change", "SYSTEM.ini");
  handle.emitChange("rename", "wa2-preload.dat");
  handle.emitChange("change", "nested/save_00.sav");
  handle.emitChange("change", "");
  assert.equal(fakeTimers.timeoutDelays.length, 0);
  await fakeTimers.advanceBy(10000);
  assert.equal(pushCalls.length, 0);

  // filename 为 null 时保守触发防抖
  handle.emitChange("change", null);
  assert.equal(fakeTimers.timeoutDelays.length, 1);
  await fakeTimers.advanceBy(4000);
  assert.equal(pushCalls.length, 1);
  assert.deepEqual(pushCalls[0], { fromWatcher: true });

  // 合法 .SAV（大小写不敏感）正常触发
  handle.emitChange("change", "Sys.SAV");
  await fakeTimers.advanceBy(4000);
  assert.equal(pushCalls.length, 2);

  await watcher.stop("SIGINT");
});

test("防抖合并：窗口内连续 5 次 .sav 写入合并为恰好 1 次 engine.push({ fromWatcher: true })", async (t) => {
  const tempDir = makeTempDir(t);
  const pushCalls = [];
  const engine = {
    async verify() {
      return { ok: true };
    },
    async status() {
      return { status: "synced", hasLocalDiff: false, localHasUnpushed: false };
    },
    async push(opts) {
      pushCalls.push(opts);
      return { outcome: "synced" };
    },
  };

  const fakeTimers = createFakeTimers();
  const watchMock = createMockWatchFactory();
  const signals = createMockSignals();
  const watcher = createWatcher(
    createTestConfig(tempDir, "git@gitee.com:test/repo.git", {
      debounceMs: 4000,
      fallbackScanIntervalMs: 0,
    }),
    {
      engine,
      logger: createMemoryLogger(),
      watchFn: watchMock.watchFn,
      timers: fakeTimers.timers,
      registerSignals: signals.registerSignals,
    },
  );

  await watcher.start();
  const handle = watchMock.instances[0];

  for (let i = 0; i < 5; i += 1) {
    handle.emitChange("change", `save_0${i}.sav`);
    await fakeTimers.advanceBy(1000);
  }
  assert.equal(pushCalls.length, 0);

  await fakeTimers.advanceBy(3000);
  assert.equal(pushCalls.length, 1);
  assert.deepEqual(pushCalls[0], { fromWatcher: true });

  await watcher.stop("SIGINT");
});

test("单飞串行化与尾部合并：同步进行中再来多次事件，等当前结束补跑恰好 1 次", async (t) => {
  const tempDir = makeTempDir(t);
  let active = 0;
  let maxConcurrency = 0;
  const resolvers = [];
  const pushCalls = [];

  const engine = {
    async verify() {
      return { ok: true };
    },
    async status() {
      return { status: "synced", hasLocalDiff: false, localHasUnpushed: false };
    },
    push(opts) {
      pushCalls.push(opts);
      active += 1;
      maxConcurrency = Math.max(maxConcurrency, active);
      return new Promise((resolve) => {
        resolvers.push((result) => {
          active -= 1;
          resolve(result);
        });
      });
    },
  };

  const fakeTimers = createFakeTimers();
  const watchMock = createMockWatchFactory();
  const signals = createMockSignals();
  const watcher = createWatcher(
    createTestConfig(tempDir, "git@gitee.com:test/repo.git", {
      debounceMs: 100,
      fallbackScanIntervalMs: 0,
    }),
    {
      engine,
      logger: createMemoryLogger(),
      watchFn: watchMock.watchFn,
      timers: fakeTimers.timers,
      registerSignals: signals.registerSignals,
    },
  );

  await watcher.start();
  const handle = watchMock.instances[0];

  // 启动第 1 次在途 push
  watcher.triggerNow("first");
  await fakeTimers.flushMicrotasks();
  assert.equal(pushCalls.length, 1);
  assert.equal(active, 1);

  // 在第 1 次 push 尚未完成时连续来了多次触发（防抖与直接触发）
  handle.emitChange("change", "save_01.sav");
  await fakeTimers.advanceBy(100);
  watcher.triggerNow("second");
  watcher.triggerNow("third");
  await fakeTimers.flushMicrotasks();

  // 仍保持单飞，不并发开启第 2 次
  assert.equal(pushCalls.length, 1);
  assert.equal(maxConcurrency, 1);

  // 结束第 1 次后自动补跑恰好 1 次
  resolvers.shift()({ outcome: "synced" });
  await fakeTimers.flushMicrotasks();
  assert.equal(pushCalls.length, 2);
  assert.equal(maxConcurrency, 1);

  // 结束补跑后不再额外触发
  resolvers.shift()({ outcome: "synced" });
  await fakeTimers.flushMicrotasks();
  assert.equal(pushCalls.length, 2);
  assert.equal(active, 0);

  await watcher.stop("SIGINT");
});

test("network_retry 指数退避翻倍至上限、成功后清零，且对 0 值下限安全防护", async (t) => {
  const tempDir = makeTempDir(t);

  // 常规正数退避序列：10 -> 20 -> 35 -> 35，synced 后清零回 10
  {
    const outcomes = [
      { outcome: "network_retry" },
      { outcome: "network_retry" },
      { outcome: "network_retry" },
      { outcome: "network_retry" },
      { outcome: "synced" },
      { outcome: "network_retry" },
    ];
    let index = 0;
    const engine = {
      async verify() {
        return { ok: true };
      },
      async status() {
        return { status: "synced", hasLocalDiff: false, localHasUnpushed: false };
      },
      async push() {
        return outcomes[index++] ?? { outcome: "idle" };
      },
    };

    const fakeTimers = createFakeTimers();
    const watchMock = createMockWatchFactory();
    const signals = createMockSignals();
    const watcher = createWatcher(
      createTestConfig(tempDir, "git@gitee.com:test/repo.git", {
        debounceMs: 50,
        fallbackScanIntervalMs: 0,
        networkRetryBaseMs: 10,
        networkRetryMaxMs: 35,
      }),
      {
        engine,
        logger: createMemoryLogger(),
        watchFn: watchMock.watchFn,
        timers: fakeTimers.timers,
        registerSignals: signals.registerSignals,
      },
    );

    await watcher.start();
    watcher.triggerNow("initial");
    await fakeTimers.flushMicrotasks();
    assert.deepEqual(fakeTimers.timeoutDelays, [10]);

    await fakeTimers.advanceBy(10);
    assert.deepEqual(fakeTimers.timeoutDelays, [10, 20]);

    await fakeTimers.advanceBy(20);
    assert.deepEqual(fakeTimers.timeoutDelays, [10, 20, 35]);

    await fakeTimers.advanceBy(35);
    assert.deepEqual(fakeTimers.timeoutDelays, [10, 20, 35, 35]);

    // 第 5 次返回 synced，不再调度重试且清零退避
    await fakeTimers.advanceBy(35);
    assert.deepEqual(fakeTimers.timeoutDelays, [10, 20, 35, 35]);
    assert.equal(fakeTimers.activeCount(), 0);

    // 再次遇到 network_retry 时从 base (10) 重新开始
    watcher.triggerNow("after_reset");
    await fakeTimers.flushMicrotasks();
    assert.deepEqual(fakeTimers.timeoutDelays, [10, 20, 35, 35, 10]);

    await watcher.stop("SIGINT");
  }

  // 防呆：networkRetryBaseMs=0 且 networkRetryMaxMs=0 时绝不以 0ms 紧循环调度
  {
    const engine = {
      async verify() {
        return { ok: true };
      },
      async status() {
        return { status: "synced", hasLocalDiff: false, localHasUnpushed: false };
      },
      async push() {
        return { outcome: "network_retry" };
      },
    };
    const fakeTimers = createFakeTimers();
    const watchMock = createMockWatchFactory();
    const signals = createMockSignals();
    const watcher = createWatcher(
      createTestConfig(tempDir, "git@gitee.com:test/repo.git", {
        fallbackScanIntervalMs: 0,
        networkRetryBaseMs: 0,
        networkRetryMaxMs: 0,
      }),
      {
        engine,
        logger: createMemoryLogger(),
        watchFn: watchMock.watchFn,
        timers: fakeTimers.timers,
        registerSignals: signals.registerSignals,
      },
    );

    await watcher.start();
    watcher.triggerNow("zero_guard");
    await fakeTimers.flushMicrotasks();
    assert.equal(fakeTimers.timeoutDelays.length, 1);
    assert.ok(fakeTimers.timeoutDelays[0] > 0);
    await watcher.stop("SIGINT");
  }
});

test("30 秒兜底巡检直接调用 push({ fromWatcher: true })，遇 idle 或 conflict_suppressed 不触发退避重试", async (t) => {
  const tempDir = makeTempDir(t);
  const outcomes = [{ outcome: "idle" }, { outcome: "conflict_suppressed" }];
  const pushCalls = [];
  const engine = {
    async verify() {
      return { ok: true };
    },
    async status() {
      return { status: "synced", hasLocalDiff: false, localHasUnpushed: false };
    },
    async push(opts) {
      pushCalls.push(opts);
      return outcomes.shift() ?? { outcome: "idle" };
    },
  };

  const fakeTimers = createFakeTimers();
  const watchMock = createMockWatchFactory();
  const signals = createMockSignals();
  const watcher = createWatcher(
    createTestConfig(tempDir, "git@gitee.com:test/repo.git", {
      fallbackScanIntervalMs: 30000,
    }),
    {
      engine,
      logger: createMemoryLogger(),
      watchFn: watchMock.watchFn,
      timers: fakeTimers.timers,
      registerSignals: signals.registerSignals,
    },
  );

  await watcher.start();
  assert.deepEqual(fakeTimers.intervalDelays, [30000]);

  await fakeTimers.advanceBy(30000);
  assert.equal(pushCalls.length, 1);
  assert.deepEqual(pushCalls[0], { fromWatcher: true });
  assert.equal(fakeTimers.timeoutDelays.length, 0);

  await fakeTimers.advanceBy(30000);
  assert.equal(pushCalls.length, 2);
  assert.deepEqual(pushCalls[1], { fromWatcher: true });
  assert.equal(fakeTimers.timeoutDelays.length, 0);

  await watcher.stop("SIGTERM");

  // fallbackScanIntervalMs === 0 时不注册 setInterval
  const zeroTimers = createFakeTimers();
  const watcherZero = createWatcher(
    createTestConfig(tempDir, "git@gitee.com:test/repo.git", {
      fallbackScanIntervalMs: 0,
    }),
    {
      engine,
      logger: createMemoryLogger(),
      watchFn: createMockWatchFactory().watchFn,
      timers: zeroTimers.timers,
      registerSignals: createMockSignals().registerSignals,
    },
  );
  await watcherZero.start();
  assert.deepEqual(zeroTimers.intervalDelays, []);
  await watcherZero.stop("SIGINT");
});

test("fs.watch 抛错或触发 error 事件后关闭旧句柄并定时重挂，stop 时清理重挂定时器", async (t) => {
  const tempDir = makeTempDir(t);
  const pushCalls = [];
  const engine = {
    async verify() {
      return { ok: true };
    },
    async status() {
      return { status: "synced", hasLocalDiff: false, localHasUnpushed: false };
    },
    async push(opts) {
      pushCalls.push(opts);
      return { outcome: "synced" };
    },
  };

  let attempts = 0;
  const mockFactory = createMockWatchFactory();
  const flakyWatchFn = (dir, listener) => {
    attempts += 1;
    if (attempts === 1) {
      const err = new Error("ENOENT: save dir temporarily missing");
      err.code = "ENOENT";
      throw err;
    }
    return mockFactory.watchFn(dir, listener);
  };

  const fakeTimers = createFakeTimers();
  const signals = createMockSignals();
  const watcher = createWatcher(
    createTestConfig(tempDir, "git@gitee.com:test/repo.git", {
      debounceMs: 200,
      fallbackScanIntervalMs: 0,
    }),
    {
      engine,
      logger: createMemoryLogger(),
      watchFn: flakyWatchFn,
      timers: fakeTimers.timers,
      registerSignals: signals.registerSignals,
    },
  );

  // 首次挂载失败，不抛异常，进入定时重挂
  await watcher.start();
  assert.equal(attempts, 1);
  assert.equal(mockFactory.instances.length, 0);

  // 推进时间完成重挂
  await fakeTimers.advanceBy(10000);
  assert.equal(attempts, 2);
  assert.equal(mockFactory.instances.length, 1);

  // 重挂后的句柄触发 error 事件 -> 关闭旧句柄并再次定时重挂
  const firstInstance = mockFactory.instances[0];
  firstInstance.emitError(new Error("EPERM: watch handle lost"));
  assert.equal(firstInstance.closed, true);

  await fakeTimers.advanceBy(10000);
  assert.equal(attempts, 3);
  assert.equal(mockFactory.instances.length, 2);

  // 新句柄能正常接收 .sav 事件并推送
  mockFactory.instances[1].emitChange("change", "Sys.sav");
  await fakeTimers.advanceBy(200);
  assert.equal(pushCalls.length, 1);

  // 再次出错进入等待重挂期间调用 stop，应清理重挂定时器且不再重挂
  mockFactory.instances[1].emitError(new Error("watch lost before stop"));
  await watcher.stop("SIGINT");
  assert.equal(fakeTimers.activeCount(), 0);
  await fakeTimers.advanceBy(20000);
  assert.equal(attempts, 3);
});

test("stop(SIGINT/SIGTERM) 幂等：拒绝新触发、等待在途 push 完成后 resolve，并清理所有定时器与句柄", async (t) => {
  const tempDir = makeTempDir(t);
  let resolveInFlight;
  let pushCount = 0;

  const engine = {
    async verify() {
      return { ok: true };
    },
    async status() {
      return { status: "synced", hasLocalDiff: false, localHasUnpushed: false };
    },
    push() {
      pushCount += 1;
      return new Promise((resolve) => {
        resolveInFlight = resolve;
      });
    },
  };

  const fakeTimers = createFakeTimers();
  const watchMock = createMockWatchFactory();
  const signals = createMockSignals();
  const watcher = createWatcher(
    createTestConfig(tempDir, "git@gitee.com:test/repo.git", {
      debounceMs: 500,
      fallbackScanIntervalMs: 30000,
    }),
    {
      engine,
      logger: createMemoryLogger(),
      watchFn: watchMock.watchFn,
      timers: fakeTimers.timers,
      registerSignals: signals.registerSignals,
    },
  );

  await watcher.start();
  const handle = watchMock.instances[0];
  watcher.triggerNow("in_flight");
  await fakeTimers.flushMicrotasks();
  assert.equal(pushCount, 1);

  // 在途期间制造一个挂起防抖与尾部触发
  handle.emitChange("change", "save_01.sav");
  watcher.triggerNow("should_drop_on_stop");

  // 通过信号处理器和显式 stop 重复触发，验证幂等且等待在途 push 完成
  let stopResolved = false;
  const stopPromise1 = Promise.resolve(signals.emit("SIGINT")).then(() => {
    stopResolved = true;
  });
  const stopPromise2 = watcher.stop("SIGTERM");

  await fakeTimers.flushMicrotasks();
  assert.equal(stopResolved, false);
  assert.equal(handle.closed, true);
  assert.equal(signals.active, false);
  assert.equal(signals.unregisterCalls, 1);
  assert.equal(fakeTimers.activeCount(), 0);

  // stop 后再发 triggerNow 与 watch 事件均被忽略
  watcher.triggerNow("after_stop");
  handle.emitChange("change", "save_02.sav");
  assert.equal(fakeTimers.activeCount(), 0);

  // 放行当前 push，stop 随之 resolve 且不再补跑第 2 次 push
  resolveInFlight({ outcome: "synced" });
  await Promise.all([stopPromise1, stopPromise2]);
  assert.equal(stopResolved, true);
  assert.equal(pushCount, 1);
});

test("回归（Important #1）：启用兜底巡检与指数退避时，巡检避让活跃退避排期且新文件变更仍可提前触发", async (t) => {
  const tempDir = makeTempDir(t);
  const outcomes = [
    { outcome: "network_retry" },
    { outcome: "network_retry" },
    { outcome: "network_retry" },
    { outcome: "network_retry" },
    { outcome: "synced" },
    { outcome: "idle" },
  ];
  let pushCalls = 0;
  const engine = {
    async verify() {
      return { ok: true };
    },
    async status() {
      return { status: "synced", hasLocalDiff: false, localHasUnpushed: false };
    },
    async push() {
      pushCalls += 1;
      return outcomes.shift() ?? { outcome: "idle" };
    },
  };

  const fakeTimers = createFakeTimers();
  const watchMock = createMockWatchFactory();
  const signals = createMockSignals();
  const watcher = createWatcher(
    createTestConfig(tempDir, "git@gitee.com:test/repo.git", {
      debounceMs: 200,
      fallbackScanIntervalMs: 1000,
      networkRetryBaseMs: 1000,
      networkRetryMaxMs: 8000,
    }),
    {
      engine,
      logger: createMemoryLogger(),
      watchFn: watchMock.watchFn,
      timers: fakeTimers.timers,
      registerSignals: signals.registerSignals,
    },
  );

  await watcher.start();

  // 第 1 次触发返回 network_retry，排期 1000ms
  watcher.triggerNow("initial_fail");
  await fakeTimers.flushMicrotasks();
  assert.equal(pushCalls, 1);
  assert.deepEqual(fakeTimers.timeoutDelays, [1000]);

  // 推进 1000ms 后执行第 2 次重试，排期翻倍为 2000ms
  await fakeTimers.advanceBy(1000);
  assert.equal(pushCalls, 2);
  assert.deepEqual(fakeTimers.timeoutDelays, [1000, 2000]);

  // 中途经过 1000ms 巡检时刻时巡检应主动避让，不打断 2000ms 退避
  await fakeTimers.advanceBy(1000);
  assert.equal(pushCalls, 2);
  assert.deepEqual(fakeTimers.timeoutDelays, [1000, 2000]);

  // 再推进 1000ms 到达 2000ms 退避点，执行第 3 次重试并排期 4000ms
  await fakeTimers.advanceBy(1000);
  assert.equal(pushCalls, 3);
  assert.deepEqual(fakeTimers.timeoutDelays, [1000, 2000, 4000]);

  // 连续跨过 3 次 1000ms 巡检均保持避让
  await fakeTimers.advanceBy(3000);
  assert.equal(pushCalls, 3);

  // 到达 4000ms 退避点，执行第 4 次重试并排期 8000ms
  await fakeTimers.advanceBy(1000);
  assert.equal(pushCalls, 4);
  assert.deepEqual(fakeTimers.timeoutDelays, [1000, 2000, 4000, 8000]);

  // 活跃退避期内新 .sav 写入防抖允许提前触发并恢复同步
  watchMock.instances[0].emitChange("change", "save_00.sav");
  await fakeTimers.advanceBy(200);
  assert.equal(pushCalls, 5);

  // 同步成功后退避定时器清零，后续巡检恢复正常运行
  await fakeTimers.advanceBy(1000);
  assert.equal(pushCalls, 6);

  await watcher.stop("SIGINT");
});

test("回归（Important #3）：日志写盘同步抛错不打断守护循环与停机，且无 unhandledRejection", async (t) => {
  const tempDir = makeTempDir(t);
  const unhandled = [];
  const onUnhandled = (reason) => {
    unhandled.push(reason);
  };
  process.on("unhandledRejection", onUnhandled);
  t.after(() => {
    process.off("unhandledRejection", onUnhandled);
  });

  const brokenLogger = {
    info() {
      throw new Error("ENOSPC: disk full on info");
    },
    warn() {
      throw new Error("ENOSPC: disk full on warn");
    },
    error() {
      throw new Error("ENOSPC: disk full on error");
    },
  };

  let pushCalls = 0;
  const engine = {
    async verify() {
      return { ok: false, sshCheck: { ok: false, errorCode: "NETWORK", message: "offline" } };
    },
    async status() {
      return { status: "synced", hasLocalDiff: false, localHasUnpushed: false };
    },
    async push() {
      pushCalls += 1;
      if (pushCalls === 1) {
        throw new Error("transient push crash");
      }
      if (pushCalls === 2) {
        return { outcome: "network_retry" };
      }
      return { outcome: "synced" };
    },
  };

  const fakeTimers = createFakeTimers();
  const watchMock = createMockWatchFactory();
  const signals = createMockSignals();
  const watcher = createWatcher(
    createTestConfig(tempDir, "git@gitee.com:test/repo.git", {
      debounceMs: 100,
      fallbackScanIntervalMs: 500,
      networkRetryBaseMs: 200,
      networkRetryMaxMs: 400,
    }),
    {
      engine,
      logger: brokenLogger,
      watchFn: watchMock.watchFn,
      timers: fakeTimers.timers,
      registerSignals: signals.registerSignals,
    },
  );

  await watcher.start();
  watchMock.instances[0].emitChange("change", "Sys.sav");
  await fakeTimers.advanceBy(100);
  assert.equal(pushCalls, 1);

  watcher.triggerNow("after_error");
  await fakeTimers.flushMicrotasks();
  assert.equal(pushCalls, 2);

  await fakeTimers.advanceBy(200);
  assert.equal(pushCalls, 3);

  await watcher.stop("SIGTERM");
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(unhandled.length, 0);
});
