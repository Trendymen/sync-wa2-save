import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  LockBusyError,
  acquireLock,
  defaultPidProbe,
  withLock,
} from "../src/lock.mjs";

// 创建临时目录并在当前测试结束后自动清理
function makeTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wa2-sync-t2-lock-"));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

test("defaultPidProbe 将无异常与 EPERM 判为 alive，仅将 ESRCH 判为 dead", () => {
  assert.equal(
    defaultPidProbe(4, () => {}),
    "alive",
  );

  const fakeKillThrowingEperm = () => {
    const err = new Error("operation not permitted");
    err.code = "EPERM";
    throw err;
  };
  assert.equal(defaultPidProbe(4, fakeKillThrowingEperm), "alive");

  const fakeKillThrowingEsrch = () => {
    const err = new Error("no such process");
    err.code = "ESRCH";
    throw err;
  };
  assert.equal(defaultPidProbe(999999, fakeKillThrowingEsrch), "dead");

  assert.equal(defaultPidProbe(0, () => {}), "dead");
  assert.equal(defaultPidProbe(-1, () => {}), "dead");
});

test("wx 互斥阻止并发获取，withLock 异常时也可靠释放锁", async (t) => {
  const tempDir = makeTempDir(t);
  const lockFile = path.join(tempDir, ".runtime", "sync.lock");

  const lock = await acquireLock(lockFile, {
    command: "push",
    lockWaitTimeoutMs: 0,
  });
  assert.equal(lock.lockFile, lockFile);
  assert.equal(fs.existsSync(lockFile), true);

  const meta = JSON.parse(fs.readFileSync(lockFile, "utf8"));
  assert.equal(meta.pid, process.pid);
  assert.equal(meta.command, "push");
  assert.equal(typeof meta.token, "string");
  assert.ok(meta.token.length > 0);

  // 同锁已被持有时，lockWaitTimeoutMs: 0 立即抛 LockBusyError
  await assert.rejects(
    () =>
      acquireLock(lockFile, {
        command: "pull",
        lockWaitTimeoutMs: 0,
        pidProbe: () => "alive",
      }),
    (err) => err instanceof LockBusyError && err.code === "LOCK_BUSY",
  );

  lock.release();
  assert.equal(fs.existsSync(lockFile), false);

  // withLock 正常与异常均释放锁
  const value = await withLock(lockFile, { command: "status" }, async () => "ok");
  assert.equal(value, "ok");
  assert.equal(fs.existsSync(lockFile), false);

  await assert.rejects(
    () =>
      withLock(lockFile, { command: "pull" }, async () => {
        throw new Error("boom");
      }),
    /boom/,
  );
  assert.equal(fs.existsSync(lockFile), false);
});

test("持有者 PID 探测返回 dead（ESRCH）时立即回收陈旧锁并获取成功", async (t) => {
  const tempDir = makeTempDir(t);
  const lockFile = path.join(tempDir, "sync.lock");

  fs.writeFileSync(
    lockFile,
    JSON.stringify({
      pid: 424242,
      startedAt: new Date(Date.now() - 1000).toISOString(),
      command: "watch",
      account: "SYSTEM",
      token: "dead-holder-token",
    }),
    "utf8",
  );

  const lock = await acquireLock(lockFile, {
    command: "pull",
    lockWaitTimeoutMs: 0,
    pidProbe: (pid) => {
      assert.equal(pid, 424242);
      return "dead";
    },
  });

  const nextMeta = JSON.parse(fs.readFileSync(lockFile, "utf8"));
  assert.equal(nextMeta.pid, process.pid);
  assert.equal(nextMeta.command, "pull");
  assert.notEqual(nextMeta.token, "dead-holder-token");

  lock.release();
  assert.equal(fs.existsSync(lockFile), false);
});

test("pidProbe 返回 alive（如跨账户 EPERM）时绝不回收锁，等待超时与 0 超时均抛 LockBusyError", async (t) => {
  const tempDir = makeTempDir(t);
  const lockFile = path.join(tempDir, "sync.lock");

  const originalContent = JSON.stringify({
    pid: 4,
    startedAt: new Date(Date.now() - 600000).toISOString(),
    command: "watch",
    account: "SYSTEM",
    token: "system-live-token",
  });
  fs.writeFileSync(lockFile, originalContent, "utf8");

  // 即使锁文件 mtime 很旧，只要持有进程 alive 也绝不回收
  const oldTime = new Date(Date.now() - 600000);
  fs.utimesSync(lockFile, oldTime, oldTime);

  const epermProbe = (pid) =>
    defaultPidProbe(pid, () => {
      const err = new Error("operation not permitted");
      err.code = "EPERM";
      throw err;
    });

  // lockWaitTimeoutMs: 0 立即抛出 LockBusyError
  const startImmediate = Date.now();
  await assert.rejects(
    () =>
      acquireLock(lockFile, {
        command: "push",
        lockWaitTimeoutMs: 0,
        lockStaleTimeoutMs: 1000,
        pollIntervalMs: 20,
        pidProbe: epermProbe,
      }),
    (err) => err instanceof LockBusyError && err.code === "LOCK_BUSY",
  );
  assert.ok(Date.now() - startImmediate < 500);
  assert.equal(fs.readFileSync(lockFile, "utf8"), originalContent);

  // 等待 lockWaitTimeoutMs 后仍被持有则抛 LockBusyError，且原锁文件未被触碰
  const startWait = Date.now();
  await assert.rejects(
    () =>
      acquireLock(lockFile, {
        command: "pull",
        lockWaitTimeoutMs: 80,
        lockStaleTimeoutMs: 1000,
        pollIntervalMs: 20,
        pidProbe: epermProbe,
      }),
    (err) => err instanceof LockBusyError && err.code === "LOCK_BUSY",
  );
  assert.ok(Date.now() - startWait >= 60);
  assert.equal(fs.readFileSync(lockFile, "utf8"), originalContent);
});

test("损坏或空锁文件仅在 mtime 超过 lockStaleTimeoutMs 时才回收", async (t) => {
  const tempDir = makeTempDir(t);
  const lockFile = path.join(tempDir, "sync.lock");

  // 新建的空锁文件未超过 lockStaleTimeoutMs，不得回收
  fs.writeFileSync(lockFile, "", "utf8");
  await assert.rejects(
    () =>
      acquireLock(lockFile, {
        command: "push",
        lockWaitTimeoutMs: 0,
        lockStaleTimeoutMs: 60000,
      }),
    (err) => err instanceof LockBusyError && err.code === "LOCK_BUSY",
  );
  assert.equal(fs.readFileSync(lockFile, "utf8"), "");

  // 写入损坏 JSON 且将 mtime 设为超过 lockStaleTimeoutMs，允许回收
  fs.writeFileSync(lockFile, "{corrupted-json", "utf8");
  const expiredTime = new Date(Date.now() - 10000);
  fs.utimesSync(lockFile, expiredTime, expiredTime);

  const lock = await acquireLock(lockFile, {
    command: "push",
    lockWaitTimeoutMs: 0,
    lockStaleTimeoutMs: 5000,
  });
  const meta = JSON.parse(fs.readFileSync(lockFile, "utf8"));
  assert.equal(meta.pid, process.pid);
  lock.release();
  assert.equal(fs.existsSync(lockFile), false);
});

test("release 仅在锁文件仍属于当前实例 token 时才删除，避免误删他人新建锁", async (t) => {
  const tempDir = makeTempDir(t);
  const lockFile = path.join(tempDir, "sync.lock");

  const firstLock = await acquireLock(lockFile, {
    command: "watch",
    lockWaitTimeoutMs: 0,
  });

  // 模拟锁文件已被替换成另一个持有者的 token
  const otherContent = JSON.stringify({
    pid: process.pid,
    startedAt: new Date().toISOString(),
    command: "pull",
    account: "other",
    token: "other-owner-token",
  });
  fs.writeFileSync(lockFile, otherContent, "utf8");

  // 旧锁实例 release 不得误删他人新建锁
  firstLock.release();
  assert.equal(fs.existsSync(lockFile), true);
  assert.equal(fs.readFileSync(lockFile, "utf8"), otherContent);
});

test("等待期间原持有者释放锁时，等待方可在超时前成功获取", async (t) => {
  const tempDir = makeTempDir(t);
  const lockFile = path.join(tempDir, "sync.lock");

  const holder = await acquireLock(lockFile, {
    command: "watch",
    lockWaitTimeoutMs: 0,
  });

  const timer = setTimeout(() => {
    holder.release();
  }, 40);
  t.after(() => clearTimeout(timer));

  const waiter = await acquireLock(lockFile, {
    command: "pull",
    lockWaitTimeoutMs: 1000,
    pollIntervalMs: 15,
  });

  const meta = JSON.parse(fs.readFileSync(lockFile, "utf8"));
  assert.equal(meta.command, "pull");
  waiter.release();
  assert.equal(fs.existsSync(lockFile), false);
});

test("EEXIST 后读锁遇 EPERM/EBUSY 按忙锁处理并抛 LockBusyError，目录 EEXIST 透传原错误", async (t) => {
  const tempDir = makeTempDir(t);
  const lockFile = path.join(tempDir, "sync.lock");
  fs.writeFileSync(lockFile, "occupied-by-other-account", "utf8");

  for (const errCode of ["EPERM", "EBUSY"]) {
    await assert.rejects(
      () =>
        acquireLock(lockFile, {
          command: "push",
          lockWaitTimeoutMs: 0,
          readLockFile: () => {
            const err = new Error(`mock ${errCode}`);
            err.code = errCode;
            throw err;
          },
        }),
      (err) => err instanceof LockBusyError && err.code === "LOCK_BUSY",
    );
  }

  // 父目录路径已被同名普通文件占据时，mkdirSync 的错误不得被误判为 LockBusyError
  const blockingFile = path.join(tempDir, "not-a-dir");
  fs.writeFileSync(blockingFile, "plain", "utf8");
  await assert.rejects(
    () =>
      acquireLock(path.join(blockingFile, "sync.lock"), {
        command: "push",
        lockWaitTimeoutMs: 0,
      }),
    (err) => !(err instanceof LockBusyError) && (err.code === "EEXIST" || err.code === "ENOTDIR"),
  );
});

test(".reclaim 锁串行化陈旧锁回收，支持超期回收锁清理并触发 onStaleReclaim 回调", async (t) => {
  const tempDir = makeTempDir(t);
  const lockFile = path.join(tempDir, "sync.lock");
  const reclaimFile = `${lockFile}.reclaim`;

  const deadLockContent = JSON.stringify({
    pid: 515151,
    startedAt: new Date(Date.now() - 1000).toISOString(),
    command: "watch",
    account: "SYSTEM",
    token: "dead-token-1",
  });
  fs.writeFileSync(lockFile, deadLockContent, "utf8");

  // 存在未超期的活跃 .reclaim 锁时，不得绕过它强删主锁
  fs.writeFileSync(
    reclaimFile,
    JSON.stringify({
      pid: process.pid,
      startedAt: new Date().toISOString(),
      token: "active-reclaim-token",
    }),
    "utf8",
  );
  await assert.rejects(
    () =>
      acquireLock(lockFile, {
        command: "pull",
        lockWaitTimeoutMs: 0,
        lockStaleTimeoutMs: 60000,
        pidProbe: (pid) => (pid === 515151 ? "dead" : "alive"),
      }),
    (err) => err instanceof LockBusyError && err.code === "LOCK_BUSY",
  );
  assert.equal(fs.readFileSync(lockFile, "utf8"), deadLockContent);

  // 将 .reclaim 锁设为超期后，应清理旧 .reclaim、回收死主锁并触发 onStaleReclaim
  const expiredReclaim = new Date(Date.now() - 10000);
  fs.utimesSync(reclaimFile, expiredReclaim, expiredReclaim);

  const reclaimEvents = [];
  const acquired = await acquireLock(lockFile, {
    command: "pull",
    lockWaitTimeoutMs: 0,
    lockStaleTimeoutMs: 5000,
    pidProbe: (pid) => (pid === 515151 ? "dead" : "alive"),
    onStaleReclaim: (info) => reclaimEvents.push(info),
  });
  assert.equal(reclaimEvents.length, 1);
  assert.equal(reclaimEvents[0].reason, "dead_pid");
  assert.equal(reclaimEvents[0].pid, 515151);
  assert.equal(fs.existsSync(reclaimFile), false);
  acquired.release();

  // 通过 withLock 回收超期损坏锁时同样触发 onStaleReclaim 且不残留 .reclaim
  fs.writeFileSync(lockFile, "{broken", "utf8");
  const expiredBroken = new Date(Date.now() - 10000);
  fs.utimesSync(lockFile, expiredBroken, expiredBroken);

  const staleEvents = [];
  const out = await withLock(
    lockFile,
    {
      command: "push",
      lockWaitTimeoutMs: 0,
      lockStaleTimeoutMs: 5000,
      onStaleReclaim: (info) => staleEvents.push(info),
    },
    async () => "recovered",
  );
  assert.equal(out, "recovered");
  assert.equal(staleEvents.length, 1);
  assert.equal(staleEvents[0].reason, "corrupted_stale");
  assert.equal(fs.existsSync(lockFile), false);
  assert.equal(fs.existsSync(reclaimFile), false);
});
