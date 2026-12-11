"use strict";

// Phase 2 durability: one per-VOD analysis owner.
//
// Today the duplicate guards are backend-specific, so a local and a Colab
// analysis can run concurrently for the same VOD. The lock is a single
// analysisOwner per vodId ("local" or "colab:<jobId>"), recorded in the
// checkpoint and in the session record and checked by both Colab runners
// and the local worker start path before start. Starting a second analysis
// for the same VOD while one is live is rejected with ALREADY_RUNNING,
// regardless of backend.
//
// Liveness is always verified, never assumed from a checkpoint alone: a
// RUNNING checkpoint with no live job is stale (app restart, quit, crash)
// and does not block a new start. When no liveness function is supplied,
// only the live registries count and the checkpoint scan is skipped, so
// an unwired caller keeps the old local-only behavior instead of blocking
// on stale checkpoints.

const fsDefault = require("fs");
const pathDefault = require("path");
const { readSessionRecord } = require("./sessionRecord");

const JOB_DIR_PATTERN = /^job_[A-Za-z0-9_-]+$/;

function readJsonQuiet(fsApi, filePath) {
  try {
    return JSON.parse(fsApi.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

/**
 * Find the live analysis owner for a VOD, or null when none is live.
 * Checks, in order: the local worker registry (isLocalLive), then every
 * job dir whose checkpoint says RUNNING for this VOD and whose job is
 * still live according to isJobLive. A stale RUNNING checkpoint (no live
 * job) is skipped, never treated as an owner.
 */
function findAnalysisOwner({
  fs = fsDefault,
  path = pathDefault,
  cacheDir,
  vodId,
  isJobLive,
  isLocalLive,
} = {}) {
  if (typeof vodId !== "string" || !vodId) return null;

  if (typeof isLocalLive === "function") {
    let localJobId;
    try {
      localJobId = isLocalLive(vodId);
    } catch {
      localJobId = null;
    }
    if (localJobId) return "local";
  }

  if (
    typeof cacheDir !== "string" ||
    !cacheDir ||
    typeof isJobLive !== "function" ||
    !fs.existsSync(cacheDir)
  ) {
    return null;
  }

  let entries;
  try {
    entries = fs.readdirSync(cacheDir, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || !JOB_DIR_PATTERN.test(entry.name)) continue;
    const jobDir = path.join(cacheDir, entry.name);
    const checkpoint = readJsonQuiet(fs, path.join(jobDir, "checkpoint.json"));
    if (!checkpoint || checkpoint.vod_id !== vodId) continue;
    if (checkpoint.status !== "RUNNING") continue;
    let live;
    try {
      live = isJobLive(entry.name) === true;
    } catch {
      live = false;
    }
    if (!live) continue;
    if (typeof checkpoint.analysis_owner === "string" && checkpoint.analysis_owner) {
      return checkpoint.analysis_owner;
    }
    const { record: session } = readSessionRecord(fs, jobDir, path);
    if (session && typeof session.analysis_owner === "string" && session.analysis_owner) {
      return session.analysis_owner;
    }
    return checkpoint.source === "colab" ? `colab:${entry.name}` : "local";
  }
  return null;
}

/**
 * Build an ALREADY_RUNNING error for a second start attempt. The error
 * carries code ALREADY_RUNNING so IPC and UI layers can match on it
 * without parsing the message.
 */
function buildAlreadyRunningError(owner, vodId) {
  const err = new Error(
    `An analysis is already running for this VOD (owner: ${owner}, vod: ${vodId}). Wait for it to finish or cancel it first.`,
  );
  err.code = "ALREADY_RUNNING";
  return err;
}

/**
 * Build the owner-checker closure shared by the Colab runners (via
 * colabIpc) and the local worker start path (via main.js). The registry
 * and runner getters are read at call time, so the checker stays correct
 * after all IPC modules register.
 */
function createAnalysisOwnerChecker({ fs, path, cacheDir, registry, getCliRunner, getMcpRunner }) {
  return (vodId) =>
    findAnalysisOwner({
      fs,
      path,
      cacheDir,
      vodId,
      isJobLive: (jobId) => {
        for (const getRunner of [getCliRunner, getMcpRunner]) {
          try {
            const runner = typeof getRunner === "function" ? getRunner() : null;
            if (runner && typeof runner.isJobActive === "function" && runner.isJobActive(jobId)) {
              return true;
            }
          } catch {
            // A runner probe failure means "not proven live": keep checking.
          }
        }
        return false;
      },
      isLocalLive: (id) => {
        try {
          if (!registry || typeof registry.getActiveJobIdForVod !== "function") return null;
          const jobId = registry.getActiveJobIdForVod(id);
          if (!jobId) return null;
          const worker = registry.getWorker(jobId);
          return registry.isProcessLive(worker) ? jobId : null;
        } catch {
          return null;
        }
      },
    });
}

module.exports = {
  findAnalysisOwner,
  buildAlreadyRunningError,
  createAnalysisOwnerChecker,
};
