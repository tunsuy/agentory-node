#!/usr/bin/env node
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { PKG_VERSION, controlPlaneBaseUrl, jsonHealth } from "@agentoryhq/shared";
import { detectCursorBridge, installCursorBridge, uninstallCursorBridge } from "@agentoryhq/adapter-cursor";
import { resolveBridgeExtensionDir } from "./cursor-bridge.js";
import { applyPendingAligns, fulfillPendingTranscripts, fulfillPendingUpgrades, heartbeat, registerNode, reportAssetIndex, reportDiscovery } from "./client.js";
import { buildInstallArgv, performSelfUpgrade } from "./self-upgrade.js";
import { discoverAssetIndex } from "./asset-index.js";
import { discoverAgents } from "./discover.js";
import { runDaemon } from "./daemon.js";

function flag(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(name);
  if (i < 0) return undefined;
  return argv[i + 1];
}

export async function runCli(argv: string[]): Promise<number> {
  const cmd = argv[2] ?? "version";
  if (cmd === "version" || cmd === "-v" || cmd === "--version") {
    const body = jsonHealth("node");
    console.log(`${body.service} ${PKG_VERSION}`);
    return 0;
  }
  if (cmd === "ping") {
    const base = controlPlaneBaseUrl();
    try {
      const res = await fetch(`${base}/health`);
      const text = await res.text();
      console.log(res.status, text);
      return res.ok ? 0 : 1;
    } catch (err) {
      console.error(`unreachable ${base}:`, err instanceof Error ? err.message : err);
      return 2;
    }
  }
  if (cmd === "register") {
    const token = flag(argv, "--token") ?? process.env.AGENTORY_NODE_ROOT_TOKEN;
    if (!token) {
      console.error("usage: agentory-node register --token <node_root_token>");
      return 2;
    }
    const name = flag(argv, "--name") ?? "local";
    return registerNode(token, name);
  }
  if (cmd === "heartbeat") return heartbeat();
  if (cmd === "discover") {
    if (argv.includes("--dry-run")) {
      console.log(JSON.stringify({ agents: discoverAgents() }, null, 2));
      return 0;
    }
    return reportDiscovery();
  }
  if (cmd === "asset-index") {
    if (argv.includes("--dry-run")) {
      console.log(JSON.stringify(discoverAssetIndex(), null, 2));
      return 0;
    }
    return reportAssetIndex();
  }
  if (cmd === "align") {
    return applyPendingAligns();
  }
  if (cmd === "transcript") {
    return fulfillPendingTranscripts();
  }
  if (cmd === "daemon") {
    return runDaemon({ once: argv.includes("--once") });
  }
  if (cmd === "self-upgrade") {
    // 手工升级入口（运维/冒烟用）：
    //   agentory-node self-upgrade <version>      装 + 自验 + 按需重启
    //   agentory-node self-upgrade <version> --dry-run  只打印将执行的命令，零副作用
    //   agentory-node self-upgrade --pending      走控制面 pending 通道（同 daemon）
    const version = argv[3] && !argv[3].startsWith("--") ? argv[3] : undefined;
    if (argv.includes("--pending")) {
      return fulfillPendingUpgrades();
    }
    if (!version) {
      console.error("usage: agentory-node self-upgrade <version> [--dry-run] | --pending");
      return 2;
    }
    if (argv.includes("--dry-run")) {
      const { cmd: bin, args } = buildInstallArgv(version);
      console.log(JSON.stringify({ dryRun: true, version, cmd: bin, args }, null, 2));
      return 0;
    }
    const outcome = await performSelfUpgrade(version);
    console.log(JSON.stringify(outcome.report, null, 2));
    if (outcome.shouldExit) {
      // CLI 手工路径：本进程退出**不等于** daemon 生效——常驻 daemon 仍在内存里跑旧代码。
      // 诚实提示人工重启，不假装已完成（daemon 通道路径才由 supervisor 自动拉起）。
      console.error("已安装并通过自验；常驻 daemon 需重启才生效：sudo systemctl restart agentory-node");
      return 0;
    }
    return outcome.report.status === "failed" ? 1 : 0;
  }
  if (cmd === "cursor-bridge") {
    const action = argv[3] ?? "status";
    const extensionSourceDir = resolveBridgeExtensionDir();
    const deps = extensionSourceDir ? { extensionSourceDir } : {};
    if (action === "status") {
      console.log(JSON.stringify(detectCursorBridge(deps), null, 2));
      return 0;
    }
    if (action === "install") {
      const result = installCursorBridge(deps);
      console.log(JSON.stringify(result, null, 2));
      return result.ok ? 0 : 1;
    }
    if (action === "uninstall") {
      const result = uninstallCursorBridge(deps);
      console.log(JSON.stringify(result, null, 2));
      return result.ok ? 0 : 1;
    }
    console.error("usage: agentory-node cursor-bridge <status|install|uninstall>");
    return 2;
  }
  console.error("usage: agentory-node <version|ping|register|heartbeat|discover|asset-index|align|transcript|daemon|self-upgrade <version>|cursor-bridge [status|install|uninstall] [--once]>");
  return 2;
}

const thisFile = fileURLToPath(import.meta.url);
function isCliEntry(argv1: string | undefined): boolean {
  if (!argv1) return false;
  try {
    const resolved = fileURLToPath(pathToFileURL(path.resolve(argv1)));
    if (resolved === thisFile) return true;
  } catch {
    /* ignore */
  }
  const base = path.basename(argv1);
  return base === "agentory-node" || base === "agentory-node.js";
}
if (isCliEntry(process.argv[1])) {
  runCli(process.argv).then((code) => process.exit(code));
}
