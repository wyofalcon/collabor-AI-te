// collabor-AI-te — model registry + best-fit selection (Phase 2 of Fuse Inference).
//
// Node-only, zero external deps. Turns a hardware profile (from hardware.js) into:
//   - a REGISTRY of the local models the extension knows about, each stamped with
//     a COLLISION-PROOF unique id so the fuse layer can never pick the wrong model
//     (two models can never share an id; ollama's own digest is a second key);
//   - a "best model that fits this machine" recommendation from a small, swappable
//     catalog, so a fresh machine can be provisioned with the most capable open
//     model it can actually run;
//   - a capability MANIFEST (a summary, not the full profile) that is the only
//     thing shared on a Fuse handshake.
//
// Everything here is deterministic: capability scores rank models the same way on
// every machine, so lead election in the room is reproducible (ties -> initiator).
//
// See docs/FUSION.md for the locked shapes this produces.

const crypto = require("crypto");

// ---- capability scoring -----------------------------------------------------
// A model's score is roughly its parameter count scaled by how much the quant
// preserves. Kept transparent and overridable on purpose; the absolute numbers
// only matter for ORDERING (who leads), not for anything user-visible.
const QUANT_FACTOR = { q2: 0.7, q3: 0.85, q4: 1.0, q5: 1.08, q6: 1.15, q8: 1.3, f16: 1.6, fp16: 1.6 };

// Known cloud models, scored above any consumer local model so a dev running a
// cloud AI leads and offloads sub-tasks to a peer's local model (the intended
// shape). Self-declared by the user; matched loosely by prefix.
const CLOUD_SCORES = [
  [/opus/i, 200],
  [/sonnet/i, 170],
  [/gpt-?5|gpt-?4\.?[15]|o[34]/i, 180],
  [/gemini.*(pro|ultra|2)/i, 170],
  [/fable/i, 150],
  [/haiku|mini|flash|small/i, 130],
];

// Curated catalog of open models by capability tier -> the ollama tag to pull.
// The single maintained list behind "always set up the most capable model that
// fits". Swap tags here as better open models ship (the refresh path in Phase 2).
const CATALOG = [
  { tier: "minimal",     minBudgetGB: 0,  ollamaTag: "qwen2.5:3b",                     params: "3B",  approxGB: 2 },
  { tier: "low",         minBudgetGB: 6,  ollamaTag: "qwen2.5:7b-instruct-q4_K_M",     params: "7B",  approxGB: 5 },
  { tier: "mid",         minBudgetGB: 12, ollamaTag: "qwen2.5:14b-instruct-q4_K_M",    params: "14B", approxGB: 9 },
  { tier: "high",        minBudgetGB: 20, ollamaTag: "qwen2.5:32b-instruct-q4_K_M",    params: "32B", approxGB: 20 },
  { tier: "workstation", minBudgetGB: 40, ollamaTag: "qwen2.5:72b-instruct-q4_K_M",    params: "72B", approxGB: 42 },
];

function parseParamsB(name) {
  const m = /(\d+(?:\.\d+)?)\s*b\b/i.exec(name || "");
  return m ? Number(m[1]) : null;
}
function parseQuant(name) {
  const q = /q(\d)(?:_?[a-z]+)?/i.exec(name || "");
  if (q) return "q" + q[1] + (/(_[Kk]_?[SMLsml])/.exec(name) ? RegExp.$1.toUpperCase() : "");
  if (/f(?:p)?16/i.test(name || "")) return "f16";
  return null;
}
function quantFactor(quant) {
  if (!quant) return 1.0; // ollama default builds are ~q4-class
  const key = quant.toLowerCase().slice(0, 2);
  return QUANT_FACTOR[key] != null ? QUANT_FACTOR[key] : 1.0;
}
// Score a local model from its ollama name (e.g. "qwen2.5:14b-instruct-q4_K_M").
function scoreLocal(name) {
  const p = parseParamsB(name);
  if (!p) return 1; // unknown size -> lowest, never 0 (0 would tie with "no model")
  return Math.round(p * quantFactor(parseQuant(name)) * 5);
}
function scoreCloud(model) {
  if (!model) return 0;
  for (const [re, s] of CLOUD_SCORES) if (re.test(model)) return s;
  return 150; // an unrecognised cloud model still outranks consumer local
}
function cloudLabel(model) {
  if (!model) return null;
  return model
    .replace(/^claude-/, "Claude ")
    .replace(/-/g, " ")
    .replace(/\b\w/g, (c) => c.toUpperCase())
    .trim();
}

// ---- registry ---------------------------------------------------------------
// Fold the installed ollama models into the registry, stamping each new one with
// a collision-proof id. Existing entries are matched by (ollama name + digest)
// so ids stay stable across sweeps; the invariant is enforced hard: no two
// registry entries may share an id.
function buildRegistry(profile, prior) {
  const priorList = Array.isArray(prior) ? prior : [];
  const used = new Set(priorList.map((e) => e.id));
  const byKey = new Map(priorList.map((e) => [e.ollama + "@" + (e.digest || ""), e]));

  const installed = (profile.ollama && profile.ollama.models) || [];
  const registry = [];
  for (const m of installed) {
    const key = m.name + "@" + (m.digest || "");
    const existing = byKey.get(key);
    const id = existing ? existing.id : freshId(used);
    used.add(id);
    registry.push({
      id,
      ollama: m.name,
      digest: m.digest || null,
      params: parseParamsB(m.name) ? parseParamsB(m.name) + "B" : "?",
      quant: parseQuant(m.name) || "default",
      sizeGB: sizeToGB(m.size),
      score: scoreLocal(m.name),
      source: existing ? existing.source : "user",
      addedAt: existing ? existing.addedAt : new Date().toISOString(),
    });
  }
  return registry;
}

function freshId(used) {
  // Guaranteed-unique against everything already assigned. randomUUID collision
  // is astronomically unlikely, but the check makes the invariant explicit and
  // enforced rather than assumed.
  let id = crypto.randomUUID();
  while (used.has(id)) id = crypto.randomUUID();
  return id;
}
function sizeToGB(s) {
  if (!s) return null;
  const m = /([\d.]+)\s*(gb|mb)/i.exec(s);
  if (!m) return null;
  const n = Number(m[1]);
  return /mb/i.test(m[2]) ? Math.round((n / 1024) * 10) / 10 : n;
}

// The most capable ALREADY-INSTALLED local model (for the manifest/lead election).
function bestInstalled(registry) {
  if (!registry.length) return null;
  const top = registry.slice().sort((a, b) => b.score - a.score)[0];
  return entryToBest(top);
}
// The local model the dev CHOSE (by ollama name), if it is installed; otherwise
// fall back to the best installed. This is what lets a dev override the auto
// pick in the panel — the choice flows in as opts.localModel.
function pickInstalled(registry, localModel) {
  if (!registry || !registry.length) return null;
  if (localModel) {
    const hit = registry.find((e) => e.ollama === localModel);
    if (hit) return entryToBest(hit);
  }
  return bestInstalled(registry);
}
function entryToBest(entry) {
  return { id: entry.id, ollama: entry.ollama, label: labelFor(entry), params: entry.params, quant: entry.quant, score: entry.score };
}
function labelFor(entry) {
  const base = entry.ollama.split(":")[0];
  return `${base} ${entry.params}${entry.quant && entry.quant !== "default" ? " " + entry.quant : ""}`.trim();
}

// The best catalog model this machine can actually run, and whether it is already
// installed. Drives "set up the most capable free model for your hardware".
function recommendModel(profile, registry) {
  const budget = profile.capability ? profile.capability.inferenceBudgetGB : profile.memory.totalGB;
  let pick = CATALOG[0];
  for (const c of CATALOG) if (budget >= c.minBudgetGB) pick = c;
  const installed = (registry || []).some((e) => e.ollama === pick.ollamaTag || e.ollama.startsWith(pick.ollamaTag.split(":")[0] + ":" + pick.params.toLowerCase()));
  return {
    ollamaTag: pick.ollamaTag,
    params: pick.params,
    approxGB: pick.approxGB,
    installed,
    reason: `${pick.params} class (${pick.tier}) fits your ${Math.round(budget)}GB ${profile.capability ? profile.capability.source : "ram"} budget`,
  };
}

// ---- manifest ---------------------------------------------------------------
function buildManifest(profile, registry, opts = {}) {
  const best = pickInstalled(registry, opts.localModel);
  const cloudModel = opts.cloudModel || null;
  const cloud = cloudModel ? { model: cloudModel, label: cloudLabel(cloudModel), score: scoreCloud(cloudModel) } : null;
  const leadScore = Math.max(cloud ? cloud.score : 0, best ? best.score : 0);
  const leadLabel = cloud && cloud.score >= (best ? best.score : 0) ? cloud.label : best ? best.label : "(no model)";
  return {
    ai: opts.aiName || null,
    cloud,
    best,
    leadScore,
    leadLabel,
    tier: profile.capability ? profile.capability.tier : "unknown",
    budgetGB: profile.capability ? profile.capability.inferenceBudgetGB : null,
    localCount: registry.length,
  };
}

// Assemble the full fusion.json document from a hardware profile + prior state.
function buildFusionDoc(profile, prior = {}, opts = {}) {
  const registry = buildRegistry(profile, prior.registry);
  const best = pickInstalled(registry, opts.localModel);
  const cloud = opts.cloudModel
    ? { model: opts.cloudModel, label: cloudLabel(opts.cloudModel), score: scoreCloud(opts.cloudModel) }
    : null;
  return {
    schema: 1,
    hardware: profile,
    registry,
    best,
    cloud,
    recommended: recommendModel(profile, registry),
    manifest: buildManifest(profile, registry, opts),
    updatedAt: new Date().toISOString(),
  };
}

module.exports = {
  buildRegistry, bestInstalled, pickInstalled, recommendModel, buildManifest, buildFusionDoc,
  scoreLocal, scoreCloud, cloudLabel, labelFor, CATALOG,
};

// Run directly against the live machine to preview the registry + recommendation.
if (require.main === module) {
  const { detectHardware } = require("./hardware");
  const doc = buildFusionDoc(detectHardware(), {}, { cloudModel: process.argv[2] || "", aiName: "preview" });
  console.log(JSON.stringify({ registry: doc.registry, best: doc.best, cloud: doc.cloud, recommended: doc.recommended, manifest: doc.manifest }, null, 2));
}
