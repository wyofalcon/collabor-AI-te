// collabor-AI-te — hardware detection + fingerprint (Phase 1 of Fuse Inference).
//
// Node-only, zero external deps (child_process + os + crypto), so it keeps the
// extension's zero-dependency promise. Detects CPU / RAM / GPU and whether a
// local model runtime (Ollama) is present, then computes a STABLE fingerprint
// of the core components so the extension can tell "same machine" from "the
// user moved to new hardware" and re-run the sweep only when it actually
// changed.
//
// Nothing here is invasive: it reads CPU/RAM from the Node os module and probes
// the GPU with the vendor's own tool (nvidia-smi, or a platform fallback). It
// runs ONLY after the user grants the one-time permission in the panel. The
// resulting profile stays local; only a capability SUMMARY is ever shared, and
// only on an explicit Fuse handshake.
//
// Exports: detectHardware() -> profile, fingerprint(profile) -> short hash,
//          hasChanged(oldFp, profile) -> bool. Run directly (node hardware.js)
//          to print the current machine's profile as JSON.

const os = require("os");
const crypto = require("crypto");
const { execFileSync } = require("child_process");

// Run a command, return trimmed stdout, or null on ANY failure (missing tool,
// non-zero exit, timeout). Detection must never throw — a machine with no GPU
// tool is a valid outcome, not an error.
function tryExec(cmd, args, timeoutMs = 4000) {
  try {
    return execFileSync(cmd, args, {
      timeout: timeoutMs,
      stdio: ["ignore", "pipe", "ignore"],
      encoding: "utf8",
      windowsHide: true,
    }).trim();
  } catch (e) {
    return null;
  }
}

function detectCpu() {
  const cpus = os.cpus() || [];
  const model = (cpus[0] && cpus[0].model ? cpus[0].model : "unknown").replace(/\s+/g, " ").trim();
  return { model, logicalCores: cpus.length, arch: os.arch() };
}

function detectMemory() {
  const totalGB = os.totalmem() / 1073741824;
  const freeGB = os.freemem() / 1073741824;
  return { totalGB: round1(totalGB), freeGB: round1(freeGB) };
}

// GPU probing. nvidia-smi is the reliable cross-platform (incl. WSL2) path for
// NVIDIA and gives real VRAM. AMD/Intel/Apple are name-only best-effort; VRAM is
// left null when we cannot read it honestly rather than guessing.
function detectGpus() {
  const gpus = [];

  // NVIDIA — works on Linux, Windows, and WSL2 when the driver is present.
  const smi = tryExec("nvidia-smi", [
    "--query-gpu=name,memory.total,driver_version",
    "--format=csv,noheader,nounits",
  ]);
  if (smi) {
    for (const line of smi.split("\n")) {
      const parts = line.split(",").map((s) => s.trim());
      if (parts[0]) {
        const vram = Number(parts[1]);
        gpus.push({
          vendor: "nvidia",
          name: parts[0],
          vramMB: Number.isFinite(vram) ? vram : null,
          driver: parts[2] || null,
        });
      }
    }
  }
  if (gpus.length) return gpus;

  // Fallbacks (name-only; VRAM stays null when unknowable without guessing).
  if (os.platform() === "darwin") {
    const sp = tryExec("system_profiler", ["SPDisplaysDataType"], 6000);
    if (sp) {
      for (const m of sp.matchAll(/Chipset Model:\s*(.+)/g)) {
        gpus.push({ vendor: "apple", name: m[1].trim(), vramMB: null, driver: null });
      }
    }
  } else if (os.platform() === "win32") {
    const wmic = tryExec("wmic", ["path", "win32_VideoController", "get", "name"], 6000);
    if (wmic) {
      for (const raw of wmic.split("\n").slice(1)) {
        const name = raw.trim();
        if (name) gpus.push({ vendor: "other", name, vramMB: null, driver: null });
      }
    }
  } else {
    // Linux without NVIDIA: try lspci for a name only.
    const lspci = tryExec("bash", ["-lc", "lspci | grep -iE 'vga|3d|display'"], 4000);
    if (lspci) {
      for (const line of lspci.split("\n")) {
        const after = line.split(":").slice(2).join(":").trim();
        if (after) gpus.push({ vendor: "other", name: after, vramMB: null, driver: null });
      }
    }
  }
  return gpus;
}

// Detect the local model runtime. Ollama is the target: it gives an install
// check (--version) and a list of installed models with a unique digest ID per
// model, which the model registry (Phase 2) builds its collision-proof IDs on.
function detectOllama() {
  const version = tryExec("ollama", ["--version"]);
  if (version === null) return { present: false, version: null, models: [] };

  const list = tryExec("ollama", ["list"]);
  const models = [];
  if (list) {
    const rows = list.split("\n").slice(1); // drop the header row
    for (const row of rows) {
      // Columns are whitespace-separated: NAME  ID  SIZE  MODIFIED...
      const cols = row.trim().split(/\s{2,}|\t/).filter(Boolean);
      if (cols.length >= 2 && cols[0]) {
        models.push({ name: cols[0], digest: cols[1] || null, size: cols[2] || null });
      }
    }
  }
  return { present: true, version: version.replace(/^ollama version is\s*/i, "").trim(), models };
}

// A coarse capability tier from the largest usable memory pool for inference:
// GPU VRAM if a GPU is present, else system RAM. Phase 2's model selector maps
// this (and the exact number) to the biggest open model that fits.
function capabilityTier(profile) {
  const vram = Math.max(0, ...profile.gpus.map((g) => (g.vramMB || 0) / 1024));
  const budgetGB = vram > 0 ? vram : profile.memory.totalGB;
  let tier;
  if (budgetGB >= 40) tier = "workstation";     // 70B-class q4 territory
  else if (budgetGB >= 20) tier = "high";        // 32B-class q4
  else if (budgetGB >= 12) tier = "mid";         // 14B-class q4 (this machine)
  else if (budgetGB >= 6) tier = "low";          // 7-8B-class q4
  else tier = "minimal";                          // 3B-class and below
  return { tier, inferenceBudgetGB: round1(budgetGB), source: vram > 0 ? "vram" : "ram" };
}

function detectHardware() {
  const profile = {
    schema: 1,
    host: os.hostname(),
    platform: os.platform(),
    wsl: isWsl(),
    cpu: detectCpu(),
    memory: detectMemory(),
    gpus: detectGpus(),
    ollama: detectOllama(),
    detectedAt: new Date().toISOString(),
  };
  profile.capability = capabilityTier(profile);
  profile.fingerprint = fingerprint(profile);
  return profile;
}

// A STABLE hash of only the core, slow-to-change components — CPU identity,
// core count, arch, rounded RAM, and each GPU's name+VRAM. Deliberately ignores
// free memory, timestamps, and the model list (all of which change constantly)
// so the fingerprint flips only on a real hardware change, not normal use.
function fingerprint(profile) {
  const core = {
    cpu: profile.cpu.model,
    cores: profile.cpu.logicalCores,
    arch: profile.cpu.arch,
    ramGB: Math.round(profile.memory.totalGB),
    gpus: profile.gpus.map((g) => `${g.name}:${g.vramMB || "?"}`).sort(),
  };
  return crypto.createHash("sha256").update(JSON.stringify(core)).digest("hex").slice(0, 16);
}

function hasChanged(oldFingerprint, profile) {
  if (!oldFingerprint) return true;
  return oldFingerprint !== (profile.fingerprint || fingerprint(profile));
}

function isWsl() {
  if (os.platform() !== "linux") return false;
  try {
    return /microsoft/i.test(require("fs").readFileSync("/proc/version", "utf8"));
  } catch (e) {
    return false;
  }
}

function round1(n) { return Math.round(n * 10) / 10; }

module.exports = { detectHardware, fingerprint, hasChanged, capabilityTier };

// Run directly to print this machine's profile (used to verify detection).
if (require.main === module) {
  console.log(JSON.stringify(detectHardware(), null, 2));
}
