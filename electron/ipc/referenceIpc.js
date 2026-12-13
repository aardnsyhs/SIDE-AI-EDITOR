"use strict";

/**
 * Reference-video style presets IPC.
 *
 * - reference:import        pick a reference clip (path + sha256 + size;
 *                           file stays where it is, nothing is copied)
 * - reference:list-presets  built-in funny preset + user presets on disk
 * - reference:save-preset   validate + persist a preset (userData)
 * - reference:analyze       Colab CLI (WSL) reference-analysis job:
 *                           provision T4, upload reference + worker,
 *                           run Qwen2.5-Omni-7B-AWQ thinker (audio +
 *                           frames), download + validate preset JSON,
 *                           save it, stop the session. Failures (incl.
 *                           honest OOM from the worker) surface as
 *                           { ok:false, error } and via reference:event.
 *
 * The preset schema is backend-agnostic (shared/referencePreset.js); a
 * future offline Kaggle Qwen3-Omni notebook preset can be dropped into
 * the user preset dir and will list/validate identically. Kaggle
 * automation is not implemented here on purpose (manual notebook only).
 */

const fsDefault = require("fs");
const pathDefault = require("path");
const cryptoDefault = require("crypto");
const {
  BUILTIN_FUNNY_PRESET,
  validateReferencePreset,
  normalizeReferencePreset,
} = require("../../shared/referencePreset");

const REFERENCE_PACKAGES = [
  "transformers==4.57.1",
  "accelerate==1.10.0",
  "autoawq==0.2.9",
  "qwen-omni-utils==0.0.9",
];

function registerReferenceIpc(ctx) {
  const { ipcMain, dialog, paths, sendToRenderer } = ctx;
  const fs = ctx.fs || fsDefault;
  const path = ctx.path || pathDefault;
  const crypto = ctx.crypto || cryptoDefault;
  const presetDir = path.join(paths.DATA_DIR, "reference-presets");
  const cli = ctx.referenceCli || require("../colab/cliClient").createColabCliClient({ log: ctx.log || null });
  let analyzeInFlight = false;

  function emit(payload) {
    if (typeof sendToRenderer === "function") {
      try { sendToRenderer("reference:event", payload); } catch { /* renderer gone */ }
    }
  }

  function listUserPresets() {
    const out = [];
    try {
      for (const name of fs.readdirSync(presetDir)) {
        if (!name.endsWith(".json")) continue;
        try {
          const parsed = JSON.parse(fs.readFileSync(path.join(presetDir, name), "utf8"));
          if (validateReferencePreset(parsed).ok) out.push(normalizeReferencePreset(parsed));
        } catch { /* skip corrupt preset files, never crash listing */ }
      }
    } catch { /* dir may not exist yet */ }
    return out;
  }

  function savePreset(preset) {
    const normalized = normalizeReferencePreset(preset); // throws if invalid
    fs.mkdirSync(presetDir, { recursive: true });
    const dest = path.join(presetDir, `${normalized.preset_id}.json`);
    const tmp = `${dest}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(normalized, null, 2) + "\n", "utf8");
    fs.renameSync(tmp, dest);
    return normalized;
  }

  ipcMain.handle("reference:import", async () => {
    const result = await dialog.showOpenDialog({
      title: "Import reference video",
      properties: ["openFile"],
      filters: [{ name: "Video", extensions: ["mp4", "mov", "mkv", "webm"] }],
    });
    if (!result || result.canceled || !result.filePaths?.length) {
      return { ok: false, canceled: true };
    }
    const filePath = result.filePaths[0];
    const stat = fs.statSync(filePath);
    const sha256 = crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
    return { ok: true, path: filePath, name: path.basename(filePath), size_bytes: stat.size, sha256 };
  });

  ipcMain.handle("reference:list-presets", async () => ({
    ok: true,
    presets: [BUILTIN_FUNNY_PRESET, ...listUserPresets()],
  }));

  ipcMain.handle("reference:save-preset", async (_e, payload) => {
    try {
      return { ok: true, preset: savePreset(payload?.preset) };
    } catch (err) {
      return { ok: false, error: String(err?.message || err) };
    }
  });

  ipcMain.handle("reference:analyze", async (_e, payload) => {
    const referencePath = payload?.path;
    if (typeof referencePath !== "string" || !fs.existsSync(referencePath)) {
      return { ok: false, error: "reference file not found" };
    }
    if (analyzeInFlight) return { ok: false, error: "reference analysis already running" };
    analyzeInFlight = true;
    const sessionName = `side-ref-${Date.now().toString(36)}`;
    const repoRoot = paths.REPO_ROOT;
    try {
      emit({ stage: "provision", message: "Provisioning Colab T4…" });
      await cli.newSession(sessionName, { gpu: "T4" });
      emit({ stage: "upload", message: "Uploading reference + worker…" });
      await cli.upload(sessionName, referencePath, "/content/reference.mp4");
      await cli.upload(sessionName, path.join(repoRoot, "worker", "reference_analysis.py"),
        "/content/reference_analysis.py");
      await cli.upload(sessionName, path.join(repoRoot, "scripts", "reference_preset.py"),
        "/content/scripts/reference_preset.py");
      emit({ stage: "install", message: "Installing pinned Omni packages…" });
      await cli.install(sessionName, REFERENCE_PACKAGES);
      emit({ stage: "analyze", message: "Qwen2.5-Omni thinker listening + watching…" });
      const run = await cli.execCode(sessionName, [
        "import subprocess, sys",
        "r = subprocess.run([sys.executable, '/content/reference_analysis.py',",
        "  '--input', '/content/reference.mp4', '--output', '/content/preset.json'],",
        "  capture_output=True, text=True)",
        "print(r.stdout[-2000:]); print(r.stderr[-2000:], file=sys.stderr)",
        "raise SystemExit(r.returncode)",
      ].join("\n"), { timeoutMs: 1_800_000, execTimeoutSec: 1700, operation: "reference analysis" });
      void run;
      const localOut = path.join(presetDir, ".incoming-preset.json");
      fs.mkdirSync(presetDir, { recursive: true });
      await cli.download(sessionName, "/content/preset.json", localOut);
      const parsed = JSON.parse(fs.readFileSync(localOut, "utf8"));
      const preset = savePreset(parsed); // schema + identity-lock gate
      emit({ stage: "done", preset_id: preset.preset_id });
      return { ok: true, preset };
    } catch (err) {
      const error = String(err?.message || err);
      emit({ stage: "error", error });
      return { ok: false, error };
    } finally {
      analyzeInFlight = false;
      try { await cli.stop(sessionName); } catch { /* best effort */ }
    }
  });

  return { listUserPresets, savePreset };
}

module.exports = { registerReferenceIpc, REFERENCE_PACKAGES };
