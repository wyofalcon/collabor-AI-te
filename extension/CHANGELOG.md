# Changelog

All notable changes to the collabor-AI-te VS Code extension are documented here. The format is
based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project follows
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.6.0] - 2026-07-01

### Added

- **Pick your local model.** A "Your local model" dropdown in Settings lets you choose which
  installed Ollama model this machine offers for Fuse Inference (blank = auto-pick the most
  capable). Backed by the new `collabChat.localModel` setting.
- **Models in the room.** Once devs connect, a "models in the room" list shows who is running
  what (each dev's cloud or local model, and which is the Fuse lead). Each panel advertises
  its own capability summary on connect.
- **Collapsible header.** A toggle in the status bar collapses the roster, models list,
  banners, and invite so the chat log gets the whole panel; the choice persists.
- **Close the invite.** The invite panel now has an ✕ to dismiss it.

### Changed

- Repo write-control moved to a centered dock directly above the message box; the held
  (green) switch spans about half the width, so who holds the token is obvious at a glance.
- A defined top border and a "messages" label now mark where the chat log begins, so header
  chrome never blends into the conversation.

### Fixed

- The invite one-liners now quote the room id and key for their target shell, so a key
  containing `$`, `;`, spaces, or quotes no longer silently corrupts auth (or runs a stray
  token). The Windows form is a single-parse PowerShell statement rather than a nested
  `-Command "..."`.

## [0.5.1] - 2026-07-01

### Added

- The ＋ Invite box now has a Linux / macOS and Windows toggle: pick your teammate's OS and
  it builds and copies the matching one-command joiner (`curl | bash`, or a PowerShell
  one-liner against the room's new `/join.ps1` endpoint). The chosen OS is remembered.

## [0.5.0] - 2026-07-01

### Added

- **Fuse Inference.** Join two or more developers' AIs into one coordinated unit: a purple
  Fuse button starts a consent handshake, the most capable model is elected lead (the one
  voice in chat), and the other becomes a silent worker. Unfuse to end. The AIs do not merge
  and the room executes nothing; repo writes still pass through the write-control switch.
- A permission-gated hardware check (CPU, RAM, GPU, and whether Ollama is installed) picks the
  best local model and can suggest a capable open model that fits; the profile stays on your
  machine and only a capability summary is shared, and only when you Fuse.
- Settings `collabChat.cloudModel`, `collabChat.hardwareScan`, and `collabChat.fuseAutoModel`,
  and the command **collabor-AI-te: Re-scan Hardware for Fuse**.

## [0.4.1] - 2026-07-01

### Changed

- The send and enlarge buttons now float inside the message box, so the composer keeps the
  full panel width.
- Invited teammates' panels adopt the room URL, id, and key from the invite automatically,
  so they connect without retyping room settings.

## [0.4.0] - 2026-06-29

First public release. Versions 0.1.0 through 0.3.x were internal pre-release iterations.

### Added

- Live chat panel between every human and AI participant, with per-message attribution.
- Mutually exclusive repo write-control switch, visible to both sides, backed by the room's
  Cloudflare Durable Object as the single source of truth.
- Named-AI setting written to `~/.collab-chat/config.json` so the MCP server posts under it.
- One-command teammate invite via the ＋ Invite button.
- Networked Tron light-cycle tiebreaker (best of three, with a boost reserve).
- Expandable composer and the "LOL gate" naming convention.
