#Requires -Version 5.1
<#
.SYNOPSIS
停止并卸载 WA2SaveSync Windows 服务。
默认保留 .runtime 数据，仅显式传 -Purge 时清理运行时目录。
#>

[CmdletBinding()]
param(
    [string]$ServiceName = "WA2SaveSync",
    [string]$WorkspaceRoot = (Split-Path -Parent $PSScriptRoot),
    [switch]$Elevate,
    [switch]$Purge
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

# 判断当前进程是否具备管理员权限
function Test-IsAdministrator {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $principal = [Security.Principal.WindowsPrincipal]::new($identity)
    return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

# 将参数数组转为安全的 Windows 命令行参数字符串
function Format-ProcessArguments {
    param([string[]]$ArgList)
    $quoted = foreach ($arg in $ArgList) {
        if ($arg -match '[\s"]') {
            '"' + ($arg -replace '(\\*)"', '$1$1\"' -replace '(\\+)$', '$1$1') + '"'
        } else {
            $arg
        }
    }
    return ($quoted -join " ")
}

# 查找 NSSM 可执行文件
function Resolve-NssmExecutable {
    $cmd = Get-Command nssm -ErrorAction SilentlyContinue
    if ($cmd -and (Test-Path -LiteralPath $cmd.Source)) {
        return $cmd.Source
    }
    $linkPath = Join-Path $env:LOCALAPPDATA "Microsoft\WinGet\Links\nssm.exe"
    if (Test-Path -LiteralPath $linkPath) {
        return $linkPath
    }
    $wingetPkgRoot = Join-Path $env:LOCALAPPDATA "Microsoft\WinGet\Packages"
    if (Test-Path -LiteralPath $wingetPkgRoot) {
        $found = Get-ChildItem -Path $wingetPkgRoot -Filter "nssm.exe" -Recurse -ErrorAction SilentlyContinue |
            Where-Object { $_.FullName -match "win64" } |
            Select-Object -First 1
        if ($found) {
            return $found.FullName
        }
    }
    return $null
}

# 等待服务停止
function Wait-ServiceStopped {
    param(
        [Parameter(Mandatory = $true)][string]$Name,
        [int]$TimeoutSeconds = 20
    )
    $deadline = [DateTimeOffset]::UtcNow.AddSeconds($TimeoutSeconds)
    while ([DateTimeOffset]::UtcNow -lt $deadline) {
        $svc = Get-Service -Name $Name -ErrorAction SilentlyContinue
        if (-not $svc -or [string]$svc.Status -eq "Stopped") {
            return $true
        }
        Start-Sleep -Milliseconds 300
    }
    return $false
}

if (-not (Test-IsAdministrator)) {
    if ($Elevate) {
        $hostExe = (Get-Process -Id $PID).Path
        $forwardArgs = @(
            "-NoProfile",
            "-ExecutionPolicy", "Bypass",
            "-File", $PSCommandPath,
            "-ServiceName", $ServiceName,
            "-WorkspaceRoot", $WorkspaceRoot
        )
        if ($Purge) {
            $forwardArgs += "-Purge"
        }

        Write-Host "[WA2-Service] 正在请求管理员 UAC 提权..."
        $proc = Start-Process -FilePath $hostExe -ArgumentList (Format-ProcessArguments -ArgList $forwardArgs) -Verb RunAs -PassThru -Wait
        exit $proc.ExitCode
    }
    throw "卸载 Windows 服务需要管理员权限，请以管理员身份运行或附加 -Elevate 参数。"
}

$resolvedWorkspace = (Resolve-Path -LiteralPath $WorkspaceRoot).Path
$nssmPath = Resolve-NssmExecutable
$svc = Get-Service -Name $ServiceName -ErrorAction SilentlyContinue

if (-not $svc) {
    Write-Host "[WA2-Service] 服务 $ServiceName 未安装，跳过卸载。"
} else {
    Write-Host "[WA2-Service] 正在停止并卸载服务 $ServiceName..."
    if ($svc.Status -ne "Stopped") {
        if ($nssmPath) {
            & $nssmPath stop $ServiceName
        } else {
            Stop-Service -Name $ServiceName -ErrorAction SilentlyContinue
        }
        if (-not (Wait-ServiceStopped -Name $ServiceName -TimeoutSeconds 20)) {
            Stop-Service -Name $ServiceName -Force -ErrorAction SilentlyContinue
            [void](Wait-ServiceStopped -Name $ServiceName -TimeoutSeconds 15)
        }
    }

    if ($nssmPath) {
        & $nssmPath remove $ServiceName confirm
        if ($LASTEXITCODE -ne 0) {
            throw "NSSM 卸载服务失败 (退出码: $LASTEXITCODE)"
        }
    } else {
        & sc.exe delete $ServiceName | Out-Null
        if ($LASTEXITCODE -ne 0) {
            throw "sc.exe 删除服务失败 (退出码: $LASTEXITCODE)"
        }
    }
    Write-Host "[WA2-Service] 服务 $ServiceName 已卸载。"
}

$runtimeDir = Join-Path $resolvedWorkspace ".runtime"
if ($Purge) {
    if (Test-Path -LiteralPath $runtimeDir) {
        Remove-Item -LiteralPath $runtimeDir -Recurse -Force
        Write-Host "[WA2-Service] 已按 -Purge 清理运行时目录: $runtimeDir"
    }
} else {
    Write-Host "[WA2-Service] 已保留运行时目录: $runtimeDir（如需一并删除请传 -Purge）"
}
