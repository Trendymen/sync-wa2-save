import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const WORKSPACE_ROOT = path.resolve(import.meta.dirname, "..");
const INSTALL_SCRIPT = path.join(WORKSPACE_ROOT, "scripts", "install-service.ps1");
const STATUS_SCRIPT = path.join(WORKSPACE_ROOT, "scripts", "service-status.ps1");

// 创建临时测试目录并在测试结束自动清理
function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

// 运行本机 pwsh 命令并返回执行结果
function runPwsh(args, options = {}) {
  const res = spawnSync("pwsh", ["-NoProfile", ...args], {
    encoding: "utf8",
    windowsHide: true,
    timeout: options.timeout ?? 20000,
    env: {
      ...process.env,
      ...options.env,
    },
  });
  if (res.error) {
    throw res.error;
  }
  return res;
}

test("install-service.ps1 在 pwsh 下正确解析 UTC DateTime 与字符串，不丢失时区与毫秒", (t) => {
  const tempDir = makeTempDir(t, "wa2-ps-sshcheck-");
  const stateFile = path.join(tempDir, "state.json");

  const psCode = `
    Set-StrictMode -Version Latest
    $ErrorActionPreference = "Stop"
    . '${INSTALL_SCRIPT.replace(/'/g, "''")}'

    $targetIso = "2026-12-28T01:00:00.123Z"
    $expectedMs = [DateTimeOffset]::Parse($targetIso, [System.Globalization.CultureInfo]::InvariantCulture, [System.Globalization.DateTimeStyles]::RoundtripKind).ToUnixTimeMilliseconds()

    # 1) 验证 pwsh ConvertFrom-Json 产出的 UTC DateTime 不会因强转 string 丢失 Z 或毫秒
    $parsedObj = ('{"sshCheck":{"ok":true,"errorCode":"OK","checkedAt":"' + $targetIso + '"}}') | ConvertFrom-Json
    $rawType = $parsedObj.sshCheck.checkedAt.GetType().FullName
    $msFromJson = ConvertTo-UtcTimestampMs -Value $parsedObj.sshCheck.checkedAt

    # 2) 验证字符串（Z 与 +08:00）、Local/Unspecified DateTime、DateTimeOffset
    $msFromIsoStr = ConvertTo-UtcTimestampMs -Value $targetIso
    $msFromOffsetStr = ConvertTo-UtcTimestampMs -Value "2026-12-28T09:00:00.123+08:00"
    $msFromUnspec = ConvertTo-UtcTimestampMs -Value ([DateTime]::SpecifyKind([DateTime]::new(2026, 12, 28, 1, 0, 0, 123), [DateTimeKind]::Unspecified))
    $msFromLocal = ConvertTo-UtcTimestampMs -Value ([DateTimeOffset]::FromUnixTimeMilliseconds($expectedMs).LocalDateTime)
    $msFromDto = ConvertTo-UtcTimestampMs -Value ([DateTimeOffset]::FromUnixTimeMilliseconds($expectedMs))

    # 3) 验证 Wait-FreshSshCheck 精确过滤历史记录（-1ms 拒绝，同毫秒与 +1ms 放行）
    $statePath = '${stateFile.replace(/'/g, "''")}'
    Set-Content -LiteralPath $statePath -Value ('{"sshCheck":{"ok":true,"errorCode":"OK","checkedAt":"' + $targetIso + '"}}') -Encoding UTF8

    $sameMsHit = Wait-FreshSshCheck -StateFile $statePath -AfterUtc ([DateTimeOffset]::FromUnixTimeMilliseconds($expectedMs)) -TimeoutSeconds 1 -PollIntervalMs 50
    $earlierAfterHit = Wait-FreshSshCheck -StateFile $statePath -AfterUtc ([DateTimeOffset]::FromUnixTimeMilliseconds($expectedMs - 1)) -TimeoutSeconds 1 -PollIntervalMs 50
    $laterAfterMiss = Wait-FreshSshCheck -StateFile $statePath -AfterUtc ([DateTimeOffset]::FromUnixTimeMilliseconds($expectedMs + 1)) -TimeoutSeconds 0 -PollIntervalMs 50

    [pscustomobject]@{
      rawType = $rawType
      expectedMs = $expectedMs
      msFromJson = $msFromJson
      msFromIsoStr = $msFromIsoStr
      msFromOffsetStr = $msFromOffsetStr
      msFromUnspec = $msFromUnspec
      msFromLocal = $msFromLocal
      msFromDto = $msFromDto
      sameMsOk = ($null -ne $sameMsHit -and (Get-JsonProperty -Obj $sameMsHit -Name "ok") -eq $true)
      earlierAfterOk = ($null -ne $earlierAfterHit -and (Get-JsonProperty -Obj $earlierAfterHit -Name "ok") -eq $true)
      laterAfterIsNull = ($null -eq $laterAfterMiss)
    } | ConvertTo-Json -Compress
  `;

  const res = runPwsh(["-Command", psCode]);
  assert.equal(res.status, 0, `pwsh 执行失败: ${res.stdout}\n${res.stderr}`);
  const out = JSON.parse(res.stdout.trim());

  assert.equal(out.msFromJson, out.expectedMs);
  assert.equal(out.msFromIsoStr, out.expectedMs);
  assert.equal(out.msFromOffsetStr, out.expectedMs);
  assert.equal(out.msFromUnspec, out.expectedMs);
  assert.equal(out.msFromLocal, out.expectedMs);
  assert.equal(out.msFromDto, out.expectedMs);
  assert.equal(out.sameMsOk, true, "同毫秒新结果不应被误丢");
  assert.equal(out.earlierAfterOk, true, "晚于基准时间的新结果必须被采信");
  assert.equal(out.laterAfterIsNull, true, "早于基准 1ms 的历史结果必须被过滤");
});

test("service-status.ps1 与 Get-JsonProperty 在 StrictMode 下兼容精简 config.json 与部分 state.json", (t) => {
  const tempDir = makeTempDir(t, "wa2-ps-status-");
  const runtimeDir = path.join(tempDir, ".runtime");
  fs.mkdirSync(runtimeDir, { recursive: true });

  // 仅含 1 个覆盖字段的精简 config.json，不含 stateFile/lockFile/logDir
  fs.writeFileSync(
    path.join(runtimeDir, "config.json"),
    JSON.stringify({ keepBackups: 5 }),
    "utf8",
  );
  // 仅含部分字段的 state.json（缺少 lastCommitSha、lastMessage、sshCheck.keyPath 等）
  fs.writeFileSync(
    path.join(runtimeDir, "state.json"),
    JSON.stringify({
      status: "idle",
      sshCheck: { ok: true, errorCode: "OK" },
      conflictSuppression: { remoteHeadSha: "abc123" },
      remoteSummary: { sourceDevice: "android" },
    }),
    "utf8",
  );
  // 仅含 pid 的精简 sync.lock
  fs.writeFileSync(
    path.join(runtimeDir, "sync.lock"),
    JSON.stringify({ pid: 4321 }),
    "utf8",
  );

  const res = runPwsh([
    "-Command",
    `[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); & '${STATUS_SCRIPT.replace(/'/g, "''")}' -ServiceName 'WA2SaveSyncNonExistentTestSvc' -WorkspaceRoot '${tempDir.replace(/'/g, "''")}' -TailLines 5`,
  ]);
  assert.equal(res.status, 0, `service-status.ps1 在精简 JSON 下不应崩溃: ${res.stdout}\n${res.stderr}`);
  assert.match(res.stdout, /同步状态: idle/);
  assert.match(res.stdout, /PID=4321/);
  assert.match(res.stdout, /source=android/);
  assert.doesNotMatch(res.stderr, /PropertyNotFoundException|解析 state\.json 失败/);
});

test("install-service.ps1 的 Format-ProcessArguments 与 Resolve-RealFilePath 正确处理带空格引号与软链", () => {
  const psCode = `
    Set-StrictMode -Version Latest
    $ErrorActionPreference = "Stop"
    . '${INSTALL_SCRIPT.replace(/'/g, "''")}'

    $nodeExe = (Get-Command node -ErrorAction Stop).Source
    $realNode = Resolve-RealFilePath -InputPath $nodeExe

    $sampleParams = '"E:\\dir with space\\src\\cli.mjs" watch --config "E:\\dir with space\\.runtime\\config.json"'
    $rawArgs = @("-e", "console.log(JSON.stringify(process.argv.slice(1)))", "--", "set", "WA2SaveSync", "AppParameters", $sampleParams)

    $psi = [System.Diagnostics.ProcessStartInfo]::new()
    $psi.FileName = $realNode
    $psi.Arguments = Format-ProcessArguments -ArgList $rawArgs
    $psi.UseShellExecute = $false
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true

    $proc = [System.Diagnostics.Process]::new()
    $proc.StartInfo = $psi
    [void]$proc.Start()
    $childOut = $proc.StandardOutput.ReadToEnd()
    $proc.WaitForExit()
    $exitCode = $proc.ExitCode
    $proc.Dispose()

    [pscustomobject]@{
      sourceNode = $nodeExe
      realNode = $realNode
      realNodeExists = (Test-Path -LiteralPath $realNode)
      childExitCode = $exitCode
      receivedArgs = ($childOut.Trim() | ConvertFrom-Json)
      expectedParam = $sampleParams
    } | ConvertTo-Json -Compress
  `;

  const res = runPwsh(["-Command", psCode]);
  assert.equal(res.status, 0, `pwsh 测试失败: ${res.stdout}\n${res.stderr}`);
  const out = JSON.parse(res.stdout.trim());

  assert.equal(out.realNodeExists, true);
  assert.equal(out.childExitCode, 0);
  assert.deepEqual(out.receivedArgs, [
    "set",
    "WA2SaveSync",
    "AppParameters",
    out.expectedParam,
  ]);

  // 核查脚本源码：icacls 使用语言无关 Well-Known SID，且 install 与 update 统一走 set AppParameters
  const src = fs.readFileSync(INSTALL_SCRIPT, "utf8");
  assert.match(src, /\*S-1-5-18:\(R\)/);
  assert.match(src, /\*S-1-5-32-544:\(F\)/);
  assert.match(src, /@\(\s*"install",\s*\$ServiceName,\s*\$realNodePath\s*\)/);
  assert.match(src, /@\(\s*"set",\s*\$ServiceName,\s*"AppParameters",\s*\$appParams\s*\)/);
});
