#Requires -Version 5.1
<#
.SYNOPSIS
安装并启动 WA2SaveSync Windows 服务（NSSM + LocalSystem）。
完成 NSSM 检查/安装、node.exe 真实路径与 SYSTEM 权限核验、参数注册、启动后 sshCheck 校验及受限私钥回退。
#>

[CmdletBinding()]
param(
    [string]$WorkspaceRoot = (Split-Path -Parent $PSScriptRoot),
    [string]$ConfigPath = "",
    [string]$ServiceName = "WA2SaveSync",
    [string]$DisplayName = "WA2 Save Sync Service (Gitee)",
    [switch]$Elevate,
    [switch]$SkipStartCheck
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

# 判断当前进程是否具备管理员权限
function Test-IsAdministrator {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $principal = [Security.Principal.WindowsPrincipal]::new($identity)
    return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

# 安全读取 JSON 反序列化对象的可选属性，兼容 StrictMode 下的精简配置或状态文件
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

# 将 DateTimeOffset、DateTime 或 ISO-8601 字符串统一转换为 UTC 毫秒时间戳
function ConvertTo-UtcTimestampMs {
    param([Parameter(Mandatory = $false)]$Value)

    if ($null -eq $Value) {
        return $null
    }
    if ($Value -is [DateTimeOffset]) {
        return $Value.ToUniversalTime().ToUnixTimeMilliseconds()
    }
    if ($Value -is [DateTime]) {
        $dt = $Value
        if ($dt.Kind -eq [DateTimeKind]::Local) {
            $dt = $dt.ToUniversalTime()
        } elseif ($dt.Kind -eq [DateTimeKind]::Unspecified) {
            $dt = [DateTime]::SpecifyKind($dt, [DateTimeKind]::Utc)
        }
        return ([DateTimeOffset]::new($dt)).ToUnixTimeMilliseconds()
    }

    $text = [string]$Value
    if ([string]::IsNullOrWhiteSpace($text)) {
        return $null
    }
    $dto = [DateTimeOffset]::Parse(
        $text,
        [System.Globalization.CultureInfo]::InvariantCulture,
        [System.Globalization.DateTimeStyles]::RoundtripKind
    )
    return $dto.ToUniversalTime().ToUnixTimeMilliseconds()
}

# 读取单个文件或目录项的符号链接/联接目标，非链接返回 $null
function Get-LinkTargetPath {
    param([Parameter(Mandatory = $true)][string]$ItemPath)

    $item = Get-Item -LiteralPath $ItemPath -Force
    $target = $null

    if ($item.PSObject.Methods.Name -contains "ResolveLinkTarget") {
        $resolvedInfo = $item.ResolveLinkTarget($false)
        if ($resolvedInfo -and $resolvedInfo.FullName -and ($resolvedInfo.FullName -ne $ItemPath)) {
            $target = $resolvedInfo.FullName
        }
    } elseif ($item.LinkType -and $item.Target) {
        $rawTarget = if ($item.Target -is [array]) { $item.Target[0] } else { [string]$item.Target }
        if ($rawTarget) {
            if ([System.IO.Path]::IsPathRooted($rawTarget)) {
                $target = $rawTarget
            } else {
                $parent = Split-Path -Parent $ItemPath
                $target = if ($parent) { Join-Path $parent $rawTarget } else { $rawTarget }
            }
        }
    }

    if ($target) {
        return [System.IO.Path]::GetFullPath($target)
    }
    return $null
}

# 将参数数组转为安全的 Windows 命令行参数字符串（遵循 CommandLineToArgvW 转义规则）
function Format-ProcessArguments {
    param([string[]]$ArgList)
    $quoted = foreach ($arg in $ArgList) {
        if ([string]::IsNullOrEmpty($arg)) {
            '""'
        } elseif ($arg -match '[\s"]') {
            '"' + ($arg -replace '(\\*)"', '$1$1\"' -replace '(\\+)$', '$1$1') + '"'
        } else {
            $arg
        }
    }
    return ($quoted -join " ")
}

# 查找本机 NSSM 可执行文件路径
function Resolve-NssmExecutable {
    $cmd = Get-Command nssm -ErrorAction SilentlyContinue
    if ($cmd -and (Test-Path -LiteralPath $cmd.Source)) {
        return $cmd.Source
    }

    $candidates = @(
        (Join-Path $env:LOCALAPPDATA "Microsoft\WinGet\Links\nssm.exe"),
        "C:\ProgramData\chocolatey\bin\nssm.exe"
    )
    foreach ($candidate in $candidates) {
        if ($candidate -and (Test-Path -LiteralPath $candidate)) {
            return $candidate
        }
    }

    $wingetPkgRoot = Join-Path $env:LOCALAPPDATA "Microsoft\WinGet\Packages"
    if (Test-Path -LiteralPath $wingetPkgRoot) {
        $found = Get-ChildItem -Path $wingetPkgRoot -Filter "nssm.exe" -Recurse -ErrorAction SilentlyContinue |
            Where-Object { $_.FullName -match "win64" } |
            Select-Object -First 1
        if (-not $found) {
            $found = Get-ChildItem -Path $wingetPkgRoot -Filter "nssm.exe" -Recurse -ErrorAction SilentlyContinue |
                Select-Object -First 1
        }
        if ($found) {
            return $found.FullName
        }
    }

    return $null
}

# 确保 NSSM 已安装，缺失时通过 winget 自动安装 NSSM.NSSM
function Ensure-NssmExecutable {
    $nssmPath = Resolve-NssmExecutable
    if ($nssmPath) {
        return $nssmPath
    }

    $wingetCmd = Get-Command winget -ErrorAction SilentlyContinue
    if (-not $wingetCmd) {
        throw "未找到 nssm.exe 且系统无 winget，请手动安装 NSSM 后重试。"
    }

    Write-Host "[WA2-Service] 未检测到 NSSM，正在通过 winget 安装 NSSM.NSSM..."
    & $wingetCmd.Source install --id NSSM.NSSM --exact --accept-source-agreements --accept-package-agreements
    if ($LASTEXITCODE -ne 0) {
        throw "winget 安装 NSSM.NSSM 失败 (退出码: $LASTEXITCODE)"
    }

    $nssmPath = Resolve-NssmExecutable
    if (-not $nssmPath) {
        throw "已执行 winget 安装但仍未定位到 nssm.exe，请刷新终端或检查 PATH 后重试。"
    }
    return $nssmPath
}

# 逐级展开所有祖先目录及目标自身的符号链接与目录联接（兼容多级 nvm/目录联接）
function Resolve-RealFilePath {
    param([Parameter(Mandatory = $true)][string]$InputPath)

    $current = [System.IO.Path]::GetFullPath((Resolve-Path -LiteralPath $InputPath).Path)
    for ($hop = 0; $hop -lt 16; $hop++) {
        $root = [System.IO.Path]::GetPathRoot($current)
        $remainder = $current.Substring($root.Length)
        $segments = @($remainder -split '[\\/]+' | Where-Object { $_ -ne "" })

        $built = $root
        $redirected = $false

        for ($i = 0; $i -lt $segments.Count; $i++) {
            $built = Join-Path $built $segments[$i]
            $linkTarget = Get-LinkTargetPath -ItemPath $built
            if ($linkTarget) {
                $nextFull = $linkTarget
                for ($j = $i + 1; $j -lt $segments.Count; $j++) {
                    $nextFull = Join-Path $nextFull $segments[$j]
                }
                $current = [System.IO.Path]::GetFullPath($nextFull)
                $redirected = $true
                break
            }
        }

        if (-not $redirected) {
            return $current
        }
    }

    throw "解析路径符号链接超过最大深度限制 (16 层): $InputPath"
}

# 校验 NT AUTHORITY\SYSTEM 对指定路径具备读取并执行权限
function Test-SystemCanExecutePath {
    param([Parameter(Mandatory = $true)][string]$TargetPath)

    $acl = Get-Acl -LiteralPath $TargetPath
    $systemSid = [System.Security.Principal.SecurityIdentifier]::new("S-1-5-18")
    $requiredRights = [System.Security.AccessControl.FileSystemRights]::ReadAndExecute
    $hasAllow = $false

    foreach ($rule in $acl.Access) {
        $ruleSid = $null
        try {
            $ruleSid = $rule.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier])
        } catch {
            continue
        }
        if ($ruleSid -ne $systemSid) {
            continue
        }
        if ($rule.AccessControlType -eq [System.Security.AccessControl.AccessControlType]::Deny) {
            if (($rule.FileSystemRights -band $requiredRights) -ne 0) {
                return $false
            }
        } elseif ($rule.AccessControlType -eq [System.Security.AccessControl.AccessControlType]::Allow) {
            if (($rule.FileSystemRights -band $requiredRights) -eq $requiredRights) {
                $hasAllow = $true
            }
        }
    }

    return $hasAllow
}

# 经 System.Diagnostics.Process 精确传参调用 NSSM，保证 PS 5.1 与 PS 7 对含空格与内嵌双引号参数行为一致
function Invoke-Nssm {
    param(
        [Parameter(Mandatory = $true)][string]$NssmPath,
        [Parameter(Mandatory = $true)][string[]]$Arguments,
        [switch]$IgnoreFailure
    )

    $psi = [System.Diagnostics.ProcessStartInfo]::new()
    $psi.FileName = $NssmPath
    $psi.Arguments = Format-ProcessArguments -ArgList $Arguments
    $psi.UseShellExecute = $false
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true

    $proc = [System.Diagnostics.Process]::new()
    $proc.StartInfo = $psi
    [void]$proc.Start()
    $stdoutTask = $proc.StandardOutput.ReadToEndAsync()
    $stderrTask = $proc.StandardError.ReadToEndAsync()
    $proc.WaitForExit()
    $stdout = $stdoutTask.GetAwaiter().GetResult()
    $stderr = $stderrTask.GetAwaiter().GetResult()
    $exitCode = $proc.ExitCode
    $proc.Dispose()

    if (-not $IgnoreFailure -and $exitCode -ne 0) {
        $detail = ($stderr, $stdout | Where-Object { -not [string]::IsNullOrWhiteSpace($_) }) -join " | "
        throw "NSSM 命令失败 ($($Arguments -join ' ')): 退出码 $exitCode$(if ($detail) { " ($detail)" })"
    }
}

# 等待服务进入目标状态
function Wait-ServiceState {
    param(
        [Parameter(Mandatory = $true)][string]$Name,
        [Parameter(Mandatory = $true)][string]$DesiredStatus,
        [int]$TimeoutSeconds = 20
    )

    $deadline = [DateTimeOffset]::UtcNow.AddSeconds($TimeoutSeconds)
    while ([DateTimeOffset]::UtcNow -lt $deadline) {
        $svc = Get-Service -Name $Name -ErrorAction SilentlyContinue
        if (-not $svc) {
            if ($DesiredStatus -eq "Absent") {
                return $true
            }
            return $false
        }
        if ([string]$svc.Status -eq $DesiredStatus) {
            return $true
        }
        Start-Sleep -Milliseconds 300
    }
    return $false
}

# 获取启动服务前严格高于既有 state.json 历史 checkedAt 的 UTC 毫秒基准
function Get-FreshCheckBaselineUtc {
    param([Parameter(Mandatory = $true)][string]$StateFile)

    $baselineMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    if (Test-Path -LiteralPath $StateFile) {
        try {
            $raw = Get-Content -LiteralPath $StateFile -Raw -Encoding UTF8
            if ($raw) {
                $state = $raw | ConvertFrom-Json
                $sshCheck = Get-JsonProperty -Obj $state -Name "sshCheck"
                $oldCheckedAt = Get-JsonProperty -Obj $sshCheck -Name "checkedAt"
                $oldMs = ConvertTo-UtcTimestampMs -Value $oldCheckedAt
                if ($null -ne $oldMs -and $oldMs -ge $baselineMs) {
                    $baselineMs = $oldMs + 1
                }
            }
        } catch {
            # 读取旧状态失败不影响启动新基线
        }
    }
    return [DateTimeOffset]::FromUnixTimeMilliseconds($baselineMs)
}

# 轮询 state.json 最多 TimeoutSeconds 秒，仅采信 UTC 毫秒时间戳不早于 AfterUtc 的最新 sshCheck
function Wait-FreshSshCheck {
    param(
        [Parameter(Mandatory = $true)][string]$StateFile,
        [Parameter(Mandatory = $true)][DateTimeOffset]$AfterUtc,
        [int]$TimeoutSeconds = 15,
        [int]$PollIntervalMs = 500
    )

    $afterUtcMs = $AfterUtc.ToUniversalTime().ToUnixTimeMilliseconds()
    $deadline = [DateTimeOffset]::UtcNow.AddSeconds($TimeoutSeconds)
    while ($true) {
        if (Test-Path -LiteralPath $StateFile) {
            try {
                $raw = Get-Content -LiteralPath $StateFile -Raw -Encoding UTF8
                if ($raw) {
                    $state = $raw | ConvertFrom-Json
                    $sshCheck = Get-JsonProperty -Obj $state -Name "sshCheck"
                    $checkedAtRaw = Get-JsonProperty -Obj $sshCheck -Name "checkedAt"
                    $checkedAtMs = ConvertTo-UtcTimestampMs -Value $checkedAtRaw
                    if ($null -ne $checkedAtMs -and $checkedAtMs -ge $afterUtcMs) {
                        return $sshCheck
                    }
                }
            } catch {
                # 忽略原子替换瞬间的读取抖动，继续轮询
            }
        }
        if ([DateTimeOffset]::UtcNow -ge $deadline) {
            break
        }
        Start-Sleep -Milliseconds $PollIntervalMs
    }
    return $null
}

# 主安装流程入口（支持测试点源加载辅助函数时不自动执行）
function Invoke-InstallServiceMain {
    # 1. 管理员权限检查与可选 UAC 提权
    if (-not (Test-IsAdministrator)) {
        if ($Elevate) {
            $hostExe = (Get-Process -Id $PID).Path
            $forwardArgs = @(
                "-NoProfile",
                "-ExecutionPolicy", "Bypass",
                "-File", $PSCommandPath,
                "-WorkspaceRoot", $WorkspaceRoot,
                "-ServiceName", $ServiceName,
                "-DisplayName", $DisplayName
            )
            if ($ConfigPath) {
                $forwardArgs += @("-ConfigPath", $ConfigPath)
            }
            if ($SkipStartCheck) {
                $forwardArgs += "-SkipStartCheck"
            }

            Write-Host "[WA2-Service] 正在请求管理员 UAC 提权..."
            $proc = Start-Process -FilePath $hostExe -ArgumentList (Format-ProcessArguments -ArgList $forwardArgs) -Verb RunAs -PassThru -Wait
            exit $proc.ExitCode
        }
        throw "安装 Windows 服务需要管理员权限，请以管理员身份运行或附加 -Elevate 参数。"
    }

    # 2. 解析工作区、配置与运行时路径
    $resolvedWorkspace = (Resolve-Path -LiteralPath $WorkspaceRoot).Path
    $cliPath = Join-Path $resolvedWorkspace "src\cli.mjs"
    if (-not (Test-Path -LiteralPath $cliPath)) {
        throw "找不到 CLI 入口文件: $cliPath"
    }

    $effectiveConfigPath = if ([string]::IsNullOrWhiteSpace($ConfigPath)) {
        Join-Path $resolvedWorkspace ".runtime\config.json"
    } else {
        $ConfigPath
    }

    $runtimeDir = Join-Path $resolvedWorkspace ".runtime"
    $stateFile = Join-Path $runtimeDir "state.json"
    $logDir = Join-Path $runtimeDir "logs"
    $sshDir = Join-Path $runtimeDir "ssh"
    $sourceKeyPath = if (-not [string]::IsNullOrWhiteSpace($env:USERPROFILE)) {
        Join-Path $env:USERPROFILE ".ssh\id_rsa"
    } else {
        "C:\Users\YourUser\.ssh\id_rsa"
    }

    if (Test-Path -LiteralPath $effectiveConfigPath) {
        $cfg = Get-Content -LiteralPath $effectiveConfigPath -Raw -Encoding UTF8 | ConvertFrom-Json
        $cfgStateFile = Get-JsonProperty -Obj $cfg -Name "stateFile"
        $cfgLogDir = Get-JsonProperty -Obj $cfg -Name "logDir"
        $cfgSshKeyPath = Get-JsonProperty -Obj $cfg -Name "sshKeyPath"
        $cfgKnownHostsPath = Get-JsonProperty -Obj $cfg -Name "knownHostsPath"

        if ($cfgStateFile) { $stateFile = [string]$cfgStateFile }
        if ($cfgLogDir) { $logDir = [string]$cfgLogDir }
        if ($cfgSshKeyPath) { $sourceKeyPath = [string]$cfgSshKeyPath }
        if ($cfgKnownHostsPath) { $sshDir = Split-Path -Parent ([string]$cfgKnownHostsPath) }
    } else {
        Write-Warning "配置文件尚不存在 ($effectiveConfigPath)，建议先执行 node src/cli.mjs init。"
    }

    New-Item -ItemType Directory -Path $logDir -Force | Out-Null
    New-Item -ItemType Directory -Path $sshDir -Force | Out-Null

    # 3. 检查或安装 NSSM，并解析 node.exe 真实路径与 SYSTEM 执行权限
    $nssmPath = Ensure-NssmExecutable
    $nodeCmd = Get-Command node -ErrorAction Stop
    $realNodePath = Resolve-RealFilePath -InputPath $nodeCmd.Source

    if (-not (Test-SystemCanExecutePath -TargetPath $realNodePath)) {
        throw "NT AUTHORITY\SYSTEM 对 node.exe 真实路径缺少读取/执行权限: $realNodePath"
    }
    Write-Host "[WA2-Service] NSSM: $nssmPath"
    Write-Host "[WA2-Service] Node 真实路径: $realNodePath (SYSTEM ACL 校验通过)"

    # 4. 注册或更新 WA2SaveSync 服务（首次安装与更新统一通过 set AppParameters 写入参数）
    $appParams = "`"$cliPath`" watch --config `"$effectiveConfigPath`""
    $stdoutLog = Join-Path $logDir "nssm-stdout.log"
    $stderrLog = Join-Path $logDir "nssm-stderr.log"

    $existingService = Get-Service -Name $ServiceName -ErrorAction SilentlyContinue
    if ($existingService) {
        Write-Host "[WA2-Service] 检测到已有服务 $ServiceName，先停止后更新配置..."
        if ($existingService.Status -ne "Stopped") {
            Invoke-Nssm -NssmPath $nssmPath -Arguments @("stop", $ServiceName) -IgnoreFailure
            if (-not (Wait-ServiceState -Name $ServiceName -DesiredStatus "Stopped" -TimeoutSeconds 20)) {
                Stop-Service -Name $ServiceName -Force -ErrorAction SilentlyContinue
                [void](Wait-ServiceState -Name $ServiceName -DesiredStatus "Stopped" -TimeoutSeconds 15)
            }
        }
        Invoke-Nssm -NssmPath $nssmPath -Arguments @("set", $ServiceName, "Application", $realNodePath)
    } else {
        Write-Host "[WA2-Service] 正在注册 Windows 服务 $ServiceName..."
        Invoke-Nssm -NssmPath $nssmPath -Arguments @("install", $ServiceName, $realNodePath)
    }

    Invoke-Nssm -NssmPath $nssmPath -Arguments @("set", $ServiceName, "AppParameters", $appParams)
    Invoke-Nssm -NssmPath $nssmPath -Arguments @("set", $ServiceName, "AppDirectory", $resolvedWorkspace)
    Invoke-Nssm -NssmPath $nssmPath -Arguments @("set", $ServiceName, "DisplayName", $DisplayName)
    Invoke-Nssm -NssmPath $nssmPath -Arguments @("set", $ServiceName, "Description", "White Album 2 Save Auto Sync Service (Gitee)")
    Invoke-Nssm -NssmPath $nssmPath -Arguments @("set", $ServiceName, "ObjectName", "LocalSystem")
    Invoke-Nssm -NssmPath $nssmPath -Arguments @("set", $ServiceName, "Start", "SERVICE_DELAYED_AUTO_START")
    Invoke-Nssm -NssmPath $nssmPath -Arguments @("set", $ServiceName, "AppStopMethodSkip", "0")
    Invoke-Nssm -NssmPath $nssmPath -Arguments @("set", $ServiceName, "AppStopMethodConsole", "15000")
    Invoke-Nssm -NssmPath $nssmPath -Arguments @("set", $ServiceName, "AppStopMethodWindow", "0")
    Invoke-Nssm -NssmPath $nssmPath -Arguments @("set", $ServiceName, "AppStopMethodThreads", "0")
    Invoke-Nssm -NssmPath $nssmPath -Arguments @("set", $ServiceName, "AppExit", "Default", "Restart")
    Invoke-Nssm -NssmPath $nssmPath -Arguments @("set", $ServiceName, "AppRestartDelay", "5000")
    Invoke-Nssm -NssmPath $nssmPath -Arguments @("set", $ServiceName, "AppStdout", $stdoutLog)
    Invoke-Nssm -NssmPath $nssmPath -Arguments @("set", $ServiceName, "AppStderr", $stderrLog)
    Invoke-Nssm -NssmPath $nssmPath -Arguments @("set", $ServiceName, "AppRotateFiles", "1")
    Invoke-Nssm -NssmPath $nssmPath -Arguments @("set", $ServiceName, "AppRotateOnline", "1")
    Invoke-Nssm -NssmPath $nssmPath -Arguments @("set", $ServiceName, "AppRotateBytes", "5242880")
    # 默认优先只读复用主私钥，重置可能残留的旧服务环境变量
    Invoke-Nssm -NssmPath $nssmPath -Arguments @("reset", $ServiceName, "AppEnvironmentExtra") -IgnoreFailure

    if ($SkipStartCheck) {
        Write-Host "[WA2-Service] 已完成服务注册与参数配置（按 -SkipStartCheck 跳过启动校验）。"
        exit 0
    }

    # 5. 启动服务并等待本次启动后的新鲜 sshCheck 结果（最多 15 秒）
    $startUtc = Get-FreshCheckBaselineUtc -StateFile $stateFile
    Write-Host "[WA2-Service] 正在启动服务 $ServiceName 并等待 SSH 自检结果..."
    Invoke-Nssm -NssmPath $nssmPath -Arguments @("start", $ServiceName)

    $sshCheck = Wait-FreshSshCheck -StateFile $stateFile -AfterUtc $startUtc -TimeoutSeconds 15
    if ($null -eq $sshCheck) {
        throw "服务已启动，但 15 秒内未在 $stateFile 观测到晚于启动时间的新 sshCheck 结果，请检查 $stderrLog 与 daemon.log。"
    }

    $sshOk = [bool](Get-JsonProperty -Obj $sshCheck -Name "ok" -Default $false)
    $sshErrorCode = [string](Get-JsonProperty -Obj $sshCheck -Name "errorCode" -Default "")
    $sshMessage = [string](Get-JsonProperty -Obj $sshCheck -Name "message" -Default "")

    if ($sshOk) {
        Write-Host "[WA2-Service] 服务启动成功，LocalSystem 只读复用主私钥 SSH 验证通过。"
        exit 0
    }

    # 6. 仅当明确命中 SSH_KEY_ACCESS_DENIED 时，才生成受限 ACL 副本并经 AppEnvironmentExtra 注入（不改 config.json）
    if ($sshErrorCode -eq "SSH_KEY_ACCESS_DENIED") {
        Write-Warning "[WA2-Service] LocalSystem 读取主私钥受阻 (SSH_KEY_ACCESS_DENIED)，触发服务专用受限副本回退..."
        if (-not (Test-Path -LiteralPath $sourceKeyPath)) {
            throw "找不到主私钥用于生成受限副本: $sourceKeyPath"
        }

        $fallbackKeyPath = Join-Path $sshDir "id_rsa"
        Copy-Item -LiteralPath $sourceKeyPath -Destination $fallbackKeyPath -Force

        # 先重置继承再禁用继承，使用语言无关 Well-Known SID 仅授 SYSTEM:(R) 与 Administrators:(F)
        & icacls.exe $fallbackKeyPath /reset | Out-Null
        if ($LASTEXITCODE -ne 0) {
            Remove-Item -LiteralPath $fallbackKeyPath -Force -ErrorAction SilentlyContinue
            throw "重置受限私钥 ACL 失败 (icacls /reset 退出码: $LASTEXITCODE)"
        }
        & icacls.exe $fallbackKeyPath /inheritance:r /grant:r "*S-1-5-18:(R)" "*S-1-5-32-544:(F)" | Out-Null
        if ($LASTEXITCODE -ne 0) {
            Remove-Item -LiteralPath $fallbackKeyPath -Force -ErrorAction SilentlyContinue
            throw "设置受限私钥 ACL 失败 (icacls 退出码: $LASTEXITCODE)"
        }

        # 仅通过 NSSM AppEnvironmentExtra 注入服务环境变量，绝不修改 .runtime\config.json
        Invoke-Nssm -NssmPath $nssmPath -Arguments @("set", $ServiceName, "AppEnvironmentExtra", "WA2_SYNC_SSH_KEY_PATH=$fallbackKeyPath")

        $restartUtc = Get-FreshCheckBaselineUtc -StateFile $stateFile
        Write-Host "[WA2-Service] 正在重启服务 $ServiceName 并复验 SSH..."
        Invoke-Nssm -NssmPath $nssmPath -Arguments @("stop", $ServiceName) -IgnoreFailure
        [void](Wait-ServiceState -Name $ServiceName -DesiredStatus "Stopped" -TimeoutSeconds 20)
        Invoke-Nssm -NssmPath $nssmPath -Arguments @("start", $ServiceName)

        $recheck = Wait-FreshSshCheck -StateFile $stateFile -AfterUtc $restartUtc -TimeoutSeconds 15
        $recheckOk = [bool](Get-JsonProperty -Obj $recheck -Name "ok" -Default $false)
        if ($null -eq $recheck -or -not $recheckOk) {
            $errCode = if ($recheck) { [string](Get-JsonProperty -Obj $recheck -Name "errorCode" -Default "UNKNOWN") } else { "TIMEOUT" }
            $errMsg = if ($recheck) { [string](Get-JsonProperty -Obj $recheck -Name "message" -Default "") } else { "15 秒内未收到重启后的新 sshCheck" }
            throw "受限私钥回退后复验 SSH 仍失败 ($errCode): $errMsg"
        }

        Write-Host "[WA2-Service] 受限私钥回退生效，服务重启后 SSH 自检通过（未修改 config.json）。"
        exit 0
    }

    # 非密钥权限错误（如网络不通、主机指纹或公钥拒绝）绝不触发私钥复制回退
    throw "服务启动后 SSH 自检失败 (errorCode=$sshErrorCode): $sshMessage。非私钥权限问题，未执行私钥复制回退。"
}

if ($MyInvocation.InvocationName -ne ".") {
    Invoke-InstallServiceMain
}
