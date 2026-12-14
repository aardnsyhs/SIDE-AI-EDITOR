"use strict";

// Drive archive service: moves finished job results to Drive and keeps
// a per-job manifest. The laptop stays the working copy, Drive is the
// permanent store. Local render files are pruned only after the Drive
// copy is verified by size and MD5. Tokens never enter the manifest,
// the archive list, or any log line.

const crypto = require("crypto");
const fsDefault = require("fs");
const pathDefault = require("path");
const {
  createDriveFolder,
  downloadDriveFile,
  findDriveChild,
  getDriveFileMeta,
  uploadDriveFileResumable,
} = require("./driveApi");
const { redactSensitiveText } = require("./redact");

const ARCHIVE_MANIFEST_FILE = "archive_state.json";
const JOB_ID_PATTERN = /^job_[A-Za-z0-9_-]+$/;

// Analysis artifacts that may be archived. An allowlist, so auth,
// settings, and session files can never ride along by accident.
const ANALYSIS_ALLOWLIST = new Set([
  ".done",
  "candidates.json",
  "candidate_highlights.json",
  "checkpoint.json",
  "colab_progress.json",
  "detailed_evidence.json",
  "progress.json",
  "qwen_raw.json",
  "render_handoff.json",
  "review_state.json",
  "triage_ledger.json",
  "visual_evidence.json",
  "whisper.json",
  "worker_args.json",
]);

const NEVER_ARCHIVE = new Set([
  ARCHIVE_MANIFEST_FILE,
  "colab-auth.enc",
  "colab-settings.json",
  "session_record.json",
]);

const MIME_BY_EXT = {
  ".json": "application/json",
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".txt": "text/plain",
  ".md": "text/markdown",
};

class DriveArchiveError extends Error {
  constructor(code, message, options) {
    super(redactSensitiveText(message), options);
    this.name = "DriveArchiveError";
    this.code = code;
  }
}

function assertSafeArchiveJobId(jobId) {
  if (typeof jobId !== "string" || !JOB_ID_PATTERN.test(jobId)) {
    throw new DriveArchiveError(
      "INVALID_JOB_ID",
      `Invalid job ID for Drive archive: ${jobId}`,
    );
  }
  return jobId;
}

function computeFileMd5(fsApi, filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash("md5");
    const stream = fsApi.createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

function createDriveArchiveService(opts = {}) {
  const oauth = opts.oauth;
  const paths = opts.paths || {};
  const fs = opts.fs || fsDefault;
  const path = opts.path || pathDefault;
  const fetchFn = opts.fetchFn || globalThis.fetch;
  const log = opts.log || null;
  const onProgress =
    typeof opts.onProgress === "function" ? opts.onProgress : null;
  const now = typeof opts.now === "function" ? opts.now : () => new Date();

  const analysisRoot = paths.ANALYSIS_CACHE_DIR;
  // Renders root is read at call time so a Settings change applies to
  // the next archive, restore, and prune without an app restart.
  const rendersRootOf = () =>
    typeof opts.getRendersDir === "function"
      ? opts.getRendersDir()
      : paths.RENDERS_DIR;

  // Single-flight queue: archive and prune work runs one job at a time,
  // in the order it was requested, so manifests never race.
  let queue = Promise.resolve();
  const folderCache = new Map();

  function enqueue(task) {
    const run = queue.then(task, task);
    queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  function emit(event) {
    if (!onProgress) return;
    try {
      onProgress(event);
    } catch {
      // A broken progress listener must not break archiving.
    }
  }

  function jobAnalysisDir(jobId) {
    return path.join(analysisRoot, jobId);
  }

  function jobRendersDir(jobId) {
    return path.join(rendersRootOf(), jobId);
  }

  function manifestPath(jobId) {
    return path.join(jobAnalysisDir(jobId), ARCHIVE_MANIFEST_FILE);
  }

  function readManifest(jobId) {
    const file = manifestPath(jobId);
    try {
      if (!fs.existsSync(file)) return null;
      const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return null;
      }
      return {
        version: 1,
        job_id: jobId,
        updated_at: parsed.updated_at || null,
        last_error: parsed.last_error || null,
        files: Array.isArray(parsed.files) ? parsed.files : [],
      };
    } catch {
      return null;
    }
  }

  function writeManifest(jobId, manifest) {
    const file = manifestPath(jobId);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const doc = {
      version: 1,
      job_id: jobId,
      updated_at: now().toISOString(),
      last_error: manifest.last_error || null,
      files: manifest.files,
    };
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(doc, null, 2), "utf8");
    fs.renameSync(tmp, file);
    return doc;
  }

  function entryKey(entry) {
    return `${entry.kind}:${entry.relative_path}`;
  }

  function collectLocalFiles(jobId) {
    const found = [];
    const analysisDir = jobAnalysisDir(jobId);
    if (fs.existsSync(analysisDir)) {
      for (const name of fs.readdirSync(analysisDir).sort()) {
        if (!ANALYSIS_ALLOWLIST.has(name) || NEVER_ARCHIVE.has(name)) continue;
        const localPath = path.join(analysisDir, name);
        if (fs.statSync(localPath).isFile()) {
          found.push({ kind: "analysis", relativePath: name, localPath });
        }
      }
    }
    const rendersDir = jobRendersDir(jobId);
    if (fs.existsSync(rendersDir)) {
      const walk = (dir, prefix) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
          const localPath = path.join(dir, entry.name);
          if (entry.isDirectory()) {
            walk(localPath, rel);
          } else if (
            entry.isFile() &&
            !NEVER_ARCHIVE.has(entry.name) &&
            !entry.name.endsWith(".tmp")
          ) {
            found.push({ kind: "render", relativePath: rel, localPath });
          }
        }
      };
      walk(rendersDir, "");
      found.sort((a, b) =>
        `${a.kind}:${a.relativePath}`.localeCompare(
          `${b.kind}:${b.relativePath}`,
        ),
      );
    }
    return found;
  }

  async function ensureFolder(token, parentId, name) {
    const cacheKey = `${parentId || "root"}:${name}`;
    if (folderCache.has(cacheKey)) return folderCache.get(cacheKey);
    const id = await createDriveFolder(fetchFn, token, name, parentId);
    folderCache.set(cacheKey, id);
    return id;
  }

  async function destFolderFor(token, archiveRootId, kind, jobId, relativePath) {
    const kindFolder = await ensureFolder(token, archiveRootId, kind === "render" ? "renders" : "analysis");
    let folder = await ensureFolder(token, kindFolder, jobId);
    const parts = relativePath.split("/").slice(0, -1);
    for (const part of parts) {
      folder = await ensureFolder(token, folder, part);
    }
    return folder;
  }

  async function archiveOneFile(token, archiveRootId, jobId, file, priorEntry) {
    const stat = fs.statSync(file.localPath);
    const md5 = await computeFileMd5(fs, file.localPath);
    const fileName = file.relativePath.split("/").pop();
    const destFolder = await destFolderFor(
      token,
      archiveRootId,
      file.kind,
      jobId,
      file.relativePath,
    );

    // Idempotent reuse, first from the manifest, then by adopting a
    // matching file already in Drive (for example from the earlier
    // rclone archive with the same folder structure).
    let knownId =
      priorEntry && priorEntry.status === "verified"
        ? priorEntry.drive_file_id
        : null;
    if (!knownId) {
      const child = await findDriveChild(fetchFn, token, destFolder, fileName, {
        fileOnly: true,
      });
      if (child) knownId = child.id;
    }
    if (knownId) {
      try {
        const meta = await getDriveFileMeta(fetchFn, token, knownId);
        if (meta.size === stat.size && meta.md5Checksum === md5) {
          return {
            relative_path: file.relativePath,
            kind: file.kind,
            drive_file_id: knownId,
            drive_folder_id: destFolder,
            size: stat.size,
            md5,
            status: "verified",
            archived_at:
              (priorEntry && priorEntry.archived_at) || now().toISOString(),
            pruned_at: null,
            error: null,
            reused: true,
          };
        }
      } catch (err) {
        if (!err || err.code !== "DRIVE_NOT_FOUND") throw err;
        knownId = null;
      }
    }

    const ext = path.extname(fileName).toLowerCase();
    const uploaded = await uploadDriveFileResumable(fetchFn, token, {
      localPath: file.localPath,
      name: fileName,
      parentId: destFolder,
      existingFileId: knownId || undefined,
      mimeType: MIME_BY_EXT[ext] || "application/octet-stream",
      fsApi: fs,
      onProgress: ({ uploadedBytes, totalBytes }) =>
        emit({
          jobId,
          phase: "uploading",
          kind: file.kind,
          relativePath: file.relativePath,
          uploadedBytes,
          totalBytes,
        }),
    });
    if (!uploaded.id) {
      throw new DriveArchiveError(
        "DRIVE_ARCHIVE_VERIFY_FAILED",
        `Drive upload for ${file.relativePath} returned no file id.`,
      );
    }
    const meta = await getDriveFileMeta(fetchFn, token, uploaded.id);
    if (meta.size !== stat.size || meta.md5Checksum !== md5) {
      throw new DriveArchiveError(
        "DRIVE_ARCHIVE_VERIFY_FAILED",
        `Drive copy of ${file.relativePath} failed verification (local ${stat.size} bytes, md5 ${md5}; Drive ${meta.size} bytes, md5 ${meta.md5Checksum}). Local file kept.`,
      );
    }
    return {
      relative_path: file.relativePath,
      kind: file.kind,
      drive_file_id: uploaded.id,
      drive_folder_id: destFolder,
      size: stat.size,
      md5,
      status: "verified",
      archived_at: now().toISOString(),
      pruned_at: null,
      error: null,
      reused: false,
    };
  }

  function pruneVerifiedRenders(jobId, manifest) {
    const rendersDir = path.resolve(jobRendersDir(jobId));
    let pruned = 0;
    for (const entry of manifest.files) {
      if (entry.kind !== "render" || entry.status !== "verified") continue;
      if (entry.pruned_at) continue;
      const target = path.resolve(
        rendersDir,
        ...entry.relative_path.split("/"),
      );
      if (target !== rendersDir && !target.startsWith(rendersDir + path.sep)) {
        continue;
      }
      if (fs.existsSync(target) && fs.statSync(target).isFile()) {
        fs.rmSync(target, { force: true });
        pruned += 1;
      }
      entry.pruned_at = now().toISOString();
    }
    return pruned;
  }

  async function archiveJobNow(jobId, options = {}) {
    assertSafeArchiveJobId(jobId);
    const manifest = readManifest(jobId) || {
      version: 1,
      job_id: jobId,
      updated_at: null,
      last_error: null,
      files: [],
    };
    const byKey = new Map(manifest.files.map((entry) => [entryKey(entry), entry]));
    emit({ jobId, phase: "started", reason: options.reason || "manual" });
    try {
      if (!oauth || typeof oauth.getDriveAccessToken !== "function") {
        throw new DriveArchiveError(
          "DRIVE_ARCHIVE_NOT_SETUP",
          "Drive archive is not set up. Run Setup Drive in Settings first.",
        );
      }
      const settings =
        typeof oauth.getDriveSettings === "function"
          ? oauth.getDriveSettings()
          : {};
      const archiveRootId = settings.archiveFolderId || null;
      if (!archiveRootId) {
        throw new DriveArchiveError(
          "DRIVE_ARCHIVE_NOT_SETUP",
          "Drive archive folder is not set up. Run Setup Drive in Settings first.",
        );
      }
      const token = await oauth.getDriveAccessToken();
      const localFiles = collectLocalFiles(jobId);
      const failures = [];
      for (const file of localFiles) {
        const key = `${file.kind}:${file.relativePath}`;
        try {
          const entry = await archiveOneFile(
            token,
            archiveRootId,
            jobId,
            file,
            byKey.get(key),
          );
          const { reused, ...stored } = entry;
          void reused;
          byKey.set(key, stored);
          manifest.files = Array.from(byKey.values());
          manifest.last_error = null;
          writeManifest(jobId, manifest);
          emit({
            jobId,
            phase: "file-verified",
            kind: file.kind,
            relativePath: file.relativePath,
            reused: entry.reused === true,
          });
        } catch (err) {
          const message = redactSensitiveText(
            err && err.message ? err.message : String(err),
          );
          const prior = byKey.get(key);
          byKey.set(key, {
            relative_path: file.relativePath,
            kind: file.kind,
            drive_file_id: prior ? prior.drive_file_id || null : null,
            size: prior ? prior.size || null : null,
            md5: prior ? prior.md5 || null : null,
            status: "failed",
            archived_at: prior ? prior.archived_at || null : null,
            pruned_at: null,
            error: message,
          });
          manifest.files = Array.from(byKey.values());
          manifest.last_error = message;
          writeManifest(jobId, manifest);
          failures.push({ relativePath: file.relativePath, error: message });
          emit({
            jobId,
            phase: "file-failed",
            kind: file.kind,
            relativePath: file.relativePath,
            error: message,
          });
        }
      }
      manifest.files = Array.from(byKey.values());
      let pruned = 0;
      const renderEntries = manifest.files.filter(
        (entry) => entry.kind === "render",
      );
      const allRendersVerified =
        renderEntries.length > 0 &&
        renderEntries.every((entry) => entry.status === "verified");
      if (options.prune === true && failures.length === 0 && allRendersVerified) {
        pruned = pruneVerifiedRenders(jobId, manifest);
      }
      const doc = writeManifest(jobId, manifest);
      const result = {
        ok: failures.length === 0,
        jobId,
        archived: doc.files.filter((entry) => entry.status === "verified").length,
        failed: failures.length,
        failures,
        pruned,
        manifest: doc,
      };
      emit({ jobId, phase: result.ok ? "completed" : "failed", ...result, manifest: undefined });
      if (log && typeof log.info === "function") {
        log.info("drive_archive_job", {
          jobId,
          ok: result.ok,
          archived: result.archived,
          failed: result.failed,
          pruned,
        });
      }
      return result;
    } catch (err) {
      const message = redactSensitiveText(
        err && err.message ? err.message : String(err),
      );
      manifest.files = Array.from(byKey.values());
      manifest.last_error = message;
      try {
        writeManifest(jobId, manifest);
      } catch {
        // The original error matters more than the manifest write.
      }
      emit({ jobId, phase: "failed", error: message });
      if (log && typeof log.warn === "function") {
        log.warn("drive_archive_job_failed", { jobId, error: message });
      }
      return {
        ok: false,
        jobId,
        archived: manifest.files.filter((entry) => entry.status === "verified").length,
        failed: 1,
        failures: [{ relativePath: null, error: message }],
        pruned: 0,
        error: message,
        code: err && err.code ? err.code : "DRIVE_ARCHIVE_FAILED",
        manifest,
      };
    }
  }

  function pruneJobNow(jobId) {
    assertSafeArchiveJobId(jobId);
    const manifest = readManifest(jobId);
    if (!manifest) {
      return { ok: false, jobId, pruned: 0, error: "No archive manifest for this job. Archive it first." };
    }
    const pruned = pruneVerifiedRenders(jobId, manifest);
    const doc = writeManifest(jobId, manifest);
    emit({ jobId, phase: "pruned", pruned });
    return { ok: true, jobId, pruned, manifest: doc };
  }

  function getJobArchiveStatus(jobId) {
    assertSafeArchiveJobId(jobId);
    const manifest = readManifest(jobId);
    const files = manifest ? manifest.files : [];
    return {
      jobId,
      hasManifest: Boolean(manifest),
      updatedAt: manifest ? manifest.updated_at : null,
      lastError: manifest ? manifest.last_error : null,
      verified: files.filter((entry) => entry.status === "verified").length,
      failed: files.filter((entry) => entry.status === "failed").length,
      pruned: files.filter((entry) => entry.pruned_at).length,
      files,
    };
  }

  function restoreTargetPath(jobId, entry) {
    const root =
      entry.kind === "render" ? jobRendersDir(jobId) : jobAnalysisDir(jobId);
    const resolvedRoot = path.resolve(root);
    const parts = String(entry.relative_path || "").split("/");
    if (
      parts.length === 0 ||
      parts.some((part) => !part || part === "." || part === "..")
    ) {
      throw new DriveArchiveError(
        "INVALID_ARCHIVE_PATH",
        `Archive manifest path is unsafe: ${entry.relative_path}`,
      );
    }
    if (entry.kind === "analysis" && !ANALYSIS_ALLOWLIST.has(parts.join("/"))) {
      throw new DriveArchiveError(
        "INVALID_ARCHIVE_PATH",
        `Archive manifest analysis file is not allowlisted: ${entry.relative_path}`,
      );
    }
    const target = path.resolve(resolvedRoot, ...parts);
    if (target !== resolvedRoot && !target.startsWith(resolvedRoot + path.sep)) {
      throw new DriveArchiveError(
        "INVALID_ARCHIVE_PATH",
        `Archive manifest path escapes its folder: ${entry.relative_path}`,
      );
    }
    return target;
  }

  async function restoreJobNow(jobId) {
    assertSafeArchiveJobId(jobId);
    const manifest = readManifest(jobId);
    if (!manifest) {
      return {
        ok: false,
        jobId,
        restored: 0,
        skipped: 0,
        failed: 1,
        failures: [{ relativePath: null, error: "No archive manifest for this job. Archive it first." }],
        error: "No archive manifest for this job. Archive it first.",
      };
    }
    emit({ jobId, phase: "restore-started" });
    const failures = [];
    let restored = 0;
    let skipped = 0;
    try {
      if (!oauth || typeof oauth.getDriveAccessToken !== "function") {
        throw new DriveArchiveError(
          "DRIVE_ARCHIVE_NOT_SETUP",
          "Drive archive is not set up. Run Setup Drive in Settings first.",
        );
      }
      const token = await oauth.getDriveAccessToken();
      for (const entry of manifest.files) {
        if (entry.status !== "verified" || !entry.drive_file_id) continue;
        try {
          const target = restoreTargetPath(jobId, entry);
          if (fs.existsSync(target) && fs.statSync(target).isFile()) {
            const localMd5 = await computeFileMd5(fs, target);
            if (fs.statSync(target).size === entry.size && localMd5 === entry.md5) {
              if (entry.pruned_at) {
                entry.pruned_at = null;
                entry.restored_at = now().toISOString();
              }
              skipped += 1;
              continue;
            }
            throw new DriveArchiveError(
              "RESTORE_LOCAL_MISMATCH",
              `Local file exists but does not match the archive manifest, left untouched: ${entry.relative_path}`,
            );
          }
          fs.mkdirSync(path.dirname(target), { recursive: true });
          const tempTarget = `${target}.restore-tmp`;
          try {
            await downloadDriveFile(fetchFn, token, entry.drive_file_id, tempTarget, fs);
            const stat = fs.statSync(tempTarget);
            const md5 = await computeFileMd5(fs, tempTarget);
            if (stat.size !== entry.size || md5 !== entry.md5) {
              throw new DriveArchiveError(
                "DRIVE_RESTORE_VERIFY_FAILED",
                `Restored copy of ${entry.relative_path} failed verification (expected ${entry.size} bytes, md5 ${entry.md5}; got ${stat.size} bytes, md5 ${md5}). Corrupt download removed.`,
              );
            }
            fs.renameSync(tempTarget, target);
          } catch (err) {
            try {
              fs.rmSync(tempTarget, { force: true });
              fs.rmSync(`${tempTarget}.tmp`, { force: true });
            } catch {
              // Cleanup failure must not mask the restore error.
            }
            throw err;
          }
          entry.pruned_at = null;
          entry.restored_at = now().toISOString();
          restored += 1;
          writeManifest(jobId, manifest);
          emit({
            jobId,
            phase: "file-restored",
            kind: entry.kind,
            relativePath: entry.relative_path,
          });
        } catch (err) {
          const message = redactSensitiveText(
            err && err.message ? err.message : String(err),
          );
          failures.push({ relativePath: entry.relative_path, error: message });
          emit({
            jobId,
            phase: "restore-file-failed",
            kind: entry.kind,
            relativePath: entry.relative_path,
            error: message,
          });
        }
      }
    } catch (err) {
      const message = redactSensitiveText(
        err && err.message ? err.message : String(err),
      );
      failures.push({ relativePath: null, error: message });
    }
    manifest.last_error = failures.length > 0 ? failures[0].error : null;
    const doc = writeManifest(jobId, manifest);
    const result = {
      ok: failures.length === 0,
      jobId,
      restored,
      skipped,
      failed: failures.length,
      failures,
      manifest: doc,
    };
    emit({
      jobId,
      phase: result.ok ? "restore-completed" : "restore-failed",
      restored,
      skipped,
      failed: failures.length,
      error: failures.length > 0 ? failures[0].error : null,
    });
    return result;
  }

  function bulkPruneNow() {
    let pruned = 0;
    const jobs = [];
    let entries = [];
    try {
      entries = fs.existsSync(analysisRoot)
        ? fs.readdirSync(analysisRoot, { withFileTypes: true })
        : [];
    } catch {
      entries = [];
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || !JOB_ID_PATTERN.test(entry.name)) continue;
      const manifest = readManifest(entry.name);
      if (!manifest) continue;
      const count = pruneVerifiedRenders(entry.name, manifest);
      if (count > 0) {
        writeManifest(entry.name, manifest);
        pruned += count;
        jobs.push({ jobId: entry.name, pruned: count });
        emit({ jobId: entry.name, phase: "pruned", pruned: count });
      }
    }
    return { ok: true, pruned, jobs };
  }

  return {
    archiveJob: (jobId, options) => enqueue(() => archiveJobNow(jobId, options)),
    pruneJob: (jobId) => enqueue(async () => pruneJobNow(jobId)),
    restoreJob: (jobId) => enqueue(() => restoreJobNow(jobId)),
    bulkPruneVerified: () => enqueue(async () => bulkPruneNow()),
    getJobArchiveStatus,
    readManifest: (jobId) => {
      assertSafeArchiveJobId(jobId);
      return readManifest(jobId);
    },
  };
}

module.exports = {
  ARCHIVE_MANIFEST_FILE,
  ANALYSIS_ALLOWLIST,
  DriveArchiveError,
  assertSafeArchiveJobId,
  computeFileMd5,
  createDriveArchiveService,
};
