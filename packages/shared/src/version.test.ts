import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { PKG_VERSION, jsonHealth } from "./index.js";

/**
 * 版本 SSOT 机械闸（node-version-upgrade AC-3 · ADR-015 决策 7）。
 *
 * PKG_VERSION 是手写常量,历史上漂移过多次(0.1.8 "fix PKG_VERSION constant"；
 * OSS 仓 0.1.17 升版时五包 package.json 改了而常量与根漏改,`agentory-node version`
 * 因此谎报 0.1.16)。控制面据节点上报版本判断「要不要升级」,SSOT 错 = 决策错,
 * 故把一致性钉成测试。
 *
 * 双仓兼容:私有仓 agentory 是 SSOT,root/子包 package.json 是占位版本(0.0.0/0.1.1),
 * 真实版本由 PKG_VERSION 承载、导出脚本据此派生 OSS 版本(#199)——此时跳过锁步断言,
 * 只校验 PKG_VERSION 自身合法。OSS 仓 agentory-node 的 package.json 由导出盖章为
 * PKG_VERSION 同值,执行完整锁步断言。
 */

const HERE = path.dirname(new URL(import.meta.url).pathname);
/** 本文件编译后位于 packages/shared/dist/ → 仓根在上三层。 */
const ROOT = path.resolve(HERE, "..", "..", "..");

function readVersion(rel: string): string {
  const file = path.join(ROOT, rel);
  const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as { version?: unknown };
  assert.equal(typeof parsed.version, "string", `${rel} 缺 version 字段`);
  return parsed.version as string;
}

/** 私有仓占位版本哨兵:root=0.0.0 表示版本不由 package.json 承载(由 PKG_VERSION 派生)。 */
const PRIVATE_PLACEHOLDER = "0.0.0";

test("PKG_VERSION is a valid semver", () => {
  assert.match(PKG_VERSION, /^\d+\.\d+\.\d+(?:-[\w.]+)?$/);
});

test("PKG_VERSION lockstep with package.json versions (OSS export invariant)", () => {
  const rootVersion = readVersion("package.json");
  if (rootVersion === PRIVATE_PLACEHOLDER) {
    // 私有仓:package.json 是占位,PKG_VERSION 是单一真值,无锁步可言 → 跳过(见文件头)
    return;
  }
  assert.equal(PKG_VERSION, rootVersion, "PKG_VERSION 与根 package.json 漂移");
  for (const rel of [
    "packages/shared/package.json",
    "packages/runtime-contract/package.json",
    "adapters/cursor/package.json",
    "adapters/claude-code/package.json",
    "apps/node/package.json",
  ]) {
    assert.equal(readVersion(rel), rootVersion, `${rel} 与根版本不一致（锁步发布要求）`);
  }
});

test("jsonHealth reports PKG_VERSION", () => {
  const body = jsonHealth("node");
  assert.equal(body.ok, true);
  assert.equal(body.version, PKG_VERSION);
});
