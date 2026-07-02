// collabor-AI-te — VSCode extension host.
//
// Owns: the sidebar panel (chat + repo write-control switches + Tron tiebreaker),
// the settings (including the field that NAMES your AI), and writing a shared
// config file at ~/.collab-chat/config.json so your MCP server + control-guard
// hook post/act under the same identity.
//
// All networking lives in the webview (media/main.js), which has a native
// browser WebSocket + canvas. The host bootstraps config and renders the panel.

const vscode = require("vscode");
const os = require("os");
const path = require("path");
const fs = require("fs");
const { detectHardware, hasChanged } = require("./hardware");
const { buildFusionDoc, cloudLabel, scoreCloud } = require("./models");

const CONFIG_DIR = path.join(os.homedir(), ".collab-chat");
const CONFIG_FILE = path.join(CONFIG_DIR, "config.json");
// Fuse Inference persists the hardware profile + model registry + capability
// manifest here, alongside config.json, so the MCP server (Phase 4) can read it.
const FUSION_FILE = path.join(CONFIG_DIR, "fusion.json");

// The "LOL" name gate: your display name must start with "LOL" (case-insensitive),
// which gets stripped — otherwise you are auto-named "Franny". Forget the secret
// handshake, become Franny. Applies to "Your name" only, not the AI name.
function applyNameGate(name) {
  if (typeof name !== "string") return "Franny";
  const trimmed = name.trim();
  if (trimmed.slice(0, 3).toUpperCase() === "LOL") {
    const real = trimmed.slice(3).trim();
    return real || "Franny";
  }
  return "Franny";
}

function readSettings() {
  const c = vscode.workspace.getConfiguration("collabChat");
  return {
    roomUrl: (c.get("roomUrl") || "http://localhost:8787").replace(/\/+$/, ""),
    roomId: c.get("roomId") || "main",
    roomKey: c.get("roomKey") || "",
    displayName: c.get("displayName") || "",
    aiName: c.get("aiName") || "",
    cloudModel: c.get("cloudModel") || "",
    localModel: c.get("localModel") || "",
  };
}

// A capability manifest we can advertise BEFORE (or without) a hardware scan,
// built from settings alone: the AI name and the cloud model. It lets the room
// show "who is running what" as soon as devs connect; a full hardware sweep
// later replaces it with local-model detail. Mirrors the shape models.js emits.
function settingsManifest(s) {
  const cloud = s.cloudModel
    ? { model: s.cloudModel, label: cloudLabel(s.cloudModel), score: scoreCloud(s.cloudModel) }
    : null;
  return {
    ai: s.aiName || null,
    cloud,
    best: null,
    leadScore: cloud ? cloud.score : 0,
    leadLabel: cloud ? cloud.label : s.aiName || "(no model)",
    tier: "unknown",
    budgetGB: null,
    localCount: 0,
  };
}

function writeSharedConfig(cfg) {
  try {
    fs.mkdirSync(CONFIG_DIR, { recursive: true });
    fs.writeFileSync(CONFIG_FILE, JSON.stringify(cfg, null, 2));
  } catch (e) {
    console.error("collabor-AI-te: could not write " + CONFIG_FILE, e);
  }
}

// The local-model list the panel's picker shows — only the fields it needs, so
// the full registry (with ids/digests) never has to cross into the webview.
function slimRegistry(reg) {
  return (reg || []).map((e) => ({ ollama: e.ollama, params: e.params, quant: e.quant, sizeGB: e.sizeGB }));
}

// Condense a full hardware profile to the few fields the panel shows, so the
// webview never has to handle the whole profile.
function summarizeHardware(hw) {
  if (!hw) return null;
  const g = hw.gpus && hw.gpus[0];
  const gpu = g ? g.name + (g.vramMB ? ` (${Math.round(g.vramMB / 1024)}GB)` : "") : "no GPU";
  return {
    cpu: hw.cpu && hw.cpu.model,
    cores: hw.cpu && hw.cpu.logicalCores,
    ramGB: hw.memory && hw.memory.totalGB,
    gpu,
    tier: hw.capability && hw.capability.tier,
    ollama: !!(hw.ollama && hw.ollama.present),
    fingerprint: hw.fingerprint,
  };
}

// Field defaults — used to tell "the user never set this" from "set on purpose".
const SETTING_DEFAULTS = {
  roomUrl: "http://localhost:8787",
  roomId: "main",
  roomKey: "",
  displayName: "",
  aiName: "",
  cloudModel: "",
  localModel: "",
};

function readSharedConfig() {
  try {
    return JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8"));
  } catch (e) {
    return null;
  }
}

// The one-command invite writes ~/.collab-chat/config.json but cannot reach into
// VS Code settings, which is what the panel actually reads. On a fresh install,
// adopt that file's values into VS Code settings for any field the user has not
// set yet, so an invited teammate's panel auto-connects to the right room with no
// retyping of the URL / id / key. This also stops activation from clobbering an
// invite-written config with empty localhost defaults.
async function bootstrapFromSharedConfig() {
  const file = readSharedConfig();
  if (!file) return;
  const c = vscode.workspace.getConfiguration("collabChat");
  const T = vscode.ConfigurationTarget.Global;
  for (const k of Object.keys(SETTING_DEFAULTS)) {
    const cur = (c.get(k) || "").toString();
    const fromFile = (file[k] || "").toString();
    const userSetIt = cur !== "" && cur !== SETTING_DEFAULTS[k];
    if (!userSetIt && fromFile && fromFile !== SETTING_DEFAULTS[k]) {
      await c.update(k, fromFile, T);
    }
  }
}

function hostOf(roomUrl) {
  try { return new URL(roomUrl).host; } catch (e) { return ""; }
}

function connectSrc(roomUrl) {
  const host = hostOf(roomUrl);
  if (host) return `ws://${host} wss://${host} http://${host} https://${host}`;
  // Invalid URL: lock to localhost only — never fall back to scheme wildcards.
  return "ws://localhost:8787 http://localhost:8787";
}

function nonce() {
  return Math.random().toString(36).slice(2) + Date.now().toString(36);
}

class ChatViewProvider {
  constructor(context) {
    this.context = context;
    this.view = null;
    this._lastHost = null;
    this._applyTimer = null;
  }

  resolveWebviewView(webviewView) {
    this.view = webviewView;
    this._lastHost = hostOf(readSettings().roomUrl);
    const mediaRoot = vscode.Uri.joinPath(this.context.extensionUri, "media");
    webviewView.webview.options = { enableScripts: true, localResourceRoots: [mediaRoot] };
    webviewView.webview.html = this.html(webviewView.webview);
    webviewView.webview.onDidReceiveMessage((msg) => this.onMessage(msg));
  }

  refreshHtml() {
    if (this.view) this.view.webview.html = this.html(this.view.webview);
  }

  // Coalesce the burst of per-key config updates into one action, and only do a
  // full HTML reload when the room HOST changes (CSP connect-src is baked in).
  // Other changes just push config to the live webview — no reload, no dropped
  // connection thrash.
  scheduleConfigApply() {
    if (this._applyTimer) clearTimeout(this._applyTimer);
    this._applyTimer = setTimeout(() => {
      this._applyTimer = null;
      const host = hostOf(readSettings().roomUrl);
      if (host !== this._lastHost) {
        this._lastHost = host;
        this.refreshHtml();
      } else {
        this.postConfig();
      }
    }, 200);
  }

  postConfig() {
    if (!this.view) return;
    const cfg = readSettings();
    writeSharedConfig(cfg);
    this.view.webview.postMessage({ type: "config", config: cfg });
  }

  reconnect() {
    if (this.view) this.view.webview.postMessage({ type: "reconnect" });
  }

  // ---- Fuse Inference: permission-gated hardware + model sweep ----
  fusionPermission() {
    return vscode.workspace.getConfiguration("collabChat").get("hardwareScan") || "ask";
  }
  readFusionDoc() {
    try { return JSON.parse(fs.readFileSync(FUSION_FILE, "utf8")); } catch (e) { return null; }
  }
  writeFusionDoc(doc) {
    try {
      fs.mkdirSync(CONFIG_DIR, { recursive: true });
      fs.writeFileSync(FUSION_FILE, JSON.stringify(doc, null, 2));
    } catch (e) {
      console.error("collabor-AI-te: could not write " + FUSION_FILE, e);
    }
  }

  // Detect hardware + fold in installed models, persist fusion.json, and push the
  // capability SUMMARY (never the full profile) to the webview so Fuse can use it.
  runHardwareSweep() {
    let doc;
    try {
      const profile = detectHardware();
      const prior = this.readFusionDoc() || {};
      const s = readSettings();
      doc = buildFusionDoc(profile, prior, { cloudModel: s.cloudModel, aiName: s.aiName, localModel: s.localModel });
      this.writeFusionDoc(doc);
    } catch (e) {
      console.error("collabor-AI-te: hardware sweep failed", e);
      if (this.view) this.view.webview.postMessage({ type: "hardwareError", message: String((e && e.message) || e) });
      return null;
    }
    if (this.view) {
      this.view.webview.postMessage({
        type: "capability",
        manifest: doc.manifest,
        recommended: doc.recommended,
        hardware: summarizeHardware(doc.hardware),
        registry: slimRegistry(doc.registry),
        selectedLocal: readSettings().localModel || "",
      });
    }
    return doc;
  }

  // Push current permission + a capability snapshot to the webview. With a saved
  // hardware sweep we send the full manifest + local-model registry; without one
  // we still send a settings-only manifest (AI name + cloud model) so the panel
  // can advertise this node and show "who is running what" before any scan.
  postFusionState() {
    if (!this.view) return;
    this.view.webview.postMessage({ type: "hardwarePermission", state: this.fusionPermission() });
    const doc = this.readFusionDoc();
    if (doc && doc.manifest) {
      this.view.webview.postMessage({
        type: "capability",
        manifest: doc.manifest,
        recommended: doc.recommended,
        hardware: summarizeHardware(doc.hardware),
        registry: slimRegistry(doc.registry),
        selectedLocal: readSettings().localModel || "",
      });
    } else {
      this.view.webview.postMessage({
        type: "capability",
        manifest: settingsManifest(readSettings()),
        recommended: null,
        hardware: null,
        registry: [],
        selectedLocal: "",
      });
    }
  }

  // On activation: if the scan was already granted, refresh it and flag a real
  // hardware change; otherwise leave it to the webview to ask permission once.
  maybeSweepOnActivate() {
    if (this.fusionPermission() !== "allowed") return;
    const prior = this.readFusionDoc();
    const priorFp = prior && prior.hardware && prior.hardware.fingerprint;
    const doc = this.runHardwareSweep();
    if (doc && priorFp && hasChanged(priorFp, doc.hardware) && this.view) {
      this.view.webview.postMessage({ type: "hardwareChanged" });
    }
  }

  async onMessage(msg) {
    if (msg.type === "ready") {
      this.postConfig();
      this.postFusionState();
    } else if (msg.type === "saveConfig") {
      const c = vscode.workspace.getConfiguration("collabChat");
      const f = msg.config || {};
      const T = vscode.ConfigurationTarget.Global;
      const gatedName = applyNameGate(f.displayName);
      await c.update("roomUrl", f.roomUrl, T);
      await c.update("roomId", f.roomId, T);
      await c.update("roomKey", f.roomKey, T);
      await c.update("displayName", gatedName, T);
      await c.update("aiName", f.aiName, T);
      await c.update("cloudModel", f.cloudModel || "", T);
      // Write the shared config file now so the MCP server + hook see the new
      // values immediately, not after the webview reloads.
      writeSharedConfig(readSettings());
      // A changed cloud model / AI name changes the capability manifest; refresh
      // it if the user already granted the hardware scan, otherwise re-push the
      // settings-only manifest so the room's "who is running what" stays current.
      if (this.fusionPermission() === "allowed") this.runHardwareSweep();
      else this.postFusionState();
      // The name gate stays silent on purpose; no hint about why a name may change.
      vscode.window.showInformationMessage("collabor-AI-te: settings saved.");
    } else if (msg.type === "selectLocalModel") {
      // The dev picked which installed local model to use (empty = auto/best).
      const model = (msg.model || "").toString();
      await vscode.workspace.getConfiguration("collabChat").update("localModel", model, vscode.ConfigurationTarget.Global);
      writeSharedConfig(readSettings());
      // Re-run the sweep so the manifest (and lead election) reflect the choice.
      if (this.fusionPermission() === "allowed") this.runHardwareSweep();
      else this.postFusionState();
    } else if (msg.type === "allowHardwareScan") {
      await vscode.workspace.getConfiguration("collabChat").update("hardwareScan", "allowed", vscode.ConfigurationTarget.Global);
      this.runHardwareSweep();
      if (this.view) this.view.webview.postMessage({ type: "hardwarePermission", state: "allowed" });
    } else if (msg.type === "denyHardwareScan") {
      await vscode.workspace.getConfiguration("collabChat").update("hardwareScan", "denied", vscode.ConfigurationTarget.Global);
      if (this.view) this.view.webview.postMessage({ type: "hardwarePermission", state: "denied" });
    } else if (msg.type === "rescanHardware") {
      this.runHardwareSweep();
    } else if (msg.type === "getCapability") {
      this.postFusionState();
    } else if (msg.type === "copyInvite") {
      const text = (msg.text || "").toString();
      if (text) {
        vscode.env.clipboard.writeText(text);
        vscode.window.showInformationMessage(
          "collabor-AI-te invite copied to clipboard — send it to your teammate over a private channel."
        );
      }
    }
  }

  html(webview) {
    const n = nonce();
    const scriptUri = webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, "media", "main.js"));
    const styleUri = webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, "media", "styles.css"));
    const cfg = readSettings();
    const csp = [
      "default-src 'none'",
      `img-src ${webview.cspSource} data:`,
      `style-src ${webview.cspSource} 'unsafe-inline'`,
      `script-src 'nonce-${n}'`,
      `connect-src ${connectSrc(cfg.roomUrl)}`,
    ].join("; ");

    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link href="${styleUri}" rel="stylesheet">
<title>collabor-AI-te</title>
</head>
<body>
  <div id="status" class="status">
    <span id="statusText">connecting…</span>
    <button id="headerToggle" title="Collapse the header to make more room for chat">▲</button>
  </div>

  <details id="cfg" class="cfg">
    <summary>Settings — your name &amp; your AI</summary>
    <label>Your name<input id="displayName" type="text" placeholder="your name"></label>
    <label>Your AI's name<input id="aiName" type="text" placeholder="e.g. Ada's Claude (blank if solo)"></label>
    <label>Your cloud model (optional)<input id="cloudModel" type="text" placeholder="e.g. claude-opus-4-8 — used for Fuse lead election"></label>
    <label>Your local model (Fuse)<select id="localModelSelect"><option value="">Auto — best installed</option></select></label>
    <div id="localModelHint" class="hint">Allow the hardware check (⚡ Fuse) to detect your installed Ollama models, then pick which one this machine offers.</div>
    <div class="cfg-sub">Room — the host sets these once. If you joined from an invite link, they are filled in for you.</div>
    <label>Room URL<input id="roomUrl" type="text" placeholder="http://localhost:8787"></label>
    <label>Room ID<input id="roomId" type="text" placeholder="main"></label>
    <label>Room key<input id="roomKey" type="password" placeholder="shared secret (blank for local)"></label>
    <button id="save">Save</button>
    <div class="hint">Your AI's name is shared with your MCP server so your assistant posts to the room under it. Leave it blank to join solo.</div>
  </details>

  <div id="chrome">
    <div id="bar">
      <div id="roster"></div>
      <button id="inviteBtn" title="Create a one-command invite link for a teammate">＋ Invite</button>
    </div>

    <div id="models" class="hidden"></div>
    <div id="hwPrompt" class="hidden"></div>
    <div id="fuseBanner" class="hidden"></div>

    <div id="invite" class="hidden">
      <div class="invite-top">
        <div id="inviteHint"></div>
        <button id="inviteClose" title="Close the invite">✕</button>
      </div>
      <div id="inviteOs">
        <button id="inviteOsLinux" class="os-tab" title="curl | bash joiner">Linux / macOS</button>
        <button id="inviteOsWin" class="os-tab" title="PowerShell joiner">Windows</button>
      </div>
      <textarea id="inviteCmd" readonly rows="3"></textarea>
      <div class="invite-note">Copied to your clipboard. It installs the extension, wires their Claude, and connects them. It includes the room key, so send it privately.</div>
    </div>
  </div>

  <div id="stage">
    <div id="logHeader">messages</div>
    <div id="log" class="log"></div>
    <div id="game" class="hidden">
      <canvas id="gameCanvas"></canvas>
      <div id="gameInfo"></div>
      <div id="gameButtons"></div>
    </div>
  </div>

  <div id="controlDock"><div id="controls"></div></div>

  <div class="composer">
    <textarea id="input" rows="2" placeholder="Message the room…  (Enter to send, Shift+Enter = newline)"></textarea>
    <div class="composer-actions">
      <button id="tronBtn" title="Settle a disagreement with Tron (best of 3)">⚔</button>
      <button id="expand" title="Enlarge the text box">⤢</button>
      <button id="fuseBtn" title="Fuse Inference — combine both devs' AIs into one that offloads work across your machines">⚡ Fuse</button>
      <button id="send">Send</button>
    </div>
  </div>

  <div id="fuseModal" class="modal-overlay hidden">
    <div class="modal-card">
      <div id="fuseModalText" class="modal-text"></div>
      <div class="modal-actions">
        <button id="fuseYes" class="g-accept">Yes, Fuse ⚡</button>
        <button id="fuseNo">Not now</button>
      </div>
    </div>
  </div>

  <script nonce="${n}" src="${scriptUri}"></script>
</body>
</html>`;
  }
}

async function activate(context) {
  // Seed settings from an invite-written config before anything reads them.
  await bootstrapFromSharedConfig();
  const provider = new ChatViewProvider(context);
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider("collabChat.chatView", provider)
  );
  context.subscriptions.push(
    vscode.commands.registerCommand("collabChat.focus", () =>
      vscode.commands.executeCommand("collabChat.chatView.focus")
    )
  );
  context.subscriptions.push(
    vscode.commands.registerCommand("collabChat.reconnect", () => provider.reconnect())
  );
  context.subscriptions.push(
    vscode.commands.registerCommand("collabChat.rescanHardware", () => provider.runHardwareSweep())
  );
  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration("collabChat")) provider.scheduleConfigApply();
    })
  );
  writeSharedConfig(readSettings());
  provider.maybeSweepOnActivate();
}

function deactivate() {}

module.exports = { activate, deactivate };
