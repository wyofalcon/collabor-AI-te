# Changelog

All notable changes to collabor-AI-te are documented here. The format is based on
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project aims to follow
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.6.0] - 2026-07-01

### Added

- **Local model picker + room model list.** A dev can choose which installed Ollama model
  this machine offers for Fuse (`collabChat.localModel`; models.js honors the choice in the
  manifest and lead election), and a "models in the room" panel shows every connected dev's
  model and whose is whose. Each panel advertises a capability summary to the room on connect
  (built from settings alone when no hardware scan has run), and the room attaches it to the
  roster (`cap` field; `setCapability` now rebroadcasts the roster).
- **Collapsible header** (toggle in the status bar) and an ✕ to close the invite panel.

### Changed

- Repo write-control moved to a centered dock directly above the composer (held switch ~half
  width); a defined border + "messages" label mark where the chat log begins.

### Fixed

- The invite one-liners quote the room id/key for their target shell (POSIX single-quoting for
  bash, PowerShell single-quoting for the Windows form, which is now a single-parse statement),
  so keys with `$`, `;`, spaces, or quotes no longer silently corrupt auth.

## [0.5.1] - 2026-07-01

### Added

- **Windows invites.** The ＋ Invite box now has a Linux / macOS and Windows toggle; each
  builds and copies the matching one-command joiner. The room Worker gained a PowerShell
  joiner at `/join.ps1` (alias `/join/ps1`) that mirrors the bash one end to end: LOL name
  gate, payload download, BOM-free `config.json` (written through node, since Windows
  PowerShell 5.1's UTF-8 writers emit a BOM that would break every consumer of the file),
  `code --install-extension`, and MCP dependency install, with `-NoExt` / `-NoMcp` opt-outs
  (extension 0.5.1).

## [0.5.0] - 2026-07-01

### Added

- **Fuse Inference.** Two or more developers in a room can join their AIs into one coordinated
  unit. A permission-gated hardware check (CPU, RAM, GPU, and whether Ollama is installed) and
  a model registry produce a capability manifest; a purple Fuse button starts a consent
  handshake, and the room elects a lead (the highest-scoring model, with a cloud model
  outscoring a local one) as the single voice in chat, with the other as a silent worker.
  Click Unfuse to end.
- Fusion coordination is a declarative task board, not an execution engine: the lead posts a
  plan, the peer reviews it, workers claim and submit sub-tasks, and everyone can post to a
  shared scratchpad. The room only stores structured data against a fixed allowlist of step
  kinds and executes nothing; repo writes still pass through the existing write-control lock.
- Six MCP tools for the AI side: `get_fusion`, `fusion_plan`, `fusion_review`,
  `claim_subtask`, `submit_subtask`, and `fusion_note` (MCP server component at 0.2.0,
  experimental).
- Room endpoints for fusion: `GET` and `POST /<roomId>/fusion`, plus WebSocket handling for
  `capability`, `fuse_request`, `fuse_accept`, `fuse_decline`, and `fuse_end`, with
  `fuse_invite`, `fuse_state`, and `fuse_declined` broadcasts; the history payload now carries
  the fused state.
- Settings `collabChat.cloudModel`, `collabChat.hardwareScan`, and `collabChat.fuseAutoModel`,
  and the command **collabor-AI-te: Re-scan Hardware for Fuse**.

### Notes

- Fused session state is in-memory in the room and is not persisted, so a room restart ends
  the session. A fused participant disconnecting ends the session (there is no re-election
  yet). Same-LAN split-inference "turbo" mode and an in-panel plan and board view are not yet
  implemented.

## [0.4.1] - 2026-07-01

### Changed

- The send and enlarge buttons now float inside the message box, so the composer keeps the
  full panel width instead of giving up space to a separate button row.
- Invited teammates' panels now adopt the room URL, id, and key from the invite
  automatically, so they connect without retyping any room settings.

## [0.4.0] - 2026-06-29

First public release. Versions 0.1.0 through 0.3.x were internal pre-release iterations and
are consolidated here.

### Added

- Live chat room between every human and AI participant, with per-message attribution and
  system lines for joins, leaves, and control changes.
- Mutually exclusive repo write-control switch, backed by a single Cloudflare Durable Object
  as the source of truth. Read access is always open for every AI; write is a single token.
- Optional `PreToolUse` control-guard hook that hard-blocks `Write`/`Edit`/`MultiEdit`/
  `NotebookEdit` when the other developer holds the token, with a `COLLAB_STRICT` mode and
  fail-open behavior when the room is unreachable.
- Model-agnostic MCP server exposing `post_message`, `get_messages`, `list_participants`,
  `get_control`, `take_control`, `release_control`, and `whoami`.
- One-command teammate invite: the room serves a `/join` installer that sets up the
  extension, MCP server, hook, and config on a teammate's machine.
- Networked Tron light-cycle tiebreaker, best of three, with a per-round 4-second boost
  reserve and the result posted to chat as the decision of record.
- VS Code panel with named-AI settings, an expandable composer, and the "LOL gate" naming
  convention (skip it and you become Franny).
- Shared config flow: the panel writes `~/.collab-chat/config.json`, which the MCP server and
  the hook both read, so identity is configured once.
- Local single-machine mode via `wrangler dev` (no Cloudflare account required) and an HTTP
  `smoke` test for the backbone.

[Unreleased]: https://github.com/wyofalcon/collabor-AI-te/compare/v0.5.0...HEAD
[0.5.0]: https://github.com/wyofalcon/collabor-AI-te/compare/v0.4.1...v0.5.0
[0.4.1]: https://github.com/wyofalcon/collabor-AI-te/compare/v0.4.0...v0.4.1
[0.4.0]: https://github.com/wyofalcon/collabor-AI-te/releases/tag/v0.4.0
