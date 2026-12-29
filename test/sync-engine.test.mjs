import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";

import { DEFAULT_CONFIG, GITEE_KNOWN_HOSTS_LINE } from "../src/config.mjs";
import { hashFileSha256, listSaveFiles } from "../src/save-filter.mjs";
import { createGitClient } from "../src/git-client.mjs";
import { acquireLock, withLock } from "../src/lock.mjs";
import {
  GITATTRIBUTES_CONTENT,
  createSyncEngine,
  readState,
  writeStateAtomic,
} from "../src/sync-engine.mjs";
import { GIT_EXE, SSH_EXE } from "./helpers/git-tools.mjs";

// 创建临时测试目录并在当前测试结束后自动清理
function makeTempDir(t, prefix = "wa2-sync-t4-engine-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

// 在指定目录运行真实 git 命令，供测试搭建 bare 远端与手机模拟仓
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

// 创建本地 bare 远端仓库
function createBareRepo(parentDir, name = "remote.git", defaultBranch = "main") {
  const bareDir = path.join(parentDir, name);
  fs.mkdirSync(bareDir, { recursive: true });
  runRawGit(bareDir, ["init", "--bare", "-b", defaultBranch]);
  return bareDir;
}

// 写入游戏存档目录中的 .sav 与受保护的非 .sav 配置文件
function seedPcSaveDir(pcSaveDir, saves = {}, extras = {}) {
  fs.mkdirSync(pcSaveDir, { recursive: true });
  const defaultSaves = {
    "Sys.sav": Buffer.from("pc-sys-v1\x00\x01\x02", "binary"),
    "save_00.sav": Buffer.from("pc-slot00-v1\r\nbin", "binary"),
    "save_Q.sav": Buffer.from("pc-quick-v1", "binary"),
    ...saves,
  };
  for (const [name, content] of Object.entries(defaultSaves)) {
    fs.writeFileSync(path.join(pcSaveDir, name), content);
  }

  const defaultExtras = {
    "D3D.ini": "[D3D]\r\nWidth=1280\r\n",
    "SYSTEM.ini": "[SYSTEM]\r\nFullScreen=0\r\n",
    "wa2-preload.dat": Buffer.from("preload-binary-pc", "utf8"),
    ...extras,
  };
  for (const [name, content] of Object.entries(defaultExtras)) {
    fs.writeFileSync(path.join(pcSaveDir, name), content);
  }
}

// 构造隔离到临时目录的引擎配置
function createTestConfig(tempDir, remoteUrl, overrides = {}) {
  const runtimeDir = path.join(tempDir, ".runtime");
  const sshKeyPath = path.join(tempDir, "fake_id_rsa");
  if (!fs.existsSync(sshKeyPath)) {
    fs.writeFileSync(sshKeyPath, "FAKE-KEY-PLACEHOLDER\n", "utf8");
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
    gitAuthorName: "TestUser",
    gitAuthorEmail: "test@example.com",
    stabilityChecks: 2,
    stabilityIntervalMs: 0,
    stabilityMaxRetries: 3,
    lockWaitTimeoutMs: 200,
    lockStaleTimeoutMs: 120000,
    keepBackups: 10,
    gameProcesses: ["WA2.exe", "WA2_JP.exe"],
    ...overrides,
  };
}

// 构造静默内存日志记录器，便于断言日志事件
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

// 使用独立手机模拟克隆向 bare 远端提交存档变更并返回新 SHA
function pushFromMobileClone(tempDir, bareDir, options = {}) {
  const {
    cloneName = "mobile-clone",
    branch = "main",
    saves = {},
    removeSaves = [],
    extraFiles = {},
    sourceDevice = "android",
    updatedAt = "2026-12-28T03:00:00.000Z",
    commitMessage = "sync(android): mobile progress",
    clearAllSaves = false,
  } = options;

  const mobileDir = path.join(tempDir, cloneName);
  if (!fs.existsSync(path.join(mobileDir, ".git"))) {
    fs.mkdirSync(mobileDir, { recursive: true });
    runRawGit(mobileDir, ["init", "-b", branch]);
    runRawGit(mobileDir, ["remote", "add", "origin", bareDir]);
    runRawGit(mobileDir, ["config", "user.name", "TestUser"]);
    runRawGit(mobileDir, ["config", "user.email", "test@example.com"]);
  }

  const heads = runRawGit(mobileDir, ["ls-remote", "--heads", "origin", branch]).trim();
  if (heads.length > 0) {
    runRawGit(mobileDir, ["fetch", "origin", branch]);
    runRawGit(mobileDir, ["checkout", "-f", "-B", branch, `origin/${branch}`]);
    runRawGit(mobileDir, ["clean", "-fd"]);
  }

  const savesDir = path.join(mobileDir, "saves");
  if (clearAllSaves) {
    fs.rmSync(savesDir, { recursive: true, force: true });
  } else {
    fs.mkdirSync(savesDir, { recursive: true });
    for (const name of removeSaves) {
      fs.rmSync(path.join(savesDir, name), { force: true });
    }
    for (const [name, content] of Object.entries(saves)) {
      fs.writeFileSync(path.join(savesDir, name), content);
    }
  }

  for (const [relPath, content] of Object.entries(extraFiles)) {
    const targetPath = path.join(mobileDir, relPath);
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    fs.writeFileSync(targetPath, content);
  }

  fs.writeFileSync(path.join(mobileDir, ".gitattributes"), GITATTRIBUTES_CONTENT, "utf8");

  const manifestFiles = {};
  if (fs.existsSync(savesDir)) {
    for (const name of listSaveFiles(savesDir)) {
      const fullPath = path.join(savesDir, name);
      const stat = fs.statSync(fullPath);
      manifestFiles[name] = {
        size: stat.size,
        sha256: hashFileSha256(fullPath),
        mtimeMs: stat.mtimeMs,
      };
    }
  }

  const manifest = {
    schemaVersion: 1,
    updatedAt,
    sourceDevice,
    files: manifestFiles,
  };
  fs.writeFileSync(
    path.join(mobileDir, "manifest.json"),
    `${JSON.stringify(manifest, null, 2)}\n`,
    "utf8",
  );

  runRawGit(mobileDir, ["add", "-A"]);
  runRawGit(mobileDir, ["commit", "-m", commitMessage]);
  runRawGit(mobileDir, ["push", "-u", "origin", branch]);
  return runRawGit(mobileDir, ["rev-parse", "HEAD"]).trim();
}

test("场景 1：init 创建目录、known_hosts、按 force 写入配置与 main 分支镜像仓", async (t) => {
  const tempDir = makeTempDir(t);
  const bareDir = createBareRepo(tempDir);
  const config = createTestConfig(tempDir, bareDir);
  const configPath = path.join(tempDir, ".runtime", "config.json");
  const logger = createMemoryLogger();
  const engine = createSyncEngine(config, { logger });

  const first = await engine.init({ configPath });
  assert.equal(first.ok, true);
  assert.equal(first.repoDir, config.repoDir);
  assert.equal(first.configPath, configPath);
  assert.equal(first.configWritten, true);
  assert.equal(first.knownHostsPath, config.knownHostsPath);

  assert.equal(fs.existsSync(config.logDir), true);
  assert.equal(fs.existsSync(path.join(config.repoDir, ".git")), true);
  assert.equal(
    fs.readFileSync(config.knownHostsPath, "utf8").trim(),
    GITEE_KNOWN_HOSTS_LINE,
  );

  const headRef = runRawGit(config.repoDir, ["symbolic-ref", "HEAD"]).trim();
  assert.equal(headRef, "refs/heads/main");

  const writtenConfig = JSON.parse(fs.readFileSync(configPath, "utf8"));
  assert.equal(writtenConfig.remoteUrl, bareDir);
  assert.equal(writtenConfig.branch, "main");

  // 修改已有配置文件后不传 force 应保留原配置
  const customMarker = { ...writtenConfig, keepBackups: 25 };
  fs.writeFileSync(configPath, `${JSON.stringify(customMarker, null, 2)}\n`, "utf8");
  const second = await engine.init({ configPath });
  assert.equal(second.configWritten, false);
  assert.equal(JSON.parse(fs.readFileSync(configPath, "utf8")).keepBackups, 25);

  // 传 force: true 时应覆写配置文件
  const third = await engine.init({ configPath, force: true });
  assert.equal(third.configWritten, true);
  assert.equal(JSON.parse(fs.readFileSync(configPath, "utf8")).keepBackups, 10);
});

test("场景 2：verify 持久化 sshCheck 到 state.json，并校验 empty / main_exists / unexpected_branch", async (t) => {
  const tempDir = makeTempDir(t);
  const bareDir = createBareRepo(tempDir);
  const config = createTestConfig(tempDir, bareDir);
  seedPcSaveDir(config.pcSaveDir);
  const logger = createMemoryLogger();
  const realGit = createGitClient(config, { logger });
  const git = {
    ...realGit,
    testSsh: () => ({
      ok: true,
      errorCode: "OK",
      message: "Hi TestUser(@TestUser)! You've successfully authenticated",
    }),
  };

  const engine = createSyncEngine(config, { logger, git });
  await engine.init();

  // sshOnly: true 仅检查 SSH 并原子落盘 sshCheck
  const sshOnlyRes = await engine.verify({ sshOnly: true });
  assert.equal(sshOnlyRes.ok, true);
  assert.equal(sshOnlyRes.remoteCheck, null);
  assert.equal(sshOnlyRes.sshCheck.ok, true);
  assert.equal(sshOnlyRes.sshCheck.errorCode, "OK");
  assert.equal(sshOnlyRes.sshCheck.pid, process.pid);
  assert.equal(sshOnlyRes.sshCheck.keyPath, config.sshKeyPath);
  assert.equal(Number.isNaN(Date.parse(sshOnlyRes.sshCheck.checkedAt)), false);

  const persistedAfterSshOnly = readState(config.stateFile);
  assert.deepEqual(persistedAfterSshOnly.sshCheck, sshOnlyRes.sshCheck);

  // 完整 verify：空仓返回 remoteCheck.status === "empty"
  const emptyVerify = await engine.verify();
  assert.equal(emptyVerify.ok, true);
  assert.equal(emptyVerify.remoteCheck.status, "empty");

  // 推送一次后，完整 verify 返回 remoteCheck.status === "main_exists"，且 state.json 保留 sshCheck
  const pushRes = await engine.push();
  assert.equal(pushRes.outcome, "synced");
  const stateAfterPush = readState(config.stateFile);
  assert.equal(stateAfterPush.status, "synced");
  assert.equal(stateAfterPush.sshCheck.errorCode, "OK");

  const mainVerify = await engine.verify();
  assert.equal(mainVerify.ok, true);
  assert.equal(mainVerify.remoteCheck.status, "main_exists");
  assert.equal(mainVerify.remoteCheck.mainSha, pushRes.commitSha);

  // 异常分支远端（仅有 master）：verify 返回 ok: false 且 remoteCheck.status === "unexpected_branch"
  const masterBare = createBareRepo(tempDir, "master-only.git", "master");
  pushFromMobileClone(tempDir, masterBare, {
    cloneName: "mobile-master",
    branch: "master",
    saves: { "Sys.sav": Buffer.from("master-sys") },
  });
  const badConfig = createTestConfig(tempDir, masterBare, {
    repoDir: path.join(tempDir, ".runtime", "save-repo-master"),
    stateFile: path.join(tempDir, ".runtime", "state-master.json"),
  });
  const badRealGit = createGitClient(badConfig, { logger });
  const badEngine = createSyncEngine(badConfig, {
    logger,
    git: {
      ...badRealGit,
      testSsh: () => ({ ok: true, errorCode: "OK", message: "authenticated" }),
    },
  });
  await badEngine.init();
  const unexpectedVerify = await badEngine.verify();
  assert.equal(unexpectedVerify.ok, false);
  assert.equal(unexpectedVerify.remoteCheck.status, "unexpected_branch");
  assert.deepEqual(unexpectedVerify.remoteCheck.branches, ["master"]);
});

test("场景 3：首次空仓 push 生成 .gitattributes、manifest.json 与 saves/*.sav，严格排除 .ini/.dat 并调用 gcAuto", async (t) => {
  const tempDir = makeTempDir(t);
  const bareDir = createBareRepo(tempDir);
  const config = createTestConfig(tempDir, bareDir);
  seedPcSaveDir(config.pcSaveDir);

  const logger = createMemoryLogger();
  const realGit = createGitClient(config, { logger });
  let gcCalls = 0;
  const git = {
    ...realGit,
    gcAuto() {
      gcCalls += 1;
      return realGit.gcAuto();
    },
  };

  const engine = createSyncEngine(config, { logger, git });
  await engine.init();

  const res = await engine.push();
  assert.equal(res.outcome, "synced");
  assert.ok(res.commitSha);
  assert.equal(gcCalls, 1);

  // 游戏存档目录绝不含 .git
  assert.equal(fs.existsSync(path.join(config.pcSaveDir, ".git")), false);

  // 检查远端树内容
  const remoteFiles = runRawGit(bareDir, ["ls-tree", "-r", "--name-only", "main"])
    .trim()
    .split(/\r?\n/)
    .sort();
  assert.deepEqual(remoteFiles, [
    ".gitattributes",
    "manifest.json",
    "saves/Sys.sav",
    "saves/save_00.sav",
    "saves/save_Q.sav",
  ]);
  assert.equal(remoteFiles.some((f) => /D3D\.ini|SYSTEM\.ini|wa2-preload\.dat/i.test(f)), false);

  const attrs = runRawGit(bareDir, ["show", "main:.gitattributes"]);
  assert.equal(attrs, GITATTRIBUTES_CONTENT);

  const manifest = JSON.parse(runRawGit(bareDir, ["show", "main:manifest.json"]));
  assert.equal(manifest.schemaVersion, 1);
  assert.equal(manifest.sourceDevice, "pc");
  assert.deepEqual(Object.keys(manifest.files).sort(), [
    "Sys.sav",
    "save_00.sav",
    "save_Q.sav",
  ]);
  assert.equal(
    manifest.files["Sys.sav"].sha256,
    hashFileSha256(path.join(config.pcSaveDir, "Sys.sav")),
  );
});

test("场景 4：push 幂等返回 idle、单槽位删除同步移除、全部消失触发 empty_source_guard", async (t) => {
  const tempDir = makeTempDir(t);
  const bareDir = createBareRepo(tempDir);
  const config = createTestConfig(tempDir, bareDir);
  seedPcSaveDir(config.pcSaveDir);
  const engine = createSyncEngine(config, { logger: createMemoryLogger() });
  await engine.init();

  const first = await engine.push();
  assert.equal(first.outcome, "synced");
  const countAfterFirst = Number(runRawGit(bareDir, ["rev-list", "--count", "main"]).trim());
  assert.equal(countAfterFirst, 1);

  // 再次 push 返回 idle 且不增加新提交
  const second = await engine.push();
  assert.equal(second.outcome, "idle");
  const countAfterSecond = Number(runRawGit(bareDir, ["rev-list", "--count", "main"]).trim());
  assert.equal(countAfterSecond, 1);

  // 删除非唯一槽位 save_00.sav 后从远端 saves/ 移除
  fs.unlinkSync(path.join(config.pcSaveDir, "save_00.sav"));
  const third = await engine.push();
  assert.equal(third.outcome, "synced");
  const remoteSavesAfterDelete = runRawGit(bareDir, [
    "ls-tree",
    "-r",
    "--name-only",
    "main:saves",
  ])
    .trim()
    .split(/\r?\n/)
    .sort();
  assert.deepEqual(remoteSavesAfterDelete, ["Sys.sav", "save_Q.sav"]);
  const countAfterThird = Number(runRawGit(bareDir, ["rev-list", "--count", "main"]).trim());
  assert.equal(countAfterThird, 2);

  // 删除全部剩余 .sav 触发 empty_source_guard 拒绝提交
  fs.unlinkSync(path.join(config.pcSaveDir, "Sys.sav"));
  fs.unlinkSync(path.join(config.pcSaveDir, "save_Q.sav"));
  const fourth = await engine.push();
  assert.equal(fourth.outcome, "empty_source_guard");
  assert.equal(readState(config.stateFile).status, "empty_source_guard");
  const countAfterFourth = Number(runRawGit(bareDir, ["rev-list", "--count", "main"]).trim());
  assert.equal(countAfterFourth, 2);
});

test("场景 5（Review Focus #2）：remote_ahead、conflict_remote_ahead 与防 30 秒巡检风暴抑制", async (t) => {
  const tempDir = makeTempDir(t);
  const bareDir = createBareRepo(tempDir);
  const config = createTestConfig(tempDir, bareDir);
  seedPcSaveDir(config.pcSaveDir);
  const logger = createMemoryLogger();
  const realGit = createGitClient(config, { logger });

  let lsRemoteCalls = 0;
  let fetchCalls = 0;
  const git = {
    ...realGit,
    lsRemoteHeads(...args) {
      lsRemoteCalls += 1;
      return realGit.lsRemoteHeads(...args);
    },
    fetchMain(...args) {
      fetchCalls += 1;
      return realGit.fetchMain(...args);
    },
  };

  const engine = createSyncEngine(config, { logger, git });
  await engine.init();
  const initialPush = await engine.push();
  assert.equal(initialPush.outcome, "synced");

  // 手机端推送新进度
  const mobileSha = pushFromMobileClone(tempDir, bareDir, {
    saves: { "save_Q.sav": Buffer.from("android-quick-v2") },
    updatedAt: "2026-12-28T05:10:00.000Z",
    sourceDevice: "android",
  });

  const statusRes = await engine.status({ remote: true });
  assert.equal(statusRes.status, "remote_ahead");
  assert.equal(statusRes.hasLocalDiff, false);
  assert.equal(statusRes.localHasUnpushed, false);
  assert.equal(statusRes.remoteSummary.remoteHeadSha, mobileSha);
  assert.equal(statusRes.remoteSummary.sourceDevice, "android");
  assert.equal(statusRes.remoteSummary.updatedAt, "2026-12-28T05:10:00.000Z");

  // PC 本地修改 save_Q.sav，watcher 触发 push 进入 conflict_remote_ahead 且不改远端提交
  fs.writeFileSync(path.join(config.pcSaveDir, "save_Q.sav"), Buffer.from("pc-quick-conflict-v2"));
  const conflictRes = await engine.push({ fromWatcher: true });
  assert.equal(conflictRes.outcome, "conflict_remote_ahead");
  assert.equal(runRawGit(bareDir, ["rev-parse", "main"]).trim(), mobileSha);
  const stateAfterConflict = readState(config.stateFile);
  assert.equal(stateAfterConflict.status, "conflict_remote_ahead");
  assert.equal(stateAfterConflict.conflictSuppression.remoteHeadSha, mobileSha);
  const firstHash = stateAfterConflict.conflictSuppression.localSnapshotHash;

  // 以相同本地快照再次执行 watcher 巡检：必须返回 conflict_suppressed 且零远端调用
  const lsBeforeSuppress = lsRemoteCalls;
  const fetchBeforeSuppress = fetchCalls;
  const suppressedRes = await engine.push({ fromWatcher: true });
  assert.equal(suppressedRes.outcome, "conflict_suppressed");
  assert.equal(lsRemoteCalls, lsBeforeSuppress);
  assert.equal(fetchCalls, fetchBeforeSuppress);

  // 本地再次修改文件后，必须重新触发远端检查并更新 localSnapshotHash
  fs.writeFileSync(path.join(config.pcSaveDir, "save_Q.sav"), Buffer.from("pc-quick-conflict-v3"));
  const recheckRes = await engine.push({ fromWatcher: true });
  assert.equal(recheckRes.outcome, "conflict_remote_ahead");
  assert.equal(lsRemoteCalls > lsBeforeSuppress, true);
  assert.equal(fetchCalls > fetchBeforeSuppress, true);
  const stateAfterRecheck = readState(config.stateFile);
  assert.notEqual(stateAfterRecheck.conflictSuppression.localSnapshotHash, firstHash);
});

test("场景 6a（Review Focus #3）：空仓首推 unborn HEAD 遇并发 NON_FAST_FORWARD 完整回退并转冲突", async (t) => {
  const tempDir = makeTempDir(t);
  const bareDir = createBareRepo(tempDir);
  const config = createTestConfig(tempDir, bareDir);
  seedPcSaveDir(config.pcSaveDir);
  const logger = createMemoryLogger();
  const realGit = createGitClient(config, { logger });

  let mobileSha = null;
  let injected = false;
  const git = {
    ...realGit,
    pushMain(opts) {
      if (!injected) {
        injected = true;
        // 模拟手机在 PC ls-remote 后、pushMain 瞬间抢先向空仓推送首提交
        mobileSha = pushFromMobileClone(tempDir, bareDir, {
          saves: { "Sys.sav": Buffer.from("android-first-race") },
          sourceDevice: "android",
          updatedAt: "2026-12-28T06:00:00.000Z",
        });
      }
      return realGit.pushMain(opts);
    },
  };

  const engine = createSyncEngine(config, { logger, git });
  await engine.init();

  const res = await engine.push();
  assert.equal(res.outcome, "conflict_remote_ahead");
  assert.equal(realGit.getHeadSha(), null);
  assert.deepEqual(
    fs.readdirSync(config.repoDir).filter((name) => name !== ".git"),
    [],
  );

  const state = readState(config.stateFile);
  assert.equal(state.status, "conflict_remote_ahead");
  assert.equal(state.remoteSummary.remoteHeadSha, mobileSha);
  assert.equal(state.remoteSummary.sourceDevice, "android");
  assert.equal(state.conflictSuppression.remoteHeadSha, mobileSha);
});

test("场景 6b（Review Focus #3）：常规非空仓推送遇并发 NON_FAST_FORWARD 回退至 prevHead 并转冲突", async (t) => {
  const tempDir = makeTempDir(t);
  const bareDir = createBareRepo(tempDir);
  const config = createTestConfig(tempDir, bareDir);
  seedPcSaveDir(config.pcSaveDir);
  const logger = createMemoryLogger();
  const realGit = createGitClient(config, { logger });

  let injectRace = false;
  let mobileSha = null;
  const git = {
    ...realGit,
    pushMain(opts) {
      if (injectRace) {
        injectRace = false;
        mobileSha = pushFromMobileClone(tempDir, bareDir, {
          saves: { "save_00.sav": Buffer.from("android-race-commit") },
          sourceDevice: "android",
          updatedAt: "2026-12-28T06:30:00.000Z",
        });
      }
      return realGit.pushMain(opts);
    },
  };

  const engine = createSyncEngine(config, { logger, git });
  await engine.init();
  const basePush = await engine.push();
  assert.equal(basePush.outcome, "synced");
  const prevHead = basePush.commitSha;

  fs.writeFileSync(path.join(config.pcSaveDir, "save_00.sav"), Buffer.from("pc-race-commit"));
  injectRace = true;

  const raceRes = await engine.push();
  assert.equal(raceRes.outcome, "conflict_remote_ahead");
  assert.equal(realGit.getHeadSha(), prevHead);
  assert.equal(realGit.statusPorcelain(), "");

  const state = readState(config.stateFile);
  assert.equal(state.status, "conflict_remote_ahead");
  assert.equal(state.remoteSummary.remoteHeadSha, mobileSha);
  assert.equal(state.conflictSuppression.remoteHeadSha, mobileSha);
});

test("场景 6c（Review Focus #3）：pushMain 遇 NETWORK_ERROR 绝不回滚本地提交，网络恢复后直接补推", async (t) => {
  const tempDir = makeTempDir(t);
  const bareDir = createBareRepo(tempDir);
  const config = createTestConfig(tempDir, bareDir);
  seedPcSaveDir(config.pcSaveDir);
  const logger = createMemoryLogger();
  const realGit = createGitClient(config, { logger });

  let failNetwork = false;
  const git = {
    ...realGit,
    pushMain(opts) {
      if (failNetwork) {
        return {
          ok: false,
          errorType: "NETWORK_ERROR",
          stderr: "ssh: connect to host gitee.com port 22: Connection timed out",
        };
      }
      return realGit.pushMain(opts);
    },
  };

  const engine = createSyncEngine(config, { logger, git });
  await engine.init();
  const basePush = await engine.push();
  assert.equal(basePush.outcome, "synced");
  const prevHead = basePush.commitSha;

  fs.writeFileSync(path.join(config.pcSaveDir, "save_Q.sav"), Buffer.from("pc-offline-commit"));
  failNetwork = true;

  const netErrRes = await engine.push();
  assert.equal(netErrRes.outcome, "network_retry");
  const retainedHead = realGit.getHeadSha();
  assert.notEqual(retainedHead, prevHead);
  assert.equal(netErrRes.commitSha, retainedHead);
  assert.equal(readState(config.stateFile).status, "network_retry");

  const offlineStatus = await engine.status({ remote: false });
  assert.equal(offlineStatus.localHasUnpushed, true);

  // 网络恢复后再次 push，直接推送保留的提交而不生成重复提交
  failNetwork = false;
  const retryPush = await engine.push({ fromWatcher: true });
  assert.equal(retryPush.outcome, "synced");
  assert.equal(retryPush.commitSha, retainedHead);
  assert.equal(runRawGit(bareDir, ["rev-parse", "main"]).trim(), retainedHead);
});

test("场景 7（Review Focus #1）：异常远端、认证错误、跨进程锁与活跃 .git/index.lock 防护", async (t) => {
  const tempDir = makeTempDir(t);
  const logger = createMemoryLogger();

  // 7a：远端仅含 master 分支返回 unexpected_remote_branch
  const masterBare = createBareRepo(tempDir, "only-master.git", "master");
  pushFromMobileClone(tempDir, masterBare, {
    cloneName: "mobile-master-only",
    branch: "master",
    saves: { "Sys.sav": Buffer.from("master-data") },
  });
  const masterConfig = createTestConfig(tempDir, masterBare, {
    repoDir: path.join(tempDir, ".runtime", "repo-master"),
    stateFile: path.join(tempDir, ".runtime", "state-master.json"),
    lockFile: path.join(tempDir, ".runtime", "lock-master.lock"),
  });
  seedPcSaveDir(masterConfig.pcSaveDir);
  const masterEngine = createSyncEngine(masterConfig, { logger });
  await masterEngine.init();
  const unexpectedPush = await masterEngine.push();
  assert.equal(unexpectedPush.outcome, "unexpected_remote_branch");
  assert.equal(readState(masterConfig.stateFile).status, "unexpected_remote_branch");

  // 7b：lsRemoteHeads 遇 AUTH_ERROR 返回 auth_error，绝不误判为空仓
  const authBare = createBareRepo(tempDir, "auth-bare.git");
  const authConfig = createTestConfig(tempDir, authBare, {
    pcSaveDir: path.join(tempDir, "pc-saves-auth"),
    repoDir: path.join(tempDir, ".runtime", "repo-auth"),
    stateFile: path.join(tempDir, ".runtime", "state-auth.json"),
    lockFile: path.join(tempDir, ".runtime", "lock-auth.lock"),
  });
  seedPcSaveDir(authConfig.pcSaveDir);
  const authRealGit = createGitClient(authConfig, { logger });
  const authEngine = createSyncEngine(authConfig, {
    logger,
    git: {
      ...authRealGit,
      lsRemoteHeads: () => ({
        status: "error",
        branches: [],
        mainSha: null,
        errorType: "AUTH_ERROR",
        stderr: "Permission denied (publickey).",
      }),
    },
  });
  await authEngine.init();
  const authPush = await authEngine.push();
  assert.equal(authPush.outcome, "auth_error");
  assert.equal(readState(authConfig.stateFile).status, "auth_error");
  assert.equal(authRealGit.getHeadSha(), null);

  // 7c：跨进程锁被存活进程占用时，fromWatcher 零等待让步、交互式 pull 超时返回 lock_busy，且不删活锁
  const lockBare = createBareRepo(tempDir, "lock-bare.git");
  const lockConfig = createTestConfig(tempDir, lockBare, {
    pcSaveDir: path.join(tempDir, "pc-saves-lock"),
    repoDir: path.join(tempDir, ".runtime", "repo-lock"),
    stateFile: path.join(tempDir, ".runtime", "state-lock.json"),
    lockFile: path.join(tempDir, ".runtime", "lock-active.lock"),
    lockWaitTimeoutMs: 120,
  });
  seedPcSaveDir(lockConfig.pcSaveDir);
  const capturedLockWaits = [];
  const lockEngine = createSyncEngine(lockConfig, {
    logger,
    processCheck: () => [],
    lock: {
      withLock: (lockFile, opts, fn) => {
        capturedLockWaits.push({
          command: opts.command,
          lockWaitTimeoutMs: opts.lockWaitTimeoutMs,
        });
        return withLock(
          lockFile,
          { ...opts, pollIntervalMs: 25, pidProbe: () => "alive" },
          fn,
        );
      },
    },
  });
  await lockEngine.init();

  const held = await acquireLock(lockConfig.lockFile, { command: "watch" });
  try {
    const watcherBusy = await lockEngine.push({ fromWatcher: true });
    assert.equal(watcherBusy.outcome, "lock_busy");
    assert.equal(capturedLockWaits[0].command, "push");
    assert.equal(capturedLockWaits[0].lockWaitTimeoutMs, 0);
    assert.equal(fs.existsSync(lockConfig.lockFile), true);

    const pullBusy = await lockEngine.pull();
    assert.equal(pullBusy.outcome, "lock_busy");
    assert.equal(capturedLockWaits[1].command, "pull");
    assert.equal(capturedLockWaits[1].lockWaitTimeoutMs, lockConfig.lockWaitTimeoutMs);
    assert.equal(fs.existsSync(lockConfig.lockFile), true);

    const statusBusy = await lockEngine.status({ remote: true });
    assert.equal(statusBusy.status, "lock_busy");
    assert.equal(capturedLockWaits[2].command, "status");
    assert.equal(capturedLockWaits[2].lockWaitTimeoutMs, lockConfig.lockWaitTimeoutMs);
    assert.equal(fs.existsSync(lockConfig.lockFile), true);
  } finally {
    held.release();
  }

  // 7d：活跃 .git/index.lock 时 push 与 pull 均安全中止返回 git_index_lock_busy
  const idxBare = createBareRepo(tempDir, "idx-bare.git");
  const idxConfig = createTestConfig(tempDir, idxBare, {
    pcSaveDir: path.join(tempDir, "pc-saves-idx"),
    repoDir: path.join(tempDir, ".runtime", "repo-idx"),
    stateFile: path.join(tempDir, ".runtime", "state-idx.json"),
    lockFile: path.join(tempDir, ".runtime", "lock-idx.lock"),
  });
  seedPcSaveDir(idxConfig.pcSaveDir);
  const idxRealGit = createGitClient(idxConfig, { logger });
  const idxEngine = createSyncEngine(idxConfig, {
    logger,
    processCheck: () => [],
    git: {
      ...idxRealGit,
      checkAndHealIndexLock: () => ({
        status: "git_index_lock_busy",
        lockPath: path.join(idxConfig.repoDir, ".git", "index.lock"),
      }),
    },
  });
  await idxEngine.init();
  const idxPush = await idxEngine.push();
  assert.equal(idxPush.outcome, "git_index_lock_busy");
  assert.equal(readState(idxConfig.stateFile).status, "git_index_lock_busy");

  const idxPull = await idxEngine.pull();
  assert.equal(idxPull.outcome, "git_index_lock_busy");
  assert.equal(readState(idxConfig.stateFile).status, "git_index_lock_busy");
});

test("场景 8：push({ acceptLocal: true }) 在冲突后以非强推前向提交保留手机历史并清除抑制", async (t) => {
  const tempDir = makeTempDir(t);
  const bareDir = createBareRepo(tempDir);
  const config = createTestConfig(tempDir, bareDir);
  seedPcSaveDir(config.pcSaveDir);
  const engine = createSyncEngine(config, { logger: createMemoryLogger() });
  await engine.init();
  await engine.push();

  const mobileSha = pushFromMobileClone(tempDir, bareDir, {
    saves: { "save_Q.sav": Buffer.from("android-version") },
    sourceDevice: "android",
  });

  const pcAcceptBytes = Buffer.from("pc-accepted-version");
  fs.writeFileSync(path.join(config.pcSaveDir, "save_Q.sav"), pcAcceptBytes);

  const conflictRes = await engine.push({ fromWatcher: true });
  assert.equal(conflictRes.outcome, "conflict_remote_ahead");
  assert.ok(readState(config.stateFile).conflictSuppression);

  const acceptRes = await engine.push({ acceptLocal: true });
  assert.equal(acceptRes.outcome, "synced");
  assert.ok(acceptRes.commitSha);
  assert.notEqual(acceptRes.commitSha, mobileSha);

  // 验证手机提交仍是远端最新提交的祖先（无强推，完整保留历史）
  const ancestorCheck = spawnSync(
    GIT_EXE,
    ["merge-base", "--is-ancestor", mobileSha, acceptRes.commitSha],
    { cwd: bareDir, windowsHide: true },
  );
  assert.equal(ancestorCheck.status, 0);

  // 验证远端最新内容为 PC 版本且 conflictSuppression 已清除
  const remoteSaveQ = runRawGit(bareDir, ["show", "main:saves/save_Q.sav"]);
  assert.equal(remoteSaveQ, pcAcceptBytes.toString("utf8"));

  const state = readState(config.stateFile);
  assert.equal(state.status, "synced");
  assert.equal(state.conflictSuppression, null);
  assert.equal(state.lastCommitSha, acceptRes.commitSha);
});

test("场景 9（Review Focus #4）：pull 进程拦截、安全拉取与滚动清理、SHA-256 失配回滚、非法远端前置拒绝", async (t) => {
  const tempDir = makeTempDir(t);
  const bareDir = createBareRepo(tempDir);
  const config = createTestConfig(tempDir, bareDir);
  seedPcSaveDir(config.pcSaveDir);

  const d3dHashBefore = hashFileSha256(path.join(config.pcSaveDir, "D3D.ini"));
  const sysIniHashBefore = hashFileSha256(path.join(config.pcSaveDir, "SYSTEM.ini"));
  const preloadHashBefore = hashFileSha256(path.join(config.pcSaveDir, "wa2-preload.dat"));

  let runningProcesses = ["WA2.exe"];
  let afterCopyHook = null;
  const logger = createMemoryLogger();
  const engine = createSyncEngine(config, {
    logger,
    processCheck: () => runningProcesses,
    afterCopyHook: (ctx) => afterCopyHook?.(ctx),
  });
  await engine.init();
  await engine.push();

  // 手机推送新进度：修改 Sys.sav、删除 save_00.sav、新增 save_09.sav
  const mobileSysBytes = Buffer.from("android-sys-v2-payload");
  const mobileNewSlotBytes = Buffer.from("android-slot09-new");
  const mobileSha = pushFromMobileClone(tempDir, bareDir, {
    saves: {
      "Sys.sav": mobileSysBytes,
      "save_09.sav": mobileNewSlotBytes,
    },
    removeSaves: ["save_00.sav"],
    sourceDevice: "android",
  });

  // 9a：游戏进程运行时拦截
  const blockedRes = await engine.pull();
  assert.equal(blockedRes.outcome, "blocked_game_running");
  assert.equal(fs.existsSync(config.pcBackupRoot), false);

  // 预置 10 份历史受管备份（含 13 位分钟格式）和 1 个无关目录
  fs.mkdirSync(config.pcBackupRoot, { recursive: true });
  const preExistingManaged = [
    "20261227_0237",
    "20261227_030001",
    "20261227_030002",
    "20261227_030003",
    "20261227_030004",
    "20261227_030005",
    "20261227_030006",
    "20261227_030007",
    "20261227_030008",
    "20261227_030009",
  ];
  for (const name of preExistingManaged) {
    fs.mkdirSync(path.join(config.pcBackupRoot, name), { recursive: true });
  }
  const unrelatedDir = path.join(config.pcBackupRoot, "manual_keep");
  fs.mkdirSync(unrelatedDir, { recursive: true });

  // 9b：先测试 SHA-256 校验失败自动回滚（Review Focus #4）
  const origSysHash = hashFileSha256(path.join(config.pcSaveDir, "Sys.sav"));
  const origSlot00Hash = hashFileSha256(path.join(config.pcSaveDir, "save_00.sav"));
  const origQuickHash = hashFileSha256(path.join(config.pcSaveDir, "save_Q.sav"));

  // 传 ignoreRunning: true 跳过进程拦截，并在覆写后篡改目标 Sys.sav 触发校验失配
  afterCopyHook = ({ pcSaveDir }) => {
    fs.writeFileSync(path.join(pcSaveDir, "Sys.sav"), Buffer.from("CORRUPTED-AFTER-COPY"));
  };
  const rolledBackRes = await engine.pull({ ignoreRunning: true });
  afterCopyHook = null;

  assert.equal(rolledBackRes.outcome, "rolled_back");
  assert.ok(rolledBackRes.backupDir);
  assert.equal(fs.existsSync(rolledBackRes.backupDir), true);
  // 原有 *.sav 完整恢复，远端新增的 save_09.sav 被删除
  assert.deepEqual(listSaveFiles(config.pcSaveDir), ["Sys.sav", "save_00.sav", "save_Q.sav"]);
  assert.equal(hashFileSha256(path.join(config.pcSaveDir, "Sys.sav")), origSysHash);
  assert.equal(hashFileSha256(path.join(config.pcSaveDir, "save_00.sav")), origSlot00Hash);
  assert.equal(hashFileSha256(path.join(config.pcSaveDir, "save_Q.sav")), origQuickHash);
  assert.equal(fs.existsSync(path.join(config.pcSaveDir, "save_09.sav")), false);
  // 本地配置文件毫发无损，且失败回滚跳过 pruneOldBackups（最旧 20261227_0237 仍在）
  assert.equal(hashFileSha256(path.join(config.pcSaveDir, "D3D.ini")), d3dHashBefore);
  assert.equal(hashFileSha256(path.join(config.pcSaveDir, "SYSTEM.ini")), sysIniHashBefore);
  assert.equal(hashFileSha256(path.join(config.pcSaveDir, "wa2-preload.dat")), preloadHashBefore);
  assert.equal(fs.existsSync(path.join(config.pcBackupRoot, "20261227_0237")), true);

  // 验证回滚同步还原了镜像仓基线：后续 watcher 巡检不会把旧 PC 存档错推覆盖远端手机新进度
  const postRollbackWatcher = await engine.push({ fromWatcher: true });
  assert.equal(postRollbackWatcher.outcome, "idle");
  assert.equal(runRawGit(bareDir, ["rev-parse", "main"]).trim(), mobileSha);

  // 9c：停止进程后正常拉取成功并触发滚动清理
  writeStateAtomic(config.stateFile, {
    status: "conflict_remote_ahead",
    conflictSuppression: { localSnapshotHash: "dummy", remoteHeadSha: mobileSha },
  });
  runningProcesses = [];
  const pullOk = await engine.pull();
  assert.equal(pullOk.outcome, "synced");
  assert.equal(pullOk.commitSha, mobileSha);
  assert.ok(pullOk.backupDir);
  assert.deepEqual(listSaveFiles(config.pcSaveDir), ["Sys.sav", "save_09.sav", "save_Q.sav"]);
  assert.equal(
    fs.readFileSync(path.join(config.pcSaveDir, "Sys.sav")).equals(mobileSysBytes),
    true,
  );
  assert.equal(
    fs.readFileSync(path.join(config.pcSaveDir, "save_09.sav")).equals(mobileNewSlotBytes),
    true,
  );
  // 非 .sav 配置文件哈希不变
  assert.equal(hashFileSha256(path.join(config.pcSaveDir, "D3D.ini")), d3dHashBefore);
  assert.equal(hashFileSha256(path.join(config.pcSaveDir, "SYSTEM.ini")), sysIniHashBefore);
  assert.equal(hashFileSha256(path.join(config.pcSaveDir, "wa2-preload.dat")), preloadHashBefore);
  // 超出 keepBackups: 10 的最旧受管目录被清理，无关目录保留
  assert.equal(fs.existsSync(path.join(config.pcBackupRoot, "20261227_0237")), false);
  assert.equal(fs.existsSync(unrelatedDir), true);
  const remainingManaged = fs
    .readdirSync(config.pcBackupRoot)
    .filter((name) => /^\d{8}_\d{4}(\d{2})?$/.test(name));
  assert.equal(remainingManaged.length, 10);
  // 状态更新为 synced 且清除冲突抑制
  const finalState = readState(config.stateFile);
  assert.equal(finalState.status, "synced");
  assert.equal(finalState.conflictSuppression, null);

  // 9d：远端包含非法文件 saves/D3D.ini 被前置拒绝
  pushFromMobileClone(tempDir, bareDir, {
    extraFiles: { "saves/D3D.ini": "[BAD]\n" },
    commitMessage: "bad remote with ini",
  });
  const invalidIniRes = await engine.pull();
  assert.equal(invalidIniRes.outcome, "invalid_remote");
  assert.equal(hashFileSha256(path.join(config.pcSaveDir, "D3D.ini")), d3dHashBefore);

  // 9e：远端 saves/ 含嵌套子目录文件被前置拒绝
  pushFromMobileClone(tempDir, bareDir, {
    extraFiles: { "saves/nested/sub.sav": Buffer.from("nested-bad") },
    commitMessage: "bad remote nested sav",
  });
  const invalidNestedRes = await engine.pull();
  assert.equal(invalidNestedRes.outcome, "invalid_remote");

  // 9f：远端 saves/ 为空被前置拒绝
  pushFromMobileClone(tempDir, bareDir, {
    clearAllSaves: true,
    commitMessage: "bad remote empty saves",
  });
  const invalidEmptyRes = await engine.pull();
  assert.equal(invalidEmptyRes.outcome, "invalid_remote");
  assert.deepEqual(listSaveFiles(config.pcSaveDir), ["Sys.sav", "save_09.sav", "save_Q.sav"]);
});

test("陈旧损坏锁回收记录 lock_stale_reclaimed 告警日志，且不稳定快照返回 unstable 不污染状态", async (t) => {
  const tempDir = makeTempDir(t);
  const bareDir = createBareRepo(tempDir);
  const config = createTestConfig(tempDir, bareDir, {
    lockStaleTimeoutMs: 50,
  });
  seedPcSaveDir(config.pcSaveDir);
  const logger = createMemoryLogger();

  // 写入超期损坏锁文件，验证 withLock 回收时记录 lock_stale_reclaimed 告警
  fs.mkdirSync(path.dirname(config.lockFile), { recursive: true });
  fs.writeFileSync(config.lockFile, "{corrupted-lock", "utf8");
  const past = new Date(Date.now() - 10_000);
  fs.utimesSync(config.lockFile, past, past);

  const engine = createSyncEngine(config, { logger });
  await engine.init();
  const pushRes = await engine.push();
  assert.equal(pushRes.outcome, "synced");
  assert.equal(
    logger.entries.some(
      (entry) => entry.level === "warn" && entry.event === "lock_stale_reclaimed",
    ),
    true,
  );

  // 注入不稳定快照结果，确认返回 unstable 且保持原有 synced 状态不变
  const unstableEngine = createSyncEngine(config, {
    logger,
    stability: async () => ({
      ok: false,
      reason: "unstable_after_retries",
      snapshot: null,
      attempts: 3,
    }),
  });
  const unstableRes = await unstableEngine.push({ fromWatcher: true });
  assert.equal(unstableRes.outcome, "unstable");
  assert.equal(readState(config.stateFile).status, "synced");
});

test("writeStateAtomic 保留未修改字段且支持空目录创建与损坏 state.json 兜底", (t) => {
  const tempDir = makeTempDir(t);
  const stateFile = path.join(tempDir, "nested", "state.json");

  const empty = readState(stateFile);
  assert.equal(empty.schemaVersion, 1);
  assert.equal(empty.status, "idle");
  assert.equal(empty.sshCheck, null);

  const first = writeStateAtomic(stateFile, {
    sshCheck: {
      ok: true,
      errorCode: "OK",
      message: "authenticated",
      checkedAt: "2026-12-28T01:00:00.000Z",
      pid: 1234,
      keyPath: "C:\\Users\\YourUser\\.ssh\\id_rsa",
    },
  });
  assert.equal(first.sshCheck.errorCode, "OK");

  const second = writeStateAtomic(stateFile, {
    status: "synced",
    lastCommitSha: "abc1234",
    lastMessage: "done",
  });
  assert.equal(second.status, "synced");
  assert.equal(second.sshCheck.errorCode, "OK");
  assert.equal(readState(stateFile).sshCheck.pid, 1234);

  // 损坏 JSON 时 readState 回退默认结构而不抛错
  fs.writeFileSync(stateFile, "{broken-json", "utf8");
  const recovered = readState(stateFile);
  assert.equal(recovered.status, "idle");
  assert.equal(recovered.schemaVersion, 1);
});

test("回归 1（Important #1）：镜像仓根目录与 saves/ 残留非白名单杂项均被清理且白名单终验阻断违规提交", async (t) => {
  const tempDir = makeTempDir(t);
  const bareDir = createBareRepo(tempDir);
  const config = createTestConfig(tempDir, bareDir);
  seedPcSaveDir(config.pcSaveDir);
  const logger = createMemoryLogger();
  const engine = createSyncEngine(config, { logger });
  await engine.init();

  const first = await engine.push();
  assert.equal(first.outcome, "synced");
  const countAfterFirst = Number(runRawGit(bareDir, ["rev-list", "--count", "main"]).trim());

  // PC .sav 未变化时，往镜像仓根目录和 saves/ 塞入非白名单杂项文件与子目录
  fs.writeFileSync(path.join(config.repoDir, "D3D.ini"), "[LEAK]\n", "utf8");
  fs.writeFileSync(path.join(config.repoDir, "stray.tmp"), "temp", "utf8");
  fs.mkdirSync(path.join(config.repoDir, "extra-dir"), { recursive: true });
  fs.writeFileSync(path.join(config.repoDir, "extra-dir", "junk.txt"), "junk", "utf8");
  fs.writeFileSync(path.join(config.repoDir, "saves", "D3D.ini"), "[LEAK-SAVES]\n", "utf8");
  fs.writeFileSync(path.join(config.repoDir, "saves", "tmp.bak"), "tmp", "utf8");

  const cleanPushNoSaveChange = await engine.push();
  assert.equal(cleanPushNoSaveChange.outcome, "idle");
  assert.equal(fs.existsSync(path.join(config.repoDir, "D3D.ini")), false);
  assert.equal(fs.existsSync(path.join(config.repoDir, "stray.tmp")), false);
  assert.equal(fs.existsSync(path.join(config.repoDir, "extra-dir")), false);
  assert.equal(fs.existsSync(path.join(config.repoDir, "saves", "D3D.ini")), false);
  assert.equal(fs.existsSync(path.join(config.repoDir, "saves", "tmp.bak")), false);
  assert.equal(
    Number(runRawGit(bareDir, ["rev-list", "--count", "main"]).trim()),
    countAfterFirst,
  );

  // PC .sav 发生变化的同时混入杂项，杂项被清除且绝不进入远端树
  fs.writeFileSync(path.join(config.pcSaveDir, "save_Q.sav"), Buffer.from("pc-clean-v2"));
  fs.writeFileSync(path.join(config.repoDir, "SYSTEM.ini"), "[BAD]\n", "utf8");
  fs.writeFileSync(path.join(config.repoDir, "saves", "wa2-preload.dat"), "bad", "utf8");
  const cleanPushWithSaveChange = await engine.push();
  assert.equal(cleanPushWithSaveChange.outcome, "synced");

  const remoteFiles = runRawGit(bareDir, ["ls-tree", "-r", "--name-only", "main"])
    .trim()
    .split(/\r?\n/)
    .sort();
  assert.deepEqual(remoteFiles, [
    ".gitattributes",
    "manifest.json",
    "saves/Sys.sav",
    "saves/save_00.sav",
    "saves/save_Q.sav",
  ]);

  // 模拟绕过工作区清理仍残留非白名单待提交路径时，commit 前终验必须拒提交并抛错
  const realGit = createGitClient(config, { logger });
  let commitCalled = 0;
  let statusChecks = 0;
  const guardedEngine = createSyncEngine(config, {
    logger,
    git: {
      ...realGit,
      statusPorcelain() {
        statusChecks += 1;
        return statusChecks >= 2 ? "A  saves/D3D.ini" : "M  saves/save_Q.sav";
      },
      addAll() {},
      commit(msg) {
        commitCalled += 1;
        return realGit.commit(msg);
      },
    },
  });
  fs.writeFileSync(path.join(config.pcSaveDir, "save_Q.sav"), Buffer.from("pc-clean-v3"));
  await assert.rejects(
    () => guardedEngine.push(),
    /检测到非白名单待提交路径，已拒绝提交/,
  );
  assert.equal(commitCalled, 0);
  assert.equal(readState(config.stateFile).status, "error");
});

test("回归 2（Important #2）：pull 校验失败且还原镜像仓抛错时返回 error 并写入冲突保护阻断自动推送", async (t) => {
  const tempDir = makeTempDir(t);
  const bareDir = createBareRepo(tempDir);
  const config = createTestConfig(tempDir, bareDir);
  seedPcSaveDir(config.pcSaveDir);

  const origSysHash = hashFileSha256(path.join(config.pcSaveDir, "Sys.sav"));
  const logger = createMemoryLogger();
  const realGit = createGitClient(config, { logger });
  let failResetOnce = false;

  const git = {
    ...realGit,
    resetHardAndClean(ref) {
      if (failResetOnce) {
        failResetOnce = false;
        throw new Error("simulated git reset --hard failure");
      }
      return realGit.resetHardAndClean(ref);
    },
  };

  let tamperCopy = false;
  const engine = createSyncEngine(config, {
    logger,
    git,
    processCheck: () => [],
    afterCopyHook: ({ pcSaveDir }) => {
      if (tamperCopy) {
        fs.writeFileSync(path.join(pcSaveDir, "Sys.sav"), Buffer.from("CORRUPTED"));
      }
    },
  });

  await engine.init();
  await engine.push();

  const mobileSha = pushFromMobileClone(tempDir, bareDir, {
    saves: {
      "Sys.sav": Buffer.from("android-sys-newer"),
      "save_08.sav": Buffer.from("android-slot08"),
    },
    sourceDevice: "android",
  });

  tamperCopy = true;
  failResetOnce = true;
  const pullRes = await engine.pull();
  tamperCopy = false;

  assert.equal(pullRes.outcome, "error");
  assert.match(pullRes.message, /还原镜像仓基线失败/);
  // PC 旧档已从备份完整恢复且新增 save_08.sav 已删除
  assert.equal(hashFileSha256(path.join(config.pcSaveDir, "Sys.sav")), origSysHash);
  assert.equal(fs.existsSync(path.join(config.pcSaveDir, "save_08.sav")), false);

  // state.json 已写入冲突阻断保护，防止后台 watcher 把恢复后的旧 PC 档推覆远端
  const state = readState(config.stateFile);
  assert.equal(state.status, "conflict_remote_ahead");
  assert.equal(state.conflictSuppression.remoteHeadSha, mobileSha);
  assert.equal(
    logger.entries.some(
      (entry) =>
        entry.level === "error" && entry.event === "pull_rollback_repo_reset_failed",
    ),
    true,
  );

  // 紧接着触发 watcher 推送，必须被抑制且远端仍指向手机提交
  const watcherRes = await engine.push({ fromWatcher: true });
  assert.equal(watcherRes.outcome, "conflict_suppressed");
  assert.equal(runRawGit(bareDir, ["rev-parse", "main"]).trim(), mobileSha);
});

test("回归 3（Important #3）：readState 瞬态占用重试与多进程并发 writeStateAtomic 不丢失字段", async (t) => {
  const tempDir = makeTempDir(t);
  const stateFile = path.join(tempDir, "concurrent-state.json");

  writeStateAtomic(stateFile, {
    status: "synced",
    lastCommitSha: "initial123",
  });

  // 模拟前 2 次读取遭遇 EBUSY / EPERM 瞬态错误，第 3 次成功读取
  let readAttempts = 0;
  const loaded = readState(stateFile, {
    readFileSync(filePath, encoding) {
      readAttempts += 1;
      if (readAttempts === 1) {
        const err = new Error("busy");
        err.code = "EBUSY";
        throw err;
      }
      if (readAttempts === 2) {
        const err = new Error("perm");
        err.code = "EPERM";
        throw err;
      }
      return fs.readFileSync(filePath, encoding);
    },
  });
  assert.equal(readAttempts, 3);
  assert.equal(loaded.status, "synced");
  assert.equal(loaded.lastCommitSha, "initial123");

  // 启动两个并发子进程分别连续写入 sshCheck 与 status/lastCommitSha，验证互不丢失更新
  const engineModuleUrl = pathToFileURL(
    path.resolve("src/sync-engine.mjs"),
  ).href;

  function runConcurrentWriter(script) {
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stderr = "";
      child.stderr.on("data", (chunk) => {
        stderr += chunk.toString("utf8");
      });
      child.on("error", reject);
      child.on("close", (code) => {
        if (code === 0) {
          resolve();
        } else {
          reject(new Error(`子进程退出 ${code}: ${stderr}`));
        }
      });
    });
  }

  const writerA = `
    import { writeStateAtomic } from ${JSON.stringify(engineModuleUrl)};
    const stateFile = ${JSON.stringify(stateFile)};
    for (let i = 1; i <= 25; i += 1) {
      writeStateAtomic(stateFile, {
        sshCheck: {
          ok: true,
          errorCode: "OK",
          message: "iter-" + i,
          checkedAt: new Date().toISOString(),
          pid: process.pid,
          keyPath: "C:\\\\Users\\\\YourUser\\\\.ssh\\\\id_rsa",
        },
      });
    }
  `;
  const writerB = `
    import { writeStateAtomic } from ${JSON.stringify(engineModuleUrl)};
    const stateFile = ${JSON.stringify(stateFile)};
    for (let i = 1; i <= 25; i += 1) {
      writeStateAtomic(stateFile, {
        status: "conflict_remote_ahead",
        lastCommitSha: "sha-" + i,
        conflictSuppression: { localSnapshotHash: "hash-" + i, remoteHeadSha: "remote-" + i },
      });
    }
  `;

  await Promise.all([runConcurrentWriter(writerA), runConcurrentWriter(writerB)]);
  const merged = readState(stateFile);
  assert.equal(merged.sshCheck.message, "iter-25");
  assert.equal(merged.status, "conflict_remote_ahead");
  assert.equal(merged.lastCommitSha, "sha-25");
  assert.equal(merged.conflictSuppression.localSnapshotHash, "hash-25");
  assert.equal(fs.existsSync(`${stateFile}.lock`), false);
});

test("边界补充：empty_source_guard 恢复清除、pull 大小写/软链/空 SHA 防护、network_retry 分叉与 status 全分支", async (t) => {
  const tempDir = makeTempDir(t);
  const bareDir = createBareRepo(tempDir);
  const config = createTestConfig(tempDir, bareDir);
  seedPcSaveDir(config.pcSaveDir);
  const logger = createMemoryLogger();
  const realGit = createGitClient(config, { logger });
  const engine = createSyncEngine(config, {
    logger,
    git: realGit,
    processCheck: () => [],
  });
  await engine.init();

  // status({ remote: true }) 覆盖 empty_remote
  const emptyStatus = await engine.status({ remote: true });
  assert.equal(emptyStatus.status, "empty_remote");
  assert.equal(emptyStatus.hasLocalDiff, true);

  // 首推成功后，再触发 empty_source_guard 然后原样恢复 .sav，watcher 巡检自动恢复为 synced
  const firstPush = await engine.push();
  assert.equal(firstPush.outcome, "synced");

  const savedBytes = {};
  for (const name of listSaveFiles(config.pcSaveDir)) {
    savedBytes[name] = fs.readFileSync(path.join(config.pcSaveDir, name));
    fs.unlinkSync(path.join(config.pcSaveDir, name));
  }
  const guardRes = await engine.push({ fromWatcher: true });
  assert.equal(guardRes.outcome, "empty_source_guard");
  assert.equal(readState(config.stateFile).status, "empty_source_guard");

  for (const [name, buf] of Object.entries(savedBytes)) {
    fs.writeFileSync(path.join(config.pcSaveDir, name), buf);
  }
  const recoveredWatcher = await engine.push({ fromWatcher: true });
  assert.equal(recoveredWatcher.outcome, "idle");
  assert.equal(readState(config.stateFile).status, "synced");

  // status({ remote: true }) 覆盖 local_ahead
  fs.writeFileSync(path.join(config.pcSaveDir, "save_Q.sav"), Buffer.from("local-ahead-v1"));
  const localAheadStatus = await engine.status({ remote: true });
  assert.equal(localAheadStatus.status, "local_ahead");
  assert.equal(localAheadStatus.hasLocalDiff, true);

  // network_retry 保留未推提交期间，手机端推送新提交形成分叉冲突
  let blockNetworkPush = true;
  const divergeEngine = createSyncEngine(config, {
    logger,
    processCheck: () => [],
    git: {
      ...realGit,
      pushMain(opts) {
        if (blockNetworkPush) {
          return {
            ok: false,
            errorType: "NETWORK_ERROR",
            stderr: "Connection reset by peer",
          };
        }
        return realGit.pushMain(opts);
      },
    },
  });
  const netRetryRes = await divergeEngine.push();
  assert.equal(netRetryRes.outcome, "network_retry");

  const mobileDivergeSha = pushFromMobileClone(tempDir, bareDir, {
    saves: { "save_00.sav": Buffer.from("android-diverge-v2") },
    sourceDevice: "android",
  });

  // status({ remote: true }) 覆盖 conflict_remote_ahead
  const divergeStatus = await divergeEngine.status({ remote: true });
  assert.equal(divergeStatus.status, "conflict_remote_ahead");
  assert.equal(divergeStatus.localHasUnpushed, true);

  // 恢复网络后普通 push 必须拒推返回 conflict_remote_ahead，acceptLocal 才前向解决
  blockNetworkPush = false;
  const blockedPush = await divergeEngine.push();
  assert.equal(blockedPush.outcome, "conflict_remote_ahead");
  assert.equal(runRawGit(bareDir, ["rev-parse", "main"]).trim(), mobileDivergeSha);

  const acceptDiverge = await divergeEngine.push({ acceptLocal: true });
  assert.equal(acceptDiverge.outcome, "synced");
  const ancestorCheck = spawnSync(
    GIT_EXE,
    ["merge-base", "--is-ancestor", mobileDivergeSha, acceptDiverge.commitSha],
    { cwd: bareDir, windowsHide: true },
  );
  assert.equal(ancestorCheck.status, 0);

  // pull 拦截远端大小写碰撞 .sav、符号链接 nonfile: 前缀与空 remoteHeadSha
  const caseCollisionEngine = createSyncEngine(config, {
    logger,
    processCheck: () => [],
    git: {
      ...realGit,
      listRefTree: () => ["Sys.sav", "sys.sav"],
    },
  });
  assert.equal((await caseCollisionEngine.pull()).outcome, "invalid_remote");

  const symlinkEngine = createSyncEngine(config, {
    logger,
    processCheck: () => [],
    git: {
      ...realGit,
      listRefTree: () => ["Sys.sav", "nonfile:120000:link.sav"],
    },
  });
  assert.equal((await symlinkEngine.pull()).outcome, "invalid_remote");

  const nullHeadEngine = createSyncEngine(config, {
    logger,
    processCheck: () => [],
    git: {
      ...realGit,
      fetchMain: () => ({ ok: true, remoteMainSha: null }),
      getRemoteMainSha: () => null,
    },
  });
  assert.equal((await nullHeadEngine.pull()).outcome, "error");

  // status({ remote: true }) 覆盖 auth_error、network_retry 与 unexpected_remote_branch
  const authStatusEngine = createSyncEngine(config, {
    logger,
    git: {
      ...realGit,
      lsRemoteHeads: () => ({
        status: "error",
        branches: [],
        mainSha: null,
        errorType: "AUTH_ERROR",
        stderr: "Permission denied",
      }),
    },
  });
  assert.equal((await authStatusEngine.status({ remote: true })).status, "auth_error");

  const netStatusEngine = createSyncEngine(config, {
    logger,
    git: {
      ...realGit,
      lsRemoteHeads: () => ({
        status: "error",
        branches: [],
        mainSha: null,
        errorType: "NETWORK_ERROR",
        stderr: "Connection timed out",
      }),
    },
  });
  assert.equal((await netStatusEngine.status({ remote: true })).status, "network_retry");

  const branchStatusEngine = createSyncEngine(config, {
    logger,
    git: {
      ...realGit,
      lsRemoteHeads: () => ({
        status: "unexpected_branch",
        branches: ["master"],
        mainSha: null,
      }),
    },
  });
  assert.equal(
    (await branchStatusEngine.status({ remote: true })).status,
    "unexpected_remote_branch",
  );
});

test("回归 4（Round 2 Important）：状态短锁释放遇瞬态占用自动重试、耗尽报错不吞错且自愈回收残留/超期锁", (t) => {
  const tempDir = makeTempDir(t);
  const stateFile = path.join(tempDir, "state-lock-heal.json");
  const lockFile = `${stateFile}.lock`;
  const logger = createMemoryLogger();

  // 1. 释放短锁时遇 EBUSY / EPERM / EACCES 重试后成功删除
  let unlinkAttempts = 0;
  const retryCodes = ["EBUSY", "EPERM", "EACCES"];
  const first = writeStateAtomic(
    stateFile,
    { status: "synced", lastCommitSha: "sha-retry-ok" },
    {
      logger,
      unlinkSync(target) {
        unlinkAttempts += 1;
        if (unlinkAttempts <= retryCodes.length) {
          const err = new Error(`transient ${retryCodes[unlinkAttempts - 1]}`);
          err.code = retryCodes[unlinkAttempts - 1];
          throw err;
        }
        return fs.unlinkSync(target);
      },
    },
  );
  assert.equal(first.lastCommitSha, "sha-retry-ok");
  assert.equal(unlinkAttempts, 4);
  assert.equal(fs.existsSync(lockFile), false);

  // 2. 释放耗尽重试不静默吞错（抛错并记录告警），但下一次同进程写入必须能自愈回收残余自锁
  assert.throws(
    () =>
      writeStateAtomic(
        stateFile,
        { status: "local_ahead", lastCommitSha: "sha-left-self-lock" },
        {
          logger,
          unlinkSync() {
            const err = new Error("persistent lock");
            err.code = "EPERM";
            throw err;
          },
        },
      ),
    /释放 state\.json 写锁失败/,
  );
  assert.equal(fs.existsSync(lockFile), true);
  assert.equal(
    logger.entries.some(
      (entry) =>
        entry.level === "warn" && entry.event === "state_lock_release_failed",
    ),
    true,
  );

  // 下一次正常写入遇到同进程 PID 残余自锁时立即自愈回收，绝不永久死锁
  const healedSelf = writeStateAtomic(stateFile, {
    status: "synced",
    lastCommitSha: "sha-after-self-heal",
  });
  assert.equal(healedSelf.lastCommitSha, "sha-after-self-heal");
  assert.equal(fs.existsSync(lockFile), false);

  // 3. 其他存活进程 PID 遗留的超期短锁（mtime 超过 staleTimeoutMs）也能自愈回收
  const otherAlivePid = process.ppid > 0 && process.ppid !== process.pid ? process.ppid : process.pid;
  fs.writeFileSync(
    lockFile,
    JSON.stringify({
      pid: otherAlivePid,
      token: "stale-other-token",
      startedAt: "2020-01-01T00:00:00.000Z",
    }),
    "utf8",
  );
  const expiredTime = new Date(Date.now() - 30_000);
  fs.utimesSync(lockFile, expiredTime, expiredTime);

  const healedExpired = writeStateAtomic(stateFile, {
    status: "synced",
    lastCommitSha: "sha-after-expired-heal",
  });
  assert.equal(healedExpired.lastCommitSha, "sha-after-expired-heal");
  assert.equal(fs.existsSync(lockFile), false);
});

test("回归 5（Round 2 Minor）：远端已含污染文件 saves/D3D.ini 时 push --accept-local 放行删除清理并拦截非法重命名目标", async (t) => {
  const tempDir = makeTempDir(t);
  const bareDir = createBareRepo(tempDir);
  const config = createTestConfig(tempDir, bareDir);
  seedPcSaveDir(config.pcSaveDir);
  const logger = createMemoryLogger();
  const engine = createSyncEngine(config, { logger });
  await engine.init();

  const basePush = await engine.push();
  assert.equal(basePush.outcome, "synced");

  // 远端被外部错误提交了污染文件 saves/D3D.ini
  const pollutedSha = pushFromMobileClone(tempDir, bareDir, {
    extraFiles: { "saves/D3D.ini": "[POLLUTED]\n" },
    saves: { "save_Q.sav": Buffer.from("android-polluted-commit") },
    commitMessage: "polluted remote commit with D3D.ini",
  });

  // 本地也有新进度，执行 push --accept-local 应成功清理远端污染文件并推上合法存档
  fs.writeFileSync(path.join(config.pcSaveDir, "save_Q.sav"), Buffer.from("pc-clean-recovery"));
  const acceptRes = await engine.push({ acceptLocal: true });
  assert.equal(acceptRes.outcome, "synced");
  assert.ok(acceptRes.commitSha);

  // 验证远端新提交树不含 saves/D3D.ini，且原远端提交仍是祖先（无强推）
  const remoteFiles = runRawGit(bareDir, ["ls-tree", "-r", "--name-only", "main"])
    .trim()
    .split(/\r?\n/)
    .sort();
  assert.deepEqual(remoteFiles, [
    ".gitattributes",
    "manifest.json",
    "saves/Sys.sav",
    "saves/save_00.sav",
    "saves/save_Q.sav",
  ]);
  const ancestorCheck = spawnSync(
    GIT_EXE,
    ["merge-base", "--is-ancestor", pollutedSha, acceptRes.commitSha],
    { cwd: bareDir, windowsHide: true },
  );
  assert.equal(ancestorCheck.status, 0);

  // 验证重命名目标为非法路径时仍被白名单终验严格拦截
  const realGit = createGitClient(config, { logger });
  let statusCall = 0;
  let commitCalled = 0;
  const renameGuardEngine = createSyncEngine(config, {
    logger,
    git: {
      ...realGit,
      statusPorcelain() {
        statusCall += 1;
        return statusCall >= 2
          ? "R  saves/Sys.sav -> saves/D3D.ini"
          : "M  saves/save_Q.sav";
      },
      addAll() {},
      commit(msg) {
        commitCalled += 1;
        return realGit.commit(msg);
      },
    },
  });
  fs.writeFileSync(path.join(config.pcSaveDir, "save_Q.sav"), Buffer.from("pc-rename-check"));
  await assert.rejects(
    () => renameGuardEngine.push(),
    /检测到非白名单待提交路径，已拒绝提交: saves\/D3D\.ini/,
  );
  assert.equal(commitCalled, 0);
});

test("pull 备份去重：与上次备份无变化时不新建目录且复用备份支持失败回滚，内容变化后新建备份", async (t) => {
  const tempDir = makeTempDir(t);
  const bareDir = createBareRepo(tempDir);
  const config = createTestConfig(tempDir, bareDir);
  seedPcSaveDir(config.pcSaveDir);
  const logger = createMemoryLogger();

  let afterCopyHook = null;
  const engine = createSyncEngine(config, {
    logger,
    processCheck: () => [],
    afterCopyHook: async (ctx) => {
      if (afterCopyHook) {
        await afterCopyHook(ctx);
      }
    },
  });

  await engine.init();
  const initialPush = await engine.push();
  assert.equal(initialPush.outcome, "synced");

  // 第 1 次 pull：尚无历史备份，创建第 1 份备份
  const firstPull = await engine.pull();
  assert.equal(firstPull.outcome, "synced");
  assert.equal(firstPull.backupReused, false);
  assert.ok(firstPull.backupDir);
  assert.equal(fs.readdirSync(config.pcBackupRoot).length, 1);

  // 第 2 次 pull：本地存档与刚建备份完全一致，应复用旧目录不新建文件夹
  const secondPull = await engine.pull();
  assert.equal(secondPull.outcome, "synced");
  assert.equal(secondPull.backupReused, true);
  assert.equal(secondPull.backupDir, firstPull.backupDir);
  assert.equal(fs.readdirSync(config.pcBackupRoot).length, 1);

  // 第 3 次 pull（注入校验失败）：复用旧备份同样能完整回滚本地存档且不新建目录
  const sysHashBeforeFail = hashFileSha256(path.join(config.pcSaveDir, "Sys.sav"));
  afterCopyHook = ({ pcSaveDir }) => {
    fs.writeFileSync(path.join(pcSaveDir, "Sys.sav"), Buffer.from("CORRUPT-REUSE"));
  };
  const rolledBack = await engine.pull();
  afterCopyHook = null;
  assert.equal(rolledBack.outcome, "rolled_back");
  assert.equal(rolledBack.backupReused, true);
  assert.equal(rolledBack.backupDir, firstPull.backupDir);
  assert.equal(fs.readdirSync(config.pcBackupRoot).length, 1);
  assert.equal(
    hashFileSha256(path.join(config.pcSaveDir, "Sys.sav")),
    sysHashBeforeFail,
  );

  // 修改本地存档后再 pull：与上次备份不同，应新建第 2 份备份目录
  fs.writeFileSync(path.join(config.pcSaveDir, "save_Q.sav"), Buffer.from("pc-new-local-progress"));
  const afterLocalChange = await engine.pull();
  assert.equal(afterLocalChange.outcome, "synced");
  assert.equal(afterLocalChange.backupReused, false);
  assert.notEqual(afterLocalChange.backupDir, firstPull.backupDir);
  assert.equal(fs.readdirSync(config.pcBackupRoot).length, 2);
});
