#!/data/data/com.termux/files/usr/bin/env bash
# Termux:Widget 桌面快捷脚本：从云端安全拉取《白色相簿2》存档到手机。
# 严格仅覆写顶层 *.sav，覆写前滚动备份并校验 SHA-256，校验失败自动回滚。

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
COMMON_LIB="${WA2_COMMON_LIB:-$HOME/.local/share/wa2-saves/setup/wa2-sync-common.sh}"
if [ ! -f "$COMMON_LIB" ] && [ -f "$SCRIPT_DIR/../wa2-sync-common.sh" ]; then
  COMMON_LIB="$SCRIPT_DIR/../wa2-sync-common.sh"
fi
if [ ! -f "$COMMON_LIB" ]; then
  printf '[WA2-Pull][错误] 找不到公共函数库 wa2-sync-common.sh\n' >&2
  exit 1
fi
# shellcheck disable=SC1090
source "$COMMON_LIB"

trap 'wa2_pause' EXIT

# 检查本地存档最近修改时间，避免游戏刚在写档时发生竞态
check_recent_mtime_guard() {
  local guard_sec="${WA2_MTIME_GUARD_SEC:-5}"
  local wait_sec="${WA2_MTIME_WAIT_SEC:-3}"
  if [ "$guard_sec" -le 0 ]; then
    return 0
  fi

  local files now mtime age recent
  for _ in 1 2; do
    files="$(wa2_list_sav_files "$SAVE_DIR")"
    [ -z "$files" ] && return 0
    now="$(date +%s)"
    recent=0
    local name size
    while IFS= read -r name; do
      [ -z "$name" ] && continue
      read -r size mtime <<< "$(wa2_stat_size_mtime "$SAVE_DIR/$name")"
      age=$((now - mtime))
      if [ "$age" -lt "$guard_sec" ]; then
        recent=1
        break
      fi
    done <<< "$files"

    if [ "$recent" -eq 0 ]; then
      return 0
    fi
    wa2_info "检测到存档在 ${guard_sec} 秒内有写入，等待 ${wait_sec} 秒后复检..."
    sleep "$wait_sec"
  done
}

# 将私有仓 saves/*.sav 覆写到 SAVE_DIR，移除已删旧槽位，绝不动 .ini/.dat
apply_remote_saves() {
  local remote_saves_dir="$REPO_DIR/saves"
  local remote_files
  remote_files="$(wa2_list_sav_files "$remote_saves_dir")"
  if [ -z "$remote_files" ]; then
    wa2_err "镜像仓 saves/ 校验为空，中止覆盖"
    return 1
  fi

  local keep_lower=$'\n'
  local name lower_name
  while IFS= read -r name; do
    [ -z "$name" ] && continue
    cp -f "$remote_saves_dir/$name" "$SAVE_DIR/$name" || return 1
    lower_name="$(printf '%s' "$name" | tr '[:upper:]' '[:lower:]')"
    keep_lower="${keep_lower}${lower_name}"$'\n'
  done <<< "$remote_files"

  # 仅移除不在远端快照中的旧 *.sav，严格保留 .ini/.dat
  local local_files
  local_files="$(wa2_list_sav_files "$SAVE_DIR")"
  while IFS= read -r name; do
    [ -z "$name" ] && continue
    lower_name="$(printf '%s' "$name" | tr '[:upper:]' '[:lower:]')"
    if [[ "$keep_lower" != *$'\n'"$lower_name"$'\n'* ]]; then
      rm -f "$SAVE_DIR/$name" || return 1
    fi
  done <<< "$local_files"

  return 0
}

# 逐文件终验目标目录 *.sav 与私有仓 saves/ 的 SHA-256 及文件集合一致
verify_applied_saves() {
  local remote_saves_dir="$REPO_DIR/saves"
  local remote_files
  remote_files="$(wa2_list_sav_files "$remote_saves_dir")"
  if [ -z "$remote_files" ]; then
    return 1
  fi

  local expected_lower=$'\n'
  local name lower_name src_sha dst_sha
  while IFS= read -r name; do
    [ -z "$name" ] && continue
    if [ ! -f "$SAVE_DIR/$name" ]; then
      wa2_err "终验失败：目标缺少文件 $name"
      return 1
    fi
    src_sha="$(wa2_sha256 "$remote_saves_dir/$name")"
    dst_sha="$(wa2_sha256 "$SAVE_DIR/$name")"
    if [ -z "$src_sha" ] || [ "$src_sha" != "$dst_sha" ]; then
      wa2_err "SHA-256 校验失败: $name"
      return 1
    fi
    lower_name="$(printf '%s' "$name" | tr '[:upper:]' '[:lower:]')"
    expected_lower="${expected_lower}${lower_name}"$'\n'
  done <<< "$remote_files"

  local local_files
  local_files="$(wa2_list_sav_files "$SAVE_DIR")"
  while IFS= read -r name; do
    [ -z "$name" ] && continue
    lower_name="$(printf '%s' "$name" | tr '[:upper:]' '[:lower:]')"
    if [[ "$expected_lower" != *$'\n'"$lower_name"$'\n'* ]]; then
      wa2_err "终验失败：目标目录存在多余存档 $name"
      return 1
    fi
  done <<< "$local_files"

  return 0
}

main() {
  wa2_load_config

  # 1. 只读校验存档目录与权限，绝不在游戏目录创建探测文件
  if ! { test -d "$SAVE_DIR" && test -r "$SAVE_DIR" && test -w "$SAVE_DIR"; }; then
    wa2_err "无法读写手机存档目录: $SAVE_DIR"
    wa2_err "请在 Termux 执行 termux-setup-storage，并在系统设置授予「所有文件访问权限」。"
    return 1
  fi

  if [ ! -d "$REPO_DIR/.git" ]; then
    wa2_err "私有仓库未初始化: $REPO_DIR，请先运行 termux-bootstrap.sh"
    return 1
  fi

  # 2. 退出提醒与最近写入保护
  wa2_info "请确认《白色相簿2》已完全退出后台，避免存档被游戏覆盖。"
  check_recent_mtime_guard

  # 3. 拉取远端并前置校验 saves/ 白名单（拦截 D3D.ini / 软链 / 空目录）
  wa2_info "正在从云端拉取最新进度 ($BRANCH)..."
  wa2_git fetch origin "$BRANCH"
  if ! wa2_validate_remote_saves_tree "origin/$BRANCH"; then
    wa2_err "远端存档前置白名单校验未通过，已中止，本地存档未受影响。"
    return 1
  fi

  # 4. 覆盖前备份当前手机 *.sav 并校验 SHA-256
  wa2_info "正在备份当前手机存档并校验完整性..."
  if ! wa2_create_verified_backup "$SAVE_DIR" "$BACKUP_ROOT"; then
    wa2_err "覆盖前备份校验失败，已中止，本地存档未受影响。"
    return 1
  fi
  local backup_dir="$WA2_LAST_BACKUP_DIR"

  # 5. 记录私有仓原 HEAD，再切齐私有仓并覆写 *.sav（任何异常或后续终验失败均同步回滚存档与私有仓）
  local prev_repo_head
  prev_repo_head="$(wa2_git rev-parse --verify HEAD 2>/dev/null || true)"

  wa2_git checkout -f -B "$BRANCH" "origin/$BRANCH"
  wa2_git clean -fd

  local copy_failed=0
  if ! apply_remote_saves; then
    copy_failed=1
  fi

  # 自动化测试注入点：在覆写完成后、第 6 步 SHA-256 终验前模拟目标篡改
  if [ "$copy_failed" -eq 0 ] && [ -n "${WA2_TEST_AFTER_COPY_HOOK:-}" ]; then
    eval "$WA2_TEST_AFTER_COPY_HOOK"
  fi

  # 6. 逐文件 SHA-256 终验；失败立即从本次备份完整回滚旧档并还原私有仓 HEAD，保留本次备份不清理
  if [ "$copy_failed" -ne 0 ] || ! verify_applied_saves; then
    wa2_err "覆写或 SHA-256 校验失败，正在从本次备份回滚旧存档并还原私有仓基线..."
    wa2_restore_from_backup "$backup_dir" "$SAVE_DIR" || wa2_err "回滚过程出现异常，请从备份目录手动恢复: $backup_dir"
    wa2_reset_repo_to_ref "$prev_repo_head" || wa2_err "还原私有仓 HEAD 失败，请稍后重新拉取确认状态"
    if [ -n "$backup_dir" ]; then
      wa2_err "已完成回滚，本次备份已保留于: $backup_dir"
    fi
    return 1
  fi

  # 7. 仅在终验全部通过后执行滚动清理，保留最新 KEEP_BACKUPS 份
  wa2_prune_old_backups "$BACKUP_ROOT" "$KEEP_BACKUPS"

  # 8. 输出拉取摘要与可选启动游戏
  local source_device="unknown"
  local updated_at="未知"
  if [ -f "$REPO_DIR/manifest.json" ]; then
    source_device="$(wa2_jq -r '.sourceDevice // "unknown"' "$REPO_DIR/manifest.json" 2>/dev/null || printf 'unknown')"
    updated_at="$(wa2_jq -r '.updatedAt // "未知"' "$REPO_DIR/manifest.json" 2>/dev/null || printf '未知')"
  fi

  local synced_list
  synced_list="$(wa2_list_sav_files "$SAVE_DIR" | tr '\n' ' ')"
  wa2_info "拉取成功！"
  wa2_info "  来源设备: $source_device"
  wa2_info "  提交时间: $updated_at"
  wa2_info "  同步文件: ${synced_list}"
  if [ -n "$backup_dir" ]; then
    wa2_info "  本地备份: $backup_dir"
  fi

  if [ "${AUTO_LAUNCH_GAME:-0}" = "1" ]; then
    wa2_info "正在尝试启动《白色相簿2》..."
    if ! am start --user 0 -n com.wa2drama/com.winlator.MainActivity >/dev/null 2>&1; then
      wa2_info "自动启动游戏未成功，请手动从桌面打开游戏（存档已同步成功）。"
    fi
  fi
}

main "$@"
