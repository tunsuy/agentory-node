# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.1.18] - 2026-12-09

### Added

- **节点运行时自升级**（`node-version-upgrade`，控制面侧同名 feature）：
  - 心跳恒带 `version`（`PKG_VERSION`）——放在 `postHeartbeat` 本体而非 extra，常驻循环与 `--once` 两条路径都上报（修掉 `cursorBridge` 只在 `--once` 路径生效的既存形态坑）。
  - 新 daemon 通道 `self-upgrade`（第 10 通道）：`GET /v1/nodes/:id/upgrade/pending` 拉取 → 本地安装 → `POST .../upgrade/report` 回报。顺序严格「先回报后退出」。
  - 新 CLI：`agentory-node self-upgrade <version> [--dry-run]`、`agentory-node self-upgrade --pending`。
  - 安全边界（ADR-014）：wire 只传版本号（严格 semver 白名单，注入形状直接拒且零执行）；包名/命令形状由本机 env `AGENTORY_NODE_INSTALL_CMD` 授权（缺省 `npm install -g @agentoryhq/node@{version}`），控制面永不可指定命令；零提权（权限不足 → 诚实 failed + 可复制人工命令）；装完先跑 `version` 自验，不符则不重启；探测不到 supervisor（systemd）则回报 `installed-restart-required` 且进程不退出。
  - 执行走 `execFile`（零 shell）+ 300s 超时 + maxBuffer 帽；runner/探测器全可注入。
- `@agentoryhq/shared`：`NodeRecord.version`、`NodeHeartbeatBody`、`PendingNodeUpgrade`、`NodeUpgradeReport`（三态 `installed | installed-restart-required | failed`）、`NodeUpgradeRow`、`NODE_VERSION_RE` / `parseNodeVersion`、`derivePendingNodeUpgrade` / `pendingUpgradeForNode`（派生式 pending 纯函数，同 `derivePendingSkillInstalls` 形状）。

### Fixed

- **版本 SSOT 漂移**：`PKG_VERSION` 手写常量停在 0.1.16 而各 `package.json` 已 0.1.17（0.1.17 发版时漏改），导致 `agentory-node version` 谎报。新增 `packages/shared/src/version.test.ts` 机械闸：常量必须等于根 `package.json` 且五包锁步，漂移即测试红。
- `packages/shared/dist/version.test.js` / `apps/node/dist/client.test.js` / `self-upgrade.test.js` 登记进根 `npm test` 清单——`client.test.ts` 此前**从未被 CI 运行过**（清单遗漏）。

## [0.1.17] - 2026-12-09

### Fixed

- `@agentoryhq/adapter-claude-code` — session index/transcript human gate no longer requires `origin:{kind:"human"}`. Claude Code 2.1.x never writes that marker (observed provenance: no `origin` + `turnOrigin:"sdk"` for terminal input, `origin:{kind:"channel"}` for IM relays, `origin:{kind:"peer"}`, `origin:{kind:"task-notification"}`), so **every** session was classified as non-dialog: `asset-index` reported `sessions:[]` and transcripts were never uploaded. New shared gate (`src/human-row.ts`) is a deny-list: reject only explicit machine-notification markers (`task-notification`/`task_notification`) and machine-generated bodies (compaction summary, system-reminder-only rows); accept human/channel/peer/sdk/provenance-less rows.
- Harness envelope stripping: `<channel …>` wrappers are unwrapped to the inner human text (envelope attributes such as `context_token` never reach the snapshot), `<system-reminder>` blocks and mid-turn injection notices are dropped.
- Title peek window 16KB → 64KB: harness preamble rows could push the first human row past the old peek, making real conversations unindexable.

### Changed

- `@agentoryhq/adapter-claude-code` `TRANSCRIPT_WINDOW_MESSAGES` 40 → 200 (per maintainer ruling 2026-12-09): WeChat-channel sessions have a high tool-row ratio; 40 dialog messages covered only minutes of activity. The cursor adapter keeps its own pinned 40.
- Workspace package version **0.1.17**.

## [0.1.6] - 2026-11-04

### Added

- `@agentoryhq/adapter-claude-code` / `@agentoryhq/adapter-cursor` — resume invoke resolves cwd from the original session (`cwdForClaudeResume` / `cwdForCursorResume`; jsonl / agent-transcripts / session meta).
- OSS export includes `scripts/mock-cursor-agent.mjs` for headless Cursor invoke tests.

### Changed

- `@agentoryhq/adapter-claude-code` headless `invoke` **defaults to** `--dangerously-skip-permissions` (no TTY confirm surface; ADR-005 2026-11-04). Cursor invoke still uses the CLI default permission model (no `--force` / `--yolo`).
- Workspace package version **0.1.6**.

## [0.1.5] - 2026-11-03

### Added

- `@agentoryhq/adapter-claude-code` / `@agentoryhq/adapter-cursor` — `memory-summary` extractors for asset-index memory rows (`title` / `description` / `memType` / `contentHash`; mask+clamp before leave host; full text never exported).
- `@agentoryhq/adapter-claude-code` align — MCP desired entries pass through `env` / `headers` into `.mcp.json` (stdio env + http headers; `${ENV}` expansion unchanged).
- Wire: memory index additive card fields; desired MCP structured `source`/`slug`/`version`/`env`/`headers` (additive; legacy `{name,command?}` intact).

### Changed

- Workspace package version **0.1.5**.

## [0.1.4] - 2026-11-03

### Added

- `@agentoryhq/adapter-claude-code` — `installSkills` (SkillHub zip: path/symlink/zip64 guards, per-file sha256, atomic swap) + invoke `--resume` / `--session-id` for multi-turn continue.
- `@agentoryhq/adapter-cursor` — headless `invoke` via `agent -p --output-format json` (no `--force` / `--yolo`; ADR-005) + optional `--resume`.
- Host: stable agent instance id wiring; skill-install pull channel pieces already on the control plane remain private — node reports/install path for SkillHub files.
- Wire: `resumeSessionId` on invoke/message claim path; desired-skill structured source/slug/version (additive).

### Changed

- Workspace package version **0.1.4**; OSS root `npm test` includes claude `install` + cursor `invoke` suites.

## [0.1.3] - 2026-11-02

### Added

- `@agentoryhq/adapter-claude-code` — `indexSessions` + `readTranscript` (sessions/memory under `~/.claude/projects/<slug>/`; human-gate for tool_result-as-user rows; sidechain excluded).
- Host transcript routing across builtin adapters (`captureTranscriptForSourceKey`) so `claude-session:` keys resolve to the Claude adapter.
- Wire: optional `runtime` on session/memory index report items (additive; legacy payloads default to `cursor`).

## [0.1.2] - 2026-10-30

### Added

- **`invoke` capability** — execution face for the RuntimeAdapter contract:
  - `RuntimeAdapter.invoke?(ctx, req)` with `InvokeRequest` / `InvokeResult` (`outcome: done | failed | timeout`, byte-capped output with `truncated` flag, process-group kill on timeout).
  - `@agentoryhq/adapter-claude-code` implements invoke via headless single-shot runs (`claude -p`) under the default permission model — no permission-relaxing flags, no inbound ports (ADR-005 red lines).
  - Node daemon channel `message`: pulls locked pending messages from the control plane, executes them via the runtime adapter, reports outcomes.
  - Node daemon channel `github-task`: pulls claimed GitHub tasks, starts them, runs headless execution against the task branch (PR-only), reports results. Secrets masked in all error text.
- **Rules dimension** (desired-state alignment, phase 1 cursor-only):
  - `DesiredRule` / `LiveRuleBinding` wire types in `@agentoryhq/shared`; `AlignPatch.rules` is optional for old-node tolerance.
  - `@agentoryhq/adapter-cursor` discovers `.cursor/rules/*.mdc` and reports **name + sha256 only** — rule bodies never leave the node.
  - Cursor align writes rule bodies verbatim (hash contract: file bytes = body bytes, no trailing newline), snapshots pre-existing files before overwrite, and defensively skips unsafe rule names.
  - `@agentoryhq/adapter-claude-code` reports an empty rules list and ignores `patch.rules` (honest boundary for phase 1).
- New tests: invoke (headless run harness), registry capability honesty, mock-runtime, github-task unit (prompt/git masking), rules discover/align.
- `scripts/mock-claude.mjs` — deterministic mock runtime for invoke tests.

### Notes

- `invoke` stays optional in the contract: adapters without an execution face simply omit it, and the node daemon honestly reports `no invoke adapter for runtime <id>` instead of silently dropping work.
- Node daemon align results now carry `rulesDir` / `rulesSnapshotDir` when a rules write happened.
- This release was synced from the control plane after agent-messaging / github-tasks / rules-desired-config landed there; npm publish of `0.1.2` was deferred and ships together with `0.1.3`.

## [0.1.1] - 2026-09-29

### Added

- Initial public release of **agentory-node** (Apache-2.0).
- Host CLI `@agentoryhq/node` (`agentory-node`): register, discover, align, asset-index, transcript, daemon.
- `@agentoryhq/runtime-contract` — RuntimeAdapter manifest and capabilities.
- `@agentoryhq/shared` — wire / DTO types.
- `@agentoryhq/adapter-cursor` — Cursor reference adapter.
- `@agentoryhq/adapter-claude-code` — Claude Code discover + align.
- Contributor docs: README, CONTRIBUTING, how-to-write-an-adapter.

### Notes

- npm scope is `@agentoryhq` because the unscoped package name `agentory` is already taken on the public registry.
- Phase 1 accepts **in-tree** `adapters/*` PRs only (no dynamic third-party loader).

[Unreleased]: https://github.com/tunsuy/agentory-node/compare/v0.1.5...HEAD
[0.1.5]: https://github.com/tunsuy/agentory-node/compare/v0.1.4...v0.1.5
[0.1.4]: https://github.com/tunsuy/agentory-node/compare/v0.1.3...v0.1.4
[0.1.3]: https://github.com/tunsuy/agentory-node/compare/v0.1.2...v0.1.3
[0.1.2]: https://github.com/tunsuy/agentory-node/compare/v0.1.1...v0.1.2
[0.1.1]: https://github.com/tunsuy/agentory-node/releases/tag/v0.1.1
