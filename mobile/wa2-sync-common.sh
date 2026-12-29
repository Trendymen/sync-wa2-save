#!/data/data/com.termux/files/usr/bin/env bash
# 手机端《白色相簿2》存档同步公共函数库。
# 封装配置读取、白名单遍历、双次稳定性校验、滚动备份回滚、jq 清单与隔离 Git/SSH 调用。

WA2_GITATTRIBUTES_CONTENT="*.sav binary -text -diff -merge"

# 输出信息日志
wa2_info() {
  printf '[WA2-Sync] %s\n' "$*"
}

# 输出错误日志到标准错误
wa2_err() {
  printf '[WA2-Sync][错误] %s\n' "$*" >&2
}

# 按 WA2_NO_PAUSE 决定退出前是否等待用户按回车
wa2_pause() {
  if [ "${WA2_NO_PAUSE:-0}" = "1" ]; then
    return 0
  fi
  if [ -t 0 ]; then
    printf '\n'
    read -r -p "按回车键关闭窗口..." _ || true
  fi
}

# 封装 jq 调用并剔除可能由 Windows jq 产生的 CR 字符
wa2_jq() {
  jq "$@" | tr -d '\r'
}

# POSIX 单引号安全转义，用于拼装 GIT_SSH_COMMAND
wa2_shell_quote() {
  local value="$1"
  printf "'%s'" "${value//\'/\'\\\'\'}"
}

# 加载手机端配置文件并应用环境变量覆盖与默认值
wa2_load_config() {
  local default_config="$HOME/.config/wa2-sync/config.env"
  WA2_CONFIG_PATH="${WA2_CONFIG_FILE:-$default_config}"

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
  REPO_DIR="$HOME/.local/share/wa2-saves/repo"

  if [ -f "$WA2_CONFIG_PATH" ]; then
    # shellcheck disable=SC1090
    source "$WA2_CONFIG_PATH"
  fi

  if [ -n "${WA2_REPO_DIR:-}" ]; then
    REPO_DIR="$WA2_REPO_DIR"
  fi

  if ! [[ "${KEEP_BACKUPS:-}" =~ ^[1-9][0-9]*$ ]]; then
    KEEP_BACKUPS="10"
  fi
}

# 构造隔离的 GIT_SSH_COMMAND，UserKnownHostsFile 内层双引号兼容含空格路径
wa2_build_ssh_command() {
  local key_quoted
  local known_hosts_opt
  key_quoted="$(wa2_shell_quote "$SSH_KEY")"
  known_hosts_opt="$(wa2_shell_quote "UserKnownHostsFile=\"$KNOWN_HOSTS\"")"
  printf 'ssh -i %s -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=yes -o %s -o ConnectTimeout=15 -o ServerAliveInterval=10 -o ServerAliveCountMax=2' \
    "$key_quoted" "$known_hosts_opt"
}

# 不带 -C 切换目录的隔离 Git 调用（用于 clone 等全局操作）
wa2_git_raw() {
  if [ "${WA2_GIT_SSH_DISABLE:-0}" = "1" ]; then
    git -c "user.name=$GIT_AUTHOR_NAME" -c "user.email=$GIT_AUTHOR_EMAIL" "$@"
  else
    local ssh_cmd
    ssh_cmd="$(wa2_build_ssh_command)"
    GIT_SSH_COMMAND="$ssh_cmd" git -c "user.name=$GIT_AUTHOR_NAME" -c "user.email=$GIT_AUTHOR_EMAIL" "$@"
  fi
}

# 在私有仓 REPO_DIR 内执行隔离 Git 命令
wa2_git() {
  if [ "${WA2_GIT_SSH_DISABLE:-0}" = "1" ]; then
    git -C "$REPO_DIR" -c "user.name=$GIT_AUTHOR_NAME" -c "user.email=$GIT_AUTHOR_EMAIL" "$@"
  else
    local ssh_cmd
    ssh_cmd="$(wa2_build_ssh_command)"
    GIT_SSH_COMMAND="$ssh_cmd" git -C "$REPO_DIR" -c "user.name=$GIT_AUTHOR_NAME" -c "user.email=$GIT_AUTHOR_EMAIL" "$@"
  fi
}

# 计算单个文件的 64 位小写 SHA-256 哈希
wa2_sha256() {
  local file_path="$1"
  sha256sum "$file_path" | awk '{print $1}' | sed 's/^\\//' | tr -d '\r'
}

# 读取单个文件的字节大小与秒级 mtime，输出 "<size> <mtime>"
wa2_stat_size_mtime() {
  local file_path="$1"
  stat -c '%s %Y' "$file_path" | tr -d '\r'
}

# 判断文件名是否符合顶层 *.sav 白名单（大小写不敏感，拒绝路径穿越与非法字符）
wa2_is_valid_sav_name() {
  local name="$1"
  if [ -z "$name" ] || [ "$name" = "." ] || [ "$name" = ".." ]; then
    return 1
  fi
  case "$name" in
    */*|*\\*|*..*|*:*|*\**|*\?*|*\"*|*\<*|*\>*|*\|*)
      return 1
      ;;
  esac
  local sav_regex='^[^\\/:*?"<>|[:cntrl:]]+\.[sS][aA][vV]$'
  if [[ "$name" =~ $sav_regex ]]; then
    return 0
  fi
  return 1
}

# 枚举目录第一层普通文件中的合法 *.sav 文件名（排除软链与子目录，按字节序排序）
wa2_list_sav_files() {
  local target_dir="$1"
  if [ ! -d "$target_dir" ]; then
    return 0
  fi

  local entries=()
  local item base
  while IFS= read -r -d '' item; do
    base="$(basename "$item")"
    if wa2_is_valid_sav_name "$base"; then
      entries+=("$base")
    fi
  done < <(find "$target_dir" -maxdepth 1 -type f -iname '*.sav' -print0)

  if [ "${#entries[@]}" -eq 0 ]; then
    return 0
  fi
  printf '%s\n' "${entries[@]}" | LC_ALL=C sort
}

# 前置校验远端 ref 下的 saves/ 树：仅允许顶层普通文件 *.sav 且至少 1 个
wa2_validate_remote_saves_tree() {
  local ref="$1"
  local tree_output
  tree_output="$(wa2_git ls-tree -r --full-tree "$ref" -- saves | tr -d '\r')"

  if [ -z "$tree_output" ]; then
    wa2_err "远端 saves/ 目录为空，没有可拉取的 *.sav 存档"
    return 1
  fi

  local count=0
  local lower_seen=$'\n'
  local line meta rel_path mode obj_type file_name lower_name

  while IFS= read -r line; do
    [ -z "$line" ] && continue
    meta="${line%%$'\t'*}"
    rel_path="${line#*$'\t'}"

    # 拒绝被 Git C-quote 转义的异常路径
    if [[ "$rel_path" == \"* ]]; then
      wa2_err "远端 saves/ 包含非法转义路径: $rel_path"
      return 1
    fi

    read -r mode obj_type _ <<< "$meta"
    if [ "$obj_type" != "blob" ] || { [ "$mode" != "100644" ] && [ "$mode" != "100755" ]; }; then
      wa2_err "远端 saves/ 包含非普通文件或符号链接 (${mode} ${obj_type}): $rel_path"
      return 1
    fi

    if [[ "$rel_path" != saves/* ]]; then
      wa2_err "远端条目不在 saves/ 目录下: $rel_path"
      return 1
    fi

    file_name="${rel_path#saves/}"
    if [[ "$file_name" == */* ]] || [[ "$file_name" == *".."* ]]; then
      wa2_err "远端 saves/ 仅允许顶层文件，拒绝子目录或路径穿越: $rel_path"
      return 1
    fi

    if ! wa2_is_valid_sav_name "$file_name"; then
      wa2_err "远端 saves/ 包含白名单之外的非法文件: $file_name"
      return 1
    fi

    lower_name="$(printf '%s' "$file_name" | tr '[:upper:]' '[:lower:]')"
    if [[ "$lower_seen" == *$'\n'"$lower_name"$'\n'* ]]; then
      wa2_err "远端 saves/ 存在大小写不敏感重名碰撞: $file_name"
      return 1
    fi
    lower_seen="${lower_seen}${lower_name}"$'\n'
    count=$((count + 1))
  done <<< "$tree_output"

  if [ "$count" -lt 1 ]; then
    wa2_err "远端 saves/ 目录为空，没有可拉取的 *.sav 存档"
    return 1
  fi

  # 若远端包含 manifest.json，用 jq 核验其结构合法性
  if wa2_git cat-file -e "$ref:manifest.json" 2>/dev/null; then
    if ! wa2_git show "$ref:manifest.json" | wa2_jq -e 'type == "object" and .schemaVersion == 1' >/dev/null 2>&1; then
      wa2_err "远端 manifest.json 格式非法"
      return 1
    fi
  fi

  return 0
}

# 读取目录顶层 *.sav 的完整快照（每行格式：文件名|大小|mtime|sha256）
wa2_snapshot_sav_dir() {
  local target_dir="$1"
  local files
  files="$(wa2_list_sav_files "$target_dir")"
  if [ -z "$files" ]; then
    return 0
  fi

  local name full_path size mtime sha
  while IFS= read -r name; do
    [ -z "$name" ] && continue
    full_path="$target_dir/$name"
    if [ ! -f "$full_path" ]; then
      return 1
    fi
    read -r size mtime <<< "$(wa2_stat_size_mtime "$full_path")"
    sha="$(wa2_sha256 "$full_path")"
    printf '%s|%s|%s|%s\n' "$name" "$size" "$mtime" "$sha"
  done <<< "$files"
}

# 双次快照稳定性校验：空目录返回 2，持续变动超重试返回 3，稳定返回 0
wa2_wait_stable_snapshot() {
  local target_dir="$1"
  local interval_sec="${WA2_STABILITY_INTERVAL_SEC:-1}"
  local max_retries="${WA2_STABILITY_MAX_RETRIES:-3}"
  WA2_STABLE_SNAPSHOT=""

  if [ ! -d "$target_dir" ]; then
    wa2_err "存档目录不存在: $target_dir"
    return 2
  fi

  local attempt snap1 snap2
  for ((attempt = 1; attempt <= max_retries; attempt += 1)); do
    snap1="$(wa2_snapshot_sav_dir "$target_dir")" || snap1=""
    if [ -z "$snap1" ]; then
      wa2_err "空目录熔断：未找到任何顶层 *.sav 存档文件"
      return 2
    fi

    sleep "$interval_sec"
    if [ -n "${WA2_TEST_STABILITY_HOOK:-}" ]; then
      eval "$WA2_TEST_STABILITY_HOOK"
    fi

    snap2="$(wa2_snapshot_sav_dir "$target_dir")" || snap2=""
    if [ -z "$snap2" ]; then
      wa2_err "空目录熔断：复检时未找到任何顶层 *.sav 存档文件"
      return 2
    fi

    if [ "$snap1" = "$snap2" ]; then
      WA2_STABLE_SNAPSHOT="$snap2"
      return 0
    fi
    wa2_info "检测到存档仍在写入或变动，等待稳定重试 (${attempt}/${max_retries})..."
  done

  wa2_err "存档持续变动或仍在写入，连续 ${max_retries} 次稳定性校验未通过，拒绝提交半写入文件"
  return 3
}

# 生成唯一备份目录名 save_backup_YYYYMMDD_HHMMSS 并独占创建
wa2_create_unique_backup_dir() {
  local backup_root="$1"
  mkdir -p "$backup_root"

  local base_epoch offset ts candidate
  base_epoch="$(date +%s)"
  for ((offset = 0; offset < 60; offset += 1)); do
    ts="$(date -d "@$((base_epoch + offset))" +%Y%m%d_%H%M%S 2>/dev/null || date +%Y%m%d_%H%M%S)"
    candidate="$backup_root/save_backup_${ts}"
    if mkdir "$candidate" 2>/dev/null; then
      printf '%s\n' "$candidate"
      return 0
    fi
    if [ "$offset" -eq 0 ] && ! date -d "@$base_epoch" +%s >/dev/null 2>&1; then
      sleep 1
    fi
  done

  wa2_err "无法创建唯一时间戳备份目录"
  return 1
}

# 覆盖前备份本地顶层 *.sav 并逐文件校验 SHA-256，结果写入 WA2_LAST_BACKUP_DIR
wa2_create_verified_backup() {
  local save_dir="$1"
  local backup_root="$2"
  WA2_LAST_BACKUP_DIR=""

  local files
  files="$(wa2_list_sav_files "$save_dir")"
  if [ -z "$files" ]; then
    return 0
  fi

  local backup_dir
  backup_dir="$(wa2_create_unique_backup_dir "$backup_root")" || return 1

  local name src_file dst_file src_sha dst_sha
  while IFS= read -r name; do
    [ -z "$name" ] && continue
    src_file="$save_dir/$name"
    dst_file="$backup_dir/$name"
    if ! cp -f "$src_file" "$dst_file"; then
      rm -rf "$backup_dir"
      wa2_err "备份复制失败: $name"
      return 1
    fi
    src_sha="$(wa2_sha256 "$src_file")"
    dst_sha="$(wa2_sha256 "$dst_file")"
    if [ -z "$src_sha" ] || [ "$src_sha" != "$dst_sha" ]; then
      rm -rf "$backup_dir"
      wa2_err "备份 SHA-256 校验失败: $name"
      return 1
    fi
  done <<< "$files"

  WA2_LAST_BACKUP_DIR="$backup_dir"
  return 0
}

# 从已校验的本次备份恢复 *.sav，并清除不在备份中的远端新增 *.sav（绝不动 .ini/.dat）
wa2_restore_from_backup() {
  local backup_dir="$1"
  local save_dir="$2"
  local keep_lower=$'\n'
  local name lower_name src_file dst_file src_sha dst_sha

  if [ -n "$backup_dir" ] && [ -d "$backup_dir" ]; then
    local backup_files
    backup_files="$(wa2_list_sav_files "$backup_dir")" || return 1
    while IFS= read -r name; do
      [ -z "$name" ] && continue
      src_file="$backup_dir/$name"
      dst_file="$save_dir/$name"
      cp -f "$src_file" "$dst_file" || {
        wa2_err "回滚复制失败: $name"
        return 1
      }
      src_sha="$(wa2_sha256 "$src_file")" || return 1
      dst_sha="$(wa2_sha256 "$dst_file")" || return 1
      if [ -z "$src_sha" ] || [ -z "$dst_sha" ] || [ "$src_sha" != "$dst_sha" ]; then
        wa2_err "回滚文件校验异常: $name"
        return 1
      fi
      lower_name="$(printf '%s' "$name" | tr '[:upper:]' '[:lower:]')"
      keep_lower="${keep_lower}${lower_name}"$'\n'
    done <<< "$backup_files"
  fi

  # 移除不在本次备份中的远端新增 *.sav
  local current_files
  current_files="$(wa2_list_sav_files "$save_dir")" || return 1
  while IFS= read -r name; do
    [ -z "$name" ] && continue
    lower_name="$(printf '%s' "$name" | tr '[:upper:]' '[:lower:]')"
    if [[ "$keep_lower" != *$'\n'"$lower_name"$'\n'* ]]; then
      rm -f "$save_dir/$name" || {
        wa2_err "回滚删除新增存档失败: $name"
        return 1
      }
    fi
  done <<< "$current_files"

  return 0
}

# 将私有仓还原到指定 commit SHA；若原为 unborn HEAD 则清理分支引用与工作区
wa2_reset_repo_to_ref() {
  local prev_head="${1:-}"
  if [ -n "$prev_head" ]; then
    wa2_git reset --hard "$prev_head" || return 1
    wa2_git clean -fd || return 1
  else
    wa2_git update-ref -d "refs/heads/$BRANCH" 2>/dev/null || true
    wa2_git rm -rf --cached --ignore-unmatch . >/dev/null 2>&1 || true
    wa2_git clean -fd || return 1
  fi
  return 0
}

# 核对私有仓暂存区全部新增/修改路径均命中白名单（允许纯删除历史污染文件）
wa2_verify_staged_whitelist() {
  local staged_lines
  staged_lines="$(wa2_git diff --cached --name-status | tr -d '\r')" || return 1
  if [ -z "$staged_lines" ]; then
    return 0
  fi

  local line status path1 path2 target_path file_name
  while IFS=$'\t' read -r status path1 path2; do
    [ -z "$status" ] && continue
    if [ "$status" = "D" ]; then
      continue
    fi
    target_path="$path1"
    if [[ "$status" == R* ]] || [[ "$status" == C* ]]; then
      target_path="$path2"
    fi
    if [ "$target_path" = ".gitattributes" ] || [ "$target_path" = "manifest.json" ]; then
      continue
    fi
    if [[ "$target_path" == saves/* ]]; then
      file_name="${target_path#saves/}"
      if [[ "$file_name" != */* ]] && wa2_is_valid_sav_name "$file_name"; then
        continue
      fi
    fi
    wa2_err "暂存区发现白名单外文件 (${status}): $target_path"
    return 1
  done <<< "$staged_lines"

  return 0
}

# 滚动清理受管备份目录：仅匹配 ^save_backup_\d{8}_\d{4}(\d{2})?$，保留最新 KEEP_BACKUPS 份
wa2_prune_old_backups() {
  local backup_root="$1"
  local keep_count="${2:-10}"
  if [ ! -d "$backup_root" ]; then
    return 0
  fi
  if ! [[ "$keep_count" =~ ^[1-9][0-9]*$ ]]; then
    keep_count=10
  fi

  local records=()
  local dir_path base stamp digits
  while IFS= read -r -d '' dir_path; do
    base="$(basename "$dir_path")"
    if [[ "$base" =~ ^save_backup_([0-9]{8})_([0-9]{4})([0-9]{2})?$ ]]; then
      stamp="${base#save_backup_}"
      digits="${stamp//_/}"
      if [ "${#digits}" -eq 12 ]; then
        digits="${digits}00"
      fi
      records+=("${digits}"$'\t'"${base}")
    fi
  done < <(find "$backup_root" -maxdepth 1 -mindepth 1 -type d -print0)

  if [ "${#records[@]}" -le "$keep_count" ]; then
    return 0
  fi

  local sorted_list
  sorted_list="$(printf '%s\n' "${records[@]}" | LC_ALL=C sort -r)"
  local idx=0
  local row target_name
  while IFS= read -r row; do
    [ -z "$row" ] && continue
    idx=$((idx + 1))
    if [ "$idx" -gt "$keep_count" ]; then
      target_name="${row#*$'\t'}"
      rm -rf "${backup_root:?}/${target_name:?}"
    fi
  done <<< "$sorted_list"
}

# 使用 jq 在私有仓外的临时目录生成合法 manifest.json（不含路径或凭据，绝不在仓内留 .tmp）
wa2_generate_manifest() {
  local save_dir="$1"
  local output_file="$2"
  local source_device="${3:-android}"
  local updated_at
  updated_at="$(date -u +"%Y-%m-%dT%H:%M:%SZ")" || return 1

  local files
  files="$(wa2_list_sav_files "$save_dir")" || return 1

  local tmp_base="${TMPDIR:-/tmp}"
  mkdir -p "$tmp_base" || return 1
  local tmp_dir tmp_stream tmp_out
  tmp_dir="$(mktemp -d "${tmp_base%/}/wa2-manifest.XXXXXX")" || return 1
  tmp_stream="$tmp_dir/entries.ndjson"
  tmp_out="$tmp_dir/manifest.json"
  : > "$tmp_stream" || {
    rm -rf "$tmp_dir"
    return 1
  }

  local name full_path stat_out size mtime mtime_ms sha
  while IFS= read -r name; do
    [ -z "$name" ] && continue
    full_path="$save_dir/$name"
    stat_out="$(wa2_stat_size_mtime "$full_path")" || {
      rm -rf "$tmp_dir"
      return 1
    }
    read -r size mtime <<< "$stat_out" || {
      rm -rf "$tmp_dir"
      return 1
    }
    if [ -z "${size:-}" ] || [ -z "${mtime:-}" ] || ! [[ "$size" =~ ^[0-9]+$ ]] || ! [[ "$mtime" =~ ^[0-9]+$ ]]; then
      rm -rf "$tmp_dir"
      return 1
    fi
    mtime_ms=$((mtime * 1000))
    sha="$(wa2_sha256 "$full_path")" || {
      rm -rf "$tmp_dir"
      return 1
    }
    if [ -z "$sha" ]; then
      rm -rf "$tmp_dir"
      return 1
    fi
    if ! wa2_jq -n \
      --arg name "$name" \
      --argjson size "$size" \
      --arg sha "$sha" \
      --argjson mtimeMs "$mtime_ms" \
      '{($name): {size: $size, sha256: $sha, mtimeMs: $mtimeMs}}' >> "$tmp_stream"; then
      rm -rf "$tmp_dir"
      return 1
    fi
  done <<< "$files"

  if ! wa2_jq -s \
    --arg updatedAt "$updated_at" \
    --arg sourceDevice "$source_device" \
    '{schemaVersion: 1, updatedAt: $updatedAt, sourceDevice: $sourceDevice, files: (reduce .[] as $item ({}; . + $item))}' \
    "$tmp_stream" > "$tmp_out"; then
    rm -rf "$tmp_dir"
    return 1
  fi

  if ! cp -f "$tmp_out" "$output_file"; then
    rm -rf "$tmp_dir"
    return 1
  fi

  rm -rf "$tmp_dir"
  return 0
}
