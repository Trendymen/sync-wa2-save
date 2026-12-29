# 《白色相簿2》跨端存档同步设计方案

- **日期**：2026-12-28
- **工作区**：`C:\path\to\sync-wa2-save`
- **云端载体**：Gitee 私有仓库 `git@gitee.com:your-username/wa2-saves.git`（分支 `main`）
- **状态**：已脱敏并对齐公开仓库实现

---

## 1. 目标与背景

玩家需要在 Windows PC（《白色相簿2》剧场版动态立绘）与 Android 手机（`com.wa2drama` 安卓直装版）之间同步游戏进度。两端 `*.sav` 存档格式互通，但各自的图形与容器配置文件（`D3D.ini`、`SYSTEM.ini`、`wa2-preload.dat`）不互通，跨端覆盖会导致手机黑屏或 PC 画面异常。

前序会话中已发生双向流转（先从 PC 推送到手机游玩，再将手机上的 `save_Q.sav` 传回 PC），因此本方案需要覆盖 PC 自动上云、手机一键拉取/回传以及 PC 安全拉回的完整闭环，同时避免把 `.git` 目录写入游戏存档目录，并杜绝静默覆盖或半写入损坏。

### 目标（Goals）
1. **私有云端与版本历史**：在 Gitee 账号下新建私有仓库 `wa2-saves`，保存 `*.sav` 与轻量同步元数据，保留完整 Git 提交历史以便随时回滚。
2. **PC 端 Windows 服务自动推送**：使用 NSSM 托管纯 Node.js ESM 监听进程，注册为开机延迟自启的 Windows 服务（`LocalSystem` 账户），持续监听 PC 存档目录，仅同步 `*.sav`，带防抖与稳定性校验，自动同步至独立镜像仓库并提交推送。
3. **PC 端手动安全拉回与日常 CLI**：提供 `init`、`watch`、`push`、`pull`、`status`、`verify` 命令及服务管理脚本。`pull` 前强制检查游戏进程未运行，备份当前 PC `*.sav`（默认滚动保留最近 10 份，可配置），仅覆盖 `*.sav` 并做 SHA-256 校验，校验失败自动回滚。
4. **手机端桌面一键拉取与上传**：在 Android 手机上部署同签名 F-Droid 版 Termux 与 Termux:Widget，提供两个桌面 1×1 快捷图标，实现一键拉取（覆盖前按时间戳备份且默认滚动保留最近 10 份、保留手机本地 `.ini`/`.dat`、SHA-256 校验、校验失败自动回滚、可选自动拉起游戏）与一键上传（带稳定性校验与冲突保护）。
5. **无强推冲突保护**：双端严禁 `git push --force`。检测到远端已有另一端未拉回的新提交时，PC 服务拒推并记录状态（且抑制重复巡检风暴），手机端提示冲突由用户确认处理。
6. **ADB 辅助初始化**：提供本机脚本辅助已连接的 Android 手机完成 Termux 初始化、脚本部署与 SSH 私钥安全迁移（进入 Termux 后第一步即移入私有目录并清除公共存储中转目录，另提供 PC 端兜底清理命令）。

### 非目标（Non-Goals）
- 不做成多游戏通用云存档管理器，也不开发桌面 GUI 或系统托盘客户端。
- 不做 PC 端后台定时自动拉取并静默覆盖本机存档（用户明确选择 PC 手动安全拉回）。
- 不做 `Sys.sav` 或 `save_*.sav` 的二进制字段级合并；冲突时由用户选定保留版本，依赖本地备份和 Git 历史兜底。
- 不修改游戏可执行文件、APK 或任何 `.ini`/`.dat` 配置文件。

### 反目标（Anti-Goals，触碰即视为失败）
- 在 PC 或手机的游戏存档目录内创建 `.git` 目录、权限探测文件或残留临时文件。
- 将 `D3D.ini`、`SYSTEM.ini`、`wa2-preload.dat` 上传到 Gitee 或写入对端设备。
- 将 SSH 私钥（`id_rsa`）提交进代码仓或存档仓，或在手机 `/sdcard/` 公共目录中遗留私钥副本。
- 使用 `git push --force` 覆盖云端已有提交。
- 未备份旧档直接覆盖本地 `*.sav`，或在文件仍在写入时提交不完整的 `.sav`。

---

## 2. 候选方案对比与选型结论

三套候选方案在 PC 端架构一致（Node.js ESM 引擎 + 独立镜像仓 + NSSM Windows 服务 + 冲突拒推 + 手动安全拉回），核心差异在手机端实现：

| 方案 | 手机端形态 | 主要优点 | 主要权衡 / 淘汰原因 |
| :--- | :--- | :--- | :--- |
| **方案 A（已选定）** | F-Droid 版 Termux + Termux:Widget 两个桌面 1×1 快捷图标 | 完全可控的白名单过滤、覆盖前滚动备份、SHA-256 校验与失败回滚、多文件原子提交、不向游戏目录写 `.git`、可选自动拉起游戏；支持本机 ADB 一次性部署 | 手机需安装两个轻量开源 App，首次需授予所有文件访问权限以及桌面快捷图标运行必需的「显示在其他应用上层 / 后台弹出界面」权限 |
| 方案 B | 开源 Git 图形客户端（GitSync） | 纯界面操作，无需终端环境 | 按整个仓库目录同步，直接指向游戏目录会写入 `.git` 并波及本地配置；缺少覆盖前备份、哈希校验与拉起游戏能力，靠第二款同步工具中转会拉长故障链 |
| 方案 C | HTTP Shortcuts 调 Gitee REST API | 手机端无需维护本地 Git 仓库 | `Sys.sav`（约 2.5 MB）经 API 需 Base64 编解码且受限流/体积约束；多文件上传难以单次原子提交，容易只传部分 `.sav` |

**选型结论**：采用**方案 A**。

**认证选型（用户已决定）**：Gitee 仓库级「部署公钥」强制只读、无法 `git push`。用户已将本机 `C:\Users\<YourUser>\.ssh\id_rsa.pub` 添加为 Gitee 个人公钥，并指定 PC 服务与手机端直接复用本机现有 SSH 私钥，免去在 Gitee 重复配置公钥或维护过期令牌。

> **安全权衡记录**：复用个人主私钥意味着 PC 服务与手机持有 Gitee 账号级 SSH 权限。本方案通过三项措施控制风险：① 私钥严禁进入任何 Git 仓库；② PC 端优先只读引用现有 `C:\Users\<YourUser>\.ssh\id_rsa`，仅在 `LocalSystem` 明确命中密钥读取/权限错误时，为服务单独生成 `.gitignore` 忽略目录内的受限 ACL 副本并通过服务环境变量注入（不影响交互式 CLI）；③ 手机端初始化脚本启动第一步即将私钥移入 Termux 私有目录 `~/.ssh/id_rsa`（`chmod 600`）并立即删除 `/sdcard/` 中转目录。如手机遗失，需立即在 Gitee 个人设置撤销该公钥并更换密钥。

---

## 3. 目标环境基线与前置约束

以下列出本方案在 Windows PC 与 Android 手机上的目标环境基线、典型路径示例与前置权限约束：

- **PC 存档目录（示例）**：`C:\Users\<YourUser>\Documents\Leaf\WHITE ALBUM2 Extended Edition`
  - 典型文件：`Sys.sav`、`save_00.sav`、`save_Q.sav`（纳入同步）；`D3D.ini`、`SYSTEM.ini`、`wa2-preload.dat`（严格排除）。
  - 权限前提：ACL 需允许 `NT AUTHORITY\SYSTEM`、`BUILTIN\Administrators` 与当前桌面用户（`<HOST>\<YourUser>`）读写。
- **PC 本地旧档备份根目录（默认）**：`C:\path\to\sync-wa2-save\.runtime\backups`（亦可自定义至独立备份目录）
  - 滚动清理兼容历史 13 位分钟格式（`YYYYMMDD_HHMM`，含下划线 13 位、去掉下划线为 12 位数字）与新 15 位秒格式（`YYYYMMDD_HHMMSS`），仅清理匹配目录，绝不碰无关目录。
- **工具工程目录（示例）**：`C:\path\to\sync-wa2-save`（ACL 需允许 `NT AUTHORITY\SYSTEM`、`BUILTIN\Administrators` 与当前用户读写）。
- **PC 工具链**：
  - Node.js `v22.x`（若通过 nvm 符号链接安装，服务安装脚本须检查真实目标路径对 `SYSTEM` 的可执行权限）。
  - Git `2.50+`（自带 MSYS2 OpenSSH `ssh.exe`；为避免受全局 `init.defaultBranch` 影响，镜像仓必须显式执行 `git init -b main`）。
  - NSSM：`winget` 源包含 `NSSM.NSSM`（`2.24-101-g897c7ad`）。
  - `.NET`：若环境无 `.NET SDK`，不采用自编译 C# 服务包装器。
  - Windows 跨账户进程探测约束：非提权用户进程对 `SYSTEM` 进程调用 `process.kill(pid, 0)` 会抛出 `EPERM`，因此锁探测必须将 `EPERM` 判定为“持有进程存活、禁止回收”。
- **Gitee 连通性与密钥**：
  - 前置条件：本机执行 `ssh -T git@gitee.com` 免代理直连认证成功。
  - Gitee ED25519 主机公钥指纹：`gitee.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIEKxHSJ7084RmkJ4YdEi5tngynE8aZe2uEoVVsB/OvYN`。
  - 私钥要求：本机私钥（如 `C:\Users\<YourUser>\.ssh\id_rsa`）需无密码短语以支持后台无交互同步，ACL 仅授权 `Administrators`、`SYSTEM` 与 `<HOST>\<YourUser>`。
  - 新建私有仓库 `<your-username>/wa2-saves` 由用户在 Gitee 网页端操作。
- **手机端环境**：
  - 设备：Android 手机（`arm64-v8a`，支持 Android 10+ / Android 17，ADB 序列号 `<device-serial>`）。
  - 游戏包名 / 启动入口：`com.wa2drama` / `com.winlator.MainActivity`。
  - 手机存档目录：`/sdcard/Documents/WA2Drama/save/WHITE ALBUM2 Extended Edition`（公共 `Documents` 目录，免 Root）。
  - 手机旧档备份父目录：`/sdcard/Documents/WA2Drama`（同级包含 `save`、`logs` 等目录，可能存在 `save_backup_YYYYMMDD_HHMM` 历史分钟目录；新备份命名 `save_backup_<YYYYMMDD_HHMMSS>`，滚动清理仅允许匹配专用前缀正则，绝不碰 `save`、`logs` 等目录）。
  - **Android 17 / vivo OriginOS 关键约束**：
    1. 必须安装同签名的 F-Droid / GitHub 官方版 Termux 与 Termux:Widget（不可混装 Google Play 版本）。
    2. 存储权限：在 Termux 执行 `termux-setup-storage` 并在系统设置授予「所有文件访问权限（`MANAGE_EXTERNAL_STORAGE`）」；脚本仅通过只读属性测试（`test -d` / `test -r` / `test -w`）验证可写性，不在游戏存档目录写探测文件。
    3. 弹窗与前台唤起权限：**必选权限**。Android 10+（含 Android 17 / vivo OriginOS）下，Termux:Widget 从桌面快捷图标拉起 Termux 窗口本身就需要为 Termux 授予「显示在其他应用上层（`SYSTEM_ALERT_WINDOW`）」及 vivo 系统的「后台弹出界面」权限（且允许 Termux:Widget 创建桌面小组件/快捷方式）；该权限同时支撑 `AUTO_LAUNCH_GAME=1` 时通过 `am start` 唤起游戏（`AUTO_LAUNCH_GAME` 默认 `0`，即使设为 `1` 时拉起失败也仅打印提示，不判同步失败）。
    4. 非 Root 环境下，Termux 无法通过 `ps` 可靠枚举其他 App（`com.wa2drama`）进程，因此手机端拉取与上传脚本均不做虚假进程检测，改用显著退出提醒 + 稳定性校验 + 覆盖前强制备份。

---

## 4. 系统架构与目录规划

### 4.1 工作区目录结构（`C:\path\to\sync-wa2-save`）

采用纯 Node.js ESM（Node 22 标准库，零运行时第三方 npm 依赖），降低 Windows 服务部署与长期维护风险。实施阶段将本目录初始化为本地 Git 仓库以管理脚本与文档（与 `.runtime/save-repo` 中的存档仓库完全隔离）。

```text
C:\path\to\sync-wa2-save\
├── package.json                     # "type": "module"，engines >= 22，scripts: test / init / status / verify / pull / push / watch
├── .gitignore                       # 严格忽略 .runtime/、*.log、*.sav
├── config.example.json              # 配置示例（不含密钥内容）
├── docs\superpowers\specs\          # 本设计文档
├── src\
│   ├── cli.mjs                      # CLI 入口：init / watch / push / pull / status / verify
│   ├── config.mjs                   # 配置读取、环境变量覆盖（如 WA2_SYNC_SSH_KEY_PATH）、默认值合并与校验
│   ├── logger.mjs                   # JSONL/可读文本日志 + 按体积上限自动轮转 + 敏感字段脱敏
│   ├── save-filter.mjs              # 白名单匹配（仅顶层 *.sav，大小写不敏感，拒绝子目录/软链/路径穿越）
│   ├── stability.mjs                # 连续快照稳定性校验（size + mtimeMs + sha256 双次一致，防半写入）
│   ├── lock.mjs                     # 跨进程互斥文件锁（wx 原子创建、EPERM 判存活、ESRCH 回收、超时兜底）
│   ├── git-client.mjs               # Git/SSH 封装（固定绝对路径、safe.directory、正斜杠转义 GIT_SSH_COMMAND、分类错误）
│   ├── process-check.mjs            # 检测 gameProcesses 运行状态（用于 PC pull 前置拦截）
│   ├── backup.mjs                   # 覆盖前时间戳备份、SHA-256 校验、失败回滚与滚动保留清理（默认 10 份）
│   ├── sync-engine.mjs              # 核心状态机（init、verify、status、push、pull、冲突抑制与前向解决）
│   └── watcher.mjs                  # fs.watch + 防抖 + 30 秒本地巡检 + 冲突去重抑制 + 网络退避 + SIGINT/SIGTERM 优雅停机
├── scripts\
│   ├── install-service.ps1          # 管理员脚本：检查/安装 NSSM、配置停服超时与轮转、启动服务、读 state.json 核验 SSH 并在必要时触发受限回退
│   ├── uninstall-service.ps1        # 管理员脚本：停止并删除 WA2SaveSync 服务（默认保留 .runtime 数据）
│   ├── service-status.ps1           # 查询 Windows 服务状态、state.json 与最新日志
│   └── setup-android.mjs            # ADB 辅助部署：检查连接、安装/核对 APK、推送中转包、支持 --verify-clean 与 --cleanup
├── mobile\
│   ├── wa2-sync-common.sh           # 手机端公共函数库（配置加载、安全引号、白名单、稳定性校验、滚动备份/回滚、Git/SSH 封装）
│   ├── termux-bootstrap.sh          # 首次初始化：先移入私钥并立删中转目录 → 装 git/openssh/coreutils/jq → clone 仓库 → 建 ~/.shortcuts
│   └── shortcuts\
│       ├── WA2-拉取存档.sh          # Termux:Widget 图标：拉取 + 滚动备份 + 仅覆写 *.sav + 校验/失败回滚 + 可选启动游戏
│       └── WA2-上传存档.sh          # Termux:Widget 图标：退出提醒 + 双次稳定性校验 + 冲突保护 + commit/push + 失败重置
├── test\                            # 基于 node:test 的单元测试与本地 bare repo 集成测试
│   ├── save-filter.test.mjs
│   ├── stability.test.mjs
│   ├── backup.test.mjs
│   ├── lock.test.mjs
│   ├── sync-engine.test.mjs
│   └── watcher.test.mjs
└── .runtime\                        # gitignored，运行时产物集中存放
    ├── config.json                  # 本机实际配置
    ├── sync.lock                    # 跨进程互斥锁文件
    ├── state.json                   # 最近同步状态快照与 sshCheck 结果
    ├── backups\                     # PC 覆盖前旧档滚动备份默认目录（按需创建）
    ├── ssh\
    │   └── known_hosts              # 固定的 Gitee ED25519 指纹（仅回退触发时存放服务专用 id_rsa 副本）
    ├── save-repo\                   # Gitee wa2-saves 的独立本地克隆（.git 仅在此目录）
    └── logs\
        ├── daemon.log               # 引擎自身轮转日志
        ├── nssm-stdout.log          # NSSM 重定向日志（按 5 MB 轮转）
        └── nssm-stderr.log
```

### 4.2 云端存档仓库结构（`<your-username>/wa2-saves`，分支 `main`）

```text
wa2-saves/
├── .gitattributes                   # *.sav binary -text -diff -merge
├── manifest.json                    # 同步元数据（不含绝对路径或密钥）
└── saves/
    ├── Sys.sav
    ├── save_00.sav
    └── save_Q.sav
```

- **`.gitattributes` 强制二进制属性**：避免 Windows `core.autocrlf=true` 改写二进制字节或触发文本合并破坏 `.sav`。
- **`manifest.json` 契约**：
  ```json
  {
    "schemaVersion": 1,
    "updatedAt": "2026-12-28T00:30:00.000Z",
    "sourceDevice": "pc",
    "files": {
      "Sys.sav": { "size": 2528384, "sha256": "...", "mtimeMs": 1798310000000 },
      "save_00.sav": { "size": 348112, "sha256": "...", "mtimeMs": 1798310000000 }
    }
  }
  ```
  `sourceDevice` 取值 `"pc"` 或 `"android"`，便于冲突提示与状态查询清晰展示“哪一端在何时提交了哪些存档”。

### 4.3 配置文件契约（`.runtime/config.json`）

```json
{
  "remoteUrl": "git@gitee.com:your-username/wa2-saves.git",
  "branch": "main",
  "pcSaveDir": "C:\\Users\\YourUser\\Documents\\Leaf\\WHITE ALBUM2 Extended Edition",
  "pcBackupRoot": "C:\\path\\to\\sync-wa2-save\\.runtime\\backups",
  "repoDir": "C:\\path\\to\\sync-wa2-save\\.runtime\\save-repo",
  "stateFile": "C:\\path\\to\\sync-wa2-save\\.runtime\\state.json",
  "lockFile": "C:\\path\\to\\sync-wa2-save\\.runtime\\sync.lock",
  "logDir": "C:\\path\\to\\sync-wa2-save\\.runtime\\logs",
  "gitExe": "C:\\Program Files\\Git\\bin\\git.exe",
  "sshExe": "C:\\Program Files\\Git\\usr\\bin\\ssh.exe",
  "sshKeyPath": "C:\\Users\\YourUser\\.ssh\\id_rsa",
  "knownHostsPath": "C:\\path\\to\\sync-wa2-save\\.runtime\\ssh\\known_hosts",
  "gitAuthorName": "YourName",
  "gitAuthorEmail": "you@example.com",
  "debounceMs": 4000,
  "stabilityChecks": 2,
  "stabilityIntervalMs": 800,
  "stabilityMaxRetries": 5,
  "fallbackScanIntervalMs": 30000,
  "networkRetryBaseMs": 15000,
  "networkRetryMaxMs": 300000,
  "lockWaitTimeoutMs": 15000,
  "lockStaleTimeoutMs": 120000,
  "keepBackups": 10,
  "gameProcesses": ["WA2.exe", "WA2_JP.exe"]
}
```

- **环境变量覆盖**：`config.mjs` 支持读取 `WA2_SYNC_SSH_KEY_PATH` 覆盖 `sshKeyPath`。日常交互式 CLI 不设置该变量，始终读取配置中的 `sshKeyPath`（如 `C:\Users\<YourUser>\.ssh\id_rsa`）；仅当 `LocalSystem` 服务触发私钥回退时，由 NSSM `AppEnvironmentExtra` 仅对服务进程注入 `WA2_SYNC_SSH_KEY_PATH`，实现服务与交互式 CLI 密钥路径解耦。
- **游戏进程名校验**：`gameProcesses` 默认依据 PC 剧场版使用说明设为 `["WA2.exe", "WA2_JP.exe"]`，实施阶段启动一次本机游戏通过 `tasklist` 核对实际镜像名，如有差异直接更新该数组。

---

## 5. 核心流程与状态机设计

### 5.1 文件过滤与防半写入（`save-filter.mjs` & `stability.mjs`）
1. **严格白名单**：只扫描源目录第一层（非递归），仅接受 `dirent.isFile()` 且文件名匹配 `/^[^\\/:*?"<>|]+\.sav$/i` 的普通文件；自动跳过符号链接、子目录、`D3D.ini`、`SYSTEM.ini`、`wa2-preload.dat` 及临时文件。
2. **防抖与二次稳定校验**：
   - `fs.watch` 捕获变化后，仅在触发文件匹配 `*.sav`（或事件未提供文件名时兜底触发）时重置 `debounceMs`（默认 4 秒）定时器。
   - 定时器到期后，读取全部 `*.sav` 的 `(size, mtimeMs, sha256)`，等待 `stabilityIntervalMs`（800 ms）再读取一次。若文件集合、大小、哈希任一变化，或读取遇到 `EBUSY`/`EACCES`，重试最多 `stabilityMaxRetries` 次（仍不稳定则延后至下次巡检或事件），绝不提交半写入文件。
3. **空目录熔断（`empty_source_guard`）**：若源目录不存在或读取到 0 个 `*.sav` 文件，直接中止推送并记录告警，绝不生成“删除全部存档”的提交。若至少存在 1 个 `*.sav`（例如删除了某个普通槽位 `save_02.sav` 而 `Sys.sav` 仍在），则按当前 `*.sav` 集合精确镜像到 `saves/`（历史提交中仍保留已删槽位）。

### 5.2 PC 端 CLI 命令契约（`cli.mjs`）
- **`init [--force]`**：
  - 创建 `.runtime/`、`.runtime/ssh/`、`.runtime/logs/`；
  - 写入固定 Gitee ED25519 指纹到 `.runtime/ssh/known_hosts`；
  - 若 `.runtime/config.json` 不存在（或传 `--force`），基于默认模板生成配置文件，并通过 `detectSystemGitPaths()` 自动探测填充本机 `gitExe` 与 `sshExe`；
  - 若 `.runtime/save-repo/.git` 不存在，显式执行 **`git init -b main`**（不依赖全局 `init.defaultBranch`）；无论镜像仓是新建还是已存在，均按当前 `.runtime/config.json` 同步写入 `origin` 远端、`user.name` 与 `user.email`。
- **`verify [--ssh-only]`**：
  - 检查 PC 存档目录、`gitExe`、`sshExe`、生效的私钥路径与 `knownHostsPath` 存在；
  - 执行 `ssh -T ... git@gitee.com` 校验账号认证，输出并分类错误码（`OK` / `SSH_KEY_ACCESS_DENIED` / `SSH_HOST_KEY_FAILED` / `SSH_AUTH_FAILED` / `NETWORK_ERROR`）；
  - 未传 `--ssh-only` 时，额外执行 `git ls-remote --heads origin` 核实远端仓库状态（`empty` / `main_exists` / `unexpected_branch` / `repo_not_found_or_denied`）。
- **`status [--remote]`**：
  - 默认（无 `--remote`）纯离线读取 `.runtime/state.json`，对比 PC 当前 `*.sav` 快照与镜像仓 `saves/` 差异，输出当前状态、最近同步时间、待推送变更及冲突摘要；
  - 带 `--remote` 时，获取互斥锁后执行 `git ls-remote --heads origin` 与只读 `git fetch origin main`（不改动工作区与 PC 存档），精确判断 `synced`、`local_ahead`、`remote_ahead`（本地未改、远端领先）或 `conflict_remote_ahead`（双端均改），更新 `state.json` 并打印远端 `origin/main:manifest.json` 的来源端与提交时间。
- **`push [--accept-local]`**：
  - 同步执行一次完整的稳定性校验与推送周期（见 5.3 节）。默认严格遵守冲突拒推；传 `--accept-local` 时按 5.3 节无强推前向提交策略解决冲突。
- **`pull [--ignore-running]`**：
  - 执行 PC 手动安全拉回（见 5.4 节）。
- **`watch`**：
  - 后台服务主入口（见 5.3 节与 5.5 节）。启动后第一步执行一次 `ssh -T` 探测并将 `sshCheck` 写入 `state.json`，随后做一次只读远端探测（若本地未改且远端领先，标记 `remote_ahead`；若本地有未推改动，立即进入推送周期），再进入 `fs.watch` + 30 秒本地巡检循环。

### 5.3 PC 端跨进程锁、推送与冲突状态机（`lock.mjs` & `sync-engine.mjs`）

#### 跨进程互斥锁与残留 `.git/index.lock` 处理
1. 所有访问 `.runtime/save-repo` 的操作（后台服务与交互式 CLI）必须先通过 `fs.openSync(lockFile, "wx")` 获取 `.runtime/sync.lock`，锁文件写入 JSON `{ pid, startedAt, command, account }`。
2. 当锁文件已存在（`EEXIST`）时，读取元数据并调用 `process.kill(pid, 0)` 探测持有进程：
   - 返回成功或抛出 **`EPERM`**（例如非提权普通用户探测 `LocalSystem` 服务 PID）→ **必须判定持有进程存活、锁有效，严禁回收**。CLI 在 `lockWaitTimeoutMs`（默认 15 秒）内短间隔退避等待，超时返回 `LOCK_BUSY`；后台服务本轮直接让步并在下次事件/巡检重试。
   - 抛出 **`ESRCH`**（持有进程确已不存在）→ 立即按原子移除并重试 `wx` 回收陈旧锁。
   - 锁文件损坏/空文件且文件 `mtime` 超过 `lockStaleTimeoutMs`（默认 120 秒）→ 允许回收并记告警日志。
3. 持有 `sync.lock` 后、执行写类 Git 命令前，若检测到 `.runtime/save-repo/.git/index.lock` 存在：检查本机是否有 `git.exe` 进程在运行；若无 `git.exe` 且 `.git/index.lock` 的 `mtime` 超过 `lockStaleTimeoutMs`（120 秒），自动移除该崩溃残留锁并写告警日志；否则中止本次操作并记 `git_index_lock_busy` 报错，绝不盲删活跃 Git 锁。

#### PC 端推送状态机
1. 读取 PC 稳定快照，计算 `localSnapshotHash` 与逐文件 SHA-256 映射；若 0 个 `.sav`，记 `empty_source_guard` 中止。
2. 对比 PC 快照与镜像仓 `saves/` 快照，并检查本地是否已有未推送提交（`localHasUnpushed`）：
   - 若 PC 快照与镜像仓完全一致且 `!localHasUnpushed`：在 `watch` 稳态巡检下直接返回 `idle`（**不打远端网络**，避免 30 秒巡检反复请求 Gitee，同时杜绝 `pull` 完成后回环误推）；若显式调用 `status --remote` 则按 5.2 节探测远端。
   - **冲突去重抑制**：若当前处于 `conflict_remote_ahead`，且 `state.json` 中记录的 `conflictSuppression.localSnapshotHash === 当前 localSnapshotHash`（本地 `.sav` 尚未再次变化），`watch` 的 30 秒兜底巡检直接跳过远端 `fetch` 并静默维持冲突状态，防止每 30 秒高频打 Gitee 与刷爆日志；仅当本地 `.sav` 再次变更或用户手动运行 `pull` / `push` / `status --remote` 时重新探测远端。
3. 执行远端分支探测 **`git ls-remote --heads origin`**：
   - 退出码非 0：按 stderr 精确分类——命中 SSH 密钥权限或认证拒绝时记 `auth_error` 告警（不误判为空仓）；命中网络/超时错误时保留脏标记，置状态为 `network_retry`，按指数退避（15s → 30s → 60s → … → 300s）重试。
   - 退出码 0 且输出为空：确认为**远端空仓**，直接进入第 5 步创建 `main` 首提交并 `git push -u origin main`。
   - 退出码 0 且包含 `refs/heads/main`：执行 `git fetch origin main` 并进入第 4 步。
   - 退出码 0 且不含 `refs/heads/main` 但存在其他分支（如误初始化的 `refs/heads/master`）：进入 `unexpected_remote_branch` 状态并记录远端分支列表，中止推送等待人工确认。
4. 判断镜像仓 `HEAD` 与 `origin/main` 关系：
   - 镜像仓存在 `HEAD` 且（`HEAD == origin/main` 或 `origin/main` 是 `HEAD` 的祖先）：允许前向推送，进入第 5 步。
   - 镜像仓尚未有本地 `HEAD`（unborn HEAD，但远端已有 `origin/main`），或 `origin/main` 领先/与 `HEAD` 分叉：
     - **严禁 `git push --force`**，不修改镜像仓工作区；
     - 读取 `origin/main:manifest.json` 摘要与 `origin/main` SHA；
     - 若本地快照与镜像仓一致，置 `remote_ahead`；若本地快照存在改动，置 `conflict_remote_ahead` 并写入 `conflictSuppression: { localSnapshotHash, remoteHeadSha }`，在日志中提示用户使用 `npm run pull` 或 `node src/cli.mjs push --accept-local`。
5. 镜像、提交与推送：
   - 记录当前 `prevHead`（可能为空，即 unborn HEAD）。
   - 将 PC `*.sav` 镜像至 `.runtime/save-repo/saves/`（更新变更文件、移除已删槽位），写入 `.gitattributes` 与 `manifest.json`（`sourceDevice: "pc"`）。
   - 若 `git status --porcelain` 非空，执行 `git add -A` 与 `git commit -m "sync(pc): <变更文件名摘要>"`。
   - 执行 `git push -u origin main`：
     - **成功**：清除 `conflictSuppression`，更新 `state.json` 为 `synced`（记录最新 commit SHA 与文件哈希），并触发非阻塞 `git gc --auto` 控制二进制历史体积。
     - **失败且 stderr 命中 non-fast-forward / `[rejected]` / `fetch first`**：
       - 若 `prevHead` 存在：执行 `git reset --hard <prevHead> && git clean -fd` 恢复至推送前基线；
       - 若 `prevHead` 不存在（首次提交并发竞态，unborn HEAD）：执行 `git update-ref -d refs/heads/main`、`git rm -rf --cached --ignore-unmatch .` 并清空工作区非 `.git` 文件，恢复干净 unborn 状态；
       - 随后重新执行 `git fetch origin main`，读取最新 `origin/main:manifest.json` 与 SHA，写入 `conflict_remote_ahead` 与 `conflictSuppression`。
     - **失败且为网络/超时错误**：**不回滚本地已生成的提交**（保持 `localHasUnpushed=true`），更新 `state.json` 为 `network_retry`，按指数退避重试 `git push`。

> **冲突显式解决（`push --accept-local`）**：绝不使用 `git push --force`。流程为：获取锁 → `git fetch origin main` → `git checkout -f -B main origin/main && git clean -fd` → 镜像当前 PC `*.sav` 与 `manifest.json` → 生成一条新的正常前向提交 → `git push origin main`。若该瞬间再次遇并发拒推，同样回滚至 `origin/main` 并报错提示重试。手机端此前的提交永远保留在 `main` 历史中可随时回滚。

### 5.4 PC 端手动安全拉回（`node src/cli.mjs pull`）
1. **游戏进程检查**：调用 `tasklist` 检查 `config.gameProcesses` 中的所有进程；任一在运行则拒绝覆盖并以非零退出码提示先彻底退出游戏（仅显式传 `--ignore-running` 才跳过）。
2. **获取互斥锁** `.runtime/sync.lock`。
3. **拉取并校验远端**：执行 `git ls-remote --heads origin` 确认 `refs/heads/main` 存在，执行 `git fetch origin main`；先在只读树上检验 `origin/main` 的 `saves/` 目录至少包含 1 个合法 `*.sav`，且全部文件名通过顶层白名单校验（无路径穿越、无非 `.sav` 文件）。
4. **覆盖前备份 PC 旧档**：若 PC 存档目录存在 `*.sav`，复制到 `pcBackupRoot\<YYYYMMDD_HHMMSS>\` 并逐文件校验备份与源文件的 SHA-256 一致；备份任一步失败则立即中止，不动原存档。
5. **切齐镜像仓并覆写 PC `*.sav`（带失败自动回滚）**：
   - 在镜像仓执行 `git checkout -f -B main origin/main && git clean -fd`（确保即使曾有脏工作区也能干净切齐）。
   - 将镜像仓 `saves/*.sav` 复制到 PC 存档目录，并删除已不在远端快照中的旧 PC `*.sav`（**严禁触碰 `D3D.ini`、`SYSTEM.ini`、`wa2-preload.dat`**）。
   - 逐文件比对 PC 存档目录与镜像仓 `saves/` 的 SHA-256。
   - **失败回滚闭环**：若复制过程抛出异常或任一文件 SHA-256 校验失败，立即从第 4 步已校验的本次备份目录将旧 `*.sav` 恢复回 PC 存档目录（移除不在备份中的新 `.sav`，不动 `.ini`/`.dat`），保留本次备份不清理，更新 `state.json` 报错并以非零退出码返回。
6. **滚动清理旧备份与收尾**：
   - 仅在第 5 步全部校验通过后，扫描 `pcBackupRoot` 下**严格匹配正则 `^\d{8}_\d{4}(\d{2})?$`** 的子目录（兼容历史分钟格式如 `20261227_0237` 与新 `YYYYMMDD_HHMMSS` 秒级格式，忽略任何其他目录）。
   - 去掉下划线后，将 12 位数字的历史分钟时间戳补齐末尾 `00` 秒为 14 位数字，再与秒级目录统一按时间倒序排列，保留最新 `keepBackups`（默认 **10**）份，删除超出上限的最旧目录。
   - 清除 `conflictSuppression`，更新 `state.json` 为 `synced` 并释放锁。由于镜像仓 `saves/` 已与 PC 存档完全一致，后台服务的 `fs.watch` 触发后判定无差异并静默跳过。

### 5.5 Windows 服务与 `LocalSystem` 适配（NSSM）
- **服务名**：`WA2SaveSync`（显示名：`WA2 Save Sync Service (Gitee)`）。
- **运行账户与启动类型**：`LocalSystem`，`SERVICE_DELAYED_AUTO_START`（延迟自启，等开机网络栈就绪后再启动）。
- **优雅停机与崩溃恢复**：
  - `watcher.mjs` 同时监听 `SIGINT`（Windows NSSM 默认 `CTRL_C_EVENT` 映射）与 `SIGTERM`，收到信号后停止接受新防抖触发，等待当前同步临界区结束并释放 `sync.lock` 后退出 `0`。
  - `install-service.ps1` 显式配置 NSSM 停服参数：`AppStopMethodSkip 0`、`AppStopMethodConsole 15000`（给正在执行的 Git/SSH 临界区 15 秒优雅收尾，避免默认 1.5 秒被强杀留锁）、`AppStopMethodWindow 0`、`AppStopMethodThreads 0`；同时配置 `AppExit Default Restart`、`AppRestartDelay 5000`，以及 `AppStdout`/`AppStderr` 指向 `.runtime\logs\nssm-*.log`（`AppRotateFiles 1`、`AppRotateOnline 1`、`AppRotateBytes 5242880`）。
- **Git / SSH 隔离调用与路径转义**：
  - 全部 Git 子进程调用绝对路径 `gitExe`（如 `C:\Program Files\Git\bin\git.exe`），显式附加 `-c safe.directory=<正斜杠规范化 repoDir>`、`-c user.name=<gitAuthorName>`、`-c user.email=<gitAuthorEmail>`。
  - `GIT_SSH_COMMAND` 中 `sshExe` 与 `sshKeyPath` 统一转换为正斜杠 `/` 并用 POSIX 单引号严格转义（内部 `'` 转义为 `'\''`）；`UserKnownHostsFile` 须用内层双引号包裹正斜杠路径再整体做 POSIX 单引号转义（`-o 'UserKnownHostsFile="<path>"'`），防止含空格路径被 OpenSSH 拆分为多个文件，且上述路径均不得包含双引号，示例：
    ```text
    'C:/Program Files/Git/usr/bin/ssh.exe' -i 'C:/Users/YourUser/.ssh/id_rsa' -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=yes -o 'UserKnownHostsFile="C:/path/to/sync-wa2-save/.runtime/ssh/known_hosts"' -o ConnectTimeout=15
    ```
- **`LocalSystem` SSH 自检与解耦私钥回退闭环**：
  - `install-service.ps1` 启动 `WA2SaveSync` 服务后，轮询等待 `.runtime/state.json` 写入本次启动后的 `sshCheck` 结果（最多 15 秒）。
  - 因为 `sshCheck` 仅执行 `ssh -T git@gitee.com`，与 Gitee 仓库是否已建完全解耦：
    - 若 `sshCheck.ok === true`：直接完成，服务只读复用本机 `sshKeyPath`（如 `C:\Users\<YourUser>\.ssh\id_rsa`）。
    - **仅当** `sshCheck.errorCode === "SSH_KEY_ACCESS_DENIED"`（明确命中私钥文件读取/权限拒绝错误，排除断网或建仓问题）时：`install-service.ps1` 将 `id_rsa` 复制到 `.runtime\ssh\id_rsa`，通过 `icacls` 禁用继承并仅授予 `NT AUTHORITY\SYSTEM:(R)` 与 `BUILTIN\Administrators:(F)`，通过 NSSM `AppEnvironmentExtra` 仅给服务注入 `WA2_SYNC_SSH_KEY_PATH=C:\path\to\sync-wa2-save\.runtime\ssh\id_rsa`（不修改 `.runtime/config.json`，保证非提权普通用户日常 CLI 继续读原私钥），重启服务并再次核验 `state.json` 中 `sshCheck.ok === true`。
- **提权边界**：`install-service.ps1` 与 `uninstall-service.ps1` 自动校验管理员权限，非管理员运行提示需要提权或支持 `-Elevate` 触发 UAC。

### 5.6 手机端（Termux + Termux:Widget）与 ADB 部署设计

#### 手机端目录与公共配置（`mobile/wa2-sync-common.sh`）
- **私有仓库目录**：`$HOME/.local/share/wa2-saves/repo`（`.git` 严格隔离在此，绝不写入 `/sdcard/Documents/WA2Drama/`）。
- **配置文件**：`$HOME/.config/wa2-sync/config.env`：
  ```bash
  REMOTE_URL="git@gitee.com:your-username/wa2-saves.git"
  BRANCH="main"
  SAVE_DIR="/sdcard/Documents/WA2Drama/save/WHITE ALBUM2 Extended Edition"
  BACKUP_ROOT="/sdcard/Documents/WA2Drama"
  SSH_KEY="$HOME/.ssh/id_rsa"
  KNOWN_HOSTS="$HOME/.ssh/known_hosts"
  GIT_AUTHOR_NAME="YourName"
  GIT_AUTHOR_EMAIL="you@example.com"
  AUTO_LAUNCH_GAME="0"
  KEEP_BACKUPS="10"
  ```
- **统一安全约束**：
  - 所有含路径变量（尤其是含空格的 `"$SAVE_DIR"`）全程双引号包裹；
  - 统一白名单枚举函数：仅扫描第一层普通文件（`find ... -maxdepth 1 -type f`，排除符号链接与子目录），大小写不敏感匹配 `*.sav`，严格拒绝含 `/` 或 `..` 的异常文件名；
  - 统一 `wa2_git` 封装函数：始终显式传递 `-c user.name="$GIT_AUTHOR_NAME"`、`-c user.email="$GIT_AUTHOR_EMAIL"` 与带固定 `known_hosts` 和 `StrictHostKeyChecking=yes` 的 `GIT_SSH_COMMAND`（不依赖手机全局 `~/.gitconfig`）。

#### 图标 1：`$HOME/.shortcuts/WA2-拉取存档.sh`
1. 校验 `"$SAVE_DIR"` 目录存在且通过只读权限检测（`test -d "$SAVE_DIR" && test -r "$SAVE_DIR" && test -w "$SAVE_DIR"`，不在游戏目录写探测文件）；未就绪时输出明确授权指引。
2. 输出提醒：“请确认《白色相簿2》已完全退出后台”；若检测到任一 `*.sav` 的 `mtime` 距当前不足 5 秒，等待 3 秒后复检避免游戏刚在写档。
3. 在私有仓执行 `wa2_git fetch origin main`，用 `jq` 与白名单校验 `origin/main` 的 `saves/` 至少含 1 个合法 `*.sav` 且无路径穿越。
4. 若 `"$SAVE_DIR"` 存在 `*.sav`，完整备份至 `"$BACKUP_ROOT/save_backup_<YYYYMMDD_HHMMSS>"` 并逐文件校验备份 `sha256sum` 与源文件一致；备份失败立即中止。
5. 私有仓执行 `wa2_git checkout -f -B main origin/main && wa2_git clean -fd`，仅将通过顶层白名单校验的 `saves/*.sav` 复制到 `"$SAVE_DIR/"`，移除不再存在于远端快照中的旧 `*.sav`（严禁触碰 `D3D.ini`、`SYSTEM.ini`、`wa2-preload.dat`）。
6. 逐文件比对 `"$SAVE_DIR"` 与私有仓 `saves/` 的 `sha256sum`：
   - **失败回滚闭环**：复制中断或任一哈希不一致时，立即从第 4 步已校验的本次备份目录恢复旧 `*.sav` 回 `"$SAVE_DIR"`，保留本次备份不清理，打印错误并停顿等待按回车退出。
7. 全部校验通过后执行**本地备份滚动清理**：扫描 `"$BACKUP_ROOT"` 下**严格匹配正则 `^save_backup_\d{8}_\d{4}(\d{2})?$`** 的目录（兼容历史 `save_backup_20261227_0026` 与新秒级格式，绝不触碰 `save`、`logs` 等同级目录），补齐秒位按时间倒序保留最新 `KEEP_BACKUPS`（默认 **10**）份，删除超出上限的最旧备份。
8. 打印来源端、提交时间（用 `jq` 读取 `manifest.json`）、文件清单与备份路径；若 `AUTO_LAUNCH_GAME="1"`，尝试执行 `am start --user 0 -n com.wa2drama/com.winlator.MainActivity`（失败仅提示手动启动，不判同步失败）；最后等待按回车关闭窗口。

#### 图标 2：`$HOME/.shortcuts/WA2-上传存档.sh`
1. 输出提醒：“请确认《白色相簿2》已完全退出后台”。
2. 对 `"$SAVE_DIR"` 顶层 `*.sav` 执行**双次快照稳定性校验**（读取 `size + mtime + sha256sum`，间隔 1 秒复读，最多重试 3 次，确认文件集合与哈希完全一致后才放行）；若为 0 个 `.sav` 触发空目录熔断中止。
3. 执行 `wa2_git fetch origin main`：
   - 若远端 `origin/main` 领先本地私有仓 `HEAD`：用 `jq` 读取 `origin/main:manifest.json` 展示来源端与提交时间，默认拒绝覆盖，交互询问 `[N] 取消（默认安全）/ [y] 以手机存档为准在远端历史之上创建新提交（保留历史，不强推）`。仅用户输入 `y`/`Y` 时执行 `wa2_git checkout -f -B main origin/main && wa2_git clean -fd` 再继续。
4. 记录当前 `PREV_HEAD`，将 `"$SAVE_DIR"` 中的稳定 `*.sav` 同步到私有仓 `saves/`，用 `jq` 生成合法 `manifest.json`（`sourceDevice: "android"`）并确保 `.gitattributes` 存在。
5. 若 `wa2_git status --porcelain` 为空，直接提示“手机存档与云端一致，无需上传”；否则提交并执行 `wa2_git push origin main`。
6. **上传失败恢复闭环**：若 `git push` 失败（断网或 PC 并发推送），执行 `wa2_git reset --hard "$PREV_HEAD" && wa2_git clean -fd` 恢复私有仓干净基线（若是并发拒推则顺带重新 `fetch` 提示远端已更新），保证下次点击图标可干净重试而不遗留卡死提交。
7. 打印上传摘要并等待按回车关闭窗口。

#### 本机 ADB 辅助部署与私钥清理闭环（`scripts/setup-android.mjs` & `mobile/termux-bootstrap.sh`）
- **前提顺序**：须在 PC 端完成 `init` 与首次 `push`（使 Gitee 私有仓已存在 `main` 分支）后再执行手机端 bootstrap。
- **`setup-android.mjs` 模式**：
  - 默认部署模式：检查 `adb devices` 已连目标 Android 设备 → 检查是否已装 `com.termux` 与 `com.termux.widget`（未装则引导或协助安装同签名 F-Droid `arm64-v8a` APK）→ 将脚本、固定 `known_hosts`、配置模板及 `config.sshKeyPath` 对应的私钥推送至临时中转目录 `/sdcard/Download/.wa2_sync_setup/`，并输出手机端一条可直接粘贴执行的 bootstrap 命令。
  - `--cleanup`：立即通过 ADB 强制删除 `/sdcard/Download/.wa2_sync_setup/`（用于中途取消或失败时的即时兜底清理）。
  - `--verify-clean`：核实 `/sdcard/Download/.wa2_sync_setup/` 已不存在且 `/sdcard/Download/` 无私钥残留。
- **`termux-bootstrap.sh` 抗断网与零残留顺序**：
  1. **第一步（联网前立即完成私钥安全转移）**：创建 `$HOME/.ssh`（`chmod 700`）与 `$HOME/.local/share/wa2-saves/setup`；将 `/sdcard/Download/.wa2_sync_setup/id_rsa` **移动（`mv`）** 至 `$HOME/.ssh/id_rsa`（`chmod 600`），移入 `known_hosts`（`chmod 644`），将全部脚本复制到 `$HOME/.local/share/wa2-saves/setup/`；**随后立刻执行 `rm -rf /sdcard/Download/.wa2_sync_setup`**（并设异常清理钩子确保第 1 步中途出错也会清除私钥）。
  2. **第二步（从 Termux 私有目录继续，支持断网安全重试）**：执行 `pkg update -y && pkg install -y git openssh coreutils jq`；即使此处因网络波动失败，私钥已安全落在 `~/.ssh/id_rsa`、公共中转目录已清空，用户只需重跑 `$HOME/.local/share/wa2-saves/setup/termux-bootstrap.sh` 即可续跑，无需重连 ADB。
  3. **第三步**：先生成并加载 `$HOME/.config/wa2-sync/config.env`（默认源自 `setup-android.mjs` 生成的 `config.env.template`），验证 `ssh -T ... git@gitee.com` 连通性；随后按配置中的 `REMOTE_URL`（示例 `git@gitee.com:your-username/wa2-saves.git`）与 `BRANCH`（默认 `main`）克隆到 `$HOME/.local/share/wa2-saves/repo`；最后部署脚本到 `$HOME/.shortcuts/` 并赋权 `chmod +x`。

---

## 6. 验证与验收标准

### 6.1 自动化测试（`node --test`，零外部网络依赖）
使用临时目录与本地 `git init --bare` 仓库模拟 Gitee 远端，覆盖：
1. **白名单与排除规则**：仅匹配顶层 `*.sav`（大小写不敏感），严格排除 `D3D.ini`、`SYSTEM.ini`、`wa2-preload.dat`、子目录、软链与异常文件名。
2. **防半写入与空目录熔断**：文件持续变更时延后提交，两次快照一致才通过；0 个 `.sav` 时触发 `empty_source_guard` 拒绝提交。
3. **备份、失败回滚与滚动清理**：覆盖前生成时间戳备份并校验 SHA-256；模拟写入/校验失败触发自动从备份回滚且不误删备份；模拟超过 10 份（含兼容的 13 位历史分钟格式与 15 位秒级格式，并混入 `logs`、`save`、无关文件夹）验证精准保留最新 10 份且不碰无关目录。
4. **跨进程锁与 `EPERM` 存活判定**：验证 `wx` 互斥、`ESRCH` 陈旧锁回收、模拟 `EPERM`（跨账户存活进程）严禁误回收并返回等待/忙碌状态。
5. **核心同步与冲突状态机**：验证 `git init -b main` 初始化（即使全局默认分支为 `master`）；验证 `ls-remote` 区分空仓 / `main` / 非法默认分支 / 认证错误 / 网络错误；验证首推生成 `.gitattributes` + `manifest.json` + `saves/*.sav`；验证重复运行幂等；验证并发首推（unborn HEAD）与常规推送遇 non-fast-forward 准确回滚并进入 `conflict_remote_ahead`；验证冲突抑制使 30 秒巡检不再重复 `fetch`；验证网络超时保留本地提交进入退避重试；验证 `pull` 校验失败回滚与 `push --accept-local` 非强推前向提交保留历史。
6. **监听防抖与优雅停机**：短时间内多次写入合并为单次同步，收到 `SIGINT` 与 `SIGTERM` 均能等待临界区结束并释放锁后干净退出。

### 6.2 真机与实网端到端验收
1. Gitee 私有仓库 `<your-username>/wa2-saves` 已建立且确认为私有，PC 首推后远端仅包含 `.gitattributes`、`manifest.json` 和 `saves/*.sav`，不含任何 `.ini`/`.dat`。
2. `WA2SaveSync` Windows 服务注册并运行于 `LocalSystem`，`state.json` 中 `sshCheck.ok === true`；实际变更存档目录中的 `.sav`（测试后还原或以真实存档为准）能自动防抖提交推送，服务停止与重启无残留锁与 `dubious ownership` 报错。
3. PC 手动 `pull` 验证：游戏未运行时正常拉取并生成备份目录，保留不超过 10 份历史备份，双端 SHA-256 一致，PC 本地 `.ini`/`.dat` 哈希不变；同时启动游戏确认 `tasklist` 实际进程名与 `gameProcesses` 拦截有效。
4. Android 手机上 Termux + Termux:Widget 两个桌面图标均可一键点击拉起并执行，实测拉取生成 `save_backup_<时间戳>`（保留不超过 10 份且不动 `save`/`logs`）、手机原有 `D3D.ini`/`SYSTEM.ini`/`wa2-preload.dat` 哈希不变、目标 `*.sav` SHA-256 一致；实测回传能生成 `sourceDevice: "android"` 提交并被 PC `status --remote` 识别为 `remote_ahead`；执行 `setup-android.mjs --verify-clean` 确认 `/sdcard/Download/.wa2_sync_setup/` 已彻底清除。

---

## 7. 冷启动实施顺序与用户配合项

实施与验收须按以下顺序推进，其中涉及外部账号页面、系统提权与手机系统授权的动作需用户配合：
1. **Gitee 新建私有仓库（用户配合）**：在已登录的 Gitee 页面新建空私有仓库 `<your-username>/wa2-saves`（不勾选初始化 README / `.gitignore`）。
2. **PC 端配置、初始化与首推**：先运行 `npm run init` 生成 `.runtime/config.json`（或参考 `config.example.json` 手动创建），将 `remoteUrl`、`pcSaveDir`、`sshKeyPath`、`gitAuthorName`、`gitAuthorEmail` 等占位符替换为本机实际值；随后再次执行一次不带 `--force` 的 `npm run init` 将 `origin` 与作者信息同步至镜像仓，最后运行 `npm run verify` 与首次 `npm run push`，在 Gitee 建立 `main` 分支并确认首版 `*.sav` 入库。
3. **注册 Windows 服务（用户确认 UAC 提权）**：运行 `install-service.ps1` 安装 NSSM、注册并启动 `WA2SaveSync` 服务，确认 `LocalSystem` 模式下 `sshCheck` 通过。
4. **手机端安装、授权与初始化（用户配合手机端授权）**：
   - 通过 ADB 协助安装同签名 F-Droid 版 Termux 与 Termux:Widget；
   - 用户在 Android 手机授予 Termux「所有文件访问权限（`MANAGE_EXTERNAL_STORAGE`）」与桌面快捷图标必需的「显示在其他应用上层 / 后台弹出界面」权限，并在 Termux 执行 `termux-setup-storage`；
   - 运行 `setup-android.mjs` 推送中转包，在手机 Termux 执行 `termux-bootstrap.sh`（第一步立即移入私钥并删除中转目录，随后安装依赖并克隆已有 `main` 分支的 `wa2-saves`）；
   - 本机执行 `setup-android.mjs --verify-clean` 确认无中转残留，用户在手机桌面添加两个 1×1 Termux:Widget 图标完成收尾。
