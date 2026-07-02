// collabor-AI-te room — a Cloudflare Worker + Durable Object.
//
// One Durable Object instance per roomId holds:
//   - the chat message log (DO SQLite) + live roster, fanned out over WebSocket
//   - the repo write-control lock (single holder, mutually exclusive)
//   - an authoritative Tron light-cycle game (best of 3) for settling disputes
//
// Plain HTTP endpoints let the MCP server (any AI) post/read and check control
// without a long-lived socket.
//
// Routes (roomId is the first path segment):
//   GET  /join                           one-command joiner, bash (Linux/macOS)
//   GET  /join.ps1                       one-command joiner, PowerShell (Windows)
//   GET  /<roomId>/ws                    WebSocket upgrade  (VSCode panels)
//   GET  /<roomId>/messages?since=<id>   recent messages    (MCP get_messages)
//   POST /<roomId>/messages              { displayName, kind, text }
//   GET  /<roomId>/control               { control }        (MCP get_control)
//   POST /<roomId>/control               { action, name }   (take|release)
//   GET  /<roomId>/roster                current participants
//
// Auth: a single shared room key (header x-room-key or ?key=). Unset = OPEN
// (local single-machine testing only).

import { VSIX_NAME, VSIX_B64, MCP_SERVER, MCP_PKG, HOOK_PY } from "./join-assets";

export interface Env {
  CHAT_ROOM: any; // DurableObjectNamespace
  ROOM_KEY?: string;
}

const HISTORY_LIMIT = 200;
const AI_PRESENCE_MS = 15 * 60 * 1000;

// ---- Tron config ----
const TICK_MS = 85;
const GAME_W = 48;
const GAME_H = 30;
const WIN_SCORE = 2; // best of 3
const MAX_ROUNDS = 9; // hard cap so a string of draws can never run forever
const BOOST_MS = 4000; // per-round boost reserve, spent (in increments) while boosting
const READY_MS = 1300;
const BETWEEN_MS = 1900;
const PLAYER_COLORS = ["#22d3ee", "#fb923c"];

function cors(extra: Record<string, string> = {}): Record<string, string> {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
    "Access-Control-Allow-Headers": "content-type,x-room-key",
    ...extra,
  };
}

function json(body: any, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: cors({ "content-type": "application/json" }),
  });
}

// ---- /join: a public, one-command teammate joiner (no room key needed to
// fetch the installer payload; the key is passed by the joiner as an arg) ----
function b64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

function joinScript(roomUrl: string): string {
  return `#!/usr/bin/env bash
set -euo pipefail
ROOM_URL="${roomUrl}"
ROOM_ID="main"; KEY=""; NAME=""; AI=""
while [ $# -gt 0 ]; do case "$1" in
  --room) ROOM_ID="$2"; shift 2;;
  --key) KEY="$2"; shift 2;;
  --name) NAME="$2"; shift 2;;
  --ai) AI="$2"; shift 2;;
  *) shift;; esac; done
echo "collabor-AI-te joiner -> $ROOM_URL (room: $ROOM_ID)"
command -v node >/dev/null || { echo "need Node >=18 on PATH"; exit 1; }
command -v curl >/dev/null || { echo "need curl"; exit 1; }
pre=$(printf '%s' "$NAME" | cut -c1-3 | tr 'a-z' 'A-Z')
if [ "$pre" = "LOL" ]; then NAME=$(printf '%s' "$NAME" | cut -c4- | sed 's/^ *//;s/ *$//'); [ -z "$NAME" ] && NAME="Franny"; else NAME="Franny"; fi
DIR="$HOME/.collabor-ai-te"; mkdir -p "$DIR/mcp/src" "$DIR/hooks" "$HOME/.collab-chat"
echo "==> downloading payload"
curl -fsSL "$ROOM_URL/join/${VSIX_NAME}" -o "$DIR/${VSIX_NAME}"
curl -fsSL "$ROOM_URL/join/server.js" -o "$DIR/mcp/src/server.js"
curl -fsSL "$ROOM_URL/join/mcp-package.json" -o "$DIR/mcp/package.json"
curl -fsSL "$ROOM_URL/join/control-guard.py" -o "$DIR/hooks/control-guard.py"
U="$ROOM_URL" R="$ROOM_ID" K="$KEY" N="$NAME" A="$AI" node -e 'const fs=require("fs"),os=require("os"),p=require("path");fs.writeFileSync(p.join(os.homedir(),".collab-chat","config.json"),JSON.stringify({roomUrl:process.env.U,roomId:process.env.R,roomKey:process.env.K,displayName:process.env.N,aiName:process.env.A},null,2));console.log("   wrote ~/.collab-chat/config.json (you: "+process.env.N+")")'
echo "==> installing the VSCode extension"
if command -v code >/dev/null; then code --install-extension "$DIR/${VSIX_NAME}" --force; else echo "   'code' CLI not found — in VSCode: Install from VSIX -> $DIR/${VSIX_NAME}"; fi
echo "==> installing MCP deps"
( cd "$DIR/mcp" && npm install --silent ) && echo "   ok"
echo ""
echo "DONE."
echo "  1) Reload VSCode; the collabor-AI-te panel should show: connected · $ROOM_ID  (you joined as $NAME)"
echo "  2) Put your AI in the room (run between Claude sessions):"
echo "       claude mcp add collabor-ai-te -- node \\"$DIR/mcp/src/server.js\\""
`;
}

// The Windows twin of joinScript: a PowerShell 5.1+ joiner served at /join.ps1.
// Invoked as:  powershell -ExecutionPolicy Bypass -Command
//   "& ([scriptblock]::Create((irm <roomUrl>/join.ps1))) -Room main -Key <KEY>"
// param() must stay the first statement so the scriptblock accepts arguments.
// The config.json write goes through node (like the bash joiner) on purpose:
// PowerShell 5.1's UTF8 writers emit a BOM, which JSON.parse / json.load choke
// on in the extension, the MCP server, and the control-guard hook.
function joinScriptPs1(roomUrl: string): string {
  return `# collabor-AI-te joiner (Windows PowerShell 5.1+ / pwsh)
param(
  [string]$Room = "main",
  [string]$Key = "",
  [string]$Name = "",
  [string]$Ai = "",
  [switch]$NoExt,
  [switch]$NoMcp
)
$ErrorActionPreference = "Stop"
try { [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12 } catch {}
$RoomUrl = "${roomUrl}"
Write-Host "collabor-AI-te joiner -> $RoomUrl (room: $Room)"
if (-not (Get-Command node -ErrorAction SilentlyContinue)) { throw "need Node >=18 on PATH (https://nodejs.org)" }
# The LOL name gate (mirrors the extension): start with LOL (stripped) or become Franny.
if ($Name.Length -ge 3 -and $Name.Substring(0, 3).ToUpper() -eq "LOL") {
  $Name = $Name.Substring(3).Trim()
  if (-not $Name) { $Name = "Franny" }
} else {
  $Name = "Franny"
}
$Dir = Join-Path $HOME ".collabor-ai-te"
New-Item -ItemType Directory -Force -Path (Join-Path $Dir "mcp/src") | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $Dir "hooks") | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $HOME ".collab-chat") | Out-Null
Write-Host "==> downloading payload"
Invoke-WebRequest -UseBasicParsing "$RoomUrl/join/${VSIX_NAME}" -OutFile (Join-Path $Dir "${VSIX_NAME}")
Invoke-WebRequest -UseBasicParsing "$RoomUrl/join/server.js" -OutFile (Join-Path $Dir "mcp/src/server.js")
Invoke-WebRequest -UseBasicParsing "$RoomUrl/join/mcp-package.json" -OutFile (Join-Path $Dir "mcp/package.json")
Invoke-WebRequest -UseBasicParsing "$RoomUrl/join/control-guard.py" -OutFile (Join-Path $Dir "hooks/control-guard.py")
$env:U = $RoomUrl; $env:R = $Room; $env:K = $Key; $env:N = $Name; $env:A = $Ai
node -e "const fs=require('fs'),os=require('os'),p=require('path');fs.writeFileSync(p.join(os.homedir(),'.collab-chat','config.json'),JSON.stringify({roomUrl:process.env.U,roomId:process.env.R,roomKey:process.env.K,displayName:process.env.N,aiName:process.env.A},null,2));console.log('   wrote '+p.join(os.homedir(),'.collab-chat','config.json')+' (you: '+process.env.N+')')"
if (-not $NoExt) {
  Write-Host "==> installing the VSCode extension"
  if (Get-Command code -ErrorAction SilentlyContinue) {
    code --install-extension (Join-Path $Dir "${VSIX_NAME}") --force
    if ($LASTEXITCODE -ne 0) { Write-Host "   'code --install-extension' failed - in VSCode: Extensions > Install from VSIX -> $(Join-Path $Dir '${VSIX_NAME}')" }
  } else {
    Write-Host "   'code' CLI not found - in VSCode: Extensions > Install from VSIX -> $(Join-Path $Dir '${VSIX_NAME}')"
  }
}
if (-not $NoMcp) {
  Write-Host "==> installing MCP deps"
  Push-Location (Join-Path $Dir "mcp")
  try {
    npm install --silent
    if ($LASTEXITCODE -ne 0) { Write-Host "   npm install failed - run it yourself in $Dir/mcp" } else { Write-Host "   ok" }
  } finally { Pop-Location }
}
$q = [char]34
Write-Host ""
Write-Host "DONE."
Write-Host "  1) Reload VSCode; the collabor-AI-te panel should show: connected - $Room  (you joined as $Name)"
Write-Host "  2) Put your AI in the room (run between Claude sessions):"
Write-Host "       claude mcp add collabor-ai-te -- node $q$(Join-Path $Dir 'mcp/src/server.js')$q"
`;
}

function handleJoin(url: URL, parts: string[]): Response {
  const roomUrl = `${url.protocol}//${url.host}`;
  const sub = parts[1] || "";
  if (!sub) {
    return new Response(joinScript(roomUrl), { headers: cors({ "content-type": "text/plain; charset=utf-8" }) });
  }
  if (sub === "win" || sub === "ps1") {
    return new Response(joinScriptPs1(roomUrl), { headers: cors({ "content-type": "text/plain; charset=utf-8" }) });
  }
  if (sub === VSIX_NAME) {
    return new Response(b64ToBytes(VSIX_B64), {
      headers: cors({ "content-type": "application/octet-stream", "content-disposition": `attachment; filename="${VSIX_NAME}"` }),
    });
  }
  if (sub === "server.js") return new Response(MCP_SERVER, { headers: cors({ "content-type": "text/javascript; charset=utf-8" }) });
  if (sub === "mcp-package.json") return new Response(MCP_PKG, { headers: cors({ "content-type": "application/json; charset=utf-8" }) });
  if (sub === "control-guard.py") return new Response(HOOK_PY, { headers: cors({ "content-type": "text/plain; charset=utf-8" }) });
  return new Response("not found", { status: 404, headers: cors() });
}

const DIRS: Record<string, [number, number]> = {
  up: [0, -1],
  down: [0, 1],
  left: [-1, 0],
  right: [1, 0],
};
function isReverse(a: string, b: string): boolean {
  return (
    (a === "up" && b === "down") ||
    (a === "down" && b === "up") ||
    (a === "left" && b === "right") ||
    (a === "right" && b === "left")
  );
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (request.method === "OPTIONS") return new Response(null, { headers: cors() });
    if (!env.ROOM_KEY) console.warn("collabor-AI-te: ROOM_KEY unset — this room is OPEN (no auth). Set a secret before sharing a deployed URL.");
    const url = new URL(request.url);
    const parts = url.pathname.split("/").filter(Boolean);
    if (parts.length === 0) {
      return new Response("collabor-AI-te room OK\n", { status: 200, headers: cors() });
    }
    if (parts[0] === "join") return handleJoin(url, parts);
    // Pretty URL for the Windows joiner: /join.ps1 == /join/ps1.
    if (parts[0] === "join.ps1") return handleJoin(url, ["join", "ps1"]);
    const roomId = parts[0];
    const id = env.CHAT_ROOM.idFromName(roomId);
    const stub = env.CHAT_ROOM.get(id);
    return stub.fetch(request);
  },
};

export class ChatRoom {
  state: any;
  env: Env;
  roomId: string = "main";
  control: { holder: string | null; since: number } = { holder: null, since: 0 };
  game: any = null;
  // Fuse Inference — a live capability-handshake session (in-memory, like the
  // game). The offloading brain (plan/claim/result) is Phase 4; this holds the
  // roster of fused nodes, their capability manifests, and the elected lead.
  fusion: { status: string; initiator: string | null; members: Record<string, any>; lead: string | null; leadLabel: string | null; since: number; plan?: any; notes?: any[] } =
    { status: "off", initiator: null, members: {}, lead: null, leadLabel: null, since: 0 };
  capabilities: Record<string, any> = {};

  constructor(state: any, env: Env) {
    this.state = state;
    this.env = env;
    this.state.blockConcurrencyWhile(async () => {
      this.sql(
        `CREATE TABLE IF NOT EXISTS messages(
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          ts INTEGER NOT NULL,
          kind TEXT NOT NULL,
          display_name TEXT NOT NULL,
          participant_id TEXT,
          text TEXT NOT NULL
        );`
      );
      const c = await this.state.storage.get("control");
      if (c) this.control = c;
    });
  }

  sql(query: string, ...bindings: any[]): any {
    return this.state.storage.sql.exec(query, ...bindings);
  }

  authed(request: Request): boolean {
    const expected = this.env.ROOM_KEY;
    if (!expected) return true;
    const url = new URL(request.url);
    const provided = request.headers.get("x-room-key") || url.searchParams.get("key");
    return provided === expected;
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const parts = url.pathname.split("/").filter(Boolean);
    this.roomId = parts[0] || "main";
    const sub = parts[1] || "";

    if (!this.authed(request)) {
      if ((request.headers.get("Upgrade") || "").toLowerCase() === "websocket") {
        return new Response("unauthorized", { status: 401 });
      }
      return json({ error: "unauthorized" }, 401);
    }

    if (sub === "ws") return this.handleWs(request, this.roomId);

    if (sub === "messages") {
      if (request.method === "POST") {
        let body: any;
        try { body = await request.json(); } catch { return json({ error: "bad json" }, 400); }
        const text = (body.text || "").toString().trim();
        if (!text) return json({ error: "empty text" }, 400);
        const kind = (body.kind || "ai").toString();
        const displayName = (body.displayName || "anon").toString().slice(0, 60);
        const participantId = body.participantId ? body.participantId.toString() : null;
        const msg = this.append(kind, displayName, participantId, text.slice(0, 8000), this.roomId);
        this.broadcast({ type: "message", message: msg });
        this.broadcast({ type: "roster", participants: this.roster() });
        return json({ message: msg });
      }
      const hasSince = url.searchParams.has("since");
      const since = Number(url.searchParams.get("since") || "0");
      const limit = Math.min(Number(url.searchParams.get("limit") || "100"), HISTORY_LIMIT);
      // since=0 (explicit) means "from the beginning", ascending; no since param = last N.
      const messages = hasSince ? this.messagesSince(since, limit) : this.recentMessages(limit);
      return json({ messages, roster: this.roster(), control: this.control });
    }

    if (sub === "control") {
      if (request.method === "POST") {
        let body: any;
        try { body = await request.json(); } catch { return json({ error: "bad json" }, 400); }
        const action = (body.action || "").toString();
        const name = (body.name || "").toString().slice(0, 60);
        if (!name) return json({ error: "name required" }, 400);
        if (action === "take") await this.takeControl(name);
        else if (action === "release") await this.releaseControl(name);
        else return json({ error: "action must be take|release" }, 400);
        return json({ control: this.control });
      }
      return json({ control: this.control });
    }

    if (sub === "fusion") {
      if (request.method === "POST") {
        let body: any;
        try { body = await request.json(); } catch { return json({ error: "bad json" }, 400); }
        const res = this.fusionAction(body);
        return json(res.body, res.status);
      }
      return json({ fusion: this.fusion, capabilities: this.capabilities });
    }

    if (sub === "roster") return json({ participants: this.roster() });

    return json({ error: "not found" }, 404);
  }

  handleWs(request: Request, roomId: string): Response {
    if ((request.headers.get("Upgrade") || "").toLowerCase() !== "websocket") {
      return new Response("expected websocket", { status: 426 });
    }
    const url = new URL(request.url);
    const participantId = url.searchParams.get("pid") || crypto.randomUUID();
    const displayName = (url.searchParams.get("name") || "anon").slice(0, 60);
    const kind = url.searchParams.get("kind") || "human";

    const pair = new (globalThis as any).WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    this.state.acceptWebSocket(server);
    server.serializeAttachment({ participantId, displayName, kind, roomId });

    server.send(JSON.stringify({
      type: "history",
      messages: this.recentMessages(HISTORY_LIMIT),
      control: this.control,
      game: this.game ? this.serializeGame() : null,
      fusion: this.fusion,
      you: { participantId, displayName, kind },
    }));
    this.broadcast({ type: "roster", participants: this.roster() });
    this.broadcast({ type: "system", text: `${displayName} joined`, ts: Date.now() });

    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: any, message: any) {
    const a = ws.deserializeAttachment() || {};
    let data: any;
    try { data = JSON.parse(message); } catch { return; }

    if (data.type === "say" && typeof data.text === "string" && data.text.trim()) {
      const msg = this.append(
        a.kind || "human",
        a.displayName || "anon",
        a.participantId,
        data.text.trim().slice(0, 8000),
        a.roomId || "main"
      );
      this.broadcast({ type: "message", message: msg });
    } else if (data.type === "control" && data.action) {
      // Identity is the socket's own attachment name, never a client-supplied
      // field — a panel can only act as itself over its own connection.
      const name = (a.displayName || "").toString().slice(0, 60);
      if (name) {
        if (data.action === "take") await this.takeControl(name);
        else if (data.action === "release") await this.releaseControl(name);
      }
    } else if (data.type === "game_challenge") {
      this.gameChallenge(a.displayName);
    } else if (data.type === "game_accept") {
      this.gameAccept(a.displayName);
    } else if (data.type === "game_decline" || data.type === "game_quit") {
      this.gameCancel(a.displayName, data.type === "game_quit");
    } else if (data.type === "game_input" && data.dir && DIRS[data.dir]) {
      this.gameInput(a.displayName, data.dir);
    } else if (data.type === "game_boost") {
      this.gameBoost(a.displayName, data.dir);
    } else if (data.type === "capability" && data.manifest) {
      this.setCapability(a.displayName, data.manifest);
    } else if (data.type === "fuse_request") {
      this.fuseRequest(a.displayName, data.manifest);
    } else if (data.type === "fuse_accept") {
      this.fuseAccept(a.displayName, data.manifest);
    } else if (data.type === "fuse_decline") {
      this.fuseDecline(a.displayName);
    } else if (data.type === "fuse_end") {
      this.fuseEnd(a.displayName);
    } else if (data.type === "ping") {
      try { ws.send(JSON.stringify({ type: "pong" })); } catch {}
    }
  }

  async webSocketClose(ws: any, code: number, reason: string) {
    try { ws.close(code, reason); } catch {}
    const a = ws.deserializeAttachment() || {};
    // Forfeit a live game if a player drops.
    if (this.game && a.displayName) {
      const names = [this.game.challenger, this.game.accepter];
      if (names.includes(a.displayName)) {
        const other = names.find((n) => n !== a.displayName);
        if (this.game.status === "pending") this.gameCancel(a.displayName, true);
        else this.endGame(other || null, `${a.displayName} disconnected`);
      }
    }
    // If a fused node drops, the fused session ends (Phase 4 may re-elect instead).
    if (this.fusion.status !== "off" && a.displayName && this.fusion.members[a.displayName]) {
      this.fuseEnd(a.displayName);
    }
    this.broadcast({ type: "roster", participants: this.roster() });
    if (a.displayName) this.broadcast({ type: "system", text: `${a.displayName} left`, ts: Date.now() });
  }

  async webSocketError(ws: any) {
    this.broadcast({ type: "roster", participants: this.roster() });
  }

  // ---- control lock ----
  async takeControl(name: string) {
    // Preemptive by design (flip your switch = take the token), but never
    // silent: if it was held by someone else, the takeover is announced.
    const prev = this.control.holder;
    this.control = { holder: name, since: Date.now() };
    await this.state.storage.put("control", this.control);
    this.broadcast({ type: "control", control: this.control });
    const text = prev && prev !== name
      ? `${name} took repo write-control from ${prev}`
      : `${name} took repo write-control`;
    this.broadcast({ type: "system", text, ts: Date.now() });
  }
  async releaseControl(name: string) {
    if (this.control.holder !== name) return;
    this.control = { holder: null, since: Date.now() };
    await this.state.storage.put("control", this.control);
    this.broadcast({ type: "control", control: this.control });
    this.broadcast({ type: "system", text: `${name} released repo write-control`, ts: Date.now() });
  }

  // ---- fuse inference (capability handshake; the offloading brain is Phase 4) ----
  // Identity is always the socket's own attachment name; the manifest is the node
  // describing its own hardware/models (a summary, not the full profile).
  setCapability(name: string, manifest: any) {
    if (!name) return;
    this.capabilities[name] = manifest;
    // Refresh everyone's "who is running what" as soon as a node advertises.
    this.broadcast({ type: "roster", participants: this.roster() });
  }
  fuseRequest(name: string, manifest: any) {
    if (!name) return;
    if (this.fusion.status === "active") return; // already fused — end it first
    if (manifest) this.capabilities[name] = manifest;
    this.fusion = {
      status: "pending", initiator: name,
      members: { [name]: manifest || this.capabilities[name] || null },
      lead: null, leadLabel: null, since: Date.now(), plan: null, notes: [],
    };
    this.broadcast({ type: "fuse_invite", from: name, manifest: manifest || null, ts: Date.now() });
    this.broadcast({ type: "fuse_state", fusion: this.fusion });
    this.broadcast({ type: "system", text: `${name} wants to Fuse Inference — accept in your panel to form one AI`, ts: Date.now() });
  }
  fuseAccept(name: string, manifest: any) {
    const f = this.fusion;
    if (!f || f.status !== "pending" || !name || name === f.initiator) return;
    if (manifest) this.capabilities[name] = manifest;
    f.members[name] = manifest || this.capabilities[name] || null;
    this.electLead();
    f.status = "active";
    f.since = Date.now();
    this.broadcast({ type: "fuse_state", fusion: f });
    const lead = f.lead ? `${f.lead}${f.leadLabel ? " · " + f.leadLabel : ""}` : "the strongest model";
    this.broadcast({ type: "system", text: `⚡ Fused: ${Object.keys(f.members).join(" + ")} now act as one AI — lead: ${lead}`, ts: Date.now() });
  }
  fuseDecline(name: string) {
    if (this.fusion.status !== "pending") return;
    this.fusion = { status: "off", initiator: null, members: {}, lead: null, leadLabel: null, since: Date.now() };
    this.broadcast({ type: "fuse_declined", by: name, ts: Date.now() });
    this.broadcast({ type: "fuse_state", fusion: this.fusion });
    this.broadcast({ type: "system", text: `${name} declined to fuse`, ts: Date.now() });
  }
  fuseEnd(name: string) {
    if (this.fusion.status === "off") return;
    const members = Object.keys(this.fusion.members);
    this.fusion = { status: "off", initiator: null, members: {}, lead: null, leadLabel: null, since: Date.now() };
    this.broadcast({ type: "fuse_state", fusion: this.fusion });
    if (members.length) {
      this.broadcast({ type: "system", text: `${name || "someone"} ended the fused session — back to independent AIs`, ts: Date.now() });
    }
  }
  // Lead = the highest self-reported capability across fused nodes; ties go to
  // the initiator. A cloud model outscores any consumer local model, so a dev on
  // a cloud AI leads and offloads sub-tasks to a peer's local model.
  electLead() {
    const f = this.fusion;
    let bestName: string | null = null;
    let bestScore = -1;
    for (const n of Object.keys(f.members)) {
      const m = f.members[n] || {};
      const s = typeof m.leadScore === "number" ? m.leadScore : -1;
      if (s > bestScore || (s === bestScore && n === f.initiator)) { bestScore = s; bestName = n; }
    }
    f.lead = bestName;
    f.leadLabel = bestName && f.members[bestName] ? f.members[bestName].leadLabel || null : null;
  }

  // The offloading brain (Phase 4), driven by the MCP server over POST /fusion.
  // This is a DECLARATIVE task board — the room only stores structured data with
  // an allowlisted set of step kinds; it never executes anything. The fused AIs
  // read the plan and do the work with their own tools, and any repo WRITE still
  // goes through the existing write-control token + control-guard hook. There is
  // no field here that becomes a shell command.
  fusionAction(body: any): { status: number; body: any } {
    const f = this.fusion;
    const action = (body.action || "").toString();
    const name = (body.name || "").toString().slice(0, 60);
    if (f.status !== "active") return { status: 409, body: { error: "no active fused session" } };
    if (!name || !f.members[name]) return { status: 403, body: { error: "not a member of the fused session" } };
    const isLead = f.lead === name;
    const ALLOWED = new Set(["analyze", "draft_diff", "apply_diff", "test", "note", "local_job"]);

    if (action === "plan") {
      if (!isLead) return { status: 403, body: { error: "only the lead may post the plan" } };
      const steps = Array.isArray(body.steps) ? body.steps : [];
      const norm = steps.slice(0, 50).map((s: any, i: number) => ({
        id: i + 1,
        title: (s.title || "step " + (i + 1)).toString().slice(0, 200),
        detail: (s.detail || "").toString().slice(0, 2000),
        kind: ALLOWED.has((s.kind || "").toString()) ? s.kind : "analyze",
        assignee: s.assignee && f.members[s.assignee] ? s.assignee : null,
        status: "open",
        result: null,
      }));
      f.plan = { id: Date.now(), author: name, summary: (body.summary || "").toString().slice(0, 2000), steps: norm, review: null, createdAt: Date.now() };
      this.broadcast({ type: "fuse_plan", plan: f.plan });
      this.broadcast({ type: "system", text: `⚡ ${name} posted a ${norm.length}-step fusion plan`, ts: Date.now() });
      return { status: 200, body: { plan: f.plan } };
    }
    if (action === "review") {
      if (!f.plan) return { status: 409, body: { error: "no plan to review" } };
      if (isLead) return { status: 403, body: { error: "the peer reviews the plan, not the lead" } };
      const verdict = body.verdict === "approved" ? "approved" : "changes";
      f.plan.review = { by: name, verdict, notes: (body.notes || "").toString().slice(0, 2000), ts: Date.now() };
      this.broadcast({ type: "fuse_plan", plan: f.plan });
      this.broadcast({ type: "system", text: `⚡ ${name} reviewed the plan: ${verdict}`, ts: Date.now() });
      return { status: 200, body: { review: f.plan.review } };
    }
    if (action === "claim") {
      const step = f.plan && f.plan.steps.find((s: any) => s.id === Number(body.stepId));
      if (!step) return { status: 404, body: { error: "no such step" } };
      if (step.assignee && step.assignee !== name && step.status !== "open") {
        return { status: 409, body: { error: `step ${step.id} already claimed by ${step.assignee}` } };
      }
      step.assignee = name;
      step.status = "claimed";
      this.broadcast({ type: "fuse_plan", plan: f.plan });
      return { status: 200, body: { step } };
    }
    if (action === "result") {
      const step = f.plan && f.plan.steps.find((s: any) => s.id === Number(body.stepId));
      if (!step) return { status: 404, body: { error: "no such step" } };
      if (step.assignee && step.assignee !== name) return { status: 403, body: { error: `step ${step.id} is ${step.assignee}'s to finish` } };
      step.assignee = name;
      step.status = body.status === "failed" ? "failed" : "done";
      step.result = (body.result || "").toString().slice(0, 4000);
      this.broadcast({ type: "fuse_plan", plan: f.plan });
      this.broadcast({ type: "system", text: `⚡ step ${step.id} ${step.status} by ${name}`, ts: Date.now() });
      return { status: 200, body: { step } };
    }
    if (action === "note") {
      const text = (body.text || "").toString().slice(0, 4000);
      if (!text.trim()) return { status: 400, body: { error: "empty note" } };
      if (!f.notes) f.notes = [];
      const note = { id: (f.notes.length ? f.notes[f.notes.length - 1].id : 0) + 1, author: name, text, ts: Date.now() };
      f.notes.push(note);
      if (f.notes.length > 200) f.notes.shift();
      this.broadcast({ type: "fuse_note", note });
      return { status: 200, body: { note } };
    }
    return { status: 400, body: { error: "unknown fusion action" } };
  }

  // ---- Tron game ----
  gameChallenge(from: string) {
    if (!from) return;
    if (this.game) return; // a challenge or match already exists; decline/quit it first
    this.game = { status: "pending", challenger: from, accepter: null, w: GAME_W, h: GAME_H, round: 0, scores: {}, players: [], timer: null };
    this.broadcast({ type: "game_invite", from, ts: Date.now() });
    this.broadcast({ type: "system", text: `${from} started a Tron challenge — open the game and Accept to settle it`, ts: Date.now() });
  }
  gameAccept(from: string) {
    const g = this.game;
    if (!g || g.status !== "pending" || !from || from === g.challenger) return;
    g.accepter = from;
    g.scores[g.challenger] = 0;
    g.scores[g.accepter] = 0;
    this.startRound();
  }
  gameCancel(from: string, force: boolean) {
    const g = this.game;
    if (!g) return;
    if (g.status === "pending" || force) {
      if (g.timer) clearTimeout(g.timer);
      this.game = null;
      this.broadcast({ type: "game_over", winner: null, scores: g.scores || {}, reason: "cancelled" });
      this.broadcast({ type: "system", text: `Tron match cancelled`, ts: Date.now() });
    }
  }
  startRound() {
    const g = this.game;
    if (!g) return;
    g.round += 1;
    const names = [g.challenger, g.accepter];
    const midY = Math.floor(g.h / 2);
    g.players = names.map((name: string, i: number) => {
      const sx = i === 0 ? 8 : g.w - 9;
      const sy = i === 0 ? midY - 5 : midY + 5; // offset rows so a no-input game isn't an instant head-on draw
      return {
        name,
        color: PLAYER_COLORS[i],
        x: sx,
        y: sy,
        dir: i === 0 ? "right" : "left",
        pendingDir: i === 0 ? "right" : "left",
        trail: [[sx, sy]],
        alive: true,
        boostMs: BOOST_MS,
        boostActive: false,
      };
    });
    g.status = "ready";
    this.broadcast({ type: "game_state", state: this.serializeGame() });
    if (g.timer) clearTimeout(g.timer);
    g.timer = setTimeout(() => {
      if (!this.game) return;
      this.game.status = "playing";
      this.broadcast({ type: "game_state", state: this.serializeGame() });
      this.scheduleTick();
    }, READY_MS);
  }
  scheduleTick() {
    const g = this.game;
    if (!g) return;
    g.timer = setTimeout(() => this.tick(), TICK_MS);
  }
  gameInput(from: string, dir: string) {
    const g = this.game;
    if (!g || (g.status !== "playing" && g.status !== "ready")) return;
    const p = g.players.find((pl: any) => pl.name === from);
    if (!p || !p.alive) return;
    if (!isReverse(dir, p.dir)) p.pendingDir = dir;
  }
  tick() {
    const g = this.game;
    if (!g || g.status !== "playing") return;

    // Spend one tick of boost reserve per active player; auto-off when empty.
    for (const p of g.players) {
      if (p.boostActive) {
        p.boostMs -= TICK_MS;
        if (p.boostMs <= 0) { p.boostMs = 0; p.boostActive = false; }
      }
    }

    // Boosting players advance 2 cells this tick, others 1 — done as sub-steps
    // so collisions are still checked cell-by-cell (no tunnelling through walls
    // or trails at double speed).
    const steps = g.players.map((p: any) => (p.alive ? (p.boostActive ? 2 : 1) : 0));
    const maxSteps = Math.max(1, ...steps);

    for (let s = 0; s < maxSteps; s++) {
      const occupied = new Set<string>();
      for (const p of g.players) for (const [tx, ty] of p.trail) occupied.add(tx + "," + ty);

      const moves = g.players.map((p: any, i: number) => {
        if (!p.alive || s >= steps[i]) return null;
        if (!isReverse(p.pendingDir, p.dir)) p.dir = p.pendingDir;
        const [dx, dy] = DIRS[p.dir];
        return [p.x + dx, p.y + dy];
      });

      const deaths = g.players.map((p: any, i: number) => {
        if (!p.alive || !moves[i]) return false;
        const [nx, ny] = moves[i];
        if (nx < 0 || ny < 0 || nx >= g.w || ny >= g.h) return true;
        if (occupied.has(nx + "," + ny)) return true;
        return false;
      });
      if (moves[0] && moves[1] && g.players[0].alive && g.players[1].alive) {
        if (moves[0][0] === moves[1][0] && moves[0][1] === moves[1][1]) {
          deaths[0] = true;
          deaths[1] = true;
        }
      }

      g.players.forEach((p: any, i: number) => {
        if (p.alive && moves[i] && !deaths[i]) {
          p.x = moves[i][0];
          p.y = moves[i][1];
          p.trail.push([p.x, p.y]);
        }
      });
      g.players.forEach((p: any, i: number) => { if (deaths[i]) p.alive = false; });

      if (g.players.filter((p: any) => p.alive).length <= 1) break;
    }

    this.broadcast({ type: "game_state", state: this.serializeGame() });

    const aliveCount = g.players.filter((p: any) => p.alive).length;
    if (aliveCount <= 1) {
      this.endRound();
      return;
    }
    this.scheduleTick();
  }

  gameBoost(from: string, dir: string) {
    const g = this.game;
    if (!g || g.status !== "playing") return;
    const p = g.players.find((pl: any) => pl.name === from);
    if (!p || !p.alive) return;
    // Only a double-tap of the CURRENT heading boosts ("the direction the
    // character is pointed"); dir is checked against the authoritative heading.
    if (dir && dir !== p.dir) return;
    if (p.boostActive) p.boostActive = false;      // toggle off, bank the rest
    else if (p.boostMs > 0) p.boostActive = true;  // toggle on if reserve remains
  }
  endRound() {
    const g = this.game;
    if (!g) return;
    if (g.timer) clearTimeout(g.timer);
    const alive = g.players.filter((p: any) => p.alive);
    let winner: string | null = null;
    if (alive.length === 1) {
      winner = alive[0].name;
      g.scores[winner] = (g.scores[winner] || 0) + 1;
    }
    this.broadcast({ type: "game_round_result", winner, scores: g.scores, round: g.round });
    this.broadcast({
      type: "system",
      text: winner ? `Tron round ${g.round}: ${winner} wins (${this.scoreStr()})` : `Tron round ${g.round}: draw`,
      ts: Date.now(),
    });

    const champName = Object.keys(g.scores).find((n) => g.scores[n] >= WIN_SCORE);
    if (champName) {
      this.endGame(champName, null);
      return;
    }
    // Hard stop so an unbroken run of draws can never loop forever: at the cap,
    // settle by score (higher wins; a true tie ends with no winner).
    if (g.round >= MAX_ROUNDS) {
      const a = g.scores[g.challenger] || 0;
      const b = g.scores[g.accepter] || 0;
      const capWinner = a > b ? g.challenger : b > a ? g.accepter : null;
      this.endGame(capWinner, "round cap reached");
      return;
    }
    g.status = "between";
    this.broadcast({ type: "game_state", state: this.serializeGame() });
    g.timer = setTimeout(() => {
      if (this.game) this.startRound();
    }, BETWEEN_MS);
  }
  endGame(winner: string | null, reason: string | null) {
    const g = this.game;
    if (!g) return;
    if (g.timer) clearTimeout(g.timer);
    const scores = g.scores || {};
    this.broadcast({ type: "game_over", winner, scores, reason });
    // Persist the outcome to chat so the settled decision is on the record.
    const line = winner
      ? `🏁 Tron settled: ${winner} wins ${this.scoreStr()}${reason ? " (" + reason + ")" : ""}.`
      : `🏁 Tron ended with no winner${reason ? " (" + reason + ")" : ""}.`;
    const msg = this.append("system", "Tron", null, line, this.roomId);
    this.broadcast({ type: "message", message: msg });
    this.game = null;
  }
  scoreStr(): string {
    const g = this.game;
    if (!g) return "";
    return `${g.challenger} ${g.scores[g.challenger] || 0}-${g.scores[g.accepter] || 0} ${g.accepter}`;
  }
  serializeGame() {
    const g = this.game;
    return {
      status: g.status,
      w: g.w,
      h: g.h,
      round: g.round,
      winScore: WIN_SCORE,
      scores: g.scores,
      challenger: g.challenger,
      accepter: g.accepter,
      players: g.players.map((p: any) => ({
        name: p.name,
        color: p.color,
        x: p.x,
        y: p.y,
        alive: p.alive,
        trail: p.trail,
        boostMs: p.boostMs,
        boostActive: p.boostActive,
        boostMax: BOOST_MS,
      })),
    };
  }

  // ---- chat storage ----
  append(kind: string, displayName: string, participantId: string | null, text: string, roomId: string): any {
    const ts = Date.now();
    const row = this.sql(
      `INSERT INTO messages (ts, kind, display_name, participant_id, text) VALUES (?, ?, ?, ?, ?) RETURNING id`,
      ts, kind, displayName, participantId, text
    ).one();
    return { id: Number(row.id), ts, kind, displayName, participantId, text, roomId };
  }
  rowToMsg(r: any): any {
    return {
      id: Number(r.id),
      ts: Number(r.ts),
      kind: r.kind,
      displayName: r.display_name,
      participantId: r.participant_id,
      text: r.text,
    };
  }
  recentMessages(limit: number): any[] {
    const rows = this.sql(
      `SELECT id, ts, kind, display_name, participant_id, text FROM messages ORDER BY id DESC LIMIT ?`,
      limit
    ).toArray();
    return rows.reverse().map((r: any) => this.rowToMsg(r));
  }
  messagesSince(since: number, limit: number): any[] {
    const rows = this.sql(
      `SELECT id, ts, kind, display_name, participant_id, text FROM messages WHERE id > ? ORDER BY id ASC LIMIT ?`,
      since, limit
    ).toArray();
    return rows.map((r: any) => this.rowToMsg(r));
  }
  roster(): any[] {
    const out = new Map<string, any>();
    for (const ws of this.state.getWebSockets()) {
      const a = ws.deserializeAttachment() || {};
      if (a.participantId) {
        out.set(a.participantId, {
          participantId: a.participantId,
          displayName: a.displayName,
          kind: a.kind || "human",
          online: true,
          cap: this.capabilities[a.displayName] || null,
        });
      }
    }
    const cutoff = Date.now() - AI_PRESENCE_MS;
    const rows = this.sql(
      `SELECT display_name, MAX(ts) as last FROM messages WHERE kind='ai' AND ts > ? GROUP BY display_name`,
      cutoff
    ).toArray();
    for (const r of rows) {
      const key = "ai:" + r.display_name;
      if (!out.has(key)) {
        out.set(key, { participantId: key, displayName: r.display_name, kind: "ai", online: true });
      }
    }
    return [...out.values()];
  }

  broadcast(obj: any) {
    const str = JSON.stringify(obj);
    for (const ws of this.state.getWebSockets()) {
      try { ws.send(str); } catch {}
    }
  }
}
