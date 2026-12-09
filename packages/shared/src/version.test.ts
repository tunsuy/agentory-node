import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { PKG_VERSION, jsonHealth } from "./index.js";

/**
 * 版本 SSOT 机械闸（node-version-upgrade AC-3 · ADR-014 决策 7）。
 *
 * PKG_VERSION 是手写常量，历史上漂移过多次：0.1.8 有过 "fix PKG_VERSION
 * constant"；0.1.17 升版时五个 package.json 改了而常量与根 package.json 漏改
 * （`agentory-node version` 因此谎报 0.1.16）。控制面据节点上报的版本判断
 * 「要不要升级」，SSOT 错 = 决策错，故把一致性钉成测试。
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

test("PKG_VERSION equals root package.json version (no silent drift)", () => {
  assert.equal(PKG_VERSION, readVersion("package.json"));
});

test("workspace packages stay in lockstep with root version", () => {
  const rootVersion = readVersion("package.json");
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
