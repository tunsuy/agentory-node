# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.1.24] - 2026-12-21

### Added

- **npm platform credentials** (`platform-credentials`, control-plane counterpart in the private repo · ADR-016 decision 9): credential kind `npm` joins `ssh`. The node materializes a **session-scoped temporary `.npmrc`** (0600) inside the credential session directory and points `NPM_CONFIG_USERCONFIG` at it for the invoke subprocess — the node's existing global/user `.npmrc` is never touched. Multiple npm credentials in one session merge into a single file: one `registry=` line (first entry wins) plus per-registry `//<host>/:_authToken=` lines (same registry: first claim wins). Session end deletes the file with the directory; crash leftovers are swept by the same 30-minute TTL.
- `@agentoryhq/shared`: `CredentialKind` gains `"npm"`; `NPM_REGISTRY_DEFAULT` (`https://registry.npmjs.org`); credential payload gains `token`/`registry` (ssh-only `port`/`username`/`auth` become optional).

### Notes

- npm goes 0.1.22 → 0.1.24: 0.1.23 existed in git only and was never published separately; both credential features ship together in 0.1.24 (same pattern as 0.1.19 → 0.1.20).

## [0.1.23] - 2026-12-21

### Added

- **Connection credentials (SSH) materialization** (`connection-credentials`, control-plane counterpart in the private repo · ADR-016): SSH profiles are encrypted at rest on the control plane (AES-256-GCM, master key via env) and granted per Agent. The node claims granted credentials via **heartbeat piggyback** (per-item report, ≤ `CREDENTIAL_CLAIMS_PER_HEARTBEAT` = 8 per tick) and materializes them per session:
  - Private key → session directory (0700) + key file (0600), deleted when the session ends; crash leftovers swept by a 30-minute TTL (`CREDENTIAL_MATERIALIZE_TTL_MS`).
  - Password / passphrase **never touches disk** — injected as `SSHPASS_n` environment variables into the invoke subprocess; the context given to the agent references variable names only (`SSHPASS="$SSHPASS_1" sshpass -e ssh …`), never secret bodies.
  - `sshpass` missing → honest `unavailable` with a copy-pasteable install hint; nothing is auto-installed.
  - Denied / revoked claims surface as honest context lines, never as fabricated success.
- `@agentoryhq/shared`: credential contract — `CredentialKind` / `CredentialView` / `CredentialGrant` / `CredentialPayload` / `CredentialClaimResult`, `parseCredentialClaims` shape gate, `CREDENTIAL_*` constants.
- `@agentoryhq/runtime-contract`: `InvokeRequest.env` (additive) — the claude-code adapter merges it into the child-process environment.

## [0.1.22] - 2026-12-10

### Fixed

- **Self-upgrade now recognizes launchd as a supervisor** (macOS): previously only systemd was probed (`INVOCATION_ID` / `/run/systemd/system`), so Mac nodes under a launchd LaunchAgent with `KeepAlive` always got `installed-restart-required` and needed a manual restart, even though launchd would happily relaunch the process. Detection now checks `XPC_SERVICE_NAME` (real job label; terminal `0` / ssh `-` / GUI `application.*` contexts excluded), then `launchctl print` to confirm the running pid belongs to that job **and** the job has `keepalive` — all three must hold, so any misdetection degrades to one extra manual step, never to taking an unsupervised node offline.

## [0.1.21] - 2026-12-10

### Fixed

- **asset-index dedupe now bound to nodeId** (production incident 2026-12-10): after a memory-profile control-plane restart wipes its data, the node self-heals its registration (new nodeId) but the local index content sha is unchanged — the old dedupe logged `unchanged, skip` forever, so sessions/memories/deliverables never re-appeared in the console ("registration self-healed, index did not"). The sha cache is now invalidated whenever the registered nodeId changes, forcing one full re-report. Regression test in `daemon.test.ts` (`indexUnchanged`).

## [0.1.20] - 2026-12-10

### Added

- **Session deliverables** (`session-deliverables`, control-plane counterpart in the private repo): the control plane can now list, preview and download files an agent wrote during a session.
  - Discovery: the node parses `tool_use` rows (`Write`/`Edit`/`MultiEdit`/`NotebookEdit`) from session jsonl and reports **metadata only** (path label, size, mtime, sha256 prefix, kind) via the existing asset-index channel. Directory scanning is never performed — the retrievable set equals exactly what the session itself recorded.
  - Retrieval (pull model, same shape as transcripts): Owner request → queue → the node picks it up **in the same transcript-channel tick** (no new daemon channel), reads the file, and reports it back; content transits a control-plane in-memory staging pool only (take-and-delete + 10min TTL + 32MB cap, never persisted).
  - Red lines: magic-bytes check before extension (ELF/MZ/Mach-O refused), symlinks refused, non-allowlisted extensions refused, text >1MB / binary >10MB refused — all with human-readable reasons. Text is secret-masked (`maskSecrets`) before leaving the node; binaries transfer as-is (honestly disclosed: no binary scrubbing).
  - Path fence, two gates: the control plane only accepts sourceKeys the node itself indexed (injected paths 404 and never reach a node); the node re-verifies the path is in that session's tool_use record. Unsolicited reports are dropped (defense in depth).
  - New adapter capability `readArtifacts` + `captureArtifact` method (bidirectional registry gate registered).
- `@agentoryhq/shared`: `ArtifactKind`, `ArtifactIndexReportItem`, `ArtifactIndexEntry`, `ArtifactFetchResult`, `ArtifactStaged` and the red-line constants (text 1MB / preview 64KB / binary 10MB / report body 14MB / staging pool 32MB / TTL 10min / 20 per session / 32MB jsonl scan cap).

### Changed

- `AssetIndexResult` gains an optional `artifacts` field (additive; old adapters unaffected).
- The node's artifact results are reported **one POST per artifact** (single-item base64 ≤ ~13.3MB always fits the control plane's 14MB body gate; batching could exceed it with several large files and wedge requests into an infinite retry).

### Fixed

- Control-plane hardening shipped alongside (private repo): `readJsonLimited` streaming body cap → 413 on the artifacts report endpoint (an oversized body is never fully buffered).

### Notes

- npm goes 0.1.16 → 0.1.20: 0.1.17/0.1.18/0.1.19 existed in git only and were never published (0.1.19 = the node self-upgrade release; both features ship together in 0.1.20).

## [0.1.19] - 2026-12-10

### Added

- **Node runtime self-upgrade** (`node-version-upgrade`, control-plane counterpart in the private repo · ADR-015):
  - Every heartbeat now carries the node's own `version` (`PKG_VERSION`) — placed in `postHeartbeat` itself (not the `extra` arg) so both the resident loop and `--once` report it (avoids the `cursorBridge`-only-on-`--once` shape trap).
  - New daemon channel `self-upgrade` (10th): `GET /v1/nodes/:id/upgrade/pending` → local install → `POST .../upgrade/report`. Strict order: **report first, exit second**; a failed report never exits.
  - New CLI: `agentory-node self-upgrade <version> [--dry-run]`, `agentory-node self-upgrade --pending`.
  - Security boundaries: the control plane only ever sends a version number (strict semver allow-list; injection-shaped input is rejected with zero execution). Package name / registry / command shape come from the node's own env `AGENTORY_NODE_INSTALL_CMD` (default `npm install -g @agentoryhq/node@{version}`). Zero privilege escalation — unwritable npm prefix fails honestly with a copy-pasteable manual command. Post-install self-verification (`agentory-node version`) must match the target or the node does not restart. No supervisor detected (systemd) → reports `installed-restart-required` and keeps running.
  - Execution via `execFile` (no shell) with a 300s timeout and maxBuffer cap; runner/probes fully injectable for tests.
- `@agentoryhq/shared`: `NodeRecord.version`, `NodeHeartbeatBody`, `PendingNodeUpgrade`, `NodeUpgradeReport` (tri-state `installed | installed-restart-required | failed`), `NodeUpgradeRow`, `NODE_VERSION_RE` / `parseNodeVersion`, `derivePendingNodeUpgrade` / `pendingUpgradeForNode` (derived-pending pure functions, same shape as `derivePendingSkillInstalls`).

### Changed

- OSS `package.json` test list is now **derived by scanning `src/*.test.ts`** at export time (was a hand-maintained list that had silently rotted — `client.test.ts`, `cli.test.ts`, `daemon.test.ts`, cursor `discover.test.ts` were never run by CI). New test files can no longer be forgotten.
- Versions jump 0.1.16 → 0.1.19 on npm: 0.1.17/0.1.18 existed only in git (0.1.17 = the human-gate fix below; 0.1.18 was an abandoned direct-to-OSS branch, superseded by the private-repo SSOT flow) and were never published.

### Fixed

- **PKG_VERSION drift**: the hand-written constant lagged the package versions (0.1.16 vs 0.1.17), making `agentory-node version` lie. New `packages/shared/src/version.test.ts` gate: the constant must equal the root `package.json` version and all five packages must stay in lockstep (skips the lockstep leg in the private monorepo where package.json versions are placeholders).

## [0.1.17] - 2026-12-09

### Fixed

- `@agentoryhq/adapter-claude-code` — session index/transcript human gate no longer requires `origin:{kind:"human"}`. Claude Code 2.1.x never writes that marker (observed provenance: no `origin` + `turnOrigin:"sdk"` for terminal input, `origin:{kind:"channel"}` for IM relays, `origin:{kind:"peer"}`, `origin:{kind:"task-notification"}`), so **every** session was classified as non-dialog: `asset-index` reported `sessions:[]` and transcripts were never uploaded. New shared gate (`src/human-row.ts`) is a deny-list: reject only explicit machine-notification markers (`task-notification`/`task_notification`) and machine-generated bodies (compaction summary, system-reminder-only rows); accept human/channel/peer/sdk/provenance-less rows.
- Harness envelope stripping: `<channel …>` wrappers are unwrapped to the inner human text (envelope attributes such as `context_token` never reach the snapshot), `<system-reminder>` blocks and mid-turn injection notices are dropped.
- Title peek window 16KB → 64KB: harness preamble rows could push the first human row past the old peek, making real conversations unindexable.

### Changed

- `@agentoryhq/adapter-claude-code` `TRANSCRIPT_WINDOW_MESSAGES` 40 → 200 (per maintainer ruling 2026-12-09): WeChat-channel sessions have a high tool-row ratio; 40 dialog messages covered only minutes of activity. The cursor adapter keeps its own pinned 40.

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
