"use strict";

const fs = require("fs");
const path = require("path");
const { spawn: spawnDefault } = require("child_process");
const { ColabMcpError } = require("./mcpClient");
const {
  resolveSliceDurationSec,
  resolveNotebookCommit,
  buildErrorHint,
  writeColabCheckpoint,
  runPythonWorker,
  createHeartbeatTracker,
} = require("./colabRunner");
const { sanitizeSessionName, classifyCliError } = require("./cliClient");

function buildCliErrorHint(code, err) {
  if (code === "ALREADY_RUNNING") {
    return {
      retryable: false,
      fallbackHint:
        "A Colab analysis is already running for this VOD. Wait for it to finish or cancel it first.",
    };
  }
  if (code === "TOKEN_EXPIRED") {
    return {
      retryable: false,
      fallbackHint:
        "Google sign-in for google-colab-cli expired. Run 'colab new -s test --gpu T4' once in WSL to sign in again, then retry.",
    };
  }
  if (code === "PIPELINE_TIMEOUT") {
    return {
      retryable: true,
      fallbackHint:
        "Colab pipeline timed out waiting for the job to finish. Retry or check runtime logs.",
    };
  }
  if (code === "WSL_MISSING") {
    return {
      retryable: false,
      fallbackHint: "Install WSL2 (wsl --install) and Ubuntu, then retry.",
    };
  }
  if (code === "CLI_NOT_INSTALLED") {
    return {
      retryable: false,
      fallbackHint:
        "Install google-colab-cli in WSL2: uv tool install --force --with keyrings.alt google-colab-cli",
    };
  }
  if (code === "CLI_NOT_LOGGED_IN") {
    return {
      retryable: true,
      fallbackHint:
        err && err.loginUrl
          ? `Sign in at ${err.loginUrl} or run 'colab new -s test --gpu T4' once in WSL, then retry.`
          : "Run 'colab new -s test --gpu T4' once in WSL to sign in as hoky230726@gmail.com, then retry.",
    };
  }
  return buildErrorHint(code);
}

/**
 * One-shot state probe run against a Colab runtime after repeated
 * progress.json download failures. Prints a single JSON line reporting
 * whether progress.json still exists on the runtime, what /content/output
 * holds, whether the pipeline process is alive, and the runtime identity
 * marker written at launch. The pgrep pattern uses a bracket expression
 * (colab_pipeline[.]py) so the probe's own Python process, whose command
 * line contains the literal probe source, does not match itself.
 */
const PROBE_RUNTIME_STATE_CODE = [
  "import json, pathlib, subprocess",
  "out = pathlib.Path('/content/output')",
  "try:",
  "    listing = sorted(p.name for p in out.iterdir()) if out.exists() else []",
  "except Exception:",
  "    listing = []",
  "try:",
  "    rid = (out / '.runtime_id').read_text().strip() or None",
  "except Exception:",
  "    rid = None",
  "try:",
  "    alive = subprocess.run(['pgrep', '-f', 'colab_pipeline[.]py'], capture_output=True).returncode == 0",
  "except Exception:",
  "    alive = False",
  "print(json.dumps({'progress_exists': (out / 'progress.json').exists(), 'listing': listing, 'pipeline_alive': alive, 'runtime_id': rid}))",
].join("\n");

/**
 * Parse the runtime id printed by the launch exec (RUNTIME_ID=<boot_id>).
 * Returns the id string, or null when the launch output carries none (a
 * failed marker write and a mock CLI both land here). Null means the
 * caller can only check marker existence, never compare values.
 */
function extractRuntimeId(execResult) {
  const stdout =
    execResult && typeof execResult.stdout === "string" ? execResult.stdout : "";
  const match = stdout.match(/^RUNTIME_ID=([0-9a-f-]{8,})[ \t]*$/m);
  return match ? match[1] : null;
}

/**
 * Validate one probe exec result into a state object, or null when the
 * output is missing, unparseable, or the wrong shape. Fail closed: any
 * doubt about the runtime state is INCONCLUSIVE, never healthy.
 */
function parseProbeState(execResult) {
  const stdout =
    execResult && typeof execResult.stdout === "string" ? execResult.stdout : "";
  const lastLine = stdout.trim().split(/\r?\n/).pop();
  if (!lastLine) return null;
  let parsed;
  try {
    parsed = JSON.parse(lastLine);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  if (typeof parsed.progress_exists !== "boolean") return null;
  if (typeof parsed.pipeline_alive !== "boolean") return null;
  if (parsed.runtime_id !== null && typeof parsed.runtime_id !== "string") return null;
  return {
    progressExists: parsed.progress_exists,
    pipelineAlive: parsed.pipeline_alive,
    runtimeId: parsed.runtime_id,
    listing: Array.isArray(parsed.listing)
      ? parsed.listing.filter((n) => typeof n === "string")
      : [],
  };
}

/**
 * Log one probe invocation through the runner log, preferring info and
 * falling back to warn/error so a log object with only error still records
 * it. Every probe is logged with its findings and conclusion so the next
 * failure is diagnosable from the main log alone.
 */
function logProbeEvent(log, data) {
  if (!log) return;
  const fn =
    typeof log.info === "function"
      ? log.info
      : typeof log.warn === "function"
        ? log.warn
        : typeof log.error === "function"
          ? log.error
          : null;
  if (fn) fn.call(log, "colab_cli_probe_result", data);
}

/**
 * Distinguish a dead or replaced Colab runtime from a transient download
 * failure, after progress.json downloaded fine at least once and then
 * failed repeatedly. Runs ONE state probe (file existence, output listing,
 * pipeline process, runtime identity marker) and returns a verdict:
 * { outcome: "resume" } when the runtime is healthy and polling should
 * continue, or { outcome: "fail", error } when the job must fail.
 *
 * Rules:
 * - Probe exec fails with RUNTIME_CRASH (dead session): RUNTIME_CRASH,
 *   same as before.
 * - Probe succeeds but progress.json is gone: the file existed, so it
 *   cannot vanish on a healthy runtime (the pipeline writes it atomically
 *   via temp file + rename). RUNTIME_CRASH either way; the marker says
 *   whether the runtime was replaced (marker gone or changed) or the
 *   output was lost in place (marker still matches the launch id).
 * - Probe succeeds, progress.json present, pipeline alive: healthy
 *   runtime, the download failures are a download-layer problem. Resume.
 * - Probe succeeds, progress.json present, pipeline dead: resume too.
 *   The heartbeat tracker owns pipeline-death detection (PIPELINE_TIMEOUT);
 *   failing here would misclassify a transient download blip as a
 *   pipeline death. If downloads recover, staleness trips correctly; if
 *   they keep failing, the probe runs again, still bounded by maxPolls.
 * - Probe inconclusive (timeout, unexpected error, unparseable output):
 *   keep the original download error, and log the inconclusive result.
 */
async function classifyPollDownloadFailure(cli, sessionName, pollErr, opts = {}) {
  const {
    onChild = null,
    log = null,
    launchRuntimeId = null,
    jobId = null,
    vodId = null,
  } = opts;
  const base = { jobId, vodId, sessionName };
  let probeResult;
  try {
    probeResult = await cli.execCode(sessionName, PROBE_RUNTIME_STATE_CODE, {
      timeoutMs: 30_000,
      execTimeoutSec: 10,
      onChild,
    });
  } catch (probeErr) {
    if (probeErr && probeErr.code === "RUNTIME_CRASH") {
      logProbeEvent(log, {
        ...base,
        outcome: "fail",
        conclusion: "runtime_crash",
        reason: "probe_exec_session_dead",
        probeError: probeErr.message,
      });
      return {
        outcome: "fail",
        error: new ColabMcpError(
          "RUNTIME_CRASH",
          "Colab runtime disconnected while polling progress.json: the file downloaded fine before, then became unreachable 3 times in a row. The T4 runtime was likely reclaimed (free-tier Colab). Retry the analysis to start a fresh runtime.",
        ),
      };
    }
    logProbeEvent(log, {
      ...base,
      outcome: "fail",
      conclusion: "inconclusive",
      reason: "probe_exec_failed",
      probeCode: probeErr && probeErr.code ? probeErr.code : null,
      probeError:
        probeErr && probeErr.message ? probeErr.message : String(probeErr),
    });
    return { outcome: "fail", error: pollErr };
  }

  const state = parseProbeState(probeResult);
  if (!state) {
    logProbeEvent(log, {
      ...base,
      outcome: "fail",
      conclusion: "inconclusive",
      reason: "probe_output_unparseable",
    });
    return { outcome: "fail", error: pollErr };
  }

  if (!state.progressExists) {
    // Marker missing, or changed since launch: a fresh runtime answered
    // the probe, so the runtime was replaced or restarted with /content
    // wiped. Marker still matching the launch id means the runtime is the
    // same but its output is gone anyway; marker present with no launch id
    // means identity could not be compared. Either way the file cannot
    // come back, so retrying on a fresh runtime is the only recovery.
    const markerMissing = state.runtimeId === null;
    const markerMismatch =
      launchRuntimeId !== null && state.runtimeId !== launchRuntimeId;
    const markerMatches =
      launchRuntimeId !== null && state.runtimeId === launchRuntimeId;
    const replaced = markerMissing || markerMismatch;
    const reason = replaced
      ? "runtime_replaced"
      : markerMatches
        ? "progress_vanished_same_runtime"
        : "progress_vanished_identity_unknown";
    logProbeEvent(log, {
      ...base,
      outcome: "fail",
      conclusion: "runtime_crash",
      reason,
      progressExists: false,
      pipelineAlive: state.pipelineAlive,
      runtimeId: state.runtimeId,
      launchRuntimeId,
      listing: state.listing,
    });
    const message = replaced
      ? "Colab runtime was likely restarted or replaced while polling progress.json: the file downloaded fine before, then became unreachable 3 times in a row and the runtime identity marker is gone or does not match the one recorded at launch. Retry the analysis to start a fresh runtime."
      : markerMatches
        ? "Colab progress.json vanished from the runtime while polling: the file downloaded fine before, then became unreachable 3 times in a row, and the runtime identity marker still matches the one recorded at launch, so the runtime was not replaced but its output is gone. Retry the analysis to start a fresh runtime."
        : "Colab progress.json vanished from the runtime while polling: the file downloaded fine before, then became unreachable 3 times in a row, and the runtime identity could not be compared with the launch record (no id was captured at launch). Retry the analysis to start a fresh runtime.";
    return {
      outcome: "fail",
      error: new ColabMcpError("RUNTIME_CRASH", message),
    };
  }

  logProbeEvent(log, {
    ...base,
    outcome: "resume",
    conclusion: state.pipelineAlive ? "healthy_runtime" : "file_present_pipeline_dead",
    progressExists: true,
    pipelineAlive: state.pipelineAlive,
    runtimeId: state.runtimeId,
    launchRuntimeId,
    listing: state.listing,
  });
  return { outcome: "resume" };
}

/**
 * Orchestrate end-to-end Colab analysis via google-colab-cli in WSL2:
 * new -> upload slice -> install pinned deps -> background exec + progress.json poll -> download -> merge + import -> stop.
 */
function createColabCliRunner(opts) {
  const { cli, paths, sendToRenderer, log } = opts;
  const fsApi = opts.fs || fs;
  const spawnFn = opts.spawn || spawnDefault;
  const sleepFn =
    opts.sleepFn || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const pollIntervalMs = Number.isFinite(opts.pollIntervalMs)
    ? opts.pollIntervalMs
    : 30_000;

  const activeJobs = new Map();
  const activeSessions = new Set();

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
          backend: "cli-wsl",
          ...payload,
          message: payload.message || payload.error || "",
        },
      });
    }
  }

  async function stopSessionSafe(sessionName) {
    if (!sessionName) return;
    try {
      await cli.stop(sessionName);
      activeSessions.delete(sessionName);
    } catch {
      // Keep in activeSessions so quit cleanup can retry
    }
  }

  async function runSingleAttempt({
    jobId,
    vodId,
    vodPath,
    jobDir,
    cancelState,
  }) {
    const repoRoot = paths.REPO_ROOT || path.resolve(__dirname, "..", "..");
    const pipelineScriptPath = path.join(repoRoot, "worker", "colab_pipeline.py");
    const mergeScriptPath = path.join(repoRoot, "worker", "merge_colab_candidates.py");
    const importScriptPath = path.join(repoRoot, "worker", "import_colab_transcript.py");
    const notebookCommit = resolveNotebookCommit(repoRoot, opts.notebookCommit);
    const sessionName = sanitizeSessionName(jobId);

    const trackChild = (proc) => {
      cancelState.activeChild = proc;
    };

    emitProgress(jobId, vodId, {
      stage: "COLAB_CONNECTING",
      status: "RUNNING",
      percent: 5,
      message: "CLI (WSL): checking WSL2 and google-colab-cli...",
    });

    const wslStatus = await cli.checkWslAvailable();
    if (!wslStatus.available) {
      throw classifyCliError(`wsl.exe not installed: ${wslStatus.error || ""}`, -1);
    }
    const ver = await cli.checkCliVersion();
    if (ver.timedOut) {
      throw classifyCliError(
        "google-colab-cli version check timed out after 15s; the CLI may be slow, not missing. Retry the analysis.",
        1,
      );
    }
    if (!ver.installed) {
      throw classifyCliError("command not found: colab", 127);
    }
    if (cancelState.canceled) return { canceled: true };

    emitProgress(jobId, vodId, {
      stage: "COLAB_RUNTIME",
      status: "RUNNING",
      percent: 10,
      message: `CLI (WSL): allocating T4 GPU session ${sessionName} (~5 min)...`,
    });

    try {
      await cli.newSession(sessionName, {
        gpu: "T4",
        timeoutMs: opts.newSessionTimeoutMs || 660_000,
        onChild: trackChild,
      });
      // Only track the session after provision succeeded: a failed
      // newSession must not leave a ghost name for quit cleanup to chase.
      activeSessions.add(sessionName);
      if (cancelState.canceled) return { canceled: true };

      const remoteVideoName = path.basename(vodPath);
      emitProgress(jobId, vodId, {
        stage: "COLAB_UPLOADING",
        status: "RUNNING",
        percent: 20,
        message: `CLI (WSL): uploading ${remoteVideoName} to /content/...`,
      });
      await cli.uploadChunked(sessionName, vodPath, `/content/${remoteVideoName}`, {
        onChild: trackChild,
        onProgress: ({ uploadedBytes, totalBytes }) => {
          const mb = (n) => (n / 1024 / 1024).toFixed(1);
          emitProgress(jobId, vodId, {
            stage: "COLAB_UPLOADING",
            status: "RUNNING",
            percent: 20 + Math.floor((uploadedBytes / totalBytes) * 9),
            message: `CLI (WSL): uploading ${remoteVideoName} (${mb(uploadedBytes)} / ${mb(totalBytes)} MB)...`,
          });
        },
      });
      if (cancelState.canceled) return { canceled: true };

      emitProgress(jobId, vodId, {
        stage: "COLAB_INSTALLING",
        status: "RUNNING",
        percent: 30,
        message: "CLI (WSL): installing pinned ML dependencies on T4 runtime...",
      });
      await cli.install(sessionName, undefined, { onChild: trackChild });
      if (cancelState.canceled) return { canceled: true };

      // Transmit worker/colab_pipeline.py via exec stdin (reads locally; no extra upload needed)
      // and launch it detached in background so polling handles 10+ minute runs safely.
      const scriptB64 = fsApi.readFileSync(pipelineScriptPath).toString("base64");
      const launchCode = [
        "import base64, os, pathlib, subprocess",
        "os.makedirs('/content/output', exist_ok=True)",
        `pathlib.Path('/content/colab_pipeline.py').write_bytes(base64.b64decode(${JSON.stringify(scriptB64)}))`,
        // Runtime identity marker: this runtime's boot id, written before
        // the pipeline starts and printed so the launcher can record it. A
        // later probe compares the marker with this id: a missing or
        // changed marker proves the runtime was replaced or restarted with
        // /content wiped, even when the session still answers exec. The
        // read and the write share one try so a failed write also clears
        // the id: the probe then falls back to marker-existence checks
        // only, and a missing marker fails closed as RUNTIME_CRASH. That
        // can false-positive only when the marker write itself failed at
        // launch, which is logged as a warning below.
        "try:",
        "    _boot_id = pathlib.Path('/proc/sys/kernel/random/boot_id').read_text().strip()",
        "    pathlib.Path('/content/output/.runtime_id').write_text(_boot_id)",
        "except Exception:",
        "    _boot_id = ''",
        "print(f'RUNTIME_ID={_boot_id}')",
        "args = ['python3', '/content/colab_pipeline.py',",
        `  '--video-path', ${JSON.stringify(`/content/${remoteVideoName}`)},`,
        "  '--output-dir', '/content/output',",
        `  '--job-id', ${JSON.stringify(jobId)},`,
        `  '--notebook-commit', ${JSON.stringify(notebookCommit)}]`,
        "logf = open('/content/output/pipeline.log', 'w')",
        "p = subprocess.Popen(args, stdout=logf, stderr=subprocess.STDOUT, start_new_session=True)",
        "print(f'LAUNCHED pid={p.pid}')",
      ].join("\n");

      emitProgress(jobId, vodId, {
        stage: "COLAB_TRANSCRIBING",
        status: "RUNNING",
        percent: 35,
        message: "CLI (WSL): starting Whisper + Qwen2.5-VL pipeline in background...",
      });
      const launchRes = await cli.execCode(sessionName, launchCode, {
        execTimeoutSec: 0,
        timeoutMs: 600_000,
        onChild: trackChild,
      });
      const launchRuntimeId = extractRuntimeId(launchRes);
      if (!launchRuntimeId && log && typeof log.warn === "function") {
        log.warn("colab_cli_runtime_id_missing", {
          jobId,
          vodId,
          sessionName,
          reason:
            "launch output carried no RUNTIME_ID line; the probe falls back to marker-existence checks only",
        });
      }

      const progressLocalPath = path.join(jobDir, "colab_progress.json");
      const maxPolls = opts.maxPolls || 120;
      const maxConsecutiveDlErrors = opts.maxConsecutiveDownloadFailures || 3;
      let consecutiveDlErrors = 0;
      let everDownloadedProgress = false;
      let pipelineDone = false;
      // Heartbeat staleness (M3): same tracker as the MCP runner. A poll
      // that downloads progress.json fine arms/updates it; a stale
      // heartbeat with successful downloads fails PIPELINE_TIMEOUT.
      const heartbeat = createHeartbeatTracker({
        nowFn: opts.nowFn,
        staleAfterMs: opts.heartbeatStaleAfterMs,
      });
      // The launch emit is 35% but the first polled pipeline percent is 15
      // (transcribing), so clamp polled percents to never go backwards.
      let lastEmittedPercent = 35;

      for (let poll = 0; poll < maxPolls; poll += 1) {
        if (cancelState.canceled) return { canceled: true };
        await sleepFn(pollIntervalMs);
        if (cancelState.canceled) return { canceled: true };

        if (fsApi.existsSync(progressLocalPath)) {
          try {
            fsApi.unlinkSync(progressLocalPath);
          } catch {
            // ignore
          }
        }

        let downloadedProgress = false;
        try {
          await cli.download(
            sessionName,
            "/content/output/progress.json",
            progressLocalPath,
            { timeoutMs: 45_000, onChild: trackChild },
          );
          downloadedProgress = fsApi.existsSync(progressLocalPath);
          if (downloadedProgress) {
            everDownloadedProgress = true;
          } else {
            // The CLI reported success but wrote no file: count it as a
            // failed poll instead of spinning silently until maxPolls.
            throw new Error(
              "Colab download completed but progress.json was not written.",
            );
          }
        } catch (pollErr) {
          if (pollErr && pollErr.code === "RUNTIME_CRASH") throw pollErr;
          consecutiveDlErrors += 1;
          if (poll >= 2 && consecutiveDlErrors >= maxConsecutiveDlErrors) {
            if (everDownloadedProgress) {
              const verdict = await classifyPollDownloadFailure(cli, sessionName, pollErr, {
                onChild: trackChild,
                log,
                launchRuntimeId,
                jobId,
                vodId,
              });
              if (verdict.outcome === "resume") {
                // Healthy runtime, transient download layer failure: reset
                // the strike counter and keep polling, still bounded by
                // the existing maxPolls cap.
                consecutiveDlErrors = 0;
                continue;
              }
              throw verdict.error;
            }
            throw pollErr;
          }
        }

        if (downloadedProgress) {
          let prog;
          try {
            prog = JSON.parse(fsApi.readFileSync(progressLocalPath, "utf8"));
          } catch (parseErr) {
            // A corrupt progress.json is a transient poll error, not a job
            // failure: count it and try the next poll.
            consecutiveDlErrors += 1;
            if (poll >= 2 && consecutiveDlErrors >= maxConsecutiveDlErrors) {
              throw new ColabMcpError(
                "COLAB_MCP_ERROR",
                `Colab progress.json is not valid JSON: ${parseErr.message}`,
              );
            }
            continue;
          }
          // Only a valid, readable progress.json resets the failure streak:
          // a file that downloads but does not parse is still a failure.
          consecutiveDlErrors = 0;
          if (prog.stage === "error") {
            throw classifyCliError(prog.error || prog.message || "Colab worker failed.", 1);
          }
          heartbeat.observe(prog);
          // A .done marker wins over staleness: a pipeline that finished
          // after a quiet gap completed, it did not die.
          if (prog.stage !== "done") {
            // Downloads keep succeeding but the pipeline has neither
            // updated its heartbeat nor changed percent/stage/message for
            // over 5 minutes: it stopped responding.
            const staleness = heartbeat.check();
            if (staleness.stale) {
              throw new ColabMcpError(
                "PIPELINE_TIMEOUT",
                `CLI (WSL) pipeline stopped responding: no heartbeat for ${staleness.minutes} minute${staleness.minutes === 1 ? "" : "s"} and no progress change while downloads kept succeeding. Retry the analysis to start a fresh runtime.`,
              );
            }
          }
          if (prog.stage) {
            const rawPercent = Number(prog.percent);
            // Polled percents never go backwards (first poll is 15% while
            // the launch emit is 35%) and never reach 100%: the download
            // (88) and import (94) phases still follow the pipeline.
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
              message: `CLI (WSL): ${prog.message || prog.stage}`,
            });
          }
          if (prog.stage === "done") {
            pipelineDone = true;
            break;
          }
        }
      }

      if (!pipelineDone) {
        throw new ColabMcpError(
          "PIPELINE_TIMEOUT",
          `CLI (WSL) pipeline did not finish within ${maxPolls} polls.`,
        );
      }

      emitProgress(jobId, vodId, {
        stage: "COLAB_DOWNLOADING",
        status: "RUNNING",
        percent: 88,
        message: "CLI (WSL): downloading candidates, whisper, qwen, and .done...",
      });

      const sliceOutputDir = path.join(jobDir, "colab_jobs", jobId, "output");
      fsApi.mkdirSync(sliceOutputDir, { recursive: true });
      // One transient download failure must not fail a finished job at the
      // finish line: retry each file up to 3 times before giving up.
      for (const fileName of ["candidates.json", "whisper.json", "qwen_raw.json", ".done"]) {
        let lastDownloadError = null;
        for (let attempt = 0; attempt < 3; attempt += 1) {
          if (cancelState.canceled) return { canceled: true };
          try {
            await cli.download(
              sessionName,
              `/content/output/${fileName}`,
              path.join(sliceOutputDir, fileName),
              { onChild: trackChild },
            );
            lastDownloadError = null;
            break;
          } catch (downloadErr) {
            lastDownloadError = downloadErr;
            if (attempt < 2) await sleepFn(1000);
          }
        }
        if (lastDownloadError) throw lastDownloadError;
      }
      if (cancelState.canceled) return { canceled: true };

      emitProgress(jobId, vodId, {
        stage: "COLAB_IMPORTING",
        status: "RUNNING",
        percent: 94,
        message: "CLI (WSL): merging and importing Colab transcript...",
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

      return { canceled: false, sessionName };
    } catch (err) {
      if (cancelState.canceled) return { canceled: true };
      try {
        await cli.download(
          sessionName,
          "/content/output/pipeline.log",
          path.join(jobDir, "pipeline.log"),
          { timeoutMs: 20_000 },
        );
      } catch {
        // Best-effort log capture before session teardown
      }
      throw err;
    } finally {
      cancelState.activeChild = null;
      await stopSessionSafe(sessionName);
    }
  }

  async function startColabJob({ vodId, vodPath, durationSec }) {
    if (!vodId || !vodPath) {
      throw new Error("vodId and vodPath are required for Colab CLI analysis.");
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
    const cancelState = {
      canceled: false,
      activeChild: null,
      sessionName: sanitizeSessionName(jobId),
      vodId,
    };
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
        backend: "cli-wsl",
        created_at: createdAt,
      });
    } catch (err) {
      activeJobs.delete(jobId);
      throw err;
    }

    (async () => {
      try {
        const result = await runSingleAttempt({
          jobId,
          vodId,
          vodPath,
          jobDir,
          cancelState,
        });

        if (result && result.canceled) {
          writeColabCheckpoint(fsApi, jobDir, {
            job_id: jobId,
            vod_id: vodId,
            vod_path: vodPath,
            status: "CANCELED",
            source: "colab",
            backend: "cli-wsl",
            created_at: createdAt,
          });
          emitProgress(jobId, vodId, {
            stage: "CANCELED",
            status: "CANCELED",
            percent: 0,
            message: "CLI (WSL): Colab analysis canceled.",
          });
          return;
        }

        writeColabCheckpoint(fsApi, jobDir, {
          job_id: jobId,
          vod_id: vodId,
          vod_path: vodPath,
          status: "COMPLETED",
          source: "colab",
          backend: "cli-wsl",
          created_at: createdAt,
        });
        emitProgress(jobId, vodId, {
          stage: "COMPLETED",
          status: "COMPLETED",
          percent: 100,
          message: "CLI (WSL): Colab transcript and candidates imported.",
        });
      } catch (err) {
        const code = err && err.code ? err.code : "COLAB_CLI_ERROR";
        const hint = buildCliErrorHint(code, err);
        writeColabCheckpoint(fsApi, jobDir, {
          job_id: jobId,
          vod_id: vodId,
          vod_path: vodPath,
          status: "FAILED",
          source: "colab",
          backend: "cli-wsl",
          error_message: err.message,
          created_at: createdAt,
        });
        if (log && typeof log.error === "function") {
          log.error("colab_cli_job_failed", { jobId, vodId, code, message: err.message });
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
        return { jobId, vodId, backend: "cli-wsl" };
      }
    }
    return null;
  }

  // Any live job regardless of VOD, for the logout guard and the stale
  // RUNNING reconciliation (colabIpc / vodIpc read this, not renderer state).
  function getAnyActiveJob() {
    for (const [jobId, state] of activeJobs.entries()) {
      if (state) return { jobId, vodId: state.vodId, backend: "cli-wsl" };
    }
    return null;
  }

  // Per-job liveness for the stale RUNNING reconciliation: is THIS job
  // (not just any job) still running in this runner?
  function isJobActive(jobId) {
    return activeJobs.has(jobId);
  }

  function cancelColabJob(jobId) {
    const state = activeJobs.get(jobId);
    if (!state) return { ok: false, error: "No active Colab CLI job with that ID" };
    state.canceled = true;
    if (state.activeChild) {
      try {
        state.activeChild.kill();
      } catch {
        // ignore kill error
      }
    }
    // Killing the local wsl.exe child does not kill the `colab` process
    // inside WSL: also pkill it there (m6). Best-effort: a cleanup
    // failure must not mask the cancel.
    if (cli && typeof cli.killSessionProcesses === "function") {
      try {
        const res = cli.killSessionProcesses(state.sessionName);
        if (res && typeof res.catch === "function") res.catch(() => {});
      } catch {
        // ignore cleanup error
      }
    }
    stopSessionSafe(state.sessionName).catch(() => {});
    return { ok: true };
  }

  async function cleanupAll() {
    const sessions = [...activeSessions];
    // Stops are independent: run them in parallel so quit cleanup does not
    // pay one 30s stop timeout per session in sequence.
    await Promise.allSettled(sessions.map((s) => stopSessionSafe(s)));
  }

  return {
    startColabJob,
    cancelColabJob,
    cleanupAll,
    getActiveJobForVod,
    getAnyActiveJob,
    isJobActive,
  };
}

module.exports = {
  buildCliErrorHint,
  createColabCliRunner,
};
