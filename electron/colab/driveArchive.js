"use strict";

// Drive archive service: moves finished job results to Drive and keeps
// a per-job manifest, locally and as a copy in Drive. The laptop stays
// the working copy, Drive is the permanent store. Local render files
// are pruned only after re-verifying, at delete time, the local file
// (size + MD5), the Drive copy (exists + size + MD5), and the renders
// root the entry was archived from. A stale manifest alone never
// deletes anything. Tokens never enter the manifest or any log line.

const crypto = require("crypto");
const fsDefault = require("fs");
const pathDefault = require("path");
const {
  createDriveFolder,
  deleteDriveFile,
  downloadDriveFile,
  findDriveChild,
  findDriveChildren,
  getDriveFileMeta,
  uploadDriveFileResumable,
} = require("./driveApi");
const { redactSensitiveText } = require("./redact");

const ARCHIVE_MANIFEST_FILE = "archive_state.json";
const JOB_ID_PATTERN = /^job_[A-Za-z0-9_-]+$/;
const MD5_PATTERN = /^[a-f0-9]{32}$/i;

// Analysis artifacts that may be archived. An allowlist, so auth,
// settings, and session files can never ride along by accident. The
// manifest itself is uploaded explicitly by uploadManifestToDrive,
// never through this allowlist collect path.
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

// Chunked synchronous MD5 for the storage scan, which is synchronous.
// Never buffers a whole render in memory.
function computeFileMd5Sync(fsApi, filePath) {
  const hash = crypto.createHash("md5");
  const fd = fsApi.openSync(filePath, "r");
  try {
    const buffer = Buffer.alloc(1024 * 1024);
    let position = 0;
    for (;;) {
      const read = fsApi.readSync(fd, buffer, 0, buffer.length, position);
      if (read <= 0) break;
      hash.update(buffer.subarray(0, read));
      position += read;
    }
  } finally {
    fsApi.closeSync(fd);
  }
  return hash.digest("hex");
}

function isStopError(err) {
  return (
    err &&
    (err.code === "DRIVE_QUOTA" ||
      err.code === "DRIVE_FORBIDDEN" ||
      err.code === "DRIVE_AUTH")
  );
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
  const platform = opts.platform || process.platform;

  const analysisRoot = paths.ANALYSIS_CACHE_DIR;
  // Renders root is read at call time so a Settings change applies to
  // the next archive, restore, and prune without an app restart. Old
  // roots recorded in manifests stay visible alongside it.
  const rendersRootOf = () =>
    typeof opts.getRendersDir === "function"
      ? opts.getRendersDir()
      : paths.RENDERS_DIR;

  // Single-flight queue: archive, prune, and restore work runs one job
  // at a time, in the order it was requested, so manifests never race.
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

  function normalizeRoot(root) {
    if (typeof root !== "string" || !root.trim()) return null;
    const resolved = path.resolve(root.trim());
    return platform === "win32" ? resolved.toLowerCase() : resolved;
  }

  function sameRoot(a, b) {
    const na = normalizeRoot(a);
    const nb = normalizeRoot(b);
    return Boolean(na && nb && na === nb);
  }

  function jobAnalysisDir(jobId) {
    return path.join(analysisRoot, jobId);
  }

  function jobRendersDir(jobId, root) {
    return path.join(root || rendersRootOf(), jobId);
  }

  function manifestPath(jobId) {
    return path.join(jobAnalysisDir(jobId), ARCHIVE_MANIFEST_FILE);
  }

  function isSafeRelativePath(relativePath) {
    if (typeof relativePath !== "string" || !relativePath) return false;
    const parts = relativePath.split("/");
    return parts.every(
      (part) => part && part !== "." && part !== ".." && !part.includes("\\"),
    );
  }

  // A manifest from Drive is untrusted input: keep only entries that
  // are structurally safe to act on. Anything else is dropped, never
  // followed.
  function sanitizeEntry(entry, strict = false) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
    if (entry.kind !== "analysis" && entry.kind !== "render") return null;
    if (typeof entry.relative_path !== "string" || !entry.relative_path) return null;
    if (strict && !isSafeRelativePath(entry.relative_path)) return null;
    if (
      strict &&
      entry.kind === "analysis" &&
      !ANALYSIS_ALLOWLIST.has(entry.relative_path)
    ) {
      return null;
    }
    if (strict && NEVER_ARCHIVE.has(entry.relative_path.split("/").pop())) return null;
    return {
      relative_path: entry.relative_path,
      kind: entry.kind,
      drive_file_id:
        typeof entry.drive_file_id === "string" && entry.drive_file_id
          ? entry.drive_file_id
          : null,
      drive_folder_id:
        typeof entry.drive_folder_id === "string" && entry.drive_folder_id
          ? entry.drive_folder_id
          : null,
      size: typeof entry.size === "number" ? entry.size : null,
      md5:
        typeof entry.md5 === "string" && MD5_PATTERN.test(entry.md5)
          ? entry.md5.toLowerCase()
          : null,
      status: entry.status === "verified" ? "verified" : "failed",
      archived_at: entry.archived_at || null,
      pruned_at: entry.pruned_at || null,
      restored_at: entry.restored_at || null,
      renders_root:
        entry.kind === "render" && typeof entry.renders_root === "string"
          ? entry.renders_root
          : null,
      error: entry.error || null,
      last_archive_error: entry.last_archive_error || null,
      last_prune_error: entry.last_prune_error || null,
    };
  }

  function sanitizeManifest(parsed, jobId, strict = false) {
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    if (parsed.job_id && parsed.job_id !== jobId) return null;
    if (!Array.isArray(parsed.files)) return null;
    const rendersRoots = Array.isArray(parsed.renders_roots)
      ? parsed.renders_roots.filter(
          (root) => typeof root === "string" && root.trim(),
        )
      : [];
    return {
      version: 2,
      job_id: jobId,
      updated_at: parsed.updated_at || null,
      last_error: parsed.last_error || null,
      renders_roots: rendersRoots,
      drive_manifest_file_id:
        typeof parsed.drive_manifest_file_id === "string"
          ? parsed.drive_manifest_file_id
          : null,
      drive_manifest_md5:
        typeof parsed.drive_manifest_md5 === "string"
          ? parsed.drive_manifest_md5
          : null,
      files: parsed.files.map((entry) => sanitizeEntry(entry, strict)).filter(Boolean),
    };
  }

  // Distinguish missing from corrupt: corrupt must trigger a Drive
  // rebuild attempt and must never be silently overwritten.
  function readManifestState(jobId) {
    const file = manifestPath(jobId);
    try {
      if (!fs.existsSync(file)) return { state: "missing", manifest: null };
      const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
      const manifest = sanitizeManifest(parsed, jobId);
      if (!manifest) return { state: "corrupt", manifest: null };
      return { state: "ok", manifest };
    } catch (err) {
      return { state: "corrupt", manifest: null, error: err.message };
    }
  }

  function readManifest(jobId) {
    return readManifestState(jobId).manifest;
  }

  function freshManifest(jobId) {
    return {
      version: 2,
      job_id: jobId,
      updated_at: null,
      last_error: null,
      renders_roots: [],
      drive_manifest_file_id: null,
      drive_manifest_md5: null,
      files: [],
    };
  }

  function writeManifest(jobId, manifest) {
    const file = manifestPath(jobId);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const doc = {
      version: 2,
      job_id: jobId,
      updated_at: now().toISOString(),
      last_error: manifest.last_error || null,
      renders_roots: manifest.renders_roots || [],
      drive_manifest_file_id: manifest.drive_manifest_file_id || null,
      drive_manifest_md5: manifest.drive_manifest_md5 || null,
      files: manifest.files,
    };
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(doc, null, 2), "utf8");
    fs.renameSync(tmp, file);
    Object.assign(manifest, doc);
    return doc;
  }

  // Canonical content identity of the manifest index, excluding
  // timestamps and the Drive-copy bookkeeping fields. Used to skip
  // re-uploading an unchanged manifest.
  function manifestCanonicalMd5(manifest) {
    const files = [...manifest.files]
      .map((entry) => ({ ...entry }))
      .sort((a, b) =>
        `${a.kind}:${a.relative_path}:${a.renders_root || ""}`.localeCompare(
          `${b.kind}:${b.relative_path}:${b.renders_root || ""}`,
        ),
      );
    return crypto
      .createHash("md5")
      .update(
        JSON.stringify({
          job_id: manifest.job_id,
          renders_roots: manifest.renders_roots || [],
          files,
        }),
      )
      .digest("hex");
  }

  function entryKey(entry) {
    return entry.kind === "render"
      ? `render:${entry.relative_path}:${normalizeRoot(entry.renders_root) || ""}`
      : `${entry.kind}:${entry.relative_path}`;
  }

  function knownRendersRoots(manifest) {
    const roots = [];
    const seen = new Set();
    const add = (root) => {
      const key = normalizeRoot(root);
      if (!key || seen.has(key)) return;
      seen.add(key);
      roots.push(path.resolve(root));
    };
    add(rendersRootOf());
    for (const root of (manifest && manifest.renders_roots) || []) add(root);
    for (const entry of (manifest && manifest.files) || []) {
      if (entry.kind === "render") add(entry.renders_root);
    }
    return roots;
  }

  // Roots recorded in the manifest: only roots this job actually has
  // render entries or local render files in. Adding the active root
  // unconditionally would churn the manifest (and its Drive copy) on
  // every renders-folder change even when nothing moved.
  function manifestRendersRoots(manifest, localFiles = []) {
    const roots = [];
    const seen = new Set();
    const add = (root) => {
      const key = normalizeRoot(root);
      if (!key || seen.has(key)) return;
      seen.add(key);
      roots.push(path.resolve(root));
    };
    for (const entry of (manifest && manifest.files) || []) {
      if (entry.kind === "render") add(entry.renders_root);
    }
    for (const file of localFiles) {
      if (file.kind === "render") add(file.rendersRoot);
    }
    for (const root of (manifest && manifest.renders_roots) || []) add(root);
    return roots;
  }

  function collectLocalFiles(jobId, manifest) {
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
    // Current root plus every root this job was archived from before,
    // so changing the renders folder never orphans old renders.
    for (const root of knownRendersRoots(manifest)) {
      const rendersDir = jobRendersDir(jobId, root);
      if (!fs.existsSync(rendersDir)) continue;
      const walk = (dir, prefix) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
          const localPath = path.join(dir, entry.name);
          if (entry.isDirectory()) {
            walk(localPath, rel);
          } else if (
            entry.isFile() &&
            !NEVER_ARCHIVE.has(entry.name) &&
            !entry.name.endsWith(".tmp") &&
            !entry.name.endsWith(".restore-tmp")
          ) {
            found.push({
              kind: "render",
              relativePath: rel,
              localPath,
              rendersRoot: root,
            });
          }
        }
      };
      walk(rendersDir, "");
    }
    found.sort((a, b) =>
      `${a.kind}:${a.relativePath}:${a.rendersRoot || ""}`.localeCompare(
        `${b.kind}:${b.relativePath}:${b.rendersRoot || ""}`,
      ),
    );
    return found;
  }

  function requireSetup() {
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
    return archiveRootId;
  }

  // One token per job, refreshed and retried exactly once on a 401.
  // A token expiring mid-job no longer fails the whole archive.
  function createTokenContext() {
    let token = null;
    let refreshed = false;
    return {
      async run(fn) {
        if (!token) token = await oauth.getDriveAccessToken();
        try {
          return await fn(token);
        } catch (err) {
          if (!err || err.code !== "DRIVE_AUTH" || refreshed) throw err;
          refreshed = true;
          token = await oauth.getDriveAccessToken(true);
          return fn(token);
        }
      },
    };
  }

  async function ensureFolder(tokenCtx, parentId, name) {
    const cacheKey = `${parentId || "root"}:${name}`;
    if (folderCache.has(cacheKey)) return folderCache.get(cacheKey);
    try {
      const id = await tokenCtx.run((token) =>
        createDriveFolder(fetchFn, token, name, parentId),
      );
      folderCache.set(cacheKey, id);
      return id;
    } catch (err) {
      if (err && err.code === "DRIVE_NOT_FOUND") {
        // The parent folder was deleted or moved in Drive. Evict every
        // cached folder under it so the next attempt re-resolves
        // instead of trusting a dead id forever.
        for (const key of [...folderCache.keys()]) {
          if (key.startsWith(`${parentId || "root"}:`)) folderCache.delete(key);
        }
        throw new DriveArchiveError(
          "DRIVE_FOLDER_GONE",
          `Drive archive folder for "${name}" no longer exists. Run Setup Drive in Settings to recreate it. Local files are kept.`,
          { cause: err },
        );
      }
      throw err;
    }
  }

  async function destFolderFor(tokenCtx, archiveRootId, kind, jobId, relativePath) {
    const kindFolder = await ensureFolder(
      tokenCtx,
      archiveRootId,
      kind === "render" ? "renders" : "analysis",
    );
    let folder = await ensureFolder(tokenCtx, kindFolder, jobId);
    const parts = relativePath.split("/").slice(0, -1);
    for (const part of parts) {
      folder = await ensureFolder(tokenCtx, folder, part);
    }
    return folder;
  }

  async function archiveOneFile(tokenCtx, archiveRootId, jobId, file, priorEntries) {
    const stat = fs.statSync(file.localPath);
    const md5 = await computeFileMd5(fs, file.localPath);
    const fileName = file.relativePath.split("/").pop();
    const destFolder = await destFolderFor(
      tokenCtx,
      archiveRootId,
      file.kind,
      jobId,
      file.relativePath,
    );

    // Idempotent reuse: check every candidate copy (manifest pointers
    // from any renders root, then same-name files already in the
    // destination folder, for example from the earlier rclone
    // archive) and reuse the first whose size and MD5 match.
    const candidateIds = [];
    for (const prior of priorEntries) {
      if (prior.status === "verified" && prior.drive_file_id) {
        candidateIds.push(prior.drive_file_id);
      }
    }
    const children = await tokenCtx.run((token) =>
      findDriveChildren(fetchFn, token, destFolder, fileName, {
        fileOnly: true,
      }),
    );
    for (const child of children) candidateIds.push(child.id);
    const uniqueCandidates = [...new Set(candidateIds)];
    for (const candidateId of uniqueCandidates) {
      let meta;
      try {
        meta = await tokenCtx.run((token) =>
          getDriveFileMeta(fetchFn, token, candidateId),
        );
      } catch (err) {
        if (err && err.code === "DRIVE_NOT_FOUND") continue;
        throw err;
      }
      const inDestFolder =
        !meta.parents ||
        meta.parents.length === 0 ||
        meta.parents.includes(destFolder);
      if (meta.size === stat.size && meta.md5Checksum === md5 && inDestFolder) {
        const prior = priorEntries.find(
          (entry) => entry.drive_file_id === candidateId,
        );
        return {
          entry: {
            relative_path: file.relativePath,
            kind: file.kind,
            drive_file_id: candidateId,
            drive_folder_id: destFolder,
            size: stat.size,
            md5,
            status: "verified",
            archived_at:
              (prior && prior.archived_at) || now().toISOString(),
            pruned_at: null,
            restored_at: (prior && prior.restored_at) || null,
            renders_root: file.kind === "render" ? file.rendersRoot : null,
            error: null,
            last_archive_error: null,
            last_prune_error: null,
          },
          reused: true,
          replacedDriveFileIds: [],
        };
      }
    }

    // Upload-new-then-swap: the new copy is uploaded as a new Drive
    // file and verified before the manifest points at it. The old
    // copy is deleted only after the manifest (local and Drive) is
    // saved, so a failed upload never corrupts the verified copy.
    const ext = path.extname(fileName).toLowerCase();
    const uploaded = await tokenCtx.run((token) =>
      uploadDriveFileResumable(fetchFn, token, {
        localPath: file.localPath,
        name: fileName,
        parentId: destFolder,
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
      }),
    );
    if (!uploaded.id) {
      throw new DriveArchiveError(
        "DRIVE_ARCHIVE_VERIFY_FAILED",
        `Drive upload for ${file.relativePath} returned no file id.`,
      );
    }
    const meta = await tokenCtx.run((token) =>
      getDriveFileMeta(fetchFn, token, uploaded.id),
    );
    if (meta.size !== stat.size || meta.md5Checksum !== md5) {
      // Remove the bad new copy; the old verified copy is untouched.
      try {
        await tokenCtx.run((token) =>
          deleteDriveFile(fetchFn, token, uploaded.id),
        );
      } catch {
        // Best effort: an orphan duplicate is safer than masking the
        // verification failure.
      }
      throw new DriveArchiveError(
        "DRIVE_ARCHIVE_VERIFY_FAILED",
        `Drive copy of ${file.relativePath} failed verification (local ${stat.size} bytes, md5 ${md5}; Drive ${meta.size} bytes, md5 ${meta.md5Checksum}). Local file kept.`,
      );
    }
    return {
      entry: {
        relative_path: file.relativePath,
        kind: file.kind,
        drive_file_id: uploaded.id,
        drive_folder_id: destFolder,
        size: stat.size,
        md5,
        status: "verified",
        archived_at: now().toISOString(),
        pruned_at: null,
        restored_at: null,
        renders_root: file.kind === "render" ? file.rendersRoot : null,
        error: null,
        last_archive_error: null,
        last_prune_error: null,
      },
      reused: false,
      replacedDriveFileIds: uniqueCandidates.filter(
        (id) => id !== uploaded.id,
      ),
    };
  }

  // Upload the manifest index itself to Drive (analysis/<job>/), so a
  // lost or corrupt local archive_state.json can be rebuilt. Upload
  // new, verify, then delete older duplicates. Skipped when the
  // canonical content is unchanged and the Drive copy still exists.
  async function uploadManifestToDrive(tokenCtx, archiveRootId, jobId, manifest) {
    const canonicalMd5 = manifestCanonicalMd5(manifest);
    if (
      manifest.drive_manifest_file_id &&
      manifest.drive_manifest_md5 === canonicalMd5
    ) {
      try {
        const meta = await tokenCtx.run((token) =>
          getDriveFileMeta(fetchFn, token, manifest.drive_manifest_file_id),
        );
        if (meta && meta.id) return { skipped: true };
      } catch (err) {
        if (!err || err.code !== "DRIVE_NOT_FOUND") throw err;
        // Drive copy gone: fall through and re-upload.
      }
    }
    writeManifest(jobId, manifest);
    const localPath = manifestPath(jobId);
    const localMd5 = await computeFileMd5(fs, localPath);
    const destFolder = await destFolderFor(
      tokenCtx,
      archiveRootId,
      "analysis",
      jobId,
      ARCHIVE_MANIFEST_FILE,
    );
    const uploaded = await tokenCtx.run((token) =>
      uploadDriveFileResumable(fetchFn, token, {
        localPath,
        name: ARCHIVE_MANIFEST_FILE,
        parentId: destFolder,
        mimeType: "application/json",
        fsApi: fs,
      }),
    );
    if (!uploaded.id) {
      throw new DriveArchiveError(
        "DRIVE_MANIFEST_UPLOAD_FAILED",
        "Drive manifest upload returned no file id.",
      );
    }
    const meta = await tokenCtx.run((token) =>
      getDriveFileMeta(fetchFn, token, uploaded.id),
    );
    if (meta.md5Checksum !== localMd5) {
      try {
        await tokenCtx.run((token) =>
          deleteDriveFile(fetchFn, token, uploaded.id),
        );
      } catch {
        // Best effort cleanup of the bad copy.
      }
      throw new DriveArchiveError(
        "DRIVE_MANIFEST_UPLOAD_FAILED",
        "Drive manifest copy failed MD5 verification. Local manifest kept.",
      );
    }
    const duplicates = await tokenCtx.run((token) =>
      findDriveChildren(fetchFn, token, destFolder, ARCHIVE_MANIFEST_FILE, {
        fileOnly: true,
      }),
    );
    for (const duplicate of duplicates) {
      if (duplicate.id === uploaded.id) continue;
      try {
        await tokenCtx.run((token) =>
          deleteDriveFile(fetchFn, token, duplicate.id),
        );
      } catch {
        // A leftover duplicate is harmless: rebuild picks the newest.
      }
    }
    manifest.drive_manifest_file_id = uploaded.id;
    manifest.drive_manifest_md5 = canonicalMd5;
    writeManifest(jobId, manifest);
    return { skipped: false, driveFileId: uploaded.id };
  }

  async function rebuildManifestFromDrive(tokenCtx, archiveRootId, jobId) {
    const analysisFolder = await tokenCtx.run((token) =>
      findDriveChild(fetchFn, token, archiveRootId, "analysis", {
        folderOnly: true,
      }),
    );
    if (!analysisFolder) return null;
    const jobFolder = await tokenCtx.run((token) =>
      findDriveChild(fetchFn, token, analysisFolder.id, jobId, {
        folderOnly: true,
      }),
    );
    if (!jobFolder) return null;
    const copies = await tokenCtx.run((token) =>
      findDriveChildren(fetchFn, token, jobFolder.id, ARCHIVE_MANIFEST_FILE, {
        fileOnly: true,
      }),
    );
    if (copies.length === 0) return null;
    const newestFirst = [...copies].sort(
      (a, b) =>
        (Date.parse(b.modifiedTime || b.createdTime || "") || 0) -
        (Date.parse(a.modifiedTime || a.createdTime || "") || 0),
    );
    const tempPath = `${manifestPath(jobId)}.rebuild-tmp`;
    fs.mkdirSync(path.dirname(tempPath), { recursive: true });
    for (const copy of newestFirst) {
      try {
        await tokenCtx.run((token) =>
          downloadDriveFile(fetchFn, token, copy.id, tempPath, fs),
        );
        const parsed = JSON.parse(fs.readFileSync(tempPath, "utf8"));
        const manifest = sanitizeManifest(parsed, jobId, true);
        if (!manifest) continue;
        manifest.drive_manifest_file_id = copy.id;
        manifest.drive_manifest_md5 = manifestCanonicalMd5(manifest);
        writeManifest(jobId, manifest);
        return manifest;
      } catch (err) {
        if (isStopError(err)) throw err;
        // Corrupt or unreadable copy: try the next newest.
        continue;
      } finally {
        try {
          fs.rmSync(tempPath, { force: true });
          fs.rmSync(`${tempPath}.tmp`, { force: true });
        } catch {
          // Cleanup must not mask the rebuild result.
        }
      }
    }
    return null;
  }

  // Local manifest, rebuilt from Drive when missing or corrupt. A
  // corrupt local manifest with no usable Drive copy fails closed
  // instead of being overwritten with a fresh, empty index.
  async function ensureManifest(jobId, tokenCtx, archiveRootId, options = {}) {
    const local = readManifestState(jobId);
    if (local.state === "ok") return { manifest: local.manifest, rebuilt: false };
    const rebuilt = await rebuildManifestFromDrive(
      tokenCtx,
      archiveRootId,
      jobId,
    );
    if (rebuilt) return { manifest: rebuilt, rebuilt: true };
    if (local.state === "corrupt") {
      throw new DriveArchiveError(
        "DRIVE_MANIFEST_CORRUPT",
        `Local archive manifest for ${jobId} is corrupt and no usable Drive manifest copy was found. Nothing was changed; check the Drive archive folder or remove the corrupt archive_state.json to re-archive from scratch.`,
      );
    }
    if (options.required) return { manifest: null, rebuilt: false };
    return { manifest: freshManifest(jobId), rebuilt: false };
  }

  function renderTargetPath(jobId, entry) {
    const root = entry.renders_root || rendersRootOf();
    const resolvedRoot = path.resolve(jobRendersDir(jobId, root));
    const parts = String(entry.relative_path || "").split("/");
    if (!isSafeRelativePath(entry.relative_path)) {
      throw new DriveArchiveError(
        "INVALID_ARCHIVE_PATH",
        `Archive manifest path is unsafe: ${entry.relative_path}`,
      );
    }
    const target = path.resolve(resolvedRoot, ...parts);
    if (target !== resolvedRoot && !target.startsWith(resolvedRoot + path.sep)) {
      throw new DriveArchiveError(
        "INVALID_ARCHIVE_PATH",
        `Archive manifest path escapes its folder: ${entry.relative_path}`,
      );
    }
    return { root, target };
  }

  // Delete-time re-verification. Every check must pass for a file to
  // be deleted; any doubt keeps the local file and records why.
  async function pruneVerifiedRenders(jobId, manifest, tokenCtx) {
    let pruned = 0;
    let bytes = 0;
    const skipped = [];
    let stoppedError = null;
    for (const entry of manifest.files) {
      if (entry.kind !== "render" || entry.status !== "verified") continue;
      if (entry.pruned_at) continue;
      const skip = (error) => {
        entry.last_prune_error = error;
        skipped.push({ relativePath: entry.relative_path, error });
      };
      let root;
      let target;
      try {
        ({ root, target } = renderTargetPath(jobId, entry));
      } catch (err) {
        skip(err.message);
        continue;
      }
      // Renders root identity: prune only from the root this entry
      // was archived from (legacy entries without a root use the
      // current root, still guarded by local + Drive MD5 checks).
      const rootDir = jobRendersDir(jobId, root);
      const localExists =
        fs.existsSync(target) && fs.statSync(target).isFile();
      if (!localExists && entry.renders_root && !fs.existsSync(rootDir)) {
        skip(
          `Renders folder recorded for this job no longer exists (${root}); local file location is unknown, nothing deleted.`,
        );
        continue;
      }
      if (!entry.drive_file_id || !entry.md5 || typeof entry.size !== "number") {
        skip("Archive manifest entry has no verified Drive copy recorded.");
        continue;
      }
      if (localExists) {
        const stat = fs.statSync(target);
        if (stat.size !== entry.size) {
          skip(
            `Local file changed since archive (size ${stat.size} vs archived ${entry.size}); kept. Re-archive to update the Drive copy.`,
          );
          continue;
        }
        const localMd5 = await computeFileMd5(fs, target);
        if (localMd5 !== entry.md5) {
          skip(
            "Local file changed since archive (MD5 mismatch); kept. Re-archive to update the Drive copy.",
          );
          continue;
        }
      }
      let meta;
      try {
        meta = await tokenCtx.run((token) =>
          getDriveFileMeta(fetchFn, token, entry.drive_file_id),
        );
      } catch (err) {
        const message = redactSensitiveText(
          err && err.message ? err.message : String(err),
        );
        skip(`Drive copy could not be verified before prune: ${message}`);
        if (isStopError(err)) {
          stoppedError = message;
          break;
        }
        continue;
      }
      if (meta.size !== entry.size || meta.md5Checksum !== entry.md5) {
        skip(
          `Drive copy no longer matches the archive manifest (Drive ${meta.size} bytes, md5 ${meta.md5Checksum}; archived ${entry.size} bytes, md5 ${entry.md5}); local file kept.`,
        );
        continue;
      }
      if (localExists) {
        fs.rmSync(target, { force: true });
        if (fs.existsSync(target)) {
          skip("Local file could not be deleted; kept.");
          continue;
        }
        bytes += entry.size;
      }
      entry.pruned_at = now().toISOString();
      entry.last_prune_error = null;
      pruned += 1;
    }
    return { pruned, bytes, skipped, stoppedError };
  }

  async function deleteReplacedCopies(tokenCtx, ids) {
    const warnings = [];
    for (const id of [...new Set(ids)]) {
      try {
        await tokenCtx.run((token) => deleteDriveFile(fetchFn, token, id));
      } catch (err) {
        warnings.push(
          redactSensitiveText(err && err.message ? err.message : String(err)),
        );
      }
    }
    return warnings;
  }

  async function archiveJobNow(jobId, options = {}) {
    assertSafeArchiveJobId(jobId);
    emit({ jobId, phase: "started", reason: options.reason || "manual" });
    let manifest = null;
    try {
      const archiveRootId = requireSetup();
      const tokenCtx = createTokenContext();
      const ensured = await ensureManifest(jobId, tokenCtx, archiveRootId);
      manifest = ensured.manifest;
      const byKey = new Map(
        manifest.files.map((entry) => [entryKey(entry), entry]),
      );
      const priorByKindRel = new Map();
      for (const entry of manifest.files) {
        const key = `${entry.kind}:${entry.relative_path}`;
        if (!priorByKindRel.has(key)) priorByKindRel.set(key, []);
        priorByKindRel.get(key).push(entry);
      }
      const localFiles = collectLocalFiles(jobId, manifest);
      const verifiedBefore = manifest.files.filter(
        (entry) => entry.status === "verified",
      ).length;
      if (localFiles.length === 0 && verifiedBefore === 0) {
        const message = `Nothing to archive for ${jobId}: no local analysis or render files and no verified archive entries.`;
        emit({ jobId, phase: "failed", error: message });
        return {
          ok: false,
          jobId,
          archived: 0,
          failed: 1,
          failures: [{ relativePath: null, error: message }],
          pruned: 0,
          pruneSkipped: [],
          error: message,
          code: "DRIVE_ARCHIVE_EMPTY",
          manifest,
        };
      }
      const failures = [];
      const replacedIds = [];
      let stopped = false;
      for (const file of localFiles) {
        if (stopped) break;
        const key = entryKey({
          kind: file.kind,
          relative_path: file.relativePath,
          renders_root: file.rendersRoot || null,
        });
        const priorEntries =
          priorByKindRel.get(`${file.kind}:${file.relativePath}`) || [];
        try {
          const { entry, reused, replacedDriveFileIds } = await archiveOneFile(
            tokenCtx,
            archiveRootId,
            jobId,
            file,
            priorEntries,
          );
          // A legacy entry (no renders root) for the same file is
          // superseded by the rooted entry.
          for (const prior of priorEntries) {
            if (entryKey(prior) !== key) byKey.delete(entryKey(prior));
          }
          byKey.set(key, entry);
          replacedIds.push(...replacedDriveFileIds);
          manifest.files = Array.from(byKey.values());
          manifest.renders_roots = manifestRendersRoots(manifest, localFiles);
          manifest.last_error = null;
          writeManifest(jobId, manifest);
          emit({
            jobId,
            phase: "file-verified",
            kind: file.kind,
            relativePath: file.relativePath,
            reused,
          });
        } catch (err) {
          const message = redactSensitiveText(
            err && err.message ? err.message : String(err),
          );
          const priorVerified = priorEntries.find(
            (entry) => entry.status === "verified",
          );
          if (priorVerified) {
            // A transient failure never downgrades a verified entry.
            // The verified Drive copy stays authoritative; prune
            // still re-checks local MD5, so a changed local file
            // cannot be deleted against the old copy.
            priorVerified.last_archive_error = message;
            byKey.set(entryKey(priorVerified), priorVerified);
          } else {
            byKey.set(key, {
              relative_path: file.relativePath,
              kind: file.kind,
              drive_file_id: null,
              drive_folder_id: null,
              size: null,
              md5: null,
              status: "failed",
              archived_at: null,
              pruned_at: null,
              restored_at: null,
              renders_root: file.kind === "render" ? file.rendersRoot : null,
              error: message,
              last_archive_error: message,
              last_prune_error: null,
            });
          }
          manifest.files = Array.from(byKey.values());
          manifest.renders_roots = manifestRendersRoots(manifest, localFiles);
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
          if (isStopError(err)) stopped = true;
        }
      }
      manifest.files = Array.from(byKey.values());
      manifest.renders_roots = manifestRendersRoots(manifest, localFiles);
      writeManifest(jobId, manifest);

      // The Drive manifest copy must be saved before any prune, so
      // the index survives even if the laptop copy is lost next.
      let manifestUploadError = null;
      try {
        await uploadManifestToDrive(tokenCtx, archiveRootId, jobId, manifest);
      } catch (err) {
        manifestUploadError = redactSensitiveText(
          err && err.message ? err.message : String(err),
        );
        failures.push({ relativePath: ARCHIVE_MANIFEST_FILE, error: manifestUploadError });
      }

      let pruned = 0;
      let pruneSkipped = [];
      const renderEntries = manifest.files.filter(
        (entry) => entry.kind === "render",
      );
      const allRendersVerified =
        renderEntries.length > 0 &&
        renderEntries.every((entry) => entry.status === "verified");
      if (
        options.prune === true &&
        failures.length === 0 &&
        allRendersVerified
      ) {
        const pruneResult = await pruneVerifiedRenders(jobId, manifest, tokenCtx);
        pruned = pruneResult.pruned;
        pruneSkipped = pruneResult.skipped;
        if (pruneResult.stoppedError) {
          failures.push({ relativePath: null, error: pruneResult.stoppedError });
        }
        writeManifest(jobId, manifest);
        try {
          await uploadManifestToDrive(tokenCtx, archiveRootId, jobId, manifest);
        } catch (err) {
          const message = redactSensitiveText(
            err && err.message ? err.message : String(err),
          );
          failures.push({ relativePath: ARCHIVE_MANIFEST_FILE, error: message });
        }
      }

      // Old copies are deleted only after the new manifest pointers
      // are saved locally and in Drive.
      const replaceWarnings =
        failures.length === 0
          ? await deleteReplacedCopies(tokenCtx, replacedIds)
          : [];

      const doc = writeManifest(jobId, manifest);
      const ok = failures.length === 0 && pruneSkipped.length === 0;
      const result = {
        ok,
        jobId,
        archived: doc.files.filter((entry) => entry.status === "verified").length,
        failed: failures.length,
        failures,
        pruned,
        pruneSkipped,
        manifest: doc,
        rebuiltManifest: ensured.rebuilt,
        warnings: replaceWarnings,
        ...(manifestUploadError ? { code: "DRIVE_MANIFEST_UPLOAD_FAILED" } : {}),
      };
      emit({
        jobId,
        phase: ok ? "completed" : "failed",
        archived: result.archived,
        failed: result.failed,
        pruned,
        error: failures.length > 0 ? failures[0].error : null,
      });
      if (log && typeof log.info === "function") {
        log.info("drive_archive_job", {
          jobId,
          ok,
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
      if (manifest) {
        manifest.last_error = message;
        try {
          writeManifest(jobId, manifest);
        } catch {
          // The original error matters more than the manifest write.
        }
      }
      emit({ jobId, phase: "failed", error: message });
      if (log && typeof log.warn === "function") {
        log.warn("drive_archive_job_failed", { jobId, error: message });
      }
      return {
        ok: false,
        jobId,
        archived: manifest
          ? manifest.files.filter((entry) => entry.status === "verified").length
          : 0,
        failed: 1,
        failures: [{ relativePath: null, error: message }],
        pruned: 0,
        pruneSkipped: [],
        error: message,
        code: err && err.code ? err.code : "DRIVE_ARCHIVE_FAILED",
        manifest,
      };
    }
  }

  async function pruneJobNow(jobId) {
    assertSafeArchiveJobId(jobId);
    try {
      const archiveRootId = requireSetup();
      const tokenCtx = createTokenContext();
      const { manifest } = await ensureManifest(jobId, tokenCtx, archiveRootId, {
        required: true,
      });
      if (!manifest) {
        return {
          ok: false,
          jobId,
          pruned: 0,
          skipped: [],
          error: "No archive manifest for this job, locally or in Drive. Archive it first.",
        };
      }
      const verifiedRenders = manifest.files.filter(
        (entry) => entry.kind === "render" && entry.status === "verified",
      );
      if (verifiedRenders.length === 0) {
        return {
          ok: false,
          jobId,
          pruned: 0,
          skipped: [],
          error: "No verified render archive for this job. Archive it first; nothing was deleted.",
          manifest,
        };
      }
      const result = await pruneVerifiedRenders(jobId, manifest, tokenCtx);
      writeManifest(jobId, manifest);
      let uploadError = null;
      try {
        await uploadManifestToDrive(tokenCtx, archiveRootId, jobId, manifest);
      } catch (err) {
        uploadError = redactSensitiveText(
          err && err.message ? err.message : String(err),
        );
      }
      const doc = writeManifest(jobId, manifest);
      const ok =
        result.skipped.length === 0 && !result.stoppedError && !uploadError;
      emit({ jobId, phase: "pruned", pruned: result.pruned, ok });
      return {
        ok,
        jobId,
        pruned: result.pruned,
        bytes: result.bytes,
        skipped: result.skipped,
        error: result.stoppedError || uploadError || (result.skipped[0] && result.skipped[0].error) || null,
        manifest: doc,
      };
    } catch (err) {
      const message = redactSensitiveText(
        err && err.message ? err.message : String(err),
      );
      return {
        ok: false,
        jobId,
        pruned: 0,
        skipped: [],
        error: message,
        code: err && err.code ? err.code : "DRIVE_PRUNE_FAILED",
      };
    }
  }

  function getJobArchiveStatus(jobId) {
    assertSafeArchiveJobId(jobId);
    const { state, manifest } = readManifestState(jobId);
    const files = manifest ? manifest.files : [];
    return {
      jobId,
      hasManifest: Boolean(manifest),
      manifestState: state,
      updatedAt: manifest ? manifest.updated_at : null,
      lastError: manifest ? manifest.last_error : null,
      verified: files.filter((entry) => entry.status === "verified").length,
      failed: files.filter((entry) => entry.status === "failed").length,
      pruned: files.filter((entry) => entry.pruned_at).length,
      rendersRoots: manifest ? knownRendersRoots(manifest) : [rendersRootOf()],
      driveManifestFileId: manifest ? manifest.drive_manifest_file_id : null,
      files,
    };
  }

  function restoreTargetPath(jobId, entry) {
    let root =
      entry.kind === "render"
        ? entry.renders_root || rendersRootOf()
        : null;
    // Restore old-root renders into their recorded root when it still
    // exists; when that folder is gone, restore into the active root
    // instead of recreating a folder the user moved away from.
    if (
      entry.kind === "render" &&
      entry.renders_root &&
      !sameRoot(entry.renders_root, rendersRootOf()) &&
      !fs.existsSync(jobRendersDir(jobId, entry.renders_root))
    ) {
      root = rendersRootOf();
    }
    const rootDir =
      entry.kind === "render"
        ? jobRendersDir(jobId, root)
        : jobAnalysisDir(jobId);
    const resolvedRoot = path.resolve(rootDir);
    if (!isSafeRelativePath(entry.relative_path)) {
      throw new DriveArchiveError(
        "INVALID_ARCHIVE_PATH",
        `Archive manifest path is unsafe: ${entry.relative_path}`,
      );
    }
    if (NEVER_ARCHIVE.has(entry.relative_path.split("/").pop())) {
      throw new DriveArchiveError(
        "INVALID_ARCHIVE_PATH",
        `Archive manifest path is never restored: ${entry.relative_path}`,
      );
    }
    if (entry.kind === "analysis" && !ANALYSIS_ALLOWLIST.has(entry.relative_path)) {
      throw new DriveArchiveError(
        "INVALID_ARCHIVE_PATH",
        `Archive manifest analysis file is not allowlisted: ${entry.relative_path}`,
      );
    }
    const parts = entry.relative_path.split("/");
    const target = path.resolve(resolvedRoot, ...parts);
    if (target !== resolvedRoot && !target.startsWith(resolvedRoot + path.sep)) {
      throw new DriveArchiveError(
        "INVALID_ARCHIVE_PATH",
        `Archive manifest path escapes its folder: ${entry.relative_path}`,
      );
    }
    return { target, root };
  }

  async function restoreJobNow(jobId) {
    assertSafeArchiveJobId(jobId);
    emit({ jobId, phase: "restore-started" });
    const failures = [];
    let restored = 0;
    let skipped = 0;
    let manifest = null;
    let archiveRootId = null;
    let tokenCtx = null;
    try {
      archiveRootId = requireSetup();
      tokenCtx = createTokenContext();
      const ensured = await ensureManifest(jobId, tokenCtx, archiveRootId, {
        required: true,
      });
      manifest = ensured.manifest;
      if (!manifest) {
        const message =
          "No archive manifest for this job, locally or in Drive. Archive it first.";
        return {
          ok: false,
          jobId,
          restored: 0,
          skipped: 0,
          failed: 1,
          failures: [{ relativePath: null, error: message }],
          error: message,
        };
      }
      const verifiedEntries = manifest.files.filter(
        (entry) => entry.status === "verified" && entry.drive_file_id,
      );
      if (verifiedEntries.length === 0) {
        const message = `Nothing verified to restore for ${jobId}. Archive it first.`;
        return {
          ok: false,
          jobId,
          restored: 0,
          skipped: 0,
          failed: 1,
          failures: [{ relativePath: null, error: message }],
          error: message,
          manifest,
        };
      }
      for (const entry of manifest.files) {
        if (entry.status !== "verified" || !entry.drive_file_id) continue;
        try {
          const { target, root } = restoreTargetPath(jobId, entry);
          if (fs.existsSync(target) && fs.statSync(target).isFile()) {
            const localMd5 = await computeFileMd5(fs, target);
            if (fs.statSync(target).size === entry.size && localMd5 === entry.md5) {
              if (entry.pruned_at) {
                entry.pruned_at = null;
                entry.restored_at = now().toISOString();
              }
              if (entry.kind === "render" && root) entry.renders_root = root;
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
            await tokenCtx.run((token) =>
              downloadDriveFile(fetchFn, token, entry.drive_file_id, tempTarget, fs),
            );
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
          if (entry.kind === "render" && root) entry.renders_root = root;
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
          if (isStopError(err)) break;
        }
      }
    } catch (err) {
      const message = redactSensitiveText(
        err && err.message ? err.message : String(err),
      );
      failures.push({ relativePath: null, error: message });
    }
    let doc = manifest;
    if (manifest) {
      manifest.last_error = failures.length > 0 ? failures[0].error : null;
      manifest.renders_roots = manifestRendersRoots(manifest);
      doc = writeManifest(jobId, manifest);
      if (tokenCtx && archiveRootId) {
        try {
          await uploadManifestToDrive(tokenCtx, archiveRootId, jobId, manifest);
          doc = writeManifest(jobId, manifest);
        } catch (err) {
          failures.push({
            relativePath: ARCHIVE_MANIFEST_FILE,
            error: redactSensitiveText(
              err && err.message ? err.message : String(err),
            ),
          });
        }
      }
    }
    const result = {
      ok: failures.length === 0 && restored + skipped > 0,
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

  async function bulkPruneNow() {
    let pruned = 0;
    let bytes = 0;
    const jobs = [];
    const skipped = [];
    const failures = [];
    let entries;
    try {
      entries = fs.existsSync(analysisRoot)
        ? fs.readdirSync(analysisRoot, { withFileTypes: true })
        : [];
    } catch {
      entries = [];
    }
    const jobIdSet = new Set(
      entries
        .filter((entry) => entry.isDirectory() && JOB_ID_PATTERN.test(entry.name))
        .map((entry) => entry.name),
    );
    // Jobs whose analysis dir is gone can still be pruned through a
    // Drive-rebuilt manifest when their renders folder remains.
    try {
      const rendersRoot = rendersRootOf();
      if (rendersRoot && fs.existsSync(rendersRoot)) {
        for (const entry of fs.readdirSync(rendersRoot, { withFileTypes: true })) {
          if (entry.isDirectory() && JOB_ID_PATTERN.test(entry.name)) {
            jobIdSet.add(entry.name);
          }
        }
      }
    } catch {
      // Analysis-dir discovery above still applies.
    }
    const jobIds = [...jobIdSet].sort();
    let archiveRootId;
    let tokenCtx;
    try {
      archiveRootId = requireSetup();
      tokenCtx = createTokenContext();
    } catch (err) {
      return {
        ok: false,
        pruned: 0,
        bytes: 0,
        jobs: [],
        skipped: [],
        failures: [
          {
            jobId: null,
            error: redactSensitiveText(
              err && err.message ? err.message : String(err),
            ),
          },
        ],
        error: redactSensitiveText(err && err.message ? err.message : String(err)),
      };
    }
    for (const jobId of jobIds) {
      let manifest;
      try {
        const ensured = await ensureManifest(jobId, tokenCtx, archiveRootId, {
          required: true,
        });
        manifest = ensured.manifest;
      } catch (err) {
        failures.push({
          jobId,
          error: redactSensitiveText(
            err && err.message ? err.message : String(err),
          ),
        });
        if (isStopError(err)) break;
        continue;
      }
      if (!manifest) continue;
      const hasVerifiedRender = manifest.files.some(
        (entry) =>
          entry.kind === "render" &&
          entry.status === "verified" &&
          !entry.pruned_at,
      );
      if (!hasVerifiedRender) continue;
      const result = await pruneVerifiedRenders(jobId, manifest, tokenCtx);
      writeManifest(jobId, manifest);
      try {
        await uploadManifestToDrive(tokenCtx, archiveRootId, jobId, manifest);
      } catch (err) {
        failures.push({
          jobId,
          error: redactSensitiveText(
            err && err.message ? err.message : String(err),
          ),
        });
      }
      pruned += result.pruned;
      bytes += result.bytes;
      for (const skip of result.skipped) skipped.push({ jobId, ...skip });
      if (result.pruned > 0) {
        jobs.push({ jobId, pruned: result.pruned });
        emit({ jobId, phase: "pruned", pruned: result.pruned });
      }
      if (result.stoppedError) {
        failures.push({ jobId, error: result.stoppedError });
        break;
      }
    }
    return {
      ok: failures.length === 0 && skipped.length === 0,
      pruned,
      bytes,
      jobs,
      skipped,
      failures,
      error:
        (failures[0] && failures[0].error) ||
        (skipped[0] && skipped[0].error) ||
        null,
    };
  }

  return {
    archiveJob: (jobId, options) => enqueue(() => archiveJobNow(jobId, options)),
    pruneJob: (jobId) => enqueue(() => pruneJobNow(jobId)),
    restoreJob: (jobId) => enqueue(() => restoreJobNow(jobId)),
    bulkPruneVerified: () => enqueue(() => bulkPruneNow()),
    getJobArchiveStatus,
    invalidateFolderCache: () => folderCache.clear(),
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
  computeFileMd5Sync,
  createDriveArchiveService,
};
