// 节点侧凭据物化测试（connection-credentials · ADR-016 决策 5/6）：
// 0700 目录 / 0600 私钥 / 密码不落盘（SSHPASS_n env）/ sshpass 缺失诚实降级 /
// 上下文零凭据正文 / 用完即删 / TTL 清扫只认前缀。
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { CredentialPayload } from "@agentoryhq/shared";
import {
  CRED_DIR_PREFIX,
  buildConnectionContext,
  cleanupSession,
  materializeSession,
  sweepStaleCredentialDirs,
} from "./credentials.js";

const KEY_BODY = "-----BEGIN OPENSSH PRIVATE KEY-----\nNODE-TEST-SECRET\n-----END OPENSSH PRIVATE KEY-----";
const PW = "node-test-password";

function keyPayload(over: Partial<CredentialPayload> = {}): CredentialPayload {
  return {
    name: "prod-txy",
    kind: "ssh",
    host: "43.108.59.81",
    port: 22,
    username: "deploy",
    auth: "key",
    privateKey: KEY_BODY,
    ...over,
  };
}

function pwPayload(over: Partial<CredentialPayload> = {}): CredentialPayload {
  return {
    name: "staging-pw",
    kind: "ssh",
    host: "47.92.113.20",
    port: 22,
    username: "root",
    auth: "password",
    password: PW,
    ...over,
  };
}

function tmpRoot(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "cred-test-root-"));
}

test("私钥物化：0700 目录 + 0600 文件 + 结尾换行 + 命令零正文", () => {
  const root = tmpRoot();
  try {
    const s = materializeSession([keyPayload()], { tmpRoot: root, hasSshpass: true });
    assert.ok(path.basename(s.dir).startsWith(CRED_DIR_PREFIX));
    assert.equal(fs.statSync(s.dir).mode & 0o777, 0o700, "会话目录 0700");
    const item = s.items[0];
    assert.equal(item.available, true);
    assert.ok(item.keyPath);
    assert.equal(fs.statSync(item.keyPath).mode & 0o777, 0o600, "私钥文件 0600");
    assert.equal(fs.readFileSync(item.keyPath, "utf8"), `${KEY_BODY}\n`);
    assert.ok(item.command?.includes(`ssh -i ${item.keyPath}`));
    assert.ok(item.command?.includes("deploy@43.108.59.81"));
    assert.ok(!item.command?.includes("NODE-TEST-SECRET"), "命令零私钥正文");
    assert.deepEqual(s.env, {}, "纯私钥无需 env");
    assert.ok(!s.context.includes("NODE-TEST-SECRET"), "上下文零私钥正文");
    cleanupSession(s);
    assert.equal(fs.existsSync(s.dir), false, "用完即删");
    cleanupSession(s); // 幂等
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("密码物化：不落盘，SSHPASS_n env + 命令只引用变量名", () => {
  const root = tmpRoot();
  try {
    const s = materializeSession([pwPayload()], { tmpRoot: root, hasSshpass: true });
    const item = s.items[0];
    assert.equal(item.available, true);
    assert.equal(item.keyPath, undefined, "密码零文件");
    assert.equal(s.env.SSHPASS_1, PW);
    assert.ok(item.command?.includes('SSHPASS="$SSHPASS_1" sshpass -e ssh'));
    assert.ok(!item.command?.includes(PW), "命令零密码正文");
    assert.ok(!s.context.includes(PW), "上下文零密码正文");
    // 目录内只有空目录，无任何密码文件。
    assert.deepEqual(fs.readdirSync(s.dir), []);
    cleanupSession(s);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("多凭据：SSHPASS_n 按序分配；私钥+passphrase 走 sshpass -P", () => {
  const root = tmpRoot();
  try {
    const s = materializeSession(
      [pwPayload(), keyPayload({ name: "with-pp", passphrase: "pp-secret" }), keyPayload({ name: "plain" })],
      { tmpRoot: root, hasSshpass: true },
    );
    assert.equal(s.env.SSHPASS_1, PW);
    assert.equal(s.env.SSHPASS_2, "pp-secret");
    assert.equal(s.items[1].command?.includes("sshpass -P passphrase -e"), true);
    assert.ok(!s.items[1].command?.includes("pp-secret"));
    assert.equal(s.items[2].available, true);
    assert.equal(s.items[2].envVar, undefined);
    assert.ok(!s.context.includes("pp-secret"));
    cleanupSession(s);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("sshpass 缺失：密码/带口令私钥诚实 unavailable + 人工指引，纯私钥不受影响", () => {
  const root = tmpRoot();
  try {
    const s = materializeSession([pwPayload(), keyPayload({ passphrase: "pp" }), keyPayload({ name: "plain" })], {
      tmpRoot: root,
      hasSshpass: false,
    });
    assert.equal(s.items[0].available, false);
    assert.match(s.items[0].reason ?? "", /sshpass/);
    assert.equal(s.items[1].available, false);
    assert.equal(s.items[2].available, true, "无口令私钥不依赖 sshpass");
    assert.deepEqual(s.env, {}, "不可用凭据零 env 注入");
    assert.ok(s.context.includes("不可用的连接"));
    assert.ok(!s.context.includes(PW));
    cleanupSession(s);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("denials 进上下文（诚实披露），零正文", () => {
  const ctx = buildConnectionContext([], [{ label: "cred_x", reason: "not authorized for this agent" }]);
  assert.ok(ctx.includes("cred_x"));
  assert.ok(ctx.includes("not authorized"));
  assert.ok(ctx.includes("不要伪造成功"));
});

test("TTL 清扫：只删前缀命中且超龄目录；新目录/无关目录不动", () => {
  const root = tmpRoot();
  try {
    const stale = path.join(root, `${CRED_DIR_PREFIX}stale`);
    const fresh = path.join(root, `${CRED_DIR_PREFIX}fresh`);
    const other = path.join(root, "unrelated-dir");
    for (const d of [stale, fresh, other]) fs.mkdirSync(d);
    const now = Date.now();
    const old = new Date(now - 31 * 60 * 1000);
    fs.utimesSync(stale, old, old);
    fs.utimesSync(other, old, old);
    const swept = sweepStaleCredentialDirs({ tmpRoot: root, now, ttlMs: 30 * 60 * 1000 });
    assert.equal(swept, 1);
    assert.equal(fs.existsSync(stale), false);
    assert.equal(fs.existsSync(fresh), true);
    assert.equal(fs.existsSync(other), true, "非前缀目录不碰");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
// ─── npm 型物化（platform-credentials · ADR-016 决策 9）───

function npmPayload(over: Partial<CredentialPayload> = {}): CredentialPayload {
  return {
    name: "npm-publish",
    kind: "npm",
    host: "registry.npmjs.org",
    registry: "https://registry.npmjs.org",
    token: "npm_TEST_TOKEN_SECRET",
    ...over,
  };
}

test("npm 物化：.npmrc 0600 + NPM_CONFIG_USERCONFIG + 上下文零 token", () => {
  const root = tmpRoot();
  try {
    const s = materializeSession([npmPayload()], { tmpRoot: root, hasSshpass: true });
    const item = s.items[0];
    assert.equal(item.available, true);
    const npmrc = s.env.NPM_CONFIG_USERCONFIG;
    assert.ok(npmrc, "NPM_CONFIG_USERCONFIG 注入");
    assert.equal(fs.statSync(npmrc).mode & 0o777, 0o600, ".npmrc 0600");
    const content = fs.readFileSync(npmrc, "utf8");
    assert.ok(content.includes("registry=https://registry.npmjs.org"));
    assert.ok(content.includes("//registry.npmjs.org/:_authToken=npm_TEST_TOKEN_SECRET"));
    assert.ok(!s.context.includes("npm_TEST_TOKEN_SECRET"), "上下文零 token");
    assert.ok(item.command?.includes("npm whoami"));
    assert.ok(!item.command?.includes("npm_TEST_TOKEN_SECRET"));
    cleanupSession(s);
    assert.equal(fs.existsSync(npmrc), false, "用完即删");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("npm 多 registry 合并单份 .npmrc；同 registry 先序胜后序诚实 unavailable", () => {
  const root = tmpRoot();
  try {
    const s = materializeSession(
      [
        npmPayload(),
        npmPayload({ name: "npm-private", registry: "https://npm.example.com", host: "npm.example.com", token: "npm_PRIVATE_TOKEN" }),
        npmPayload({ name: "npm-dup", token: "npm_DUP_TOKEN" }),
      ],
      { tmpRoot: root, hasSshpass: true },
    );
    assert.equal(s.items[0].available, true);
    assert.equal(s.items[1].available, true);
    assert.equal(s.items[2].available, false, "同 registry 后序 unavailable");
    assert.match(s.items[2].reason ?? "", /先序凭证/);
    const content = fs.readFileSync(s.env.NPM_CONFIG_USERCONFIG, "utf8");
    assert.ok(content.includes("//registry.npmjs.org/:_authToken=npm_TEST_TOKEN_SECRET"));
    assert.ok(content.includes("//npm.example.com/:_authToken=npm_PRIVATE_TOKEN"));
    assert.ok(!content.includes("npm_DUP_TOKEN"), "后序 token 不落盘");
    assert.ok(!s.context.includes("npm_PRIVATE_TOKEN"));
    // 首行 registry = 先序档案的 registry。
    assert.equal(content.split("\n")[0], "registry=https://registry.npmjs.org");
    cleanupSession(s);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("npm 缺 token / 非法 registry → 诚实 unavailable；SSH+ npm 混合会话共存", () => {
  const root = tmpRoot();
  try {
    const s = materializeSession(
      [npmPayload({ token: undefined }), npmPayload({ name: "bad-reg", registry: "not-a-url" }), keyPayload(), npmPayload({ name: "ok" })],
      { tmpRoot: root, hasSshpass: true },
    );
    assert.equal(s.items[0].available, false);
    assert.equal(s.items[1].available, false);
    assert.equal(s.items[2].available, true, "SSH 私钥不受影响");
    assert.equal(s.items[3].available, true);
    assert.ok(s.env.NPM_CONFIG_USERCONFIG);
    assert.ok(s.items[2].keyPath);
    cleanupSession(s);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
