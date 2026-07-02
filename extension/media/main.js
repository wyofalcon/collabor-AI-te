// collabor-AI-te — webview script. Runs in the panel (browser context), so it
// has a native WebSocket + canvas. Handles: chat, the repo write-control
// switches, the expandable composer, and the networked Tron tiebreaker.

(function () {
  const vscode = acquireVsCodeApi();

  let state = vscode.getState() || {};
  if (!state.pid) {
    state.pid = "h-" + Math.random().toString(36).slice(2) + Date.now().toString(36);
    vscode.setState(state);
  }
  const pid = state.pid;

  let cfg = null;
  let ws = null;
  let backoff = 1000;
  let reconnectTimer = null;
  const seen = new Set();

  let lastRoster = [];
  let lastControl = { holder: null };
  let gameState = null;

  const $ = (id) => document.getElementById(id);
  const statusEl = $("status");
  const statusTextEl = $("statusText");
  const logEl = $("log");
  const rosterEl = $("roster");
  const controlsEl = $("controls");
  const modelsEl = $("models");
  const localSelectEl = $("localModelSelect");
  const localHintEl = $("localModelHint");
  const gameEl = $("game");
  const canvas = $("gameCanvas");
  const gameInfoEl = $("gameInfo");
  const gameButtonsEl = $("gameButtons");
  const fuseBtn = $("fuseBtn");
  const fuseBannerEl = $("fuseBanner");
  const hwPromptEl = $("hwPrompt");
  const fuseModalEl = $("fuseModal");
  const fuseModalTextEl = $("fuseModalText");

  // Fuse Inference client state. myManifest is this node's capability summary,
  // shared with the room so everyone sees "who is running what"; lastFusion
  // mirrors the room's fused-session state. myRegistry is the list of local
  // models the picker offers.
  let myManifest = null;
  let myRecommended = null;
  let myHardware = null;
  let myRegistry = [];
  let selectedLocal = "";
  let hwPermission = "ask"; // ask | allowed | denied
  let lastFusion = { status: "off" };

  function setStatus(text, cls) {
    if (statusTextEl) statusTextEl.textContent = text;
    statusEl.className = "status " + (cls || "");
  }
  function send(obj) {
    if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj));
  }
  // Advertise this node's model to the room so everyone sees who runs what.
  function sendCapability() {
    if (myManifest) send({ type: "capability", manifest: myManifest });
  }
  function wsBase(roomUrl) {
    return roomUrl.replace(/\/+$/, "").replace(/^http/i, "ws");
  }

  // ---------- connection ----------
  function connect() {
    if (!cfg) return;
    if (ws) {
      try { ws.onclose = null; ws.close(); } catch (e) {}
      ws = null;
    }
    const name = cfg.displayName || "anon";
    if (!cfg.displayName) setStatus("set your name in Settings below", "warn");
    const url =
      wsBase(cfg.roomUrl) +
      "/" + encodeURIComponent(cfg.roomId || "main") + "/ws" +
      "?key=" + encodeURIComponent(cfg.roomKey || "") +
      "&pid=" + encodeURIComponent(pid) +
      "&name=" + encodeURIComponent(name) +
      "&kind=human";
    setStatus("connecting…");
    try { ws = new WebSocket(url); } catch (e) { scheduleReconnect(); return; }
    ws.onopen = () => { setStatus("connected · " + (cfg.roomId || "main"), "ok"); backoff = 1000; sendCapability(); };
    ws.onmessage = (ev) => {
      let m; try { m = JSON.parse(ev.data); } catch (e) { return; }
      handle(m);
    };
    ws.onclose = () => { setStatus("disconnected — retrying", "warn"); scheduleReconnect(); };
    ws.onerror = () => { try { ws.close(); } catch (e) {} };
  }
  function scheduleReconnect() {
    if (reconnectTimer) return;
    reconnectTimer = setTimeout(() => { reconnectTimer = null; connect(); }, backoff);
    backoff = Math.min(backoff * 2, 15000);
  }

  // ---------- message handling ----------
  function handle(m) {
    switch (m.type) {
      case "history":
        logEl.innerHTML = ""; seen.clear();
        (m.messages || []).forEach(addMessage);
        if (m.control) { lastControl = m.control; }
        renderControls();
        if (m.game) renderGame(m.game); else hideGame();
        if (m.fusion) { lastFusion = m.fusion; }
        renderFuse();
        renderModels();
        scrollDown();
        break;
      case "message": addMessage(m.message); scrollDown(); break;
      case "roster": lastRoster = m.participants || []; renderControls(); renderModels(); break;
      case "system": addSystem(m.text); scrollDown(); break;
      case "control": lastControl = m.control || { holder: null }; renderControls(); flashControl(); break;
      case "game_invite": onInvite(m.from); break;
      case "game_state": renderGame(m.state); break;
      case "game_round_result": /* reflected via system + next state */ break;
      case "game_over": onGameOver(m); break;
      case "fuse_invite": onFuseInvite(m); break;
      case "fuse_state": lastFusion = m.fusion || { status: "off" }; renderFuse(); break;
      case "fuse_declined": onFuseDeclined(m); break;
    }
  }

  // ---------- chat ----------
  function addMessage(msg) {
    if (!msg) return;
    // Only dedup when there is a real id; a missing id must not poison the Set.
    if (msg.id != null) {
      if (seen.has(msg.id)) return;
      seen.add(msg.id);
    }
    const el = document.createElement("div");
    const mine = msg.participantId === pid;
    const sys = msg.kind === "system";
    el.className = "msg " + (msg.kind || "human") + (mine ? " mine" : "");
    const head = document.createElement("div");
    head.className = "head";
    head.textContent = msg.displayName + (msg.kind === "ai" ? " · AI" : "") + "  " + fmtTime(msg.ts);
    const body = document.createElement("div");
    body.className = "body";
    body.textContent = msg.text;
    if (!sys) el.appendChild(head);
    el.appendChild(body);
    logEl.appendChild(el);
  }
  function addSystem(text) {
    const el = document.createElement("div");
    el.className = "sys";
    el.textContent = text;
    logEl.appendChild(el);
  }
  function fmtTime(ts) { try { return new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }); } catch (e) { return ""; } }
  function scrollDown() { logEl.scrollTop = logEl.scrollHeight; }

  // ---------- roster + control switches ----------
  function renderControls() {
    rosterEl.innerHTML = "";
    lastRoster.forEach((p) => {
      const c = document.createElement("span");
      c.className = "chip " + (p.kind || "human");
      c.textContent = p.displayName;
      rosterEl.appendChild(c);
    });

    controlsEl.innerHTML = "";
    const me = cfg && cfg.displayName ? cfg.displayName : "";
    const humans = lastRoster.filter((p) => p.kind === "human").map((p) => p.displayName);
    const names = [...new Set(humans.concat(me ? [me] : []))];
    const label = document.createElement("span");
    label.className = "ctl-label";
    label.textContent = "repo write:";
    controlsEl.appendChild(label);
    if (!names.length) {
      const none = document.createElement("span");
      none.className = "ctl-none";
      none.textContent = "—";
      controlsEl.appendChild(none);
      return;
    }
    names.forEach((name) => {
      const held = lastControl && lastControl.holder === name;
      const isMe = name === me;
      const sw = document.createElement("button");
      sw.className = "switch" + (held ? " on" : "") + (isMe ? " me" : "");
      sw.textContent = (held ? "● " : "○ ") + name + (isMe ? " (you)" : "");
      sw.disabled = !isMe;
      sw.title = isMe
        ? held ? "you hold repo write-control — click to release"
               : "click to take repo write-control"
        : held ? name + " holds repo write-control"
               : name;
      if (isMe) sw.onclick = () => send({ type: "control", action: held ? "release" : "take", name: me });
      controlsEl.appendChild(sw);
    });
  }
  function flashControl() {
    controlsEl.classList.remove("flash");
    void controlsEl.offsetWidth;
    controlsEl.classList.add("flash");
  }

  // ---------- who's running what (models in the room) ----------
  // A short label for what a node offers: its lead model + whether it is the
  // cloud or a local model.
  function modelChipText(cap) {
    if (!cap) return "";
    const cloud = cap.cloud && cap.cloud.label;
    const local = cap.best && cap.best.label;
    if (cloud && (!cap.best || cap.cloud.score >= cap.best.score)) return cloud + " · cloud";
    if (local) return local + " · local";
    if (cloud) return cloud + " · cloud";
    return cap.leadLabel || "";
  }
  function renderModels() {
    if (!modelsEl) return;
    const withModel = (lastRoster || []).filter((p) => p.cap && (p.cap.cloud || p.cap.best || p.cap.ai));
    if (!withModel.length) { modelsEl.classList.add("hidden"); modelsEl.innerHTML = ""; return; }
    modelsEl.classList.remove("hidden");
    modelsEl.innerHTML = "";
    const head = document.createElement("div");
    head.className = "models-head";
    head.textContent = "models in the room";
    modelsEl.appendChild(head);
    const me = cfg && cfg.displayName;
    const leadName = lastFusion && lastFusion.status === "active" ? lastFusion.lead : null;
    withModel.forEach((p) => {
      const row = document.createElement("div");
      row.className = "model-row";
      const who = document.createElement("span");
      who.className = "model-who";
      who.textContent = p.displayName + (p.displayName === me ? " (you)" : "");
      const what = document.createElement("span");
      what.className = "model-what";
      const ai = p.cap.ai ? " · " + p.cap.ai : "";
      what.textContent = modelChipText(p.cap) + ai + (leadName && leadName === p.displayName ? "  ⚡ lead" : "");
      row.appendChild(who); row.appendChild(what);
      modelsEl.appendChild(row);
    });
  }

  // ---------- local model picker (which local model this machine offers) ----------
  function fillModelPicker() {
    if (!localSelectEl) return;
    localSelectEl.innerHTML = "";
    const auto = document.createElement("option");
    auto.value = ""; auto.textContent = "Auto — best installed";
    localSelectEl.appendChild(auto);
    (myRegistry || []).forEach((e) => {
      const o = document.createElement("option");
      o.value = e.ollama;
      o.textContent = e.ollama + (e.sizeGB ? " (" + e.sizeGB + "GB)" : "");
      localSelectEl.appendChild(o);
    });
    // Preselect the saved choice; if it is no longer installed, show Auto.
    localSelectEl.value = selectedLocal || "";
    if (localSelectEl.value !== (selectedLocal || "")) localSelectEl.value = "";
    if (localHintEl) {
      localHintEl.textContent = (myRegistry && myRegistry.length)
        ? "Which installed model this machine offers when you Fuse. Auto uses the most capable one."
        : "Allow the hardware check (⚡ Fuse) to detect your installed Ollama models, then pick which one this machine offers.";
    }
  }

  // ---------- Fuse Inference ----------
  // One-time permission prompt to read this machine's hardware. Hidden once the
  // user has allowed or denied it.
  function renderHwPrompt() {
    if (!hwPromptEl) return;
    if (hwPermission === "allowed" || hwPermission === "denied") { hwPromptEl.classList.add("hidden"); return; }
    hwPromptEl.classList.remove("hidden");
    hwPromptEl.innerHTML = "";
    const t = document.createElement("div");
    t.className = "hw-text";
    t.textContent = "Enable ⚡ Fuse: allow a one-time check of this machine's hardware (CPU/GPU/RAM) so it can pick the best local model. Nothing leaves your machine until you actually Fuse.";
    const row = document.createElement("div");
    row.className = "hw-actions";
    const yes = document.createElement("button"); yes.textContent = "Allow"; yes.className = "g-accept";
    yes.onclick = () => vscode.postMessage({ type: "allowHardwareScan" });
    const no = document.createElement("button"); no.textContent = "Not now";
    no.onclick = () => vscode.postMessage({ type: "denyHardwareScan" });
    row.appendChild(yes); row.appendChild(no);
    hwPromptEl.appendChild(t); hwPromptEl.appendChild(row);
  }

  function renderFuse() {
    const active = lastFusion && lastFusion.status === "active";
    const pending = lastFusion && lastFusion.status === "pending";
    if (fuseBtn) {
      fuseBtn.classList.toggle("fused", !!active);
      fuseBtn.textContent = active ? "⚡ Unfuse" : "⚡ Fuse";
      fuseBtn.title = active
        ? "End the fused session — back to independent AIs"
        : "Fuse Inference — combine both devs' AIs into one";
    }
    if (!fuseBannerEl) return;
    if (!active && !pending) { fuseBannerEl.classList.add("hidden"); return; }
    fuseBannerEl.classList.remove("hidden");
    if (active) {
      const members = Object.keys(lastFusion.members || {}).join(" + ");
      const lead = lastFusion.lead
        ? `${lastFusion.lead}${lastFusion.leadLabel ? " · " + lastFusion.leadLabel : ""}`
        : "strongest model";
      fuseBannerEl.textContent = `⚡ Fused: ${members} — one AI, lead: ${lead}`;
    } else {
      fuseBannerEl.textContent = `⚡ Fuse pending — waiting for ${otherPendingName()} to accept…`;
    }
  }
  function otherPendingName() {
    const names = Object.keys((lastFusion && lastFusion.members) || {});
    const me = cfg && cfg.displayName;
    return names.filter((n) => n !== me).join(", ") || "your collaborator";
  }

  function onFuseClick() {
    if (!cfg || !cfg.displayName) { setStatus("set your name in Settings first", "warn"); return; }
    if (lastFusion && lastFusion.status === "active") { send({ type: "fuse_end" }); return; }
    if (hwPermission !== "allowed" || !myManifest) {
      // Need the hardware scan before this node can advertise a model to fuse.
      if (hwPermission === "denied") vscode.postMessage({ type: "allowHardwareScan" });
      else renderHwPrompt();
      setStatus("enable Fuse: allow the one-time hardware check above", "warn");
      return;
    }
    send({ type: "fuse_request", manifest: myManifest });
  }

  function onFuseInvite(m) {
    // The initiator's own panel does not pop the modal.
    if (cfg && m.from === cfg.displayName) return;
    const label = m.manifest && m.manifest.leadLabel ? ` (their lead model: ${m.manifest.leadLabel})` : "";
    fuseModalTextEl.textContent =
      `${m.from} wants to Fuse Inference!${label}\n\n` +
      "You'll act as one AI across both machines, offloading work to each other. " +
      "Chat and repo stay fully readable to the AI; repo write-control is unchanged.";
    fuseModalEl.classList.remove("hidden");
  }
  function hideFuseModal() { fuseModalEl.classList.add("hidden"); }
  function onFuseDeclined(m) {
    hideFuseModal();
    setStatus(`${m.by || "your collaborator"} declined to fuse`, "warn");
    renderFuse();
  }

  // ---------- composer ----------
  const inp = $("input");
  function doSend() {
    const text = inp.value.trim();
    if (!text) return;
    send({ type: "say", text });
    inp.value = "";
    autosize();
  }
  function autosize() {
    inp.style.height = "auto";
    const cap = document.body.classList.contains("composer-big") ? Math.round(window.innerHeight * 0.5) : 160;
    inp.style.height = Math.min(inp.scrollHeight, cap) + "px";
  }
  $("send").addEventListener("click", doSend);
  inp.addEventListener("input", autosize);
  inp.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); doSend(); }
  });
  $("expand").addEventListener("click", () => {
    document.body.classList.toggle("composer-big");
    autosize();
    inp.focus();
  });

  // ---------- Tron ----------
  $("tronBtn").addEventListener("click", () => {
    if (gameState) return; // a match is running
    send({ type: "game_challenge" });
  });

  // ---------- Fuse ----------
  if (fuseBtn) fuseBtn.addEventListener("click", onFuseClick);
  $("fuseYes").addEventListener("click", () => {
    send({ type: "fuse_accept", manifest: myManifest || null });
    hideFuseModal();
  });
  $("fuseNo").addEventListener("click", () => { send({ type: "fuse_decline" }); hideFuseModal(); });

  // Invite: build the one-command joiner for a teammate — pick their OS
  // (Linux/macOS = curl|bash, Windows = PowerShell), show + copy it.
  //
  // The room id and key are user-chosen free text (a key can hold $ ; spaces
  // quotes % &), so every value is quoted for its target shell — otherwise a
  // key with a $ or a space silently corrupts auth (the teammate installs fine
  // but connects with the wrong key and just gets a 401). POSIX single-quoting
  // for bash; PowerShell single-quoting for the Windows form, which is built as
  // a SINGLE-parse statement pasted into a PowerShell window (no nested
  // -Command "..." that would re-expand $ a second time).
  let inviteOs = state.inviteOs === "win" ? "win" : "linux";
  function shq(s) { return "'" + String(s == null ? "" : s).replace(/'/g, "'\\''") + "'"; }
  function psq(s) { return "'" + String(s == null ? "" : s).replace(/'/g, "''") + "'"; }
  function inviteCommand(os) {
    const url = (cfg.roomUrl || "").replace(/\/+$/, "");
    const room = cfg.roomId || "main";
    if (os === "win") {
      return "$s = irm " + psq(url + "/join.ps1") + "; & ([scriptblock]::Create($s)) -Room " +
        psq(room) + (cfg.roomKey ? " -Key " + psq(cfg.roomKey) : "");
    }
    return "curl -fsSL " + shq(url + "/join") + " | bash -s -- --room " + shq(room) +
      (cfg.roomKey ? " --key " + shq(cfg.roomKey) : "");
  }
  function showInvite(os) {
    inviteOs = os;
    state.inviteOs = os;
    vscode.setState(state);
    const hint = $("inviteHint"), cmdEl = $("inviteCmd");
    $("inviteOsLinux").classList.toggle("active", os !== "win");
    $("inviteOsWin").classList.toggle("active", os === "win");
    hint.textContent = os === "win"
      ? "Paste this into a Windows PowerShell window. It installs the extension, sets up their Claude, and connects them:"
      : "Send this one command to your teammate (Linux/macOS). It installs the extension, sets up their Claude, and connects them:";
    const cmd = inviteCommand(os);
    cmdEl.style.display = "";
    cmdEl.value = cmd;
    cmdEl.focus();
    cmdEl.select();
    vscode.postMessage({ type: "copyInvite", text: cmd });
  }
  $("inviteBtn").addEventListener("click", () => {
    if (!cfg) return;
    const url = (cfg.roomUrl || "").replace(/\/+$/, "");
    const box = $("invite"), hint = $("inviteHint"), cmdEl = $("inviteCmd"), osRow = $("inviteOs");
    box.classList.remove("hidden");
    if (!url || /localhost|127\.0\.0\.1|0\.0\.0\.0/.test(url)) {
      hint.textContent = "Deploy the room first — a localhost URL can't be reached by a teammate. In the room/ folder run:  npx wrangler deploy";
      cmdEl.style.display = "none";
      osRow.style.display = "none";
      return;
    }
    osRow.style.display = "";
    showInvite(inviteOs);
  });
  $("inviteOsLinux").addEventListener("click", () => { if (cfg) showInvite("linux"); });
  $("inviteOsWin").addEventListener("click", () => { if (cfg) showInvite("win"); });
  $("inviteClose").addEventListener("click", () => { $("invite").classList.add("hidden"); });

  // Local model picker — the dev chooses which installed model this machine offers.
  if (localSelectEl) localSelectEl.addEventListener("change", () => {
    selectedLocal = localSelectEl.value || "";
    vscode.postMessage({ type: "selectLocalModel", model: selectedLocal });
  });

  // Collapse the header chrome (roster, models, banners, invite) to give the
  // chat log more room; the choice persists across reloads.
  if (state.headerCollapsed) document.body.classList.add("chrome-collapsed");
  function syncHeaderToggle() {
    const collapsed = document.body.classList.contains("chrome-collapsed");
    const b = $("headerToggle");
    if (b) {
      b.textContent = collapsed ? "▼" : "▲";
      b.title = collapsed ? "Show the panel header" : "Collapse the header to make more room for chat";
    }
  }
  $("headerToggle").addEventListener("click", () => {
    const collapsed = document.body.classList.toggle("chrome-collapsed");
    state.headerCollapsed = collapsed;
    vscode.setState(state);
    syncHeaderToggle();
  });
  syncHeaderToggle();
  function amIPlayer() {
    if (!gameState || !cfg) return false;
    return gameState.challenger === cfg.displayName || gameState.accepter === cfg.displayName;
  }
  function onInvite(from) {
    renderGame({ status: "pending", challenger: from, accepter: null, w: 48, h: 30, round: 0, scores: {}, players: [] });
  }
  function renderGame(s) {
    gameState = s;
    gameEl.classList.remove("hidden");
    drawBoard(s);
    if (s.status === "pending") {
      // Invite UI — also rebuilt from a history replay after a reconnect, so a
      // dropped socket mid-invite never strands the players.
      const me = cfg && cfg.displayName;
      gameInfoEl.textContent = "Tron tiebreaker — best of 3";
      gameButtonsEl.innerHTML = "";
      if (s.challenger === me) {
        const w = document.createElement("span"); w.className = "g-wait"; w.textContent = "waiting for an opponent to Accept…";
        gameButtonsEl.appendChild(w);
        gameButtonsEl.appendChild(btn("Cancel", () => send({ type: "game_decline" })));
      } else {
        const t = document.createElement("span"); t.className = "g-wait"; t.textContent = s.challenger + " challenges you:";
        gameButtonsEl.appendChild(t);
        gameButtonsEl.appendChild(btn("Accept ⚔", () => send({ type: "game_accept" }), "g-accept"));
        gameButtonsEl.appendChild(btn("Decline", () => send({ type: "game_decline" })));
      }
      return;
    }
    const score = s.scores || {};
    const a = s.challenger, b = s.accepter;
    const scoreStr = a && b ? `${a} ${score[a] || 0} — ${score[b] || 0} ${b}` : "";
    const statusLabel =
      s.status === "ready" ? "get ready…" :
      s.status === "playing" ? "GO" :
      s.status === "between" ? "next round…" : s.status;
    gameInfoEl.textContent = `Round ${s.round} · best of ${s.winScore * 2 - 1} · ${scoreStr} · ${statusLabel}`;
    gameButtonsEl.innerHTML = "";
    if (amIPlayer()) {
      gameButtonsEl.appendChild(document.createTextNode("arrows/WASD · double-tap heading = ⚡boost  "));
      gameButtonsEl.appendChild(btn("Quit", () => send({ type: "game_quit" })));
    } else {
      const sp = document.createElement("span"); sp.className = "g-wait"; sp.textContent = "spectating";
      gameButtonsEl.appendChild(sp);
    }
  }
  function onGameOver(m) {
    // Use the last live board only if it actually has cycles on it; a pending
    // stub (declined before play) would otherwise paint a blank grid.
    const board = gameState && gameState.players && gameState.players.length ? gameState : { w: 48, h: 30, players: [] };
    drawBoard(board);
    const winner = m.winner;
    gameInfoEl.textContent = winner ? `🏁 ${winner} wins the tiebreaker` : `Tron ended — ${m.reason || "no winner"}`;
    gameButtonsEl.innerHTML = "";
    gameButtonsEl.appendChild(btn("Close", hideGame, "g-accept"));
    gameState = null;
  }
  function hideGame() {
    gameEl.classList.add("hidden");
    gameState = null;
  }
  function btn(label, fn, cls) {
    const b = document.createElement("button");
    b.className = "g-btn " + (cls || "");
    b.textContent = label;
    b.onclick = fn;
    return b;
  }
  function drawBoard(s) {
    const SCALE = 10;
    const w = (s.w || 48), h = (s.h || 30);
    canvas.width = w * SCALE; canvas.height = h * SCALE;
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#0a0e14";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    // faint grid
    ctx.strokeStyle = "rgba(255,255,255,0.04)";
    ctx.lineWidth = 1;
    for (let x = 0; x <= w; x++) { ctx.beginPath(); ctx.moveTo(x * SCALE, 0); ctx.lineTo(x * SCALE, h * SCALE); ctx.stroke(); }
    for (let y = 0; y <= h; y++) { ctx.beginPath(); ctx.moveTo(0, y * SCALE); ctx.lineTo(w * SCALE, y * SCALE); ctx.stroke(); }
    (s.players || []).forEach((p) => {
      ctx.fillStyle = p.color;
      ctx.globalAlpha = p.alive ? 0.55 : 0.25;
      (p.trail || []).forEach(([tx, ty]) => ctx.fillRect(tx * SCALE, ty * SCALE, SCALE, SCALE));
      ctx.globalAlpha = 1;
      if (p.boostActive && p.alive) {
        // boosting halo around the head
        ctx.globalAlpha = 0.4;
        ctx.fillStyle = p.color;
        ctx.fillRect(p.x * SCALE - 3, p.y * SCALE - 3, SCALE + 6, SCALE + 6);
        ctx.globalAlpha = 1;
      }
      ctx.fillStyle = p.alive ? "#ffffff" : p.color;
      ctx.fillRect(p.x * SCALE + 1, p.y * SCALE + 1, SCALE - 2, SCALE - 2);
      ctx.fillStyle = p.color;
      ctx.fillRect(p.x * SCALE + 2, p.y * SCALE + 2, SCALE - 4, SCALE - 4);
    });
    // boost reserve meters: player 0 top-left, player 1 top-right
    (s.players || []).forEach((p, i) => {
      const max = p.boostMax || 4000;
      const frac = Math.max(0, Math.min(1, (p.boostMs != null ? p.boostMs : max) / max));
      const halfW = canvas.width / 2 - 6;
      const bx = i === 0 ? 3 : canvas.width / 2 + 3;
      ctx.globalAlpha = 0.22; ctx.fillStyle = p.color; ctx.fillRect(bx, 3, halfW, 4);
      ctx.globalAlpha = p.boostActive ? 1 : 0.7; ctx.fillRect(bx, 3, halfW * frac, 4);
      ctx.globalAlpha = 1;
    });
  }
  const KEYMAP = {
    ArrowUp: "up", ArrowDown: "down", ArrowLeft: "left", ArrowRight: "right",
    w: "up", s: "down", a: "left", d: "right", W: "up", S: "down", A: "left", D: "right",
  };
  let lastTapDir = null, lastTapTime = 0;
  window.addEventListener("keydown", (e) => {
    if (!gameState || !amIPlayer()) return;
    if (gameState.status !== "playing" && gameState.status !== "ready") return;
    const dir = KEYMAP[e.key];
    if (!dir) return;
    e.preventDefault();
    if (e.repeat) return; // ignore auto-repeat from a held key
    send({ type: "game_input", dir });
    const now = Date.now();
    if (dir === lastTapDir && now - lastTapTime < 350) {
      // quick double-tap of your heading toggles the 4s boost reserve
      send({ type: "game_boost", dir });
      lastTapDir = null;
      lastTapTime = 0;
    } else {
      lastTapDir = dir;
      lastTapTime = now;
    }
  });

  // ---------- config ----------
  function fillForm(c) {
    $("roomUrl").value = c.roomUrl || "";
    $("roomId").value = c.roomId || "";
    $("roomKey").value = c.roomKey || "";
    $("displayName").value = c.displayName || "";
    $("aiName").value = c.aiName || "";
    $("cloudModel").value = c.cloudModel || "";
  }
  $("save").addEventListener("click", () => {
    vscode.postMessage({
      type: "saveConfig",
      config: {
        roomUrl: $("roomUrl").value.trim() || "http://localhost:8787",
        roomId: $("roomId").value.trim() || "main",
        roomKey: $("roomKey").value,
        displayName: $("displayName").value.trim(),
        aiName: $("aiName").value.trim(),
        cloudModel: $("cloudModel").value.trim(),
      },
    });
  });
  window.addEventListener("message", (ev) => {
    const m = ev.data;
    if (m.type === "config") {
      const changed = !cfg || JSON.stringify(cfg) !== JSON.stringify(m.config);
      cfg = m.config;
      fillForm(cfg);
      if (!cfg.displayName) $("cfg").open = true;
      renderControls();
      renderFuse();
      if (changed) connect();
    } else if (m.type === "reconnect") {
      connect();
    } else if (m.type === "capability") {
      myManifest = m.manifest || null;
      myRecommended = m.recommended || null;
      myHardware = m.hardware || null;
      if (m.registry !== undefined) myRegistry = m.registry || [];
      if (m.selectedLocal !== undefined) selectedLocal = m.selectedLocal || "";
      fillModelPicker();
      renderFuse();
      renderModels();
      // Re-advertise to the room so peers see the updated / newly-picked model.
      sendCapability();
    } else if (m.type === "hardwarePermission") {
      hwPermission = m.state || "ask";
      renderHwPrompt();
      renderFuse();
    } else if (m.type === "hardwareChanged") {
      setStatus("hardware change detected — model list refreshed", "warn");
    } else if (m.type === "hardwareError") {
      setStatus("hardware scan failed: " + (m.message || "unknown"), "warn");
    }
  });

  vscode.postMessage({ type: "ready" });
})();
