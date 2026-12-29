import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  MOBILE_BACKUP_DIR_REGEX,
  PC_BACKUP_DIR_REGEX,
  createSaveBackup,
  formatBackupTimestamp,
  pruneOldBackups,
  restoreFromBackup,
} from "../src/backup.mjs";
import { hashFileSha256 } from "../src/save-filter.mjs";

// 创建临时目录并在当前测试结束后自动清理
function makeTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wa2-sync-t2-backup-"));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

test("备份正则与本地时间戳格式化符合规范", () => {
  assert.equal(PC_BACKUP_DIR_REGEX.test("20261227_0237"), true);
  assert.equal(PC_BACKUP_DIR_REGEX.test("20261228_150405"), true);
  assert.equal(PC_BACKUP_DIR_REGEX.test("20261228_150405_1"), false);
  assert.equal(PC_BACKUP_DIR_REGEX.test("manual_keep"), false);
  assert.equal(PC_BACKUP_DIR_REGEX.test("logs"), false);

  assert.equal(MOBILE_BACKUP_DIR_REGEX.test("save_backup_20261227_0026"), true);
  assert.equal(MOBILE_BACKUP_DIR_REGEX.test("save_backup_20261228_150405"), true);
  assert.equal(MOBILE_BACKUP_DIR_REGEX.test("save_backup_20261228_150405_2"), false);
  assert.equal(MOBILE_BACKUP_DIR_REGEX.test("save"), false);
  assert.equal(MOBILE_BACKUP_DIR_REGEX.test("logs"), false);

  const localDate = new Date(2026, 11, 28, 9, 5, 7);
  assert.equal(formatBackupTimestamp(localDate), "20261228_090507");
});

test("createSaveBackup 仅备份 .sav、校验哈希并在同秒撞车时自动递增 1 秒", (t) => {
  const tempDir = makeTempDir(t);
  const saveDir = path.join(tempDir, "save");
  const backupRoot = path.join(tempDir, "backups");
  fs.mkdirSync(saveDir, { recursive: true });

  fs.writeFileSync(path.join(saveDir, "Sys.sav"), Buffer.from("sys-v1"));
  fs.writeFileSync(path.join(saveDir, "save_00.sav"), Buffer.from("slot-00-v1"));
  fs.writeFileSync(path.join(saveDir, "D3D.ini"), "d3d-local", "utf8");
  fs.writeFileSync(path.join(saveDir, "SYSTEM.ini"), "system-local", "utf8");
  fs.writeFileSync(path.join(saveDir, "wa2-preload.dat"), Buffer.from([9, 8, 7]));

  const fixedNow = new Date(2026, 11, 28, 12, 34, 56);
  const first = createSaveBackup(saveDir, backupRoot, { now: fixedNow });
  const second = createSaveBackup(saveDir, backupRoot, { now: fixedNow });

  assert.ok(first.backupDir);
  assert.ok(second.backupDir);
  assert.notEqual(first.backupDir, second.backupDir);

  const firstName = path.basename(first.backupDir);
  const secondName = path.basename(second.backupDir);
  assert.equal(firstName, "20261228_123456");
  assert.equal(secondName, "20261228_123457");
  assert.equal(PC_BACKUP_DIR_REGEX.test(firstName), true);
  assert.equal(PC_BACKUP_DIR_REGEX.test(secondName), true);

  assert.deepEqual(Object.keys(first.files), ["Sys.sav", "save_00.sav"]);
  assert.equal(
    first.files["Sys.sav"].sha256,
    hashFileSha256(path.join(saveDir, "Sys.sav")),
  );
  assert.equal(
    hashFileSha256(path.join(first.backupDir, "save_00.sav")),
    hashFileSha256(path.join(saveDir, "save_00.sav")),
  );

  // 绝不复制非 .sav 配置文件
  assert.equal(fs.existsSync(path.join(first.backupDir, "D3D.ini")), false);
  assert.equal(fs.existsSync(path.join(first.backupDir, "SYSTEM.ini")), false);
  assert.equal(fs.existsSync(path.join(first.backupDir, "wa2-preload.dat")), false);

  // 带手机前缀同秒撞车也必须满足 MOBILE_BACKUP_DIR_REGEX
  const mobileRoot = path.join(tempDir, "mobile-backups");
  const m1 = createSaveBackup(saveDir, mobileRoot, {
    now: fixedNow,
    prefix: "save_backup_",
  });
  const m2 = createSaveBackup(saveDir, mobileRoot, {
    now: fixedNow,
    prefix: "save_backup_",
  });
  assert.equal(path.basename(m1.backupDir), "save_backup_20261228_123456");
  assert.equal(path.basename(m2.backupDir), "save_backup_20261228_123457");
  assert.equal(MOBILE_BACKUP_DIR_REGEX.test(path.basename(m1.backupDir)), true);
  assert.equal(MOBILE_BACKUP_DIR_REGEX.test(path.basename(m2.backupDir)), true);

  // 无 .sav 时返回 backupDir: null 且不创建空备份目录
  const emptySaveDir = path.join(tempDir, "empty-save");
  const emptyBackupRoot = path.join(tempDir, "empty-backup-root");
  fs.mkdirSync(emptySaveDir);
  fs.writeFileSync(path.join(emptySaveDir, "D3D.ini"), "only-ini", "utf8");
  const emptyRes = createSaveBackup(emptySaveDir, emptyBackupRoot, { now: fixedNow });
  assert.equal(emptyRes.backupDir, null);
  assert.deepEqual(emptyRes.files, {});
  assert.equal(fs.existsSync(emptyBackupRoot), false);
});

test("restoreFromBackup 还原被破坏的 .sav、清理多余 .sav 且保持本地配置文件哈希不变", (t) => {
  const tempDir = makeTempDir(t);
  const saveDir = path.join(tempDir, "save");
  const backupRoot = path.join(tempDir, "backups");
  fs.mkdirSync(saveDir, { recursive: true });

  const origSys = Buffer.from("original-sys-bytes");
  const origSlot = Buffer.from("original-slot-00-bytes");
  const d3dPath = path.join(saveDir, "D3D.ini");
  const systemPath = path.join(saveDir, "SYSTEM.ini");
  const preloadPath = path.join(saveDir, "wa2-preload.dat");

  fs.writeFileSync(path.join(saveDir, "Sys.sav"), origSys);
  fs.writeFileSync(path.join(saveDir, "save_00.sav"), origSlot);
  fs.writeFileSync(d3dPath, "pc-d3d-setting=1\n", "utf8");
  fs.writeFileSync(systemPath, "pc-system-setting=2\n", "utf8");
  fs.writeFileSync(preloadPath, Buffer.from([0xde, 0xad, 0xbe, 0xef]));

  const origD3dHash = hashFileSha256(d3dPath);
  const origSystemHash = hashFileSha256(systemPath);
  const origPreloadHash = hashFileSha256(preloadPath);

  const { backupDir } = createSaveBackup(saveDir, backupRoot, {
    now: new Date(2026, 11, 28, 13, 0, 0),
  });

  // 模拟拉取覆盖中途破坏旧 .sav、删除 save_00.sav 并新增 save_99.sav
  fs.writeFileSync(path.join(saveDir, "Sys.sav"), Buffer.from("CORRUPTED"));
  fs.unlinkSync(path.join(saveDir, "save_00.sav"));
  fs.writeFileSync(path.join(saveDir, "save_99.sav"), Buffer.from("unexpected-new-slot"));

  const restored = restoreFromBackup(backupDir, saveDir);
  assert.deepEqual(restored.restored, ["Sys.sav", "save_00.sav"]);
  assert.deepEqual(restored.removed, ["save_99.sav"]);

  assert.deepEqual(fs.readFileSync(path.join(saveDir, "Sys.sav")), origSys);
  assert.deepEqual(fs.readFileSync(path.join(saveDir, "save_00.sav")), origSlot);
  assert.equal(fs.existsSync(path.join(saveDir, "save_99.sav")), false);

  // 本地配置文件内容与哈希必须完全不变
  assert.equal(hashFileSha256(d3dPath), origD3dHash);
  assert.equal(hashFileSha256(systemPath), origSystemHash);
  assert.equal(hashFileSha256(preloadPath), origPreloadHash);

  // backupDir 为 null 时移除新写入的 .sav，同时保持配置文件不变
  const nullRestore = restoreFromBackup(null, saveDir);
  assert.deepEqual(nullRestore.restored, []);
  assert.deepEqual(nullRestore.removed, ["Sys.sav", "save_00.sav"]);
  assert.equal(hashFileSha256(d3dPath), origD3dHash);
  assert.equal(hashFileSha256(systemPath), origSystemHash);
  assert.equal(hashFileSha256(preloadPath), origPreloadHash);
});

test("pruneOldBackups 兼容历史分钟目录与秒级目录，按时间倒序保留最新 10 份且绝不碰无关目录", (t) => {
  const tempDir = makeTempDir(t);
  const pcRoot = path.join(tempDir, "pc-backups");
  fs.mkdirSync(pcRoot, { recursive: true });

  const oldMinuteDir = "20261227_0237";
  const newSecDirs = [
    "20261227_023701",
    "20261228_010001",
    "20261228_010002",
    "20261228_010003",
    "20261228_010004",
    "20261228_010005",
    "20261228_010006",
    "20261228_010007",
    "20261228_010008",
    "20261228_010009",
    "20261228_010010",
  ];
  const unrelatedPcDirs = ["manual_keep", "logs"];

  for (const dirName of [oldMinuteDir, ...newSecDirs, ...unrelatedPcDirs]) {
    fs.mkdirSync(path.join(pcRoot, dirName));
  }
  fs.writeFileSync(path.join(pcRoot, "20261227_0237.txt"), "keep-file", "utf8");

  const pcResult = pruneOldBackups(pcRoot, { keepBackups: 10 });
  assert.equal(pcResult.kept.length, 10);
  assert.equal(pcResult.deleted.length, 2);
  assert.deepEqual(pcResult.deleted, ["20261227_023701", "20261227_0237"]);
  assert.equal(pcResult.kept[0], "20261228_010010");
  assert.equal(pcResult.kept[9], "20261228_010001");

  assert.equal(fs.existsSync(path.join(pcRoot, oldMinuteDir)), false);
  assert.equal(fs.existsSync(path.join(pcRoot, "20261227_023701")), false);
  assert.equal(fs.existsSync(path.join(pcRoot, "manual_keep")), true);
  assert.equal(fs.existsSync(path.join(pcRoot, "logs")), true);
  assert.equal(fs.existsSync(path.join(pcRoot, "20261227_0237.txt")), true);

  // 手机端正则模式：兼容 save_backup_20261227_0026 且绝不碰 save 与 logs
  const mobileRoot = path.join(tempDir, "mobile-backups");
  fs.mkdirSync(mobileRoot, { recursive: true });

  const oldMobileDir = "save_backup_20261227_0026";
  const newMobileDirs = [
    "save_backup_20261227_002559",
    "save_backup_20261228_020001",
    "save_backup_20261228_020002",
    "save_backup_20261228_020003",
    "save_backup_20261228_020004",
    "save_backup_20261228_020005",
    "save_backup_20261228_020006",
    "save_backup_20261228_020007",
    "save_backup_20261228_020008",
    "save_backup_20261228_020009",
    "save_backup_20261228_020010",
  ];
  for (const dirName of [oldMobileDir, ...newMobileDirs, "save", "logs"]) {
    fs.mkdirSync(path.join(mobileRoot, dirName));
  }

  const mobileResult = pruneOldBackups(mobileRoot, {
    keepBackups: 10,
    pattern: MOBILE_BACKUP_DIR_REGEX,
  });
  assert.equal(mobileResult.kept.length, 10);
  // 20261227002600 晚于 20261227002559，但两者均早于 10 个 20261228 目录，因此都被删除
  assert.deepEqual(mobileResult.deleted, [
    "save_backup_20261227_0026",
    "save_backup_20261227_002559",
  ]);
  assert.equal(fs.existsSync(path.join(mobileRoot, "save")), true);
  assert.equal(fs.existsSync(path.join(mobileRoot, "logs")), true);
  assert.equal(fs.existsSync(path.join(mobileRoot, oldMobileDir)), false);
});

test("createSaveBackup 复制或校验失败时自动清理半成品备份目录并保留原始错误", (t) => {
  const tempDir = makeTempDir(t);
  const saveDir = path.join(tempDir, "save");
  const backupRoot = path.join(tempDir, "backups");
  fs.mkdirSync(saveDir, { recursive: true });
  fs.writeFileSync(path.join(saveDir, "Sys.sav"), Buffer.from("sys-good"));
  fs.writeFileSync(path.join(saveDir, "save_00.sav"), Buffer.from("slot-good"));

  assert.throws(() => createSaveBackup(saveDir, ""), /backupRoot/);
  assert.throws(() => createSaveBackup(saveDir, "   "), /backupRoot/);

  const fixedNow = new Date(2026, 11, 28, 14, 0, 0);

  // 场景 1：第 2 个文件复制抛出 I/O 错误，必须透传原错误并清理新建目录
  let copyCalls = 0;
  assert.throws(
    () =>
      createSaveBackup(saveDir, backupRoot, {
        now: fixedNow,
        copyFileSync: (src, dest) => {
          copyCalls += 1;
          if (copyCalls === 2) {
            const err = new Error("disk io failed");
            err.code = "EIO";
            throw err;
          }
          fs.copyFileSync(src, dest);
        },
      }),
    (err) => err.code === "EIO" && /disk io failed/.test(err.message),
  );
  assert.deepEqual(fs.readdirSync(backupRoot), []);

  // 场景 2：复制后写入损坏字节导致 SHA-256 校验失败，必须清理半成品目录
  assert.throws(
    () =>
      createSaveBackup(saveDir, backupRoot, {
        now: fixedNow,
        copyFileSync: (_src, dest) => {
          fs.writeFileSync(dest, Buffer.from("corrupted-bytes"));
        },
      }),
    /校验失败/,
  );
  assert.deepEqual(fs.readdirSync(backupRoot), []);
});

test("restoreFromBackup 拒绝非法参数、空备份目录与同目录，且 Windows 大小写不同同名 .sav 不误删", (t) => {
  const tempDir = makeTempDir(t);
  const saveDir = path.join(tempDir, "save");
  const emptyBackupDir = path.join(tempDir, "empty-backup");
  const fileAsBackup = path.join(tempDir, "not-a-dir");
  fs.mkdirSync(saveDir, { recursive: true });
  fs.mkdirSync(emptyBackupDir, { recursive: true });
  fs.writeFileSync(fileAsBackup, "plain-file", "utf8");
  fs.writeFileSync(path.join(emptyBackupDir, "D3D.ini"), "not-a-sav", "utf8");

  const origSys = Buffer.from("precious-sys-data");
  fs.writeFileSync(path.join(saveDir, "Sys.sav"), origSys);

  // undefined、空串、非字符串、不存在、普通文件、空备份目录、同目录均须报错且绝不删除现有存档
  assert.throws(() => restoreFromBackup(undefined, saveDir), /backupDir/);
  assert.throws(() => restoreFromBackup("", saveDir), /backupDir/);
  assert.throws(() => restoreFromBackup("   ", saveDir), /backupDir/);
  assert.throws(() => restoreFromBackup(123, saveDir), /backupDir/);
  assert.throws(() => restoreFromBackup(path.join(tempDir, "missing"), saveDir), /不可访问/);
  assert.throws(() => restoreFromBackup(fileAsBackup, saveDir), /不是目录/);
  assert.throws(() => restoreFromBackup(emptyBackupDir, saveDir), /不包含任何 \.sav/);
  assert.throws(() => restoreFromBackup(saveDir, saveDir), /同一目录/);
  if (process.platform === "win32") {
    assert.throws(() => restoreFromBackup(saveDir.toUpperCase(), saveDir), /同一目录/);
  }

  // 所有误调用均不得清空或修改原存档
  assert.deepEqual(fs.readFileSync(path.join(saveDir, "Sys.sav")), origSys);

  // 备份路径为符号链接时拒绝恢复（若当前环境支持创建目录软链）
  const validBackup = path.join(tempDir, "valid-backup");
  fs.mkdirSync(validBackup, { recursive: true });
  fs.writeFileSync(path.join(validBackup, "Sys.sav"), Buffer.from("backup-sys-v2"));
  const symlinkBackup = path.join(tempDir, "symlink-backup");
  try {
    fs.symlinkSync(validBackup, symlinkBackup, "junction");
    assert.throws(() => restoreFromBackup(symlinkBackup, saveDir), /符号链接/);
  } catch (err) {
    if (err?.code !== "EPERM" && err?.code !== "EACCES") {
      throw err;
    }
  }

  // Windows 下仅大小写不同的同名 .sav（备份 Sys.sav 与目标 sys.sav）还原后绝不误删
  const caseSaveDir = path.join(tempDir, "case-save");
  fs.mkdirSync(caseSaveDir, { recursive: true });
  fs.writeFileSync(path.join(caseSaveDir, "sys.sav"), Buffer.from("corrupted-lower"));
  fs.writeFileSync(path.join(caseSaveDir, "extra.sav"), Buffer.from("remove-me"));
  const caseResult = restoreFromBackup(validBackup, caseSaveDir);
  assert.deepEqual(caseResult.restored, ["Sys.sav"]);
  assert.deepEqual(caseResult.removed, ["extra.sav"]);
  assert.deepEqual(
    fs.readFileSync(path.join(caseSaveDir, "Sys.sav")),
    Buffer.from("backup-sys-v2"),
  );
  assert.equal(fs.existsSync(path.join(caseSaveDir, "extra.sav")), false);
});

test("pruneOldBackups 校验 backupRoot、跳过同名普通文件并安全处理带 g 标志的正则", (t) => {
  const tempDir = makeTempDir(t);
  const root = path.join(tempDir, "prune-edge");
  fs.mkdirSync(root, { recursive: true });

  assert.throws(() => pruneOldBackups(""), /backupRoot/);
  assert.throws(() => pruneOldBackups("   "), /backupRoot/);

  // 创建名称完全匹配 PC_BACKUP_DIR_REGEX 的普通文件，绝不可计入或删除
  const matchingPlainFile = path.join(root, "20261227_0237");
  fs.writeFileSync(matchingPlainFile, "do-not-delete-plain-file", "utf8");

  for (const dirName of [
    "20261228_010001",
    "20261228_010002",
    "20261228_010003",
    "20261228_010004",
  ]) {
    fs.mkdirSync(path.join(root, dirName));
  }

  const statefulPattern = /^\d{8}_\d{4}(\d{2})?$/g;
  const result = pruneOldBackups(root, {
    keepBackups: 2,
    pattern: statefulPattern,
  });

  assert.deepEqual(result.kept, ["20261228_010004", "20261228_010003"]);
  assert.deepEqual(result.deleted, ["20261228_010002", "20261228_010001"]);
  assert.equal(statefulPattern.lastIndex, 0);
  assert.equal(fs.existsSync(matchingPlainFile), true);
  assert.equal(fs.readFileSync(matchingPlainFile, "utf8"), "do-not-delete-plain-file");
});

test("createSaveBackup 开启 deduplicate 后与最新备份完全一致时不新建目录，变更或最新备份损坏时新建", (t) => {
  const tempDir = makeTempDir(t);
  const saveDir = path.join(tempDir, "save");
  const backupRoot = path.join(tempDir, "backups");
  fs.mkdirSync(saveDir, { recursive: true });
  fs.writeFileSync(path.join(saveDir, "Sys.sav"), Buffer.from("sys-v1"));
  fs.writeFileSync(path.join(saveDir, "save_00.sav"), Buffer.from("slot-00-v1"));
  fs.writeFileSync(path.join(saveDir, "D3D.ini"), "ignored-ini", "utf8");

  assert.throws(
    () => createSaveBackup(saveDir, backupRoot, { deduplicate: "yes" }),
    /deduplicate/,
  );
  assert.throws(
    () =>
      createSaveBackup(saveDir, backupRoot, {
        deduplicate: true,
        pattern: "not-a-regex",
      }),
    /pattern/,
  );

  // 首次备份无历史目录：新建目录且 reused=false
  const first = createSaveBackup(saveDir, backupRoot, {
    now: new Date(2026, 11, 28, 15, 0, 0),
    deduplicate: true,
  });
  assert.equal(first.reused, false);
  assert.equal(path.basename(first.backupDir), "20261228_150000");

  // 仅修改非 .sav 配置文件，顶层 .sav 完全不变：应复用上次目录不新建文件夹
  fs.writeFileSync(path.join(saveDir, "D3D.ini"), "changed-ini", "utf8");
  const reused = createSaveBackup(saveDir, backupRoot, {
    now: new Date(2026, 11, 28, 15, 5, 0),
    deduplicate: true,
  });
  assert.equal(reused.reused, true);
  assert.equal(reused.backupDir, first.backupDir);
  assert.deepEqual(fs.readdirSync(backupRoot), ["20261228_150000"]);

  // 修改某个 .sav 内容后应新建目录
  fs.writeFileSync(path.join(saveDir, "save_00.sav"), Buffer.from("slot-00-v2"));
  const changedContent = createSaveBackup(saveDir, backupRoot, {
    now: new Date(2026, 11, 28, 15, 6, 0),
    deduplicate: true,
  });
  assert.equal(changedContent.reused, false);
  assert.equal(path.basename(changedContent.backupDir), "20261228_150600");
  assert.deepEqual(fs.readdirSync(backupRoot).sort(), [
    "20261228_150000",
    "20261228_150600",
  ]);

  // 再次无变化调用：仅比较最新一份（150600），直接复用
  const reusedLatest = createSaveBackup(saveDir, backupRoot, {
    now: new Date(2026, 11, 28, 15, 7, 0),
    deduplicate: true,
  });
  assert.equal(reusedLatest.reused, true);
  assert.equal(reusedLatest.backupDir, changedContent.backupDir);

  // 回退到旧版 v1 内容：虽然早先 150000 匹配，但最新一份 150600 不同，仍应新建备份
  fs.writeFileSync(path.join(saveDir, "save_00.sav"), Buffer.from("slot-00-v1"));
  const revertedToOlder = createSaveBackup(saveDir, backupRoot, {
    now: new Date(2026, 11, 28, 15, 8, 0),
    deduplicate: true,
  });
  assert.equal(revertedToOlder.reused, false);
  assert.equal(path.basename(revertedToOlder.backupDir), "20261228_150800");

  // 新增一个 .sav 槽位应新建目录
  fs.writeFileSync(path.join(saveDir, "save_Q.sav"), Buffer.from("quick-v1"));
  const addedSlot = createSaveBackup(saveDir, backupRoot, {
    now: new Date(2026, 11, 28, 15, 9, 0),
    deduplicate: true,
  });
  assert.equal(addedSlot.reused, false);
  assert.equal(path.basename(addedSlot.backupDir), "20261228_150900");

  // 最新备份目录内文件被篡改/损坏时，不得复用而应新建完整备份
  fs.writeFileSync(
    path.join(addedSlot.backupDir, "save_Q.sav"),
    Buffer.from("CORRUPTED"),
  );
  const afterCorrupt = createSaveBackup(saveDir, backupRoot, {
    now: new Date(2026, 11, 28, 15, 10, 0),
    deduplicate: true,
  });
  assert.equal(afterCorrupt.reused, false);
  assert.equal(path.basename(afterCorrupt.backupDir), "20261228_151000");
  assert.equal(
    hashFileSha256(path.join(afterCorrupt.backupDir, "save_Q.sav")),
    hashFileSha256(path.join(saveDir, "save_Q.sav")),
  );
});
