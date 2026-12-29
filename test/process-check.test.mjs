import test from "node:test";
import assert from "node:assert/strict";

import {
  findRunningGameProcesses,
  parseTasklistCsv,
} from "../src/process-check.mjs";

test("parseTasklistCsv 解析标准 Windows tasklist CSV 输出并跳过空行与提示行", () => {
  const csv = [
    '\uFEFF"System Idle Process","0","Services","0","8 K"',
    '"System","4","Services","0","5,252 K"',
    "",
    '  "WA2.exe","8120","Console","1","248,512 K"  ',
    '"WA2_JP.exe","9044","Console","1","198,100 K"',
    '"svchost.exe","1024","Services","0","12,300 K"',
    '"svchost.exe","1088","Services","0","18,400 K"',
  ].join("\r\n");

  assert.deepEqual(parseTasklistCsv(csv), [
    "System Idle Process",
    "System",
    "WA2.exe",
    "WA2_JP.exe",
    "svchost.exe",
    "svchost.exe",
  ]);
});

test("parseTasklistCsv 处理 INFO 空提示、中文提示、空白文本及转义引号", () => {
  assert.deepEqual(
    parseTasklistCsv("INFO: No tasks are running which match the specified criteria.\r\n"),
    [],
  );
  assert.deepEqual(
    parseTasklistCsv("信息: 没有运行的任务匹配指定标准。\r\n"),
    [],
  );
  assert.deepEqual(parseTasklistCsv("   \r\n\n  "), []);
  assert.deepEqual(parseTasklistCsv(""), []);

  // 第一列内包含 CSV 转义双引号，同时混入非法提示行
  const mixed = [
    "INFO: something unexpected",
    '"Weird""Proc.exe","123","Console","1","1,024 K"',
    "not-a-quoted-csv-line,123",
  ].join("\n");
  assert.deepEqual(parseTasklistCsv(mixed), ['Weird"Proc.exe']);
});

test("findRunningGameProcesses 大小写不敏感精确匹配并去重，不误匹配相似进程名", () => {
  const sampleCsv = [
    '"System","4","Services","0","5,252 K"',
    '"WA2.exe.bak","1001","Console","1","10,000 K"',
    '"myWA2.exe","1002","Console","1","10,000 K"',
    '"WA2_JP.exe.old","1003","Console","1","10,000 K"',
    '"WA2","1004","Console","1","10,000 K"',
    '"wa2.exe","2001","Console","1","240,000 K"',
    '"WA2.EXE","2002","Console","1","245,000 K"',
    '"Wa2_Jp.Exe","2003","Console","1","210,000 K"',
  ].join("\r\n");

  const matched = findRunningGameProcesses(["WA2.exe", "WA2_JP.exe"], {
    runTasklist: () => sampleCsv,
  });

  assert.equal(matched.length, 2);
  assert.deepEqual(
    matched.map((name) => name.toLowerCase()),
    ["wa2.exe", "wa2_jp.exe"],
  );
});

test("findRunningGameProcesses 仅命中干扰名称或无匹配时返回空数组", () => {
  const noiseCsv = [
    '"WA2.exe.bak","1001","Console","1","10,000 K"',
    '"myWA2.exe","1002","Console","1","10,000 K"',
    '"WA2.ex","1003","Console","1","10,000 K"',
  ].join("\r\n");

  assert.deepEqual(
    findRunningGameProcesses(["WA2.exe", "WA2_JP.exe"], {
      runTasklist: () => noiseCsv,
    }),
    [],
  );
});

test("findRunningGameProcesses 校验参数并在 tasklist 失败时抛出异常", () => {
  assert.throws(() => findRunningGameProcesses("WA2.exe"), TypeError);

  let called = false;
  assert.deepEqual(
    findRunningGameProcesses([], {
      runTasklist: () => {
        called = true;
        return "";
      },
    }),
    [],
  );
  assert.equal(called, false);

  assert.throws(
    () =>
      findRunningGameProcesses(["WA2.exe"], {
        runTasklist: () => {
          throw new Error("tasklist failed");
        },
      }),
    /tasklist failed/,
  );
});

test("findRunningGameProcesses 默认调用 tasklist 附带 10000ms 超时并透传 ETIMEDOUT", () => {
  const calls = [];
  const matched = findRunningGameProcesses(["WA2.exe"], {
    spawn: (cmd, args, options) => {
      calls.push({ cmd, args, options });
      return {
        status: 0,
        stdout: '"WA2.exe","8120","Console","1","248,512 K"\r\n',
        stderr: "",
      };
    },
  });
  assert.deepEqual(matched, ["WA2.exe"]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cmd, "tasklist");
  assert.deepEqual(calls[0].args, ["/FO", "CSV", "/NH"]);
  assert.equal(calls[0].options.timeout, 10000);

  // 支持通过 deps.timeoutMs 覆盖默认超时
  calls.length = 0;
  findRunningGameProcesses(["WA2.exe"], {
    timeoutMs: 3500,
    spawn: (cmd, args, options) => {
      calls.push({ cmd, args, options });
      return { status: 0, stdout: "", stderr: "" };
    },
  });
  assert.equal(calls[0].options.timeout, 3500);

  // ETIMEDOUT 明确抛出超时错误且保留错误码，不静默返回空数组
  assert.throws(
    () =>
      findRunningGameProcesses(["WA2.exe"], {
        timeoutMs: 2000,
        spawn: () => {
          const err = new Error("spawnSync tasklist ETIMEDOUT");
          err.code = "ETIMEDOUT";
          return { status: null, stdout: "", stderr: "", error: err };
        },
      }),
    (err) => err instanceof Error && err.code === "ETIMEDOUT" && /超时/.test(err.message),
  );
});

test("findRunningGameProcesses 默认调用本机 tasklist 正常执行", () => {
  const matched = findRunningGameProcesses([
    "__wa2_sync_nonexistent_probe_99999__.exe",
  ]);
  assert.deepEqual(matched, []);
});
