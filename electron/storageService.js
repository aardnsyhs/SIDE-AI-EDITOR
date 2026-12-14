"use strict";

// Local storage overview for the Storage page: category sizes and
// per-job local versus Drive state, derived from the filesystem and
// each job archive_state.json manifest. Read-only, never deletes.

const fsDefault = require("fs");
const pathDefault = require("path");
const { ARCHIVE_MANIFEST_FILE } = require("./colab/driveArchive");

const JOB_ID_PATTERN = /^job_[A-Za-z0-9_-]+$/;

function dirSize(fs, path, dir) {
  let bytes = 0;
  let files = 0;
  if (!dir || !fs.existsSync(dir)) return { bytes, files };
  const walk = (current) => {
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const target = path.join(current, entry.name);
      if (entry.isDirectory()) {
        walk(target);
      } else if (entry.isFile()) {
        try {
          bytes += fs.statSync(target).size;
          files += 1;
        } catch {
          // A file removed mid-scan counts as zero, not an error.
        }
      }
    }
  };
  walk(dir);
  return { bytes, files };
}

function readManifest(fs, path, analysisRoot, jobId) {
  const file = path.join(analysisRoot, jobId, ARCHIVE_MANIFEST_FILE);
  try {
    if (!fs.existsSync(file)) return null;
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return {
      updated_at: parsed.updated_at || null,
      last_error: parsed.last_error || null,
      files: Array.isArray(parsed.files) ? parsed.files : [],
    };
  } catch {
    return null;
  }
}

function listJobIds(fs, root) {
  if (!root || !fs.existsSync(root)) return [];
  try {
    return fs
      .readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && JOB_ID_PATTERN.test(entry.name))
      .map((entry) => entry.name);
  } catch {
    return [];
  }
}

function scanStorage(opts = {}) {
  const fs = opts.fs || fsDefault;
  const path = opts.path || pathDefault;
  const paths = opts.paths || {};
  const rendersDir =
    typeof opts.getRendersDir === "function"
      ? opts.getRendersDir()
      : paths.RENDERS_DIR;
  const categories = [
    { key: "media", label: "Media copies", dir: paths.MEDIA_DIR },
    { key: "analysis", label: "Analysis artifacts", dir: paths.ANALYSIS_CACHE_DIR },
    { key: "renders", label: "Renders (active folder)", dir: rendersDir },
    { key: "thumbnails", label: "Thumbnails", dir: paths.THUMB_DIR },
  ].map((cat) => ({ ...cat, ...dirSize(fs, path, cat.dir) }));

  // Small registry and settings files, reported separately so the
  // category total stays honest about what cleanup can reclaim.
  let registryBytes = 0;
  for (const name of ["vod-registry.json", "colab-settings.json"]) {
    const file = paths.DATA_DIR ? path.join(paths.DATA_DIR, name) : null;
    try {
      if (file && fs.existsSync(file)) registryBytes += fs.statSync(file).size;
    } catch {
      // Missing registry counts as zero.
    }
  }
  categories.push({
    key: "registry",
    label: "Registry and settings",
    dir: paths.DATA_DIR || null,
    bytes: registryBytes,
    files: registryBytes > 0 ? 1 : 0,
  });

  const jobIds = new Set([
    ...listJobIds(fs, paths.ANALYSIS_CACHE_DIR),
    ...listJobIds(fs, rendersDir),
  ]);
  const jobs = Array.from(jobIds)
    .sort()
    .map((jobId) => {
      const analysis = dirSize(fs, path, path.join(paths.ANALYSIS_CACHE_DIR, jobId));
      const renders = dirSize(fs, path, path.join(rendersDir, jobId));
      const manifest = readManifest(fs, path, paths.ANALYSIS_CACHE_DIR, jobId);
      const entries = manifest ? manifest.files : [];
      const verified = entries.filter((e) => e.status === "verified");
      const failed = entries.filter((e) => e.status === "failed");
      const verifiedRenders = verified.filter((e) => e.kind === "render");
      const pruned = entries.filter((e) => e.pruned_at);
      const localVerifiedRenderBytes = verifiedRenders.reduce((sum, e) => {
        if (e.pruned_at) return sum;
        const target = path.join(rendersDir, jobId, ...String(e.relative_path || "").split("/"));
        return fs.existsSync(target) ? sum + (e.size || 0) : sum;
      }, 0);
      let archiveStatus = "not-archived";
      if (manifest && failed.length > 0 && verified.length === 0) archiveStatus = "failed";
      else if (manifest && failed.length > 0) archiveStatus = "partial";
      else if (manifest && verified.length > 0 && verified.length === entries.length) archiveStatus = "verified";
      else if (manifest && verified.length > 0) archiveStatus = "partial";
      else if (manifest) archiveStatus = "failed";
      let location = "local-only";
      if (verified.length > 0 && renders.bytes > 0) location = "both";
      else if (verifiedRenders.length > 0 && renders.bytes === 0) location = "drive-only";
      else if (verified.length > 0) location = "both";
      return {
        jobId,
        analysisBytes: analysis.bytes,
        analysisFiles: analysis.files,
        renderBytes: renders.bytes,
        renderFiles: renders.files,
        hasManifest: Boolean(manifest),
        archiveStatus,
        location,
        verifiedFiles: verified.length,
        failedFiles: failed.length,
        prunedFiles: pruned.length,
        verifiedRenderFiles: verifiedRenders.length,
        prunableBytes: localVerifiedRenderBytes,
        lastError: manifest ? manifest.last_error : null,
        updatedAt: manifest ? manifest.updated_at : null,
      };
    })
    .sort((a, b) => b.renderBytes + b.analysisBytes - (a.renderBytes + a.analysisBytes));

  return {
    rendersDir,
    categories,
    totalBytes: categories.reduce((sum, cat) => sum + cat.bytes, 0),
    jobs,
    prunableBytes: jobs.reduce((sum, job) => sum + job.prunableBytes, 0),
    prunableJobs: jobs.filter((job) => job.prunableBytes > 0).length,
  };
}

module.exports = { scanStorage, dirSize, readManifest, listJobIds };
