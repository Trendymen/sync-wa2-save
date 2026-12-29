# 《白色相簿2》跨端存档同步实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在本地工作区（`sync-wa2-save`）落地一套基于 Gitee 私有仓库、PC 端 NSSM+Node.js Windows 服务自动推送与手动安全拉回、以及手机端 Termux+Termux:Widget 一键拉取/上传的《白色相簿2》跨端存档同步系统。

**Architecture:** PC 端采用纯 Node.js ESM（零第三方运行时依赖）按职责拆分为配置日志、过滤稳定校验、滚动备份回滚、跨进程锁、Git/SSH 客户端、同步状态机与监听守护进程，以独立镜像目录 `.runtime/save-repo` 隔离 `.git`，由 NSSM 托管为 `LocalSystem` 延迟自启服务；手机端通过同签名 F-Droid 官方构建版 Termux 与 Termux:Widget 执行隔离私有仓的拉取/上传脚本，并配本机 ADB 辅助部署与离线准备工具。

**Tech Stack:** Node.js `v22.x` ESM（内置 `node:fs`、`node:crypto`、`node:child_process`、`node:test`）、Git `2.50+` + MSYS2 OpenSSH、PowerShell + NSSM、Android Termux Bash + `git` / `openssh` / `coreutils` / `jq` + ADB。

**Spec:** `docs/superpowers/specs/2026-12-28-wa2-save-sync-design.md`

## Global Constraints

- 运行环境：Node.js `>= 22.0.0`（`"type": "module"`），**零第三方运行时 npm 依赖**，测试统一使用 `node --test`。
- 严格白名单：仅同步源目录第一层普通文件（`dirent.isFile()` / `find -maxdepth 1 -type f`）中匹配 `/^[^\\/:*?"<>|]+\.sav$/i` 的文件；绝不同步或修改 `D3D.ini`、`SYSTEM.ini`、`wa2-preload.dat`、子目录或符号链接。
- 目录隔离：绝不在 PC 存档目录（`C:\Users\<YourUser>\Documents\Leaf\WHITE ALBUM2 Extended Edition`）或手机 `/sdcard/Documents/WA2Drama/save/WHITE ALBUM2 Extended Edition` 内创建 `.git`、探测文件或残留临时文件。
- 安全与无强推：严禁 `git push --force`；私钥 `id_rsa` 绝不进入任何 Git 仓库，不在手机 `/sdcard/` 公共目录滞留，也不复制到离线持久化目录；日志绝不输出私钥内容或敏感凭据；`GIT_SSH_COMMAND` 路径统一转正斜杠并做 POSIX 单引号转义，固定 `known_hosts`（Gitee ED25519 指纹 `gitee.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIEKxHSJ7084RmkJ4YdEi5tngynE8aZe2uEoVVsB/OvYN`）且 `StrictHostKeyChecking=yes`。
- 覆盖前滚动备份与回滚：双端覆盖 `*.sav` 前均须先创建并校验备份，复制或 SHA-256 校验失败自动从本次备份回滚；仅在校验通过后执行滚动清理，默认保留最新 **10 份**（`keepBackups: 10` / `KEEP_BACKUPS="10"`），PC 正则 `^\d{8}_\d{4}(\d{2})?$`、手机正则 `^save_backup_\d{8}_\d{4}(\d{2})?$`（兼容历史 `YYYYMMDD_HHMM` 分钟目录，去掉下划线后将 12 位数字补齐 `00` 为 14 位数字再倒序比较，绝不碰无关目录）。
- Git 仓库基线：工作区仓库与镜像仓均须显式 `git init -b main`（避免受全局 `init.defaultBranch` 如 `master` 影响）；归档仓包含 `.gitattributes`（`*.sav binary -text -diff -merge`）、`manifest.json`（`schemaVersion: 1`、`sourceDevice: "pc" | "android"`）与 `saves/*.sav`。
- Windows 服务与跨账户互斥：NSSM 服务名 `WA2SaveSync`，显示名 `WA2 Save Sync Service (Gitee)`，`LocalSystem` 延迟自启，`AppStopMethodSkip 0` + `AppStopMethodConsole 15000`；`watcher.mjs` 同时监听 `SIGINT` 与 `SIGTERM`；`lock.mjs` 对 `process.kill(pid, 0)` 抛 `EPERM` 必判存活禁止回收；仅当 `state.json` 中晚于本次启动时间的 `sshCheck.errorCode === "SSH_KEY_ACCESS_DENIED"` 时才为服务单独通过 `WA2_SYNC_SSH_KEY_PATH` 注入受限 ACL 私钥副本。
- 手机端权限、同源签名与续跑：Termux 与 Termux:Widget 必须统一来自 **F-Droid 官方构建源（`f-droid.org`）** 以保证 `sharedUserId` 签名一致；Android 17 / vivo OriginOS 下 `termux-setup-storage` + `MANAGE_EXTERNAL_STORAGE` 及「显示在其他应用上层 / 后台弹出界面」均为桌面快捷图标运行必选权限；`termux-bootstrap.sh` 第 1 步幂等（先移私钥并立删中转目录，断网重跑若私钥已在 `~/.ssh/id_rsa` 则直接跳过第 1 步续跑）。
- 文档与注释规范：简体中文注释遵循 `shuorenhua` 约束，短句说明职责，无模板腔。

## Review Focus

1. **跨账户锁 `EPERM` 误回收与引擎层让步/等待联动**：普通用户执行 `pull` 探测 `LocalSystem` 服务持有的 `sync.lock` 时 `process.kill(pid, 0)` 抛出 `EPERM`，必须判定进程存活、按 `lockWaitTimeoutMs` 等待后返回 `LOCK_BUSY`；后台服务（`fromWatcher: true`）遇锁直接零等待让步返回 `lock_busy`，绝不能删除活锁（固定于 Task 2 `test/lock.test.mjs` 与 Task 4 `test/sync-engine.test.mjs`）。
2. **冲突后 30 秒巡检风暴与解冲突清抑制**：进入 `conflict_remote_ahead` 且本地快照未变时，30 秒兜底巡检调用 `engine.push({ fromWatcher: true })` 必须返回 `conflict_suppressed` 并跳过 `git fetch` / `ls-remote`；但一旦用户再次修改本地 `.sav` 或执行 `pull` / `push --accept-local`，必须立刻清除抑制并重新交互（固定于 Task 4 `test/sync-engine.test.mjs` 与 Task 5 `test/watcher.test.mjs`）。
3. **Unborn HEAD 与非空仓并发拒推回滚，及网络超时保留提交**：空仓首次推送与常规非空仓推送若在 `push` 瞬间遇对端抢先提交返回 non-fast-forward，必须分别按 unborn 回退或 `reset --hard prevHead` 恢复干净基线并重新 `fetch` 记冲突；若遇网络超时则不得回滚本地提交，必须保留待重推（固定于 Task 4 `test/sync-engine.test.mjs`）。
4. **拉取复制/校验中途失败自动回滚且不误删备份**：PC `pull` 与手机 `WA2-拉取存档.sh` 在备份校验通过、文件覆写完成后若目标 SHA-256 失配（含远端新增 `.sav` 场景），必须将本次备份完整恢复回存档目录、清除不在备份中的新增 `.sav`、保持本地 `.ini`/`.dat` 不动且跳过滚动清理（固定于 Task 4 `test/sync-engine.test.mjs` 与 Task 6 `test/mobile-scripts.test.mjs`）。
5. **备份滚动清理混入历史分钟目录与无关同级目录**：`pcBackupRoot`（默认 `.runtime/backups`）含 `20261227_0237` 与无关目录、`WA2Drama` 含 `save_backup_20261227_0026` 及同级 `save`/`logs` 时，超过 10 份只能按归一化 14 位数字时间删除最旧受管备份，绝不碰 `save`/`logs` 或自定义目录（固定于 Task 2 `test/backup.test.mjs` 与 Task 6 `test/mobile-scripts.test.mjs`）。

---

## File Structure Overview

- `.gitignore`, `package.json`, `config.example.json`: 仓库忽略边界、工程元信息与配置模板。
- `src/config.mjs`, `src/logger.mjs`: 配置合并/校验、`WA2_SYNC_SSH_KEY_PATH` 覆盖与轮转脱敏日志。
- `src/save-filter.mjs`, `src/stability.mjs`, `src/backup.mjs`, `src/lock.mjs`: 顶层 `*.sav` 白名单与哈希快照、双次稳定性与空目录熔断、覆盖前滚动备份/失败回滚、跨进程锁。
- `src/git-client.mjs`, `src/process-check.mjs`: Git/SSH 隔离封装（绝对路径、正斜杠转义、错误分类、`.git/index.lock` 检查）与游戏进程检测。
- `src/sync-engine.mjs`: `init`、`verify`、`status`、`push`、`pull` 核心状态机与 `state.json` 原子读写契约。
- `src/watcher.mjs`, `src/cli.mjs`: `fs.watch` 防抖、30 秒巡检、退避重试、`SIGINT`/`SIGTERM` 优雅停机与命令行入口。
- `scripts/install-service.ps1`, `scripts/uninstall-service.ps1`, `scripts/service-status.ps1`, `scripts/setup-android.mjs`: Windows NSSM 服务生命周期与 ADB 辅助/离线打包脚本。
- `mobile/wa2-sync-common.sh`, `mobile/termux-bootstrap.sh`, `mobile/shortcuts/WA2-拉取存档.sh`, `mobile/shortcuts/WA2-上传存档.sh`: 手机端 Termux 公共库、幂等初始化与两个桌面快捷脚本。
- `test/*.test.mjs`: `node:test` 单元、本地 bare repo 集成及 Git Bash + 真实 `jq` 手机脚本测试。

---

### Task 1: 仓库初始化、工程配置与结构化脱敏日志

**Files:**
- Create: `.gitignore`
- Create: `package.json`
- Create: `config.example.json`
- Create: `src/config.mjs`
- Create: `src/logger.mjs`
- Test: `test/config-logger.test.mjs`

**Interfaces:**
- Consumes: 无（基础层）
- Produces:
  - `src/config.mjs`:
    - `GITEE_KNOWN_HOSTS_LINE: string`
    - `DEFAULT_CONFIG: Readonly<Record<string, unknown>>`
    - `inferGitRoot(gitExePath: string, options?: { platform?: string, realpathSync?: typeof fs.realpathSync }): string`
    - `detectSystemGitPaths(options?: { platform?: string, spawnSyncFn?: typeof spawnSync, existsSync?: typeof fs.existsSync, realpathSync?: typeof fs.realpathSync }): { gitExe: string, sshExe: string }`
    - `createDefaultConfig(workspaceRoot?: string): Record<string, unknown>`
    - `loadConfig(options?: { configPath?: string, env?: Record<string, string | undefined>, workspaceRoot?: string }): Record<string, unknown>`
    - `validateConfig(config: Record<string, unknown>): Record<string, unknown>`
  - `src/logger.mjs`:
    - `sanitizeLogText(input: string): string`
    - `createLogger(options: { logFile?: string, maxBytes?: number, consoleStream?: Writable }): { info(event, data?), warn(event, data?), error(event, data?) }`

- [ ] **Step 1: 初始化 Git 仓库与基础工程文件（`.gitignore`、`package.json`、`config.example.json`）**
  - 若工作区 `.git` 尚未初始化，先执行 `git init -b main`（确保主分支为 `main`）。
  - 创建 `.gitignore`，明确忽略 `.runtime/`、`.superpowers/`、`node_modules/`、`*.log`、`*.sav`、`*.exe`。
  - 创建 `package.json`：`"name": "sync-wa2-save"`、`"type": "module"`、`"engines": { "node": ">=22.0.0" }`、无 `dependencies`，定义脚本 `test`（`node --test test/*.test.mjs`）、`init`、`verify`、`status`、`pull`、`push`、`watch`（分别指向 `node src/cli.mjs <cmd>`）。
  - 创建 `config.example.json`，按 Spec 第 4.3 节字段与默认值逐字写出（含 `keepBackups: 10`、`lockWaitTimeoutMs: 15000`、`lockStaleTimeoutMs: 120000`、`gameProcesses: ["WA2.exe", "WA2_JP.exe"]`）。

- [ ] **Step 2: 编写 `test/config-logger.test.mjs` 失败测试**
  - 测试用例覆盖：
    1. `loadConfig` 从临时 JSON 读取配置并补齐缺失默认值（断言 `keepBackups === 10`、`debounceMs === 4000`、`branch === "main"`）；
    2. `WA2_SYNC_SSH_KEY_PATH` 环境变量覆盖 `sshKeyPath` 且不修改磁盘配置文件；
    3. `validateConfig` 拒绝非法参数（`keepBackups < 1`、`debounceMs < 0`、`remoteUrl` 为空、`gameProcesses` 非非空字符串数组）；
    4. `sanitizeLogText` 自动屏蔽 `BEGIN ... PRIVATE KEY` 块与 `gho_`/`token=` 类敏感片段；
    5. `createLogger` 写入 JSONL 日志并在超过 `maxBytes` 时轮转到 `.1` 备份文件。

- [ ] **Step 3: 运行测试确认失败**
  - Run: `node --test test/config-logger.test.mjs`
  - Expected: FAIL（`ERR_MODULE_NOT_FOUND` 指向 `src/config.mjs` / `src/logger.mjs`）。

- [ ] **Step 4: 实现 `src/config.mjs` 与 `src/logger.mjs`**
  - `src/config.mjs` 导出上述 7 个符号，固定 `GITEE_KNOWN_HOSTS_LINE = "gitee.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIEKxHSJ7084RmkJ4YdEi5tngynE8aZe2uEoVVsB/OvYN"`；仅在 `env.WA2_SYNC_SSH_KEY_PATH` 非空时覆盖生效的 `sshKeyPath`；`detectSystemGitPaths` 自动探测本机 Git 与 OpenSSH 路径（支持非标准安装与跨平台回退）。
  - `src/logger.mjs` 同步追加写入带 ISO 时间戳的 JSONL 行，写入前对所有字符串值递归运行 `sanitizeLogText`；当目标文件体积达到 `maxBytes`（默认 `5 * 1024 * 1024`）时将原文件重命名为 `${logFile}.1` 并新建主日志。

- [ ] **Step 5: 运行测试确认通过并提交**
  - Run: `node --test test/config-logger.test.mjs`
  - Expected: PASS，所有断言通过且无多余 stderr 输出。
  - Commit: `git add .gitignore package.json config.example.json src/config.mjs src/logger.mjs test/config-logger.test.mjs && git commit -m "feat: add repo ignore rules, config loader, and rotating sanitized logger"`

---

### Task 2: 存档白名单过滤、稳定性校验、滚动备份回滚与跨进程锁

**Files:**
- Create: `src/save-filter.mjs`
- Create: `src/stability.mjs`
- Create: `src/backup.mjs`
- Create: `src/lock.mjs`
- Test: `test/save-filter.test.mjs`
- Test: `test/stability.test.mjs`
- Test: `test/backup.test.mjs`
- Test: `test/lock.test.mjs`

**Interfaces:**
- Consumes: 无（仅 Node 标准库）
- Produces:
  - `src/save-filter.mjs`:
    - `SAVE_FILE_REGEX: RegExp`（`/^[^\\/:*?"<>|]+\.sav$/i`）
    - `isValidSaveFileName(name: string): boolean`
    - `listSaveFiles(dir: string): string[]`
    - `hashFileSha256(filePath: string): string`
    - `snapshotSaveDir(dir: string): { exists: boolean, count: number, files: Record<string, { size: number, sha256: string, mtimeMs: number }>, snapshotHash: string }`
  - `src/stability.mjs`:
    - `readStableSnapshot(dir: string, options?: { stabilityChecks?: number, stabilityIntervalMs?: number, stabilityMaxRetries?: number, sleep?: (ms: number) => Promise<void> }): Promise<{ ok: boolean, reason: "ok" | "empty_source_guard" | "unstable_after_retries" | "read_error", snapshot: ReturnType<typeof snapshotSaveDir> | null, attempts: number, error?: Error }>`
  - `src/backup.mjs`:
    - `PC_BACKUP_DIR_REGEX: RegExp`（`/^\d{8}_\d{4}(\d{2})?$/`）
    - `MOBILE_BACKUP_DIR_REGEX: RegExp`（`/^save_backup_\d{8}_\d{4}(\d{2})?$/`）
    - `formatBackupTimestamp(date?: Date): string`（本地时间 `YYYYMMDD_HHMMSS`）
    - `createSaveBackup(saveDir: string, backupRoot: string, options?: { now?: Date, prefix?: string }): { backupDir: string | null, files: Record<string, { size: number, sha256: string }> }`
    - `restoreFromBackup(backupDir: string | null, saveDir: string): { restored: string[], removed: string[] }`
    - `pruneOldBackups(backupRoot: string, options?: { keepBackups?: number, pattern?: RegExp }): { kept: string[], deleted: string[] }`
  - `src/lock.mjs`:
    - `LockBusyError extends Error`（`code = "LOCK_BUSY"`）
    - `defaultPidProbe(pid: number, killFn?: typeof process.kill): "alive" | "dead"`
    - `acquireLock(lockFile: string, options?: { command?: string, lockWaitTimeoutMs?: number, lockStaleTimeoutMs?: number, pollIntervalMs?: number, pidProbe?: (pid: number) => "alive" | "dead" }): Promise<{ lockFile: string, release: () => void }>`
    - `withLock<T>(lockFile: string, options: Parameters<typeof acquireLock>[1], fn: () => Promise<T>): Promise<T>`

- [ ] **Step 1: 编写 4 个模块的失败测试**
  - `test/save-filter.test.mjs`:
    - 仅匹配顶层 `Sys.sav`、`save_00.sav`、`SAVE_Q.SAV`；
    - 严格排除 `D3D.ini`、`SYSTEM.ini`、`wa2-preload.dat`、`save_00.sav.tmp`、子目录内的 `nested.sav`、符号链接（若当前权限不允许创建 symlink 则跳过符号链接子断言，同时测 `isValidSaveFileName("../a.sav")`、`isValidSaveFileName("a/b.sav")` 返回 `false`）；
    - `snapshotSaveDir` 对相同内容给出确定性 `snapshotHash`，修改任意字节即改变 `snapshotHash`。
  - `test/stability.test.mjs`:
    - 文件静止时 `stabilityChecks=2` 一次通过；
    - 模拟写入抖动（在注入 `sleep` 钩子期间修改 `.sav` 字节）时触发重试，稳定后通过；
    - 持续变动超过 `stabilityMaxRetries` 返回 `{ ok: false, reason: "unstable_after_retries" }`；
    - 0 个 `.sav` 或目录不存在返回 `{ ok: false, reason: "empty_source_guard" }`。
  - `test/backup.test.mjs`（含 Review Focus #5）:
    - `createSaveBackup` 仅备份 `*.sav` 并验证目标 SHA-256，不复制 `D3D.ini`/`SYSTEM.ini`/`wa2-preload.dat`；同秒连续调用两次自动递增至下一秒生成不同目录，且目录名均匹配 `PC_BACKUP_DIR_REGEX`；
    - `restoreFromBackup` 将被破坏的 `.sav` 还原、删除不在备份中的新 `.sav`，且保持原目录中 `D3D.ini`、`SYSTEM.ini`、`wa2-preload.dat` 内容与哈希完全不变；
    - `pruneOldBackups` 在目录中混入 `20261227_0237`（历史分钟目录）、11 个新 `YYYYMMDD_HHMMSS` 目录以及无关目录 `manual_keep`、`logs` 时，`keepBackups=10` 删除最旧的 2 个受管目录（含 `20261227_0237`）并保留最新 10 份及全部无关目录；同时测试 `MOBILE_BACKUP_DIR_REGEX` 兼容 `save_backup_20261227_0026` 且绝不碰 `save`、`logs`。
  - `test/lock.test.mjs`（含 Review Focus #1）:
    - `wx` 互斥阻止并发获取；
    - 持有者 PID 探测返回 `"dead"`（`ESRCH`）时立即回收陈旧锁并获取成功；
    - 验证 `defaultPidProbe(4, fakeKillThrowingEperm)` 返回 `"alive"`；验证当 `pidProbe` 返回 `"alive"` 时 `acquireLock` **绝不回收锁**，等待 `lockWaitTimeoutMs` 后抛出 `LockBusyError`（`err.code === "LOCK_BUSY"`），且传 `lockWaitTimeoutMs: 0` 时立即抛 `LockBusyError`；
    - 损坏/空锁文件仅在 `mtime` 超过 `lockStaleTimeoutMs` 时才回收。

- [ ] **Step 2: 运行测试确认失败**
  - Run: `node --test test/save-filter.test.mjs test/stability.test.mjs test/backup.test.mjs test/lock.test.mjs`
  - Expected: FAIL（模块不存在）。

- [ ] **Step 3: 实现 `save-filter.mjs`、`stability.mjs`、`backup.mjs`、`lock.mjs`**
  - `save-filter.mjs`: 使用 `fs.readdirSync(dir, { withFileTypes: true })` 筛选 `dirent.isFile() && !dirent.isSymbolicLink() && isValidSaveFileName(dirent.name)`；`snapshotHash` 由按文件名排序后的 `"name:size:sha256\n"` 做 SHA-256 计算。
  - `stability.mjs`: 捕获 `EBUSY`/`EACCES`/`ENOENT` 作为瞬态重试条件（达到 `stabilityMaxRetries` 返回 `read_error` 或 `unstable_after_retries`）；要求连续 `stabilityChecks` 次快照的文件列表、大小、mtimeMs 与 SHA-256 全部一致。
  - `backup.mjs`: 同秒备份目录已存在时将时间戳递增 1 秒直至无重名，确保始终满足 `^\d{8}_\d{4}(\d{2})?$`（手机带前缀满足 `^save_backup_\d{8}_\d{4}(\d{2})?$`）；`pruneOldBackups` 提取日期时间段、去掉下划线得到纯数字，将 12 位数字（`YYYYMMDDHHMM`）末尾补齐 `00` 为 14 位数字后再按数值/字典序倒序比较。
  - `lock.mjs`: `defaultPidProbe(pid, killFn = process.kill)` 调用 `killFn(pid, 0)`，无异常或 `err.code === "EPERM"` 均返回 `"alive"`，仅 `err.code === "ESRCH"` 返回 `"dead"`；`release()` 仅在锁文件仍属于当前锁实例 `token` 时删除，避免误删他人新建锁。

- [ ] **Step 4: 运行测试确认通过并提交**
  - Run: `node --test test/save-filter.test.mjs test/stability.test.mjs test/backup.test.mjs test/lock.test.mjs`
  - Expected: PASS，所有测试通过。
  - Commit: `git add src/save-filter.mjs src/stability.mjs src/backup.mjs src/lock.mjs test/save-filter.test.mjs test/stability.test.mjs test/backup.test.mjs test/lock.test.mjs && git commit -m "feat: add save filter, stability check, rolling backup, and cross-account lock"`

---

### Task 3: Git/SSH 隔离客户端与游戏进程检测

**Files:**
- Create: `src/git-client.mjs`
- Create: `src/process-check.mjs`
- Test: `test/git-client.test.mjs`
- Test: `test/process-check.test.mjs`

**Interfaces:**
- Consumes: `src/config.mjs`（`GITEE_KNOWN_HOSTS_LINE`）
- Produces:
  - `src/git-client.mjs`:
    - `normalizePosixPath(filePath: string): string`
    - `shellQuotePosix(value: string): string`
    - `buildGitSshCommand(options: { sshExe: string, sshKeyPath: string, knownHostsPath: string, connectTimeoutSec?: number }): string`
    - `classifySshResult(status: number | null, stdout: string, stderr: string): { ok: boolean, errorCode: "OK" | "SSH_KEY_ACCESS_DENIED" | "SSH_HOST_KEY_FAILED" | "SSH_AUTH_FAILED" | "NETWORK_ERROR", message: string }`
    - `classifyGitRemoteError(stderr: string): "NON_FAST_FORWARD" | "AUTH_ERROR" | "REPO_NOT_FOUND" | "NETWORK_ERROR" | "UNKNOWN"`
    - `createGitClient(config: Record<string, unknown>, deps?: { spawn?: typeof spawnSync, isGitProcessRunning?: () => boolean }): GitClient`
      - 方法：`testSsh()`、`initRepo()`、`ensureRemoteAndIdentity()`、`checkAndHealIndexLock(staleTimeoutMs)`（返回 `{ status: "ok" | "healed" | "git_index_lock_busy", lockPath?: string }`）、`lsRemoteHeads()`（返回 `{ status: "empty" | "main_exists" | "unexpected_branch" | "error", branches, mainSha, errorType?, stderr? }`）、`fetchMain()`、`getHeadSha()`、`getRemoteMainSha()`、`isAncestor(ancestorRef, descendantRef)`、`readRefFile(ref, relPath)`、`listRefTree(ref, dirPath)`、`statusPorcelain()`、`addAll()`、`commit(message)`、`pushMain({ setUpstream })`、`resetHardAndClean(ref)`、`checkoutForceMainFromOrigin()`、`resetUnbornMain()`、`gcAuto()`
  - `src/process-check.mjs`:
    - `parseTasklistCsv(csvText: string): string[]`
    - `findRunningGameProcesses(gameProcesses: string[], deps?: { runTasklist?: () => string }): string[]`

- [ ] **Step 1: 编写 `test/git-client.test.mjs` 与 `test/process-check.test.mjs` 失败测试**
  - `test/git-client.test.mjs`:
    - `buildGitSshCommand` 将含空格与单引号的反斜杠 Windows 路径转为正斜杠并严格 POSIX 单引号转义，固定含 `-o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=yes -o ConnectTimeout=15`；
    - `classifySshResult` 区分 Gitee 成功输出（exit 0 + `successfully authenticated` → `OK`）、`Load key ... Permission denied` / `UNPROTECTED PRIVATE KEY FILE`（→ `SSH_KEY_ACCESS_DENIED`）、`Host key verification failed`（→ `SSH_HOST_KEY_FAILED`）、`Permission denied (publickey)`（→ `SSH_AUTH_FAILED`）、`Connection timed out` / `Could not resolve hostname`（→ `NETWORK_ERROR`）；
    - `classifyGitRemoteError` 区分 `[rejected] ... non-fast-forward` / `fetch first`（→ `NON_FAST_FORWARD`）、`404 not found`（→ `REPO_NOT_FOUND`）、`Permission denied`（→ `AUTH_ERROR`）、`Connection timed out`（→ `NETWORK_ERROR`）；
    - 使用真实临时目录 + 本地 bare repo 测试 `initRepo()` 强制创建 `main` 分支（即使环境变量模拟全局默认 `master`）、`lsRemoteHeads()` 返回 `empty` / `main_exists` / `unexpected_branch`（当远端只有 `master` 时）、`resetUnbornMain()` 完整清除首提交回到 unborn 状态、`checkAndHealIndexLock()` 在无 `git.exe` 且超期时自动清理 `.git/index.lock` 返回 `healed`，有 `git.exe` 或未超期时拒绝清理并返回 `git_index_lock_busy`。
  - `test/process-check.test.mjs`:
    - `parseTasklistCsv` 解析标准 Windows `tasklist /FO CSV /NH` 输出及“INFO: No tasks...”空提示；
    - `findRunningGameProcesses` 大小写不敏感匹配 `WA2.exe` / `WA2_JP.exe`，不误匹配 `WA2.exe.bak` 或 `myWA2.exe`。

- [ ] **Step 2: 运行测试确认失败**
  - Run: `node --test test/git-client.test.mjs test/process-check.test.mjs`
  - Expected: FAIL（模块不存在）。

- [ ] **Step 3: 实现 `src/git-client.mjs` 与 `src/process-check.mjs`**
  - `src/git-client.mjs`: 每次调用 `gitExe` 均附带 `-c safe.directory=<normalizePosixPath(repoDir)>`、`-c user.name=<gitAuthorName>`、`-c user.email=<gitAuthorEmail>`，并在 `remoteUrl` 为 `git@...` 或 `ssh://...` 时注入 `GIT_SSH_COMMAND`（本地文件 URL 测试免 SSH 依赖）。
  - `resetUnbornMain()` 执行 `git update-ref -d refs/heads/main`、`git rm -rf --cached --ignore-unmatch .` 并清除 `repoDir` 内除 `.git` 外全部文件与目录。
  - `gcAuto()` 非阻塞或静默容错执行 `git gc --auto`（失败仅记日志不破坏已成功的推送状态）。
  - `src/process-check.mjs`: 调用 `tasklist /FO CSV /NH` 解析第一列镜像名并去重返回命中列表。

- [ ] **Step 4: 运行测试确认通过并提交**
  - Run: `node --test test/git-client.test.mjs test/process-check.test.mjs`
  - Expected: PASS。
  - Commit: `git add src/git-client.mjs src/process-check.mjs test/git-client.test.mjs test/process-check.test.mjs && git commit -m "feat: add isolated git/ssh client and game process detector"`

---

### Task 4: 核心同步状态机（`sync-engine.mjs`）

**Files:**
- Create: `src/sync-engine.mjs`
- Test: `test/sync-engine.test.mjs`

**Interfaces:**
- Consumes: `src/config.mjs`, `src/logger.mjs`, `src/save-filter.mjs`, `src/stability.mjs`, `src/backup.mjs`, `src/lock.mjs`, `src/git-client.mjs`, `src/process-check.mjs`
- Produces:
  - `src/sync-engine.mjs`:
    - `GITATTRIBUTES_CONTENT: string`（`"*.sav binary -text -diff -merge\n"`）
    - `state.json` 跨语言契约（供 CLI 与 `install-service.ps1` / `service-status.ps1` 读取）：
      ```json
      {
        "schemaVersion": 1,
        "status": "idle | synced | local_ahead | remote_ahead | conflict_remote_ahead | empty_source_guard | unexpected_remote_branch | auth_error | network_retry | git_index_lock_busy | error",
        "updatedAt": "<ISO UTC>",
        "lastCommitSha": "<sha | null>",
        "lastMessage": "<string>",
        "conflictSuppression": { "localSnapshotHash": "<sha256>", "remoteHeadSha": "<sha>" } | null,
        "remoteSummary": { "remoteHeadSha": "<sha>", "sourceDevice": "pc | android | unknown", "updatedAt": "<ISO | null>", "files": ["..."] } | null,
        "sshCheck": { "ok": true, "errorCode": "OK", "message": "...", "checkedAt": "<ISO UTC>", "pid": 1234, "keyPath": "..." } | null
      }
      ```
    - `readState(stateFile: string): Record<string, unknown>`
    - `writeStateAtomic(stateFile: string, patch: Record<string, unknown>): Record<string, unknown>`
    - `createSyncEngine(config: Record<string, unknown>, deps?: { logger?, git?, processCheck?, stability?, backup?, lock? }): SyncEngine`
      - `init(options?: { force?: boolean, configPath?: string }): Promise<{ ok: boolean, repoDir: string, configPath: string, configWritten: boolean, knownHostsPath: string }>`
      - `verify(options?: { sshOnly?: boolean }): Promise<{ ok: boolean, sshCheck: { ok: boolean, errorCode: string, message: string, checkedAt: string, pid: number, keyPath: string }, remoteCheck: object | null, checks: object }>`（**每次调用均原子持久化最新 `sshCheck` 到 `state.json`**）
      - `status(options?: { remote?: boolean }): Promise<{ status: "idle" | "synced" | "empty_remote" | "local_ahead" | "remote_ahead" | "conflict_remote_ahead" | "unexpected_remote_branch" | "auth_error" | "network_retry" | "lock_busy" | "git_index_lock_busy", hasLocalDiff: boolean, localHasUnpushed: boolean, localChanges: { added: string[], modified: string[], removed: string[] }, state: object, remoteSummary: object | null }>`
      - `push(options?: { acceptLocal?: boolean, fromWatcher?: boolean }): Promise<{ outcome: "synced" | "idle" | "empty_source_guard" | "remote_ahead" | "conflict_remote_ahead" | "conflict_suppressed" | "unexpected_remote_branch" | "auth_error" | "network_retry" | "unstable" | "lock_busy" | "git_index_lock_busy", commitSha?: string, message: string, remoteSummary?: object }>`
      - `pull(options?: { ignoreRunning?: boolean }): Promise<{ outcome: "synced" | "blocked_game_running" | "invalid_remote" | "rolled_back" | "lock_busy" | "git_index_lock_busy" | "error", backupDir?: string | null, files?: string[], commitSha?: string, message: string }>`

- [ ] **Step 1: 编写 `test/sync-engine.test.mjs` 失败测试（含 Review Focus #1、#2、#3、#4）**
  - 使用本地 `git init --bare` 仓库 + 独立“手机模拟克隆”仓库，覆盖全部关键场景：
    1. `init({ configPath, force })`：创建目录、`known_hosts`（内容等于 `GITEE_KNOWN_HOSTS_LINE`）、`configPath` 指向的配置文件（不传 `force` 时保留已有配置，传 `force: true` 时覆写）与 `main` 分支镜像仓；
    2. `verify({ sshOnly })`：验证 `sshOnly: true` 写入带 `checkedAt`/`pid`/`keyPath`/`errorCode` 的 `sshCheck` 到 `state.json`；验证完整 `verify()` 同步返回 `remoteCheck`（`empty` / `main_exists` / `unexpected_branch`）；
    3. 首次空仓 `push` 生成 `.gitattributes`、`manifest.json`（`sourceDevice: "pc"`）与 `saves/*.sav`，**严格验证远端不含 `D3D.ini`、`SYSTEM.ini`、`wa2-preload.dat`**，且游戏存档目录无 `.git`，且调用 `gcAuto()`；
    4. 幂等性与槽位删除/熔断：再次 `push` 返回 `idle` 且不增加新提交；删除一个非唯一槽位 `save_00.sav` 后从 `saves/` 移除；全部 `.sav` 消失时触发 `empty_source_guard` 拒绝提交；
    5. `remote_ahead` 与 `conflict_remote_ahead` + 防 30 秒巡检风暴（Review Focus #2）：另一端推送新进度后，`status({ remote: true })` 返回 `status: "remote_ahead"`、`hasLocalDiff: false` 与手机 `manifest.json` 摘要；本地再改 `save_Q.sav` 时 `push({ fromWatcher: true })` 返回 `conflict_remote_ahead` 且**不修改远端提交**；再次以相同本地快照执行 `push({ fromWatcher: true })` 返回 `conflict_suppressed` 且**断言未调用 `fetchMain` / `lsRemoteHeads`**；本地再改文件后重新触发远端检查；
    6. Unborn HEAD 与常规非空仓并发拒推回滚 + 网络超时保留提交（Review Focus #3）：
       - 空仓首推在 `pushMain` 钩子模拟对端抢先提交触发 `NON_FAST_FORWARD`，验证引擎回退 unborn 状态并重新 `fetchMain` 转 `conflict_remote_ahead`；
       - 常规非空仓推送在 `pushMain` 钩子模拟对端抢先提交触发 `NON_FAST_FORWARD`，验证引擎 `resetHardAndClean(prevHead)` 回到推前 `prevHead` 并重新 `fetchMain` 转 `conflict_remote_ahead`；
       - `pushMain` 遇 `NETWORK_ERROR` 时**不回滚本地提交**，转 `network_retry`；
    7. 异常远端、认证错误、跨进程锁与活跃 `.git/index.lock`（Review Focus #1）：
       - 远端仅含 `master` 分支时返回 `unexpected_remote_branch`；
       - `lsRemoteHeads` 遇 `AUTH_ERROR` 时返回 `auth_error`（绝不误判为空仓）；
       - 锁被占用时，`push({ fromWatcher: true })` 以 `lockWaitTimeoutMs: 0` 立即让步返回 `lock_busy`，交互式 `pull` 超时返回 `lock_busy`；
       - `checkAndHealIndexLock` 返回 `git_index_lock_busy` 时，`push` 与 `pull` 均安全中止并返回 `git_index_lock_busy`；
    8. `push({ acceptLocal: true })`：在 `conflict_remote_ahead` 后以非强推前向提交推上 `main`，验证远端 `git log` 中手机提交仍是祖先且 `conflictSuppression` 已清除；
    9. `pull` 完整闭环（Review Focus #4）：游戏进程运行时返回 `blocked_game_running`；停止进程或传 `ignoreRunning` 后拉取成功，验证备份创建 + SHA-256 一致 + PC 本地 `.ini`/`.dat` 哈希不变 + 超出 `keepBackups: 10` 自动清理最旧受管备份；注入“备份校验通过、写入远端新 `.sav` 后篡改目标文件触发 SHA-256 失配”故障，验证 `pull` 自动从本次备份完整恢复旧 `*.sav`、删除不在备份中的新增 `.sav`、不动 `.ini`/`.dat`、不删本次备份并返回 `rolled_back`；注入远端非法路径（如 `saves/D3D.ini` 或空 `saves/`）被前置拒绝返回 `invalid_remote`。

- [ ] **Step 2: 运行测试确认失败**
  - Run: `node --test test/sync-engine.test.mjs`
  - Expected: FAIL（`src/sync-engine.mjs` 不存在）。

- [ ] **Step 3: 实现 `src/sync-engine.mjs`**
  - `writeStateAtomic` 采用同目录临时文件写入后 `fs.renameSync` 原子替换，默认保留未修改字段（如既有 `sshCheck`）；
  - `push` 在 `fromWatcher: true` 时传 `lockWaitTimeoutMs: 0` 遇锁立即让步返回 `{ outcome: "lock_busy" }`；交互式 `push`/`pull`/`status({ remote: true })` 使用 `config.lockWaitTimeoutMs` 等待，超时捕获 `LockBusyError` 返回 `lock_busy`；
  - 所有写操作获锁后先调 `git.checkAndHealIndexLock(config.lockStaleTimeoutMs)`，返回 `git_index_lock_busy` 时更新 `state.json` 并立即返回；
  - 推送成功后清除 `conflictSuppression`、更新 `state.json` 为 `synced`，并容错调用 `git.gcAuto()`；
  - `pull` 写盘前经 `git.listRefTree("origin/main", "saves")` 校验所有条目均为合法顶层 `*.sav` 且至少 1 个，备份校验通过后再执行 `git.checkoutForceMainFromOrigin()`、复制与移除过期 `*.sav`、逐文件 SHA-256 校验，任一异常立即调用 `restoreFromBackup` 并返回 `rolled_back`，仅全部校验通过后调用 `pruneOldBackups`。

- [ ] **Step 4: 运行测试确认通过并提交**
  - Run: `node --test test/sync-engine.test.mjs`
  - Expected: PASS。
  - Commit: `git add src/sync-engine.mjs test/sync-engine.test.mjs && git commit -m "feat: implement sync engine state machine with conflict protection and rollback"`

---

### Task 5: 后台文件监听守护进程与 CLI 入口

**Files:**
- Create: `src/watcher.mjs`
- Create: `src/cli.mjs`
- Test: `test/watcher.test.mjs`
- Test: `test/cli.test.mjs`

**Interfaces:**
- Consumes: `src/config.mjs`, `src/logger.mjs`, `src/save-filter.mjs`, `src/sync-engine.mjs`
- Produces:
  - `src/watcher.mjs`:
    - `createWatcher(config: Record<string, unknown>, deps?: { engine?, logger?, watchFn?, timers?, registerSignals? }): { start(): Promise<void>, stop(signal?: string): Promise<void>, triggerNow(reason?: string): void }`
  - `src/cli.mjs`:
    - `parseCliArgs(argv: string[]): { command: string, configPath?: string, force: boolean, sshOnly: boolean, remote: boolean, acceptLocal: boolean, ignoreRunning: boolean, json: boolean }`
    - `isMainModule(metaUrl: string, argv1?: string, platform?: string): boolean`
    - `runCli(argv: string[], deps?: { stdout?, stderr?, env? }): Promise<number>`

- [ ] **Step 1: 编写 `test/watcher.test.mjs` 与 `test/cli.test.mjs` 失败测试**
  - `test/watcher.test.mjs`（含 Review Focus #2 的 watcher 联动验证）:
    - 启动时先执行 `engine.verify({ sshOnly: true })`（落盘 `sshCheck`），再调用 `engine.status({ remote: true })`：若返回 `hasLocalDiff || localHasUnpushed` 则触发一次 `engine.push({ fromWatcher: true })`，若仅 `remote_ahead` 则保持状态不推送；
    - 仅当 `fs.watch` 事件文件匹配 `*.sav`（或 `filename == null`）时触发防抖，连续触发 `D3D.ini`、`SYSTEM.ini`、`wa2-preload.dat` **零次触发同步**；
    - 防抖窗口内连续 5 次 `.sav` 写入合并为 1 次 `engine.push({ fromWatcher: true })`；
    - 单飞串行化：同步进行中再来事件，等当前结束补跑恰好 1 次；
    - `engine.push` 返回 `network_retry` 时按指数退避调度重试（`networkRetryBaseMs` 翻倍至 `networkRetryMaxMs`），成功后清零退避；
    - 30 秒兜底巡检直接调用 `engine.push({ fromWatcher: true })`，当其返回 `idle` 或 `conflict_suppressed` 时不触发网络退避重试；
    - 收到 `stop("SIGINT")` 或 `stop("SIGTERM")` 时停止新防抖、等待在途 `push` 完成再解析 Promise，干净关闭 `fs.watch` 与所有定时器。
  - `test/cli.test.mjs`:
    - `parseCliArgs` 正确解析 6 个子命令及 `--config`、`--force`、`--ssh-only`、`--remote`、`--accept-local`、`--ignore-running`、`--json`；未知子命令返回退出码 `2` 并打印用法；
    - `isMainModule` 单元测试验证 Windows 盘符大小写差异（`file:///C:/path/to/sync-wa2-save/src/cli.mjs` 对比 `c:\path\to\sync-wa2-save\src\cli.mjs`）返回 `true`，`argv1` 为空时返回 `false`；
    - 通过本地临时目录 + bare repo 端到端运行 `runCli(["init", "--config", ...])`、`runCli(["push", "--config", ..., "--json"])`、`runCli(["status", "--config", ..., "--json"])`、`runCli(["pull", "--config", ..., "--ignore-running", "--json"])`，并补充一次真实子进程调用 `node src/cli.mjs status --config <tmp> --json` 验证入口判定与退出码。

- [ ] **Step 2: 运行测试确认失败**
  - Run: `node --test test/watcher.test.mjs test/cli.test.mjs`
  - Expected: FAIL（模块不存在）。

- [ ] **Step 3: 实现 `src/watcher.mjs` 与 `src/cli.mjs`**
  - `src/watcher.mjs`: 对 `fs.watch` 异常提供定时重挂（例如存档目录短暂不可用后恢复），在 `start()` 中注册 `SIGINT` 与 `SIGTERM` 处理器（可通过 `deps.registerSignals` 注入避免污染测试进程信号表），调用 `stop()` 后退出。
  - `src/cli.mjs`: `init` 遇 `--force` 或目标配置文件不存在时调用 `detectSystemGitPaths()` 自动填充本机 `gitExe` 与 `sshExe`；`isMainModule` 先判空 `argv1`，再用 `path.resolve(fileURLToPath(metaUrl))` 与 `path.resolve(argv1)` 在 `platform === "win32"` 时忽略大小写比较；仅 `isMainModule(import.meta.url, process.argv[1])` 为 `true` 时自动执行 `runCli(process.argv.slice(2))` 并设置 `process.exitCode`。

- [ ] **Step 4: 运行测试确认通过并提交**
  - Run: `node --test test/watcher.test.mjs test/cli.test.mjs`
  - Expected: PASS。
  - Commit: `git add src/watcher.mjs src/cli.mjs test/watcher.test.mjs test/cli.test.mjs && git commit -m "feat: add debounced save watcher daemon and CLI entrypoint"`

---

### Task 6: Windows NSSM 服务脚本、手机端 Termux 脚本与 ADB 辅助部署

**Files:**
- Create: `scripts/install-service.ps1`
- Create: `scripts/uninstall-service.ps1`
- Create: `scripts/service-status.ps1`
- Create: `scripts/setup-android.mjs`
- Create: `mobile/wa2-sync-common.sh`
- Create: `mobile/termux-bootstrap.sh`
- Create: `mobile/shortcuts/WA2-拉取存档.sh`
- Create: `mobile/shortcuts/WA2-上传存档.sh`
- Test: `test/mobile-scripts.test.mjs`
- Test: `test/setup-android.test.mjs`

**Interfaces:**
- Consumes: `src/config.mjs`（`GITEE_KNOWN_HOSTS_LINE`、`loadConfig`）、`src/cli.mjs`（服务入口 `watch --config ...`）、`state.json` 的 `sshCheck` 契约（来自 Task 4）
- Produces:
  - `scripts/install-service.ps1`: 参数 `-WorkspaceRoot`、`-ConfigPath`、`-ServiceName "WA2SaveSync"`、`-DisplayName "WA2 Save Sync Service (Gitee)"`、`-Elevate`、`-SkipStartCheck`；完成 NSSM 检查/安装、`node.exe` 真实路径与 `SYSTEM` ACL 检查、NSSM 全套参数注册（`DisplayName`、`SERVICE_DELAYED_AUTO_START`、`AppStopMethodSkip 0`、`AppStopMethodConsole 15000`、`AppStopMethodWindow 0`、`AppStopMethodThreads 0`、`AppExit Default Restart`、`AppRestartDelay 5000`、5 MB 轮转日志）；启动前记录 UTC 时间戳 `$startUtc`，启动后轮询 `state.json` 最多 15 秒等待 `sshCheck.checkedAt > $startUtc`，**仅当该次新结果的 `sshCheck.errorCode -eq "SSH_KEY_ACCESS_DENIED"` 时**复制私钥至 `.runtime\ssh\id_rsa`（`icacls` 禁用继承且仅授 `SYSTEM:(R)` 与 `Administrators:(F)`）并通过 NSSM `AppEnvironmentExtra` 注入 `WA2_SYNC_SSH_KEY_PATH`（不改 `.runtime\config.json`），记录新的 `$restartUtc` 重启服务并复验 `checkedAt > $restartUtc` 且 `sshCheck.ok -eq $true`。
  - `scripts/uninstall-service.ps1`: 参数 `-ServiceName "WA2SaveSync"`、`-WorkspaceRoot`、`-Elevate`、`-Purge`。
  - `scripts/service-status.ps1`: 参数 `-ServiceName "WA2SaveSync"`、`-WorkspaceRoot`、`-TailLines 30`。
  - `scripts/setup-android.mjs`:
    - 锁定单一官方 APK 签名源：**F-Droid 官方源（`https://f-droid.org/api/v1/packages/{pkg}` + `https://f-droid.org/repo/`）** 同时获取 `com.termux` 与 `com.termux.widget`，确保 `sharedUserId` 签名一致（禁止混用 F-Droid 与 GitHub Release）。
    - 导出 `FDROID_PACKAGES`、`resolveFdroidApkInfo(pkg, fetchFn)`、`downloadFdroidApks(apkDir, deps)`、`prepareAndroidBundle(options)`、`deployToAndroid(options)`、`cleanupAndroidStaging(options)`、`verifyAndroidClean(options)`，支持 CLI 参数 `--prepare-only`、`--download-apks`、`--cleanup`、`--verify-clean`、`--device <serial>`、`--config <path>`；离线目录 `.runtime/android-bundle/` **绝不写入私钥 `id_rsa`**，仅在检测到设备在线推送时直接从 `config.sshKeyPath` 临时推往 `/sdcard/Download/.wa2_sync_setup/` 并可随时 `--cleanup`。
  - `mobile/wa2-sync-common.sh` / `termux-bootstrap.sh` / `shortcuts/WA2-拉取存档.sh` / `shortcuts/WA2-上传存档.sh`:
    - 支持测试/环境覆盖变量：`WA2_CONFIG_FILE`、`WA2_COMMON_LIB`、`WA2_SETUP_STAGING_DIR`（默认 `/sdcard/Download/.wa2_sync_setup`）、`WA2_REPO_DIR`、`WA2_NO_PAUSE`、`WA2_GIT_SSH_DISABLE`、`WA2_TEST_AFTER_COPY_HOOK`（仅用于自动化测试在“备份校验通过 + 覆盖写入完成”后、SHA-256 终验前注入目标篡改以验证回滚）。
    - 严格遵守 Spec 第 5.6 节与 Global Constraints（LF 换行符、全程双引号包裹路径、顶层大小写不敏感 `*.sav` 白名单、`jq` 读写、`-c user.name`/`-c user.email`/`GIT_SSH_COMMAND` 显式注入、双次稳定性校验、覆盖前校验备份与校验失败自动从本次备份回滚且清除远端新增 `.sav`、`KEEP_BACKUPS=10` 兼容 `^save_backup_\d{8}_\d{4}(\d{2})?$` 滚动清理、无强推冲突确认与上传失败重置、`termux-bootstrap.sh` 第 1 步幂等续跑与 `trap` 异常清理私钥）。

- [ ] **Step 1: 编写 `test/mobile-scripts.test.mjs` 与 `test/setup-android.test.mjs` 失败测试（含 Review Focus #4、#5）**
  - `test/mobile-scripts.test.mjs`（使用本机 Git Bash + 真实 `jq` + 临时目录 + 本地 bare repo）：
    1. 对全部 4 个 `.sh` 文件执行 `bash -n` 静态语法检查，并断言文件字节中不含 `\r\n`（纯 LF）；
    2. 测试 `termux-bootstrap.sh`：
       - 正常首次运行（注入 `WA2_SETUP_STAGING_DIR` 与桩 `pkg`/`ssh`）：验证第 1 步将 `id_rsa` 移至 `$HOME/.ssh/id_rsa`、立删中转目录、克隆 `main` 并生成可执行 `~/.shortcuts/`；
       - 异常 `trap` 清理测试：模拟第 1 步复制脚本失败，验证 `trap` 立刻删除中转目录中的私钥无残留；
       - 断网续跑幂等测试：中转目录已不存在但 `$HOME/.ssh/id_rsa` + `known_hosts` 已就位时重跑成功；
    3. 真实运行 `WA2-拉取存档.sh`（`WA2_NO_PAUSE=1`）：
       - 正常拉取覆盖 `*.sav`、生成时间戳备份、保持本地 `D3D.ini`/`SYSTEM.ini`/`wa2-preload.dat` 哈希不变、超过 10 份（混入 `save_backup_20261227_0026` 及同级 `save`/`logs`）保留最新 10 份且不动 `save`/`logs`；
       - 远端非法内容拦截测试：远端 `saves/` 含 `D3D.ini` 或为空时前置拒绝且不修改本地存档；
       - 校验失败回滚测试（Review Focus #4）：远端包含新增的 `save_09.sav` 与修改后的 `Sys.sav`，通过 `WA2_TEST_AFTER_COPY_HOOK` 在备份校验通过、文件覆写完成后篡改目标 `Sys.sav` 触发第 6 步 SHA-256 失配；验证脚本以非零退出、将原 `Sys.sav` 还原、**删除远端新增的 `save_09.sav`**、不动 `.ini`/`.dat` 且保留本次备份目录；
    4. 真实运行 `WA2-上传存档.sh`（`WA2_NO_PAUSE=1`）：
       - 空目录熔断（0 个 `.sav` 拒绝上传）；
       - 稳定性校验（注入钩子在双次快照间改动 `.sav` 超过重试次数时拒绝提交半写入文件）；
       - 正常上传仅提交 `*.sav`（不含 `.ini`/`.dat`），经真实 `jq` 校验生成的 `manifest.json`（`sourceDevice === "android"`）；
       - 远端领先时默认输入 `n` 拒推保持远端不变；输入 `y` 以非强推前向提交保留历史；
       - 模拟推送失败时重置私有仓回到 `PREV_HEAD` 干净基线。
  - `test/setup-android.test.mjs`:
    - `resolveFdroidApkInfo` 与 `downloadFdroidApks` 校验 `com.termux` 与 `com.termux.widget` 均来自同一 F-Droid 官方源（`https://f-droid.org/repo/...`），拒绝混源或非 F-Droid URL；
    - `prepareAndroidBundle` 生成离线目录 `.runtime/android-bundle/`（含脚本、`known_hosts`、`README-DEPLOY.txt`），**断言离线目录绝不含 `id_rsa` 私钥文件**；
    - 模拟 ADB 注入器：设备离线时 `deployToAndroid` 完成离线准备并返回 `{ online: false, bundleDir }`；设备在线时安装缺失 APK、推送中转包并输出 bootstrap 命令；`--cleanup` 与 `--verify-clean` 正确执行清理与残留核查。

- [ ] **Step 2: 运行测试确认失败**
  - Run: `node --test test/mobile-scripts.test.mjs test/setup-android.test.mjs`
  - Expected: FAIL（脚本文件不存在）。

- [ ] **Step 3: 实现 PowerShell 服务脚本、手机端 Bash 脚本与 `setup-android.mjs`**
  - 全部 `.sh` 文件严格写入 LF 换行符（`\n`）；
  - `mobile/wa2-sync-common.sh` 统一封装 `wa2_git`、白名单遍历、双次稳定性校验、备份校验与失败回滚、`KEEP_BACKUPS=10` 滚动清理（去下划线补 14 位数字排序）；
  - `scripts/install-service.ps1`、`uninstall-service.ps1`、`service-status.ps1` 按上述接口契约实现。

- [ ] **Step 4: 运行全量测试与 PowerShell 语法校验并提交**
  - Run: `node --test test/*.test.mjs`
  - Run: `pwsh -NoProfile -Command '$errs = @(); foreach ($f in "scripts/install-service.ps1","scripts/uninstall-service.ps1","scripts/service-status.ps1") { $t=$null; $e=$null; [void][System.Management.Automation.Language.Parser]::ParseFile((Resolve-Path $f).Path, [ref]$t, [ref]$e); if ($e) { $errs += $e } }; if ($errs.Count -gt 0) { $errs | Format-List; exit 1 } else { "PS1_SYNTAX_OK" }'`
  - Expected: 全部 `node:test` 用例 PASS，PowerShell 输出 `PS1_SYNTAX_OK`。
  - Commit: `git add scripts/ mobile/ test/mobile-scripts.test.mjs test/setup-android.test.mjs && git commit -m "feat: add NSSM service scripts, Termux mobile scripts, and ADB deployment helper"`

---

## Post-Implementation Live Rollout & Verification Checklist（非代码审查替代，用于最终实机交付）

完成上述 6 个 Task 的实现、逐 Task 独立审查与整分支终审后，按 Spec 第 6.2 节与第 7 节推进实机部署：
1. 检查 Gitee 私有仓库 `<your-username>/wa2-saves` 状态（如尚未创建则保持本地 `init` + `verify --ssh-only` 就绪并记录建仓后单条 `push` 命令）。
2. 运行本机 `node src/cli.mjs init`、`node src/cli.mjs verify`；仓库就绪后执行首次 `push` 与 `pull` 实测（含 `tasklist` 核对游戏进程名）。
3. 检查管理员权限与 `winget` 安装 NSSM，执行或准备 `install-service.ps1` 注册并验证 `WA2SaveSync` 服务（若受非管理员 UAC 硬边界阻断，明确记录已完成准备项与单条管理员提权命令）。
4. 从 F-Droid 官方源统一下载同签名 `arm64-v8a` / universal 版 `com.termux` 与 `com.termux.widget` APK 至 `.runtime/android-bundle/apks/`；若目标 Android 设备在线则立即通过 `adb install` 安装并推送初始化包，若已断联则把离线 APK、脚本与一键部署命令完整落盘待连线即装。
