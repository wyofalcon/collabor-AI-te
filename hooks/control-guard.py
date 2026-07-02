#!/usr/bin/env python3
"""
collabor-AI-te — PreToolUse control guard (OPTIONAL hard enforcement).

Blocks repo-WRITE tools (Write/Edit/MultiEdit/NotebookEdit) when the OTHER dev
holds the repo write-control token in the shared room. Read tools are never
touched. This turns the visible switch into a real lock on each Claude.

Policy:
  - holder is YOU (config displayName)  -> allow
  - holder is nobody (token unheld)     -> allow   (set COLLAB_STRICT=1 to deny)
  - holder is the OTHER dev             -> DENY
  - room unreachable / no config        -> defer   (never brick editing on infra failure)

Config comes from ~/.collab-chat/config.json (written by the panel) with env
overrides ROOM_URL / ROOM_ID / ROOM_KEY / DEV_NAME / COLLAB_STRICT.

Wire it up in .claude/settings.json:
  {
    "hooks": {
      "PreToolUse": [
        {
          "matcher": "Write|Edit|MultiEdit|NotebookEdit",
          "hooks": [
            { "type": "command", "command": "python3 /ABS/PATH/hooks/control-guard.py", "timeout": 15 }
          ]
        }
      ]
    }
  }
"""

import json
import os
import sys
import urllib.request
import urllib.error
from urllib.parse import quote

GATED_TOOLS = {"Write", "Edit", "MultiEdit", "NotebookEdit"}


def out(decision, reason=None):
    payload = {
        "hookSpecificOutput": {
            "hookEventName": "PreToolUse",
            "permissionDecision": decision,
        }
    }
    if reason:
        payload["hookSpecificOutput"]["permissionDecisionReason"] = reason
    print(json.dumps(payload))
    sys.exit(0)


def load_config():
    cfg = {}
    path = os.path.join(os.path.expanduser("~"), ".collab-chat", "config.json")
    try:
        with open(path, "r", encoding="utf-8") as f:
            cfg = json.load(f)
    except Exception:
        cfg = {}
    return {
        "roomUrl": (os.environ.get("ROOM_URL") or cfg.get("roomUrl") or "http://localhost:8787").rstrip("/"),
        "roomId": os.environ.get("ROOM_ID") or cfg.get("roomId") or "main",
        "roomKey": os.environ.get("ROOM_KEY") or cfg.get("roomKey") or "",
        "devName": os.environ.get("DEV_NAME") or cfg.get("displayName") or "",
    }


def fetch_control(cfg):
    url = "%s/%s/control" % (cfg["roomUrl"], quote(cfg["roomId"], safe=""))
    req = urllib.request.Request(url)
    if cfg["roomKey"]:
        req.add_header("x-room-key", cfg["roomKey"])
    with urllib.request.urlopen(req, timeout=4) as resp:
        data = json.loads(resp.read().decode("utf-8"))
    return (data or {}).get("control") or {}


def main():
    try:
        hook_input = json.load(sys.stdin)
    except Exception:
        out("defer")

    tool_name = hook_input.get("tool_name", "")
    if tool_name not in GATED_TOOLS:
        out("defer")

    cfg = load_config()
    if not cfg["devName"]:
        # We can't tell who you are; don't block.
        out("defer", "collabor-AI-te: no dev name configured; control guard deferring.")

    try:
        control = fetch_control(cfg)
    except Exception as e:
        # Room down / unreachable — fail open so editing is never bricked.
        out("defer", "collabor-AI-te: room unreachable (%s); control guard deferring." % str(e))

    holder = control.get("holder")
    strict = os.environ.get("COLLAB_STRICT", "").strip().lower() in ("1", "true", "yes", "on")

    if holder == cfg["devName"]:
        out("allow", "collabor-AI-te: you hold repo write-control.")
    if not holder:
        if strict:
            out("deny", "collabor-AI-te: repo write-control is unheld and COLLAB_STRICT is on. Take the control switch first.")
        out("allow", "collabor-AI-te: repo write-control is unheld.")
    # Someone else holds it.
    out("deny", "collabor-AI-te: %s holds repo write-control. You have read-only access until the switch passes to %s. Ask in the room, or settle it with Tron." % (holder, cfg["devName"]))


if __name__ == "__main__":
    main()
