import fs from "node:fs";
import path from "node:path";

import { detectSystemGitPaths, inferGitRoot } from "../../src/config.mjs";

const IS_WIN32 = process.platform === "win32";

// 在候选路径中返回第一个存在的文件，全部缺失时返回兜底命令
function firstExisting(candidates, fallback) {
  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return fallback;
}

const envGit = process.env.WA2_TEST_GIT_EXE?.trim();
if (envGit && !fs.existsSync(envGit)) {
  throw new Error(`WA2_TEST_GIT_EXE 指向的 git 可执行文件不存在: ${envGit}`);
}

const detected = envGit ? null : detectSystemGitPaths();
const resolvedGitExe = envGit || detected.gitExe;
const gitRoot = inferGitRoot(resolvedGitExe);

/** 当前测试环境可用的 git 可执行路径。 */
export const GIT_EXE = resolvedGitExe;

/** 当前测试环境可用的 ssh 可执行路径。 */
export const SSH_EXE = envGit
  ? firstExisting(
      IS_WIN32
        ? [
            path.join(gitRoot, "usr", "bin", "ssh.exe"),
            path.join(gitRoot, "bin", "ssh.exe"),
          ]
        : [path.join(path.dirname(resolvedGitExe), "ssh"), "/usr/bin/ssh"],
      "ssh",
    )
  : detected.sshExe;

/** 当前测试环境可用的 sh 可执行路径。 */
export const SH_EXE = firstExisting(
  IS_WIN32
    ? [
        path.join(gitRoot, "usr", "bin", "sh.exe"),
        path.join(gitRoot, "bin", "sh.exe"),
      ]
    : [path.join(path.dirname(resolvedGitExe), "sh"), "/bin/sh", "/usr/bin/sh"],
  "sh",
);

/** 当前测试环境可用的 bash 可执行路径。 */
export const BASH_EXE = firstExisting(
  IS_WIN32
    ? [
        path.join(gitRoot, "bin", "bash.exe"),
        path.join(gitRoot, "usr", "bin", "bash.exe"),
      ]
    : [path.join(path.dirname(resolvedGitExe), "bash"), "/bin/bash", "/usr/bin/bash"],
  "bash",
);
