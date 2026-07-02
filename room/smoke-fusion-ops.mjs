// Phase-4 orchestration test: after a Fuse handshake makes a session active,
// drive POST /fusion exactly as the MCP server does (plan / review / claim /
// result / note) and verify the declarative board + the allowlist + role gates.

const BASE = process.env.ROOM_URL || "http://localhost:8787";
const WSB = BASE.replace(/^http/, "ws");
const ROOM = "fuseops-" + Date.now();
let failures = 0;
const check = (n, c) => { console.log((c ? "  PASS " : "  FAIL ") + n); if (!c) failures++; };

function connect(name) {
  const ws = new WebSocket(`${WSB}/${ROOM}/ws?key=&pid=${name}&name=${name}&kind=human`);
  ws._q = []; ws._w = [];
  ws.addEventListener("message", (ev) => {
    const m = JSON.parse(ev.data);
    const i = ws._w.findIndex((w) => w.type === m.type);
    if (i >= 0) ws._w.splice(i, 1)[0].resolve(m); else ws._q.push(m);
  });
  return new Promise((res, rej) => { ws.addEventListener("open", () => res(ws)); ws.addEventListener("error", rej); });
}
function waitFor(ws, type, ms = 4000) {
  const i = ws._q.findIndex((m) => m.type === type);
  if (i >= 0) return Promise.resolve(ws._q.splice(i, 1)[0]);
  return new Promise((resolve, reject) => { const w = { type, resolve }; ws._w.push(w); setTimeout(() => { const j = ws._w.indexOf(w); if (j >= 0) { ws._w.splice(j, 1); reject(new Error("timeout " + type)); } }, ms); });
}
async function waitForFusion(ws, status, ms = 6000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { const m = await waitFor(ws, "fuse_state", Math.max(250, end - Date.now())); if (m.fusion && m.fusion.status === status) return m; }
  throw new Error("timeout fusion " + status);
}
const send = (ws, o) => ws.send(JSON.stringify(o));
async function post(room, action, body) {
  const r = await fetch(`${BASE}/${room}/fusion`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action, ...body }) });
  return { status: r.status, body: await r.json() };
}
const ada = { leadScore: 200, leadLabel: "Claude Opus 4.8", cloud: { model: "claude-opus-4-8", label: "Claude Opus 4.8", score: 200 } };
const bob = { leadScore: 70, leadLabel: "qwen2.5 14B q4_K_M", best: { label: "qwen2.5 14B q4_K_M", score: 70 } };

async function main() {
  // No active session yet -> actions rejected.
  const cold = await post("cold-" + Date.now(), "plan", { name: "Ada", steps: [] });
  check("action on non-active session -> 409", cold.status === 409);

  // Establish an active fusion: Ada (lead) + Bob (worker).
  const a = await connect("Ada"); await waitFor(a, "history");
  const b = await connect("Bob"); await waitFor(b, "history");
  send(a, { type: "fuse_request", manifest: ada });
  await waitFor(b, "fuse_invite");
  await waitForFusion(a, "pending");
  send(b, { type: "fuse_accept", manifest: bob });
  const active = await waitForFusion(a, "active");
  check("session active, lead = Ada", active.fusion.lead === "Ada");

  // Only the lead may post a plan; a worker is refused.
  const bobPlan = await post(ROOM, "plan", { name: "Bob", steps: [{ title: "x" }] });
  check("worker cannot post plan -> 403", bobPlan.status === 403);

  // Lead posts a plan; an unknown step kind is coerced to the allowlist default.
  const plan = await post(ROOM, "plan", { name: "Ada", summary: "split the refactor", steps: [
    { title: "map the auth flow", kind: "analyze", assignee: "Bob" },
    { title: "apply the rename", kind: "apply_diff", assignee: "Ada" },
    { title: "sneaky", kind: "rm -rf /", detail: "should be coerced" },
  ] });
  check("lead posts plan -> 200", plan.status === 200);
  check("plan has 3 steps", plan.body.plan.steps.length === 3);
  check("unknown step kind coerced to 'analyze' (allowlist)", plan.body.plan.steps[2].kind === "analyze");
  check("assignee validated to a real member", plan.body.plan.steps[0].assignee === "Bob");

  // The lead cannot review its own plan; the peer can.
  const adaReview = await post(ROOM, "review", { name: "Ada", verdict: "approved" });
  check("lead cannot review its own plan -> 403", adaReview.status === 403);
  const bobReview = await post(ROOM, "review", { name: "Bob", verdict: "approved", notes: "lgtm" });
  check("peer review recorded", bobReview.status === 200 && bobReview.body.review.verdict === "approved");

  // A non-member cannot act.
  const zoe = await post(ROOM, "claim", { name: "Zoe", stepId: 1 });
  check("non-member cannot claim -> 403", zoe.status === 403);

  // Worker claims + completes a sub-task.
  const claim = await post(ROOM, "claim", { name: "Bob", stepId: 1 });
  check("worker claims step 1", claim.status === 200 && claim.body.step.status === "claimed" && claim.body.step.assignee === "Bob");
  const result = await post(ROOM, "result", { name: "Bob", stepId: 1, status: "done", result: "auth flow mapped: 3 entry points" });
  check("worker submits result done", result.status === 200 && result.body.step.status === "done");

  // Another member cannot finish someone else's claimed step.
  const steal = await post(ROOM, "result", { name: "Ada", stepId: 1, status: "failed" });
  check("cannot submit another's step -> 403", steal.status === 403);

  // Shared scratchpad.
  await post(ROOM, "note", { name: "Bob", text: "pushing the diff for step 2 next" });
  const note2 = await post(ROOM, "note", { name: "Ada", text: "integrating step 1" });
  check("note posted", note2.status === 200 && note2.body.note.id === 2);

  // Final GET reflects everything.
  const g = await (await fetch(`${BASE}/${ROOM}/fusion`)).json();
  check("GET shows plan + review + step done + 2 notes",
    g.fusion.plan.steps[0].status === "done" &&
    g.fusion.plan.review.verdict === "approved" &&
    (g.fusion.notes || []).length === 2);

  a.close(); b.close();
  await new Promise((r) => setTimeout(r, 150));
  console.log(failures ? `\nFUSION OPS: ${failures} FAILURE(S)` : "\nFUSION OPS: ALL PASS");
  process.exit(failures ? 1 : 0);
}
main().catch((e) => { console.error("fusion-ops error:", e.message); process.exit(2); });
