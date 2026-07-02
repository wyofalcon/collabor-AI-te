// End-to-end Fuse Inference handshake test against a live local room.
// Drives the WS protocol exactly as the webview does: request -> invite ->
// accept -> active + lead election, then verifies GET /fusion and the
// disconnect-ends-fusion + decline paths. Fresh room id per run.

const BASE = process.env.ROOM_URL || "http://localhost:8787";
const WSB = BASE.replace(/^http/, "ws");
const ROOM = "fusetest-" + Date.now();
let failures = 0;
function check(name, cond) {
  console.log((cond ? "  PASS " : "  FAIL ") + name);
  if (!cond) failures++;
}

function connect(name) {
  const url = `${WSB}/${ROOM}/ws?key=&pid=${encodeURIComponent(name)}&name=${encodeURIComponent(name)}&kind=human`;
  const ws = new WebSocket(url);
  ws._q = [];
  ws._waiters = [];
  ws.addEventListener("message", (ev) => {
    const m = JSON.parse(ev.data);
    // Deliver to a matching waiter WITHOUT also leaving a stale copy in the queue;
    // only queue messages nobody is waiting on yet.
    const idx = ws._waiters.findIndex((w) => w.type === m.type);
    if (idx >= 0) { const w = ws._waiters.splice(idx, 1)[0]; w.resolve(m); }
    else ws._q.push(m);
  });
  return new Promise((res, rej) => {
    ws.addEventListener("open", () => res(ws));
    ws.addEventListener("error", rej);
  });
}
function waitFor(ws, type, ms = 4000) {
  const i = ws._q.findIndex((m) => m.type === type);
  if (i >= 0) return Promise.resolve(ws._q.splice(i, 1)[0]);
  return new Promise((resolve, reject) => {
    const w = { type, resolve };
    ws._waiters.push(w);
    setTimeout(() => { const j = ws._waiters.indexOf(w); if (j >= 0) { ws._waiters.splice(j, 1); reject(new Error("timeout waiting for " + type)); } }, ms);
  });
}
// Wait for a fuse_state whose fusion.status matches, draining earlier states.
async function waitForFusion(ws, status, ms = 6000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const m = await waitFor(ws, "fuse_state", Math.max(250, deadline - Date.now()));
    if (m.fusion && m.fusion.status === status) return m;
  }
  throw new Error("timeout waiting for fusion status " + status);
}
const send = (ws, o) => ws.send(JSON.stringify(o));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const adaManifest = { ai: "Ada's Claude", cloud: { model: "claude-opus-4-8", label: "Claude Opus 4.8", score: 200 }, best: { id: "x", label: "qwen2.5 14B q4_K_M", score: 70 }, leadScore: 200, leadLabel: "Claude Opus 4.8", tier: "mid", budgetGB: 15.9, localCount: 3 };
const bobManifest = { ai: "Bob's Claude", cloud: null, best: { id: "y", label: "qwen2.5 14B q4_K_M", score: 70 }, leadScore: 70, leadLabel: "qwen2.5 14B q4_K_M", tier: "mid", budgetGB: 15.9, localCount: 2 };

async function main() {
  const ada = await connect("Ada");
  await waitFor(ada, "history");
  const bob = await connect("Bob");
  await waitFor(bob, "history");
  console.log("two clients connected to room:", ROOM);

  // 1) Ada initiates. Bob gets the invite; Ada sees pending.
  send(ada, { type: "fuse_request", manifest: adaManifest });
  const invite = await waitFor(bob, "fuse_invite");
  check("Bob receives fuse_invite from Ada", invite.from === "Ada");
  check("invite carries Ada's manifest (leadLabel)", invite.manifest && invite.manifest.leadLabel === "Claude Opus 4.8");
  const pend = await waitForFusion(ada, "pending");
  check("Ada sees fusion pending, initiator Ada", pend.fusion.initiator === "Ada");

  // 2) Bob accepts -> both see active, lead elected to Ada (cloud 200 > local 70).
  send(bob, { type: "fuse_accept", manifest: bobManifest });
  const activeAda = await waitForFusion(ada, "active");
  const activeBob = await waitForFusion(bob, "active");
  check("Ada sees fusion active", activeAda.fusion.status === "active");
  check("Bob sees fusion active", activeBob.fusion.status === "active");
  check("lead elected to Ada (higher leadScore)", activeAda.fusion.lead === "Ada");
  check("lead label is Ada's cloud model", activeAda.fusion.leadLabel === "Claude Opus 4.8");
  check("both nodes are members", Object.keys(activeAda.fusion.members).sort().join(",") === "Ada,Bob");

  // 3) HTTP read (the MCP server's Phase-4 view) matches.
  const fusion = await (await fetch(`${BASE}/${ROOM}/fusion`)).json();
  check("GET /fusion reports active", fusion.fusion && fusion.fusion.status === "active");
  check("GET /fusion lead = Ada", fusion.fusion && fusion.fusion.lead === "Ada");
  check("GET /fusion exposes both capabilities", fusion.capabilities && fusion.capabilities.Ada && fusion.capabilities.Bob);

  // 4) A fused node dropping ends the session.
  bob.close();
  const ended = await waitForFusion(ada, "off");
  check("fusion ends when Bob disconnects", ended.fusion.status === "off");

  // 5) Decline path: Ada re-requests, Cara declines.
  const cara = await connect("Cara");
  await waitFor(cara, "history");
  send(ada, { type: "fuse_request", manifest: adaManifest });
  await waitFor(cara, "fuse_invite");
  send(cara, { type: "fuse_decline" });
  const declined = await waitFor(ada, "fuse_declined");
  check("Ada is told Cara declined", declined.by === "Cara");
  const offState = await waitForFusion(ada, "off");
  check("fusion returns to off after decline", offState.fusion.status === "off");

  ada.close(); cara.close();
  await sleep(200);
  console.log(failures ? `\nFUSE SMOKE: ${failures} FAILURE(S)` : "\nFUSE SMOKE: ALL PASS");
  process.exit(failures ? 1 : 0);
}
main().catch((e) => { console.error("fuse smoke error:", e.message); process.exit(2); });
