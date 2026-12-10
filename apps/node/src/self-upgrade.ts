import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { PKG_VERSION, parseNodeVersion } from "@agentoryhq/shared";
import type { NodeUpgradeReport } from "@agentoryhq/shared";

/**
 * 节点运行时自升级（node-version-upgrade · ADR-015）。
 *
 * 边界（决策 1-5，违反即红线）：
 * - wire 只给版本号；**包名 / registry / 命令形状永不来自控制面**，由本机 env
 *   `AGENTORY_NODE_INSTALL_CMD` 授权（缺省 `npm install -g @agentoryhq/node@{version}`）。
 * - **零提权**：不内置 sudo、不改属主、不写 sudoers。权限不足 = 诚实 failed +
 *   可复制的人工命令。
 * - **先自验后退出**：装完跑 `agentory-node version` 比对目标版本，不符则不重启，
 *   保住当前可用版本。
 * - **无 supervisor 不自动退出**：探测不到 supervisor（systemd/launchd）就回报
 *   installed-restart-required，进程继续跑（新版已在盘上，人工重启即生效）——
 *   避免把裸起的节点搞下线。launchd 探测 2026-12-10 补（ADR-015 决策 5 修订）：
 *   此前只认 systemd，Mac 节点（launchd KeepAlive 拉得回来）恒落「需手工重启」。
 * - 执行走 `execFile`（零 shell），带 timeout + maxBuffer 帽，照 github-task.ts
 *   的「零 shell 注入面」形状；runner 可注入以便测试。
 */

/** 缺省安装命令形状；`{version}` 由已通过白名单校验的版本号替换。 */
export const DEFAULT_INSTALL_CMD = "npm install -g @agentoryhq/node@{version}";
/** 安装超时（npm 全局安装含依赖解析，给足但必须有界——api() 无 timeout 的既存债不在此复制）。 */
export const INSTALL_TIMEOUT_MS = 300_000;
/** 自验命令超时（本地二进制启动，秒级足够）。 */
export const VERIFY_TIMEOUT_MS = 30_000;
const MAX_BUFFER = 4 * 1024 * 1024;

export type RunResult = { code: number; stdout: string; stderr: string };
export type RunFn = (cmd: string, args: string[], timeoutMs: number) => Promise<RunResult>;

export type UpgradeDeps = {
  /** 命令执行器（测试注入；缺省 execFile，零 shell）。 */
  run?: RunFn;
  env?: NodeJS.ProcessEnv;
  /** 目标安装目录是否可写（测试注入；缺省按当前包所在目录探测）。 */
  probeWritable?: () => boolean;
  /** 是否有 supervisor 会把进程拉回来（测试注入；缺省探测 systemd）。 */
  hasSupervisor?: () => boolean;
  /** 自验通过且已回报后的退出动作（测试注入；缺省 process.exit(0)）。 */
  exit?: (code: number) => void;
  /** 当前运行版本（测试注入；缺省 PKG_VERSION）。 */
  currentVersion?: string;
};

export type UpgradeOutcome = {
  report: NodeUpgradeReport;
  /** true = 调用方回报成功后应退出进程交 supervisor 拉起新版本。 */
  shouldExit: boolean;
};

/** 缺省 runner：execFile（零 shell），超时 kill，输出截断到 maxBuffer。 */
export function defaultRun(cmd: string, args: string[], timeoutMs: number): Promise<RunResult> {
  return new Promise((resolve) => {
    execFile(
      cmd,
      args,
      { timeout: timeoutMs, maxBuffer: MAX_BUFFER, windowsHide: true },
      (err, stdout, stderr) => {
        let code = 0;
        if (err) {
          // 非零退出时 err.code 是数字退出码；超时是字符串 "ETIMEDOUT" → 归一为 124
          code = typeof err.code === "number" ? err.code : 124;
        }
        resolve({ code, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
      },
    );
  });
}

/**
 * 当前运行的 @agentoryhq/node 包目录（沿 import.meta.url 上溯找 package.json）。
 * 找不到（非常规安装）→ undefined，跳过可写性预检、交给安装命令自己报错。
 */
export function installedPackageDir(fromUrl = import.meta.url): string | undefined {
  try {
    let dir = path.dirname(new URL(fromUrl).pathname);
    for (let i = 0; i < 8; i += 1) {
      const pkg = path.join(dir, "package.json");
      if (fs.existsSync(pkg)) {
        const name = (JSON.parse(fs.readFileSync(pkg, "utf8")) as { name?: unknown }).name;
        if (name === "@agentoryhq/node") return dir;
      }
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  } catch {
    /* 探测失败 = 不预检，安装命令自己会报真实错 */
  }
  return undefined;
}

/**
 * 缺省可写性预检：npm 替换包目录需要对**其父目录**可写。
 * 本机判例：/usr/local/lib/node_modules 顶层 admin 可写，但 @agentoryhq/ 子树
 * root 属主 → 以 admin 身份 npm i -g 会 EACCES。预检让失败发生在动手之前。
 */
export function defaultProbeWritable(): boolean {
  const pkgDir = installedPackageDir();
  if (!pkgDir) return true; // 无法定位 → 不预检（宁可让安装命令报真实错）
  try {
    fs.accessSync(path.dirname(pkgDir), fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * 缺省 supervisor 探测：
 * - systemd：给自己拉起的服务注入 INVOCATION_ID；/run/systemd/system 存在 = 本机由 systemd 管。
 * - launchd（macOS，2026-12-10 补）：XPC_SERVICE_NAME = launchd 给受管 job 注入的 label
 *   （终端/GUI 上下文为 "0"/"-"/application.*，排除），再 `launchctl print` 核对
 *   **pid = 本进程**（排除 ssh/终端继承 env 的假阳性）且 job 带 **keepalive**
 *   （exit 0 后 launchd 才会拉回来；条件形 KeepAlive={SuccessfulExit:false} 对
 *   exit 0 不重启，不算守护——宁严勿松，错判方向恒为「多一步人工重启」）。
 * 两者皆无 → 认为没人会拉回来。
 */
export function defaultHasSupervisor(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (env.INVOCATION_ID) return true;
  if (platform === "darwin") return launchdSupervised(env);
  try {
    return fs.existsSync("/run/systemd/system");
  } catch {
    return false;
  }
}

/**
 * 从 env 提取 launchd job label；非 launchd 服务上下文（终端 shell = "0"、
 * GUI 应用 = application.* 前缀、ssh 会话可能为 "-"）→ null。纯函数，可测。
 */
export function launchdJobLabel(env: NodeJS.ProcessEnv): string | null {
  const label = (env.XPC_SERVICE_NAME ?? "").trim();
  if (!label || label === "0" || label === "-" || label.startsWith("application.")) return null;
  return label;
}

/**
 * 解析 `launchctl print <domain>/<label>` 输出：本 pid 就是该 job 且 job 带
 * keepalive 才算「退出后会被拉回来」。纯函数，可测。
 */
export function launchdPrintSupervises(printOutput: string, pid: number): boolean {
  const isThisProcess = new RegExp(`^\\s*pid\\s*=\\s*${pid}\\s*$`, "m").test(printOutput);
  const keepsAlive = /^\s*properties\s*=.*\bkeepalive\b/im.test(printOutput);
  return isThisProcess && keepsAlive;
}

/** launchd 受管判定：label 从 env 来，print 走 execFileSync（零 shell，有界超时）。 */
function launchdSupervised(env: NodeJS.ProcessEnv): boolean {
  const label = launchdJobLabel(env);
  if (!label) return false;
  const uid = typeof process.getuid === "function" ? process.getuid() : -1;
  // 用户 LaunchAgent 在 gui/<uid>；root LaunchDaemon 在 system（print 失败自然落到下一个）
  const targets = [`gui/${uid}/${label}`, `system/${label}`];
  for (const target of targets) {
    try {
      const out = execFileSync("launchctl", ["print", target], {
        timeout: 10_000,
        maxBuffer: MAX_BUFFER,
        encoding: "utf8",
        windowsHide: true,
        stdio: ["ignore", "pipe", "ignore"],
      });
      if (launchdPrintSupervises(out, process.pid)) return true;
    } catch {
      /* job 不在此 domain / launchctl 不可用 → 试下一个，都失败 = 无 supervisor（诚实方向） */
    }
  }
  return false;
}

/** 平台对应的人工重启命令（失败提示用；label 取不到时给通用形态）。 */
export function manualRestartCommand(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform === "darwin") {
    const label = launchdJobLabel(env) ?? "com.agentory.node-daemon";
    return `launchctl kickstart -k gui/$(id -u)/${label}`;
  }
  return "sudo systemctl restart agentory-node";
}

/** 人工兜底命令（失败原因里给出，可直接复制；权限不足时提示 sudo 形态）。 */
export function manualCommand(version: string, env: NodeJS.ProcessEnv = process.env): string {
  const tmpl = env.AGENTORY_NODE_INSTALL_CMD?.trim() || DEFAULT_INSTALL_CMD;
  return tmpl.replaceAll("{version}", version);
}

/** 把 env 里的命令形状拆成 argv（零 shell）：按空白切分，{version} 逐 token 替换。 */
export function buildInstallArgv(version: string, env: NodeJS.ProcessEnv = process.env): { cmd: string; args: string[] } {
  const tmpl = env.AGENTORY_NODE_INSTALL_CMD?.trim() || DEFAULT_INSTALL_CMD;
  const tokens = tmpl.split(/\s+/).filter(Boolean).map((t) => t.replaceAll("{version}", version));
  return { cmd: tokens[0] ?? "npm", args: tokens.slice(1) };
}

function fail(version: string, error: string, noRetry: boolean): UpgradeOutcome {
  return { report: { version, status: "failed", error, noRetry, at: new Date().toISOString() }, shouldExit: false };
}

/**
 * 执行一次升级。**本函数不退出进程、不发网络请求**——它只返回报告与「是否应退出」，
 * 由调用方（client.ts）先 POST 回报成功、再按 shouldExit 退出，确保控制面永远知道结果
 * （决策 4：不出现「装了但没人知道」）。
 */
export async function performSelfUpgrade(
  targetVersion: string,
  deps: UpgradeDeps = {},
): Promise<UpgradeOutcome> {
  const env = deps.env ?? process.env;
  const run = deps.run ?? defaultRun;
  const current = deps.currentVersion ?? PKG_VERSION;
  const at = () => new Date().toISOString();

  // 1. 版本号白名单（AC-10）：wire 传来的东西一律先验形状，不合规零执行
  const version = parseNodeVersion(targetVersion);
  if (!version) {
    return {
      report: { version: String(targetVersion).slice(0, 64), status: "failed", error: "版本号不合法（仅接受 x.y.z[-prerelease]）", noRetry: true, at: at() },
      shouldExit: false,
    };
  }

  // 2. 幂等：已在目标版本 → 直接 installed，零副作用
  if (current === version) {
    return {
      report: { version, status: "installed", at: at() },
      shouldExit: false,
    };
  }

  // 3. 权限预检（AC-9）：仅在使用缺省命令形状时做——自定义命令（如 sudo -n …）
  //    由本机运维自行授权，预检反而会误判
  const customCmd = !!env.AGENTORY_NODE_INSTALL_CMD?.trim();
  if (!customCmd) {
    const writable = (deps.probeWritable ?? defaultProbeWritable)();
    if (!writable) {
      const manual = manualCommand(version, env);
      return fail(
        version,
        `权限不足：npm 全局目录不可写，且节点侧不提权。请在本机手工执行：sudo ${manual} && ${manualRestartCommand(env)}`,
        true,
      );
    }
  }

  // 4. 安装（execFile 零 shell + 有界超时）
  const { cmd, args } = buildInstallArgv(version, env);
  let installed: RunResult;
  try {
    installed = await run(cmd, args, INSTALL_TIMEOUT_MS);
  } catch (e) {
    return fail(version, `安装命令执行异常: ${(e as Error).message}`, false);
  }
  if (installed.code !== 0) {
    const detail = (installed.stderr || installed.stdout).trim().split("\n").slice(-3).join(" | ").slice(0, 400);
    const noRetry = /EACCES|EPERM|permission denied/i.test(detail);
    const manual = manualCommand(version, env);
    return fail(
      version,
      `安装失败(exit ${installed.code}): ${detail || "无输出"}` +
        (noRetry ? ` —— 请在本机手工执行：${manual}` : ""),
      noRetry,
    );
  }

  // 5. 自验（决策 4）：新装的 CLI 必须报出目标版本，否则不重启
  const verifyBin = env.AGENTORY_NODE_VERIFY_CMD?.trim() || "agentory-node";
  let verify: RunResult;
  try {
    verify = await run(verifyBin, ["version"], VERIFY_TIMEOUT_MS);
  } catch (e) {
    return fail(version, `自验执行异常（未重启，当前版本 ${current} 保持可用）: ${(e as Error).message}`, true);
  }
  const reported = verify.stdout.trim();
  if (verify.code !== 0 || !reported.includes(version)) {
    return fail(
      version,
      `自验未通过（未重启，当前版本 ${current} 保持可用）：\`${verifyBin} version\` → ${reported || `exit ${verify.code}`} ${verify.stderr.trim().slice(0, 200)}`.trim(),
      true,
    );
  }

  // 6. 重启判定（决策 5）：有 supervisor 才自动退出；否则诚实回报待人工重启
  const supervised = (deps.hasSupervisor ?? (() => defaultHasSupervisor(env)))();
  if (!supervised) {
    return {
      report: {
        version,
        status: "installed-restart-required",
        error: `已装 ${version} 并通过自验，但未探测到 supervisor（systemd/launchd），进程未自动重启；请手工重启 daemon 生效`,
        at: at(),
      },
      shouldExit: false,
    };
  }
  return { report: { version, status: "installed", at: at() }, shouldExit: true };
}
