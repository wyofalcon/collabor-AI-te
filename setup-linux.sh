#!/usr/bin/env bash
# collabor-AI-te — one-shot Linux setup for a collaborator.
#
# Installs the VSCode panel, the MCP server, and writes ~/.collab-chat/config.json
# so the panel + your Claude share one identity. Run from the repo root.
#
#   ./setup-linux.sh --url https://collabor-ai-te-room.<acct>.workers.dev \
#                    --key <ROOM_KEY> --name LOLFranny --ai "Franny's Claude"
#
# Flags:
#   --url   <roomUrl>   room Worker base URL   (default http://localhost:8787)
#   --key   <roomKey>   shared room secret     (default empty / local)
#   --room  <roomId>    room name              (default main)
#   --name  <yourName>  must start with LOL or you become Franny
#   --ai    <aiName>    your AI's display name (blank = solo, no AI)
#   --no-ext            skip installing the VSCode extension
#   --no-mcp            skip the MCP server setup
#   -h | --help

set -euo pipefail

ROOM_URL="http://localhost:8787"
ROOM_KEY=""
ROOM_ID="main"
NAME=""
AI=""
DO_EXT=1
DO_MCP=1

while [ $# -gt 0 ]; do
  case "$1" in
    --url) ROOM_URL="$2"; shift 2;;
    --key) ROOM_KEY="$2"; shift 2;;
    --room) ROOM_ID="$2"; shift 2;;
    --name) NAME="$2"; shift 2;;
    --ai) AI="$2"; shift 2;;
    --no-ext) DO_EXT=0; shift;;
    --no-mcp) DO_MCP=0; shift;;
    -h|--help) grep '^#' "$0" | sed 's/^# \{0,1\}//'; exit 0;;
    *) echo "unknown flag: $1" >&2; exit 1;;
  esac
done

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOM_URL="${ROOM_URL%/}"

# The LOL gate (mirrors the extension): start with LOL (stripped) or become Franny.
gate_name() {
  local n="$1"
  local pre; pre="$(printf '%s' "${n:0:3}" | tr 'a-z' 'A-Z')"
  if [ "$pre" = "LOL" ]; then
    local rest="${n:3}"
    rest="$(printf '%s' "$rest" | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')"
    [ -n "$rest" ] && printf '%s' "$rest" || printf 'Franny'
  else
    printf 'Franny'
  fi
}
GATED_NAME="$(gate_name "$NAME")"
if [ "$GATED_NAME" = "Franny" ] && [ "$(printf '%s' "${NAME:0:3}" | tr 'a-z' 'A-Z')" != "LOL" ]; then
  echo "  (no LOL prefix on '$NAME' — you are now Franny 😈)"
fi

echo "==> collabor-AI-te setup"
echo "    room : $ROOM_URL  (id: $ROOM_ID, key: $([ -n "$ROOM_KEY" ] && echo set || echo none))"
echo "    you  : $GATED_NAME    ai: ${AI:-<solo>}"

command -v node >/dev/null || { echo "node not found (need Node >=18)"; exit 1; }

# 1) write shared config
mkdir -p "$HOME/.collab-chat"
ROOM_URL="$ROOM_URL" ROOM_ID="$ROOM_ID" ROOM_KEY="$ROOM_KEY" NAME="$GATED_NAME" AI="$AI" node -e '
  const fs=require("fs"),os=require("os"),path=require("path");
  const cfg={roomUrl:process.env.ROOM_URL,roomId:process.env.ROOM_ID,roomKey:process.env.ROOM_KEY,displayName:process.env.NAME,aiName:process.env.AI};
  fs.writeFileSync(path.join(os.homedir(),".collab-chat","config.json"),JSON.stringify(cfg,null,2));
  console.log("    wrote ~/.collab-chat/config.json");
'

# 2) extension
if [ "$DO_EXT" = "1" ]; then
  if command -v code >/dev/null; then
    echo "==> packaging + installing the VSCode panel"
    ( cd "$SCRIPT_DIR/extension"
      npx --yes @vscode/vsce package >/dev/null 2>&1 || true
      VSIX="$(ls -t ./*.vsix 2>/dev/null | head -1)"
      [ -n "$VSIX" ] && code --install-extension "$VSIX" || echo "    (vsix build failed — open the extension folder and press F5 instead)" )
  else
    echo "==> 'code' CLI not found — skipping extension install."
    echo "    In VSCode: Extensions -> Install from VSIX (build it with: cd extension && npx @vscode/vsce package)"
  fi
fi

# 3) mcp
if [ "$DO_MCP" = "1" ] && [ -n "$AI" ]; then
  echo "==> installing MCP server deps"
  ( cd "$SCRIPT_DIR/mcp" && npm install --silent )
  echo ""
  echo "    Add your AI to Claude Code (run BETWEEN sessions — it resets the prompt cache):"
  echo "      claude mcp add collabor-ai-te -- node \"$SCRIPT_DIR/mcp/src/server.js\""
fi

echo ""
echo "==> done. Reload VSCode, open the collabor-AI-te panel, confirm 'connected · $ROOM_ID'."
echo "    Optional hard control lock — add to .claude/settings.json PreToolUse:"
echo "      python3 \"$SCRIPT_DIR/hooks/control-guard.py\"   (matcher: Write|Edit|MultiEdit|NotebookEdit)"
