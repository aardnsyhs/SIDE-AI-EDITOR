"use strict";

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { spawn: spawnDefault, execFileSync } = require("child_process");
const { ColabMcpError, classifyColabError } = require("./mcpClient");

// In-app Colab analysis targets short or pre-sliced VODs (e.g. 180s slices).
const MAX_COLAB_SLICE_DURATION_SEC = 600;

/**
 * Resolve the VOD duration for the slice-limit guard, shared by the MCP and
 * CLI runners. Fail closed: an unknown duration rejects with VOD_TOO_LONG
 * instead of letting an unbounded file reach upload (a 317 MB full VOD
 * failed live on 2026-12-09 exactly because the old guard passed unknown
 * durations through). A duration of 0 or less is also unknown: the UI used
 * to send `duration || 0` when metadata was missing, and 0 passed the old
 * "finite number" check, reopening the same hole. When durationSec is
 * unknown, probeDurationSec (an ffprobe wrapper returning seconds or null)
 * is tried first; a probe that fails or returns nothing still rejects.
 */
async function resolveSliceDurationSec({ vodPath, durationSec, probeDurationSec }) {
  const known =
    typeof durationSec === "number" &&
    Number.isFinite(durationSec) &&
    durationSec > 0
      ? durationSec
      : null;
  let resolved = known;
  if (resolved === null) {
    let probeError = null;
    try {
      if (typeof probeDurationSec === "function") {
        const probed = await probeDurationSec(vodPath);
        if (typeof probed === "number" && Number.isFinite(probed) && probed > 0) {
          resolved = probed;
        }
      }
    } catch (err) {
      probeError = err;
    }
    if (resolved === null) {
      const detail = probeError ? ` ffprobe probe failed: ${probeError.message}` : "";
      throw new ColabMcpError(
        "VOD_TOO_LONG",
        `Could not determine VOD duration for ${path.basename(vodPath)}.${detail} Pre-slice to at most ${MAX_COLAB_SLICE_DURATION_SEC}s (180s recommended) or use Local Fallback.`,
      );
    }
  }
  if (resolved > MAX_COLAB_SLICE_DURATION_SEC) {
    throw new ColabMcpError(
      "VOD_TOO_LONG",
      `VOD duration (${Math.round(resolved)}s) exceeds Colab slice limit (${MAX_COLAB_SLICE_DURATION_SEC}s). Use pre-sliced <= 180s clips or Local Fallback.`,
    );
  }
  return resolved;
}

function resolveNotebookCommit(repoRoot, explicitCommit) {
  if (explicitCommit && String(explicitCommit).trim()) {
    return String(explicitCommit).trim();
  }
  try {
    const out = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    if (out && out.trim()) return out.trim();
  } catch {
    // Fallback when running packaged build without .git
  }
  return "colab-mcp-in-app";
}

function buildErrorHint(code) {
  switch (code) {
    case "ALREADY_RUNNING":
      return {
        retryable: false,
        fallbackHint:
          "A Colab analysis is already running for this VOD. Wait for it to finish or cancel it first.",
      };
    case "FAILED_PRECONDITION":
      return {
        retryable: true,
        fallbackHint:
          "No Colab T4 GPU capacity or quota exhausted. Try again later or run worker/SIDE-AI-EDITOR-Colab-v2.ipynb manually in browser.",
      };
    case "RESOURCE_EXHAUSTED":
      return {
        retryable: true,
        fallbackHint: "Colab API rate limit hit. Wait a moment and retry.",
      };
    case "RUNTIME_CRASH":
      return {
        retryable: true,
        fallbackHint:
          "Colab runtime crashed (OOM or disconnected). Retry with a fresh T4 runtime.",
      };
    case "PIPELINE_TIMEOUT":
      return {
        retryable: true,
        fallbackHint:
          "Colab pipeline timed out waiting for .done marker. Retry or check runtime logs.",
      };
    case "VOD_TOO_LONG":
      return {
        retryable: false,
        fallbackHint:
          "Colab MCP supports short or pre-sliced VODs (<= 10 min / 180s slices). Split long VODs first or use Local Fallback.",
      };
    case "TOKEN_EXPIRED":
      return {
        retryable: false,
        fallbackHint:
          "Google OAuth session expired. Re-authenticate in Settings -> Google Colab MCP.",
      };
    default:
      return {
        retryable: true,
        fallbackHint: "Check logs or fall back to local Plane 1 analysis.",
      };
  }
}

/**
 * Write checkpoint.json atomically so listAnalysisJobs discovers Colab jobs after reload.
 */
function writeColabCheckpoint(fsApi, jobDir, data) {
  const checkpointPath = path.join(jobDir, "checkpoint.json");
  const tmpPath = `${checkpointPath}.tmp`;
  const payload = {
    ...data,
    updated_at: new Date().toISOString(),
  };
  fsApi.mkdirSync(jobDir, { recursive: true });
  fsApi.writeFileSync(tmpPath, JSON.stringify(payload, null, 2), "utf8");
  fsApi.renameSync(tmpPath, checkpointPath);
}

/**
 * Execute a Python worker script using child_process.spawn (same pattern as ffprobe/ffmpeg in main.js).
 * opts.timeoutMs bounds a hung worker (default 300_000); opts.onChild lets
 * the caller track the child for cancel so a Cancel during merge/import is
 * honored instead of completing as COMPLETED.
 */
function runPythonWorker(spawnFn, pythonExe, args, cwd, opts = {}) {
  const timeoutMs =
    Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : 300_000;
  return new Promise((resolve, reject) => {
    const proc = spawnFn(pythonExe, args, {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
      shell: false,
    });
    if (typeof opts.onChild === "function") opts.onChild(proc);
    let stdout = "";
    let stderr = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        proc.kill();
      } catch {
        // ignore kill errors on timeout
      }
      reject(
        new Error(
          `${path.basename(args[0])} timed out after ${timeoutMs}ms`,
        ),
      );
    }, timeoutMs);
    // Deliberately NOT unref'd: an unref'd timer is the only pending handle
    // when a worker hangs in a bare Node process, so the loop would drain
    // and the process would exit silently before the timeout ever fires.
    const settle = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(value);
    };
    proc.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
    });
    proc.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });
    proc.on("error", (err) => {
      settle(reject, new Error(`Failed to spawn ${pythonExe}: ${err.message}`, { cause: err }));
    });
    proc.on("close", (code) => {
      if (code === 0) {
        settle(resolve, { stdout, stderr });
      } else {
        settle(
          reject,
          new Error(
            `${path.basename(args[0])} exited ${code}: ${(stderr || stdout).trim()}`,
          ),
        );
      }
    });
  });
}

function extractStdoutText(execRes) {
  if (!execRes) return "";
  if (typeof execRes.stdout === "string") return execRes.stdout;
  if (typeof execRes.text === "string") return execRes.text;
  if (typeof execRes.output === "string") return execRes.output;
  return "";
}

/**
 * Orchestrate end-to-end Colab MCP analysis:
 * runtime -> session -> Contents upload -> background worker + polling -> download -> merge + import.
 */
function createColabAnalysisRunner(opts) {
  const {
    oauth,
    mcp,
    runtimeManager,
    paths,
    sendToRenderer,
    log,
  } = opts;
  const fsApi = opts.fs || fs;
  const spawnFn = opts.spawn || spawnDefault;
  const sleepFn =
    opts.sleepFn || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const pollIntervalMs = Number.isFinite(opts.pollIntervalMs)
    ? opts.pollIntervalMs
    : 5000;

  const activeJobs = new Map();

  function emitProgress(jobId, vodId, payload) {
    if (typeof sendToRenderer === "function") {
      const status = payload.status || "RUNNING";
      const event =
        status === "COMPLETED"
          ? "complete"
          : status === "CANCELED"
            ? "canceled"
            : status === "FAILED"
              ? "error"
              : "progress";
      sendToRenderer("vod:analysis-event", {
        event,
        data: {
          job_id: jobId,
          vod_id: vodId,
          source: "colab",
          ...payload,
          message: payload.message || payload.error || "",
        },
      });
    }
  }

  async function callWithRateLimitRetry(fn) {
    try {
      return await fn();
    } catch (err) {
      const classified = err instanceof ColabMcpError ? err : classifyColabError(err);
      if (classified.code !== "RESOURCE_EXHAUSTED") throw classified;
      await sleepFn(opts.rateLimitBackoffMs || 5000);
      return await fn();
    }
  }

  async function executeWithDeadlineReattach(mcpClient, { session, code }) {
    const executionId = crypto.randomUUID();
    try {
      return await callWithRateLimitRetry(() =>
        mcpClient.executeCode({ session, code, executionId }),
      );
    } catch (err) {
      const classified = err instanceof ColabMcpError ? err : classifyColabError(err);
      if (classified.code === "DEADLINE_EXCEEDED") {
        return await callWithRateLimitRetry(() =>
          mcpClient.executeCode({ session, code, executionId }),
        );
      }
      throw classified;
    }
  }

  async function runSingleAttempt({
    jobId,
    vodId,
    vodPath,
    jobDir,
    forceNewRuntime,
    cancelState,
  }) {
    const repoRoot = paths.REPO_ROOT || path.resolve(__dirname, "..", "..");
    const pipelineScriptPath = path.join(repoRoot, "worker", "colab_pipeline.py");
    const mergeScriptPath = path.join(repoRoot, "worker", "merge_colab_candidates.py");
    const importScriptPath = path.join(repoRoot, "worker", "import_colab_transcript.py");
    const notebookCommit = resolveNotebookCommit(repoRoot, opts.notebookCommit);
    const trackChild = (proc) => {
      cancelState.activeChild = proc;
    };

    emitProgress(jobId, vodId, {
      stage: "COLAB_CONNECTING",
      status: "RUNNING",
      percent: 5,
      message: "Connecting to Google Colab MCP...",
    });
    await oauth.getValidAccessToken(false);

    if (cancelState.canceled) return { canceled: true };

    emitProgress(jobId, vodId, {
      stage: "COLAB_RUNTIME",
      status: "RUNNING",
      percent: 10,
      message: forceNewRuntime
        ? "Recreating T4 GPU runtime after crash..."
        : "Provisioning or reusing Colab T4 GPU runtime...",
    });
    const { runtimeName, connectionInfo } = await callWithRateLimitRetry(() =>
      runtimeManager.ensureT4Runtime(mcp, { forceNew: forceNewRuntime }),
    );
    let activeConn = connectionInfo;
    const refreshConn = () => runtimeManager.refreshConnectionInfo(mcp, runtimeName);

    let sessionName = null;
    try {
      const sessRes = await callWithRateLimitRetry(() =>
        mcp.createSession({ parent: runtimeName }),
      );
      if (!sessRes || !sessRes.name) {
        throw new ColabMcpError(
          "COLAB_MCP_ERROR",
          "Colab create_session did not return a session resource name.",
        );
      }
      sessionName = String(sessRes.name);

      if (cancelState.canceled) return { canceled: true };

      const remoteVideoName = path.basename(vodPath);
      emitProgress(jobId, vodId, {
        stage: "COLAB_UPLOADING",
        status: "RUNNING",
        percent: 20,
        message: `Uploading ${remoteVideoName} and worker script to Colab runtime...`,
      });
      activeConn = await runtimeManager.uploadFileToRuntime(
        activeConn,
        remoteVideoName,
        vodPath,
        refreshConn,
      );
      activeConn = await runtimeManager.uploadFileToRuntime(
        activeConn,
        "colab_pipeline.py",
        pipelineScriptPath,
        refreshConn,
      );

      if (cancelState.canceled) return { canceled: true };

      const cmd = [
        "import os, subprocess",
        "os.makedirs('/content/output', exist_ok=True)",
        "args = ['python3', '/content/colab_pipeline.py',",
        `  '--video-path', ${JSON.stringify(`/content/${remoteVideoName}`)},`,
        "  '--output-dir', '/content/output',",
        `  '--job-id', ${JSON.stringify(jobId)},`,
        `  '--notebook-commit', ${JSON.stringify(notebookCommit)},`,
        "  '--install-deps']",
        "logf = open('/content/output/pipeline.log', 'w')",
        "p = subprocess.Popen(args, stdout=logf, stderr=subprocess.STDOUT, start_new_session=True)",
        "print(f'LAUNCHED pid={p.pid}')",
      ].join("\n");

      await executeWithDeadlineReattach(mcp, {
        session: sessionName,
        code: cmd,
      });

      // Poll .done and progress.json with short execute_code calls
      // 720 polls x 5s = 60 min, matching the CLI runner's 120 x 30s cap
      // for the same workload.
      const maxPolls = opts.maxPolls || 720;
      let pipelineDone = false;
      // The last pre-poll emit is 20% (upload) but the first polled pipeline
      // percent is 15% (transcribing), so clamp polled percents to never go
      // backwards, and cap them at 85%: the download (88) and import (94)
      // phases still follow the pipeline.
      let lastEmittedPercent = 20;
      for (let poll = 0; poll < maxPolls; poll += 1) {
        if (cancelState.canceled) return { canceled: true };
        await sleepFn(pollIntervalMs);
        if (cancelState.canceled) return { canceled: true };

        const pollCode = [
          "import json, pathlib",
          "out = pathlib.Path('/content/output')",
          "done = (out / '.done').exists()",
          "prog = json.loads((out / 'progress.json').read_text()) if (out / 'progress.json').exists() else {}",
          "print(json.dumps({'done': done, 'progress': prog}))",
        ].join("\n");

        const pollRes = await executeWithDeadlineReattach(mcp, {
          session: sessionName,
          code: pollCode,
        });

        let parsed = null;
        try {
          const txt = extractStdoutText(pollRes).trim();
          const lastLine = txt.split(/\r?\n/).pop() || "{}";
          parsed = JSON.parse(lastLine);
        } catch {
          parsed = null;
        }

        const prog = (parsed && parsed.progress) || {};
        if (prog.stage === "error") {
          throw classifyColabError(prog.error || prog.message || "Colab worker failed.");
        }
        if (prog.stage) {
          const rawPercent = Number(prog.percent);
          const clampedPercent = Math.min(
            85,
            Math.max(
              lastEmittedPercent,
              Number.isFinite(rawPercent) ? rawPercent : 50,
            ),
          );
          lastEmittedPercent = clampedPercent;
          emitProgress(jobId, vodId, {
            stage: `COLAB_${String(prog.stage).toUpperCase()}`,
            status: "RUNNING",
            percent: clampedPercent,
            message: prog.message || `Colab stage: ${prog.stage}`,
          });
        }
        if (parsed && parsed.done) {
          pipelineDone = true;
          break;
        }
      }

      if (!pipelineDone) {
        throw new ColabMcpError(
          "PIPELINE_TIMEOUT",
          `Colab pipeline did not finish within ${maxPolls} polls.`,
        );
      }

      emitProgress(jobId, vodId, {
        stage: "COLAB_DOWNLOADING",
        status: "RUNNING",
        percent: 88,
        message: "Downloading Colab results (candidates, whisper, qwen, .done)...",
      });

      const sliceOutputDir = path.join(jobDir, "colab_jobs", jobId, "output");
      fsApi.mkdirSync(sliceOutputDir, { recursive: true });
      for (const fileName of ["candidates.json", "whisper.json", "qwen_raw.json", ".done"]) {
        activeConn = await runtimeManager.downloadFileFromRuntime(
          activeConn,
          `output/${fileName}`,
          path.join(sliceOutputDir, fileName),
          refreshConn,
        );
      }

      emitProgress(jobId, vodId, {
        stage: "COLAB_IMPORTING",
        status: "RUNNING",
        percent: 94,
        message: "Merging and importing Colab transcript into Highlight Review...",
      });

      const pythonExe =
        paths.VENV_INTEL_PYTHON && fsApi.existsSync(paths.VENV_INTEL_PYTHON)
          ? paths.VENV_INTEL_PYTHON
          : "python";
      const mergedPath = path.join(jobDir, "colab_merged.json");

      await runPythonWorker(
        spawnFn,
        pythonExe,
        [
          mergeScriptPath,
          path.join(jobDir, "colab_jobs"),
          "--vod-id",
          vodId,
          "-o",
          mergedPath,
        ],
        repoRoot,
        { timeoutMs: 300_000, onChild: trackChild },
      );
      if (cancelState.canceled) return { canceled: true };

      await runPythonWorker(
        spawnFn,
        pythonExe,
        [importScriptPath, mergedPath, "--job-dir", jobDir],
        repoRoot,
        { timeoutMs: 300_000, onChild: trackChild },
      );

      return { canceled: false, runtimeName };
    } finally {
      if (sessionName) {
        try {
          await mcp.deleteSession({ name: sessionName });
        } catch {
          // ignore session cleanup error
        }
      }
      runtimeManager.scheduleIdleCleanup(runtimeName, mcp);
    }
  }

  async function startColabJob({ vodId, vodPath, durationSec }) {
    if (!vodId || !vodPath) {
      throw new Error("vodId and vodPath are required for Colab analysis.");
    }
    if (!fsApi.existsSync(vodPath)) {
      throw new Error(`VOD file not found: ${vodPath}`);
    }
    if (getActiveJobForVod(vodId)) {
      throw new ColabMcpError(
        "ALREADY_RUNNING",
        "A Colab analysis is already running for this VOD. Wait for it to finish or cancel it first.",
      );
    }
    // Generate the job identity and register it BEFORE the first await: the
    // duration probe below yields, so a concurrent start for the same VOD
    // could otherwise slip past the guard above and collide on the jobId.
    const ts = Date.now();
    const jobId = `job_${vodId}_${ts.toString(36)}`;
    const jobDir = path.join(paths.ANALYSIS_CACHE_DIR, jobId);
    const createdAt = new Date().toISOString();
    const cancelState = { canceled: false, vodId, activeChild: null };
    activeJobs.set(jobId, cancelState);
    try {
      await resolveSliceDurationSec({
        vodPath,
        durationSec,
        probeDurationSec: opts.probeDurationSec,
      });
      writeColabCheckpoint(fsApi, jobDir, {
        job_id: jobId,
        vod_id: vodId,
        vod_path: vodPath,
        status: "RUNNING",
        source: "colab",
        created_at: createdAt,
      });
    } catch (err) {
      activeJobs.delete(jobId);
      throw err;
    }

    (async () => {
      try {
        let result;
        try {
          result = await runSingleAttempt({
            jobId,
            vodId,
            vodPath,
            jobDir,
            forceNewRuntime: false,
            cancelState,
          });
        } catch (err) {
          const classified =
            err instanceof ColabMcpError ? err : classifyColabError(err);
          if (classified.code === "RUNTIME_CRASH" && !cancelState.canceled) {
            result = await runSingleAttempt({
              jobId,
              vodId,
              vodPath,
              jobDir,
              forceNewRuntime: true,
              cancelState,
            });
          } else {
            throw classified;
          }
        }

        if (result && result.canceled) {
          writeColabCheckpoint(fsApi, jobDir, {
            job_id: jobId,
            vod_id: vodId,
            vod_path: vodPath,
            status: "CANCELED",
            source: "colab",
            created_at: createdAt,
          });
          emitProgress(jobId, vodId, {
            stage: "CANCELED",
            status: "CANCELED",
            percent: 0,
            message: "Colab analysis canceled.",
          });
          return;
        }

        writeColabCheckpoint(fsApi, jobDir, {
          job_id: jobId,
          vod_id: vodId,
          vod_path: vodPath,
          status: "COMPLETED",
          source: "colab",
          created_at: createdAt,
        });
        emitProgress(jobId, vodId, {
          stage: "COMPLETED",
          status: "COMPLETED",
          percent: 100,
          message: "Colab transcript and candidates imported.",
        });
      } catch (err) {
        const code = err && err.code ? err.code : "COLAB_MCP_ERROR";
        const hint = buildErrorHint(code);
        writeColabCheckpoint(fsApi, jobDir, {
          job_id: jobId,
          vod_id: vodId,
          vod_path: vodPath,
          status: "FAILED",
          source: "colab",
          error_message: err.message,
          created_at: createdAt,
        });
        if (log && typeof log.error === "function") {
          log.error("colab_job_failed", { jobId, vodId, code, message: err.message });
        }
        emitProgress(jobId, vodId, {
          stage: "FAILED",
          status: "FAILED",
          percent: 0,
          error: err.message,
          errorCode: code,
          retryable: hint.retryable,
          fallbackHint: hint.fallbackHint,
        });
      } finally {
        activeJobs.delete(jobId);
      }
    })();

    return { ok: true, jobId };
  }

  function getActiveJobForVod(vodId) {
    if (!vodId) return null;
    for (const [jobId, state] of activeJobs.entries()) {
      if (state && state.vodId === vodId) {
        return { jobId, vodId, backend: "mcp" };
      }
    }
    return null;
  }

  function cancelColabJob(jobId) {
    const state = activeJobs.get(jobId);
    if (!state) return { ok: false, error: "No active Colab job with that ID" };
    state.canceled = true;
    if (state.activeChild) {
      try {
        state.activeChild.kill();
      } catch {
        // ignore kill error
      }
    }
    return { ok: true };
  }

  return {
    MAX_COLAB_SLICE_DURATION_SEC,
    startColabJob,
    cancelColabJob,
    getActiveJobForVod,
    runPythonWorker,
  };
}

module.exports = {
  MAX_COLAB_SLICE_DURATION_SEC,
  resolveSliceDurationSec,
  resolveNotebookCommit,
  buildErrorHint,
  writeColabCheckpoint,
  runPythonWorker,
  createColabAnalysisRunner,
};
