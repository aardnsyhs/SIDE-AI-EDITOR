"use strict";

const fsDefault = require("fs");
const pathDefault = require("path");
const { spawn: spawnDefault } = require("child_process");
const { assertVodUsable } = require("../vodMedia");

const DEFAULT_ARTIFACT_FILES = Object.freeze({
  TRIAGE_LEDGER: "triage_ledger.json",
  DETAILED_EVIDENCE: "detailed_evidence.json",
  VISUAL_EVIDENCE: "visual_evidence.json",
  CANDIDATE_HIGHLIGHTS: "candidate_highlights.json",
  CHECKPOINT: "checkpoint.json",
  WORKER_ARGS: "worker_args.json",
});

/**
 * Register analysis worker lifecycle, cancellation, pause, active-status, and evidence IPC handlers.
 */
function registerAnalysisIpc(ctx) {
  const { ipcMain, paths, registry, helpers, sendToRenderer, log } = ctx;
  const fs = ctx.fs || fsDefault;
  const path = ctx.path || pathDefault;
  const spawn = ctx.spawn || spawnDefault;
  const files = { ...DEFAULT_ARTIFACT_FILES, ...(ctx.artifactFiles || {}) };

  const {
    ANALYSIS_CACHE_DIR,
    SIDE_CACHE_MODEL_DIR,
    VENV_INTEL_PYTHON,
    ANALYSIS_WORKER,
  } = paths;
  const { assertSafeJobId, buildWorkerEnv } = helpers;

  function readJobArtifactJson(jobId, fileName) {
    assertSafeJobId(jobId);
    const artifactPath = path.join(ANALYSIS_CACHE_DIR, jobId, fileName);
    if (!fs.existsSync(artifactPath)) return null;
    try {
      return JSON.parse(fs.readFileSync(artifactPath, "utf8"));
    } catch {
      return null;
    }
  }

  function handleStdoutLine(line) {
    const trimmed = line.trim();
    if (!trimmed) return;
    try {
      const msg = JSON.parse(trimmed);
      sendToRenderer("vod:analysis-event", msg);
    } catch {
      // Non-JSON debug output from worker, ignore.
    }
  }

  ipcMain.handle("vod:start-analysis", async (_e, params) => {
    const { vodId, durationSec, hasAudio, hasVideo, resumeJobId } = params;
    let { vodPath } = params;
    if (!vodId || !vodPath) throw new Error("vodId and vodPath are required");
    if (helpers.loadRegistry) {
      const record = (helpers.loadRegistry().vods || []).find(
        (vod) => vod.id === vodId,
      );
      vodPath = assertVodUsable(record, vodPath, {
        fs,
        mediaDir: paths.MEDIA_DIR,
      });
    }
    if (!fs.existsSync(vodPath))
      throw new Error(`VOD file not found: ${vodPath}`);

    const existingJobId = registry.getActiveJobIdForVod(vodId);
    if (existingJobId) {
      const existingWorker = registry.getWorker(existingJobId);
      if (registry.isProcessLive(existingWorker)) {
        throw new Error(
          `An analysis worker is already active for this VOD (job: ${existingJobId})`,
        );
      }
      registry.removeWorker(existingJobId, vodId);
    }

    // Phase 2 per-VOD analysisOwner lock: a live Colab analysis for the
    // same VOD rejects with ALREADY_RUNNING, closing the local-versus-
    // Colab concurrency gap. Wired by main.js after the Colab IPC
    // registers; when unwired, only the local registry above applies.
    if (typeof ctx.checkAnalysisOwner === "function") {
      const owner = ctx.checkAnalysisOwner(vodId);
      if (owner) {
        const err = new Error(
          `An analysis is already running for this VOD (owner: ${owner}). Wait for it to finish or cancel it first.`,
        );
        err.code = "ALREADY_RUNNING";
        throw err;
      }
    }

    if (resumeJobId) {
      assertSafeJobId(resumeJobId);
      const resumeChkPath = path.join(
        ANALYSIS_CACHE_DIR,
        resumeJobId,
        files.CHECKPOINT,
      );
      if (!fs.existsSync(resumeChkPath)) {
        throw new Error(
          `Cannot resume job ${resumeJobId}: checkpoint file not found`,
        );
      }
      let cp;
      try {
        cp = JSON.parse(fs.readFileSync(resumeChkPath, "utf8"));
      } catch (err) {
        throw new Error(
          `Cannot resume job ${resumeJobId}: corrupt checkpoint (${err.message})`,
          { cause: err },
        );
      }
      if (cp.job_id && cp.job_id !== resumeJobId) {
        throw new Error(
          `Cannot resume job ${resumeJobId}: checkpoint job_id mismatch`,
        );
      }
      if (cp.vod_id && cp.vod_id !== vodId) {
        throw new Error(
          `Cannot resume job ${resumeJobId}: checkpoint vod_id mismatch`,
        );
      }
      if (cp.status === "CANCELED") {
        throw new Error(
          `Cannot resume job ${resumeJobId}: job has been canceled`,
        );
      }
      if (cp.status === "COMPLETED") {
        throw new Error(
          `Cannot resume job ${resumeJobId}: job has already completed`,
        );
      }
      if (cp.status === "FAILED") {
        throw new Error(`Cannot resume job ${resumeJobId}: job has failed`);
      }
      if (cp.status !== "PAUSED") {
        throw new Error(
          `Cannot resume job ${resumeJobId}: job is not in PAUSED state (${cp.status})`,
        );
      }
    }

    let jobId = resumeJobId;
    if (!jobId) {
      const ts = Date.now();
      jobId = `job_${vodId}_${ts.toString(36)}`;
    }
    assertSafeJobId(jobId);
    const jobDir = path.join(ANALYSIS_CACHE_DIR, jobId);
    fs.mkdirSync(jobDir, { recursive: true });

    const argsData = {
      job_id: jobId,
      vod_id: vodId,
      vod_path: vodPath,
      duration_sec: durationSec || 0,
      has_audio: hasAudio !== false,
      has_video: hasVideo !== false,
      cache_root: ANALYSIS_CACHE_DIR,
      model_dir: SIDE_CACHE_MODEL_DIR,
      // Phase 2: this job owns the VOD for local analysis. The lock is
      // checked (above) before start and recorded here durably.
      analysis_owner: "local",
    };
    const argsPath = path.join(jobDir, files.WORKER_ARGS);
    fs.writeFileSync(argsPath, JSON.stringify(argsData, null, 2), "utf8");

    const workerEnv = buildWorkerEnv();
    const worker = spawn(VENV_INTEL_PYTHON, [ANALYSIS_WORKER, argsPath], {
      env: workerEnv,
      stdio: ["pipe", "pipe", "pipe"],
      shell: false,
    });

    registry.registerWorker(jobId, vodId, worker);

    let buffer = "";
    worker.stdout.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      const lines = buffer.split("\n");
      buffer = lines.pop();
      for (const line of lines) {
        handleStdoutLine(line);
      }
    });

    worker.stderr.on("data", (chunk) => {
      const text = chunk.toString("utf8").trim();
      if (text) log.error(`[worker:${jobId}] ${text}`);
    });

    worker.on("close", (code) => {
      if (buffer && buffer.trim()) {
        handleStdoutLine(buffer);
        buffer = "";
      }
      registry.removeWorker(jobId, vodId);
      if (code !== 0) {
        sendToRenderer("vod:analysis-event", {
          event: "error",
          data: {
            job_id: jobId,
            vod_id: vodId,
            message: `Worker exited with code ${code}`,
          },
        });
      }
    });

    worker.on("error", (err) => {
      registry.removeWorker(jobId, vodId);
      sendToRenderer("vod:analysis-event", {
        event: "error",
        data: { job_id: jobId, vod_id: vodId, message: err.message },
      });
    });

    return { jobId, jobDir };
  });

  ipcMain.handle("vod:cancel-analysis", async (_e, { jobId }) => {
    assertSafeJobId(jobId);
    const worker = registry.getWorker(jobId);
    const isLiveWorker = registry.isProcessLive(worker);

    if (isLiveWorker) {
      try {
        worker.stdin.write(JSON.stringify({ command: "cancel" }) + "\n");
      } catch (writeErr) {
        log.debug(
          `Cancel stdin write failed for job ${jobId}:`,
          writeErr.message,
        );
      }
      const killTimer = setTimeout(() => {
        if (registry.hasWorker(jobId)) {
          registry.terminateProcessTree(worker);
          registry.removeWorker(jobId);
        }
      }, 3000);
      if (typeof killTimer.unref === "function") killTimer.unref();
      worker.once("close", () => clearTimeout(killTimer));
      return { ok: true, jobId, status: "cancel_requested" };
    }

    const chkPath = path.join(ANALYSIS_CACHE_DIR, jobId, files.CHECKPOINT);
    if (!fs.existsSync(chkPath)) {
      registry.removeWorker(jobId);
      return {
        ok: false,
        jobId,
        error: `Checkpoint not found for job ${jobId}`,
      };
    }

    let cp;
    try {
      cp = JSON.parse(fs.readFileSync(chkPath, "utf8"));
    } catch (err) {
      registry.removeWorker(jobId);
      return {
        ok: false,
        jobId,
        error: `Corrupt checkpoint for job ${jobId}: ${err.message}`,
      };
    }

    if (cp.job_id && cp.job_id !== jobId) {
      return {
        ok: false,
        jobId,
        error: `Checkpoint job_id mismatch: expected ${jobId}, found ${cp.job_id}`,
      };
    }
    const vodId = cp.vod_id || null;

    if (cp.status === "PAUSED") {
      cp.status = "CANCELED";
      cp.updated_at = new Date().toISOString();
      const tmpPath = chkPath + ".tmp";
      fs.writeFileSync(tmpPath, JSON.stringify(cp, null, 2), "utf8");
      fs.renameSync(tmpPath, chkPath);

      registry.removeWorker(jobId, vodId);

      sendToRenderer("vod:analysis-event", {
        event: "canceled",
        data: {
          job_id: jobId,
          vod_id: vodId,
          message: "Analysis canceled by user",
        },
      });
      return { ok: true, jobId, status: "CANCELED" };
    }

    if (cp.status === "CANCELED") {
      registry.removeWorker(jobId, vodId);
      return { ok: true, jobId, status: "CANCELED" };
    }

    if (["COMPLETED", "COMPLETED_EMPTY", "PARTIAL"].includes(cp.status)) {
      return {
        ok: false,
        jobId,
        status: cp.status,
        error: `Cannot cancel job ${jobId}: job is already terminal (${cp.status})`,
      };
    }

    if (cp.status === "FAILED") {
      return {
        ok: false,
        jobId,
        status: "FAILED",
        error: `Cannot cancel job ${jobId}: job has already failed`,
      };
    }

    cp.status = "FAILED";
    cp.error = "Worker process not active for running job";
    cp.updated_at = new Date().toISOString();
    const tmpPath = chkPath + ".tmp";
    fs.writeFileSync(tmpPath, JSON.stringify(cp, null, 2), "utf8");
    fs.renameSync(tmpPath, chkPath);

    registry.removeWorker(jobId, vodId);

    sendToRenderer("vod:analysis-event", {
      event: "error",
      data: {
        job_id: jobId,
        vod_id: vodId,
        message: "Worker process not active for running job",
      },
    });
    return {
      ok: false,
      jobId,
      status: "FAILED",
      error: "Worker process not active for running job",
    };
  });

  ipcMain.handle("vod:pause-analysis", async (_e, { jobId }) => {
    assertSafeJobId(jobId);
    const worker = registry.getWorker(jobId);
    if (worker) {
      try {
        worker.stdin.write(JSON.stringify({ command: "pause" }) + "\n");
      } catch (writeErr) {
        log.debug(
          `Pause stdin write failed for job ${jobId}:`,
          writeErr.message,
        );
      }
    }
    return { ok: true };
  });

  ipcMain.handle(
    "vod:get-active-analysis",
    async (_e, { vodId, jobId } = {}) => {
      if (jobId) {
        assertSafeJobId(jobId);
        const worker = registry.getWorker(jobId);
        const isAnalyzing = registry.isProcessLive(worker);
        return { isAnalyzing, active: isAnalyzing, jobId, vodId: null };
      }
      if (vodId) {
        const activeJobId = registry.getActiveJobIdForVod(vodId);
        if (activeJobId) {
          const worker = registry.getWorker(activeJobId);
          const isAnalyzing = registry.isProcessLive(worker);
          if (isAnalyzing) {
            return {
              isAnalyzing: true,
              active: true,
              jobId: activeJobId,
              vodId,
            };
          }
          registry.removeWorker(activeJobId, vodId);
        }
      }
      return { isAnalyzing: false, active: false, jobId: null, vodId: null };
    },
  );

  ipcMain.handle("vod:get-triage-ledger", async (_e, { jobId }) =>
    readJobArtifactJson(jobId, files.TRIAGE_LEDGER),
  );
  ipcMain.handle("vod:get-detailed-evidence", async (_e, { jobId }) =>
    readJobArtifactJson(jobId, files.DETAILED_EVIDENCE),
  );
  ipcMain.handle("vod:get-visual-evidence", async (_e, { jobId }) =>
    readJobArtifactJson(jobId, files.VISUAL_EVIDENCE),
  );
  ipcMain.handle("vod:get-candidate-highlights", async (_e, { jobId }) =>
    readJobArtifactJson(jobId, files.CANDIDATE_HIGHLIGHTS),
  );
  ipcMain.handle("vod:get-analysis-status", async (_e, { jobId }) =>
    readJobArtifactJson(jobId, files.CHECKPOINT),
  );
}

module.exports = {
  registerAnalysisIpc,
};
