"use strict";

// Phase 2 durability: the reconciler.
//
// Replaces the old guessing (UI reads component state, listAnalysisJobs
// reconciles RUNNING to UNKNOWN only at read time) with one function,
// reconcileColabJob(jobId), that derives the true job state from durable
// sources in this order:
//   1. Runner registry (live activeJobs on either backend).
//   2. Checkpoint manifest (<jobDir>/colab_checkpoints.json) plus
//      checkpoint.json plus local stage artifacts.
//   3. Session record (last_seen_at, last_heartbeat_at, runtime_id).
//   4. A live state probe ONLY when durable sources disagree or are
//      stale, and only on explicit user action (Retry / Re-attach) or on
//      app startup for jobs that were RUNNING. Never a background probe
//      loop. Probing lives in confirmReattach, not in reconcileColabJob.
//
// The reconciler never writes. It derives at read time, so a list call
// cannot mutate checkpoints and a derived state is recomputed from live
// state on every call.

const fsDefault = require("fs");
const pathDefault = require("path");
const { sanitizeSessionName } = require("./cliClient");
const { sanitizeColabErrorMessage } = require("./mcpClient");
const { readSessionRecord } = require("./sessionRecord");

const JOB_ID_PATTERN = /^job_[A-Za-z0-9_-]+$/;
const JOB_DIR_PATTERN = /^job_[A-Za-z0-9_-]+$/;

// A heartbeat or sighting newer than this counts as fresh: the pipeline
// heartbeat contract (spec Section 3.9) treats 300 s without an update as
// stale, so the same window separates a detached live job from an orphan.
const HEARTBEAT_FRESH_MS = 300_000;

const HEALTH = Object.freeze({
  HEALTHY: "HEALTHY",
  DEGRADED: "DEGRADED",
  RESTARTED: "RESTARTED",
  DEAD: "DEAD",
  ORPHANED: "ORPHANED",
  UNKNOWN: "UNKNOWN",
});

const STAGE_ORDER = ["transcribing", "analyzing", "validating", "done"];

const RECOVERY_NOTICE =
  "This job was still marked RUNNING when the app restarted, but no live analysis job was found for it. Its outcome is unknown: start a new analysis to replace it.";

function readJsonQuiet(fsApi, filePath) {
  try {
    return JSON.parse(fsApi.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function readManifest(fsApi, jobDir, pathApi) {
  const parsed = readJsonQuiet(fsApi, pathApi.join(jobDir, "colab_checkpoints.json"));
  return Array.isArray(parsed) ? parsed : [];
}

function manifestEntryFor(entries, fileName) {
  const list = Array.isArray(entries) ? entries : [];
  return (
    list.find(
      (e) => e && typeof e.artifact === "string" && e.artifact.split("/").pop() === fileName,
    ) || null
  );
}

function verifiedStageNames(entries) {
  const names = [];
  for (const fileName of ["whisper.json", "qwen_raw.json", "candidates.json", ".done"]) {
    const entry = manifestEntryFor(entries, fileName);
    if (entry && entry.verified === true && typeof entry.stage === "string") {
      names.push(entry.stage);
    }
  }
  return names;
}

// Latest verified stage in pipeline order, or null when nothing verified.
// .done contents are checked, not just existence: only a manifest entry
// verified by the runner (JSON shape plus job_id rules) counts, so a
// present-but-unverified .done never marks a stage done.
function lastVerifiedStage(entries) {
  const verified = verifiedStageNames(entries);
  let latest = null;
  for (const stage of verified) {
    if (latest === null || STAGE_ORDER.indexOf(stage) > STAGE_ORDER.indexOf(latest)) {
      latest = stage;
    }
  }
  return latest;
}

// Pure resume-stage derivation from verified manifest entries, mirroring
// the CLI runner deriveResumeStage: candidates.json verified means
// validate, else a COMPLETE qwen_raw.json verified means validate, else
// whisper.json verified (or a partial qwen_raw.json, whose finished
// slices analyze reuses) means analyze, else transcribe from scratch.
// A partial qwen_raw.json must never derive validate.
function deriveRetryStage(entries) {
  const verified = (fileName) => {
    const entry = manifestEntryFor(entries, fileName);
    return !!entry && entry.verified === true;
  };
  if (verified("candidates.json")) return "validate";
  const qwen = manifestEntryFor(entries, "qwen_raw.json");
  if (qwen && qwen.verified === true && qwen.complete !== false) return "validate";
  if (verified("whisper.json")) return "analyze";
  if (qwen && qwen.verified === true) return "analyze";
  return "transcribe";
}

// Design decision D-1: MCP checkpoints carry no backend field; absent
// backend plus source "colab" means "mcp". A checkpoint with no source
// and no backend has no provable backend, so null (UNKNOWN), never a guess.
function resolveBackend(checkpoint) {
  if (checkpoint && typeof checkpoint.backend === "string" && checkpoint.backend) {
    return checkpoint.backend;
  }
  if (checkpoint && checkpoint.source === "colab") return "mcp";
  return null;
}

// Valid outputs on disk: candidate_highlights.json and review_state.json
// both exist and parse to the expected shapes. This is the crash window
// between import finishing and COMPLETED being written: valid outputs
// prove the job finished even though no terminal checkpoint exists.
function readValidOutputs(fsApi, jobDir, pathApi) {
  const candidates = readJsonQuiet(fsApi, pathApi.join(jobDir, "candidate_highlights.json"));
  const reviewState = readJsonQuiet(fsApi, pathApi.join(jobDir, "review_state.json"));
  const hasCandidateResults =
    candidates !== null &&
    ((typeof candidates === "object" &&
      !Array.isArray(candidates) &&
      Array.isArray(candidates.candidates)) ||
      Array.isArray(candidates));
  const reviewValid =
    reviewState !== null && typeof reviewState === "object" && !Array.isArray(reviewState);
  return {
    valid: hasCandidateResults && reviewValid,
    hasCandidateResults,
    hasReviewState: reviewValid,
  };
}

function parseTimeMs(value) {
  if (typeof value !== "string" || !value) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Derive the reconciled state of one Colab job from durable sources.
 * Pure read, no probe, no writes. deps: { fs, path, cacheDir, isJobLive,
 * getActiveJob, nowFn }. isJobLive(jobId) and getActiveJob(jobId) are the
 * live-registry lookups; when absent the job is treated as not live.
 */
function reconcileColabJob(jobId, deps = {}) {
  if (typeof jobId !== "string" || !JOB_ID_PATTERN.test(jobId)) {
    throw new Error(`Invalid job ID: ${jobId}`);
  }
  const fsApi = deps.fs || fsDefault;
  const pathApi = deps.path || pathDefault;
  const cacheDir = deps.cacheDir;
  if (typeof cacheDir !== "string" || !cacheDir) {
    throw new Error("reconcileColabJob requires a cacheDir");
  }
  const nowMs = typeof deps.nowFn === "function" ? deps.nowFn() : Date.now();
  const jobDir = pathApi.join(cacheDir, jobId);

  const checkpoint = readJsonQuiet(fsApi, pathApi.join(jobDir, "checkpoint.json"));
  const checkpointValid =
    checkpoint !== null &&
    typeof checkpoint === "object" &&
    !Array.isArray(checkpoint) &&
    typeof checkpoint.status === "string" &&
    checkpoint.status.length > 0;
  const checkpointStatus = checkpointValid ? checkpoint.status : null;
  const manifest = readManifest(fsApi, jobDir, pathApi);
  const { record: session, error: sessionError } = readSessionRecord(fsApi, jobDir, pathApi);
  const outputs = readValidOutputs(fsApi, jobDir, pathApi);
  const backend = resolveBackend(checkpointValid ? checkpoint : null);
  const verifiedStages = verifiedStageNames(manifest);
  const lastStage = lastVerifiedStage(manifest);
  const retryStage = deriveRetryStage(manifest);
  const retryFromScratch = retryStage === "transcribe";

  let live;
  try {
    live = typeof deps.isJobLive === "function" ? deps.isJobLive(jobId) === true : false;
  } catch {
    live = false;
  }
  let activeJob;
  try {
    activeJob =
      typeof deps.getActiveJob === "function" ? deps.getActiveJob(jobId) : null;
  } catch {
    activeJob = null;
  }
  if (activeJob) live = true;

  const sessionSummary = session
    ? {
        present: true,
        corrupt: false,
        backend: typeof session.backend === "string" ? session.backend : null,
        runtimeId: typeof session.runtime_id === "string" ? session.runtime_id : null,
        sessionName: typeof session.session_name === "string" ? session.session_name : null,
        runtimeName: typeof session.runtime_name === "string" ? session.runtime_name : null,
        attempt: typeof session.attempt === "number" ? session.attempt : null,
        lastSeenAt: typeof session.last_seen_at === "string" ? session.last_seen_at : null,
        lastHeartbeatAt:
          typeof session.last_heartbeat_at === "string" ? session.last_heartbeat_at : null,
        lastStage: typeof session.last_stage === "string" ? session.last_stage : null,
        analysisOwner:
          typeof session.analysis_owner === "string" ? session.analysis_owner : null,
      }
    : { present: false, corrupt: sessionError === "corrupt" };

  // Re-attach is possible only when a runtime identity exists to probe
  // against: a CLI session name is re-derivable from the jobId, an MCP
  // job needs the persisted names in the session record. A missing or
  // corrupt record means no re-attach, never a guess.
  const cliSessionName = sanitizeSessionName(jobId);
  const sessionName =
    (session && typeof session.session_name === "string" && session.session_name) ||
    (backend === "cli-wsl" ? cliSessionName : null);
  const reattachOffer = Boolean(sessionName) && session !== null;
  const result = {
    jobId,
    vodId:
      checkpointValid && typeof checkpoint.vod_id === "string" ? checkpoint.vod_id : null,
    source: checkpointValid && typeof checkpoint.source === "string" ? checkpoint.source : null,
    backend,
    status: "UNKNOWN",
    health: HEALTH.UNKNOWN,
    active: live,
    hasCandidateResults: outputs.hasCandidateResults,
    needsRecovery: false,
    errorMessage: null,
    lastVerifiedStage: lastStage,
    verifiedStages,
    retryFromStage: retryStage,
    retryFromScratch,
    derivedCompleted: false,
    derivedProvenance: null,
    canReattach: false,
    reattachOffer,
    reattachNeedsProbe: false,
    reattachSessionName: reattachOffer ? sessionName : null,
    orphaned: false,
    sessionRecord: sessionSummary,
  };

  // 1. A live runner job wins for "in progress" display. A live job
  // never offers re-attach: the session is already owned in this
  // process, so there is nothing to resume polling against.
  if (live) {
    result.status = "RUNNING";
    result.health = HEALTH.HEALTHY;
    result.needsRecovery = false;
    result.reattachOffer = false;
    result.reattachNeedsProbe = false;
    result.reattachSessionName = null;
    return result;
  }

  // 2. Terminal checkpoints stand as written. A terminal job never
  // offers re-attach: there is no running session left to resume.
  if (checkpointStatus === "COMPLETED") {
    // COMPLETED stays COMPLETED even if outputs are later missing (the
    // user may have deleted them). Surface the missing outputs, do not
    // downgrade the status.
    result.status = "COMPLETED";
    result.health = HEALTH.HEALTHY;
    result.needsRecovery = false;
    result.reattachOffer = false;
    result.reattachNeedsProbe = false;
    result.reattachSessionName = null;
    return result;
  }
  if (checkpointStatus === "CANCELED") {
    result.status = "CANCELED";
    result.health = HEALTH.UNKNOWN;
    result.needsRecovery = false;
    result.reattachOffer = false;
    result.reattachNeedsProbe = false;
    result.reattachSessionName = null;
    return result;
  }
  if (checkpointStatus === "FAILED") {
    result.status = "FAILED";
    result.health = HEALTH.UNKNOWN;
    result.needsRecovery = false;
    // Legacy checkpoints can carry a raw traceback in error_message;
    // only the plain sentence is ever surfaced.
    result.errorMessage = sanitizeColabErrorMessage(checkpoint.error_message, {
      backend,
      source: checkpoint.source,
    });
    result.reattachOffer = false;
    result.reattachNeedsProbe = false;
    result.reattachSessionName = null;
    return result;
  }

  // 3. A status the reconciler does not own (local PAUSED, PARTIAL,
  // COMPLETED_EMPTY): pass it through unchanged, never reinterpret it.
  // A PAUSED job with valid outputs stays PAUSED so the user can resume
  // it; only RUNNING (or a missing/corrupt checkpoint) reaches the
  // derived-COMPLETED rule below.
  if (checkpointStatus && checkpointStatus !== "RUNNING") {
    result.status = checkpointStatus;
    result.health = HEALTH.UNKNOWN;
    result.needsRecovery = false;
    result.errorMessage = sanitizeColabErrorMessage(checkpoint.error_message, {
      backend,
      source: checkpoint.source,
    });
    result.reattachOffer = false;
    result.reattachNeedsProbe = false;
    result.reattachSessionName = null;
    return result;
  }

  // 4. RUNNING (or a missing/corrupt checkpoint) with valid outputs on
  // disk derives COMPLETED, with a provenance note that the status was
  // derived, not checkpointed.
  if (outputs.valid) {
    result.status = "COMPLETED";
    result.health = HEALTH.UNKNOWN;
    result.derivedCompleted = true;
    result.derivedProvenance =
      "Status derived from valid outputs on disk (candidate_highlights.json and review_state.json); no terminal checkpoint was written.";
    result.needsRecovery = false;
    result.reattachOffer = false;
    result.reattachNeedsProbe = false;
    result.reattachSessionName = null;
    return result;
  }

  // 5. No live runner, no terminal checkpoint, no valid outputs. The
  // session record decides between a detached live job (fresh heartbeat,
  // offer re-attach after a probe) and an orphan (stale heartbeat).
  if (!checkpointValid) {
    result.status = "UNKNOWN";
    result.health = HEALTH.UNKNOWN;
    result.needsRecovery = true;
    result.errorMessage =
      "This analysis job record could not be read (missing or corrupt checkpoint). Start a new analysis from the menu to replace it.";
    result.reattachOffer = false;
    result.reattachNeedsProbe = false;
    result.reattachSessionName = null;
    return result;
  }

  const lastHeartbeatMs = session ? parseTimeMs(session.last_heartbeat_at) : null;
  const lastSeenMs = session ? parseTimeMs(session.last_seen_at) : null;
  const freshestMs = Math.max(lastHeartbeatMs || 0, lastSeenMs || 0);
  const fresh = freshestMs > 0 && nowMs - freshestMs <= HEARTBEAT_FRESH_MS;
  const stageNote = lastStage
    ? ` Last verified stage: ${lastStage}; Retry resumes from ${retryStage}.`
    : " No verified stage artifacts exist; Retry restarts from scratch.";

  if (session && fresh) {
    // Detached live candidate: the runtime was seen recently but no
    // runner owns the job in this process (app restarted). Offer
    // re-attach, but only after a state probe confirms the runtime id
    // matches the session record (confirmReattach).
    result.status = "RUNNING";
    result.health = HEALTH.UNKNOWN;
    result.needsRecovery = true;
    result.reattachNeedsProbe = reattachOffer;
    result.errorMessage =
      `This Colab job is detached: the runtime was seen recently but no live analysis job owns it in this process.${stageNote} Re-attach resumes polling the same session after a probe confirms the runtime identity.`;
    return result;
  }

  if (session) {
    // Stale heartbeat, session identity still on disk: the runtime may
    // still be running out there (orphan). Surface it, ask before
    // stopping anything, never stop silently.
    result.status = "UNKNOWN";
    result.health = HEALTH.ORPHANED;
    result.orphaned = true;
    result.needsRecovery = true;
    result.reattachNeedsProbe = reattachOffer;
    result.errorMessage = `${RECOVERY_NOTICE}${stageNote} A runtime may still be running for this job; confirm before stopping it.`;
    return result;
  }

  result.status = "UNKNOWN";
  result.health = HEALTH.UNKNOWN;
  result.needsRecovery = true;
  result.reattachNeedsProbe = false;
  result.errorMessage = `${RECOVERY_NOTICE}${stageNote}`;
  return result;
}

/**
 * Reconcile every job whose checkpoint still says RUNNING (app startup).
 * Returns one reconciled result per such job. Never silently marks a job
 * FAILED or COMPLETED: a derived COMPLETED carries its provenance note
 * and the caller must surface it, not apply it quietly.
 */
function reconcileStartupJobs(deps = {}) {
  const fsApi = deps.fs || fsDefault;
  const pathApi = deps.path || pathDefault;
  const cacheDir = deps.cacheDir;
  if (typeof cacheDir !== "string" || !cacheDir || !fsApi.existsSync(cacheDir)) return [];
  let entries;
  try {
    entries = fsApi.readdirSync(cacheDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const results = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !JOB_DIR_PATTERN.test(entry.name)) continue;
    const checkpoint = readJsonQuiet(
      fsApi,
      pathApi.join(cacheDir, entry.name, "checkpoint.json"),
    );
    if (!checkpoint || checkpoint.status !== "RUNNING") continue;
    try {
      results.push(reconcileColabJob(entry.name, deps));
    } catch {
      // One unreadable job must not block the rest of startup.
    }
  }
  return results;
}

/**
 * Confirm a re-attach with a live state probe. deps.probe is an injected
 * async function ({ jobId, sessionName, runtimeName, backend }) that
 * returns { alive, runtimeId, hasOutputs } or null when inconclusive.
 * Confirmed only when the probe proves the session alive AND the runtime
 * id matches the session record. Fail closed on every other outcome:
 * a mismatch means the runtime was replaced (RESTARTED), a dead session
 * means DEAD, anything inconclusive stays UNKNOWN.
 */
async function confirmReattach(jobId, deps = {}) {
  if (typeof jobId !== "string" || !JOB_ID_PATTERN.test(jobId)) {
    throw new Error(`Invalid job ID: ${jobId}`);
  }
  const fsApi = deps.fs || fsDefault;
  const pathApi = deps.path || pathDefault;
  const cacheDir = deps.cacheDir;
  if (typeof cacheDir !== "string" || !cacheDir) {
    throw new Error("confirmReattach requires a cacheDir");
  }
  const jobDir = pathApi.join(cacheDir, jobId);
  const { record: session } = readSessionRecord(fsApi, jobDir, pathApi);
  const checkpoint = readJsonQuiet(fsApi, pathApi.join(jobDir, "checkpoint.json"));
  const backend = resolveBackend(checkpoint);
  const base = { jobId, backend, confirmed: false, reason: null, health: HEALTH.UNKNOWN, runtimeId: null };
  if (!session) {
    return { ...base, reason: "no-session-record" };
  }
  const sessionName =
    (typeof session.session_name === "string" && session.session_name) ||
    (backend === "cli-wsl" ? sanitizeSessionName(jobId) : null);
  if (!sessionName) {
    return { ...base, reason: "no-session-identity" };
  }
  if (typeof deps.probe !== "function") {
    return { ...base, reason: "no-probe" };
  }
  let probe;
  try {
    probe = await deps.probe({
      jobId,
      sessionName,
      runtimeName: typeof session.runtime_name === "string" ? session.runtime_name : null,
      backend,
    });
  } catch {
    probe = null;
  }
  if (!probe || typeof probe !== "object") {
    return { ...base, reason: "probe-inconclusive" };
  }
  if (probe.alive === false) {
    return { ...base, reason: "runtime-dead", health: HEALTH.DEAD, runtimeId: probe.runtimeId || null };
  }
  if (probe.alive !== true) {
    return { ...base, reason: "probe-inconclusive", runtimeId: probe.runtimeId || null };
  }
  const recordRuntimeId =
    typeof session.runtime_id === "string" && session.runtime_id ? session.runtime_id : null;
  const probeRuntimeId =
    typeof probe.runtimeId === "string" && probe.runtimeId ? probe.runtimeId : null;
  if (!recordRuntimeId) {
    // No runtime id was captured at launch, so no match can be confirmed.
    return { ...base, reason: "runtime-id-unverifiable", runtimeId: probeRuntimeId };
  }
  if (!probeRuntimeId) {
    return { ...base, reason: "runtime-id-unverifiable", runtimeId: null };
  }
  if (probeRuntimeId !== recordRuntimeId) {
    return {
      ...base,
      reason: "runtime-id-mismatch",
      health: HEALTH.RESTARTED,
      runtimeId: probeRuntimeId,
    };
  }
  return {
    ...base,
    confirmed: true,
    reason: "runtime-id-match",
    health: HEALTH.HEALTHY,
    runtimeId: probeRuntimeId,
    sessionName,
  };
}

module.exports = {
  HEALTH,
  HEARTBEAT_FRESH_MS,
  reconcileColabJob,
  reconcileStartupJobs,
  confirmReattach,
  resolveBackend,
  deriveRetryStage,
  lastVerifiedStage,
};
