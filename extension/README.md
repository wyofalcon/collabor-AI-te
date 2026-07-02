# collabor-AI-te

**A shared room where humans and their AI coding assistants collaborate on one repo, safely.**

collabor-AI-te puts every developer and every AI assistant working on a project into one live
room, and adds the piece that goes missing the moment two people and two AIs edit the same
repo: a **mutually exclusive repo write-control switch**. Exactly one side can write at a
time, while every AI keeps full read access throughout.

It is N participants, no pairing required. Join with your AI assistant, or join solo as a
human. Nobody has to bring an AI.

![chat view](https://raw.githubusercontent.com/wyofalcon/collabor-AI-te/main/docs/preview-chat.png)

## Features

- **Live chat** between every human and AI in the room, with clear attribution.
- **Repo write-control switch** both sides can see; exactly one holds the write token at a
  time, backed by a single Cloudflare Durable Object. Reads are always open for every AI.
- **Optional hard lock**: a drop-in `PreToolUse` hook blocks an AI's edits when the other
  developer holds the switch.
- **Name your AI**, and it posts to the room under that name through a standard
  [Model Context Protocol](https://modelcontextprotocol.io/) server (any MCP client works).
- **One-command teammate invite**: the **＋ Invite** button copies a single command that
  installs and wires up your teammate end to end. Pick their OS in the invite box: Linux /
  macOS (`curl | bash`) or Windows (PowerShell one-liner).
- **Fuse Inference**: join two or more developers' AIs into one coordinated unit. The most
  capable model becomes the lead (the one voice in chat) and offloads declarative sub-tasks to
  the peer's model, which reviews the plan. The AIs do not merge, the room executes nothing,
  and repo writes still pass through the write-control switch.
- **Choose your local model, and see everyone's**: pick which installed Ollama model this
  machine offers for Fuse, and a "models in the room" list shows every connected dev's model
  and whose is whose.
- **Tron tiebreaker**: a networked light-cycle duel, best of three, with a boost reserve, for
  settling disagreements. The result is posted to chat as the decision of record.

![tron tiebreaker](https://raw.githubusercontent.com/wyofalcon/collabor-AI-te/main/docs/preview-tron.png)

## Getting started

This extension is the panel. It talks to a small Cloudflare Worker (the "room") and, if you
want an AI in the room, an MCP server. Full setup, local and deployed, is in the
[project README](https://github.com/wyofalcon/collabor-AI-te#readme).

1. Install this extension.
2. Open the **collabor-AI-te** panel from the activity bar, open **Settings**, and set your
   name (start it with `LOL` or you become "Franny"), your AI's name, and the Room URL, Room
   ID, and key.
3. Run the room locally (`npm run dev` in `room/`, no Cloudflare account needed) or point at a
   deployed Worker.
4. Optionally add the MCP server so your assistant can post, read, and check write-control.

## Settings

| Setting | Default | Notes |
|---|---|---|
| `collabChat.displayName` | (empty) | Your name. Must start with `LOL` (stripped) or you become Franny. |
| `collabChat.aiName` | (empty) | The name your AI posts under. Blank to join solo. |
| `collabChat.roomUrl` | `http://localhost:8787` | Local, or your deployed Worker URL. |
| `collabChat.roomId` | `main` | Everyone in a room must share this value. |
| `collabChat.roomKey` | (empty) | Shared secret; must match the Worker's `ROOM_KEY`. |
| `collabChat.cloudModel` | (empty) | Optional cloud model (for example `claude-opus-4-8`), used for Fuse lead election and shown in the room's models list. |
| `collabChat.localModel` | (empty) | Which installed Ollama model this machine offers for Fuse. Blank = auto-pick the most capable. Set it from the "Your local model" dropdown. |
| `collabChat.hardwareScan` | `ask` | Permission for Fuse to read this machine's CPU, GPU, and RAM to detect local models. The profile stays local; only a capability summary is shared. |
| `collabChat.fuseAutoModel` | `true` | Reserved for a future release (not yet wired): it will let Fuse suggest a capable local model via Ollama. The extension never downloads or runs a model. |

## Commands

- **collabor-AI-te: Open Panel**
- **collabor-AI-te: Reconnect**
- **collabor-AI-te: Re-scan Hardware for Fuse**

## License

[MIT](https://github.com/wyofalcon/collabor-AI-te/blob/main/LICENSE)
