import type { RuntimeAdapter } from "@agentoryhq/runtime-contract";
import { ADAPTER_API_VERSION } from "@agentoryhq/runtime-contract";
import { applyAlignPatch } from "./align.js";
import { detectClaudeCode, discoverClaudeCodeConfig } from "./discover.js";
import { installSkills } from "./install.js";
import { invokeClaudeCode } from "./invoke.js";
import { indexClaudeSessions } from "./asset-index.js";
import { captureTranscriptSnapshot, transcriptFileForSourceKey } from "./transcript.js";
import { captureArtifact } from "./deliverables.js";

export { applyAlignPatch } from "./align.js";
export { detectClaudeCode, discoverClaudeCodeConfig, mcpFromClaudeConfig } from "./discover.js";
export { installSkills, claudeSkillsRoot, SKILL_MARKER_FILE } from "./install.js";
export { readZip, ZipFormatError } from "./unzip.js";
export { invokeClaudeCode, runHeadless } from "./invoke.js";
export {
  indexClaudeSessions,
  titleFromClaudeSessionJsonl,
  projectPathFromClaudeSessionJsonl,
  findClaudeSessionJsonl,
  cwdForClaudeResume,
} from "./asset-index.js";
export {
  SUMMARY_READ_MAX_BYTES,
  firstBodyLine,
  parseMemoryFrontmatter,
  summarizeMemoryFile,
} from "./memory-summary.js";
export {
  TRANSCRIPT_MESSAGE_MAX_CHARS,
  TRANSCRIPT_WINDOW_MESSAGES,
  captureTranscriptSnapshot,
  maskSecrets,
  transcriptFileForSourceKey,
} from "./transcript.js";

export const claudeCodeAdapter: RuntimeAdapter = {
  manifest: {
    runtime: "claude-code",
    adapterApi: ADAPTER_API_VERSION,
    displayName: "Claude Code",
    capabilities: ["detect", "discoverConfig", "applyAlign", "installSkills", "indexSessions", "readTranscript", "readArtifacts", "invoke"],
  },
  detect: detectClaudeCode,
  discoverConfig: discoverClaudeCodeConfig,
  applyAlign: applyAlignPatch,
  installSkills,
  indexSessions: indexClaudeSessions,
  transcriptFileForSourceKey,
  captureTranscriptSnapshot,
  /**
   * session-deliverables：claude-artifact: 前缀认领;所属会话 jsonl 做 tool_use
   * 白名单对账(围栏第二闸)。MUST NOT throw——deliverables.captureArtifact 全路径
   * 收敛为 missing/refused/fetched 三态。前缀不符返回 undefined 交路由继续。
   */
  captureArtifact(artifactSourceKey: string, sessionSourceKey: string, homeDir?: string) {
    if (!artifactSourceKey.startsWith("claude-artifact:")) return undefined;
    const sessionFile = transcriptFileForSourceKey(sessionSourceKey, homeDir);
    if (!sessionFile) {
      // 会话锚点不合法(不在 ~/.claude/projects 围栏内)→ 诚实拒绝而非静默放行
      return {
        sourceKey: artifactSourceKey,
        status: "refused" as const,
        reason: "所属会话路径不在围栏内",
        fetchedAt: new Date().toISOString(),
      };
    }
    const absPath = artifactSourceKey.slice("claude-artifact:".length);
    return captureArtifact(sessionFile, absPath);
  },
  invoke: invokeClaudeCode,
};
