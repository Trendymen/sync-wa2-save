import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { GITEE_KNOWN_HOSTS_LINE } from "../src/config.mjs";
import { BASH_EXE, GIT_EXE } from "./helpers/git-tools.mjs";

const WORKSPACE_ROOT = path.resolve(import.meta.dirname, "..");

const MOBILE_SCRIPTS = [
  path.join(WORKSPACE_ROOT, "mobile", "wa2-sync-common.sh"),
  path.join(WORKSPACE_ROOT, "mobile", "termux-bootstrap.sh"),
  path.join(WORKSPACE_ROOT, "mobile", "shortcuts", "WA2-拉取存档.sh"),
  path.join(WORKSPACE_ROOT, "mobile", "shortcuts", "WA2-上传存档.sh"),
];

// 将 Windows 路径转换为 MSYS2 POSIX 路径，避免 Git Bash 下反斜杠转义问题
function toMsysPath(winPath) {
  const normalized = path.resolve(winPath).replace(/\\/g, "/");
  const driveMatch = /^([A-Za-z]):\/(.*)$/.exec(normalized);
  if (driveMatch) {
    return `/${driveMatch[1].toLowerCase()}/${driveMatch[2]}`;
  }
  return normalized;
}

// 创建临时测试目录并在测试结束自动清理
function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

// 计算文件 SHA-256
function sha256File(filePath) {
  return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

// 运行 Git Bash 命令，统一保留 stdout/stderr 与退出码
function runBash(args, options = {}) {
  const res = spawnSync(BASH_EXE, args, {
    encoding: "utf8",
    windowsHide: true,
    input: options.input,
    env: {
      ...process.env,
      LC_ALL: "C.UTF-8",
      ...options.env,
    },
    timeout: options.timeout ?? 30000,
  });
  if (res.error) {
    throw res.error;
  }
  return res;
}

// 运行本机 git 命令并断言成功
function runGit(args, cwd, input) {
  const res = spawnSync(GIT_EXE, args, {
    cwd,
    encoding: "utf8",
    windowsHide: true,
    input,
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
    },
  });
  if (res.error) {
    throw res.error;
  }
  if (res.status !== 0) {
    throw new Error(
      `git ${args.join(" ")} failed (${res.status}): ${res.stderr || res.stdout}`,
    );
  }
  return res.stdout.trim();
}

// 用真实 jq 解析 JSON 字符串，顺带验证本机 jq 可用
function parseWithRealJq(jsonText, expr) {
  const res = spawnSync("jq", ["-r", expr], {
    input: jsonText,
    encoding: "utf8",
    windowsHide: true,
  });
  if (res.error) {
    throw res.error;
  }
  assert.equal(res.status, 0, `jq 解析失败: ${res.stderr}`);
  return res.stdout.replace(/\r/g, "").trim();
}

// 创建带初始 main 分支内容的本地 bare 仓库，并可选附带 PC 端模拟克隆
function createBareRemoteWithSaves(baseDir, initialSaves, extraRepoFiles = {}) {
  const bareDir = path.join(baseDir, "remote.bare.git");
  const seedDir = path.join(baseDir, "seed-clone");
  fs.mkdirSync(bareDir, { recursive: true });
  fs.mkdirSync(seedDir, { recursive: true });

  runGit(["init", "--bare", "-b", "main", bareDir], baseDir);
  runGit(["init", "-b", "main"], seedDir);
  runGit(["config", "user.name", "TestUser"], seedDir);
  runGit(["config", "user.email", "test@example.com"], seedDir);
  runGit(["remote", "add", "origin", bareDir], seedDir);

  fs.writeFileSync(
    path.join(seedDir, ".gitattributes"),
    "*.sav binary -text -diff -merge\n",
    "utf8",
  );
  const savesDir = path.join(seedDir, "saves");
  fs.mkdirSync(savesDir, { recursive: true });

  const manifestFiles = {};
  for (const [name, content] of Object.entries(initialSaves)) {
    const filePath = path.join(savesDir, name);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, content);
    const stat = fs.statSync(filePath);
    manifestFiles[name] = {
      size: stat.size,
      sha256: sha256File(filePath),
      mtimeMs: Math.trunc(stat.mtimeMs),
    };
  }
  for (const [relPath, content] of Object.entries(extraRepoFiles)) {
    const filePath = path.join(seedDir, relPath);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, content);
  }

  fs.writeFileSync(
    path.join(seedDir, "manifest.json"),
    `${JSON.stringify(
      {
        schemaVersion: 1,
        updatedAt: "2026-12-28T01:00:00Z",
        sourceDevice: "pc",
        files: manifestFiles,
      },
      null,
      2,
    )}\n`,
    "utf8",
  );

  runGit(["add", "-A"], seedDir);
  runGit(["commit", "-m", "sync(pc): initial saves"], seedDir);
  runGit(["push", "-u", "origin", "main"], seedDir);

  return { bareDir, seedDir };
}

// 构造手机端测试环境（含空格存档路径、配置文件、隔离私有仓）
function setupMobileEnv(baseDir, bareDir, options = {}) {
  const homeDir = path.join(baseDir, "home");
  const backupRoot = path.join(baseDir, "WA2Drama");
  const saveDir = path.join(
    backupRoot,
    "save",
    "WHITE ALBUM2 Extended Edition",
  );
  const repoDir = path.join(homeDir, ".local", "share", "wa2-saves", "repo");
  const configDir = path.join(homeDir, ".config", "wa2-sync");
  const configFile = path.join(configDir, "config.env");
  const sshDir = path.join(homeDir, ".ssh");

  fs.mkdirSync(saveDir, { recursive: true });
  fs.mkdirSync(path.join(backupRoot, "logs"), { recursive: true });
  fs.mkdirSync(configDir, { recursive: true });
  fs.mkdirSync(sshDir, { recursive: true });
  fs.writeFileSync(path.join(backupRoot, "logs", "app.log"), "keep-log\n", "utf8");
  fs.writeFileSync(path.join(sshDir, "id_rsa"), "FAKE-KEY\n", "utf8");
  fs.writeFileSync(
    path.join(sshDir, "known_hosts"),
    `${GITEE_KNOWN_HOSTS_LINE}\n`,
    "utf8",
  );

  if (options.cloneRepo !== false) {
    fs.mkdirSync(path.dirname(repoDir), { recursive: true });
    runGit(["clone", "--branch", "main", "--single-branch", bareDir, repoDir], baseDir);
  }

  const configText = [
    `REMOTE_URL="${toMsysPath(bareDir)}"`,
    `BRANCH="main"`,
    `SAVE_DIR="${toMsysPath(saveDir)}"`,
    `BACKUP_ROOT="${toMsysPath(backupRoot)}"`,
    `SSH_KEY="${toMsysPath(path.join(sshDir, "id_rsa"))}"`,
    `KNOWN_HOSTS="${toMsysPath(path.join(sshDir, "known_hosts"))}"`,
    `GIT_AUTHOR_NAME="TestUser"`,
    `GIT_AUTHOR_EMAIL="test@example.com"`,
    `AUTO_LAUNCH_GAME="0"`,
    `KEEP_BACKUPS="${options.keepBackups ?? 10}"`,
    "",
  ].join("\n");
  fs.writeFileSync(configFile, configText, "utf8");

  return {
    homeDir,
    backupRoot,
    saveDir,
    repoDir,
    configFile,
    env: {
      HOME: toMsysPath(homeDir),
      WA2_CONFIG_FILE: toMsysPath(configFile),
      WA2_COMMON_LIB: toMsysPath(MOBILE_SCRIPTS[0]),
      WA2_REPO_DIR: toMsysPath(repoDir),
      WA2_NO_PAUSE: "1",
      WA2_GIT_SSH_DISABLE: "1",
      WA2_MTIME_GUARD_SEC: "0",
      WA2_STABILITY_INTERVAL_SEC: "0.05",
    },
  };
}

test("全部 4 个手机端脚本通过 bash -n 语法检查且严格为纯 LF 换行符", () => {
  for (const scriptPath of MOBILE_SCRIPTS) {
    assert.ok(fs.existsSync(scriptPath), `缺少脚本文件: ${scriptPath}`);
    const rawBytes = fs.readFileSync(scriptPath);
    assert.equal(
      rawBytes.includes(Buffer.from("\r\n")),
      false,
      `脚本不得包含 CRLF: ${scriptPath}`,
    );
    assert.equal(
      rawBytes.includes(0x0d),
      false,
      `脚本不得包含 CR 字符: ${scriptPath}`,
    );

    const check = runBash(["-n", toMsysPath(scriptPath)]);
    assert.equal(
      check.status,
      0,
      `bash -n 语法检查失败 (${scriptPath}): ${check.stderr}`,
    );
  }
});

test("termux-bootstrap.sh：首次正常初始化、第 1 步异常 trap 清私钥、断网续跑幂等", (t) => {
  const tempDir = makeTempDir(t, "wa2-bootstrap-");
  const { bareDir } = createBareRemoteWithSaves(tempDir, {
    "Sys.sav": Buffer.from("REMOTE-SYS-V1"),
  });

  // 构造桩 bin（模拟 pkg 与 ssh，记录全部传参用于断言校验）
  const stubBin = path.join(tempDir, "stub-bin");
  fs.mkdirSync(stubBin, { recursive: true });
  const pkgLog = path.join(tempDir, "pkg.log");
  const sshLog = path.join(tempDir, "ssh.log");
  const pkgFailFlag = path.join(tempDir, "pkg.fail");

  fs.writeFileSync(
    path.join(stubBin, "pkg"),
    [
      "#!/usr/bin/env bash",
      `echo "$@" >> "${toMsysPath(pkgLog)}"`,
      `if [ -f "${toMsysPath(pkgFailFlag)}" ]; then exit 1; fi`,
      "exit 0",
      "",
    ].join("\n"),
    "utf8",
  );
  fs.writeFileSync(
    path.join(stubBin, "ssh"),
    [
      "#!/usr/bin/env bash",
      `printf '%s\\n' "$*" >> "${toMsysPath(sshLog)}"`,
      "printf 'Hi \\033[36;01mTestUser(@TestUser)\\033[0m! You'\\''ve \\033[32msuccessfully\\033[0m authenticated, but GITEE.COM does not provide shell access.\\n'",
      "exit 0",
      "",
    ].join("\n"),
    "utf8",
  );

  // 辅助：准备中转目录（含私钥、known_hosts、脚本与 config.env.template）
  function populateStaging(stagingDir) {
    fs.mkdirSync(stagingDir, { recursive: true });
    fs.writeFileSync(path.join(stagingDir, "id_rsa"), "TEST-PRIVATE-KEY\n", "utf8");
    fs.writeFileSync(
      path.join(stagingDir, "known_hosts"),
      `${GITEE_KNOWN_HOSTS_LINE}\n`,
      "utf8",
    );
    for (const src of MOBILE_SCRIPTS) {
      fs.copyFileSync(src, path.join(stagingDir, path.basename(src)));
    }
    fs.writeFileSync(
      path.join(stagingDir, "config.env.template"),
      [
        `REMOTE_URL="${toMsysPath(bareDir)}"`,
        `BRANCH="main"`,
        `SAVE_DIR="${toMsysPath(path.join(tempDir, "unused-saves"))}"`,
        `BACKUP_ROOT="${toMsysPath(path.join(tempDir, "unused-backups"))}"`,
        `SSH_KEY="$HOME/.ssh/id_rsa"`,
        `KNOWN_HOSTS="$HOME/.ssh/known_hosts"`,
        `GIT_AUTHOR_NAME="TestUser"`,
        `GIT_AUTHOR_EMAIL="test@example.com"`,
        `AUTO_LAUNCH_GAME="0"`,
        `KEEP_BACKUPS="10"`,
        "",
      ].join("\n"),
      "utf8",
    );
  }

  // 通过在 bash 内前置 stubBin 到 PATH 头部，避免 Git Bash 启动包装器将 /usr/bin/ssh 抢先置于最前
  const runBootstrapWithStubs = (scriptPath, homeDir, stagingDir, extraEnv = {}) =>
    runBash(
      ["-c", 'export PATH="$1:$PATH"; exec bash "$2"', "_", toMsysPath(stubBin), toMsysPath(scriptPath)],
      {
        env: {
          HOME: toMsysPath(homeDir),
          WA2_SETUP_STAGING_DIR: toMsysPath(stagingDir),
          WA2_NO_PAUSE: "1",
          ...extraEnv,
        },
      },
    );

  // 场景 A：首次正常运行（不禁用 SSH 探测，真实断言 stubBin/ssh 收到严格参数）
  const homeA = path.join(tempDir, "home-a");
  const stagingA = path.join(tempDir, "staging-a");
  populateStaging(stagingA);

  const resA = runBootstrapWithStubs(path.join(stagingA, "termux-bootstrap.sh"), homeA, stagingA);
  assert.equal(resA.status, 0, `首次 bootstrap 失败: ${resA.stdout}\n${resA.stderr}`);
  assert.equal(fs.existsSync(stagingA), false, "第 1 步完成后必须立即删除中转目录");
  assert.equal(
    fs.readFileSync(path.join(homeA, ".ssh", "id_rsa"), "utf8"),
    "TEST-PRIVATE-KEY\n",
  );
  assert.equal(
    fs.readFileSync(path.join(homeA, ".ssh", "known_hosts"), "utf8"),
    `${GITEE_KNOWN_HOSTS_LINE}\n`,
  );
  assert.ok(fs.existsSync(path.join(homeA, ".local", "share", "wa2-saves", "repo", "saves", "Sys.sav")));
  assert.ok(fs.existsSync(path.join(homeA, ".shortcuts", "WA2-拉取存档.sh")));
  assert.ok(fs.existsSync(path.join(homeA, ".shortcuts", "WA2-上传存档.sh")));

  const sshLogA = fs.readFileSync(sshLog, "utf8");
  assert.match(sshLogA, /-i\s+\S*\/\.ssh\/id_rsa/);
  assert.match(sshLogA, /StrictHostKeyChecking=yes/);
  assert.match(sshLogA, /UserKnownHostsFile=/);

  // 场景 B：第 1 步复制脚本失败 -> trap 必须立即删除中转目录与其中私钥
  const homeB = path.join(tempDir, "home-b");
  const stagingB = path.join(tempDir, "staging-b");
  populateStaging(stagingB);
  // 删除中转目录中的某个必选脚本，使第 1 步复制脚本时失败触发 trap
  fs.unlinkSync(path.join(stagingB, "WA2-上传存档.sh"));

  const resB = runBootstrapWithStubs(path.join(stagingB, "termux-bootstrap.sh"), homeB, stagingB);
  assert.notEqual(resB.status, 0, "第 1 步复制脚本失败应退出非零");
  assert.equal(
    fs.existsSync(path.join(stagingB, "id_rsa")),
    false,
    "第 1 步异常时 trap 必须立即删除中转目录私钥",
  );
  assert.equal(
    fs.existsSync(stagingB),
    false,
    "第 1 步异常时 trap 必须清理整个中转目录",
  );

  // 场景 C：第 1 步成功清理中转目录后第 2 步 pkg 断网失败 -> 再次无中转目录重跑幂等续跑成功
  const homeC = path.join(tempDir, "home-c");
  const stagingC = path.join(tempDir, "staging-c");
  populateStaging(stagingC);
  fs.writeFileSync(pkgFailFlag, "1", "utf8");

  const resC1 = runBootstrapWithStubs(path.join(stagingC, "termux-bootstrap.sh"), homeC, stagingC);
  assert.notEqual(resC1.status, 0, "模拟 pkg 断网应退出非零");
  assert.equal(fs.existsSync(stagingC), false, "即便 pkg 失败，第 1 步也已删净中转目录");
  assert.ok(fs.existsSync(path.join(homeC, ".ssh", "id_rsa")));

  // 恢复网络，直接从私有 setup 目录重跑（中转目录已不存在，且真实执行 SSH 校验）
  fs.unlinkSync(pkgFailFlag);
  fs.writeFileSync(sshLog, "", "utf8");
  const setupScriptC = path.join(
    homeC,
    ".local",
    "share",
    "wa2-saves",
    "setup",
    "termux-bootstrap.sh",
  );
  const resC2 = runBootstrapWithStubs(setupScriptC, homeC, stagingC);
  assert.equal(resC2.status, 0, `断网续跑应幂等成功: ${resC2.stdout}\n${resC2.stderr}`);
  assert.ok(fs.existsSync(path.join(homeC, ".local", "share", "wa2-saves", "repo", "saves", "Sys.sav")));
  assert.ok(fs.existsSync(path.join(homeC, ".shortcuts", "WA2-拉取存档.sh")));
  const sshLogC = fs.readFileSync(sshLog, "utf8");
  assert.match(sshLogC, /-i\s+\S*\/\.ssh\/id_rsa/);
  assert.match(sshLogC, /StrictHostKeyChecking=yes/);
  assert.match(sshLogC, /UserKnownHostsFile=/);
});

test("WA2-拉取存档.sh：正常覆盖、保留本地 .ini/.dat、滚动保留 10 份且不动 save/logs", (t) => {
  const tempDir = makeTempDir(t, "wa2-pull-ok-");
  const { bareDir } = createBareRemoteWithSaves(tempDir, {
    "Sys.sav": Buffer.from("REMOTE-SYS-NEW"),
    "save_00.sav": Buffer.from("REMOTE-SAVE00-NEW"),
  });
  const mobile = setupMobileEnv(tempDir, bareDir, { keepBackups: 10 });

  // 写入手机原有存档与必须保留的本地配置文件
  fs.writeFileSync(path.join(mobile.saveDir, "Sys.sav"), "LOCAL-SYS-OLD");
  fs.writeFileSync(path.join(mobile.saveDir, "save_old.sav"), "LOCAL-OBSOLETE");
  const d3dPath = path.join(mobile.saveDir, "D3D.ini");
  const systemIniPath = path.join(mobile.saveDir, "SYSTEM.ini");
  const preloadPath = path.join(mobile.saveDir, "wa2-preload.dat");
  fs.writeFileSync(d3dPath, "[D3D]\nRenderer=Android\n");
  fs.writeFileSync(systemIniPath, "[SYSTEM]\nPhone=TestDevice\n");
  fs.writeFileSync(preloadPath, Buffer.from([1, 2, 3, 4, 5]));
  const d3dHash = sha256File(d3dPath);
  const systemIniHash = sha256File(systemIniPath);
  const preloadHash = sha256File(preloadPath);

  // 预置 11 个已有备份（含历史 12 位分钟格式 save_backup_20261227_0026）与无关目录
  const existingBackups = [
    "save_backup_20261227_0026",
    "save_backup_20261227_010000",
    "save_backup_20261227_020000",
    "save_backup_20261227_030000",
    "save_backup_20261227_040000",
    "save_backup_20261227_050000",
    "save_backup_20261227_060000",
    "save_backup_20261227_070000",
    "save_backup_20261227_080000",
    "save_backup_20261227_090000",
    "save_backup_20261227_100000",
  ];
  for (const name of existingBackups) {
    fs.mkdirSync(path.join(mobile.backupRoot, name), { recursive: true });
  }
  fs.mkdirSync(path.join(mobile.backupRoot, "custom_keep"), { recursive: true });

  const res = runBash([toMsysPath(MOBILE_SCRIPTS[2])], { env: mobile.env });
  assert.equal(res.status, 0, `拉取失败: ${res.stdout}\n${res.stderr}`);

  // 验证 *.sav 已精确同步（旧槽位已清理）
  assert.equal(fs.readFileSync(path.join(mobile.saveDir, "Sys.sav"), "utf8"), "REMOTE-SYS-NEW");
  assert.equal(fs.readFileSync(path.join(mobile.saveDir, "save_00.sav"), "utf8"), "REMOTE-SAVE00-NEW");
  assert.equal(fs.existsSync(path.join(mobile.saveDir, "save_old.sav")), false);

  // 验证本地配置哈希纹丝不动，且存档目录绝无 .git
  assert.equal(sha256File(d3dPath), d3dHash);
  assert.equal(sha256File(systemIniPath), systemIniHash);
  assert.equal(sha256File(preloadPath), preloadHash);
  assert.equal(fs.existsSync(path.join(mobile.saveDir, ".git")), false);

  // 验证滚动保留 10 份受管备份，最旧的两份（含历史分钟格式）被清理，save/logs/custom_keep 完好
  const entries = fs.readdirSync(mobile.backupRoot);
  const managed = entries.filter((n) => /^save_backup_\d{8}_\d{4}(\d{2})?$/.test(n));
  assert.equal(managed.length, 10, `应恰好保留 10 份备份，实际: ${managed.join(", ")}`);
  assert.equal(entries.includes("save_backup_20261227_0026"), false);
  assert.equal(entries.includes("save_backup_20261227_010000"), false);
  assert.ok(entries.includes("save"));
  assert.ok(entries.includes("logs"));
  assert.ok(entries.includes("custom_keep"));
  assert.equal(fs.readFileSync(path.join(mobile.backupRoot, "logs", "app.log"), "utf8"), "keep-log\n");
});

test("WA2-拉取存档.sh：远端含非法 D3D.ini 或空 saves/ 时前置拦截且不动本地存档", (t) => {
  // 1) 远端 saves/ 含 D3D.ini
  const dir1 = makeTempDir(t, "wa2-pull-bad-ini-");
  const { bareDir: bare1 } = createBareRemoteWithSaves(
    dir1,
    { "Sys.sav": Buffer.from("REMOTE-SYS") },
    { "saves/D3D.ini": "EVIL-PC-INI" },
  );
  const mobile1 = setupMobileEnv(dir1, bare1);
  fs.writeFileSync(path.join(mobile1.saveDir, "Sys.sav"), "LOCAL-SAFE-SYS");
  fs.writeFileSync(path.join(mobile1.saveDir, "D3D.ini"), "LOCAL-ANDROID-INI");

  const res1 = runBash([toMsysPath(MOBILE_SCRIPTS[2])], { env: mobile1.env });
  assert.notEqual(res1.status, 0, "远端含 D3D.ini 应前置拒绝");
  assert.notEqual(res1.status, 127, "脚本本身必须存在且可执行");
  assert.match(`${res1.stdout}\n${res1.stderr}`, /D3D\.ini|非法|白名单/);
  assert.equal(fs.readFileSync(path.join(mobile1.saveDir, "Sys.sav"), "utf8"), "LOCAL-SAFE-SYS");
  assert.equal(fs.readFileSync(path.join(mobile1.saveDir, "D3D.ini"), "utf8"), "LOCAL-ANDROID-INI");

  // 2) 远端 saves/ 为空
  const dir2 = makeTempDir(t, "wa2-pull-empty-");
  const { bareDir: bare2, seedDir: seed2 } = createBareRemoteWithSaves(dir2, {
    "Sys.sav": Buffer.from("TEMP"),
  });
  fs.unlinkSync(path.join(seed2, "saves", "Sys.sav"));
  runGit(["add", "-A"], seed2);
  runGit(["commit", "-m", "remove all saves"], seed2);
  runGit(["push", "origin", "main"], seed2);

  const mobile2 = setupMobileEnv(dir2, bare2);
  fs.writeFileSync(path.join(mobile2.saveDir, "Sys.sav"), "LOCAL-KEEP-ME");

  const res2 = runBash([toMsysPath(MOBILE_SCRIPTS[2])], { env: mobile2.env });
  assert.notEqual(res2.status, 0, "远端空 saves/ 应前置拒绝");
  assert.notEqual(res2.status, 127, "脚本本身必须存在且可执行");
  assert.match(`${res2.stdout}\n${res2.stderr}`, /为空|0 个|没有.*sav/i);
  assert.equal(fs.readFileSync(path.join(mobile2.saveDir, "Sys.sav"), "utf8"), "LOCAL-KEEP-ME");

  // 3) 远端 saves/ 含符号链接 (git mode 120000)
  const dir3 = makeTempDir(t, "wa2-pull-symlink-");
  const { bareDir: bare3, seedDir: seed3 } = createBareRemoteWithSaves(dir3, {
    "Sys.sav": Buffer.from("REMOTE-SYS"),
  });
  const blobHash = runGit(["hash-object", "-w", "--stdin"], seed3, "../D3D.ini");
  runGit(
    ["update-index", "--add", "--cacheinfo", `120000,${blobHash},saves/link.sav`],
    seed3,
  );
  runGit(["commit", "-m", "add symlink in saves"], seed3);
  runGit(["push", "origin", "main"], seed3);

  const mobile3 = setupMobileEnv(dir3, bare3);
  fs.writeFileSync(path.join(mobile3.saveDir, "Sys.sav"), "LOCAL-KEEP-SYMLINK");

  const res3 = runBash([toMsysPath(MOBILE_SCRIPTS[2])], { env: mobile3.env });
  assert.notEqual(res3.status, 0, "远端含软链应前置拒绝");
  assert.notEqual(res3.status, 127, "脚本本身必须存在且可执行");
  assert.match(`${res3.stdout}\n${res3.stderr}`, /软链|符号链接|普通文件|120000/);
  assert.equal(fs.readFileSync(path.join(mobile3.saveDir, "Sys.sav"), "utf8"), "LOCAL-KEEP-SYMLINK");
});

test("WA2-拉取存档.sh：覆写后 SHA-256 终验失配时回滚旧档、还原私有仓 HEAD 并保留本次备份", (t) => {
  const tempDir = makeTempDir(t, "wa2-pull-rollback-");
  const { bareDir, seedDir } = createBareRemoteWithSaves(tempDir, {
    "Sys.sav": Buffer.from("BASE-SYS-V1"),
  });
  const mobile = setupMobileEnv(tempDir, bareDir, { keepBackups: 1 });
  const prevRepoHead = runGit(["rev-parse", "HEAD"], mobile.repoDir);

  // PC 端推进新提交（含修改的 Sys.sav 与新增的 save_09.sav），使远端领先手机私有仓
  fs.writeFileSync(path.join(seedDir, "saves", "Sys.sav"), "REMOTE-SYS-V2");
  fs.writeFileSync(path.join(seedDir, "saves", "save_09.sav"), "REMOTE-ADDED-SLOT-09");
  runGit(["add", "-A"], seedDir);
  runGit(["commit", "-m", "sync(pc): advance remote with save_09"], seedDir);
  runGit(["push", "origin", "main"], seedDir);
  const remoteAheadHead = runGit(["rev-parse", "refs/heads/main"], bareDir);

  // 预置 2 份历史备份，验证失败回滚时跳过滚动清理、绝不删本次备份
  fs.mkdirSync(path.join(mobile.backupRoot, "save_backup_20261227_0026"), { recursive: true });
  fs.mkdirSync(path.join(mobile.backupRoot, "save_backup_20261227_010000"), { recursive: true });

  fs.writeFileSync(path.join(mobile.saveDir, "Sys.sav"), "LOCAL-ORIG-SYS");
  const d3dPath = path.join(mobile.saveDir, "D3D.ini");
  const preloadPath = path.join(mobile.saveDir, "wa2-preload.dat");
  fs.writeFileSync(d3dPath, "PHONE-D3D-KEEP");
  fs.writeFileSync(preloadPath, "PHONE-PRELOAD-KEEP");
  const d3dHash = sha256File(d3dPath);
  const preloadHash = sha256File(preloadPath);

  const res = runBash([toMsysPath(MOBILE_SCRIPTS[2])], {
    env: {
      ...mobile.env,
      // 在备份校验通过、覆盖写入完成后、第 6 步 SHA-256 终验前篡改目标 Sys.sav
      WA2_TEST_AFTER_COPY_HOOK: 'printf "CORRUPTED-BYTES" > "$SAVE_DIR/Sys.sav"',
    },
  });

  assert.notEqual(res.status, 0, "SHA-256 失配必须退出非零");
  assert.notEqual(res.status, 127, "脚本本身必须存在且可执行");
  assert.match(`${res.stdout}\n${res.stderr}`, /SHA-256|校验失败|回滚/);
  assert.equal(
    fs.readFileSync(path.join(mobile.saveDir, "Sys.sav"), "utf8"),
    "LOCAL-ORIG-SYS",
    "必须从本次备份还原原 Sys.sav",
  );
  assert.equal(
    fs.existsSync(path.join(mobile.saveDir, "save_09.sav")),
    false,
    "必须删除不在备份中的远端新增 save_09.sav",
  );
  assert.equal(sha256File(d3dPath), d3dHash);
  assert.equal(sha256File(preloadPath), preloadHash);

  // 关键断言：私有仓 HEAD 必须已还原为拉取前提交，且紧接着点上传默认 [N] 会被远端领先冲突拦截
  assert.equal(
    runGit(["rev-parse", "HEAD"], mobile.repoDir),
    prevRepoHead,
    "拉取失败回滚后必须同步还原私有仓 HEAD",
  );
  const pushAfterRollback = runBash([toMsysPath(MOBILE_SCRIPTS[3])], {
    env: mobile.env,
    input: "n\n",
  });
  assert.notEqual(pushAfterRollback.status, 0, "回滚后上传应命中远端领先冲突拦截");
  assert.equal(
    runGit(["rev-parse", "refs/heads/main"], bareDir),
    remoteAheadHead,
    "绝不能把回滚旧档静默覆盖到远端",
  );

  // 本次新创建的备份必须保留，且未执行滚动清理（原 2 份 + 本次 1 份 = 3 份）
  const managed = fs
    .readdirSync(mobile.backupRoot)
    .filter((n) => /^save_backup_\d{8}_\d{4}(\d{2})?$/.test(n));
  assert.equal(managed.length, 3, `回滚后应保留本次备份且不触发滚动清理，实际: ${managed.join(", ")}`);
});

test("WA2-上传存档.sh：空目录熔断、稳定性校验拦截、正常上传与 jq manifest 验证", (t) => {
  const tempDir = makeTempDir(t, "wa2-push-basic-");
  const { bareDir } = createBareRemoteWithSaves(tempDir, {
    "Sys.sav": Buffer.from("INITIAL-SYS"),
  });
  const mobile = setupMobileEnv(tempDir, bareDir);

  const initialRemoteHead = runGit(["rev-parse", "refs/heads/main"], bareDir);

  // 1) 空目录熔断（仅有 D3D.ini，0 个 *.sav）
  fs.writeFileSync(path.join(mobile.saveDir, "D3D.ini"), "PHONE-D3D");
  fs.writeFileSync(path.join(mobile.saveDir, "SYSTEM.ini"), "PHONE-SYSTEM");
  fs.writeFileSync(path.join(mobile.saveDir, "wa2-preload.dat"), "PHONE-PRELOAD");

  const emptyRes = runBash([toMsysPath(MOBILE_SCRIPTS[3])], { env: mobile.env });
  assert.notEqual(emptyRes.status, 0, "0 个 .sav 必须触发空目录熔断");
  assert.notEqual(emptyRes.status, 127);
  assert.match(`${emptyRes.stdout}\n${emptyRes.stderr}`, /0 个|空目录|熔断|未找到/);
  assert.equal(runGit(["rev-parse", "refs/heads/main"], bareDir), initialRemoteHead);

  // 2) 稳定性校验拦截：在双次快照间持续篡改 Sys.sav 超过重试次数
  fs.writeFileSync(path.join(mobile.saveDir, "Sys.sav"), "MUTATING-0");
  const unstableRes = runBash([toMsysPath(MOBILE_SCRIPTS[3])], {
    env: {
      ...mobile.env,
      WA2_STABILITY_MAX_RETRIES: "3",
      WA2_TEST_STABILITY_HOOK: 'printf "X" >> "$SAVE_DIR/Sys.sav"',
    },
  });
  assert.notEqual(unstableRes.status, 0, "持续变动超过重试次数必须拒绝提交");
  assert.notEqual(unstableRes.status, 127);
  assert.match(`${unstableRes.stdout}\n${unstableRes.stderr}`, /不稳定|仍在写入|变动/);
  assert.equal(runGit(["rev-parse", "refs/heads/main"], bareDir), initialRemoteHead);

  // 3) 正常上传：清理私有仓遗留杂项、仅提交白名单 *.sav，且仓内不留 .tmp 临时文件
  fs.writeFileSync(path.join(mobile.repoDir, "stray-leftover.tmp"), "DO-NOT-COMMIT");
  fs.writeFileSync(path.join(mobile.saveDir, "Sys.sav"), "ANDROID-SYS-V2");
  fs.writeFileSync(path.join(mobile.saveDir, "save_Q.sav"), "ANDROID-QUICK-SAVE");
  fs.mkdirSync(path.join(mobile.saveDir, "nested"), { recursive: true });
  fs.writeFileSync(path.join(mobile.saveDir, "nested", "ignore.sav"), "NESTED-IGNORE");

  const okRes = runBash([toMsysPath(MOBILE_SCRIPTS[3])], { env: mobile.env });
  assert.equal(okRes.status, 0, `正常上传失败: ${okRes.stdout}\n${okRes.stderr}`);

  const newRemoteHead = runGit(["rev-parse", "refs/heads/main"], bareDir);
  assert.notEqual(newRemoteHead, initialRemoteHead);

  const remoteFiles = runGit(["ls-tree", "-r", "--name-only", "refs/heads/main"], bareDir)
    .split(/\r?\n/)
    .filter(Boolean)
    .sort();
  assert.deepEqual(remoteFiles, [
    ".gitattributes",
    "manifest.json",
    "saves/Sys.sav",
    "saves/save_Q.sav",
  ]);
  assert.equal(
    fs.readdirSync(mobile.repoDir).some((n) => n.endsWith(".tmp")),
    false,
    "私有仓内不得遗留任何 .tmp 临时文件",
  );

  // 4) 本地已有未推送提交且工作区与存档一致时，必须继续推送而非误报无需上传
  fs.writeFileSync(path.join(mobile.saveDir, "Sys.sav"), "ANDROID-UNPUSHED-V3");
  fs.writeFileSync(path.join(mobile.repoDir, "saves", "Sys.sav"), "ANDROID-UNPUSHED-V3");
  runGit(["add", "saves/Sys.sav"], mobile.repoDir);
  runGit(["commit", "-m", "sync(android): unpushed local commit"], mobile.repoDir);
  const unpushedLocalHead = runGit(["rev-parse", "HEAD"], mobile.repoDir);
  assert.notEqual(unpushedLocalHead, runGit(["rev-parse", "refs/heads/main"], bareDir));

  const resumePushRes = runBash([toMsysPath(MOBILE_SCRIPTS[3])], { env: mobile.env });
  assert.equal(resumePushRes.status, 0, `续推未推送提交失败: ${resumePushRes.stdout}\n${resumePushRes.stderr}`);
  assert.equal(
    runGit(["rev-parse", "refs/heads/main"], bareDir),
    unpushedLocalHead,
    "已有未推送本地领先提交时必须推送到远端",
  );

  const manifestRaw = runGit(["show", "refs/heads/main:manifest.json"], bareDir);
  assert.equal(parseWithRealJq(manifestRaw, ".schemaVersion"), "1");
  assert.equal(parseWithRealJq(manifestRaw, ".sourceDevice"), "android");
  assert.equal(
    parseWithRealJq(manifestRaw, '.files["save_Q.sav"].sha256'),
    sha256File(path.join(mobile.saveDir, "save_Q.sav")),
  );
  assert.equal(parseWithRealJq(manifestRaw, '.files["D3D.ini"] // "ABSENT"'), "ABSENT");
});

test("WA2-上传存档.sh：远端领先默认 [N] 拒推、输入 y 非强推前向提交、推失败重置回 PREV_HEAD", (t) => {
  const tempDir = makeTempDir(t, "wa2-push-conflict-");
  const { bareDir, seedDir } = createBareRemoteWithSaves(tempDir, {
    "Sys.sav": Buffer.from("BASE-SYS"),
  });
  const mobile = setupMobileEnv(tempDir, bareDir);

  // PC 端（seedDir）先推一个新提交使远端领先手机私有仓
  fs.writeFileSync(path.join(seedDir, "saves", "Sys.sav"), "PC-AHEAD-SYS");
  runGit(["add", "-A"], seedDir);
  runGit(["commit", "-m", "sync(pc): pc ahead"], seedDir);
  runGit(["push", "origin", "main"], seedDir);
  const pcAheadHead = runGit(["rev-parse", "refs/heads/main"], bareDir);

  // 手机端本地改动
  fs.writeFileSync(path.join(mobile.saveDir, "Sys.sav"), "ANDROID-CONFLICT-SYS");

  // 1) 输入 n 与直接空回车（默认 [N]）均拒推，远端保持不变
  const denyRes = runBash([toMsysPath(MOBILE_SCRIPTS[3])], {
    env: mobile.env,
    input: "n\n",
  });
  assert.notEqual(denyRes.status, 0, "远端领先输入 n 应取消推送并退出非零");
  assert.notEqual(denyRes.status, 127);
  assert.match(`${denyRes.stdout}\n${denyRes.stderr}`, /取消|拒绝|远端/);
  assert.equal(runGit(["rev-parse", "refs/heads/main"], bareDir), pcAheadHead);

  const defaultEnterRes = runBash([toMsysPath(MOBILE_SCRIPTS[3])], {
    env: mobile.env,
    input: "\n",
  });
  assert.notEqual(defaultEnterRes.status, 0, "远端领先直接回车默认 [N] 应取消推送");
  assert.equal(runGit(["rev-parse", "refs/heads/main"], bareDir), pcAheadHead);

  // 2) 输入 y：以非强推前向提交保留历史（pcAheadHead 必须是新 HEAD 的祖先）
  const acceptRes = runBash([toMsysPath(MOBILE_SCRIPTS[3])], {
    env: mobile.env,
    input: "y\n",
  });
  assert.equal(acceptRes.status, 0, `输入 y 解决冲突推送失败: ${acceptRes.stdout}\n${acceptRes.stderr}`);
  const mergedHead = runGit(["rev-parse", "refs/heads/main"], bareDir);
  assert.notEqual(mergedHead, pcAheadHead);
  // 验证没有强推：pcAheadHead 仍是 mergedHead 的祖先
  const ancestorCheck = spawnSync(
    GIT_EXE,
    ["merge-base", "--is-ancestor", pcAheadHead, mergedHead],
    { cwd: bareDir, windowsHide: true },
  );
  assert.equal(ancestorCheck.status, 0, "必须为非强推前向提交，保留原远端历史");

  // 3) 推送失败时重置私有仓回 PREV_HEAD 干净基线
  const prevHead = runGit(["rev-parse", "HEAD"], mobile.repoDir);
  const hookPath = path.join(bareDir, "hooks", "pre-receive");
  fs.writeFileSync(hookPath, "#!/bin/sh\necho 'simulated push failure' >&2\nexit 1\n", {
    encoding: "utf8",
    mode: 0o755,
  });

  fs.writeFileSync(path.join(mobile.saveDir, "Sys.sav"), "ANDROID-WILL-FAIL-PUSH");
  const failPushRes = runBash([toMsysPath(MOBILE_SCRIPTS[3])], { env: mobile.env });
  assert.notEqual(failPushRes.status, 0, "模拟推送失败应退出非零");
  assert.equal(
    runGit(["rev-parse", "HEAD"], mobile.repoDir),
    prevHead,
    "推送失败后必须 reset --hard 回到 PREV_HEAD",
  );
  assert.equal(
    runGit(["status", "--porcelain"], mobile.repoDir),
    "",
    "推送失败后私有仓工作区必须恢复干净",
  );
});

test("WA2-上传存档.sh：镜像复制失败时不吞错、回退私有仓回 orig_head 且不向远端推送残缺快照", (t) => {
  const tempDir = makeTempDir(t, "wa2-push-mirror-fail-");
  const { bareDir, seedDir } = createBareRemoteWithSaves(tempDir, {
    "Sys.sav": Buffer.from("BASE-SYS"),
  });
  const mobile = setupMobileEnv(tempDir, bareDir);
  const origHead = runGit(["rev-parse", "HEAD"], mobile.repoDir);

  // 让远端领先一步，再于冲突确认 y 后触发镜像 cp 失败，同时验证 orig_head 完整回退
  fs.writeFileSync(path.join(seedDir, "saves", "Sys.sav"), "PC-REMOTE-AHEAD");
  runGit(["add", "-A"], seedDir);
  runGit(["commit", "-m", "sync(pc): ahead before mirror failure"], seedDir);
  runGit(["push", "origin", "main"], seedDir);
  const remoteHeadBefore = runGit(["rev-parse", "refs/heads/main"], bareDir);

  fs.writeFileSync(path.join(mobile.saveDir, "Sys.sav"), "ANDROID-SYS-PARTIAL");
  fs.writeFileSync(path.join(mobile.saveDir, "save_Q.sav"), "ANDROID-Q-WILL-FAIL-CP");

  // 构造桩 cp：复制 save_Q.sav 时返回非零模拟 I/O 失败
  const stubBin = path.join(tempDir, "stub-cp-bin");
  fs.mkdirSync(stubBin, { recursive: true });
  fs.writeFileSync(
    path.join(stubBin, "cp"),
    [
      "#!/usr/bin/env bash",
      'for arg in "$@"; do',
      '  case "$arg" in',
      '    *save_Q.sav)',
      '      echo "simulated cp failure on save_Q.sav" >&2',
      "      exit 1",
      "      ;;",
      "  esac",
      "done",
      'exec /usr/bin/cp "$@"',
      "",
    ].join("\n"),
    "utf8",
  );

  const failRes = runBash(
    [
      "-c",
      'export PATH="$1:$PATH"; exec bash "$2"',
      "_",
      toMsysPath(stubBin),
      toMsysPath(MOBILE_SCRIPTS[3]),
    ],
    {
      env: mobile.env,
      input: "y\n",
    },
  );

  assert.notEqual(failRes.status, 0, "镜像 cp 失败必须退出非零，不得吞错");
  assert.notEqual(failRes.status, 127);
  assert.match(`${failRes.stdout}\n${failRes.stderr}`, /镜像复制存档失败|simulated cp failure/);
  assert.equal(
    runGit(["rev-parse", "HEAD"], mobile.repoDir),
    origHead,
    "镜像失败后私有仓 HEAD 必须还原回 orig_head",
  );
  assert.equal(
    runGit(["status", "--porcelain"], mobile.repoDir),
    "",
    "镜像失败后私有仓工作区必须恢复干净",
  );
  assert.equal(
    runGit(["rev-parse", "refs/heads/main"], bareDir),
    remoteHeadBefore,
    "镜像失败时绝不能向远端推送残缺快照",
  );
});
