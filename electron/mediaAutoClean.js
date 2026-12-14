"use strict";

// Media copy auto-clean after a verified render archive. Every gate
// must pass, otherwise nothing is deleted: toggle on, archive result
// ok, every render entry verified, the job maps to exactly one VOD,
// the VOD is copy mode with its file inside the media dir, and no
// other job referencing the same VOD still needs the media copy.
//
// Crash-safe order: record the clean intent in the registry and save
// it BEFORE deleting, delete, then record completion and save again.
// A crash anywhere leaves a state the next run can finish or report,
// never a deleted file the registry thinks still exists.

const fsDefault = require("fs");
const pathDefault = require("path");
const { importModeOf, resolveVodMediaPath } = require("./vodMedia");
const { isInsideDir } = require("./appSettings");

function readJson(fs, file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

// Returns { vodId } when a job references a VOD, { unknown: true }
// when the job has analysis metadata but no readable vod_id (it may
// reference this VOD, so it blocks), or {} for a job dir with no
// analysis metadata at all.
function jobVodReference(fs, path, analysisRoot, jobId) {
  let sawMetadata = false;
  for (const name of ["checkpoint.json", "worker_args.json", "render_handoff.json"]) {
    const file = path.join(analysisRoot, jobId, name);
    if (!fs.existsSync(file)) continue;
    sawMetadata = true;
    const doc = readJson(fs, file);
    if (doc && typeof doc.vod_id === "string" && doc.vod_id) {
      return { vodId: doc.vod_id };
    }
  }
  return sawMetadata ? { unknown: true } : {};
}

function jobVodId(fs, path, analysisRoot, jobId) {
  return jobVodReference(fs, path, analysisRoot, jobId).vodId || null;
}

function manifestRenderVerified(fs, path, analysisRoot, jobId) {
  const doc = readJson(fs, path.join(analysisRoot, jobId, "archive_state.json"));
  if (!doc || !Array.isArray(doc.files)) return false;
  const renders = doc.files.filter((entry) => entry.kind === "render");
  return (
    renders.length > 0 &&
    renders.every((entry) => entry.status === "verified")
  );
}

function maybeCleanMediaCopy(opts = {}) {
  const fs = opts.fs || fsDefault;
  const path = opts.path || pathDefault;
  const { jobId, archiveResult, analysisRoot, mediaDir } = opts;
  const skip = (reason) => ({ cleaned: false, reason });
  if (opts.enabled !== true) return skip("disabled");
  if (!archiveResult || archiveResult.ok !== true) return skip("archive-not-ok");
  const manifest = archiveResult.manifest;
  const renders =
    manifest && Array.isArray(manifest.files)
      ? manifest.files.filter((entry) => entry.kind === "render")
      : [];
  if (renders.length === 0 || !renders.every((e) => e.status === "verified")) {
    return skip("renders-not-verified");
  }
  const vodId = jobVodId(fs, path, analysisRoot, jobId);
  if (!vodId) return skip("job-vod-mapping-unknown");
  let reg;
  try {
    reg = opts.loadRegistry();
  } catch {
    return skip("registry-load-failed");
  }
  const record = (reg.vods || []).find((vod) => vod.id === vodId);
  if (!record) return skip("vod-record-missing");
  if (importModeOf(record) !== "copy") return skip("reference-mode");
  if (record.mediaCleanedAt) return skip("already-cleaned");
  const mediaPath = resolveVodMediaPath(record, mediaDir, path);
  if (!mediaPath || !isInsideDir(mediaPath, mediaDir, path)) {
    return skip("media-path-outside-media-dir");
  }
  // Another registry record pointing at the same media file still
  // needs it, even if this VOD's renders are archived.
  const samePath = (reg.vods || []).some(
    (vod) =>
      vod.id !== vodId &&
      resolveVodMediaPath(vod, mediaDir, path) === mediaPath &&
      !vod.mediaCleanedAt,
  );
  if (samePath) return skip("other-vod-record-needs-media");
  // Any other job referencing this VOD blocks the clean unless its
  // own renders are verified in Drive. Handoff presence is not the
  // test: analysis and review need the media copy too. A job whose
  // VOD mapping cannot be read also blocks, fail closed.
  let jobDirs;
  try {
    jobDirs = fs.readdirSync(analysisRoot, { withFileTypes: true });
  } catch {
    return skip("analysis-root-unreadable");
  }
  for (const entry of jobDirs) {
    if (!entry.isDirectory() || entry.name === jobId) continue;
    const reference = jobVodReference(fs, path, analysisRoot, entry.name);
    if (reference.unknown) return skip("other-job-mapping-unknown");
    if (reference.vodId !== vodId) continue;
    if (!manifestRenderVerified(fs, path, analysisRoot, entry.name)) {
      return skip("other-job-needs-media");
    }
  }
  const mediaExists = fs.existsSync(mediaPath);
  if (!mediaExists && !record.mediaCleanPendingAt) {
    return skip("media-copy-missing");
  }
  if (mediaExists) {
    // Identity guard: the file on disk must still be the imported
    // copy (size recorded at import) before it is deleted.
    const expectedSize =
      typeof record.sourceSize === "number"
        ? record.sourceSize
        : record.meta && typeof record.meta.fileSize === "number"
          ? record.meta.fileSize
          : null;
    if (expectedSize !== null) {
      let stat;
      try {
        stat = fs.statSync(mediaPath);
      } catch {
        return skip("media-copy-unreadable");
      }
      if (!stat.isFile() || stat.size !== expectedSize) {
        return skip("media-copy-changed");
      }
    }
  }

  const nowIso = () => (opts.now ? opts.now() : new Date()).toISOString();
  // Step 1: persist intent. If this save fails, nothing is deleted.
  if (!record.mediaCleanPendingAt) {
    record.mediaCleanPendingAt = nowIso();
    record.mediaCleanPendingByJobId = jobId;
    try {
      opts.saveRegistry(reg);
    } catch {
      delete record.mediaCleanPendingAt;
      delete record.mediaCleanPendingByJobId;
      return skip("registry-save-failed");
    }
  }
  // Step 2: delete. A failure leaves the pending intent recorded so
  // the state is visible and a later run can retry.
  if (mediaExists) {
    try {
      fs.rmSync(mediaPath, { force: true });
    } catch {
      return skip("media-delete-failed");
    }
    if (fs.existsSync(mediaPath)) return skip("media-delete-failed");
  }
  // Step 3: persist completion. If this save fails the file is gone
  // but the pending intent remains, and the next run finalizes the
  // record without needing the file.
  record.mediaCleanedAt = nowIso();
  record.mediaCleanedByJobId = jobId;
  delete record.mediaCleanPendingAt;
  delete record.mediaCleanPendingByJobId;
  try {
    opts.saveRegistry(reg);
  } catch {
    return { cleaned: true, vodId, mediaPath, registryFinalizeFailed: true };
  }
  return { cleaned: true, vodId, mediaPath };
}

module.exports = { maybeCleanMediaCopy, jobVodId, jobVodReference, manifestRenderVerified };
