"use strict";

const fsDefault = require("fs");
const pathDefault = require("path");
const cryptoDefault = require("crypto");
const { spawn: spawnDefault } = require("child_process");

function readJsonFile(fs, filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch (err) {
    if (err.code === "ENOENT" || err instanceof SyntaxError) return null;
    throw err;
  }
}

function listAnalysisJobs({
  fs = fsDefault,
  path = pathDefault,
  cacheDir,
  vodId,
} = {}) {
  if (
    typeof cacheDir !== "string" ||
    typeof vodId !== "string" ||
    !vodId ||
    !fs.existsSync(cacheDir)
  )
    return [];

  return fs
    .readdirSync(cacheDir, { withFileTypes: true })
    .filter(
      (entry) => entry.isDirectory() && /^job_[A-Za-z0-9_-]+$/.test(entry.name),
    )
    .map((entry) => {
      const jobDir = path.join(cacheDir, entry.name);
      const checkpoint = readJsonFile(fs, path.join(jobDir, "checkpoint.json"));
      const workerArgs = readJsonFile(
        fs,
        path.join(jobDir, "worker_args.json"),
      );
      const metadata =
        checkpoint && checkpoint.vod_id ? checkpoint : workerArgs;
      if (
        !metadata ||
        metadata.vod_id !== vodId ||
        (metadata.job_id && metadata.job_id !== entry.name) ||
        (checkpoint && checkpoint.vod_id !== vodId)
      ) {
        return null;
      }

      const checkpointValid = Boolean(
        checkpoint &&
        typeof checkpoint === "object" &&
        !Array.isArray(checkpoint) &&
        typeof checkpoint.status === "string" &&
        checkpoint.status.length > 0 &&
        (!checkpoint.job_id || checkpoint.job_id === entry.name) &&
        checkpoint.vod_id === vodId,
      );
      const updatedAt = checkpointValid
        ? checkpoint.updated_at || checkpoint.created_at || null
        : workerArgs.updated_at || null;
      return {
        jobId: entry.name,
        status:
          checkpointValid && typeof checkpoint.status === "string"
            ? checkpoint.status
            : "UNKNOWN",
        updatedAt: typeof updatedAt === "string" ? updatedAt : null,
        hasCandidateResults: fs.existsSync(
          path.join(jobDir, "candidate_highlights.json"),
        ),
        needsRecovery: !checkpointValid,
        source:
          checkpoint && typeof checkpoint.source === "string"
            ? checkpoint.source
            : null,
        backend:
          checkpoint && typeof checkpoint.backend === "string"
            ? checkpoint.backend
            : null,
        errorMessage:
          checkpoint && typeof checkpoint.error_message === "string"
            ? checkpoint.error_message
            : null,
      };
    })
    .filter(Boolean)
    .sort((left, right) => {
      const leftTime = Date.parse(left.updatedAt || "");
      const rightTime = Date.parse(right.updatedAt || "");
      return (
        (Number.isFinite(rightTime) ? rightTime : 0) -
        (Number.isFinite(leftTime) ? leftTime : 0)
      );
    });
}

/**
 * Register VOD import, probing, library registry, thumbnail, and app info IPC handlers.
 */
function registerVodIpc(ctx) {
  const { ipcMain, dialog, app, paths, registry, helpers, log } = ctx;
  const fs = ctx.fs || fsDefault;
  const path = ctx.path || pathDefault;
  const crypto = ctx.crypto || cryptoDefault;
  const spawn = ctx.spawn || spawnDefault;

  const { MEDIA_DIR, THUMB_DIR, DATA_DIR } = paths;
  const {
    loadRegistry,
    saveRegistry,
    ffprobeExec,
    parseProbedMeta,
    extractThumbnail,
    computeHeaderFingerprint,
    computeFullSha256,
    assertSafeDest,
    assertSafeDataPath,
  } = helpers;

  ipcMain.handle("open-file-dialog", async () => {
    const result = await dialog.showOpenDialog({
      title: "Select VOD File",
      filters: [
        {
          name: "Video Files",
          extensions: ["mp4", "mkv", "mov", "avi", "webm", "ts", "flv", "m4v"],
        },
        { name: "All Files", extensions: ["*"] },
      ],
      properties: ["openFile"],
    });
    if (result.canceled || result.filePaths.length === 0) return null;
    const fp = result.filePaths[0];
    const stat = fs.statSync(fp);
    return { filePath: fp, fileName: path.basename(fp), fileSize: stat.size };
  });

  ipcMain.handle("probe-video", async (_e, filePath) => {
    if (typeof filePath !== "string" || !filePath)
      throw new Error("Invalid path");
    if (!fs.existsSync(filePath)) throw new Error("File does not exist");
    if (!fs.statSync(filePath).isFile()) throw new Error("Path is not a file");
    const raw = await ffprobeExec(filePath);
    return parseProbedMeta(raw);
  });

  ipcMain.handle("import-vod", async (_e, filePath) => {
    if (typeof filePath !== "string" || !filePath)
      throw new Error("Invalid path");
    if (!fs.existsSync(filePath)) throw new Error("Source file does not exist");

    const stat = fs.statSync(filePath);
    if (!stat.isFile()) throw new Error("Source is not a file");

    // Probe first - reject bad files before touching the registry.
    let meta;
    try {
      const raw = await ffprobeExec(filePath);
      meta = parseProbedMeta(raw);
    } catch (err) {
      throw new Error(`Validation failed: ${err.message}`, { cause: err });
    }

    // Duplicate verification: preliminary filter by size/header, followed by full SHA-256 equality check.
    const fileSize = stat.size;
    const headerFingerprint = computeHeaderFingerprint(filePath);
    const reg = loadRegistry();

    const candidates = reg.vods.filter((v) => {
      const vSize = v.meta?.fileSize || v.fileSize;
      return (
        vSize === fileSize ||
        (v.headerFingerprint && v.headerFingerprint === headerFingerprint)
      );
    });

    let fullSha256 = null;
    if (candidates.length > 0) {
      fullSha256 = await computeFullSha256(filePath);
      for (const candidate of candidates) {
        let candidateSha = candidate.sha256;
        if (
          !candidateSha &&
          candidate.storedPath &&
          fs.existsSync(candidate.storedPath)
        ) {
          candidateSha = await computeFullSha256(candidate.storedPath);
          candidate.sha256 = candidateSha;
          saveRegistry(reg);
        }
        if (candidateSha === fullSha256) {
          return { duplicate: true, vod: candidate };
        }
      }
    }

    const vodId = `vod_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const ext = path.extname(filePath);
    const baseName = path.basename(filePath, ext);
    const safeBase = baseName.replace(/[^a-zA-Z0-9_\-.]/g, "_").slice(0, 120);
    let destName = `${safeBase}${ext}`;
    let destPath = path.join(MEDIA_DIR, destName);

    // Collision handling: append vodId segment if name already exists.
    if (fs.existsSync(destPath)) {
      destName = `${safeBase}_${vodId}${ext}`;
      destPath = path.join(MEDIA_DIR, destName);
    }
    assertSafeDest(destPath);

    // Copy file using streaming to handle large VODs without loading into RAM.
    let finalSha256 = fullSha256;
    try {
      await new Promise((resolve, reject) => {
        const src = fs.createReadStream(filePath);
        const dst = fs.createWriteStream(destPath);
        const hashStream = !finalSha256 ? crypto.createHash("sha256") : null;

        src.on("data", (chunk) => {
          if (hashStream) hashStream.update(chunk);
        });
        src.on("error", (err) => {
          dst.destroy();
          reject(err);
        });
        dst.on("error", (err) => {
          src.destroy();
          reject(err);
        });
        dst.on("finish", () => {
          if (hashStream) finalSha256 = hashStream.digest("hex");
          resolve();
        });
        src.pipe(dst);
      });
    } catch (copyErr) {
      if (fs.existsSync(destPath)) {
        try {
          fs.unlinkSync(destPath);
        } catch (unlinkErr) {
          log.warn(
            "Failed to clean up partial imported media copy:",
            unlinkErr.message,
          );
        }
      }
      throw new Error(`File copy failed: ${copyErr.message}`, {
        cause: copyErr,
      });
    }

    try {
      const thumbPath = await extractThumbnail(destPath, vodId, meta.duration);

      const record = {
        id: vodId,
        originalName: path.basename(filePath),
        storedName: destName,
        storedPath: destPath,
        thumbnailPath: thumbPath,
        sha256: finalSha256,
        fingerprint: finalSha256,
        headerFingerprint,
        importedAt: new Date().toISOString(),
        status: "imported",
        meta: {
          ...meta,
          fileSize: stat.size,
        },
      };

      reg.vods.push(record);
      saveRegistry(reg);

      return { duplicate: false, vod: record };
    } catch (regErr) {
      if (fs.existsSync(destPath)) {
        try {
          fs.unlinkSync(destPath);
        } catch (unlinkErr) {
          log.warn(
            "Failed to clean up unregistered media copy:",
            unlinkErr.message,
          );
        }
      }
      throw regErr;
    }
  });

  ipcMain.handle("list-vods", async () => {
    const reg = loadRegistry();
    return reg.vods.map((v) => ({
      ...v,
      hasThumbnail: !!v.thumbnailPath,
      analysisJobs: listAnalysisJobs({
        fs,
        path,
        cacheDir: paths.ANALYSIS_CACHE_DIR,
        vodId: v.id,
      }),
    }));
  });

  ipcMain.handle("delete-vod-record", async (_e, vodId) => {
    if (typeof vodId !== "string" || !vodId) throw new Error("Invalid id");
    const reg = loadRegistry();
    const idx = reg.vods.findIndex((v) => v.id === vodId);
    if (idx === -1) throw new Error("Record not found");
    const [removed] = reg.vods.splice(idx, 1);
    saveRegistry(reg);
    for (const p of [removed.storedPath, removed.thumbnailPath]) {
      if (p) {
        try {
          assertSafeDataPath(p);
          if (fs.existsSync(p)) fs.unlinkSync(p);
        } catch (unlinkErr) {
          log.warn(
            `Could not delete stored VOD asset (${p}):`,
            unlinkErr.message,
          );
        }
      }
    }
    return { ok: true };
  });

  ipcMain.handle("get-thumbnail-data", async (_e, vodId) => {
    if (typeof vodId !== "string" || !vodId) return null;
    const thumbPath = path.join(THUMB_DIR, `${vodId}.jpg`);
    if (!fs.existsSync(thumbPath)) return null;
    const data = fs.readFileSync(thumbPath);
    return `data:image/jpeg;base64,${data.toString("base64")}`;
  });

  ipcMain.handle("get-app-info", async () => ({
    version: app.getVersion(),
    dataDir: DATA_DIR,
    mediaDir: MEDIA_DIR,
    ffprobeAvailable: !!(await new Promise((r) => {
      let done = false;
      const p = spawn("ffprobe", ["-version"], {
        shell: false,
        stdio: "ignore",
      });
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        registry.terminateProcessTree(p);
        r(false);
      }, 5000);
      p.on("close", (c) => {
        clearTimeout(timer);
        if (done) return;
        done = true;
        r(c === 0);
      });
      p.on("error", () => {
        clearTimeout(timer);
        if (done) return;
        done = true;
        r(false);
      });
    })),
  }));
}

module.exports = {
  listAnalysisJobs,
  registerVodIpc,
};
