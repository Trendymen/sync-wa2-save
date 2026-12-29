// WA2 存档拉取 Windows 启动器源码。
// 编译示例: csc /nologo /target:winexe /optimize+ /win32icon:scripts\wa2-pull-launcher.ico /out:WA2-拉取存档.exe scripts\wa2-pull-launcher.cs
using System;
using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.Text;

[assembly: AssemblyTitle("WA2 \u5B58\u6863\u62C9\u53D6\u542F\u52A8\u5668")]
[assembly: AssemblyDescription("\u901A\u8FC7\u7EC8\u7AEF\u6267\u884C WA2 \u5B58\u6863\u62C9\u53D6\u547D\u4EE4")]
[assembly: AssemblyVersion("1.0.0.0")]

internal static class Program
{
    private const string TabTitle = "WA2 \u62C9\u53D6\u5B58\u6863";

    // 根据启动器所在目录推导仓库根目录，保留磁盘根目录尾斜杠，缺失 src\cli.mjs 时回退当前工作目录。
    private static string ResolveWorkDir()
    {
        string baseDir = NormalizeDirectoryPath(AppDomain.CurrentDomain.BaseDirectory);
        if (!string.IsNullOrEmpty(baseDir) && File.Exists(Path.Combine(baseDir, @"src\cli.mjs")))
        {
            return baseDir;
        }
        return NormalizeDirectoryPath(Environment.CurrentDirectory);
    }

    // 规范化目录路径，仅对非盘符根目录移除末尾斜杠，避免将 C:\ 裁成相对盘符 C:。
    private static string NormalizeDirectoryPath(string rawPath)
    {
        if (string.IsNullOrEmpty(rawPath))
        {
            return string.Empty;
        }
        string root = Path.GetPathRoot(rawPath);
        if (!string.IsNullOrEmpty(root) &&
            string.Equals(rawPath, root, StringComparison.OrdinalIgnoreCase))
        {
            return rawPath;
        }
        string trimmed = rawPath.TrimEnd('\\', '/');
        if (!string.IsNullOrEmpty(root) &&
            string.Equals(trimmed + "\\", root, StringComparison.OrdinalIgnoreCase))
        {
            return root;
        }
        return trimmed;
    }

    [STAThread]
    private static int Main(string[] args)
    {
        try
        {
            string workDir = ResolveWorkDir();
            string effectiveWorkDir = Directory.Exists(workDir) ? workDir : Environment.CurrentDirectory;
            string cliScriptPath = Path.Combine(effectiveWorkDir, @"src\cli.mjs");
            string shellPath = ResolvePowerShellPath();
            string[] cliArgs = (args != null && args.Length > 0) ? args : new[] { "pull" };
            string encodedCommand = BuildEncodedPowerShellCommand(cliScriptPath, cliArgs);

            string wtPath = ResolveWtPath();
            if (!string.IsNullOrEmpty(wtPath))
            {
                if (TryStartInWindowsTerminal(wtPath, effectiveWorkDir, shellPath, encodedCommand))
                {
                    return 0;
                }
            }

            return TryStartInConsole(effectiveWorkDir, shellPath, encodedCommand) ? 0 : 1;
        }
        catch
        {
            // 启动器为无界面入口，不弹任何系统或消息框提示
            return 1;
        }
    }

    // 通过 Windows Terminal 启动 PowerShell 执行拉取命令。
    private static bool TryStartInWindowsTerminal(string wtPath, string workDir, string shellPath, string encodedCommand)
    {
        try
        {
            var psi = new ProcessStartInfo
            {
                FileName = wtPath,
                Arguments = BuildWtArguments(workDir, shellPath, encodedCommand),
                WorkingDirectory = workDir,
                UseShellExecute = false,
                CreateNoWindow = true,
                ErrorDialog = false
            };

            using (Process proc = Process.Start(psi))
            {
                return proc != null;
            }
        }
        catch
        {
            return false;
        }
    }

    // Windows Terminal 不可用时，回退直接以可见控制台窗口启动 PowerShell。
    private static bool TryStartInConsole(string workDir, string shellPath, string encodedCommand)
    {
        try
        {
            var psi = new ProcessStartInfo
            {
                FileName = shellPath,
                Arguments = string.Format("-NoLogo -EncodedCommand {0}", encodedCommand),
                WorkingDirectory = workDir,
                UseShellExecute = false,
                CreateNoWindow = false,
                ErrorDialog = false
            };

            using (Process proc = Process.Start(psi))
            {
                return proc != null;
            }
        }
        catch
        {
            return false;
        }
    }

    // 在系统 PATH 中查找指定可执行文件的真实路径。
    private static string FindExecutableInPath(string fileName)
    {
        string pathEnv = Environment.GetEnvironmentVariable("PATH");
        if (string.IsNullOrEmpty(pathEnv))
        {
            return null;
        }
        string[] dirs = pathEnv.Split(Path.PathSeparator);
        for (int i = 0; i < dirs.Length; i++)
        {
            string rawDir = dirs[i];
            if (string.IsNullOrEmpty(rawDir))
            {
                continue;
            }
            string dir = rawDir.Trim().Trim('"');
            if (string.IsNullOrEmpty(dir))
            {
                continue;
            }
            try
            {
                string candidate = Path.Combine(dir, fileName);
                if (File.Exists(candidate))
                {
                    return candidate;
                }
            }
            catch
            {
                // 跳过 PATH 中格式非法的目录项
            }
        }
        return null;
    }

    // 优先定位本机 WindowsApps 或 PATH 中的 wt.exe，缺失时返回 null 以便回退普通控制台。
    private static string ResolveWtPath()
    {
        string localAppData = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        if (!string.IsNullOrEmpty(localAppData))
        {
            string candidate = Path.Combine(localAppData, @"Microsoft\WindowsApps\wt.exe");
            if (File.Exists(candidate))
            {
                return candidate;
            }
        }
        return FindExecutableInPath("wt.exe");
    }

    // 优先定位 PowerShell 7（默认安装目录或 PATH），缺失时回退 Windows 自带 powershell.exe。
    private static string ResolvePowerShellPath()
    {
        string programFiles = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles);
        if (!string.IsNullOrEmpty(programFiles))
        {
            string candidate = Path.Combine(programFiles, @"PowerShell\7\pwsh.exe");
            if (File.Exists(candidate))
            {
                return candidate;
            }
        }
        string pwshInPath = FindExecutableInPath("pwsh.exe");
        if (!string.IsNullOrEmpty(pwshInPath))
        {
            return pwshInPath;
        }

        string systemDir = Environment.GetFolderPath(Environment.SpecialFolder.System);
        if (!string.IsNullOrEmpty(systemDir))
        {
            string winPs = Path.Combine(systemDir, @"WindowsPowerShell\v1.0\powershell.exe");
            if (File.Exists(winPs))
            {
                return winPs;
            }
        }
        string psInPath = FindExecutableInPath("powershell.exe");
        return !string.IsNullOrEmpty(psInPath) ? psInPath : "powershell.exe";
    }

    // 构造传给 PowerShell -EncodedCommand 的 UTF-16LE Base64 脚本，兼容 5.1 与 7 的 UTF-8 中文输出。
    private static string BuildEncodedPowerShellCommand(string cliScriptPath, string[] cliArgs)
    {
        var nodeCall = new StringBuilder();
        nodeCall.Append("& node ");
        nodeCall.Append(QuotePowerShellSingle(cliScriptPath));
        for (int i = 0; i < cliArgs.Length; i++)
        {
            nodeCall.Append(' ');
            nodeCall.Append(QuotePowerShellSingle(cliArgs[i]));
        }

        string psScript = string.Join("\n", new[]
        {
            "try { $utf8 = New-Object System.Text.UTF8Encoding($false); [Console]::InputEncoding = $utf8; [Console]::OutputEncoding = $utf8; $OutputEncoding = $utf8 } catch {}",
            "$LASTEXITCODE = $null",
            nodeCall.ToString(),
            "$ok = $?",
            "$code = $LASTEXITCODE",
            "if ($null -eq $code) { $code = if ($ok) { 0 } else { 1 } }",
            "Write-Host ''",
            "if ($code -ne 0) { Write-Host \"[\u9000\u51FA\u7801: $code]\" -ForegroundColor Yellow }",
            "try { Write-Host -NoNewline '\u6309 Enter \u952E\u5173\u95ED\u7A97\u53E3...'; [void][Console]::ReadLine() } catch {}",
            "exit 0"
        });

        return Convert.ToBase64String(Encoding.Unicode.GetBytes(psScript));
    }

    // 构造传给 wt.exe 的参数，并转义 Windows Terminal 命令行分隔符分号。
    private static string BuildWtArguments(string workDir, string shellPath, string encodedCommand)
    {
        return string.Format(
            "-d {0} --title {1} -- {2} -NoLogo -EncodedCommand {3}",
            QuoteWin32Arg(EscapeWtSemicolon(workDir)),
            QuoteWin32Arg(EscapeWtSemicolon(TabTitle)),
            QuoteWin32Arg(EscapeWtSemicolon(shellPath)),
            encodedCommand
        );
    }

    // 按 Windows Terminal 语法将命令分隔符 ; 转义为 \;，防止路径含分号时截断子命令。
    private static string EscapeWtSemicolon(string value)
    {
        return string.IsNullOrEmpty(value) ? string.Empty : value.Replace(";", @"\;");
    }

    // 按 PowerShell 单引号字面量规则双写转义 ASCII 与 4 个 Unicode 弯单引号，避免字符串提前闭合或注入。
    private static string QuotePowerShellSingle(string value)
    {
        string text = value ?? string.Empty;
        var sb = new StringBuilder(text.Length + 2);
        sb.Append('\'');
        for (int i = 0; i < text.Length; i++)
        {
            char c = text[i];
            if (c == '\'' || c == '\u2018' || c == '\u2019' || c == '\u201A' || c == '\u201B')
            {
                sb.Append(c);
            }
            sb.Append(c);
        }
        sb.Append('\'');
        return sb.ToString();
    }

    // 按 Windows 命令行解析规则转义参数，供 CreateProcess 传递。
    private static string QuoteWin32Arg(string value)
    {
        string text = value ?? string.Empty;
        var sb = new StringBuilder();
        sb.Append('"');
        int backslashes = 0;
        for (int i = 0; i < text.Length; i++)
        {
            char c = text[i];
            if (c == '\\')
            {
                backslashes++;
            }
            else if (c == '"')
            {
                sb.Append('\\', backslashes * 2 + 1);
                sb.Append('"');
                backslashes = 0;
            }
            else
            {
                if (backslashes > 0)
                {
                    sb.Append('\\', backslashes);
                    backslashes = 0;
                }
                sb.Append(c);
            }
        }
        if (backslashes > 0)
        {
            sb.Append('\\', backslashes * 2);
        }
        sb.Append('"');
        return sb.ToString();
    }
}
