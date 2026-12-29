#!/data/data/com.termux/files/usr/bin/env bash
# Termux:Widget 桌面快捷脚本：将手机《白色相簿2》存档安全上传到云端。
# 执行双次稳定性校验、空目录熔断、无强推冲突确认与推送失败回退。

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
COMMON_LIB="${WA2_COMMON_LIB:-$HOME/.local/share/wa2-saves/setup/wa2-sync-common.sh}"
if [ ! -f "$COMMON_LIB" ] && [ -f "$SCRIPT_DIR/../wa2-sync-common.sh" ]; then
  COMMON_LIB="$SCRIPT_DIR/../wa2-sync-common.sh"
fi
if [ ! -f "$COMMON_LIB" ]; then
  printf '[WA2-Push][错误] 找不到公共函数库 wa2-sync-common.sh\n' >&2
  exit 1
fi
# shellcheck disable=SC1090
source "$COMMON_LIB"

trap 'wa2_pause' EXIT

# 仅将顶层白名单 *.sav 镜像到私有仓 saves/，绝不带入 .ini/.dat 或子目录
mirror_saves_to_repo() {
  local target_saves="$REPO_DIR/saves"
  rm -rf "$target_saves" || return 1
  mkdir -p "$target_saves" || return 1

  local files
  files="$(wa2_list_sav_files "$SAVE_DIR")" || return 1
  if [ -z "$files" ]; then
    wa2_err "空目录熔断：镜像前未找到任何顶层 *.sav 文件"
    return 1
  fi

  local name
  while IFS= read -r name; do
    [ -z "$name" ] && continue
    cp -f "$SAVE_DIR/$name" "$target_saves/$name" || {
      wa2_err "镜像复制存档失败: $name"
      return 1
    }
  done <<< "$files"

  printf '%s\n' "$WA2_GITATTRIBUTES_CONTENT" > "$REPO_DIR/.gitattributes" || return 1
  wa2_generate_manifest "$SAVE_DIR" "$REPO_DIR/manifest.json" "android" || return 1
}

main() {
  wa2_load_config

  # 1. 退出提醒与目录只读检查
  wa2_info "请确认《白色相簿2》已完全退出后台，避免上传半写入存档。"
  if ! { test -d "$SAVE_DIR" && test -r "$SAVE_DIR"; }; then
    wa2_err "无法读取手机存档目录: $SAVE_DIR"
    wa2_err "请在 Termux 执行 termux-setup-storage，并在系统设置授予「所有文件访问权限」。"
    return 1
  fi

  if [ ! -d "$REPO_DIR/.git" ]; then
    wa2_err "私有仓库未初始化: $REPO_DIR，请先运行 termux-bootstrap.sh"
    return 1
  fi

  # 2. 双次快照稳定性校验与空目录熔断
  wa2_info "正在执行存档稳定性校验..."
  local stable_rc=0
  wa2_wait_stable_snapshot "$SAVE_DIR" || stable_rc=$?
  if [ "$stable_rc" -ne 0 ]; then
    return "$stable_rc"
  fi
  local initial_snapshot="$WA2_STABLE_SNAPSHOT"

  # 3. 记录初始私有仓基线，拉取远端并检查是否领先（严禁强推）
  local orig_head
  orig_head="$(wa2_git rev-parse --verify HEAD 2>/dev/null || true)"

  wa2_info "正在检查云端最新状态 ($BRANCH)..."
  wa2_git fetch origin "$BRANCH"

  local need_checkout_origin=0
  if [ -z "$orig_head" ] || ! wa2_git merge-base --is-ancestor "origin/$BRANCH" HEAD >/dev/null 2>&1; then
    local remote_source="unknown"
    local remote_time="未知"
    if wa2_git cat-file -e "origin/$BRANCH:manifest.json" 2>/dev/null; then
      remote_source="$(wa2_git show "origin/$BRANCH:manifest.json" | wa2_jq -r '.sourceDevice // "unknown"' 2>/dev/null || printf 'unknown')"
      remote_time="$(wa2_git show "origin/$BRANCH:manifest.json" | wa2_jq -r '.updatedAt // "未知"' 2>/dev/null || printf '未知')"
    fi

    wa2_info "检测到远端已有更新（来源: ${remote_source}，时间: ${remote_time}）。"
    wa2_info "[N] 取消上传（默认安全）/ [y] 以手机存档为准在远端历史之上创建新提交（保留历史，不强推）"
    local answer=""
    read -r -p "请选择 [y/N]: " answer || answer=""
    if [ "$answer" != "y" ] && [ "$answer" != "Y" ]; then
      wa2_info "已取消上传，云端存档保持不变。"
      return 2
    fi

    # 延迟到二次快照核对通过后再切齐 origin/main，避免中途取消污染本地 HEAD
    need_checkout_origin=1
  fi

  # 4. 二次快照核对：确保交互期间本地存档未再发生写入
  local current_snapshot
  current_snapshot="$(wa2_snapshot_sav_dir "$SAVE_DIR")"
  if [ "$current_snapshot" != "$initial_snapshot" ]; then
    wa2_err "上传过程中检测到本地存档发生变化，已中止以防提交半写入数据。"
    return 1
  fi

  # 清理私有仓既有未追踪杂项；确认需解冲突时以非强推方式切齐 origin/main
  if [ -n "$orig_head" ]; then
    wa2_git reset --hard HEAD
  fi
  wa2_git clean -fd

  if [ "$need_checkout_origin" -eq 1 ]; then
    wa2_git checkout -f -B "$BRANCH" "origin/$BRANCH"
    wa2_git clean -fd
  fi

  if ! mirror_saves_to_repo; then
    wa2_reset_repo_to_ref "$orig_head" || true
    return 1
  fi

  # 5. 检查存档内容差异与未推送本地提交
  local changed_saves head_sha remote_sha local_ahead=0
  changed_saves="$(wa2_git status --porcelain -- saves .gitattributes | tr -d '\r')"
  head_sha="$(wa2_git rev-parse --verify HEAD 2>/dev/null || true)"
  remote_sha="$(wa2_git rev-parse --verify "origin/$BRANCH" 2>/dev/null || true)"
  if [ -n "$head_sha" ] && [ "$head_sha" != "$remote_sha" ]; then
    local_ahead=1
  fi

  local file_summary
  file_summary="$(wa2_list_sav_files "$SAVE_DIR" | tr '\n' ',' | sed 's/,$//')"

  if [ -z "$changed_saves" ]; then
    wa2_git checkout -- manifest.json 2>/dev/null || true
    wa2_git clean -fd -- manifest.json 2>/dev/null || true
    if [ "$local_ahead" -eq 0 ]; then
      wa2_info "手机存档与云端一致，无需上传。"
      return 0
    fi
    wa2_info "检测到上次未推送的本地提交，继续推送至云端..."
  else
    # 仅暂存白名单路径并复核全部待提交条目，绝不带入未追踪杂项
    if ! wa2_git add -A -- saves .gitattributes manifest.json || ! wa2_verify_staged_whitelist; then
      wa2_err "暂存区白名单校验未通过，正在还原私有仓..."
      wa2_reset_repo_to_ref "$orig_head" || true
      return 1
    fi

    if ! wa2_git commit -m "sync(android): ${file_summary}"; then
      wa2_err "创建提交失败，正在还原私有仓..."
      wa2_reset_repo_to_ref "$orig_head" || true
      return 1
    fi
  fi

  # 6. 严禁 --force 推送；失败时立即回退私有仓回初始基线 orig_head
  wa2_info "正在推送存档至云端..."
  if ! wa2_git push origin "$BRANCH"; then
    wa2_err "推送失败，正在将私有仓重置回推前基线 (${orig_head:-unborn})..."
    wa2_reset_repo_to_ref "$orig_head" || true
    wa2_git fetch origin "$BRANCH" >/dev/null 2>&1 || true
    wa2_err "已恢复私有仓干净状态，请检查网络或先拉取最新存档后重试。"
    return 1
  fi

  local new_head
  new_head="$(wa2_git rev-parse --short HEAD)"
  wa2_info "上传成功！提交: ${new_head}，文件: ${file_summary}"
}

main "$@"
