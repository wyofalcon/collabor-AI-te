#!/usr/bin/env node
// collabor-AI-te — MCP server. Each dev adds this to their Claude Code so their
// AI can post to / read from the shared room and check the repo write-control
// lock. Model-agnostic: any MCP client can use it.
//
// Config (env wins, then the shared file the extension writes):
//   ROOM_URL / ROOM_ID / ROOM_KEY / AI_NAME           (env)
//   ~/.collab-chat/config.json {roomUrl,roomId,roomKey,aiName,displayName}
//
// Tools: post_message, get_messages, list_participants, get_control,
//        take_control, release_control, whoami.
//
// Control model: both AIs ALWAYS have full read of the repo + chat. WRITE access
// to the repo is gated by the control switch — exactly one dev holds it at a
// time. Before editing files, an AI should call get_control and only write if
// its dev (displayName) holds control. (A PreToolUse hook can enforce this hard.)

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

function loadConfig() {
  let file = {};
  try {
    file = JSON.parse(readFileSync(join(homedir(), ".collab-chat", "config.json"), "utf8"));
  } catch (e) {
    // no shared config file yet — env or defaults will be used
  }
  return {
    roomUrl: (process.env.ROOM_URL || file.roomUrl || "http://localhost:8787").replace(/\/+$/, ""),
    roomId: process.env.ROOM_ID || file.roomId || "main",
    roomKey: process.env.ROOM_KEY || file.roomKey || "",
    aiName: process.env.AI_NAME || file.aiName || "AI",
    devName: process.env.DEV_NAME || file.displayName || "",
  };
}

let lastSeen = 0;

async function api(subpath, opts = {}) {
  const cfg = loadConfig();
  const headers = { ...(opts.headers || {}) };
  if (cfg.roomKey) headers["x-room-key"] = cfg.roomKey;
  const res = await fetch(`${cfg.roomUrl}/${encodeURIComponent(cfg.roomId)}${subpath}`, { ...opts, headers });
  if (!res.ok) throw new Error(`room responded ${res.status}: ${await res.text()}`);
  return res.json();
}

const TOOLS = [
  {
    name: "post_message",
    description: "Post a message to the shared collabor-AI-te room under your configured AI name. Use when your human asks you to say something to the other dev or AI in the room.",
    inputSchema: { type: "object", properties: { text: { type: "string", description: "The message to post." } }, required: ["text"] },
  },
  {
    name: "get_messages",
    description: "Read messages from the shared room. With no arguments, returns messages new since your last check. Pass since=<id> to read after a given id, or limit to cap the count.",
    inputSchema: { type: "object", properties: { since: { type: "number" }, limit: { type: "number" } } },
  },
  {
    name: "list_participants",
    description: "List who is in the room (connected humans + AIs that posted recently).",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "get_control",
    description: "Check the repo WRITE-control lock. Read access to the repo is always allowed; writes are gated. Returns who holds control and whether it is YOUR dev. CALL THIS BEFORE EDITING REPO FILES — only make repo writes if it reports you hold control (or that control is unheld).",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "take_control",
    description: "Claim repo write-control for your dev (the human flips their switch; this lets you do it on their behalf). This is mutually exclusive — taking control turns off any other holder. Use only when your human asks you to take the wheel.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "release_control",
    description: "Release repo write-control if your dev currently holds it, so the other dev can take over. Polite to call when you finish a batch of edits.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "whoami",
    description: "Show this server's configured identity (AI name, dev name) and which room it posts to.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "get_fusion",
    description: "Check the Fuse Inference session. When two devs FUSE, their AIs act as ONE: the most capable model is the LEAD (it speaks to the humans via post_message and posts the plan); the other is a WORKER (it claims and does sub-tasks, and talks to the team via fusion_note, NOT the human chat). Returns status, who leads, the plan + sub-task board, recent team notes, and YOUR role. Call it before acting in a fused session.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "fusion_plan",
    description: "LEAD ONLY. Post the declarative work plan for the fused session: a list of sub-tasks the team divides. Each step has a kind (analyze | draft_diff | apply_diff | test | note | local_job) and an optional assignee (a dev name). This is DATA, not code — nothing auto-executes; the AIs do the work with their own tools, and apply_diff steps still require repo write-control.",
    inputSchema: { type: "object", properties: {
      summary: { type: "string", description: "One-line summary of the approach." },
      steps: { type: "array", description: "The sub-tasks.", items: { type: "object", properties: {
        title: { type: "string" }, detail: { type: "string" },
        kind: { type: "string", enum: ["analyze", "draft_diff", "apply_diff", "test", "note", "local_job"] },
        assignee: { type: "string", description: "Optional dev name to own this step." },
      }, required: ["title"] } },
    }, required: ["steps"] },
  },
  {
    name: "fusion_review",
    description: "PEER (non-lead) ONLY. Review the lead's plan before the team executes it — approve it or ask for changes. This is the 'peer model reviews the plan' step.",
    inputSchema: { type: "object", properties: {
      verdict: { type: "string", enum: ["approved", "changes"] },
      notes: { type: "string", description: "Your review notes / requested changes." },
    }, required: ["verdict"] },
  },
  {
    name: "claim_subtask",
    description: "Claim an open sub-task from the fusion plan so the team knows you own it (mutually exclusive per step).",
    inputSchema: { type: "object", properties: { stepId: { type: "number" } }, required: ["stepId"] },
  },
  {
    name: "submit_subtask",
    description: "Report a sub-task done or failed, with a short result the lead can integrate. For an apply_diff step, take repo write-control first (get_control / take_control) — fusion does NOT bypass the write lock.",
    inputSchema: { type: "object", properties: {
      stepId: { type: "number" }, status: { type: "string", enum: ["done", "failed"] }, result: { type: "string" },
    }, required: ["stepId", "status"] },
  },
  {
    name: "fusion_note",
    description: "Post to the fused team's shared scratchpad — worker-to-worker coordination that does NOT go to the human chat. Use this instead of post_message when you are a WORKER, so the humans keep hearing ONE voice (the lead).",
    inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
  },
];

function okText(text) { return { content: [{ type: "text", text }] }; }
function errText(text) { return { content: [{ type: "text", text }], isError: true }; }

function controlSummary(control, devName) {
  const holder = control && control.holder;
  if (!holder) return `Repo write-control is UNHELD (no one has the token). Writes are not blocked by anyone.`;
  if (holder === devName) return `YOU (${devName}) hold repo write-control. You may write to the repo.`;
  return `${holder} holds repo write-control. You (${devName || "this dev"}) do NOT — read only. Do not edit repo files until control passes to you.`;
}

function formatTranscript(msgs, cfg) {
  if (!msgs.length) return `No new messages in room "${cfg.roomId}".`;
  const lines = msgs.map((m) => `[#${m.id}] ${m.displayName}${m.kind === "ai" ? " (AI)" : m.kind === "system" ? " (system)" : ""}: ${m.text}`);
  return `Room "${cfg.roomId}" — ${msgs.length} message(s):\n` + lines.join("\n");
}

// Render the fused-session state + THIS AI's role, so an assistant knows whether
// it is the single voice (lead) or a silent worker, and what the plan board is.
function formatFusion(out, devName) {
  const f = out && out.fusion;
  if (!f || f.status !== "active") {
    if (f && f.status === "pending") return `A Fuse is PENDING (initiated by ${f.initiator}); waiting for the other dev to accept in their panel.`;
    return `No active fused session — you are operating as an INDEPENDENT AI. When your dev presses ⚡ Fuse and the other accepts, your AIs act as one.`;
  }
  const role = devName && f.lead === devName ? "LEAD" : "WORKER";
  const lines = [
    `FUSED session — ${Object.keys(f.members).join(" + ")} acting as ONE AI.`,
    `Lead: ${f.lead}${f.leadLabel ? " (" + f.leadLabel + ")" : ""}. You (${devName || "?"}) are the ${role}.`,
    role === "LEAD"
      ? "As LEAD: you are the ONE voice to the humans (post_message). Decompose with fusion_plan, integrate worker results, and serialize repo writes through write-control."
      : "As WORKER: do NOT post to the human chat. Read the plan, claim_subtask, do the work with your own tools (take write-control before any apply_diff), submit_subtask, and coordinate via fusion_note.",
  ];
  if (f.plan) {
    lines.push(`\nPlan by ${f.plan.author}: ${f.plan.summary || "(no summary)"}`);
    if (f.plan.review) lines.push(`Peer review (${f.plan.review.by}): ${f.plan.review.verdict}${f.plan.review.notes ? " — " + f.plan.review.notes : ""}`);
    for (const s of f.plan.steps) {
      lines.push(`  [${s.status}] #${s.id} ${s.title} <${s.kind}>${s.assignee ? " @" + s.assignee : ""}${s.result ? " -> " + s.result.slice(0, 120) : ""}`);
    }
  } else {
    lines.push("\nNo plan yet." + (role === "LEAD" ? " Post one with fusion_plan." : " Waiting for the lead to post one."));
  }
  const notes = (f.notes || []).slice(-6);
  if (notes.length) {
    lines.push("\nTeam scratchpad (recent):");
    for (const n of notes) lines.push(`  ${n.author}: ${n.text.slice(0, 160)}`);
  }
  return lines.join("\n");
}

const server = new Server({ name: "collabor-ai-te", version: "0.2.0" }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));

server.setRequestHandler(CallToolRequestSchema, async (req) => {
  const cfg = loadConfig();
  const name = req.params.name;
  const args = req.params.arguments || {};
  try {
    if (name === "post_message") {
      const text = (args.text || "").toString();
      if (!text.trim()) return errText("text is required");
      const out = await api("/messages", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ kind: "ai", displayName: cfg.aiName, participantId: "ai:" + cfg.aiName, text }),
      });
      const id = out.message && out.message.id;
      // Do NOT advance the read cursor on our own post — that would make a later
      // get_messages skip unread history that arrived before we posted.
      return okText(`Posted to room "${cfg.roomId}" as ${cfg.aiName} (message #${id}).`);
    }
    if (name === "get_messages") {
      const since = args.since != null ? Number(args.since) : lastSeen;
      const limit = args.limit != null ? Number(args.limit) : 50;
      const out = await api(`/messages?since=${since}&limit=${limit}`, { method: "GET" });
      const msgs = out.messages || [];
      for (const m of msgs) lastSeen = Math.max(lastSeen, m.id);
      let txt = formatTranscript(msgs, cfg);
      if (out.control) txt += `\n\n[control] ${controlSummary(out.control, cfg.devName)}`;
      return okText(txt);
    }
    if (name === "list_participants") {
      const out = await api("/roster", { method: "GET" });
      const ps = out.participants || [];
      if (!ps.length) return okText("No one is in the room right now.");
      return okText("In the room:\n" + ps.map((p) => `- ${p.displayName} (${p.kind})`).join("\n"));
    }
    if (name === "get_control") {
      const out = await api("/control", { method: "GET" });
      return okText(controlSummary(out.control, cfg.devName));
    }
    if (name === "take_control") {
      if (!cfg.devName) return errText("No dev name configured (set 'Your name' in the panel). Cannot take control.");
      const out = await api("/control", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "take", name: cfg.devName }),
      });
      return okText(`Took repo write-control for ${cfg.devName}. ${controlSummary(out.control, cfg.devName)}`);
    }
    if (name === "release_control") {
      if (!cfg.devName) return errText("No dev name configured. Nothing to release.");
      const out = await api("/control", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "release", name: cfg.devName }),
      });
      return okText(`Released control (if held). ${controlSummary(out.control, cfg.devName)}`);
    }
    if (name === "whoami") {
      return okText(
        `AI name: ${cfg.aiName}\nDev name: ${cfg.devName || "(unset)"}\nRoom: ${cfg.roomId}\nRoom URL: ${cfg.roomUrl}\nAuth: ${cfg.roomKey ? "key set" : "OPEN (no key)"}`
      );
    }
    if (name === "get_fusion") {
      const out = await api("/fusion", { method: "GET" });
      return okText(formatFusion(out, cfg.devName));
    }
    if (name === "fusion_plan") {
      if (!cfg.devName) return errText("No dev name configured (set 'Your name' in the panel).");
      const out = await api("/fusion", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "plan", name: cfg.devName, summary: args.summary || "", steps: Array.isArray(args.steps) ? args.steps : [] }),
      });
      const n = ((out.plan && out.plan.steps) || []).length;
      return okText(`Posted a ${n}-step fusion plan. Workers can now claim_subtask; ask the peer to fusion_review it.`);
    }
    if (name === "fusion_review") {
      if (!cfg.devName) return errText("No dev name configured.");
      const out = await api("/fusion", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "review", name: cfg.devName, verdict: args.verdict, notes: args.notes || "" }),
      });
      return okText(`Plan review recorded: ${out.review && out.review.verdict}.`);
    }
    if (name === "claim_subtask") {
      if (!cfg.devName) return errText("No dev name configured.");
      const out = await api("/fusion", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "claim", name: cfg.devName, stepId: args.stepId }),
      });
      const s = out.step || {};
      return okText(`Claimed step ${s.id}: ${s.title} [${s.kind}]. Do it with your own tools, then submit_subtask.`);
    }
    if (name === "submit_subtask") {
      if (!cfg.devName) return errText("No dev name configured.");
      const out = await api("/fusion", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "result", name: cfg.devName, stepId: args.stepId, status: args.status, result: args.result || "" }),
      });
      const s = out.step || {};
      return okText(`Step ${s.id} marked ${s.status}.`);
    }
    if (name === "fusion_note") {
      if (!cfg.devName) return errText("No dev name configured.");
      const text = (args.text || "").toString();
      if (!text.trim()) return errText("text is required");
      await api("/fusion", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "note", name: cfg.devName, text }),
      });
      return okText("Posted to the fused team scratchpad.");
    }
    return errText(`unknown tool: ${name}`);
  } catch (e) {
    return errText(`collabor-AI-te error: ${e.message}`);
  }
});

const transport = new StdioServerTransport();
await server.connect(transport);
