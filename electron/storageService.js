"use strict";

// Local storage overview for the Storage page: category sizes and
// per-job local versus Drive state, derived from the filesystem and
// each job archive_state.json manifest. Read-only, never deletes.
// Jobs archived from an older renders folder stay visible through
// the renders roots recorded in their manifest. prunableBytes uses
// the same local checks as prune (verified entry, recorded root,
// local size and MD5 match); prune additionally re-verifies the
// Drive copy at delete time, so this number never over-promises
// what a stale manifest would have deleted.

const fsDefault = require("fs");
const pathDefault = require("path");
const {
  ARCHIVE_MANIFEST_FILE,
  computeFileMd5Sync,
} = require("./colab/driveArchive");

const JOB_ID_PATTERN = /^job_[A-Za-z0-9_-]+$/;
const MD5_PATTERN = /^[a-f0-9]{32}$/i;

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
      renders_roots: Array.isArray(parsed.renders_roots)
        ? parsed.renders_roots.filter((root) => typeof root === "string" && root)
        : [],
      files: Array.isArray(parsed.files) ? parsed.files : [],
    };
  } catch {
    return null;
  }
}

function manifestState(fs, path, analysisRoot, jobId) {
  const file = path.join(analysisRoot, jobId, ARCHIVE_MANIFEST_FILE);
  if (!fs.existsSync(file)) return "missing";
  return readManifest(fs, path, analysisRoot, jobId) ? "ok" : "corrupt";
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

function normalizeRoot(path, root, platform) {
  if (typeof root !== "string" || !root.trim()) return null;
  const resolved = path.resolve(root.trim());
  return platform === "win32" ? resolved.toLowerCase() : resolved;
}

function scanStorage(opts = {}) {
  const fs = opts.fs || fsDefault;
  const path = opts.path || pathDefault;
  const paths = opts.paths || {};
  const platform = opts.platform || process.platform;
  const rendersDir =
    typeof opts.getRendersDir === "function"
      ? opts.getRendersDir()
      : paths.RENDERS_DIR;

  const analysisJobIds = listJobIds(fs, paths.ANALYSIS_CACHE_DIR);
  const manifests = new Map(
    analysisJobIds.map((jobId) => [
      jobId,
      readManifest(fs, path, paths.ANALYSIS_CACHE_DIR, jobId),
    ]),
  );

  // Every renders root any job was archived from, plus the active
  // root. Old roots are scanned so their jobs and bytes stay visible
  // and prunable after the renders folder setting changes.
  const rootByKey = new Map();
  const addRoot = (root) => {
    const key = normalizeRoot(path, root, platform);
    if (key && !rootByKey.has(key)) rootByKey.set(key, path.resolve(root));
  };
  addRoot(rendersDir);
  for (const manifest of manifests.values()) {
    if (!manifest) continue;
    for (const root of manifest.renders_roots) addRoot(root);
    for (const entry of manifest.files) {
      if (entry && entry.kind === "render") addRoot(entry.renders_root);
    }
  }
  const allRoots = [...rootByKey.values()];
  const oldRoots = allRoots.filter(
    (root) => normalizeRoot(path, root, platform) !== normalizeRoot(path, rendersDir, platform),
  );

  const categories = [
    { key: "media", label: "Media copies", dir: paths.MEDIA_DIR },
    { key: "analysis", label: "Analysis artifacts", dir: paths.ANALYSIS_CACHE_DIR },
    { key: "renders", label: "Renders (active folder)", dir: rendersDir },
    { key: "thumbnails", label: "Thumbnails", dir: paths.THUMB_DIR },
  ].map((cat) => ({ ...cat, ...dirSize(fs, path, cat.dir) }));
  if (oldRoots.length > 0) {
    let bytes = 0;
    let files = 0;
    for (const root of oldRoots) {
      const size = dirSize(fs, path, root);
      bytes += size.bytes;
      files += size.files;
    }
    categories.push({
      key: "renders-old",
      label: "Renders (previous folders)",
      dir: oldRoots.join("; "),
      bytes,
      files,
    });
  }

  // Small registry and settings files, reported separately so the
  // category total stays honest about what cleanup can reclaim.
  let registryBytes = 0;
  let registryFiles = 0;
  for (const name of ["vod-registry.json", "colab-settings.json"]) {
    const file = paths.DATA_DIR ? path.join(paths.DATA_DIR, name) : null;
    try {
      if (file && fs.existsSync(file)) {
        registryBytes += fs.statSync(file).size;
        registryFiles += 1;
      }
    } catch {
      // Missing registry counts as zero.
    }
  }
  categories.push({
    key: "registry",
    label: "Registry and settings",
    dir: paths.DATA_DIR || null,
    bytes: registryBytes,
    files: registryFiles,
  });

  const jobIds = new Set(analysisJobIds);
  for (const root of allRoots) {
    for (const jobId of listJobIds(fs, root)) jobIds.add(jobId);
  }

  const jobs = Array.from(jobIds)
    .sort()
    .map((jobId) => {
      const analysis = dirSize(
        fs,
        path,
        paths.ANALYSIS_CACHE_DIR ? path.join(paths.ANALYSIS_CACHE_DIR, jobId) : null,
      );
      const manifest = manifests.get(jobId) || null;
      const state = paths.ANALYSIS_CACHE_DIR
        ? manifestState(fs, path, paths.ANALYSIS_CACHE_DIR, jobId)
        : "missing";
      const entries = manifest ? manifest.files : [];
      const verified = entries.filter((e) => e.status === "verified");
      const failed = entries.filter((e) => e.status === "failed");
      const verifiedRenders = verified.filter((e) => e.kind === "render");
      const pruned = entries.filter((e) => e.pruned_at);

      // Local render bytes across every root this job appears in.
      const jobRoots = new Map();
      const addJobRoot = (root) => {
        const key = normalizeRoot(path, root, platform);
        if (key && !jobRoots.has(key)) jobRoots.set(key, path.resolve(root));
      };
      addJobRoot(rendersDir);
      if (manifest) {
        for (const root of manifest.renders_roots) addJobRoot(root);
        for (const entry of entries) {
          if (entry.kind === "render") addJobRoot(entry.renders_root);
        }
      }
      let renderBytes = 0;
      let renderFiles = 0;
      for (const root of jobRoots.values()) {
        const size = dirSize(fs, path, path.join(root, jobId));
        renderBytes += size.bytes;
        renderFiles += size.files;
      }

      // Prunable means prune would delete it after Drive
      // re-verification: verified, not already pruned, local file
      // present in its recorded root with matching size and MD5.
      let prunableBytes = 0;
      let prunableFiles = 0;
      let localVerifiedRenders = 0;
      for (const entry of verifiedRenders) {
        const root = entry.renders_root || rendersDir;
        const parts = String(entry.relative_path || "").split("/");
        if (parts.some((part) => !part || part === "." || part === "..")) continue;
        const target = path.join(root, jobId, ...parts);
        if (!fs.existsSync(target) || !fs.statSync(target).isFile()) continue;
        localVerifiedRenders += 1;
        if (entry.pruned_at) continue;
        if (typeof entry.size !== "number" || !MD5_PATTERN.test(entry.md5 || "")) continue;
        try {
          if (fs.statSync(target).size !== entry.size) continue;
          if (computeFileMd5Sync(fs, target) !== entry.md5.toLowerCase()) continue;
        } catch {
          continue;
        }
        prunableBytes += entry.size;
        prunableFiles += 1;
      }

      let archiveStatus;
      if (state === "corrupt") archiveStatus = "manifest-corrupt";
      else if (!manifest) archiveStatus = "not-archived";
      else if (entries.length === 0) archiveStatus = "empty";
      else if (verified.length === entries.length) archiveStatus = "verified";
      else if (verified.length > 0) archiveStatus = "partial";
      else archiveStatus = "failed";

      let location;
      if (verifiedRenders.length === 0) {
        location = verified.length > 0 ? "both" : "local-only";
      } else if (localVerifiedRenders === 0 && renderFiles === 0) {
        location = "drive-only";
      } else if (localVerifiedRenders === 0) {
        // Verified renders are only in Drive, but other local render
        // files exist. Calling this drive-only would hide them.
        location = "both";
      } else {
        location = "both";
      }

      return {
        jobId,
        analysisBytes: analysis.bytes,
        analysisFiles: analysis.files,
        renderBytes,
        renderFiles,
        rendersRoots: [...jobRoots.values()],
        hasManifest: Boolean(manifest),
        manifestState: state,
        archiveStatus,
        location,
        verifiedFiles: verified.length,
        failedFiles: failed.length,
        prunedFiles: pruned.length,
        verifiedRenderFiles: verifiedRenders.length,
        localVerifiedRenderFiles: localVerifiedRenders,
        prunableBytes,
        prunableFiles,
        lastError: manifest ? manifest.last_error : null,
        updatedAt: manifest ? manifest.updated_at : null,
      };
    })
    .sort((a, b) => b.renderBytes + b.analysisBytes - (a.renderBytes + a.analysisBytes));

  return {
    rendersDir,
    oldRendersDirs: oldRoots,
    categories,
    totalBytes: categories.reduce((sum, cat) => sum + cat.bytes, 0),
    jobs,
    prunableBytes: jobs.reduce((sum, job) => sum + job.prunableBytes, 0),
    prunableJobs: jobs.filter((job) => job.prunableBytes > 0).length,
  };
}

module.exports = { scanStorage, dirSize, readManifest, listJobIds };
