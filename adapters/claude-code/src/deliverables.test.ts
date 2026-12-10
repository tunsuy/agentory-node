import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  ARTIFACT_BINARY_MAX_BYTES,
  ARTIFACT_TEXT_DOWNLOAD_MAX_BYTES,
  ARTIFACT_TEXT_PREVIEW_MAX_CHARS,
} from "@agentoryhq/shared";
import {
  artifactPathLabel,
  captureArtifact,
  classifyArtifact,
  collectToolUsePaths,
  indexSessionArtifacts,
} from "./deliverables.js";

/**
 * session-deliverables 节点侧单测（AC-1/3/4/5/6/7 + 围栏）。
 * 真临时目录 + 真文件，零网络；覆盖发现/分类/红线/围栏/脱敏/缺失六面。
 */

function tmp(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "agy-deliv-"));
}

/** 造一个含 tool_use(Write/Edit) 行的会话 jsonl。 */
function writeSession(dir: string, rows: unknown[]): string {
  const f = path.join(dir, "session.jsonl");
  fs.writeFileSync(f, rows.map((r) => JSON.stringify(r)).join("\n"));
  return f;
}

function toolUse(name: string, filePath: string): unknown {
  return {
    type: "assistant",
    message: { role: "assistant", content: [{ type: "tool_use", id: "c1", name, input: { file_path: filePath } }] },
  };
}

// ── 发现面（collectToolUsePaths / indexSessionArtifacts） ──

test("AC-1 collectToolUsePaths: Write/Edit 去重，忽略非工具行/相对路径/未知工具", () => {
  const dir = tmp();
  try {
    const jsonl = writeSession(dir, [
      { type: "user", message: { role: "user", content: "写个报告" } },
      toolUse("Write", path.join(dir, "report.md")),
      toolUse("Edit", path.join(dir, "report.md")), // 同文件再 Edit → 去重
      toolUse("Write", path.join(dir, "data.json")),
      toolUse("Read", path.join(dir, "secret.env")), // Read 不算写出
      toolUse("Write", "relative/no-abs.md"), // 相对路径诚实跳过
      { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "done" }] } },
      "not-json",
    ]);
    const { paths } = collectToolUsePaths(jsonl);
    assert.deepEqual(paths, [path.join(dir, "report.md"), path.join(dir, "data.json")]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("AC-1 indexSessionArtifacts: 按路径去重 + 元数据无正文 + 相对 pathLabel", () => {
  const dir = tmp();
  try {
    const f = path.join(dir, "out.md");
    fs.writeFileSync(f, "# 报告正文秘密内容\n");
    const jsonl = writeSession(dir, [toolUse("Write", f)]);
    const items = indexSessionArtifacts(jsonl, `claude-session:${jsonl}`, dir);
    assert.equal(items.length, 1);
    const a = items[0];
    assert.equal(a.sourceKey, `claude-artifact:${f}`);
    assert.equal(a.pathLabel, "out.md"); // 相对 cwd
    assert.equal(a.kind, "text");
    assert.equal(a.exists, true);
    assert.match(a.contentHash ?? "", /^[0-9a-f]{16}$/);
    // 元数据不含正文（正文永不出机，索引期）
    assert.ok(!JSON.stringify(a).includes("秘密内容"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("AC-7 索引：文件已删 → exists=false + reason，不抛", () => {
  const dir = tmp();
  try {
    const gone = path.join(dir, "gone.md");
    const jsonl = writeSession(dir, [toolUse("Write", gone)]);
    const items = indexSessionArtifacts(jsonl, `claude-session:${jsonl}`, dir);
    assert.equal(items.length, 1);
    assert.equal(items[0].exists, false);
    assert.equal(items[0].kind, "refused");
    assert.match(items[0].reason ?? "", /已不存在/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── 分类/红线（classifyArtifact） ──

test("AC-5 classifyArtifact: 文本/文档/图片归类 + 扩展名白名单外拒绝", () => {
  assert.equal(classifyArtifact("/x/a.md", { size: 10, isSymbolicLink: false, isFile: true }).kind, "text");
  assert.equal(classifyArtifact("/x/a.py", { size: 10, isSymbolicLink: false, isFile: true }).kind, "text");
  assert.equal(classifyArtifact("/x/a.pdf", { size: 10, isSymbolicLink: false, isFile: true }).kind, "doc");
  assert.equal(classifyArtifact("/x/a.png", { size: 10, isSymbolicLink: false, isFile: true }).kind, "image");
  const unknown = classifyArtifact("/x/a.unknownext", { size: 10, isSymbolicLink: false, isFile: true });
  assert.equal(unknown.kind, "refused");
  assert.match(unknown.reason ?? "", /白名单/);
});

test("AC-5 classifyArtifact: 符号链接拒绝 + ELF/MZ/Mach-O magic 拒绝（改名伪装无效）", () => {
  assert.equal(
    classifyArtifact("/x/a.md", { size: 10, isSymbolicLink: true, isFile: false }).kind,
    "refused",
  );
  const elf = Buffer.from([0x7f, 0x45, 0x4c, 0x46]);
  assert.match(classifyArtifact("/x/innocent.md", { size: 10, isSymbolicLink: false, isFile: true }, elf).reason ?? "", /ELF/);
  const mz = Buffer.from([0x4d, 0x5a, 0x00, 0x00]);
  assert.match(classifyArtifact("/x/x.txt", { size: 10, isSymbolicLink: false, isFile: true }, mz).reason ?? "", /MZ/);
});

test("AC-4/AC-11 classifyArtifact: 文本超 1MB / 二进制超 10MB 拒绝", () => {
  const bigText = classifyArtifact("/x/big.md", {
    size: ARTIFACT_TEXT_DOWNLOAD_MAX_BYTES + 1, isSymbolicLink: false, isFile: true,
  });
  assert.equal(bigText.kind, "refused");
  assert.match(bigText.reason ?? "", /下载上限/);
  const bigImg = classifyArtifact("/x/big.png", {
    size: ARTIFACT_BINARY_MAX_BYTES + 1, isSymbolicLink: false, isFile: true,
  });
  assert.equal(bigImg.kind, "refused");
});

// ── 拉取面（captureArtifact）：围栏 + 脱敏 + 二进制 + 缺失 ──

test("AC-6 captureArtifact 围栏：路径不在会话 tool_use 记录内 → refused", () => {
  const dir = tmp();
  try {
    const allowed = path.join(dir, "ok.md");
    fs.writeFileSync(allowed, "hi");
    const evil = path.join(dir, "evil.md");
    fs.writeFileSync(evil, "secret");
    const jsonl = writeSession(dir, [toolUse("Write", allowed)]);
    // evil.md 存在但不在会话记录里 → 围栏拒绝
    const r = captureArtifact(jsonl, evil);
    assert.equal(r.status, "refused");
    assert.match(r.reason ?? "", /不在该会话/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("AC-3 captureArtifact 文本脱敏：sk- 密钥出机前打码", () => {
  const dir = tmp();
  try {
    const f = path.join(dir, "cfg.md");
    // 裸密钥（不前置 "token =" 键名，避免命中 maskSecrets 的 `token:=` 规则先整体替换）
    fs.writeFileSync(f, "导出前必须打码 sk-abcdef0123456789abcdef 结尾");
    const jsonl = writeSession(dir, [toolUse("Write", f)]);
    const r = captureArtifact(jsonl, f);
    assert.equal(r.status, "fetched");
    assert.equal(r.encoding, "utf8");
    assert.ok(!(r.content ?? "").includes("sk-abcdef"));
    assert.ok((r.content ?? "").includes("sk-••••••••"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("AC-4 captureArtifact 二进制 base64 原样 + sha256 对账", () => {
  const dir = tmp();
  try {
    const f = path.join(dir, "img.png");
    const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
    fs.writeFileSync(f, bytes);
    const jsonl = writeSession(dir, [toolUse("Write", f)]);
    const r = captureArtifact(jsonl, f);
    assert.equal(r.status, "fetched");
    assert.equal(r.encoding, "base64");
    assert.equal(Buffer.from(r.content ?? "", "base64").equals(bytes), true);
    assert.equal(r.sizeBytes, bytes.length);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("AC-7 captureArtifact 缺失：记录内有但文件已删 → missing", () => {
  const dir = tmp();
  try {
    const f = path.join(dir, "tmp.md");
    fs.writeFileSync(f, "x");
    const jsonl = writeSession(dir, [toolUse("Write", f)]);
    fs.rmSync(f);
    const r = captureArtifact(jsonl, f);
    assert.equal(r.status, "missing");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("captureArtifact 拉取时点大小复核：索引后长大超上限 → refused", () => {
  const dir = tmp();
  try {
    const f = path.join(dir, "grow.md");
    fs.writeFileSync(f, "small");
    const jsonl = writeSession(dir, [toolUse("Write", f)]);
    // 拉取前把文件撑到超文本上限
    fs.writeFileSync(f, "a".repeat(ARTIFACT_TEXT_DOWNLOAD_MAX_BYTES + 10));
    const r = captureArtifact(jsonl, f);
    assert.equal(r.status, "refused");
    assert.match(r.reason ?? "", /上限/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("artifactPathLabel: 相对 cwd 收敛；收不了退绝对路径；超长尾部截断", () => {
  assert.equal(artifactPathLabel("/w/proj/src/a.ts", "/w/proj"), "src/a.ts");
  assert.equal(artifactPathLabel("/other/x.ts", "/w/proj"), "/other/x.ts");
  const long = `/w/${"d".repeat(300)}/f.ts`;
  const label = artifactPathLabel(long, "/w");
  assert.ok(label.length <= 200);
  assert.ok(label.startsWith("…"));
});

test("AC-11 captureArtifact 文本 64KB~1MB：fetched + previewTruncated=true + content 完整（≤1MB）", () => {
  const dir = tmp();
  try {
    const f = path.join(dir, "big.md");
    // 100KB 文本：介于预览 64KB 与下载 1MB 之间。
    // 用带空格的正常文本而非 "a".repeat——单字符长串会命中 maskSecrets 长随机串
    // 模式被整体打码（memory-summary 测试同款陷阱），测不到真实长度。
    fs.writeFileSync(f, "release notes body ".repeat(Math.ceil((100 * 1024) / 19)));
    const jsonl = writeSession(dir, [toolUse("Write", f)]);
    const r = captureArtifact(jsonl, f);
    assert.equal(r.status, "fetched");
    assert.equal(r.encoding, "utf8");
    assert.equal(r.previewTruncated, true, "超 64KB 应标记预览截断");
    assert.ok((r.content ?? "").length > ARTIFACT_TEXT_PREVIEW_MAX_CHARS, "content 保留全文（>64KB）供下载");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("AC-11 captureArtifact 文本 <64KB：previewTruncated 非 true（前端不显示截断提示）", () => {
  const dir = tmp();
  try {
    const f = path.join(dir, "small.md");
    fs.writeFileSync(f, "short content");
    const jsonl = writeSession(dir, [toolUse("Write", f)]);
    const r = captureArtifact(jsonl, f);
    assert.equal(r.status, "fetched");
    assert.notEqual(r.previewTruncated, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
