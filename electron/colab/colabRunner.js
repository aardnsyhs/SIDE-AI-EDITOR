"use strict";

const fs = require("fs");
const path = require("path");
const { spawn: spawnDefault, execFileSync } = require("child_process");
const { ColabMcpError, classifyColabError } = require("./mcpClient");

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
 * Execute a Python worker script using child_process.spawn (same pattern as ffprobe/ffmpeg in main.js).
 */
function runPythonWorker(spawnFn, pythonExe, args, cwd) {
  return new Promise((resolve, reject) => {
    const proc = spawnFn(pythonExe, args, {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
      shell: false,
    });
    let stdout = "";
    let stderr = "";
    proc.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
    });
    proc.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });
    proc.on("error", (err) => {
      reject(new Error(`Failed to spawn ${pythonExe}: ${err.message}`, { cause: err }));
    });
    proc.on("close", (code) => {
      if (code === 0) {
        resolve({ stdout, stderr });
      } else {
        reject(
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

  async function executeWithDeadlineReattach(mcpClient, args) {
    const executionId = args.executionId;
    try {
      return await callWithRateLimitRetry(() => mcpClient.executeCode(args));
    } catch (err) {
      const classified = err instanceof ColabMcpError ? err : classifyColabError(err);
      if (classified.code === "DEADLINE_EXCEEDED" && executionId) {
        return await callWithRateLimitRetry(() =>
          mcpClient.executeCode({ ...args, executionId }),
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

    let sessionId = null;
    try {
      const sessRes = await callWithRateLimitRetry(() =>
        mcp.createSession({ runtimeName }),
      );
      sessionId =
        (sessRes && (sessRes.sessionId || sessRes.session_id || sessRes.name)) ||
        `sess_${jobId}`;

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

      const launchExecId = `launch_${jobId}`;
      const cmd = [
        "import subprocess, shlex",
        "args = ['python3', '/content/colab_pipeline.py',",
        `  '--video-path', ${JSON.stringify(`/content/${remoteVideoName}`)},`,
        "  '--output-dir', '/content/output',",
        `  '--job-id', ${JSON.stringify(jobId)},`,
        `  '--notebook-commit', ${JSON.stringify(notebookCommit)},`,
        "  '--install-deps']",
        "logf = open('/content/output/pipeline.log', 'w')",
        "import os; os.makedirs('/content/output', exist_ok=True)",
        "p = subprocess.Popen(args, stdout=logf, stderr=subprocess.STDOUT, start_new_session=True)",
        "print(f'LAUNCHED pid={p.pid}')",
      ].join("\n");

      await executeWithDeadlineReattach(mcp, {
        runtimeName,
        sessionId,
        executionId: launchExecId,
        code: cmd,
      });

      // Poll .done and progress.json with short execute_code calls
      const maxPolls = opts.maxPolls || 360;
      for (let poll = 0; poll < maxPolls; poll += 1) {
        if (cancelState.canceled) return { canceled: true };
        await sleepFn(pollIntervalMs);
        if (cancelState.canceled) return { canceled: true };

        const pollExecId = `poll_${jobId}_${poll}`;
        const pollCode = [
          "import json, pathlib",
          "out = pathlib.Path('/content/output')",
          "done = (out / '.done').exists()",
          "prog = json.loads((out / 'progress.json').read_text()) if (out / 'progress.json').exists() else {}",
          "print(json.dumps({'done': done, 'progress': prog}))",
        ].join("\n");

        const pollRes = await executeWithDeadlineReattach(mcp, {
          runtimeName,
          sessionId,
          executionId: pollExecId,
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
          emitProgress(jobId, vodId, {
            stage: `COLAB_${String(prog.stage).toUpperCase()}`,
            status: "RUNNING",
            percent: Number(prog.percent) || 50,
            message: prog.message || `Colab stage: ${prog.stage}`,
          });
        }
        if (parsed && parsed.done) {
          break;
        }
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
      );

      await runPythonWorker(
        spawnFn,
        pythonExe,
        [importScriptPath, mergedPath, "--job-dir", jobDir],
        repoRoot,
      );

      return { canceled: false, runtimeName };
    } finally {
      if (sessionId) {
        try {
          await mcp.deleteSession({ runtimeName, sessionId });
        } catch {
          // ignore session cleanup error
        }
      }
      runtimeManager.scheduleIdleCleanup(runtimeName, mcp);
    }
  }

  async function startColabJob({ vodId, vodPath }) {
    if (!vodId || !vodPath) {
      throw new Error("vodId and vodPath are required for Colab analysis.");
    }
    if (!fsApi.existsSync(vodPath)) {
      throw new Error(`VOD file not found: ${vodPath}`);
    }

    const ts = Date.now();
    const jobId = `job_${vodId}_${ts.toString(36)}`;
    const jobDir = path.join(paths.ANALYSIS_CACHE_DIR, jobId);
    fsApi.mkdirSync(jobDir, { recursive: true });

    const cancelState = { canceled: false };
    activeJobs.set(jobId, cancelState);

    // Run asynchronously so IPC returns jobId immediately and streams progress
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
          emitProgress(jobId, vodId, {
            stage: "CANCELED",
            status: "CANCELED",
            percent: 0,
            message: "Colab analysis canceled.",
          });
          return;
        }

        emitProgress(jobId, vodId, {
          stage: "COMPLETED",
          status: "COMPLETED",
          percent: 100,
          message: "Colab transcript and candidates imported.",
        });
      } catch (err) {
        const code = err && err.code ? err.code : "COLAB_MCP_ERROR";
        const hint = buildErrorHint(code);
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

  function cancelColabJob(jobId) {
    const state = activeJobs.get(jobId);
    if (!state) return { ok: false, error: "No active Colab job with that ID" };
    state.canceled = true;
    return { ok: true };
  }

  return {
    startColabJob,
    cancelColabJob,
    runPythonWorker,
  };
}

module.exports = {
  resolveNotebookCommit,
  buildErrorHint,
  runPythonWorker,
  createColabAnalysisRunner,
};
