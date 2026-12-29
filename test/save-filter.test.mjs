import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  SAVE_FILE_REGEX,
  hashFileSha256,
  isValidSaveFileName,
  listSaveFiles,
  snapshotSaveDir,
} from "../src/save-filter.mjs";

// 创建临时目录并在当前测试结束后自动清理
function makeTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wa2-sync-t2-filter-"));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

test("SAVE_FILE_REGEX 与 isValidSaveFileName 仅接受顶层合法 .sav 文件名", () => {
  assert.equal(SAVE_FILE_REGEX instanceof RegExp, true);
  assert.equal(SAVE_FILE_REGEX.source, "^[^\\\\/:*?\"<>|]+\\.sav$");
  assert.equal(SAVE_FILE_REGEX.flags, "i");

  assert.equal(isValidSaveFileName("Sys.sav"), true);
  assert.equal(isValidSaveFileName("save_00.sav"), true);
  assert.equal(isValidSaveFileName("SAVE_Q.SAV"), true);

  for (const invalid of [
    "D3D.ini",
    "SYSTEM.ini",
    "wa2-preload.dat",
    "save_00.sav.tmp",
    "../a.sav",
    "a/b.sav",
    "a\\b.sav",
    "sub/nested.sav",
    "bad:name.sav",
    "bad*name.sav",
    "bad?name.sav",
    "bad\0.sav",
    "",
    ".sav",
    null,
    undefined,
    123,
  ]) {
    assert.equal(isValidSaveFileName(invalid), false, `不应接受: ${String(invalid)}`);
  }
});

test("listSaveFiles 仅匹配顶层 .sav 并排除配置、临时文件、子目录与符号链接", (t) => {
  const dir = makeTempDir(t);

  fs.writeFileSync(path.join(dir, "Sys.sav"), Buffer.from("sys-data"));
  fs.writeFileSync(path.join(dir, "save_00.sav"), Buffer.from("slot-00"));
  fs.writeFileSync(path.join(dir, "SAVE_Q.SAV"), Buffer.from("quick-save"));
  fs.writeFileSync(path.join(dir, "D3D.ini"), "d3d=1\n", "utf8");
  fs.writeFileSync(path.join(dir, "SYSTEM.ini"), "system=1\n", "utf8");
  fs.writeFileSync(path.join(dir, "wa2-preload.dat"), Buffer.from([1, 2, 3]));
  fs.writeFileSync(path.join(dir, "save_00.sav.tmp"), Buffer.from("temp"));

  const nestedDir = path.join(dir, "subdir");
  fs.mkdirSync(nestedDir);
  fs.writeFileSync(path.join(nestedDir, "nested.sav"), Buffer.from("nested"));

  const dirLikeSav = path.join(dir, "fake_dir.sav");
  fs.mkdirSync(dirLikeSav);

  // 若当前权限允许创建符号链接，则验证符号链接会被排除
  const externalTarget = path.join(nestedDir, "nested.sav");
  const symlinkPath = path.join(dir, "linked.sav");
  try {
    fs.symlinkSync(externalTarget, symlinkPath, "file");
  } catch (err) {
    if (err?.code !== "EPERM" && err?.code !== "EACCES") {
      throw err;
    }
  }

  const found = listSaveFiles(dir);
  assert.deepEqual(found, ["SAVE_Q.SAV", "Sys.sav", "save_00.sav"]);
  assert.equal(found.includes("linked.sav"), false);
  assert.equal(found.includes("fake_dir.sav"), false);
  assert.equal(found.includes("nested.sav"), false);
  assert.equal(found.includes("D3D.ini"), false);
  assert.equal(found.includes("SYSTEM.ini"), false);
  assert.equal(found.includes("wa2-preload.dat"), false);
  assert.equal(found.includes("save_00.sav.tmp"), false);

  // 不存在的目录返回空数组
  assert.deepEqual(listSaveFiles(path.join(dir, "missing")), []);
});

test("hashFileSha256 与 snapshotSaveDir 输出确定性快照并在字节变化后更新 snapshotHash", (t) => {
  const dir = makeTempDir(t);
  const sysPath = path.join(dir, "Sys.sav");
  const slotPath = path.join(dir, "save_00.sav");
  const sysBytes = Buffer.from("WA2_SYS_CONTENT_V1");
  const slotBytes = Buffer.from("WA2_SLOT_00_V1");

  fs.writeFileSync(sysPath, sysBytes);
  fs.writeFileSync(slotPath, slotBytes);
  fs.writeFileSync(path.join(dir, "D3D.ini"), "keep-me", "utf8");

  const expectedSysHash = crypto.createHash("sha256").update(sysBytes).digest("hex");
  const expectedSlotHash = crypto.createHash("sha256").update(slotBytes).digest("hex");
  assert.equal(hashFileSha256(sysPath), expectedSysHash);

  const snap1 = snapshotSaveDir(dir);
  const snap2 = snapshotSaveDir(dir);

  assert.equal(snap1.exists, true);
  assert.equal(snap1.count, 2);
  assert.deepEqual(Object.keys(snap1.files), ["Sys.sav", "save_00.sav"]);
  assert.equal(snap1.files["Sys.sav"].size, sysBytes.length);
  assert.equal(snap1.files["Sys.sav"].sha256, expectedSysHash);
  assert.equal(typeof snap1.files["Sys.sav"].mtimeMs, "number");
  assert.equal(snap1.files["save_00.sav"].sha256, expectedSlotHash);
  assert.equal(snap1.snapshotHash, snap2.snapshotHash);

  const expectedSnapshotHash = crypto
    .createHash("sha256")
    .update(`Sys.sav:${sysBytes.length}:${expectedSysHash}\n`)
    .update(`save_00.sav:${slotBytes.length}:${expectedSlotHash}\n`)
    .digest("hex");
  assert.equal(snap1.snapshotHash, expectedSnapshotHash);

  // 修改任意一个字节必须改变 snapshotHash
  const modifiedSlot = Buffer.from("WA2_SLOT_00_V2");
  fs.writeFileSync(slotPath, modifiedSlot);
  const snap3 = snapshotSaveDir(dir);
  assert.notEqual(snap3.snapshotHash, snap1.snapshotHash);
  assert.equal(
    snap3.files["save_00.sav"].sha256,
    crypto.createHash("sha256").update(modifiedSlot).digest("hex"),
  );

  // 目录不存在时返回 exists: false 与空映射
  const missingSnap = snapshotSaveDir(path.join(dir, "does-not-exist"));
  assert.equal(missingSnap.exists, false);
  assert.equal(missingSnap.count, 0);
  assert.deepEqual(missingSnap.files, {});
  assert.equal(typeof missingSnap.snapshotHash, "string");
  assert.equal(missingSnap.snapshotHash.length, 64);
});
