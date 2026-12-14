"use strict";

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { spawn: spawnDefault, execFileSync } = require("child_process");
const {
  ColabMcpError,
  classifyColabError,
  plainColabErrorMessage,
  isTransientColabError,
  redactSensitiveText,
} = require("./mcpClient");
const { updateSessionRecord, readSessionRecord } = require("./sessionRecord");
const { buildAlreadyRunningError } = require("./analysisOwner");
const { provisionDriveToken, DRIVE_TOKEN_REMOTE_PATH } = require("./driveProvision");
const { resolveVlmModel } = require("./vlmModel");
const { resolveWhisperModel } = require("./whisperModel");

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
  // fallbackHint is the same plain sentence as the job error message:
  // reportJobOutcome suppresses it in the renderer event so the UI
  // shows one sentence, not the message plus a duplicated hint. The
  // retryable flag is what the UI actually branches on.
  const nonRetryableCodes = new Set([
    "ALREADY_RUNNING",
    "DISK_FULL",
    "PERMISSION_DENIED",
    "HTTP_403",
    "VOD_TOO_LONG",
    "TOKEN_EXPIRED",
    "CLI_NOT_INSTALLED",
    "WSL_MISSING",
    "DISALLOWED_TOOL",
  ]);
  return {
    retryable: !nonRetryableCodes.has(code),
    fallbackHint: plainColabErrorMessage(code),
  };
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
 * Pipeline heartbeat staleness (M3). The pipeline writes `heartbeat_at`
 * (ISO-8601 UTC) into progress.json at least every 60s, even during quiet
 * Qwen inference. This tracker watches for a heartbeat update OR any
 * percent/stage/message change; if neither has been observed for longer
 * than staleAfterMs while polls keep succeeding, the pipeline is dead
 * even though the transport is fine. Old progress.json files without
 * heartbeat_at are tolerated: the tracker only arms after the first
 * heartbeat is observed, so older pipeline versions keep old behavior.
 * The clock uses local observation time, never the remote timestamp, so
 * clock skew between the Colab runtime and this machine cannot trip it.
 */
const PIPELINE_STALE_AFTER_MS = 300_000;

function createHeartbeatTracker({ nowFn, staleAfterMs } = {}) {
  const now = typeof nowFn === "function" ? nowFn : () => Date.now();
  const limit =
    Number.isFinite(staleAfterMs) && staleAfterMs > 0
      ? staleAfterMs
      : PIPELINE_STALE_AFTER_MS;
  let everSawHeartbeat = false;
  let lastHeartbeatValue = null;
  let lastSignature = null;
  let lastActivityMs = null;

  function observe(prog) {
    if (!prog || typeof prog !== "object") return;
    const at = now();
    if (typeof prog.heartbeat_at === "string" && prog.heartbeat_at) {
      // An unparseable value carries no timing info: ignore it rather
      // than arming the tracker on garbage.
      if (Number.isFinite(Date.parse(prog.heartbeat_at))) {
        if (prog.heartbeat_at !== lastHeartbeatValue) {
          everSawHeartbeat = true;
          lastHeartbeatValue = prog.heartbeat_at;
          lastActivityMs = at;
        }
      }
    }
    const signature = `${prog.stage || ""}|${prog.percent ?? ""}|${prog.message || ""}`;
    if (signature !== lastSignature) {
      lastSignature = signature;
      lastActivityMs = at;
    }
  }

  function check() {
    if (!everSawHeartbeat || lastActivityMs === null) {
      return { stale: false, idleMs: 0, minutes: 0 };
    }
    const idleMs = now() - lastActivityMs;
    if (idleMs > limit) {
      return { stale: true, idleMs, minutes: Math.floor(idleMs / 60_000) };
    }
    return { stale: false, idleMs, minutes: 0 };
  }

  // Phase 2 power-resume reset (spec Section 3.9): on Windows resume the
  // sleep gap counts as unobserved time, not staleness. Resetting the
  // baseline to now forgives exactly the gap; later quiet polls still
  // trip staleness from the new baseline, so the tracker keeps working.
  function reset() {
    if (everSawHeartbeat && lastActivityMs !== null) {
      lastActivityMs = now();
    }
  }

  return { observe, check, reset, PIPELINE_STALE_AFTER_MS: limit };
}

/**
 * Phase 2 free-space preflight (spec Section 3.11). Checks local free
 * space before upload and before final download and reports DISK_FULL
 * with the path and the free-space figure instead of a generic failure.
 * When the platform cannot report free space (fsApi without statfsSync,
 * or a statfs failure), the check passes unchecked rather than blocking
 * every job on an unmeasurable disk; the result says so (checked: false).
 */
const DISK_HEADROOM_BYTES = 256 * 1024 * 1024;

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return "unknown";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GiB`;
}

function checkFreeSpace(fsApi, dirPath, requiredBytes, opts = {}) {
  const headroom =
    Number.isFinite(opts.headroomBytes) && opts.headroomBytes >= 0
      ? opts.headroomBytes
      : DISK_HEADROOM_BYTES;
  const required =
    (Number.isFinite(requiredBytes) && requiredBytes > 0 ? requiredBytes : 0) + headroom;
  const base = { path: dirPath, requiredBytes: required, freeBytes: null, checked: false };
  if (!fsApi || typeof fsApi.statfsSync !== "function") return { ...base, ok: true };
  let st;
  try {
    st = fsApi.statfsSync(dirPath);
  } catch (err) {
    return { ...base, ok: true, error: redactSensitiveText(err.message) };
  }
  const free = (st.bavail ?? st.bfree ?? 0) * (st.bsize || 0);
  if (free < required) {
    return { ...base, ok: false, checked: true, freeBytes: free, code: "DISK_FULL" };
  }
  return { ...base, ok: true, checked: true, freeBytes: free };
}

function assertFreeSpace(fsApi, dirPath, requiredBytes, opts = {}) {
  const result = checkFreeSpace(fsApi, dirPath, requiredBytes, opts);
  if (!result.ok) {
    throw new ColabMcpError(
      "DISK_FULL",
      `Local disk is full at ${result.path}: ${formatBytes(result.freeBytes)} free, ${formatBytes(result.requiredBytes)} required (including ${formatBytes(result.requiredBytes - (Number.isFinite(requiredBytes) ? requiredBytes : 0))} headroom). Free space or use a smaller slice, then retry.`,
    );
  }
  return result;
}

/**
 * Read-only probe of a live MCP session: does the runtime still answer,
 * and which pipeline outputs exist on it? A successful probe proves the
 * session is alive; a RUNTIME_CRASH / session-not-found failure proves it
 * is dead; any other failure leaves aliveness unknown (null) so callers
 * stay conservative and restart from scratch rather than resume blindly.
 */
const PROBE_PIPELINE_STATE_CODE = [
  "import json, pathlib",
  "out = pathlib.Path('/content/output')",
  "names = ['progress.json', '.done', 'candidates.json', 'whisper.json', 'qwen_raw.json']",
  "exists = {n: (out / n).exists() for n in names}",
  "prog = {}",
  "try:",
  "    prog = json.loads((out / 'progress.json').read_text())",
  "except Exception:",
  "    prog = {}",
  "try:",
  "    rid = (out / '.runtime_id').read_text().strip() or None",
  "except Exception:",
  "    rid = None",
  "print(json.dumps({'exists': exists, 'progress': prog, 'runtime_id': rid}))",
].join("\n");

async function probeMcpPipelineState(mcp, { session, sleepFn = null } = {}) {
  // The probe snippet is a pure read, so a DNS or connection-reset
  // failure retries (bounded) instead of reading as inconclusive. A
  // deadline does not retry here: the caller already has defined
  // inconclusive handling and a second long wait helps nobody.
  const sleep =
    typeof sleepFn === "function"
      ? sleepFn
      : (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  let raw;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      raw = await mcp.executeCode({ session, code: PROBE_PIPELINE_STATE_CODE });
      break;
    } catch (err) {
      const classified = classifyColabError(err);
      if (
        attempt < 3 &&
        (classified.code === "DNS_RESOLUTION_FAILED" ||
          classified.code === "CONNECTION_RESET")
      ) {
        await sleep(250 * attempt);
        continue;
      }
      if (classified.code === "RUNTIME_CRASH") {
        return { alive: false, hasOutputs: false, progressExists: false, done: false, progress: {}, runtimeId: null };
      }
      return { alive: null, hasOutputs: false, progressExists: false, done: false, progress: {}, runtimeId: null };
    }
  }
  let parsed;
  try {
    const txt = extractStdoutText(raw).trim();
    parsed = JSON.parse(txt.split(/\r?\n/).pop() || "{}");
  } catch {
    parsed = null;
  }
  if (!parsed || typeof parsed !== "object") {
    return { alive: null, hasOutputs: false, progressExists: false, done: false, progress: {}, runtimeId: null };
  }
  const exists = (parsed.exists && typeof parsed.exists === "object") ? parsed.exists : {};
  const progressExists = exists["progress.json"] === true;
  const done = exists[".done"] === true;
  const hasOutputs =
    progressExists ||
    done ||
    exists["candidates.json"] === true ||
    exists["whisper.json"] === true ||
    exists["qwen_raw.json"] === true;
  return {
    alive: true,
    hasOutputs,
    progressExists,
    done,
    progress: (parsed.progress && typeof parsed.progress === "object") ? parsed.progress : {},
    runtimeId: typeof parsed.runtime_id === "string" ? parsed.runtime_id : null,
  };
}

/**
 * Parse the runtime id printed by a launch exec (RUNTIME_ID=<boot_id>),
 * shared by the MCP launch path. Returns the id string, or null when the
 * launch output carries none. Null means only marker existence can be
 * checked, never a value comparison.
 */
function parseLaunchRuntimeId(stdout) {
  if (typeof stdout !== "string") return null;
  const match = stdout.match(/^RUNTIME_ID=([0-9a-f-]{8,})[ \t]*$/m);
  return match ? match[1] : null;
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

  // VLM selection: explicit per-job value, then persisted Settings
  // via opts.getVlmModel, then the Qwen3 default. Invalid values
  // throw before provisioning.
  function resolveJobVlmModel(explicit) {
    const configured =
      explicit !== undefined && explicit !== null && explicit !== ""
        ? explicit
        : typeof opts.getVlmModel === "function"
          ? opts.getVlmModel()
          : undefined;
    return resolveVlmModel(configured);
  }

  function resolveJobWhisperModel(explicit) {
    const configured =
      explicit !== undefined && explicit !== null && explicit !== ""
        ? explicit
        : typeof opts.getWhisperModel === "function"
          ? opts.getWhisperModel()
          : undefined;
    return resolveWhisperModel(configured);
  }

  // Live heartbeat trackers, one per polling attempt. Power-resume
  // (main.js) resets all of them so a sleep gap does not false-positive
  // PIPELINE_TIMEOUT (spec Section 3.9).
  const heartbeatTrackers = new Set();

  function resetHeartbeatBaselines() {
    let reset = 0;
    for (const tracker of heartbeatTrackers) {
      try {
        tracker.reset();
        reset += 1;
      } catch {
        // A broken tracker must not block the rest of the reset.
      }
    }
    if (log && typeof log.info === "function") {
      log.info("colab_heartbeat_baseline_reset", { backend: "mcp", reset });
    }
    return reset;
  }

  // Best-effort session-record update: a record write must never fail a
  // running job, so failures are logged and polling continues.
  function updateSessionRecordBestEffort(jobDir, patch) {
    try {
      updateSessionRecord(fsApi, jobDir, patch);
    } catch (err) {
      if (log && typeof log.warn === "function") {
        log.warn("colab_session_record_write_failed", {
          jobDir,
          error: redactSensitiveText(err.message),
        });
      }
    }
  }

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

  // Idempotent reads only (polls, probes): safe to retry on rate-limit and
  // to re-attach after a deadline, because re-running a read has no side
  // effects on the pipeline.
  async function executeReadWithRetry(mcpClient, { session, code }) {
    const executionId = crypto.randomUUID();
    // Bounded retry for a pure read: rate limit, deadline, DNS, and
    // other transient transport failures all retry up to 3 total
    // attempts, so one DNS flap during polling cannot fail the job.
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        return await mcpClient.executeCode({ session, code, executionId });
      } catch (err) {
        const classified = classifyColabError(err);
        if (attempt >= 3 || !isTransientColabError(classified)) {
          throw classified;
        }
        await sleepFn(opts.rateLimitBackoffMs || 1000 * attempt);
      }
    }
    throw new ColabMcpError("COLAB_MCP_ERROR", plainColabErrorMessage("COLAB_MCP_ERROR"));
  }

  // The pipeline launch is side-effecting (it spawns the background
  // pipeline with subprocess.Popen), so it must never be retried blindly:
  // a deadline or rate-limit error leaves the server state unknown, and a
  // resend could start the pipeline twice. Single attempt only; on an
  // ambiguous error, probe the session first and relaunch only when the
  // probe proves nothing is running.
  async function executeLaunchOnce(mcpClient, { session, code }) {
    const executionId = crypto.randomUUID();
    try {
      return await mcpClient.executeCode({ session, code, executionId });
    } catch (err) {
      const classified = err instanceof ColabMcpError ? err : classifyColabError(err);
      // Only deadline and rate-limit errors are ambiguous: the server may
      // or may not have run the launch. Definite failures (RUNTIME_CRASH,
      // TOKEN_EXPIRED, ...) propagate immediately to the caller's handling.
      if (
        classified.code !== "DEADLINE_EXCEEDED" &&
        classified.code !== "RESOURCE_EXHAUSTED"
      ) {
        throw classified;
      }
      let state;
      try {
        state = await probeMcpPipelineState(mcpClient, { session, sleepFn });
      } catch {
        state = { alive: null };
      }
      if (state.alive === true && state.progressExists) {
        // The launch landed and the pipeline already wrote progress.json.
        // Do not resend: proceed to polling the running pipeline.
        return { launchedElsewhere: true, probe: state };
      }
      if (state.alive === true && !state.hasOutputs) {
        // The probe proves nothing is running: one careful relaunch is safe.
        return await mcpClient.executeCode({
          session,
          code,
          executionId: crypto.randomUUID(),
        });
      }
      throw new ColabMcpError(
        "LAUNCH_UNKNOWN",
        plainColabErrorMessage("LAUNCH_UNKNOWN"),
        {
          detail: `Colab launch ${classified.code} and the session state could not be verified; pipeline was not relaunched. ${classified.detail || classified.message}`,
        },
      );
    }
  }

  async function runSingleAttempt({
    jobId,
    vodId,
    vodPath,
    jobDir,
    forceNewRuntime,
    cancelState,
    vlmModel,
    whisperModel,
    // Phase 2 re-attach: { runtimeName, sessionName, runtimeId } from a
    // probe-confirmed session record. Skips provisioning, upload,
    // install, and launch and resumes polling the same session.
    reattach,
  }) {
    const repoRoot = paths.REPO_ROOT || path.resolve(__dirname, "..", "..");
    const pipelineScriptPath = path.join(repoRoot, "worker", "colab_pipeline.py");
    const driveBackupScriptPath = path.join(repoRoot, "worker", "drive_backup.py");
    const mergeScriptPath = path.join(repoRoot, "worker", "merge_colab_candidates.py");
    const importScriptPath = path.join(repoRoot, "worker", "import_colab_transcript.py");
    const notebookCommit = resolveNotebookCommit(repoRoot, opts.notebookCommit);
    const vlm = resolveJobVlmModel(vlmModel);
    const whisper = resolveJobWhisperModel(whisperModel);
    // Phase 3: Drive backup settings from the OAuth manager. A missing
    // provider or a read failure disables Drive backup for the attempt.
    let driveSettings = { enabled: false, folderId: null };
    try {
      if (oauth && typeof oauth.getDriveSettings === "function") {
        const s = oauth.getDriveSettings();
        if (s && typeof s === "object") {
          driveSettings = {
            enabled: s.enabled === true,
            folderId: typeof s.folderId === "string" && s.folderId ? s.folderId : null,
          };
        }
      }
    } catch {
      driveSettings = { enabled: false, folderId: null };
    }
    let driveProvisioned = false;
    const trackChild = (proc) => {
      cancelState.activeChild = proc;
    };
    // Phase 2 free-space preflight before final download: the MCP path
    // has no checkpoint manifest, so the expected output size is an
    // estimate (candidates + whisper + qwen + .done are small JSON).
    const FINAL_DOWNLOAD_ESTIMATE_BYTES = 64 * 1024 * 1024;
    let heartbeat = null;

    emitProgress(jobId, vodId, {
      stage: "COLAB_CONNECTING",
      status: "RUNNING",
      percent: 5,
      message: reattach
        ? "Re-attaching to live Colab session..."
        : "Connecting to Google Colab MCP...",
    });
    await oauth.getValidAccessToken(false);

    if (cancelState.canceled) return { canceled: true };

    let runtimeName = reattach && reattach.runtimeName ? reattach.runtimeName : null;
    let activeConn;
    let launchRuntimeId;
    let sessionName = reattach && reattach.sessionName ? reattach.sessionName : null;
    const refreshConn = () => runtimeManager.refreshConnectionInfo(mcp, runtimeName);

    if (reattach) {
      emitProgress(jobId, vodId, {
        stage: "COLAB_RUNTIME",
        status: "RUNNING",
        percent: 10,
        message: `Re-attached to Colab session ${sessionName}; resuming poll...`,
      });
      activeConn = await refreshConn();
      updateSessionRecordBestEffort(jobDir, {
        last_seen_at: new Date().toISOString(),
      });
    } else {
      emitProgress(jobId, vodId, {
        stage: "COLAB_RUNTIME",
        status: "RUNNING",
        percent: 10,
        message: forceNewRuntime
          ? "Recreating T4 GPU runtime after crash..."
          : "Provisioning or reusing Colab T4 GPU runtime...",
      });
      const provisioned = await callWithRateLimitRetry(() =>
        runtimeManager.ensureT4Runtime(mcp, { forceNew: forceNewRuntime }),
      );
      runtimeName = provisioned.runtimeName;
      activeConn = provisioned.connectionInfo;
    }

    try {
      if (!reattach) {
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
        // Phase 2: persist the server-assigned runtime/session names at
        // launch. Without this, MCP re-attach is impossible (A10).
        updateSessionRecordBestEffort(jobDir, {
          runtime_id: null,
          session_name: sessionName,
          runtime_name: runtimeName,
          attempt: forceNewRuntime ? 1 : 0,
          backend: "mcp",
          provisioned_at: new Date().toISOString(),
          last_seen_at: new Date().toISOString(),
          last_stage: null,
          last_heartbeat_at: null,
          checkpoint_manifest: path.join(jobDir, "colab_checkpoints.json"),
          analysis_owner: `colab:${jobId}`,
          drive_backup_enabled: driveSettings.enabled,
          drive_folder_id: driveSettings.folderId,
        });

        if (cancelState.canceled) return { canceled: true };

        const remoteVideoName = path.basename(vodPath);
        emitProgress(jobId, vodId, {
          stage: "COLAB_UPLOADING",
          status: "RUNNING",
          percent: 20,
          message: `Uploading ${remoteVideoName} and worker script to Colab runtime...`,
        });
        // Phase 2 free-space preflight before upload: the slice size
        // plus a headroom margin, reported as DISK_FULL with the path
        // and the free-space figure instead of a generic failure.
        let vodBytes = 0;
        try {
          vodBytes = fsApi.statSync(vodPath).size;
        } catch {
          vodBytes = 0;
        }
        assertFreeSpace(fsApi, jobDir, vodBytes);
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
        // Phase 3: upload the Drive uploader alongside the pipeline, and
        // provision a fresh short-lived Drive access token for this
        // attempt (including the RUNTIME_CRASH retry attempt, which
        // re-runs runSingleAttempt). A failure only disables Drive
        // backup for this attempt; Phase 1 local durability continues.
        if (driveSettings.enabled && driveSettings.folderId) {
          if (fsApi.existsSync(driveBackupScriptPath)) {
            activeConn = await runtimeManager.uploadFileToRuntime(
              activeConn,
              "drive_backup.py",
              driveBackupScriptPath,
              refreshConn,
            );
          }
          const provisioned = await provisionDriveToken({
            getTokenFn:
              oauth && typeof oauth.getDriveAccessToken === "function"
                ? () => oauth.getDriveAccessToken()
                : undefined,
            uploadFn: async (localPath) => {
              activeConn = await runtimeManager.uploadFileToRuntime(
                activeConn,
                ".drive_access_token",
                localPath,
                refreshConn,
              );
            },
            remotePath: DRIVE_TOKEN_REMOTE_PATH,
            jobDir,
            fsApi,
            log,
            jobId,
          });
          driveProvisioned = provisioned.provisioned === true;
          if (!driveProvisioned && log && typeof log.warn === "function") {
            log.warn("colab_mcp_drive_provision_failed", {
              jobId,
              vodId,
              error: redactSensitiveText(provisioned.error || "unknown error"),
            });
          }
        } else if (driveSettings.enabled && log && typeof log.warn === "function") {
          log.warn("colab_mcp_drive_provision_failed", {
            jobId,
            vodId,
            error:
              "Drive backup is enabled but no Drive folder is configured; run the Drive folder setup in Settings.",
          });
        }

        if (cancelState.canceled) return { canceled: true };

        // MCP ordering audit (2026-12-11): this backend has no restore
        // uploads into /content/output (uploads go to /content/ root),
        // and this launch code creates the directory before the
        // pipeline starts, so no ensure-dir step is needed here.
        const cmd = [
          "import os, pathlib, subprocess",
          "os.makedirs('/content/output', exist_ok=True)",
          // Runtime identity marker, same as the CLI path (Phase 2): the
          // runtime's boot id, written before the pipeline starts and
          // printed so the launcher can record it. Both backends then
          // produce the same runtime identity for the reconciler.
          "try:",
          "    _boot_id = pathlib.Path('/proc/sys/kernel/random/boot_id').read_text().strip()",
          "    pathlib.Path('/content/output/.runtime_id').write_text(_boot_id)",
          "except Exception:",
          "    _boot_id = ''",
          "print(f'RUNTIME_ID={_boot_id}')",
          // Phase 3: restrict the provisioned token file on the runtime
          // (best-effort; a missing file just means no Drive backup).
          ...(driveProvisioned
            ? [
                "try:",
                "    os.chmod('/content/.drive_access_token', 0o600)",
                "except Exception:",
                "    pass",
              ]
            : []),
          "args = ['python3', '/content/colab_pipeline.py',",
          `  '--video-path', ${JSON.stringify(`/content/${remoteVideoName}`)},`,
          "  '--output-dir', '/content/output',",
          `  '--job-id', ${JSON.stringify(jobId)},`,
          `  '--notebook-commit', ${JSON.stringify(notebookCommit)},`,
          `  '--vlm-model', ${JSON.stringify(vlm.key)},`,
          `  '--whisper-model', ${JSON.stringify(whisper.key)},`,
          "  '--install-deps',",
          ...(driveProvisioned
            ? [
                "  '--drive-backup',",
                `  '--drive-token-file', ${JSON.stringify(DRIVE_TOKEN_REMOTE_PATH)},`,
                `  '--drive-folder-id', ${JSON.stringify(driveSettings.folderId)},`,
              ]
            : []),
          "]",
          "logf = open('/content/output/pipeline.log', 'w')",
          "p = subprocess.Popen(args, stdout=logf, stderr=subprocess.STDOUT, start_new_session=True)",
          "print(f'LAUNCHED pid={p.pid}')",
        ].join("\n");

        const launchRes = await executeLaunchOnce(mcp, {
          session: sessionName,
          code: cmd,
        });
        launchRuntimeId =
          parseLaunchRuntimeId(extractStdoutText(launchRes)) ||
          (launchRes && launchRes.probe && launchRes.probe.runtimeId) ||
          null;
        if (!launchRuntimeId && log && typeof log.warn === "function") {
          log.warn("colab_mcp_runtime_id_missing", {
            jobId,
            vodId,
            sessionName,
            reason:
              "launch output carried no RUNTIME_ID line; the probe falls back to marker-existence checks only",
          });
        }
        updateSessionRecordBestEffort(jobDir, {
          runtime_id: launchRuntimeId,
          last_seen_at: new Date().toISOString(),
        });
      }

      // Poll .done and progress.json with short execute_code calls
      // 720 polls x 5s = 60 min, matching the CLI runner's 120 x 30s cap
      // for the same workload.
      const maxPolls = opts.maxPolls || 720;
      heartbeat = createHeartbeatTracker({
        nowFn: opts.nowFn,
        staleAfterMs: opts.heartbeatStaleAfterMs,
      });
      heartbeatTrackers.add(heartbeat);
      // Stage-aware resume (m16): a RUNTIME_CRASH mid-poll does not mean
      // the outputs are gone. At most 2 resumes per job; each resume only
      // continues polling the same session, never relaunches the pipeline.
      const MAX_POLL_RESUMES = 2;
      let pollResumes = 0;
      let pipelineDone = false;
      // The last pre-poll emit is 20% (upload) but the first polled pipeline
      // percent is 15% (transcribing), so clamp polled percents to never go
      // backwards, and cap them at 85%: the download (88) and import (94)
      // phases still follow the pipeline.
      let lastEmittedPercent = 20;
      // Phase 3: last serialized Drive backup map logged from a poll, so
      // each new file id is logged once instead of on every poll.
      let lastDriveBackupKey = "";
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

        let pollRes;
        try {
          pollRes = await executeReadWithRetry(mcp, {
            session: sessionName,
            code: pollCode,
          });
        } catch (pollErr) {
          const classified =
            pollErr instanceof ColabMcpError ? pollErr : classifyColabError(pollErr);
          if (classified.code === "RUNTIME_CRASH" && pollResumes < MAX_POLL_RESUMES) {
            const state = await probeMcpPipelineState(mcp, {
              session: sessionName,
              sleepFn,
            }).catch(() => ({ alive: null }));
            if (state.alive === true && state.hasOutputs) {
              pollResumes += 1;
              if (log && typeof log.warn === "function") {
                log.warn("colab_mcp_poll_resume", {
                  jobId,
                  vodId,
                  resume: pollResumes,
                });
              }
              continue;
            }
          }
          throw classified;
        }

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
        heartbeat.observe(prog);
        // Phase 3: log observed Drive backup file ids (best-effort). The
        // MCP path has no checkpoint manifest, so Drive ids are only
        // logged here, never recorded for restore. Drive restore stays
        // CLI-only; that gap is recorded in docs/colab-cli-wsl-spec.md.
        if (
          prog.drive_backup &&
          typeof prog.drive_backup === "object" &&
          !Array.isArray(prog.drive_backup)
        ) {
          const ids = {};
          for (const [name, entry] of Object.entries(prog.drive_backup)) {
            if (entry && typeof entry.file_id === "string" && entry.file_id) {
              ids[name] = entry.file_id;
            }
          }
          const key = JSON.stringify(ids);
          if (key !== lastDriveBackupKey && Object.keys(ids).length > 0) {
            lastDriveBackupKey = key;
            if (log && typeof log.info === "function") {
              log.info("colab_mcp_drive_backup", { jobId, vodId, files: ids });
            }
          }
        }
        // Phase 2: session record follows every successful poll, so a
        // restart can tell a detached live job from a dead one. The
        // heartbeat field is only patched when the poll carried one, so
        // a poll without heartbeat_at never clears the last known value.
        {
          const pollPatch = {
            last_seen_at: new Date().toISOString(),
            last_stage: typeof prog.stage === "string" ? prog.stage : null,
          };
          if (typeof prog.heartbeat_at === "string") {
            pollPatch.last_heartbeat_at = prog.heartbeat_at;
          }
          updateSessionRecordBestEffort(jobDir, pollPatch);
        }
        // A .done marker wins over staleness: a pipeline that finished
        // after a quiet gap completed, it did not die.
        if (parsed && parsed.done) {
          pipelineDone = true;
          break;
        }
        // The poll round-trip succeeded but the pipeline has neither
        // updated its heartbeat nor changed percent/stage/message for
        // over 5 minutes: it stopped responding. Fail fast instead of
        // polling a dead pipeline until maxPolls.
        const staleness = heartbeat.check();
        if (staleness.stale) {
          throw new ColabMcpError(
            "PIPELINE_TIMEOUT",
            `Colab pipeline stopped responding: no heartbeat for ${staleness.minutes} minute${staleness.minutes === 1 ? "" : "s"} and no progress change while polling kept succeeding. Retry the analysis to start a fresh runtime.`,
          );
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

      // Phase 2 free-space preflight before final download.
      assertFreeSpace(fsApi, jobDir, FINAL_DOWNLOAD_ESTIMATE_BYTES);
      const sliceOutputDir = path.join(jobDir, "colab_jobs", jobId, "output");
      fsApi.mkdirSync(sliceOutputDir, { recursive: true });
      // Stage-aware retry (m16): a RUNTIME_CRASH while downloading does
      // not mean the outputs are gone. Probe first; when the runtime is
      // alive and holds outputs, re-download only (the download stage)
      // instead of restarting the whole pipeline. A dead session throws
      // and the caller's RUNTIME_CRASH handling restarts from scratch.
      const downloadFiles = ["candidates.json", "whisper.json", "qwen_raw.json", ".done"];
      let downloadResumed = false;
      for (let downloadAttempt = 0; downloadAttempt < 2; downloadAttempt += 1) {
        try {
          for (const fileName of downloadFiles) {
            activeConn = await runtimeManager.downloadFileFromRuntime(
              activeConn,
              `output/${fileName}`,
              path.join(sliceOutputDir, fileName),
              refreshConn,
            );
          }
          break;
        } catch (dlErr) {
          const classified =
            dlErr instanceof ColabMcpError ? dlErr : classifyColabError(dlErr);
          if (classified.code !== "RUNTIME_CRASH" || downloadResumed) {
            throw classified;
          }
          const state = await probeMcpPipelineState(mcp, {
            session: sessionName,
            sleepFn,
          }).catch(() => ({ alive: null }));
          if (state.alive === true && state.hasOutputs) {
            downloadResumed = true;
            if (log && typeof log.warn === "function") {
              log.warn("colab_mcp_download_resume", { jobId, vodId });
            }
            continue;
          }
          throw classified;
        }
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
      if (heartbeat) heartbeatTrackers.delete(heartbeat);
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

  // Phase 2: one terminal-outcome writer shared by start and re-attach,
  // so the two paths cannot drift apart on checkpoint shape or emit.
  function reportJobOutcome({ jobId, vodId, vodPath, jobDir, createdAt, canceled, error }) {
    if (canceled) {
      writeColabCheckpoint(fsApi, jobDir, {
        job_id: jobId,
        vod_id: vodId,
        vod_path: vodPath,
        status: "CANCELED",
        source: "colab",
        analysis_owner: `colab:${jobId}`,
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
    if (error) {
      const code = error && error.code ? error.code : "COLAB_MCP_ERROR";
      const hint = buildErrorHint(code);
      // One plain sentence for checkpoint and renderer; the full
      // redacted diagnostic (raw stderr/traceback) goes to log.error
      // only, never to checkpoint.json or the UI.
      const safeMessage = plainColabErrorMessage(code);
      const detail = redactSensitiveText(
        (error && (error.detail || error.message)) || String(error),
      );
      writeColabCheckpoint(fsApi, jobDir, {
        job_id: jobId,
        vod_id: vodId,
        vod_path: vodPath,
        status: "FAILED",
        source: "colab",
        analysis_owner: `colab:${jobId}`,
        error_message: safeMessage,
        created_at: createdAt,
      });
      if (log && typeof log.error === "function") {
        log.error("colab_job_failed", { jobId, vodId, code, message: safeMessage, detail });
      }
      emitProgress(jobId, vodId, {
        stage: "FAILED",
        status: "FAILED",
        percent: 0,
        error: safeMessage,
        errorCode: code,
        retryable: hint.retryable,
        // The plain message already names cause and next action; an
        // empty hint keeps the UI from appending a second sentence.
        fallbackHint: "",
      });
      return;
    }
    writeColabCheckpoint(fsApi, jobDir, {
      job_id: jobId,
      vod_id: vodId,
      vod_path: vodPath,
      status: "COMPLETED",
      source: "colab",
      analysis_owner: `colab:${jobId}`,
      created_at: createdAt,
    });
    emitProgress(jobId, vodId, {
      stage: "COMPLETED",
      status: "COMPLETED",
      percent: 100,
      message: "Colab transcript and candidates imported.",
    });
    // Auto-archive hook: fire and forget, archiving must never fail
    // a completed analysis. Failures are recorded by the archive
    // service in the job manifest and surfaced in Settings.
    if (typeof opts.onJobCompleted === "function") {
      try {
        opts.onJobCompleted(jobId);
      } catch (err) {
        if (log && typeof log.warn === "function") {
          log.warn("drive_auto_archive_hook_failed", {
            jobId,
            error: err && err.message ? err.message : String(err),
          });
        }
      }
    }
  }

  async function startColabJob({ vodId, vodPath, durationSec, vlmModel, whisperModel }) {
    if (!vodId || !vodPath) {
      throw new Error("vodId and vodPath are required for Colab analysis.");
    }
    const vlm = resolveJobVlmModel(vlmModel);
    const whisper = resolveJobWhisperModel(whisperModel);
    if (!fsApi.existsSync(vodPath)) {
      throw new Error(`VOD file not found: ${vodPath}`);
    }
    if (getActiveJobForVod(vodId)) {
      throw new ColabMcpError(
        "ALREADY_RUNNING",
        "A Colab analysis is already running for this VOD. Wait for it to finish or cancel it first.",
      );
    }
    // Phase 2 per-VOD analysisOwner lock: a live local or other-backend
    // analysis for the same VOD rejects with ALREADY_RUNNING.
    if (typeof opts.checkAnalysisOwner === "function") {
      const owner = opts.checkAnalysisOwner(vodId);
      if (owner) throw buildAlreadyRunningError(owner, vodId);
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
        analysis_owner: `colab:${jobId}`,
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
            vlmModel: vlm.key,
            whisperModel: whisper.key,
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
              vlmModel: vlm.key,
            whisperModel: whisper.key,
            });
          } else {
            throw classified;
          }
        }

        reportJobOutcome({
          jobId,
          vodId,
          vodPath,
          jobDir,
          createdAt,
          canceled: !!(result && result.canceled),
        });
      } catch (err) {
        reportJobOutcome({ jobId, vodId, vodPath, jobDir, createdAt, error: err });
      } finally {
        activeJobs.delete(jobId);
      }
    })();

    return { ok: true, jobId };
  }

  /**
   * Phase 2 re-attach: resume polling a probe-confirmed live MCP session
   * after an app restart, using the runtime/session names persisted in
   * the session record at launch. One attempt, no automatic resume: a
   * RUNTIME_CRASH fails FAILED and the manifest (or its absence) tells
   * Retry where to resume from. The caller must have run the probe
   * confirmation first (colabIpc does); this function re-checks the
   * record and the owner lock, then resumes polling the same session.
   */
  async function reattachColabJob({ jobId, vodId, vodPath } = {}) {
    if (typeof jobId !== "string" || !/^job_[A-Za-z0-9_-]+$/.test(jobId)) {
      throw new Error(`Invalid job ID: ${jobId}`);
    }
    if (isJobActive(jobId)) {
      throw new ColabMcpError(
        "ALREADY_RUNNING",
        "A Colab analysis is already running for this job. Wait for it to finish or cancel it first.",
      );
    }
    const jobDir = path.join(paths.ANALYSIS_CACHE_DIR, jobId);
    let checkpoint;
    try {
      checkpoint = JSON.parse(fsApi.readFileSync(path.join(jobDir, "checkpoint.json"), "utf8"));
    } catch {
      checkpoint = null;
    }
    const resolvedVodId = vodId || (checkpoint && checkpoint.vod_id) || null;
    const resolvedVodPath = vodPath || (checkpoint && checkpoint.vod_path) || null;
    if (!resolvedVodId || !resolvedVodPath) {
      throw new Error(
        `Cannot re-attach job ${jobId}: the checkpoint carries no VOD identity.`,
      );
    }
    if (!fsApi.existsSync(resolvedVodPath)) {
      throw new Error(`VOD file not found: ${resolvedVodPath}`);
    }
    const { record: session, error: sessionError } = readSessionRecord(fsApi, jobDir);
    if (!session) {
      throw new Error(
        `Cannot re-attach job ${jobId}: no usable session record (${sessionError || "missing"}). Jobs from before the session record existed cannot be re-attached.`,
      );
    }
    if (!session.session_name || !session.runtime_name) {
      throw new Error(
        `Cannot re-attach job ${jobId}: the session record has no persisted runtime/session names.`,
      );
    }
    if (typeof opts.checkAnalysisOwner === "function") {
      const owner = opts.checkAnalysisOwner(resolvedVodId);
      if (owner && owner !== `colab:${jobId}`) {
        throw buildAlreadyRunningError(owner, resolvedVodId);
      }
    }
    const createdAt =
      (checkpoint && checkpoint.created_at) || new Date().toISOString();
    const cancelState = { canceled: false, vodId: resolvedVodId, activeChild: null };
    activeJobs.set(jobId, cancelState);
    writeColabCheckpoint(fsApi, jobDir, {
      job_id: jobId,
      vod_id: resolvedVodId,
      vod_path: resolvedVodPath,
      status: "RUNNING",
      source: "colab",
      analysis_owner: `colab:${jobId}`,
      created_at: createdAt,
    });

    (async () => {
      try {
        const result = await runSingleAttempt({
          jobId,
          vodId: resolvedVodId,
          vodPath: resolvedVodPath,
          jobDir,
          forceNewRuntime: false,
          cancelState,
          reattach: {
            runtimeName: session.runtime_name,
            sessionName: session.session_name,
            runtimeId: session.runtime_id || null,
          },
        });
        reportJobOutcome({
          jobId,
          vodId: resolvedVodId,
          vodPath: resolvedVodPath,
          jobDir,
          createdAt,
          canceled: !!(result && result.canceled),
        });
      } catch (err) {
        reportJobOutcome({
          jobId,
          vodId: resolvedVodId,
          vodPath: resolvedVodPath,
          jobDir,
          createdAt,
          error: err,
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

  // Any live job regardless of VOD, for the logout guard and the stale
  // RUNNING reconciliation (colabIpc / vodIpc read this, not renderer state).
  function getAnyActiveJob() {
    for (const [jobId, state] of activeJobs.entries()) {
      if (state) return { jobId, vodId: state.vodId, backend: "mcp" };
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
    reattachColabJob,
    resetHeartbeatBaselines,
    cancelColabJob,
    getActiveJobForVod,
    getAnyActiveJob,
    isJobActive,
    runPythonWorker,
  };
}

module.exports = {
  MAX_COLAB_SLICE_DURATION_SEC,
  PIPELINE_STALE_AFTER_MS,
  DISK_HEADROOM_BYTES,
  createHeartbeatTracker,
  PROBE_PIPELINE_STATE_CODE,
  probeMcpPipelineState,
  parseLaunchRuntimeId,
  checkFreeSpace,
  assertFreeSpace,
  formatBytes,
  resolveSliceDurationSec,
  resolveNotebookCommit,
  buildErrorHint,
  writeColabCheckpoint,
  runPythonWorker,
  createColabAnalysisRunner,
};
