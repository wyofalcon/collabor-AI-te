# Fuse Inference — protocol contract (v1)

This is the locked interface every surface builds against so the room, the MCP
server, the extension host, and the webview never drift. Phase 4 (the offloading
brain) and the security review both build on exactly these shapes.

## The honest model

Two developers' AIs do **not** merge into one model — that is physically not
possible across different models, and split-inference of the *same* model is only
interactive on a fast local link. The default path is **WAN-safe task
offloading**: the single most-capable model across both machines becomes the
**lead** (the one voice in chat) and offloads sub-tasks to the peer node's model;
the peer's model reviews the lead's plan. A same-LAN "turbo" mode (real
same-model split inference) is a later opt-in, off by default.

Execution is **never** an auto-run shell script. The lead emits a **declarative
JSON plan**; each extension runs it through a fixed allowlist of safe operations
(start a known local-model job, post a subtask, apply a diff through the existing
write-control path). No arbitrary code, ever.

Write-control and always-on read are unchanged: in a fused session the lead
serializes repo writes through the existing single-holder token; both AIs keep
full read of repo and chat throughout.

## Persistence: `~/.collab-chat/fusion.json` (written by the extension host)

Read by the MCP server and any node-local tool. Mirrors the existing
`config.json` pattern.

```jsonc
{
  "schema": 1,
  "hardware": { /* profile from hardware.js: cpu, memory, gpus, ollama, capability, fingerprint */ },
  "registry": [
    { "id": "<uuid>",           // COLLISION-PROOF; never reused, never shared by two models
      "ollama": "qwen2.5:14b-instruct-q4_K_M",
      "digest": "7cdf5a0187d5", // ollama's own unique digest (second key)
      "params": "14B", "quant": "q4_K_M", "sizeGB": 9.0,
      "score": 70,              // deterministic capability rank (ties broken by initiator)
      "source": "extension" | "user",
      "addedAt": "<iso>" }
  ],
  "best":  { "id": "...", "label": "qwen2.5:14b q4_K_M", "params": "14B", "score": 70 } | null,
  "cloud": { "model": "claude-opus-4-8", "label": "Claude Opus 4.8", "score": 200 } | null,
  "recommended": { "ollamaTag": "qwen2.5:14b-instruct-q4_K_M", "installed": true, "reason": "..." } | null,
  "manifest": { /* the capability SUMMARY shared on a fuse handshake, see below */ },
  "updatedAt": "<iso>"
}
```

## Capability manifest (the only thing shared on a handshake — a summary, not the full profile)

```jsonc
{
  "ai": "Ada's Claude" | null,
  "cloud": { "model": "claude-opus-4-8", "label": "Claude Opus 4.8", "score": 200 } | null,
  "best":  { "id": "<uuid>", "label": "qwen2.5:14b q4_K_M", "params": "14B", "quant": "q4_K_M", "score": 70 } | null,
  "leadScore": 200,             // max(cloud.score, best.score) — used to elect the lead
  "leadLabel": "Claude Opus 4.8",
  "tier": "mid", "budgetGB": 15.9, "localCount": 3
}
```

## Room Durable Object

**In-memory state** (a live session; not persisted, like the Tron game):

```jsonc
fusion = {
  status: "off" | "pending" | "active",
  initiator: string | null,                 // displayName who pressed Fuse
  members:   { [displayName]: manifest },    // participants in / invited to the fuse
  lead:      string | null,                  // displayName whose model leads
  leadLabel: string | null,                  // that model's label
  since:     number
}
capabilities = { [displayName]: manifest }   // last manifest each node published
```

**WebSocket — client → server** (identity is always the socket's own attachment name, never a client field):

| type | payload | effect |
|---|---|---|
| `capability`   | `{manifest}` | store `capabilities[name]` |
| `fuse_request` | `{manifest}` | status→pending, initiator=name, members[name]=manifest; broadcast `fuse_invite` to others |
| `fuse_accept`  | `{manifest}` | members[name]=manifest; elect lead; status→active; broadcast `fuse_state` |
| `fuse_decline` | `{}` | clear pending; broadcast `fuse_declined` |
| `fuse_end`     | `{}` | status→off; broadcast `fuse_state` |

**WebSocket — server → client:**

| type | payload |
|---|---|
| `fuse_invite`   | `{from, manifest, ts}` — the OTHER panels show the centered consent modal |
| `fuse_state`    | `{fusion}` — everyone re-renders banner + button |
| `fuse_declined` | `{by, ts}` |

`history` (sent on connect) also carries `fusion` so a reconnect restores the banner.

**HTTP (for the MCP server / AI side):**

- `GET /<roomId>/fusion` → `{ fusion, capabilities }`
- `POST /<roomId>/fusion` `{action, name, ...}` — the offloading brain (built). Actions:
  - `plan` (lead only) `{summary, steps:[{title, detail, kind, assignee?}]}` — post the declarative plan.
  - `review` (peer only) `{verdict:"approved"|"changes", notes}` — the peer model reviews the plan.
  - `claim` `{stepId}` — a member claims an open sub-task (mutually exclusive per step).
  - `result` `{stepId, status:"done"|"failed", result}` — the claimant reports back.
  - `note` `{text}` — append to the shared team scratchpad.

**Allowlist + no-exec (load-bearing).** `step.kind` is validated against a fixed set
`{analyze, draft_diff, apply_diff, test, note, local_job}`; any other value is coerced to
`analyze`. The room only STORES this structured data — it never executes anything. The fused
AIs read the plan and do the work with their own tools, and every repo write still goes through
the existing write-control token + the `control-guard` hook. There is no field that becomes a
shell command. All actions require `name` to be an active-session member; `plan` is lead-only,
`result` is restricted to the step's claimant.

## Lead election

`lead = argmax(members[name].leadScore)`, ties broken in favour of `initiator`.
Scores are node-self-reported (fine under the existing trusted-group threat
model). A cloud model outscores any consumer local model, so a dev on Opus leads
and offloads sub-tasks to a peer's local 14B — that is the intended shape.

## Phased build

1. Hardware detection + fingerprint + persistence. ✅ `extension/src/hardware.js`
2. Model registry (collision-proof IDs) + best-fit selection + manifest. `extension/src/models.js`
3. Fuse button + consent modal + capability exchange. (room + webview + host)
4. Orchestration: lead plans, peer reviews, one-voice-in-chat, task offloading, declarative allowlisted board. ✅ room `POST /fusion` + MCP tools (`get_fusion`, `fusion_plan`, `fusion_review`, `claim_subtask`, `submit_subtask`, `fusion_note`). Verified by `room/smoke-fusion-ops.mjs`.
5. Opt-in LAN turbo (same-model split inference) + write-control automation + rich plan UI in the panel.

## Verification

- `npm run smoke:fuse` — the handshake (invite/accept/lead-election/disconnect/decline), 14 checks.
- `npm run smoke:fusion` — the orchestration board (plan/review/claim/result/note + allowlist + role gates), 15 checks.
Both need the room running (`npm run dev`).
