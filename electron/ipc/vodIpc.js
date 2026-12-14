"use strict";

const fsDefault = require("fs");
const pathDefault = require("path");
const cryptoDefault = require("crypto");
const { spawn: spawnDefault } = require("child_process");
const { reconcileColabJob } = require("../colab/reconciler");
const { sanitizeColabErrorMessage } = require("../colab/mcpClient");
const {
  computePartialFingerprint,
  importModeOf,
  resolveVodMediaPath,
  checkVodSource,
  validateRelinkCandidate,
} = require("../vodMedia");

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
  // Optional liveness probe (jobId) => boolean, wired by main.js from the
  // local worker registry and both Colab runners. When absent, RUNNING is
  // reported as-is (old behavior): the function cannot know liveness.
  isJobLive,
  // Optional clock for the reconciler (defaults to Date.now). Tests inject
  // a fixed clock so heartbeat freshness is deterministic.
  nowFn,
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
      let status =
        checkpointValid && typeof checkpoint.status === "string"
          ? checkpoint.status
          : "UNKNOWN";
      // Legacy checkpoints can carry a raw traceback; surface only
      // the plain sentence even when the reconciler is not wired.
      let errorMessage = checkpoint
        ? sanitizeColabErrorMessage(checkpoint.error_message, {
            backend:
              typeof checkpoint.backend === "string" ? checkpoint.backend : null,
            source: typeof checkpoint.source === "string" ? checkpoint.source : null,
          })
        : null;
      let needsRecovery = !checkpointValid;
      // Stale RUNNING after app restart: a checkpoint that says RUNNING
      // with no live runner job must not keep showing RUNNING forever.
      // Reconciled at read time, never persisted back: a list call must
      // not mutate checkpoints (the runner may still be about to write
      // COMPLETED/FAILED), and the UNKNOWN derivation is deterministic
      // from live state at read time. Never silently FAILED or
      // COMPLETED: UNKNOWN with a recovery notice, matching the
      // Highlight Review UNKNOWN notice.
      if (status === "RUNNING" && typeof isJobLive === "function") {
        let live;
        try {
          live = isJobLive(entry.name) === true;
        } catch {
          live = false;
        }
        if (!live) {
          status = "UNKNOWN";
          needsRecovery = true;
          errorMessage =
            errorMessage ||
            "This job was still marked RUNNING when the app restarted, but no live analysis job was found for it. Its outcome is unknown: start a new analysis to replace it.";
        }
      }
      // Phase 2: when liveness is wired, the reconciler derives the state
      // from durable sources (registry, manifest, session record, local
      // outputs) instead of the single stale-RUNNING rule above. It adds
      // the derived-COMPLETED rule (valid outputs on disk with no terminal
      // checkpoint), the detached-live re-attach offer, and the orphaned
      // state. When liveness is not wired, the old behavior above stands.
      let health = status === "COMPLETED" ? "HEALTHY" : "UNKNOWN";
      let derivedCompleted = false;
      let lastVerifiedStage = null;
      let retryFromStage = null;
      let retryFromScratch = true;
      let reattachOffer = false;
      if (typeof isJobLive === "function") {
        try {
          const rec = reconcileColabJob(entry.name, {
            fs,
            path,
            cacheDir,
            isJobLive,
            nowFn,
          });
          status = rec.status;
          health = rec.health;
          derivedCompleted = rec.derivedCompleted;
          lastVerifiedStage = rec.lastVerifiedStage;
          retryFromStage = rec.retryFromStage;
          retryFromScratch = rec.retryFromScratch;
          reattachOffer = rec.reattachOffer;
          needsRecovery = rec.needsRecovery;
          errorMessage = rec.errorMessage;
        } catch {
          // A reconciler failure keeps the pre-computed status: a list
          // call must never fail because one job cannot be reconciled.
        }
      }
      return {
        jobId: entry.name,
        status,
        health,
        updatedAt: typeof updatedAt === "string" ? updatedAt : null,
        hasCandidateResults: fs.existsSync(
          path.join(jobDir, "candidate_highlights.json"),
        ),
        needsRecovery,
        derivedCompleted,
        lastVerifiedStage,
        retryFromStage,
        retryFromScratch,
        reattachOffer,
        source:
          checkpoint && typeof checkpoint.source === "string"
            ? checkpoint.source
            : null,
        backend:
          checkpoint && typeof checkpoint.backend === "string"
            ? checkpoint.backend
            : null,
        errorMessage,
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

  ipcMain.handle("import-vod", async (_e, payload) => {
    const filePath =
      typeof payload === "string" ? payload : payload && payload.filePath;
    const importMode =
      payload && payload.mode === "reference" ? "reference" : "copy";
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
        const candidatePath = resolveVodMediaPath(candidate, MEDIA_DIR, path);
        if (
          !candidateSha &&
          candidatePath &&
          fs.existsSync(candidatePath)
        ) {
          candidateSha = await computeFullSha256(candidatePath);
          candidate.sha256 = candidateSha;
          saveRegistry(reg);
        }
        if (candidateSha === fullSha256) {
          return { duplicate: true, vod: candidate };
        }
      }
    }

    const vodId = `vod_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    if (importMode === "reference") {
      const identity = computePartialFingerprint(filePath, fs);
      const thumbPath = await extractThumbnail(filePath, vodId, meta.duration);
      const record = {
        id: vodId,
        originalName: path.basename(filePath),
        storedName: path.basename(filePath),
        storedPath: path.resolve(filePath),
        importMode: "reference",
        sourcePath: path.resolve(filePath),
        sourceSize: identity.size,
        sourceMtimeMs: identity.mtimeMs,
        sourceFingerprint: identity.fingerprint,
        thumbnailPath: thumbPath,
        sha256: fullSha256,
        fingerprint: identity.fingerprint,
        headerFingerprint,
        importedAt: new Date().toISOString(),
        status: "imported",
        meta: { ...meta, fileSize: stat.size },
      };
      reg.vods.push(record);
      saveRegistry(reg);
      return { duplicate: false, vod: record };
    }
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
        importMode: "copy",
        sourcePath: path.resolve(filePath),
        sourceSize: stat.size,
        sourceMtimeMs: Math.round(stat.mtimeMs),
        sourceFingerprint: computePartialFingerprint(destPath, fs).fingerprint,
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
      storedPath: resolveVodMediaPath(v, MEDIA_DIR, path) || v.storedPath,
      importMode: importModeOf(v),
      sourceStatus: checkVodSource(v, { fs, mediaDir: MEDIA_DIR }),
      hasThumbnail: !!v.thumbnailPath,
      analysisJobs: listAnalysisJobs({
        fs,
        path,
        cacheDir: paths.ANALYSIS_CACHE_DIR,
        vodId: v.id,
        // Read at call time: main.js wires this after all IPC modules
        // register, so a RUNNING checkpoint with no live job reads UNKNOWN.
        isJobLive: ctx.isAnalysisJobLive,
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
    const deletable =
      importModeOf(removed) === "reference"
        ? [removed.thumbnailPath]
        : [resolveVodMediaPath(removed, MEDIA_DIR, path), removed.thumbnailPath];
    for (const p of deletable) {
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

  ipcMain.handle("relink-vod", async (_e, payload) => {
    const vodId = payload && payload.vodId;
    if (typeof vodId !== "string" || !vodId) throw new Error("Invalid id");
    const reg = loadRegistry();
    const record = reg.vods.find((v) => v.id === vodId);
    if (!record) throw new Error("Record not found");
    if (importModeOf(record) !== "reference") {
      throw new Error("Only reference imports can be relinked.");
    }
    let candidatePath = payload && payload.filePath;
    if (!candidatePath) {
      const result = await dialog.showOpenDialog({
        title: "Relink reference VOD",
        filters: [
          {
            name: "Video Files",
            extensions: ["mp4", "mkv", "mov", "avi", "webm", "ts", "flv", "m4v"],
          },
          { name: "All Files", extensions: ["*"] },
        ],
        properties: ["openFile"],
      });
      if (result.canceled || result.filePaths.length === 0) {
        return { ok: false, canceled: true };
      }
      candidatePath = result.filePaths[0];
    }
    const identity = validateRelinkCandidate(record, candidatePath, { fs });
    record.sourcePath = path.resolve(candidatePath);
    record.storedPath = path.resolve(candidatePath);
    record.sourceSize = identity.size;
    record.sourceMtimeMs = identity.mtimeMs;
    record.sourceFingerprint = identity.fingerprint;
    saveRegistry(reg);
    return {
      ok: true,
      vod: {
        ...record,
        sourceStatus: checkVodSource(record, { fs, mediaDir: MEDIA_DIR }),
      },
    };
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
