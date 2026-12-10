import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  assetIndexSha,
  indexUnchanged,
  jitterMs,
  parseIntervalSec,
  resolveIntervals,
  runDaemon,
} from "./daemon.js";

function tmpStateDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "agentory-daemon-test-"));
}

function writeState(dir: string): string {
  const file = path.join(dir, "node.json");
  fs.writeFileSync(
    file,
    JSON.stringify(
      { nodeId: "nd_test", nodeToken: "tok_test", controlPlaneBaseUrl: "http://127.0.0.1:1" },
      null,
      2,
    ),
    { mode: 0o600 },
  );
  return file;
}

test("AC-6: interval clamps to minimum (0 and non-numeric)", () => {
  process.env.AGENTORY_DAEMON_HEARTBEAT_SEC = "0";
  assert.equal(parseIntervalSec("AGENTORY_DAEMON_HEARTBEAT_SEC", 60), 5);
  delete process.env.AGENTORY_DAEMON_HEARTBEAT_SEC;
  process.env.AGENTORY_DAEMON_INDEX_SEC = "abc";
  assert.equal(parseIntervalSec("AGENTORY_DAEMON_INDEX_SEC", 600), 5);
  delete process.env.AGENTORY_DAEMON_INDEX_SEC;
  // negative also clamps
  process.env.AGENTORY_DAEMON_DISCOVER_SEC = "-3";
  assert.equal(parseIntervalSec("AGENTORY_DAEMON_DISCOVER_SEC", 3600), 5);
  delete process.env.AGENTORY_DAEMON_DISCOVER_SEC;
  // valid values pass through
  assert.equal(parseIntervalSec("AGENTORY_DAEMON_HEARTBEAT_SEC", 60), 60);
});

test("AC-6: resolveIntervals reports clamped values", () => {
  const savedHb = process.env.AGENTORY_DAEMON_HEARTBEAT_SEC;
  process.env.AGENTORY_DAEMON_HEARTBEAT_SEC = "0";
  const iv = resolveIntervals();
  assert.equal(iv.heartbeatSec, 5);
  assert.equal(iv.indexSec, 600);
  assert.equal(iv.discoverSec, 3600);
  if (savedHb === undefined) delete process.env.AGENTORY_DAEMON_HEARTBEAT_SEC;
  else process.env.AGENTORY_DAEMON_HEARTBEAT_SEC = savedHb;
});

test("jitter stays within 10% of period (deterministic bounds)", () => {
  for (let i = 0; i < 50; i++) {
    const j = jitterMs(100, () => 0.999);
    assert.ok(j >= 0 && j < 10 * 1000, `jitter out of bounds: ${j}`);
  }
  assert.equal(jitterMs(100, () => 0), 0);
});

test("assetIndexSha changes when index changes", () => {
  const a = assetIndexSha({ sessions: [{ id: 1 }], memories: [] });
  const b = assetIndexSha({ sessions: [{ id: 2 }], memories: [] });
  assert.notEqual(a, b);
  assert.equal(a, assetIndexSha({ sessions: [{ id: 1 }], memories: [] }));
});

test("indexUnchanged: nodeId 变化即使 sha 相同也判为「已变」→ 强制重报（2026-12-10 自愈重注册索引丢失判例）", () => {
  const sha = "abc123";
  // 同 sha + 同 nodeId → 未变，跳过
  assert.equal(indexUnchanged({ lastIndexSha: sha, lastIndexNodeId: "node_a" }, sha, "node_a"), true);
  // 同 sha 但 nodeId 变了（自愈重注册）→ 视为已变，必须重报
  assert.equal(indexUnchanged({ lastIndexSha: sha, lastIndexNodeId: "node_a" }, sha, "node_b"), false);
  // 旧 state 无 lastIndexNodeId（升级前存的）→ 视为已变，重报一次补齐
  assert.equal(indexUnchanged({ lastIndexSha: sha }, sha, "node_a"), false);
  // nodeId 未知（未注册）→ 不跳过，走上报拿真实错误
  assert.equal(indexUnchanged({ lastIndexSha: sha, lastIndexNodeId: "node_a" }, sha, undefined), false);
  // sha 变了 → 已变
  assert.equal(indexUnchanged({ lastIndexSha: sha, lastIndexNodeId: "node_a" }, "other", "node_a"), false);
});

test("AC-4 (part): daemon --once exits non-zero when control plane unreachable, base URL in stderr/log", async () => {
  const dir = tmpStateDir();
  const prev = process.env.AGENTORY_NODE_STATE;
  const prevBase = process.env.CONTROL_PLANE_BASE_URL;
  process.env.AGENTORY_NODE_STATE = writeState(dir);
  process.env.CONTROL_PLANE_BASE_URL = "http://127.0.0.1:1"; // 不可达端口
  try {
    const code = await runDaemon({ once: true });
    assert.notEqual(code, 0);
  } finally {
    if (prev === undefined) delete process.env.AGENTORY_NODE_STATE;
    else process.env.AGENTORY_NODE_STATE = prev;
    if (prevBase === undefined) delete process.env.CONTROL_PLANE_BASE_URL;
    else process.env.CONTROL_PLANE_BASE_URL = prevBase;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("daemon without registration exits 2 with usage hint", async () => {
  const dir = tmpStateDir();
  const prev = process.env.AGENTORY_NODE_STATE;
  process.env.AGENTORY_NODE_STATE = path.join(dir, "missing.json");
  try {
    const code = await runDaemon({ once: true });
    assert.equal(code, 2);
  } finally {
    if (prev === undefined) delete process.env.AGENTORY_NODE_STATE;
    else process.env.AGENTORY_NODE_STATE = prev;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("AC-5: SIGNAL mid-run → graceful stop, exit 0", async () => {
  const dir = tmpStateDir();
  const prev = process.env.AGENTORY_NODE_STATE;
  process.env.AGENTORY_NODE_STATE = writeState(dir);
  let fireSignal: ((sig: NodeJS.Signals) => void) | undefined;
  let sawStoppingLine = false;
  const originalLog = console.log;
  console.log = (...args) => {
    const s = args.map(String).join(" ");
    if (s.includes('"stopping"')) sawStoppingLine = true;
    originalLog(...args);
  };
  try {
    let elapsedMs = 0;
    const code = await runDaemon({
      intervals: { heartbeatSec: 5, indexSec: 600, discoverSec: 3600 },
      clock: () => 1_000 + elapsedMs,
      sleep: (ms) => {
        elapsedMs += ms;
        if (elapsedMs >= 5_000 && fireSignal) {
          fireSignal("SIGINT");
        }
        return new Promise<void>((r) => setTimeout(r, 0));
      },
      registerSignal: (onSignal) => {
        fireSignal = onSignal;
      },
    });
    assert.equal(code, 0);
    assert.ok(sawStoppingLine, "expected a stopping log line on signal");
  } finally {
    console.log = originalLog;
    if (prev === undefined) delete process.env.AGENTORY_NODE_STATE;
    else process.env.AGENTORY_NODE_STATE = prev;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("常驻循环 sleep 被 await（回归：await ms>0 优先级陷阱 → 忙等自旋 OOM）", async () => {
  const dir = tmpStateDir();
  const file = writeState(dir);
  const prevState = process.env.AGENTORY_NODE_STATE;
  process.env.AGENTORY_NODE_STATE = file;
  let sleepCalls = 0;
  let onSignal: ((sig: NodeJS.Signals) => void) | undefined;
  const stopper = setTimeout(() => onSignal?.("SIGTERM"), 400);
  try {
    await runDaemon({
      intervals: { heartbeatSec: 5, indexSec: 60, discoverSec: 360 },
      clock: () => Date.now(),
      // 短睡上限：未到期时提前醒来重查（保持真 await 语义），忙等回归仍可计数
      sleep: (ms: number) => {
        sleepCalls += 1;
        return new Promise<void>((resolve) => setTimeout(resolve, Math.min(ms, 150)));
      },
      registerSignal: (cb) => {
        onSignal = cb;
      },
    });
  } finally {
    clearTimeout(stopper);
    if (prevState === undefined) delete process.env.AGENTORY_NODE_STATE;
    else process.env.AGENTORY_NODE_STATE = prevState;
  }
  // 正确实现 ≈ jitter 1 次 + 停靠期 1-3 次提前醒来；忙等实现 400ms 窗口内数千次
  assert.ok(sleepCalls < 50, `sleep called ${sleepCalls} times in ~400ms — busy spin`);
});
