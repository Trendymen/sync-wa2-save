import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { GITEE_KNOWN_HOSTS_LINE } from "../src/config.mjs";
import {
  FDROID_PACKAGES,
  cleanupAndroidStaging,
  deployToAndroid,
  downloadFdroidApks,
  prepareAndroidBundle,
  resolveFdroidApkInfo,
  verifyAndroidClean,
} from "../scripts/setup-android.mjs";
import { GIT_EXE, SH_EXE, SSH_EXE } from "./helpers/git-tools.mjs";

const WORKSPACE_ROOT = path.resolve(import.meta.dirname, "..");
const ZIP_MAGIC = Buffer.from([0x50, 0x4b, 0x03, 0x04]);

// 生成带有效 ZIP/APK 文件头魔数的测试字节
function makeFakeApkBytes(tag) {
  return Buffer.concat([ZIP_MAGIC, Buffer.from(`FAKE-APK-${tag}`, "utf8")]);
}

// 将 Windows 路径转换为 MSYS2 POSIX 路径，供真实 sh.exe 模拟 adb shell 执行
function toMsysPath(winPath) {
  const normalized = path.resolve(winPath).replace(/\\/g, "/");
  const match = /^([A-Za-z]):\/(.*)$/.exec(normalized);
  return match ? `/${match[1].toLowerCase()}/${match[2]}` : normalized;
}

// 创建临时测试目录并在测试结束自动清理
function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

// 递归枚举目录下所有文件路径，用于严格检查绝无 id_rsa 残留
function walkFiles(dir) {
  const results = [];
  if (!fs.existsSync(dir)) {
    return results;
  }
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkFiles(full));
    } else {
      results.push(full);
    }
  }
  return results;
}

// 构造模拟 HTTP 响应对象
function makeFetchResponse({ ok = true, status = 200, url = "", jsonData, bodyBuffer }) {
  return {
    ok,
    status,
    url,
    async json() {
      return jsonData;
    },
    async arrayBuffer() {
      const buf = bodyBuffer ?? Buffer.from("");
      return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
    },
  };
}

// 创建隔离的虚拟配置与本地私钥文件
function createFakeConfig(baseDir) {
  const sshKeyPath = path.join(baseDir, "fake_user_ssh", "id_rsa");
  fs.mkdirSync(path.dirname(sshKeyPath), { recursive: true });
  fs.writeFileSync(sshKeyPath, "FAKE-SSH-PRIVATE-KEY-DO-NOT-COPY-TO-BUNDLE\n", "utf8");

  return {
    remoteUrl: "git@gitee.com:example-user/wa2-saves.git",
    branch: "main",
    pcSaveDir: path.join(baseDir, "pc-saves"),
    pcBackupRoot: path.join(baseDir, "pc-backups"),
    repoDir: path.join(baseDir, "save-repo"),
    stateFile: path.join(baseDir, "state.json"),
    lockFile: path.join(baseDir, "sync.lock"),
    logDir: path.join(baseDir, "logs"),
    gitExe: GIT_EXE,
    sshExe: SSH_EXE,
    sshKeyPath,
    knownHostsPath: path.join(baseDir, "known_hosts"),
    gitAuthorName: "TestUser",
    gitAuthorEmail: "test@example.com",
    debounceMs: 4000,
    stabilityChecks: 2,
    stabilityIntervalMs: 800,
    stabilityMaxRetries: 5,
    fallbackScanIntervalMs: 30000,
    networkRetryBaseMs: 15000,
    networkRetryMaxMs: 300000,
    lockWaitTimeoutMs: 15000,
    lockStaleTimeoutMs: 120000,
    keepBackups: 10,
    gameProcesses: ["WA2.exe", "WA2_JP.exe"],
  };
}

test("FDROID_PACKAGES 锁定 com.termux 与 com.termux.widget 同一官方源", () => {
  assert.deepEqual([...FDROID_PACKAGES], ["com.termux", "com.termux.widget"]);
});

test("resolveFdroidApkInfo 解析 F-Droid 官方 API 并拒绝非 F-Droid 混源", async () => {
  const seenUrls = [];
  const fakeFetch = async (url) => {
    seenUrls.push(url);
    if (url === "https://f-droid.org/api/v1/packages/com.termux") {
      return makeFetchResponse({
        url,
        jsonData: {
          packageName: "com.termux",
          suggestedVersionCode: 1020,
          packages: [
            { versionName: "0.118.0", versionCode: 1019 },
            { versionName: "0.118.1", versionCode: 1020 },
          ],
        },
      });
    }
    if (url === "https://f-droid.org/api/v1/packages/com.termux.widget") {
      return makeFetchResponse({
        url,
        jsonData: {
          packageName: "com.termux.widget",
          suggestedVersionCode: 13,
          packages: [{ versionName: "0.13.0", versionCode: 13 }],
        },
      });
    }
    return makeFetchResponse({ ok: false, status: 404, url });
  };

  const termuxInfo = await resolveFdroidApkInfo("com.termux", fakeFetch);
  const widgetInfo = await resolveFdroidApkInfo("com.termux.widget", fakeFetch);

  assert.equal(termuxInfo.packageName, "com.termux");
  assert.equal(termuxInfo.versionCode, 1020);
  assert.equal(termuxInfo.url, "https://f-droid.org/repo/com.termux_1020.apk");
  assert.equal(termuxInfo.source, "f-droid");

  assert.equal(widgetInfo.packageName, "com.termux.widget");
  assert.equal(widgetInfo.versionCode, 13);
  assert.equal(
    widgetInfo.url,
    "https://f-droid.org/repo/com.termux.widget_13.apk",
  );
  assert.equal(widgetInfo.source, "f-droid");
  assert.deepEqual(seenUrls, [
    "https://f-droid.org/api/v1/packages/com.termux",
    "https://f-droid.org/api/v1/packages/com.termux.widget",
  ]);

  // 拒绝未知包名
  await assert.rejects(
    () => resolveFdroidApkInfo("com.evil.pkg", fakeFetch),
    /不支持|允许|F-Droid/,
  );

  // 拒绝 API 返回的非 F-Droid GitHub 下载地址
  const githubMixedFetch = async () =>
    makeFetchResponse({
      jsonData: {
        packageName: "com.termux",
        suggestedVersionCode: 1020,
        packages: [
          {
            versionName: "0.118.1",
            versionCode: 1020,
            url: "https://github.com/termux/termux-app/releases/download/v0.118.1/termux.apk",
          },
        ],
      },
    });
  await assert.rejects(
    () => resolveFdroidApkInfo("com.termux", githubMixedFetch),
    /F-Droid|混源|来源/,
  );
});

test("downloadFdroidApks 同源下载两个 APK，校验 HTTPS/官方域名、ZIP 魔数与摘要并拒绝混源", async (t) => {
  const tempDir = makeTempDir(t, "wa2-apk-dl-");
  const apkDir = path.join(tempDir, "apks");
  const termuxBytes = makeFakeApkBytes("TERMUX-FDROID");
  const widgetBytes = makeFakeApkBytes("WIDGET-FDROID");
  const expectedTermuxHash = crypto
    .createHash("sha256")
    .update(termuxBytes)
    .digest("hex");
  const expectedWidgetHash = crypto
    .createHash("sha256")
    .update(widgetBytes)
    .digest("hex");

  const fakeFetch = async (url) => {
    if (url === "https://f-droid.org/api/v1/packages/com.termux") {
      return makeFetchResponse({
        url,
        jsonData: {
          packageName: "com.termux",
          suggestedVersionCode: 1020,
          packages: [
            {
              versionName: "0.118.1",
              versionCode: 1020,
              hash: expectedTermuxHash,
              hashType: "sha256",
            },
          ],
        },
      });
    }
    if (url === "https://f-droid.org/api/v1/packages/com.termux.widget") {
      return makeFetchResponse({
        url,
        jsonData: {
          packageName: "com.termux.widget",
          suggestedVersionCode: 13,
          packages: [
            {
              versionName: "0.13.0",
              versionCode: 13,
              sha256: expectedWidgetHash,
            },
          ],
        },
      });
    }
    if (url === "https://f-droid.org/repo/com.termux_1020.apk") {
      return makeFetchResponse({ url, bodyBuffer: termuxBytes });
    }
    if (url === "https://f-droid.org/repo/com.termux.widget_13.apk") {
      return makeFetchResponse({ url, bodyBuffer: widgetBytes });
    }
    return makeFetchResponse({ ok: false, status: 404, url });
  };

  // 先预置一个损坏的本地缓存，验证下载逻辑会丢弃损坏缓存并重新下载
  fs.mkdirSync(apkDir, { recursive: true });
  fs.writeFileSync(path.join(apkDir, "com.termux_1020.apk"), "<html>corrupt</html>", "utf8");

  const downloaded = await downloadFdroidApks(apkDir, { fetchFn: fakeFetch });
  assert.equal(downloaded.source, "f-droid");
  assert.equal(downloaded.apks.length, 2);
  assert.equal(downloaded.apks[0].reused, false);
  assert.equal(downloaded.apks[0].sha256, expectedTermuxHash);
  assert.equal(downloaded.apks[1].sha256, expectedWidgetHash);

  for (const item of downloaded.apks) {
    assert.ok(item.url.startsWith("https://f-droid.org/repo/"));
    assert.ok(fs.existsSync(item.filePath));
  }

  // 拒绝 HTTP 降级响应
  const httpDir = path.join(tempDir, "http-downgrade");
  await assert.rejects(
    () =>
      downloadFdroidApks(httpDir, {
        packages: ["com.termux"],
        resolveInfoFn: async () => ({
          packageName: "com.termux",
          versionName: "0.118.1",
          versionCode: 1020,
          fileName: "com.termux_1020.apk",
          url: "https://f-droid.org/repo/com.termux_1020.apk",
          source: "f-droid",
        }),
        fetchFn: async () =>
          makeFetchResponse({
            url: "http://f-droid.org/repo/com.termux_1020.apk",
            bodyBuffer: termuxBytes,
          }),
      }),
    /HTTPS|降级/,
  );

  // 拒绝非 F-Droid 第三方域名跳转
  const redirectDir = path.join(tempDir, "bad-redirect");
  await assert.rejects(
    () =>
      downloadFdroidApks(redirectDir, {
        packages: ["com.termux"],
        resolveInfoFn: async () => ({
          packageName: "com.termux",
          versionName: "0.118.1",
          versionCode: 1020,
          fileName: "com.termux_1020.apk",
          url: "https://f-droid.org/repo/com.termux_1020.apk",
          source: "f-droid",
        }),
        fetchFn: async () =>
          makeFetchResponse({
            url: "https://mirror.evil.example/com.termux_1020.apk",
            bodyBuffer: termuxBytes,
          }),
      }),
    /F-Droid|官方域名/,
  );

  // 拒绝非 ZIP/HTML 错误页，且零落盘
  const badMagicDir = path.join(tempDir, "bad-magic");
  await assert.rejects(
    () =>
      downloadFdroidApks(badMagicDir, {
        packages: ["com.termux"],
        resolveInfoFn: async () => ({
          packageName: "com.termux",
          versionName: "0.118.1",
          versionCode: 1020,
          fileName: "com.termux_1020.apk",
          url: "https://f-droid.org/repo/com.termux_1020.apk",
          source: "f-droid",
        }),
        fetchFn: async (u) =>
          makeFetchResponse({
            url: u,
            bodyBuffer: Buffer.from("<html>503 Service Unavailable</html>", "utf8"),
          }),
      }),
    /魔数|APK\/ZIP/,
  );
  assert.equal(walkFiles(badMagicDir).length, 0);

  // 预期 SHA-256 失配拒绝且零落盘
  const badHashDir = path.join(tempDir, "bad-hash");
  await assert.rejects(
    () =>
      downloadFdroidApks(badHashDir, {
        packages: ["com.termux"],
        expectedHashes: { "com.termux": "0".repeat(64) },
        resolveInfoFn: async () => ({
          packageName: "com.termux",
          versionName: "0.118.1",
          versionCode: 1020,
          fileName: "com.termux_1020.apk",
          url: "https://f-droid.org/repo/com.termux_1020.apk",
          source: "f-droid",
        }),
        fetchFn: async (u) => makeFetchResponse({ url: u, bodyBuffer: termuxBytes }),
      }),
    /SHA-256/,
  );
  assert.equal(walkFiles(badHashDir).length, 0);

  // 混源注入：com.termux 来自 F-Droid，com.termux.widget 来自 GitHub -> 整体拒绝且不写入文件
  const mixedDir = path.join(tempDir, "mixed-apks");
  let fetchCalled = false;
  await assert.rejects(
    () =>
      downloadFdroidApks(mixedDir, {
        resolveInfoFn: async (pkg) => {
          if (pkg === "com.termux") {
            return {
              packageName: "com.termux",
              versionName: "0.118.1",
              versionCode: 1020,
              fileName: "com.termux_1020.apk",
              url: "https://f-droid.org/repo/com.termux_1020.apk",
              source: "f-droid",
            };
          }
          return {
            packageName: "com.termux.widget",
            versionName: "0.13.0",
            versionCode: 13,
            fileName: "com.termux.widget_13.apk",
            url: "https://github.com/termux/termux-widget/releases/download/v0.13.0/widget.apk",
            source: "github",
          };
        },
        fetchFn: async () => {
          fetchCalled = true;
          return makeFetchResponse({ bodyBuffer: makeFakeApkBytes("SHOULD-NOT-DL") });
        },
      }),
    /F-Droid|混源|来源/,
  );
  assert.equal(fetchCalled, false);
  assert.equal(walkFiles(mixedDir).length, 0);
});

test("prepareAndroidBundle 生成离线部署包且绝不写入私钥 id_rsa", async (t) => {
  const tempDir = makeTempDir(t, "wa2-bundle-");
  const config = createFakeConfig(tempDir);
  const bundleDir = path.join(tempDir, "android-bundle");

  // 预先放一个误残留的 id_rsa，验证准备流程会清除并保证离线目录零私钥
  fs.mkdirSync(bundleDir, { recursive: true });
  fs.writeFileSync(path.join(bundleDir, "id_rsa"), "STALE-KEY", "utf8");

  const result = await prepareAndroidBundle({
    workspaceRoot: WORKSPACE_ROOT,
    config,
    bundleDir,
  });

  assert.equal(result.bundleDir, bundleDir);
  assert.equal(result.hasPrivateKey, false);

  const files = walkFiles(bundleDir);
  const basenames = files.map((f) => path.basename(f));

  assert.ok(basenames.includes("known_hosts"));
  assert.ok(basenames.includes("README-DEPLOY.txt"));
  assert.ok(basenames.includes("config.env.template"));
  assert.ok(basenames.includes("wa2-sync-common.sh"));
  assert.ok(basenames.includes("termux-bootstrap.sh"));
  assert.ok(basenames.includes("WA2-拉取存档.sh"));
  assert.ok(basenames.includes("WA2-上传存档.sh"));

  // 严格断言离线包内绝不含 id_rsa 文件或私钥文本
  assert.equal(
    files.some((f) => path.basename(f).toLowerCase().includes("id_rsa")),
    false,
  );
  for (const filePath of files) {
    const content = fs.readFileSync(filePath, "utf8");
    assert.equal(
      content.includes("FAKE-SSH-PRIVATE-KEY-DO-NOT-COPY-TO-BUNDLE"),
      false,
    );
  }

  const knownHosts = fs.readFileSync(path.join(bundleDir, "known_hosts"), "utf8");
  assert.equal(knownHosts, `${GITEE_KNOWN_HOSTS_LINE}\n`);
});

test("deployToAndroid 在设备离线时只落盘离线目录，设备在线时安装缺失 APK 并临时推送私钥", async (t) => {
  const tempDir = makeTempDir(t, "wa2-deploy-");
  const config = createFakeConfig(tempDir);
  const bundleDir = path.join(tempDir, "android-bundle");

  // 1) 离线设备分支
  const offlineCalls = [];
  const offlineRes = await deployToAndroid({
    workspaceRoot: WORKSPACE_ROOT,
    config,
    bundleDir,
    execAdb: (args) => {
      offlineCalls.push(args);
      if (args[0] === "devices") {
        return {
          status: 0,
          stdout: "List of devices attached\n\n",
          stderr: "",
        };
      }
      throw new Error(`离线分支不应执行额外 adb 命令: ${args.join(" ")}`);
    },
  });

  assert.equal(offlineRes.online, false);
  assert.equal(offlineRes.bundleDir, bundleDir);
  assert.equal(offlineCalls.length, 1);
  assert.equal(
    walkFiles(bundleDir).some((f) => path.basename(f) === "id_rsa"),
    false,
  );

  // 2) 在线设备分支：预先在 bundleDir/apks 放入带 ABI 后缀的同源 APK，模拟仅缺失 com.termux.widget
  const apkDir = path.join(bundleDir, "apks");
  fs.mkdirSync(apkDir, { recursive: true });
  const widgetApkPath = path.join(apkDir, "com.termux.widget_13_arm64-v8a.apk");
  fs.writeFileSync(widgetApkPath, makeFakeApkBytes("WIDGET-ARM64"));

  const onlineCalls = [];
  const onlineRes = await deployToAndroid({
    workspaceRoot: WORKSPACE_ROOT,
    config,
    bundleDir,
    execAdb: (args) => {
      onlineCalls.push(args);
      if (args[0] === "devices") {
        return {
          status: 0,
          stdout: "List of devices attached\nTESTDEVICE0001\tdevice\n",
          stderr: "",
        };
      }
      if (args[2] === "shell" && args[3] === "pm" && args[4] === "path") {
        if (args[5] === "com.termux") {
          return {
            status: 0,
            stdout: "package:/data/app/com.termux/base.apk\n",
            stderr: "",
          };
        }
        return { status: 1, stdout: "", stderr: "" };
      }
      return { status: 0, stdout: "Success\n", stderr: "" };
    },
  });

  assert.equal(onlineRes.ok, true);
  assert.equal(onlineRes.online, true);
  assert.equal(onlineRes.keyPushed, true);
  assert.equal(onlineRes.device, "TESTDEVICE0001");
  assert.deepEqual(onlineRes.alreadyInstalled, ["com.termux"]);
  assert.deepEqual(onlineRes.installedPackages, ["com.termux.widget"]);
  assert.match(
    onlineRes.bootstrapCommand,
    /\/sdcard\/Download\/\.wa2_sync_setup\/termux-bootstrap\.sh/,
  );

  // 验证确实安装了带 ABI 后缀的 com.termux.widget APK
  assert.ok(
    onlineCalls.some(
      (c) =>
        c[0] === "-s" &&
        c[1] === "TESTDEVICE0001" &&
        c[2] === "install" &&
        c.includes(widgetApkPath),
    ),
  );

  // 验证私钥直接从 config.sshKeyPath 推往手机中转目录，且未污染离线 bundleDir
  assert.ok(
    onlineCalls.some(
      (c) =>
        c[0] === "-s" &&
        c[1] === "TESTDEVICE0001" &&
        c[2] === "push" &&
        c[3] === config.sshKeyPath &&
        c[4] === "/sdcard/Download/.wa2_sync_setup/id_rsa",
    ),
  );
  assert.equal(
    walkFiles(bundleDir).some((f) => path.basename(f) === "id_rsa"),
    false,
  );

  // 2.5) 当 com.termux 缺失且无本地/下载 APK 时，严禁向手机公共存储推送私钥 id_rsa
  const noTermuxBundleDir = path.join(tempDir, "no-termux-bundle");
  const noTermuxCalls = [];
  const noTermuxRes = await deployToAndroid({
    workspaceRoot: WORKSPACE_ROOT,
    config,
    bundleDir: noTermuxBundleDir,
    execAdb: (args) => {
      noTermuxCalls.push(args);
      if (args[0] === "devices") {
        return {
          status: 0,
          stdout: "List of devices attached\nTESTDEVICE0001\tdevice\n",
          stderr: "",
        };
      }
      if (args[2] === "shell" && args[3] === "pm") {
        return { status: 1, stdout: "", stderr: "" };
      }
      return { status: 0, stdout: "", stderr: "" };
    },
  });
  assert.equal(noTermuxRes.ok, false);
  assert.equal(noTermuxRes.online, true);
  assert.equal(noTermuxRes.keyPushed, false);
  assert.deepEqual(noTermuxRes.pushedFiles, []);
  assert.equal(
    noTermuxCalls.some((c) => c[2] === "push"),
    false,
    "缺失 com.termux 且无法安装时绝不能向手机推送私钥或任何中转文件",
  );

  // 3) 推送中途失败时触发兜底清理手机中转目录
  const failCalls = [];
  await assert.rejects(
    () =>
      deployToAndroid({
        workspaceRoot: WORKSPACE_ROOT,
        config,
        bundleDir,
        execAdb: (args) => {
          failCalls.push(args);
          if (args[0] === "devices") {
            return {
              status: 0,
              stdout: "List of devices attached\nTESTDEVICE0001\tdevice\n",
              stderr: "",
            };
          }
          if (args[2] === "shell" && args[3] === "pm") {
            return { status: 0, stdout: "package:/data/app/ok/base.apk\n", stderr: "" };
          }
          if (args[2] === "push" && args[4]?.endsWith("/id_rsa")) {
            return { status: 1, stdout: "", stderr: "adb push failed" };
          }
          return { status: 0, stdout: "", stderr: "" };
        },
      }),
    /ADB 推送失败/,
  );
  const cleanupCallsAfterFail = failCalls.filter(
    (c) =>
      c[2] === "shell" &&
      c[3] === "rm" &&
      c[4] === "-rf" &&
      c[5] === "/sdcard/Download/.wa2_sync_setup",
  );
  assert.ok(
    cleanupCallsAfterFail.length >= 2,
    "推送中途失败必须再次调用 rm -rf 清理手机中转目录",
  );

  // 4) 多台在线设备未指定 --device 时拒绝盲选并提示参数；显式指定 --device 时精准选中目标设备
  await assert.rejects(
    () =>
      deployToAndroid({
        workspaceRoot: WORKSPACE_ROOT,
        config,
        bundleDir,
        execAdb: (args) => {
          if (args[0] === "devices") {
            return {
              status: 0,
              stdout: "List of devices attached\nDEVICE_A\tdevice\nDEVICE_B\tdevice\n",
              stderr: "",
            };
          }
          throw new Error(`多设备未指定时不应执行后续 adb 命令: ${args.join(" ")}`);
        },
      }),
    /检测到多台在线 ADB 设备.*--device <serial>/,
  );

  const selectedRes = await deployToAndroid({
    workspaceRoot: WORKSPACE_ROOT,
    config,
    bundleDir,
    device: "DEVICE_B",
    execAdb: (args) => {
      if (args[0] === "devices") {
        return {
          status: 0,
          stdout: "List of devices attached\nDEVICE_A\tdevice\nDEVICE_B\tdevice\n",
          stderr: "",
        };
      }
      if (args[2] === "shell" && args[3] === "pm") {
        return { status: 0, stdout: "package:/data/app/ok/base.apk\n", stderr: "" };
      }
      return { status: 0, stdout: "Success\n", stderr: "" };
    },
  });
  assert.equal(selectedRes.ok, true);
  assert.equal(selectedRes.device, "DEVICE_B");
});

test("cleanupAndroidStaging 与 verifyAndroidClean 按真实 adb shell 空格拼接语义执行并严防空输出假阳性", async (t) => {
  const tempDir = makeTempDir(t, "wa2-adb-sh-sim-");
  const fakeDownload = path.join(tempDir, "Download");
  const fakeStaging = path.join(fakeDownload, ".wa2_sync_setup");
  fs.mkdirSync(fakeStaging, { recursive: true });
  fs.writeFileSync(path.join(fakeStaging, "id_rsa"), "SECRET", "utf8");

  // 用本机真实 sh.exe 模拟 Android adb shell 空格拼接行为（args.slice(3).join(" ")）
  const runSimulatedAdbShell = (shellArgs) => {
    const joined = shellArgs.join(" ");
    const mappedCmd = joined
      .replaceAll("/sdcard/Download/.wa2_sync_setup", toMsysPath(fakeStaging))
      .replaceAll("/sdcard/Download", toMsysPath(fakeDownload));
    const res = spawnSync(SH_EXE, ["-c", mappedCmd], {
      encoding: "utf8",
      windowsHide: true,
    });
    return {
      status: res.status ?? 1,
      stdout: res.stdout ?? "",
      stderr: res.stderr ?? "",
    };
  };

  // 1) 未清理前：verifyAndroidClean 经真实 sh.exe 实跑应检出中转目录与私钥
  const preVerifyArgs = [];
  const preVerify = await verifyAndroidClean({
    device: "TESTDEVICE0001",
    execAdb: (args) => {
      if (args[0] === "devices") {
        return {
          status: 0,
          stdout: "List of devices attached\nTESTDEVICE0001\tdevice\n",
          stderr: "",
        };
      }
      preVerifyArgs.push(args);
      assert.notEqual(args[3], "sh", "不得再叠套多余的 sh -c");
      return runSimulatedAdbShell(args.slice(3));
    },
  });
  assert.equal(preVerify.ok, false);
  assert.equal(preVerify.clean, false);
  assert.ok(preVerify.findings.some((f) => f.startsWith("STAGING_EXISTS:")));
  assert.ok(preVerify.findings.some((f) => f.startsWith("KEY_FILE:")));

  // 2) cleanupAndroidStaging 经真实 sh.exe 实跑真正删除 fakeStaging 并验证不存在
  const cleanCalls = [];
  const cleanRes = await cleanupAndroidStaging({
    device: "TESTDEVICE0001",
    execAdb: (args) => {
      if (args[0] === "devices") {
        return {
          status: 0,
          stdout: "List of devices attached\nTESTDEVICE0001\tdevice\n",
          stderr: "",
        };
      }
      cleanCalls.push(args);
      assert.notEqual(args[3], "sh", "cleanupAndroidStaging 不得再叠套多余的 sh -c");
      return runSimulatedAdbShell(args.slice(3));
    },
  });
  assert.equal(cleanRes.ok, true);
  assert.equal(cleanRes.cleaned, true);
  assert.equal(fs.existsSync(fakeStaging), false);

  // 3) 清理后：verifyAndroidClean 经真实 sh.exe 实跑精确返回 CLEAN
  const postVerify = await verifyAndroidClean({
    device: "TESTDEVICE0001",
    execAdb: (args) => {
      if (args[0] === "devices") {
        return {
          status: 0,
          stdout: "List of devices attached\nTESTDEVICE0001\tdevice\n",
          stderr: "",
        };
      }
      return runSimulatedAdbShell(args.slice(3));
    },
  });
  assert.equal(postVerify.ok, true);
  assert.equal(postVerify.clean, true);
  assert.deepEqual(postVerify.findings, []);

  // 4) 空 stdout 与异常非哨兵输出一律判不干净，严防假阳性
  const emptyOutRes = await verifyAndroidClean({
    device: "TESTDEVICE0001",
    execAdb: (args) =>
      args[0] === "devices"
        ? { status: 0, stdout: "List of devices attached\nTESTDEVICE0001\tdevice\n", stderr: "" }
        : { status: 0, stdout: "", stderr: "" },
  });
  assert.equal(emptyOutRes.ok, false);
  assert.equal(emptyOutRes.clean, false);
  assert.deepEqual(emptyOutRes.findings, ["EMPTY_PROBE_OUTPUT"]);

  const badOutRes = await verifyAndroidClean({
    device: "TESTDEVICE0001",
    execAdb: (args) =>
      args[0] === "devices"
        ? { status: 0, stdout: "List of devices attached\nTESTDEVICE0001\tdevice\n", stderr: "" }
        : { status: 0, stdout: "sh: syntax error\n", stderr: "" },
  });
  assert.equal(badOutRes.ok, false);
  assert.equal(badOutRes.clean, false);
  assert.deepEqual(badOutRes.findings, ["sh: syntax error"]);

  // 5) 非法通配符/空格/反斜杠/路径穿越路径被 assertSafeStagingDir 严格拦截
  for (const badPath of [
    "/sdcard/Download/*",
    "/sdcard/Download/a b",
    "/sdcard/Download/a?b",
    "/sdcard/Download/[a]",
    "/sdcard/Download/../etc",
    "/data/local/tmp/.wa2",
  ]) {
    await assert.rejects(
      () => cleanupAndroidStaging({ stagingDir: badPath }),
      /非法的手机中转目录路径/,
    );
  }
});
