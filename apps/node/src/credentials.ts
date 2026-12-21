import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import type { CredentialPayload } from "@agentoryhq/shared";
import { CREDENTIAL_MATERIALIZE_TTL_MS, NPM_REGISTRY_DEFAULT } from "@agentoryhq/shared";

/**
 * 连接凭据节点侧物化（connection-credentials · ADR-016 决策 5/6）。
 *
 * 红线：
 * - 私钥 = 会话级临时目录（0700）内 0600 文件，会话结束即删；崩溃残留由 TTL 清扫兜底。
 * - 密码/passphrase **不落盘**——以 SSHPASS_n 环境变量注入执行子进程；给 Agent 的
 *   命令只引用变量名（`SSHPASS="$SSHPASS_1" sshpass -e ssh …`），正文永不进
 *   prompt/transcript/日志。
 * - npm 型（ADR-016 决策 9）= 会话目录内单份 .npmrc（0600）+ NPM_CONFIG_USERCONFIG
 *   env 指向它；不碰节点既有 .npmrc；token 正文零进上下文。
 * - sshpass 缺失 → 诚实 unavailable + 可复制人工指引，不自动安装任何东西。
 * - 本模块零日志；计数由调用方（client.ts）汇总输出。
 */

export const CRED_DIR_PREFIX = "agentory-cred-";

export type MaterializedCredential = {
  name: string;
  auth: CredentialPayload["auth"];
  /** 可直接执行的连接命令（含变量引用，零凭据正文）。 */
  command?: string;
  keyPath?: string;
  envVar?: string;
  available: boolean;
  reason?: string;
};

export type CredentialSession = {
  dir: string;
  items: MaterializedCredential[];
  /** 注入 invoke 子进程的 env（SSHPASS_n → 正文）；空对象 = 无需注入。 */
  env: Record<string, string>;
  /** 注入执行上下文的连接说明（零凭据正文）。 */
  context: string;
};

export type CredentialDenial = { label: string; reason: string };

const SSHPASS_INSTALL_HINT =
  "节点未安装 sshpass（Linux: apt-get install sshpass / macOS: brew install hudochenkov/sshpass/sshpass），安装后重试";

/** sshpass 探测（sshpass -V 退出 0 = 可用）；进程内缓存，可注入供测试。 */
let sshpassCache: boolean | undefined;
export function sshpassAvailable(check?: () => boolean): boolean {
  if (check) return check();
  if (sshpassCache === undefined) {
    try {
      const r = spawnSync("sshpass", ["-V"], { stdio: "ignore", timeout: 5000 });
      sshpassCache = r.status === 0;
    } catch {
      sshpassCache = false;
    }
  }
  return sshpassCache;
}

function sshOpts(port: number): string {
  // 首连新主机不交互确认 host key（headless 无 TTY，交互提示会挂死执行）。
  return `-o StrictHostKeyChecking=accept-new -p ${port}`;
}

/**
 * 物化一批已领取凭据为单会话目录。granted 载荷来自心跳领取响应（内存），
 * denials = 被拒/通道失败的诚实披露（进上下文，不进 env）。
 */
export function materializeSession(
  payloads: CredentialPayload[],
  opts: { tmpRoot?: string; hasSshpass?: boolean; denials?: CredentialDenial[] } = {},
): CredentialSession {
  const hasSshpass = opts.hasSshpass ?? sshpassAvailable();
  const dir = fs.mkdtempSync(path.join(opts.tmpRoot ?? os.tmpdir(), CRED_DIR_PREFIX));
  fs.chmodSync(dir, 0o700);
  const env: Record<string, string> = {};
  const items: MaterializedCredential[] = [];
  // npm 型（ADR-016 决策 9）：单会话合并一份 .npmrc（per-registry authToken 行）；
  // 同 registry 重复 → 先序胜，后序诚实 unavailable。
  const npmEntries = new Map<string, { registry: string; token: string }>();
  let n = 0;
  try {
    for (const p of payloads) {
      n += 1;
      const envVar = `SSHPASS_${n}`;
      const base: MaterializedCredential = { name: p.name, auth: p.auth, available: false };
      if (p.kind === "npm") {
        if (!p.token) {
          items.push({ ...base, reason: "领取载荷缺少 token 正文" });
          continue;
        }
        const registry = p.registry || NPM_REGISTRY_DEFAULT;
        let hostKey: string;
        try {
          hostKey = new URL(registry).host;
        } catch {
          items.push({ ...base, reason: `registry 非法 URL：${registry}` });
          continue;
        }
        if (npmEntries.has(hostKey)) {
          items.push({ ...base, reason: `同 registry（${hostKey}）已有先序凭证，一次会话单 registry 单令牌` });
          continue;
        }
        npmEntries.set(hostKey, { registry, token: p.token });
        items.push({
          ...base,
          available: true,
          command: `npm 认证已配置（registry: ${registry}），可直接 npm whoami / npm publish`,
        });
        continue;
      }
      if (p.auth === "key" && p.privateKey) {
        const keyPath = path.join(dir, `key-${n}`);
        // OpenSSH 私钥要求结尾换行；0600 仅属主可读。
        fs.writeFileSync(keyPath, p.privateKey.endsWith("\n") ? p.privateKey : `${p.privateKey}\n`, { mode: 0o600 });
        if (p.passphrase) {
          if (!hasSshpass) {
            items.push({ ...base, keyPath, reason: `私钥带 passphrase，${SSHPASS_INSTALL_HINT}` });
            continue;
          }
          env[envVar] = p.passphrase;
          items.push({
            ...base,
            keyPath,
            envVar,
            available: true,
            command: `SSHPASS="$${envVar}" sshpass -P passphrase -e ssh -i ${keyPath} ${sshOpts(p.port ?? 22)} ${p.username}@${p.host}`,
          });
        } else {
          items.push({
            ...base,
            keyPath,
            available: true,
            command: `ssh -i ${keyPath} ${sshOpts(p.port ?? 22)} ${p.username}@${p.host}`,
          });
        }
      } else if (p.auth === "password" && p.password) {
        if (!hasSshpass) {
          items.push({ ...base, reason: SSHPASS_INSTALL_HINT });
          continue;
        }
        env[envVar] = p.password;
        items.push({
          ...base,
          envVar,
          available: true,
          command: `SSHPASS="$${envVar}" sshpass -e ssh ${sshOpts(p.port ?? 22)} ${p.username}@${p.host}`,
        });
      } else {
        items.push({ ...base, reason: "领取载荷缺少凭据正文" });
      }
    }
    // npm 型物化：会话目录内单份 .npmrc（0600），NPM_CONFIG_USERCONFIG 指向它——
    // 只覆盖会话子进程，不碰节点全局/用户既有 .npmrc（ADR-016 决策 9）。
    if (npmEntries.size) {
      const npmrcPath = path.join(dir, ".npmrc");
      const lines: string[] = [];
      let first = true;
      for (const [hostKey, e] of npmEntries) {
        if (first) {
          lines.push(`registry=${e.registry}`);
          first = false;
        }
        lines.push(`//${hostKey}/:_authToken=${e.token}`);
      }
      fs.writeFileSync(npmrcPath, `${lines.join("\n")}\n`, { mode: 0o600 });
      env.NPM_CONFIG_USERCONFIG = npmrcPath;
    }
  } catch (err) {
    // 物化中途失败：已写文件随目录清理，诚实向上抛（调用方回流 failed）。
    cleanupSession({ dir });
    throw err;
  }
  const context = buildConnectionContext(items, opts.denials ?? []);
  return { dir, items, env, context };
}

/** 连接说明（注入执行上下文；零凭据正文——只有命令形状与变量引用）。 */
export function buildConnectionContext(
  items: MaterializedCredential[],
  denials: CredentialDenial[],
): string {
  const lines: string[] = [];
  const usable = items.filter((i) => i.available);
  const unusable = items.filter((i) => !i.available);
  if (usable.length) {
    lines.push("[本次任务可用的服务器连接]（凭据已由平台准备好；不要再向用户索要认证信息，也不要打印密钥/密码内容）");
    for (const i of usable) lines.push(`- ${i.name}: ${i.command}`);
  }
  if (unusable.length || denials.length) {
    lines.push("[不可用的连接]（如任务需要，请如实说明原因，不要伪造成功）");
    for (const i of unusable) lines.push(`- ${i.name}: ${i.reason}`);
    for (const d of denials) lines.push(`- ${d.label}: ${d.reason}`);
  }
  return lines.join("\n");
}

/** 会话结束即删（幂等；force 吞「已不存在」）。 */
export function cleanupSession(session: Pick<CredentialSession, "dir">): void {
  fs.rmSync(session.dir, { recursive: true, force: true });
}

/**
 * TTL 清扫兜底（daemon 崩溃/重启残留）：tmpRoot 下前缀命中且 mtime 超龄的目录整删。
 * 只认本模块前缀 + 目录类型，不碰其他文件；now/ttl 可注入供测试。
 */
export function sweepStaleCredentialDirs(
  opts: { tmpRoot?: string; now?: number; ttlMs?: number } = {},
): number {
  const root = opts.tmpRoot ?? os.tmpdir();
  const now = opts.now ?? Date.now();
  const ttl = opts.ttlMs ?? CREDENTIAL_MATERIALIZE_TTL_MS;
  let swept = 0;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const e of entries) {
    if (!e.name.startsWith(CRED_DIR_PREFIX) || !e.isDirectory()) continue;
    const dir = path.join(root, e.name);
    try {
      const st = fs.statSync(dir);
      if (now - st.mtimeMs < ttl) continue;
      fs.rmSync(dir, { recursive: true, force: true });
      swept += 1;
    } catch {
      /* 竞态/权限：跳过，下轮再试 */
    }
  }
  return swept;
}