"use strict";

// Media copy auto-clean after a verified render archive. Every gate
// must pass, otherwise nothing is deleted: toggle on, archive result
// ok, every render entry verified, the job maps to exactly one VOD,
// the VOD is copy mode with its file inside the media dir, and no
// other job for the same VOD still needs the media copy.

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

function jobVodId(fs, path, analysisRoot, jobId) {
  for (const name of ["checkpoint.json", "worker_args.json"]) {
    const doc = readJson(fs, path.join(analysisRoot, jobId, name));
    if (doc && typeof doc.vod_id === "string" && doc.vod_id) return doc.vod_id;
  }
  return null;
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
  const reg = opts.loadRegistry();
  const record = (reg.vods || []).find((vod) => vod.id === vodId);
  if (!record) return skip("vod-record-missing");
  if (importModeOf(record) !== "copy") return skip("reference-mode");
  if (record.mediaCleanedAt) return skip("already-cleaned");
  const mediaPath = resolveVodMediaPath(record, mediaDir, path);
  if (!mediaPath || !isInsideDir(mediaPath, mediaDir, path)) {
    return skip("media-path-outside-media-dir");
  }
  // Another job for the same VOD without a verified render archive
  // may still need the media copy for review or render.
  let jobDirs;
  try {
    jobDirs = fs.readdirSync(analysisRoot, { withFileTypes: true });
  } catch {
    jobDirs = [];
  }
  for (const entry of jobDirs) {
    if (!entry.isDirectory() || entry.name === jobId) continue;
    if (jobVodId(fs, path, analysisRoot, entry.name) !== vodId) continue;
    const hasHandoff = fs.existsSync(
      path.join(analysisRoot, entry.name, "render_handoff.json"),
    );
    if (hasHandoff && !manifestRenderVerified(fs, path, analysisRoot, entry.name)) {
      return skip("other-job-needs-media");
    }
  }
  if (!fs.existsSync(mediaPath)) return skip("media-copy-missing");
  fs.rmSync(mediaPath, { force: true });
  record.mediaCleanedAt = (opts.now ? opts.now() : new Date()).toISOString();
  record.mediaCleanedByJobId = jobId;
  opts.saveRegistry(reg);
  return { cleaned: true, vodId, mediaPath };
}

module.exports = { maybeCleanMediaCopy, jobVodId, manifestRenderVerified };
