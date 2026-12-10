import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import {
  ARTIFACT_BINARY_MAX_BYTES,
  ARTIFACT_SCAN_MAX_BYTES,
  ARTIFACT_TEXT_DOWNLOAD_MAX_BYTES,
  ARTIFACT_TEXT_PREVIEW_MAX_CHARS,
  ARTIFACTS_PER_SESSION_MAX,
  type ArtifactFetchResult,
  type ArtifactIndexReportItem,
  type ArtifactKind,
} from "@agentoryhq/shared";
import { maskSecrets } from "./transcript.js";

/**
 * 会话交付物（session-deliverables · S 级 · ADR 判例=transcript 模型 B）。
 *
 * 发现 = 会话 jsonl 里 tool_use(name ∈ Write/Edit) 的 input.file_path——
 * 「agent 在这个会话里写过哪些文件」是纯事实信号,不猜不扫盘:
 * **绝不做目录遍历**,可拉取集合恒等于会话自己记录过的路径(路径围栏第一性原理)。
 *
 * 出机红线(brief §4.3):
 * - text 族:maskSecrets 脱敏后才出机;>1MB 拒绝(只给元数据)
 * - doc/image 族:原样 base64(二进制无法文本打码——诚实披露,不假装安全);>10MB 拒绝
 * - 可执行(magic bytes ELF/MZ/Mach-O)/符号链接/白名单外扩展名:拒绝 + 可读原因
 * - 正文永不落节点日志;索引只出元数据(路径/大小/mtime/hash 前 16hex)
 */

/** 文本族扩展名(开发文本,可脱敏可预览)。.sh 是文本脚本,浏览器不执行,归 text。 */
const TEXT_EXTS = new Set([
  ".md", ".txt", ".json", ".csv", ".tsv", ".html", ".htm", ".css",
  ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".py", ".go", ".rs",
  ".java", ".c", ".h", ".cpp", ".hpp", ".sql", ".yaml", ".yml",
  ".toml", ".ini", ".sh", ".xml", ".svg", ".log", ".conf",
]);
/** 文档族(原样字节)。 */
const DOC_EXTS = new Set([".pdf", ".docx", ".xlsx", ".pptx", ".zip"]);
/** 图片族(原样字节)。 */
const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp"]);

const PATH_LABEL_MAX = 200;
const REASON_MAX = 200;

export type ArtifactRefusal = { kind: "refused"; reason: string };

/**
 * 类型分类 + 红线判定(纯函数,size/mtime 由调用方 statSync 提供)。
 * 返回 kind 或拒绝原因——索引与拉取两阶段共用,保证「清单说什么,拉取就兑现什么」。
 */
export function classifyArtifact(
  filePath: string,
  stat: { size: number; isSymbolicLink: boolean; isFile: boolean },
  head?: Buffer,
): { kind: ArtifactKind; reason?: string } {
  if (stat.isSymbolicLink) return { kind: "refused", reason: "符号链接不可下载(防越权指向)" };
  if (!stat.isFile) return { kind: "refused", reason: "不是常规文件" };
  // magic bytes 先于扩展名:改名伪装不改二进制事实
  if (head && head.length >= 4) {
    if (head[0] === 0x7f && head[1] === 0x45 && head[2] === 0x4c && head[3] === 0x46) {
      return { kind: "refused", reason: "可执行文件(ELF)不可下载" };
    }
    if (head[0] === 0x4d && head[1] === 0x5a) {
      return { kind: "refused", reason: "可执行文件(PE/MZ)不可下载" };
    }
    const magic32 = head.readUInt32BE(0);
    if (
      magic32 === 0xfeedface || magic32 === 0xfeedfacf ||
      magic32 === 0xcafebabe || magic32 === 0xcefaedfe || magic32 === 0xcffaedfe
    ) {
      return { kind: "refused", reason: "可执行/类文件(Mach-O/class)不可下载" };
    }
  }
  const ext = path.extname(filePath).toLowerCase();
  if (TEXT_EXTS.has(ext)) {
    if (stat.size > ARTIFACT_TEXT_DOWNLOAD_MAX_BYTES) {
      return { kind: "refused", reason: `文本超过下载上限 ${ARTIFACT_TEXT_DOWNLOAD_MAX_BYTES} 字节` };
    }
    return { kind: "text" };
  }
  if (DOC_EXTS.has(ext)) {
    if (stat.size > ARTIFACT_BINARY_MAX_BYTES) {
      return { kind: "refused", reason: `文档超过下载上限 ${ARTIFACT_BINARY_MAX_BYTES} 字节` };
    }
    return { kind: "doc" };
  }
  if (IMAGE_EXTS.has(ext)) {
    if (stat.size > ARTIFACT_BINARY_MAX_BYTES) {
      return { kind: "refused", reason: `图片超过下载上限 ${ARTIFACT_BINARY_MAX_BYTES} 字节` };
    }
    return { kind: "image" };
  }
  return { kind: "refused", reason: `扩展名 ${ext || "(无)"} 不在可下载白名单` };
}

/** 读文件头 4 字节做 magic 探测(不全读,索引期廉价)。 */
function readHead(filePath: string, n = 4): Buffer | undefined {
  let fd: number | undefined;
  try {
    fd = fs.openSync(filePath, "r");
    const buf = Buffer.alloc(n);
    const got = fs.readSync(fd, buf, 0, n, 0);
    return buf.subarray(0, got);
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function sha256Prefix16(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex").slice(0, 16);
}

/**
 * 解析会话 jsonl,收集 tool_use(Write/Edit) 写过的文件绝对路径(按出现顺序去重)。
 * 这是**唯一**的交付物发现面——不扫目录、不信任何外部输入路径。
 * 逐行容错(坏行跳过);文件超过 ARTIFACT_SCAN_MAX_BYTES 诚实跳过(返回空 + skipped)。
 */
export function collectToolUsePaths(jsonlPath: string): { paths: string[]; skipped: boolean } {
  let raw: string;
  try {
    const st = fs.statSync(jsonlPath);
    if (st.size > ARTIFACT_SCAN_MAX_BYTES) return { paths: [], skipped: true };
    raw = fs.readFileSync(jsonlPath, "utf8");
  } catch {
    return { paths: [], skipped: false };
  }
  const seen = new Set<string>();
  const paths: string[] = [];
  for (const line of raw.split("\n")) {
    if (!line.trim() || !line.includes("tool_use")) continue; // 廉价预滤,绝大多数行不含工具调用
    let row: unknown;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    if (!row || typeof row !== "object") continue;
    const msg = (row as { message?: unknown }).message;
    if (!msg || typeof msg !== "object") continue;
    const content = (msg as { content?: unknown }).content;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (!block || typeof block !== "object") continue;
      const b = block as { type?: unknown; name?: unknown; input?: unknown };
      if (b.type !== "tool_use") continue;
      if (b.name !== "Write" && b.name !== "Edit" && b.name !== "MultiEdit" && b.name !== "NotebookEdit") continue;
      const input = b.input;
      if (!input || typeof input !== "object") continue;
      const fp = (input as { file_path?: unknown; notebook_path?: unknown }).file_path ??
        (input as { notebook_path?: unknown }).notebook_path;
      if (typeof fp !== "string" || !fp.trim()) continue;
      if (!path.isAbsolute(fp)) continue; // 相对路径无法可靠锚定,诚实跳过
      if (!seen.has(fp)) {
        seen.add(fp);
        paths.push(fp);
      }
    }
  }
  return { paths, skipped: false };
}

/** pathLabel:相对会话 cwd 收敛(可读),收不了退 basename;截断 200。 */
export function artifactPathLabel(absPath: string, sessionCwd?: string): string {
  let label = absPath;
  if (sessionCwd) {
    const rel = path.relative(sessionCwd, absPath);
    if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) label = rel;
  }
  if (label.length > PATH_LABEL_MAX) label = `…${label.slice(-PATH_LABEL_MAX + 1)}`;
  return label;
}

/**
 * 扫描单个会话的交付物索引(元数据,正文不出机)。
 * 每会话最多 ARTIFACTS_PER_SESSION_MAX 条,按 mtime 新→旧取。
 * exists=false 的条目保留上报(诚实「已不存在」态,页面可见但不可请求)。
 */
export function indexSessionArtifacts(
  jsonlPath: string,
  sessionSourceKey: string,
  sessionCwd?: string,
): ArtifactIndexReportItem[] {
  const { paths } = collectToolUsePaths(jsonlPath);
  if (!paths.length) return [];
  const items: ArtifactIndexReportItem[] = [];
  for (const p of paths) {
    let lst: fs.Stats;
    try {
      lst = fs.lstatSync(p);
    } catch {
      items.push({
        sourceKey: `claude-artifact:${p}`,
        sessionSourceKey,
        pathLabel: artifactPathLabel(p, sessionCwd),
        exists: false,
        kind: "refused",
        reason: "文件已不存在(索引后删除/移动)",
      });
      continue;
    }
    const head = lst.isFile() ? readHead(p) : undefined;
    const cls = classifyArtifact(p, {
      size: lst.size,
      isSymbolicLink: lst.isSymbolicLink(),
      isFile: lst.isFile(),
    }, head);
    let contentHash: string | undefined;
    // hash 只对可下载类计算(拉取期还要对账);refused/不存在不浪费 IO
    if (cls.kind !== "refused" && lst.isFile() && lst.size <= ARTIFACT_BINARY_MAX_BYTES) {
      try {
        contentHash = sha256Prefix16(fs.readFileSync(p));
      } catch {
        contentHash = undefined;
      }
    }
    items.push({
      sourceKey: `claude-artifact:${p}`,
      sessionSourceKey,
      pathLabel: artifactPathLabel(p, sessionCwd),
      exists: true,
      sizeBytes: lst.size,
      mtime: lst.mtime.toISOString(),
      contentHash,
      kind: cls.kind,
      ...(cls.reason ? { reason: cls.reason.slice(0, REASON_MAX) } : {}),
    });
  }
  // 按 mtime 新→旧,裁到每会话上限(存在的优先于已不存在的)
  items.sort((a, b) => {
    if (a.exists !== b.exists) return a.exists ? -1 : 1;
    return (b.mtime ?? "").localeCompare(a.mtime ?? "");
  });
  return items.slice(0, ARTIFACTS_PER_SESSION_MAX);
}

/**
 * 拉取交付物正文(节点侧,pending 兑现)。
 * 围栏第二闸:absPath 必须在该会话 jsonl 的 tool_use 记录里(控制面已对账过
 * sourceKey↔session 绑定,这里节点侧再验一次——不信任任何单闸)。
 */
export function captureArtifact(
  sessionJsonlPath: string,
  absPath: string,
): ArtifactFetchResult {
  const at = new Date().toISOString();
  const base = { sourceKey: `claude-artifact:${absPath}` };
  const { paths } = collectToolUsePaths(sessionJsonlPath);
  if (!paths.includes(absPath)) {
    return { ...base, status: "refused", reason: "路径不在该会话的工具写出记录内(围栏拒绝)", fetchedAt: at };
  }
  let lst: fs.Stats;
  try {
    lst = fs.lstatSync(absPath);
  } catch {
    return { ...base, status: "missing", reason: "文件已不存在", fetchedAt: at };
  }
  const head = lst.isFile() ? readHead(absPath) : undefined;
  const cls = classifyArtifact(absPath, {
    size: lst.size,
    isSymbolicLink: lst.isSymbolicLink(),
    isFile: lst.isFile(),
  }, head);
  if (cls.kind === "refused") {
    return { ...base, status: "refused", reason: cls.reason, sizeBytes: lst.size, fetchedAt: at };
  }
  let buf: Buffer;
  try {
    buf = fs.readFileSync(absPath);
  } catch {
    return { ...base, status: "missing", reason: "读取失败(权限或已消失)", fetchedAt: at };
  }
  // 读后再验大小(索引→拉取之间文件可能长大;红线以拉取时点为准)
  if (cls.kind === "text" && buf.length > ARTIFACT_TEXT_DOWNLOAD_MAX_BYTES) {
    return { ...base, status: "refused", reason: "文本超过下载上限(拉取时点复核)", sizeBytes: buf.length, fetchedAt: at };
  }
  if (cls.kind !== "text" && buf.length > ARTIFACT_BINARY_MAX_BYTES) {
    return { ...base, status: "refused", reason: "文件超过下载上限(拉取时点复核)", sizeBytes: buf.length, fetchedAt: at };
  }
  const contentHash = sha256Prefix16(buf);
  if (cls.kind === "text") {
    const masked = maskSecrets(buf.toString("utf8"));
    const previewTruncated = masked.length > ARTIFACT_TEXT_PREVIEW_MAX_CHARS;
    return {
      ...base,
      status: "fetched",
      encoding: "utf8",
      // 传输截到下载上限(1MB);前端预览再截 64KB(previewTruncated 供「下载取全文」提示)
      content: masked.slice(0, ARTIFACT_TEXT_DOWNLOAD_MAX_BYTES),
      previewTruncated,
      sizeBytes: buf.length,
      contentHash,
      fetchedAt: at,
    };
  }
  return {
    ...base,
    status: "fetched",
    encoding: "base64",
    content: buf.toString("base64"),
    sizeBytes: buf.length,
    contentHash,
    fetchedAt: at,
  };
}
