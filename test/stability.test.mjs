import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { readStableSnapshot } from "../src/stability.mjs";

// 创建临时目录并在当前测试结束后自动清理
function makeTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wa2-sync-t2-stability-"));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

test("文件静止时 stabilityChecks=2 一次通过", async (t) => {
  const dir = makeTempDir(t);
  fs.writeFileSync(path.join(dir, "Sys.sav"), Buffer.from("stable-sys"));
  fs.writeFileSync(path.join(dir, "save_00.sav"), Buffer.from("stable-slot"));

  const sleepCalls = [];
  const result = await readStableSnapshot(dir, {
    stabilityChecks: 2,
    stabilityIntervalMs: 25,
    stabilityMaxRetries: 3,
    sleep: async (ms) => {
      sleepCalls.push(ms);
    },
  });

  assert.equal(result.ok, true);
  assert.equal(result.reason, "ok");
  assert.equal(result.attempts, 1);
  assert.equal(result.snapshot.count, 2);
  assert.deepEqual(sleepCalls, [25]);
});

test("写入抖动触发重试并在文件稳定后通过", async (t) => {
  const dir = makeTempDir(t);
  const savePath = path.join(dir, "save_00.sav");
  fs.writeFileSync(savePath, Buffer.from("draft-version-1"));

  let sleepCount = 0;
  const result = await readStableSnapshot(dir, {
    stabilityChecks: 2,
    stabilityIntervalMs: 10,
    stabilityMaxRetries: 4,
    sleep: async () => {
      sleepCount += 1;
      if (sleepCount === 1) {
        fs.writeFileSync(savePath, Buffer.from("final-version-2"));
      }
    },
  });

  assert.equal(result.ok, true);
  assert.equal(result.reason, "ok");
  assert.equal(result.attempts, 2);
  assert.equal(result.snapshot.files["save_00.sav"].size, Buffer.byteLength("final-version-2"));
});

test("仅 mtimeMs 变化也会触发重试直到连续一致", async (t) => {
  const dir = makeTempDir(t);
  const savePath = path.join(dir, "Sys.sav");
  fs.writeFileSync(savePath, Buffer.from("same-bytes"));

  let sleepCount = 0;
  const result = await readStableSnapshot(dir, {
    stabilityChecks: 2,
    stabilityIntervalMs: 10,
    stabilityMaxRetries: 3,
    sleep: async () => {
      sleepCount += 1;
      if (sleepCount === 1) {
        const nextTime = new Date(Date.now() + 5000);
        fs.utimesSync(savePath, nextTime, nextTime);
      }
    },
  });

  assert.equal(result.ok, true);
  assert.equal(result.reason, "ok");
  assert.equal(result.attempts, 2);
});

test("持续变动超过 stabilityMaxRetries 返回 unstable_after_retries", async (t) => {
  const dir = makeTempDir(t);
  const savePath = path.join(dir, "save_Q.sav");
  fs.writeFileSync(savePath, Buffer.from("frame-0"));

  let version = 0;
  const result = await readStableSnapshot(dir, {
    stabilityChecks: 2,
    stabilityIntervalMs: 5,
    stabilityMaxRetries: 3,
    sleep: async () => {
      version += 1;
      fs.writeFileSync(savePath, Buffer.from(`frame-${version}`));
    },
  });

  assert.equal(result.ok, false);
  assert.equal(result.reason, "unstable_after_retries");
  assert.equal(result.attempts, 3);
  assert.notEqual(result.snapshot, null);
});

test("0 个 .sav 或目录不存在时返回 empty_source_guard", async (t) => {
  const dir = makeTempDir(t);
  fs.writeFileSync(path.join(dir, "D3D.ini"), "config-only", "utf8");

  let sleepInvoked = false;
  const emptyDirResult = await readStableSnapshot(dir, {
    stabilityChecks: 2,
    stabilityIntervalMs: 10,
    stabilityMaxRetries: 3,
    sleep: async () => {
      sleepInvoked = true;
    },
  });

  assert.equal(emptyDirResult.ok, false);
  assert.equal(emptyDirResult.reason, "empty_source_guard");
  assert.equal(emptyDirResult.attempts, 1);
  assert.equal(emptyDirResult.snapshot.exists, true);
  assert.equal(emptyDirResult.snapshot.count, 0);
  assert.equal(sleepInvoked, false);

  const missingDirResult = await readStableSnapshot(path.join(dir, "missing"), {
    stabilityChecks: 2,
    stabilityIntervalMs: 10,
    stabilityMaxRetries: 3,
    sleep: async () => {
      sleepInvoked = true;
    },
  });

  assert.equal(missingDirResult.ok, false);
  assert.equal(missingDirResult.reason, "empty_source_guard");
  assert.equal(missingDirResult.attempts, 1);
  assert.equal(missingDirResult.snapshot.exists, false);
  assert.equal(missingDirResult.snapshot.count, 0);
  assert.equal(sleepInvoked, false);
});

test("目录路径指向普通文件时返回 read_error", async (t) => {
  const dir = makeTempDir(t);
  const notADir = path.join(dir, "plain.txt");
  fs.writeFileSync(notADir, "not a directory", "utf8");

  const result = await readStableSnapshot(notADir, {
    stabilityChecks: 2,
    stabilityIntervalMs: 5,
    stabilityMaxRetries: 2,
    sleep: async () => {},
  });

  assert.equal(result.ok, false);
  assert.equal(result.reason, "read_error");
  assert.equal(result.snapshot, null);
  assert.ok(result.error instanceof Error);
});

test("瞬态 EBUSY/EACCES/ENOENT 错误按次数重试，恢复后通过、耗尽后返回 read_error", async () => {
  const stableSnap = {
    exists: true,
    count: 1,
    files: {
      "Sys.sav": { size: 10, sha256: "a".repeat(64), mtimeMs: 1000 },
    },
    snapshotHash: "b".repeat(64),
  };

  let calls = 0;
  const recovered = await readStableSnapshot("mock-dir", {
    stabilityChecks: 2,
    stabilityIntervalMs: 5,
    stabilityMaxRetries: 4,
    sleep: async () => {},
    snapshotFn: () => {
      calls += 1;
      if (calls === 1) {
        const err = new Error("busy");
        err.code = "EBUSY";
        throw err;
      }
      if (calls === 2) {
        const err = new Error("race vanished");
        err.code = "ENOENT";
        throw err;
      }
      return stableSnap;
    },
  });

  assert.equal(recovered.ok, true);
  assert.equal(recovered.reason, "ok");
  assert.equal(recovered.attempts, 3);
  assert.deepEqual(recovered.snapshot, stableSnap);

  const exhausted = await readStableSnapshot("mock-dir", {
    stabilityChecks: 2,
    stabilityIntervalMs: 5,
    stabilityMaxRetries: 3,
    sleep: async () => {},
    snapshotFn: () => {
      const err = new Error("access denied");
      err.code = "EACCES";
      throw err;
    },
  });

  assert.equal(exhausted.ok, false);
  assert.equal(exhausted.reason, "read_error");
  assert.equal(exhausted.snapshot, null);
  assert.equal(exhausted.attempts, 3);
  assert.equal(exhausted.error.code, "EACCES");
});

test("check 阶段遇瞬态 EBUSY/EACCES/ENOENT 重试后通过，耗尽后返回 read_error", async () => {
  const snap = {
    exists: true,
    count: 1,
    files: {
      "Sys.sav": { size: 16, sha256: "1".repeat(64), mtimeMs: 2000 },
    },
    snapshotHash: "2".repeat(64),
  };

  let callIndex = 0;
  const sleepCalls = [];
  const recovered = await readStableSnapshot("mock-dir", {
    stabilityChecks: 2,
    stabilityIntervalMs: 7,
    stabilityMaxRetries: 4,
    sleep: async (ms) => {
      sleepCalls.push(ms);
    },
    snapshotFn: () => {
      callIndex += 1;
      // 第 1 轮 baseline 成功，check 抛 EBUSY；第 2 轮 baseline 成功，check 抛 ENOENT；第 3 轮通过
      if (callIndex === 2) {
        const err = new Error("busy in check");
        err.code = "EBUSY";
        throw err;
      }
      if (callIndex === 4) {
        const err = new Error("vanished in check");
        err.code = "ENOENT";
        throw err;
      }
      return snap;
    },
  });

  assert.equal(recovered.ok, true);
  assert.equal(recovered.reason, "ok");
  assert.equal(recovered.attempts, 3);
  assert.deepEqual(recovered.snapshot, snap);
  assert.equal(sleepCalls.length, 5);

  let exhaustedCalls = 0;
  const exhausted = await readStableSnapshot("mock-dir", {
    stabilityChecks: 2,
    stabilityIntervalMs: 5,
    stabilityMaxRetries: 2,
    sleep: async () => {},
    snapshotFn: () => {
      exhaustedCalls += 1;
      if (exhaustedCalls % 2 === 1) {
        return snap;
      }
      const err = new Error("locked in check");
      err.code = "EACCES";
      throw err;
    },
  });

  assert.equal(exhausted.ok, false);
  assert.equal(exhausted.reason, "read_error");
  assert.equal(exhausted.snapshot, null);
  assert.equal(exhausted.attempts, 2);
  assert.equal(exhausted.error.code, "EACCES");
});

test("check 阶段中途变空支持恢复通过，持续为空耗尽重试后返回 empty_source_guard", async () => {
  const fullSnap = {
    exists: true,
    count: 1,
    files: {
      "Sys.sav": { size: 32, sha256: "c".repeat(64), mtimeMs: 3000 },
    },
    snapshotHash: "d".repeat(64),
  };
  const emptySnap = {
    exists: true,
    count: 0,
    files: {},
    snapshotHash: "e".repeat(64),
  };

  // 第 1 轮 baseline 非空 -> check 变空 -> 经过等待进入第 2 轮恢复稳定
  let seq1 = 0;
  const sleep1 = [];
  const recovered = await readStableSnapshot("mock-dir", {
    stabilityChecks: 2,
    stabilityIntervalMs: 9,
    stabilityMaxRetries: 3,
    sleep: async (ms) => {
      sleep1.push(ms);
    },
    snapshotFn: () => {
      seq1 += 1;
      if (seq1 === 2) {
        return emptySnap;
      }
      return fullSnap;
    },
  });

  assert.equal(recovered.ok, true);
  assert.equal(recovered.reason, "ok");
  assert.equal(recovered.attempts, 2);
  assert.deepEqual(sleep1, [9, 9, 9]);

  // 第 1 轮 baseline 非空 -> check 及后续全部重试均为空 -> 跑满 stabilityMaxRetries 后返回 empty_source_guard
  let seq2 = 0;
  const sleep2 = [];
  const exhaustedEmpty = await readStableSnapshot("mock-dir", {
    stabilityChecks: 2,
    stabilityIntervalMs: 11,
    stabilityMaxRetries: 3,
    sleep: async (ms) => {
      sleep2.push(ms);
    },
    snapshotFn: () => {
      seq2 += 1;
      return seq2 === 1 ? fullSnap : emptySnap;
    },
  });

  assert.equal(exhaustedEmpty.ok, false);
  assert.equal(exhaustedEmpty.reason, "empty_source_guard");
  assert.equal(exhaustedEmpty.attempts, 3);
  assert.deepEqual(exhaustedEmpty.snapshot, emptySnap);
  assert.deepEqual(sleep2, [11, 11, 11]);
});

test("快照对象键插入顺序不同但内容一致时判定为稳定通过", async () => {
  const snapA = {
    exists: true,
    count: 2,
    files: {
      "Sys.sav": { size: 10, sha256: "a".repeat(64), mtimeMs: 100 },
      "save_00.sav": { size: 20, sha256: "b".repeat(64), mtimeMs: 200 },
    },
    snapshotHash: "f".repeat(64),
  };
  const snapB = {
    exists: true,
    count: 2,
    files: {
      "save_00.sav": { size: 20, sha256: "b".repeat(64), mtimeMs: 200 },
      "Sys.sav": { size: 10, sha256: "a".repeat(64), mtimeMs: 100 },
    },
    snapshotHash: "f".repeat(64),
  };

  let idx = 0;
  const result = await readStableSnapshot("mock-dir", {
    stabilityChecks: 2,
    stabilityIntervalMs: 1,
    stabilityMaxRetries: 2,
    sleep: async () => {},
    snapshotFn: () => {
      idx += 1;
      return idx === 1 ? snapA : snapB;
    },
  });

  assert.equal(result.ok, true);
  assert.equal(result.reason, "ok");
  assert.equal(result.attempts, 1);
});
