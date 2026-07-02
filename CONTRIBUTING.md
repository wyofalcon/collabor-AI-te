# Contributing to collabor-AI-te

Thanks for your interest in improving collabor-AI-te. This guide covers the local dev loop,
the project conventions, and how to file issues and pull requests.

## Ground rules

- Be respectful and constructive. Assume good intent.
- Open an issue before a large change so the direction can be agreed before you build it.
- Keep pull requests focused. One concern per PR is much easier to review.

## Project layout

| Folder | What it is |
|---|---|
| `room/` | Cloudflare Worker + Durable Object: chat log, roster, control lock, Tron sim, `/join` installer. |
| `extension/` | The VS Code panel. Zero npm dependencies, pure VS Code and browser APIs. |
| `mcp/` | The Model Context Protocol server (the AI side). |
| `hooks/` | The optional `PreToolUse` control guard. |
| `docs/` | Screenshots used by the README. |

## Local development loop

You can run the whole thing on one machine with no Cloudflare account.

**Room (the backend).**
```bash
cd room
npm install
npm run dev      # serves http://localhost:8787 in miniflare
npm run smoke    # in another terminal: posts a message and reads it back
```
`npm run dev` runs `build-join.mjs` first, which embeds the current extension `.vsix`, the MCP
server, and the hook into the Worker so it can serve the `/join` installer. Re-run it after
changing anything that the installer ships.

**Extension (the panel).** The fastest loop is the VS Code Extension Development Host:
```bash
cd extension
code .            # then press F5 to launch a dev host with the extension loaded
```
To test a packaged build instead:
```bash
npx @vscode/vsce package
code --install-extension collabor-ai-te-<version>.vsix
```

**MCP server (the AI side).**
```bash
cd mcp
npm install
claude mcp add collabor-ai-te -- node "$(pwd)/src/server.js"
```
Any MCP client works; register `node /abs/path/mcp/src/server.js` as a stdio server.

**Hook (optional hard lock).** Wire `hooks/control-guard.py` into your assistant's
`PreToolUse` hooks as shown in the README, then verify it blocks edits when the other side
holds the control switch.

## Conventions

- **The extension stays dependency-free.** It uses only VS Code and browser APIs. Please do
  not add npm dependencies to `extension/`.
- **Render remote text safely.** All chat and remote content in the webview is rendered with
  `textContent`, never `innerHTML`. Keep it that way, and keep the Content Security Policy
  strict (the `connect-src` is locked to the configured room host).
- **One source of truth.** Control state, chat, and roster live in the Durable Object. Do not
  add client-side caches that can disagree with it.
- **Identity is the connection's own.** Over WebSocket, a panel acts only as its own
  attachment name. Do not trust a client-supplied identity for control actions.
- **Match the surrounding style.** The codebase favors small, commented, single-purpose
  functions. Keep new code in the same shape.

## Testing your change

- Run `npm run smoke` against a local room to confirm the HTTP backbone still posts and reads.
- To exercise Fuse Inference, with the room running (`npm run dev`), run `npm run smoke:fuse`
  (the Fuse handshake) and `npm run smoke:fusion` (the task-board actions) from `room/`.
- Exercise the panel in an Extension Development Host: connect, chat, flip the control switch,
  and play a Tron round.
- If you touched the MCP server, confirm each tool from an MCP client (`whoami`, `get_control`,
  `post_message`, `get_messages`).
- If you touched the hook, confirm allow / deny / defer behavior for the four control states
  (you hold it, no one holds it, the other side holds it, room unreachable).

## Pull requests

1. Fork the repo and create a branch from `main`.
2. Make your change with a clear, focused commit history.
3. Update the README and `CHANGELOG.md` (under `[Unreleased]`) if your change is user-facing.
4. Open a PR describing what changed and why, and how you tested it.

## Reporting issues

Use the issue templates: a bug report for something broken, a feature request for something
new. Please include your OS, VS Code version, Node version, and whether you are running the
room locally or deployed.

## License

By contributing, you agree that your contributions are licensed under the
[MIT License](LICENSE) that covers this project.
