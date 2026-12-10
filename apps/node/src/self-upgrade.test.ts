import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DEFAULT_INSTALL_CMD,
  buildInstallArgv,
  defaultHasSupervisor,
  launchdJobLabel,
  launchdPrintSupervises,
  manualCommand,
  manualRestartCommand,
  performSelfUpgrade,
  type RunFn,
  type RunResult,
} from "./self-upgrade.js";

/**
 * self-upgrade 单测（node-version-upgrade AC-7/9/10/11/12/13 · ADR-015 决策 1-5）。
 * 执行器 / 可写探测 / supervisor 探测 / 当前版本全部注入——零真安装、零真网络。
 * 计划表 runner 形状照 github-task.test.ts 的 fakeGit 判例。
 */

type Call = { cmd: string; args: string[] };

function fakeRun(plan: Array<RunResult | ((c: Call) => RunResult)>, calls: Call[] = []): RunFn {
  let i = 0;
  return async (cmd, args) => {
    const call = { cmd, args };
    calls.push(call);
    const entry = plan[Math.min(i, plan.length - 1)];
    i += 1;
    return typeof entry === "function" ? entry(call) : entry;
  };
}

const okRun = (stdout = ""): RunResult => ({ code: 0, stdout, stderr: "" });

function baseDeps(over: Partial<Parameters<typeof performSelfUpgrade>[1]> = {}) {
  return {
    env: {} as NodeJS.ProcessEnv,
    probeWritable: () => true,
    hasSupervisor: () => true,
    currentVersion: "0.1.16",
    ...over,
  };
}

test("AC-10 版本号白名单：注入形状零执行、诚实 failed + noRetry", async () => {
  const calls: Call[] = [];
  const out = await performSelfUpgrade("1.0.0; rm -rf /", {
    ...baseDeps(),
    run: fakeRun([okRun()], calls),
  });
  assert.equal(out.report.status, "failed");
  assert.equal(out.report.noRetry, true);
  assert.match(out.report.error ?? "", /版本号不合法/);
  assert.equal(calls.length, 0, "非法版本号不得触发任何命令执行");
  assert.equal(out.shouldExit, false);
});

test("AC-13 幂等：已在目标版本 → installed 且零执行", async () => {
  const calls: Call[] = [];
  const out = await performSelfUpgrade("0.1.16", {
    ...baseDeps({ currentVersion: "0.1.16" }),
    run: fakeRun([okRun()], calls),
  });
  assert.equal(out.report.status, "installed");
  assert.equal(calls.length, 0);
  assert.equal(out.shouldExit, false, "无需重启——进程本来就是目标版本");
});

test("AC-9 权限不足：不执行安装、noRetry、原因含可复制人工命令（零 sudo 内置）", async () => {
  const calls: Call[] = [];
  const out = await performSelfUpgrade("0.1.17", {
    ...baseDeps({ probeWritable: () => false }),
    run: fakeRun([okRun()], calls),
  });
  assert.equal(out.report.status, "failed");
  assert.equal(out.report.noRetry, true);
  assert.match(out.report.error ?? "", /权限不足/);
  assert.ok((out.report.error ?? "").includes("npm install -g @agentoryhq/node@0.1.17"));
  assert.equal(calls.length, 0, "预检失败即止步，不得动手安装");
  assert.equal(out.shouldExit, false);
});

test("AC-9 补：自定义 AGENTORY_NODE_INSTALL_CMD 跳过可写预检（本机运维已授权，如 sudo -n）", async () => {
  const calls: Call[] = [];
  const out = await performSelfUpgrade("0.1.17", {
    ...baseDeps({
      env: { AGENTORY_NODE_INSTALL_CMD: "sudo -n npm install -g @agentoryhq/node@{version}" },
      probeWritable: () => false,
    }),
    run: fakeRun([okRun("installed"), okRun("node 0.1.17")], calls),
  });
  assert.equal(out.report.status, "installed");
  assert.equal(calls[0].cmd, "sudo");
  assert.deepEqual(calls[0].args, ["-n", "npm", "install", "-g", "@agentoryhq/node@0.1.17"]);
});

test("AC-11 成功路径：装 → 自验 → shouldExit=true（回报后由 supervisor 拉起）", async () => {
  const calls: Call[] = [];
  const out = await performSelfUpgrade("0.1.17", {
    ...baseDeps(),
    run: fakeRun([okRun("added 1 package"), okRun("node 0.1.17")], calls),
  });
  assert.equal(out.report.status, "installed");
  assert.equal(out.shouldExit, true);
  assert.equal(calls.length, 2);
  // 缺省命令形状（ADR-015 决策 1-2：形状来自本机缺省/env，版本来自白名单校验后的 wire）
  assert.equal(calls[0].cmd, "npm");
  assert.deepEqual(calls[0].args, ["install", "-g", "@agentoryhq/node@0.1.17"]);
  // 自验 = 跑新装 CLI 的 version
  assert.deepEqual(calls[1], { cmd: "agentory-node", args: ["version"] });
});

test("决策 4：安装 exit 非零 → failed 不自验不重启；stderr 摘要进原因", async () => {
  const calls: Call[] = [];
  const out = await performSelfUpgrade("0.1.17", {
    ...baseDeps(),
    run: fakeRun([{ code: 1, stdout: "", stderr: "npm error 404 Not Found\nnpm error line 2\nnpm error line 3" }], calls),
  });
  assert.equal(out.report.status, "failed");
  assert.equal(out.report.noRetry, false, "404/网络类 = 瞬态，下周期重试");
  assert.match(out.report.error ?? "", /安装失败\(exit 1\)/);
  assert.match(out.report.error ?? "", /404 Not Found/);
  assert.equal(calls.length, 1, "安装失败后不得继续自验");
  assert.equal(out.shouldExit, false);
});

test("决策 4：安装成功但自验版本不符 → failed(noRetry) 且不退出——保住当前可用版本", async () => {
  const calls: Call[] = [];
  const out = await performSelfUpgrade("0.1.17", {
    ...baseDeps(),
    // 自验仍报旧版本（如 bin 链接未刷新）
    run: fakeRun([okRun("added 1 package"), okRun("node 0.1.16")], calls),
  });
  assert.equal(out.report.status, "failed");
  assert.equal(out.report.noRetry, true);
  assert.match(out.report.error ?? "", /自验未通过/);
  assert.match(out.report.error ?? "", /未重启/);
  assert.equal(out.shouldExit, false);
});

test("AC-12 无 supervisor：装好 + 自验过 → installed-restart-required，进程不退出", async () => {
  const out = await performSelfUpgrade("0.1.17", {
    ...baseDeps({ hasSupervisor: () => false }),
    run: fakeRun([okRun("added 1 package"), okRun("node 0.1.17")]),
  });
  assert.equal(out.report.status, "installed-restart-required");
  assert.equal(out.shouldExit, false, "没有守护的节点不得自动退出（决策 5）");
  assert.match(out.report.error ?? "", /手工重启/);
});

test("EACCES 安装失败 → noRetry + 人工命令提示", async () => {
  const out = await performSelfUpgrade("0.1.17", {
    ...baseDeps({ env: { AGENTORY_NODE_INSTALL_CMD: "npm install -g @agentoryhq/node@{version}" } }),
    run: fakeRun([{ code: 1, stdout: "", stderr: "npm error code EACCES\nnpm error errno -13" }]),
  });
  assert.equal(out.report.status, "failed");
  assert.equal(out.report.noRetry, true);
  assert.match(out.report.error ?? "", /手工执行/);
});

test("buildInstallArgv：env 命令形状逐 token 替换 {version}；缺省形状不变", () => {
  assert.deepEqual(buildInstallArgv("1.2.3", {}), {
    cmd: "npm",
    args: ["install", "-g", "@agentoryhq/node@1.2.3"],
  });
  assert.deepEqual(buildInstallArgv("1.2.3", { AGENTORY_NODE_INSTALL_CMD: "  /opt/bin/up  {version} " }), {
    cmd: "/opt/bin/up",
    args: ["1.2.3"],
  });
  assert.equal(DEFAULT_INSTALL_CMD, "npm install -g @agentoryhq/node@{version}");
  assert.equal(manualCommand("9.9.9", {}), "npm install -g @agentoryhq/node@9.9.9");
});

test("runner 抛异常（如 ENOENT）→ failed 瞬态，不冒泡", async () => {
  const out = await performSelfUpgrade("0.1.17", {
    ...baseDeps(),
    run: async () => {
      throw new Error("spawn npm ENOENT");
    },
  });
  assert.equal(out.report.status, "failed");
  assert.equal(out.report.noRetry, false);
  assert.match(out.report.error ?? "", /ENOENT/);
});

// ---- launchd supervisor 探测（2026-12-10 补：Mac 节点全自动升级）----

test("launchdJobLabel：终端/GUI/ssh 上下文全部排除，真 job label 通过", () => {
  assert.equal(launchdJobLabel({}), null);
  assert.equal(launchdJobLabel({ XPC_SERVICE_NAME: "0" }), null, "终端 shell 上下文");
  assert.equal(launchdJobLabel({ XPC_SERVICE_NAME: "-" }), null, "ssh 会话上下文");
  assert.equal(launchdJobLabel({ XPC_SERVICE_NAME: "application.com.apple.Terminal.123.456" }), null, "GUI 应用上下文");
  assert.equal(launchdJobLabel({ XPC_SERVICE_NAME: "  " }), null);
  assert.equal(launchdJobLabel({ XPC_SERVICE_NAME: "com.agentory.node-daemon" }), "com.agentory.node-daemon");
});

test("launchdPrintSupervises：pid 命中 + keepalive 才算守护；缺任一即 false（宁严勿松）", () => {
  const realPrint = [
    "com.agentory.node-daemon = {",
    "\tactive count = 1",
    "\tstate = running",
    "\truns = 3",
    "\tpid = 44916",
    "\tproperties = keepalive | runatload | inferred program | managed LWCR",
    "}",
  ].join("\n");
  assert.equal(launchdPrintSupervises(realPrint, 44916), true);
  assert.equal(launchdPrintSupervises(realPrint, 99999), false, "pid 不是本进程（ssh 继承 env 的假阳性防线）");
  const noKeepAlive = "\tpid = 44916\n\tproperties = runatload | inferred program";
  assert.equal(launchdPrintSupervises(noKeepAlive, 44916), false, "无 KeepAlive：exit 后 launchd 不拉回");
  assert.equal(launchdPrintSupervises("", 44916), false);
});

test("defaultHasSupervisor：systemd 判据不变；darwin 走 launchd；非 darwin 不查 launchd", () => {
  assert.equal(defaultHasSupervisor({ INVOCATION_ID: "abc" }, "linux"), true);
  assert.equal(defaultHasSupervisor({ INVOCATION_ID: "abc" }, "darwin"), true);
  // darwin 但无 XPC_SERVICE_NAME → false（本机若无 /run/systemd/system 则为纯 launchd 判定）
  assert.equal(defaultHasSupervisor({}, "darwin"), false);
  // darwin + 终端上下文 "0" → false
  assert.equal(defaultHasSupervisor({ XPC_SERVICE_NAME: "0" }, "darwin"), false);
  // darwin + 不存在的 job label → launchctl print 失败 → false（诚实方向）
  assert.equal(defaultHasSupervisor({ XPC_SERVICE_NAME: "com.agentory.definitely-not-registered" }, "darwin"), false);
});

test("manualRestartCommand：darwin 给 launchctl kickstart（带真 label），linux 给 systemctl", () => {
  assert.equal(
    manualRestartCommand({ XPC_SERVICE_NAME: "com.agentory.node-daemon" }, "darwin"),
    "launchctl kickstart -k gui/$(id -u)/com.agentory.node-daemon",
  );
  assert.equal(
    manualRestartCommand({}, "darwin"),
    "launchctl kickstart -k gui/$(id -u)/com.agentory.node-daemon",
    "label 取不到时回落缺省 label",
  );
  assert.equal(manualRestartCommand({}, "linux"), "sudo systemctl restart agentory-node");
});
