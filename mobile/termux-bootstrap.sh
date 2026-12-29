#!/data/data/com.termux/files/usr/bin/env bash
# 手机端 Termux 首次初始化脚本。
# 第 1 步先转移私钥并立即清空公共中转目录（带 trap 异常清理且支持断网续跑幂等），
# 第 2 步安装依赖，第 3 步验证 SSH、克隆私有仓并部署桌面快捷脚本。

set -euo pipefail

STAGE1_ACTIVE=0
STAGING_DIR="${WA2_SETUP_STAGING_DIR:-/sdcard/Download/.wa2_sync_setup}"

# 第 1 步异常退出时立即删除中转目录中的私钥与整个中转目录，避免公共存储残留
cleanup_stage1_on_exit() {
  local exit_code="$?"
  trap - EXIT
  if [ "$STAGE1_ACTIVE" = "1" ] && [ -n "${STAGING_DIR:-}" ]; then
    rm -f "$STAGING_DIR/id_rsa" 2>/dev/null || true
    rm -rf "$STAGING_DIR" 2>/dev/null || true
  fi
  if [ "${WA2_NO_PAUSE:-0}" != "1" ] && [ -t 0 ]; then
    printf '\n'
    read -r -p "按回车键退出..." _ || true
  fi
  exit "$exit_code"
}

trap 'exit 130' INT
trap 'exit 143' TERM
trap cleanup_stage1_on_exit EXIT

main() {
  local setup_dir="${WA2_SETUP_DIR:-$HOME/.local/share/wa2-saves/setup}"
  local repo_dir="${WA2_REPO_DIR:-$HOME/.local/share/wa2-saves/repo}"
  local ssh_dir="$HOME/.ssh"
  local ssh_key="$ssh_dir/id_rsa"
  local known_hosts="$ssh_dir/known_hosts"
  local config_file="${WA2_CONFIG_FILE:-$HOME/.config/wa2-sync/config.env}"
  local shortcuts_dir="${WA2_SHORTCUTS_DIR:-$HOME/.shortcuts}"

  local required_scripts=(
    "wa2-sync-common.sh"
    "termux-bootstrap.sh"
    "WA2-拉取存档.sh"
    "WA2-上传存档.sh"
  )

  # 第 1 步：联网前先转移私钥并立即清空公共中转目录（支持幂等续跑）
  if [ -d "$STAGING_DIR" ]; then
    STAGE1_ACTIVE=1
    printf '[WA2-Bootstrap] 第 1 步：转移私钥至 Termux 私有目录并清理中转目录...\n'
    mkdir -p "$ssh_dir" "$setup_dir"
    chmod 700 "$ssh_dir"

    if [ -f "$STAGING_DIR/id_rsa" ]; then
      mv -f "$STAGING_DIR/id_rsa" "$ssh_key"
      chmod 600 "$ssh_key"
    elif [ ! -f "$ssh_key" ]; then
      printf '[WA2-Bootstrap][错误] 中转目录缺少私钥 id_rsa\n' >&2
      return 1
    fi

    if [ -f "$STAGING_DIR/known_hosts" ]; then
      mv -f "$STAGING_DIR/known_hosts" "$known_hosts"
      chmod 644 "$known_hosts"
    elif [ ! -f "$known_hosts" ]; then
      printf '[WA2-Bootstrap][错误] 中转目录缺少 known_hosts\n' >&2
      return 1
    fi

    local script_name
    for script_name in "${required_scripts[@]}"; do
      if [ ! -f "$STAGING_DIR/$script_name" ]; then
        printf '[WA2-Bootstrap][错误] 中转目录缺少脚本: %s\n' "$script_name" >&2
        return 1
      fi
      cp -f "$STAGING_DIR/$script_name" "$setup_dir/$script_name"
      chmod 700 "$setup_dir/$script_name"
    done

    if [ -f "$STAGING_DIR/config.env.template" ]; then
      cp -f "$STAGING_DIR/config.env.template" "$setup_dir/config.env.template"
    fi

    # 第 1 步完成后立即彻底删除公共存储中转目录
    rm -rf "$STAGING_DIR"
    STAGE1_ACTIVE=0
    printf '[WA2-Bootstrap] 私钥已移入 %s，公共中转目录已清除。\n' "$ssh_key"
  elif [ -f "$ssh_key" ] && [ -f "$known_hosts" ]; then
    printf '[WA2-Bootstrap] 检测到私钥与 known_hosts 已在私有目录就位，幂等跳过第 1 步直接续跑。\n'
    chmod 700 "$ssh_dir" 2>/dev/null || true
    chmod 600 "$ssh_key" 2>/dev/null || true
    chmod 644 "$known_hosts" 2>/dev/null || true
    mkdir -p "$setup_dir"
  else
    printf '[WA2-Bootstrap][错误] 未找到中转目录 %s，且 %s 尚未就绪。\n' "$STAGING_DIR" "$ssh_key" >&2
    printf '[WA2-Bootstrap][提示] 请先在 PC 运行 node scripts/setup-android.mjs 推送初始化包。\n' >&2
    return 1
  fi

  # 第 2 步：安装 Termux 运行依赖（支持断网后从私有 setup 目录安全重跑）
  printf '[WA2-Bootstrap] 第 2 步：安装依赖 (git openssh coreutils jq)...\n'
  if command -v pkg >/dev/null 2>&1; then
    pkg update -y
    pkg install -y git openssh coreutils jq
  fi

  local dep
  for dep in git ssh jq sha256sum; do
    if ! command -v "$dep" >/dev/null 2>&1; then
      printf '[WA2-Bootstrap][错误] 缺少必需命令: %s\n' "$dep" >&2
      return 1
    fi
  done

  # 加载公共库与生成配置文件
  local common_lib="${WA2_COMMON_LIB:-$setup_dir/wa2-sync-common.sh}"
  if [ ! -f "$common_lib" ]; then
    printf '[WA2-Bootstrap][错误] 找不到公共函数库: %s\n' "$common_lib" >&2
    return 1
  fi
  # shellcheck disable=SC1090
  source "$common_lib"

  mkdir -p "$(dirname "$config_file")"
  if [ ! -f "$config_file" ]; then
    if [ -f "$setup_dir/config.env.template" ]; then
      cp -f "$setup_dir/config.env.template" "$config_file"
    else
      cat > "$config_file" <<EOF
REMOTE_URL="git@gitee.com:your-username/wa2-saves.git"
BRANCH="main"
SAVE_DIR="/sdcard/Documents/WA2Drama/save/WHITE ALBUM2 Extended Edition"
BACKUP_ROOT="/sdcard/Documents/WA2Drama"
SSH_KEY="\$HOME/.ssh/id_rsa"
KNOWN_HOSTS="\$HOME/.ssh/known_hosts"
GIT_AUTHOR_NAME="YourName"
GIT_AUTHOR_EMAIL="you@example.com"
AUTO_LAUNCH_GAME="0"
KEEP_BACKUPS="10"
EOF
    fi
  fi

  WA2_CONFIG_FILE="$config_file"
  WA2_REPO_DIR="$repo_dir"
  wa2_load_config

  # 第 3 步：验证 SSH 连通性、克隆私有仓并部署桌面快捷脚本
  printf '[WA2-Bootstrap] 第 3 步：校验 SSH 并同步私有存档仓库...\n'
  if [ "${WA2_GIT_SSH_DISABLE:-0}" != "1" ]; then
    local ssh_out=""
    local ssh_clean=""
    local ssh_rc=0
    local esc=""
    esc="$(printf '\033')"
    ssh_out="$(ssh -T -i "$SSH_KEY" -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=yes -o "UserKnownHostsFile=\"$KNOWN_HOSTS\"" -o ConnectTimeout=15 git@gitee.com 2>&1)" || ssh_rc=$?
    ssh_clean="$(printf '%s' "$ssh_out" | LC_ALL=C sed -E "s:${esc}\[[0-9;?]*[ -/]*[@-~]::g")"
    if { [ "$ssh_rc" -ne 0 ] && [ "$ssh_rc" -ne 1 ]; } || [[ "$ssh_clean" != *"successfully authenticated"* ]]; then
      wa2_err "SSH 连通性验证失败 (退出码 ${ssh_rc}): $ssh_clean"
      wa2_info "私钥已安全保存在 $SSH_KEY，恢复网络后可直接重跑: bash \"$setup_dir/termux-bootstrap.sh\""
      return 1
    fi
    wa2_info "Gitee SSH 验证通过。"
  fi

  mkdir -p "$(dirname "$REPO_DIR")"
  if [ ! -d "$REPO_DIR/.git" ]; then
    rm -rf "$REPO_DIR"
    wa2_git_raw clone --branch "$BRANCH" --single-branch "$REMOTE_URL" "$REPO_DIR"
  else
    wa2_git fetch origin "$BRANCH"
    wa2_git checkout -f -B "$BRANCH" "origin/$BRANCH"
    wa2_git clean -fd
  fi

  mkdir -p "$shortcuts_dir"
  cp -f "$setup_dir/WA2-拉取存档.sh" "$shortcuts_dir/WA2-拉取存档.sh"
  cp -f "$setup_dir/WA2-上传存档.sh" "$shortcuts_dir/WA2-上传存档.sh"
  chmod +x "$shortcuts_dir/WA2-拉取存档.sh" "$shortcuts_dir/WA2-上传存档.sh"

  wa2_info "初始化完成！桌面快捷脚本已部署到: $shortcuts_dir"
  wa2_info "请确认已完成以下手机授权："
  wa2_info "  1. 执行 termux-setup-storage 并授予「所有文件访问权限」；"
  wa2_info "  2. 为 Termux 授予「显示在其他应用上层 / 后台弹出界面」权限；"
  wa2_info "  3. 在桌面添加 Termux:Widget 1x1 快捷图标；"
  wa2_info "  4. 可在 PC 运行 node scripts/setup-android.mjs --verify-clean 复核无残留。"
}

main "$@"
