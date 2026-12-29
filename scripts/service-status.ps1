#Requires -Version 5.1
<#
.SYNOPSIS
只读查询 WA2SaveSync Windows 服务状态、state.json 同步摘要、互斥锁与最新日志。
#>

[CmdletBinding()]
param(
    [string]$ServiceName = "WA2SaveSync",
    [string]$WorkspaceRoot = (Split-Path -Parent $PSScriptRoot),
    [int]$TailLines = 30
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

# 安全读取 JSON 反序列化对象的可选属性，避免 StrictMode 抛 PropertyNotFoundException
function Get-JsonProperty {
    param(
        [Parameter(Mandatory = $false)]$Obj,
        [Parameter(Mandatory = $true)][string]$Name,
        [Parameter(Mandatory = $false)]$Default = $null
    )
    if ($null -eq $Obj) {
        return $Default
    }
    $prop = $Obj.PSObject.Properties[$Name]
    if ($null -eq $prop) {
        return $Default
    }
    return $prop.Value
}

if ($TailLines -lt 1) {
    $TailLines = 30
}

$resolvedWorkspace = (Resolve-Path -LiteralPath $WorkspaceRoot).Path
$runtimeDir = Join-Path $resolvedWorkspace ".runtime"
$configPath = Join-Path $runtimeDir "config.json"
$stateFile = Join-Path $runtimeDir "state.json"
$lockFile = Join-Path $runtimeDir "sync.lock"
$logDir = Join-Path $runtimeDir "logs"

if (Test-Path -LiteralPath $configPath) {
    try {
        $cfg = Get-Content -LiteralPath $configPath -Raw -Encoding UTF8 | ConvertFrom-Json
        $cfgStateFile = Get-JsonProperty -Obj $cfg -Name "stateFile"
        $cfgLockFile = Get-JsonProperty -Obj $cfg -Name "lockFile"
        $cfgLogDir = Get-JsonProperty -Obj $cfg -Name "logDir"
        if ($cfgStateFile) { $stateFile = [string]$cfgStateFile }
        if ($cfgLockFile) { $lockFile = [string]$cfgLockFile }
        if ($cfgLogDir) { $logDir = [string]$cfgLogDir }
    } catch {
        Write-Warning "读取 $configPath 失败，回退默认 .runtime 路径。"
    }
}

Write-Host "=== Windows 服务状态 ($ServiceName) ==="
$svc = Get-Service -Name $ServiceName -ErrorAction SilentlyContinue
if (-not $svc) {
    Write-Host "状态: 未安装"
} else {
    $cim = Get-CimInstance -ClassName Win32_Service -Filter "Name='$ServiceName'" -ErrorAction SilentlyContinue
    Write-Host "显示名: $($svc.DisplayName)"
    Write-Host "运行状态: $($svc.Status)"
    if ($cim) {
        Write-Host "启动类型: $($cim.StartMode)"
        Write-Host "运行账户: $($cim.StartName)"
        Write-Host "进程 PID: $($cim.ProcessId)"
    }
}

Write-Host ""
Write-Host "=== 互斥锁状态 ==="
if (Test-Path -LiteralPath $lockFile) {
    try {
        $lockObj = Get-Content -LiteralPath $lockFile -Raw -Encoding UTF8 | ConvertFrom-Json
        $lockPid = Get-JsonProperty -Obj $lockObj -Name "pid" -Default "未知"
        $lockCmd = Get-JsonProperty -Obj $lockObj -Name "command" -Default "未知"
        $lockStarted = Get-JsonProperty -Obj $lockObj -Name "startedAt" -Default "未知"
        Write-Host "锁文件存在: $lockFile (PID=$lockPid, command=$lockCmd, startedAt=$lockStarted)"
    } catch {
        Write-Host "锁文件存在（内容不可解析）: $lockFile"
    }
} else {
    Write-Host "无活跃锁文件"
}

Write-Host ""
Write-Host "=== 同步状态快照 ($stateFile) ==="
if (-not (Test-Path -LiteralPath $stateFile)) {
    Write-Host "尚未生成 state.json"
} else {
    try {
        $state = Get-Content -LiteralPath $stateFile -Raw -Encoding UTF8 | ConvertFrom-Json
        $statusVal = Get-JsonProperty -Obj $state -Name "status" -Default "未知"
        $updatedAtVal = Get-JsonProperty -Obj $state -Name "updatedAt" -Default "无"
        $lastCommitVal = Get-JsonProperty -Obj $state -Name "lastCommitSha" -Default "无"
        $lastMessageVal = Get-JsonProperty -Obj $state -Name "lastMessage"
        Write-Host "同步状态: $statusVal"
        Write-Host "更新时间: $updatedAtVal"
        Write-Host "最近提交: $lastCommitVal"
        if ($lastMessageVal) {
            Write-Host "最近说明: $lastMessageVal"
        }

        $sshCheck = Get-JsonProperty -Obj $state -Name "sshCheck"
        if ($sshCheck) {
            $sshOk = Get-JsonProperty -Obj $sshCheck -Name "ok" -Default "未知"
            $sshErr = Get-JsonProperty -Obj $sshCheck -Name "errorCode" -Default "未知"
            $sshCheckedAt = Get-JsonProperty -Obj $sshCheck -Name "checkedAt" -Default "未知"
            $sshPid = Get-JsonProperty -Obj $sshCheck -Name "pid" -Default "未知"
            $sshKeyPath = Get-JsonProperty -Obj $sshCheck -Name "keyPath"
            $sshMsg = Get-JsonProperty -Obj $sshCheck -Name "message"
            Write-Host "SSH 自检: ok=$sshOk, errorCode=$sshErr, checkedAt=$sshCheckedAt, pid=$sshPid"
            if ($sshKeyPath) {
                Write-Host "SSH 私钥路径: $sshKeyPath"
            }
            if ($sshMsg) {
                Write-Host "SSH 说明: $sshMsg"
            }
        }

        $suppression = Get-JsonProperty -Obj $state -Name "conflictSuppression"
        if ($suppression) {
            $supRemote = Get-JsonProperty -Obj $suppression -Name "remoteHeadSha" -Default "未知"
            $supLocal = Get-JsonProperty -Obj $suppression -Name "localSnapshotHash" -Default "未知"
            Write-Host "冲突抑制: remoteHead=$supRemote, localHash=$supLocal"
        }

        $remoteSummary = Get-JsonProperty -Obj $state -Name "remoteSummary"
        if ($remoteSummary) {
            $remSource = Get-JsonProperty -Obj $remoteSummary -Name "sourceDevice" -Default "unknown"
            $remUpdated = Get-JsonProperty -Obj $remoteSummary -Name "updatedAt" -Default "未知"
            $remSha = Get-JsonProperty -Obj $remoteSummary -Name "remoteHeadSha" -Default "未知"
            Write-Host "远端摘要: source=$remSource, updatedAt=$remUpdated, sha=$remSha"
        }
    } catch {
        Write-Warning "解析 state.json 失败: $($_.Exception.Message)"
    }
}

Write-Host ""
Write-Host "=== 最新日志（最多 $TailLines 行） ==="
$daemonLog = Join-Path $logDir "daemon.log"
if (Test-Path -LiteralPath $daemonLog) {
    Write-Host "--- daemon.log ---"
    Get-Content -LiteralPath $daemonLog -Tail $TailLines -Encoding UTF8
} else {
    Write-Host "尚无 daemon.log ($daemonLog)"
}

$stderrLog = Join-Path $logDir "nssm-stderr.log"
if ((Test-Path -LiteralPath $stderrLog) -and ((Get-Item -LiteralPath $stderrLog).Length -gt 0)) {
    Write-Host ""
    Write-Host "--- nssm-stderr.log ---"
    Get-Content -LiteralPath $stderrLog -Tail $TailLines -Encoding UTF8
}
