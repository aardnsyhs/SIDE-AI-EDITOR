"use strict";

const fsDefault = require("fs");
const pathDefault = require("path");
const { createColabOAuthManager } = require("../colab/oauth");
const { createDriveFolder, getDriveFileMeta } = require("../colab/driveApi");
const { createDriveArchiveService } = require("../colab/driveArchive");
const { createColabMcpClient } = require("../colab/mcpClient");
const { createColabRuntimeManager } = require("../colab/runtimeManager");
const { createColabAnalysisRunner, probeMcpPipelineState } = require("../colab/colabRunner");
const { createColabCliClient } = require("../colab/cliClient");
const { createColabCliRunner, probeCliRuntimeState } = require("../colab/cliRunner");
const {
  reconcileColabJob,
  reconcileStartupJobs,
  confirmReattach,
  resolveBackend,
} = require("../colab/reconciler");
const { readSessionRecord } = require("../colab/sessionRecord");
const { createAnalysisOwnerChecker } = require("../colab/analysisOwner");
const { isValidVlmModel, normalizeVlmModel } = require("../colab/vlmModel");
const { isValidWhisperModel, normalizeWhisperModel } = require("../colab/whisperModel");
const { maybeCleanMediaCopy } = require("../mediaAutoClean");
const { assertVodUsable } = require("../vodMedia");

const VALID_COLAB_BACKENDS = new Set(["mcp", "cli-wsl"]);

/**
 * Register Colab MCP + CLI (WSL2) OAuth, runtime lifecycle, backend selection, and analysis IPC handlers.
 */
function registerColabIpc(ctx) {
  const { ipcMain, paths, shell, sendToRenderer, log, safeStorage } = ctx;
  const fs = ctx.fs || fsDefault;
  const path = ctx.path || pathDefault;
  const settingsPath = path.join(paths.DATA_DIR, "colab-settings.json");

  function readSettings() {
    try {
      if (!fs.existsSync(settingsPath)) return {};
      const parsed = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? parsed
        : {};
    } catch {
      return {};
    }
  }

  function writeSettings(patch) {
    const existing = readSettings();
    fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
    const tmp = `${settingsPath}.tmp`;
    fs.writeFileSync(
      tmp,
      JSON.stringify({ ...existing, ...patch }, null, 2),
      "utf8",
    );
    fs.renameSync(tmp, settingsPath);
  }

  function readBackendSetting() {
    const parsed = readSettings();
    return VALID_COLAB_BACKENDS.has(parsed.colab_backend)
      ? parsed.colab_backend
      : "mcp";
  }

  function writeBackendSetting(backend) {
    if (!VALID_COLAB_BACKENDS.has(backend)) {
      throw new Error(`Invalid colab_backend: ${backend}`);
    }
    writeSettings({ colab_backend: backend });
    return backend;
  }

  function readVlmModelSetting() {
    return normalizeVlmModel(readSettings().vlm_model);
  }

  function writeVlmModelSetting(vlmModel) {
    if (!isValidVlmModel(vlmModel)) {
      throw new Error(`Invalid vlm_model: ${vlmModel}`);
    }
    writeSettings({ vlm_model: vlmModel });
    return vlmModel;
  }

  function readWhisperModelSetting() {
    return normalizeWhisperModel(readSettings().whisper_model);
  }

  function writeWhisperModelSetting(whisperModel) {
    if (!isValidWhisperModel(whisperModel)) {
      throw new Error(`Invalid whisper_model: ${whisperModel}`);
    }
    writeSettings({ whisper_model: whisperModel });
    return whisperModel;
  }

  // Duration prober for the shared VOD_TOO_LONG guard: ffprobe via the main
  // process context, parsed with parseProbedMeta. Returns seconds or null.
  // When the context does not provide ffprobe (tests), the guard fails
  // closed on unknown durations instead of uploading blindly.
  const probeDurationSec =
    typeof ctx.ffprobeExec === "function" && typeof ctx.parseProbedMeta === "function"
      ? async (vodPath) => {
          const meta = ctx.parseProbedMeta(await ctx.ffprobeExec(vodPath));
          return typeof meta.duration === "number" && Number.isFinite(meta.duration)
            ? meta.duration
            : null;
        }
      : null;

  const oauth =
    ctx.colabOAuth ||
    createColabOAuthManager({
      userDataDir: paths.DATA_DIR,
      safeStorage,
      openExternal: (url) => shell && shell.openExternal && shell.openExternal(url),
    });

  const mcp =
    ctx.colabMcp ||
    createColabMcpClient({
      getAccessToken: (forceRefresh) => oauth.getValidAccessToken(forceRefresh),
    });

  // Drive backup and archive. Folder names match the folders the
  // earlier external rclone archive already created, so in-app
  // archiving adopts the same Drive structure.
  const DRIVE_BACKUP_FOLDER_NAME = "SIDE AI Editor Colab backups";
  const DRIVE_ARCHIVE_FOLDER_NAME = "SIDE-AI-EDITOR-archive";

  function readArchiveSettings() {
    const parsed = readSettings();
    return {
      autoArchive: parsed.drive_auto_archive === true,
      autoPrune: parsed.drive_auto_prune === true,
    };
  }

  function writeArchiveSettings(patch) {
    const current = readArchiveSettings();
    const next = { ...current };
    if (patch.autoArchive !== undefined) {
      if (typeof patch.autoArchive !== "boolean") {
        throw new Error("autoArchive must be a boolean.");
      }
      next.autoArchive = patch.autoArchive;
    }
    if (patch.autoPrune !== undefined) {
      if (typeof patch.autoPrune !== "boolean") {
        throw new Error("autoPrune must be a boolean.");
      }
      next.autoPrune = patch.autoPrune;
    }
    writeSettings({
      drive_auto_archive: next.autoArchive,
      drive_auto_prune: next.autoPrune,
    });
    return next;
  }

  function getDriveStatus() {
    const auth = oauth.getAuthStatus();
    const settings =
      typeof oauth.getDriveSettings === "function"
        ? oauth.getDriveSettings()
        : { enabled: false, folderId: null, archiveFolderId: null };
    const archive = readArchiveSettings();
    const clientConfigured = auth.configured === true;
    const authenticated = auth.authenticated === true;
    const driveScopeGranted = auth.driveScopeGranted === true;
    const backupFolderReady = Boolean(settings.folderId);
    const archiveFolderReady = Boolean(settings.archiveFolderId);
    const issues = [];
    if (!clientConfigured) {
      issues.push({
        code: "CLIENT_NOT_CONFIGURED",
        message:
          "OAuth Desktop Client ID is not saved. Create a Desktop client in Google Cloud Console, then save its Client ID and secret here.",
        action: "save-client",
      });
    } else if (!authenticated) {
      issues.push({
        code: "NOT_SIGNED_IN",
        message: "Not signed in with Google. Press Setup Drive to sign in.",
        action: "setup-drive",
      });
    } else if (!driveScopeGranted) {
      issues.push({
        code: "DRIVE_SCOPE_MISSING",
        message:
          "Google sign-in does not include Drive access. Press Setup Drive to sign in again and approve Drive access.",
        action: "setup-drive",
      });
    }
    if (authenticated && driveScopeGranted && !backupFolderReady) {
      issues.push({
        code: "BACKUP_FOLDER_MISSING",
        message: "Drive backup folder is not set up. Press Setup Drive.",
        action: "setup-drive",
      });
    }
    if (authenticated && driveScopeGranted && !archiveFolderReady) {
      issues.push({
        code: "ARCHIVE_FOLDER_MISSING",
        message: "Drive archive folder is not set up. Press Setup Drive.",
        action: "setup-drive",
      });
    }
    const ready =
      clientConfigured &&
      authenticated &&
      driveScopeGranted &&
      backupFolderReady &&
      archiveFolderReady;
    return {
      enabled: settings.enabled === true,
      folderId: settings.folderId || null,
      folderName: DRIVE_BACKUP_FOLDER_NAME,
      archiveFolderId: settings.archiveFolderId || null,
      archiveFolderName: DRIVE_ARCHIVE_FOLDER_NAME,
      autoArchive: archive.autoArchive,
      autoPrune: archive.autoPrune,
      clientConfigured,
      authenticated,
      driveScopeGranted,
      backupFolderReady,
      archiveFolderReady,
      ready,
      issues,
    };
  }

  const driveArchive =
    ctx.driveArchive ||
    createDriveArchiveService({
      oauth,
      paths,
      getRendersDir: ctx.getRendersDir,
      fs,
      path,
      fetchFn: ctx.driveFetch || globalThis.fetch,
      log,
      onProgress: (event) => {
        if (typeof sendToRenderer === "function") {
          sendToRenderer("colab:archive-event", event);
        }
      },
    });

  // Auto-archive hook shared by analysis completion and render
  // completion. Archiving never fails the job that triggered it, but a
  // failure is logged, emitted, and recorded in the job manifest.
  function maybeAutoArchive(jobId, reason) {
    const archive = readArchiveSettings();
    if (!archive.autoArchive) return;
    const status = getDriveStatus();
    if (!status.ready) {
      if (log && typeof log.warn === "function") {
        log.warn("drive_auto_archive_not_ready", {
          jobId,
          reason,
          issues: status.issues.map((issue) => issue.code),
        });
      }
      if (typeof sendToRenderer === "function") {
        sendToRenderer("colab:archive-event", {
          jobId,
          phase: "not-ready",
          reason,
          issues: status.issues,
        });
      }
      return;
    }
    Promise.resolve(
      driveArchive.archiveJob(jobId, { prune: archive.autoPrune, reason }),
    )
      .then((result) => {
        if (reason !== "render") return;
        try {
          const cleaned = maybeCleanMediaCopy({
            enabled: readSettings().media_auto_clean === true,
            jobId,
            archiveResult: result,
            analysisRoot: paths.ANALYSIS_CACHE_DIR,
            mediaDir: paths.MEDIA_DIR,
            fs,
            path,
            loadRegistry: ctx.helpers.loadRegistry,
            saveRegistry: ctx.helpers.saveRegistry,
          });
          if (cleaned.cleaned && typeof sendToRenderer === "function") {
            sendToRenderer("colab:archive-event", {
              jobId,
              phase: "media-cleaned",
              vodId: cleaned.vodId,
            });
          }
        } catch (err) {
          if (log && typeof log.warn === "function") {
            log.warn("media_auto_clean_failed", {
              jobId,
              error: err && err.message ? err.message : String(err),
            });
          }
        }
      })
      .catch((err) => {
      if (log && typeof log.warn === "function") {
        log.warn("drive_auto_archive_failed", {
          jobId,
          reason,
          error: err && err.message ? err.message : String(err),
        });
      }
    });
  }

  ctx.onRenderCompleted = (jobId) => maybeAutoArchive(jobId, "render");
  ctx.driveArchive = driveArchive;
  ctx.getDriveArchiveFolderId = () => {
    const settings =
      typeof oauth.getDriveSettings === "function"
        ? oauth.getDriveSettings()
        : {};
    return settings.archiveFolderId || null;
  };

  const runtimeManager =
    ctx.colabRuntimeManager || createColabRuntimeManager({});

  // Phase 2 per-VOD analysisOwner lock, shared by both Colab runners and
  // (via main.js) the local worker start path. The checker is a function
  // declaration below, so it hoists: the runners capture it here and it
  // reads the live runner maps at call time.
  const checkAnalysisOwner = createAnalysisOwnerChecker({
    fs,
    path,
    cacheDir: paths.ANALYSIS_CACHE_DIR,
    registry: ctx.registry || null,
    getCliRunner: () => cliRunner,
    getMcpRunner: () => runner,
  });

  const runner =
    ctx.colabRunner ||
    createColabAnalysisRunner({
      oauth,
      mcp,
      runtimeManager,
      paths,
      sendToRenderer,
      log,
      probeDurationSec,
      checkAnalysisOwner,
      getVlmModel: readVlmModelSetting,
      getWhisperModel: readWhisperModelSetting,
      onJobCompleted: (jobId) => maybeAutoArchive(jobId, "analysis"),
    });

  const cli = ctx.colabCli || createColabCliClient({ log });

  const cliRunner =
    ctx.colabCliRunner ||
    createColabCliRunner({
      cli,
      paths,
      sendToRenderer,
      log,
      probeDurationSec,
      checkAnalysisOwner,
      getVlmModel: readVlmModelSetting,
      getWhisperModel: readWhisperModelSetting,
      // Phase 3: the CLI runner provisions a fresh Drive access token
      // per attempt from the OAuth manager, and reads Drive backup
      // settings from the same encrypted store.
      getDriveAccessToken: (forceRefresh) => oauth.getDriveAccessToken(forceRefresh),
      getDriveSettings: () => oauth.getDriveSettings(),
      driveFetch: ctx.driveFetch || globalThis.fetch,
      onJobCompleted: (jobId) => maybeAutoArchive(jobId, "analysis"),
    });

  ipcMain.handle("colab:get-drive-status", async () => {
    return getDriveStatus();
  });

  ipcMain.handle("colab:set-drive-backup-enabled", async (_e, payload) => {
    const enabled = payload && payload.enabled;
    if (typeof enabled !== "boolean") {
      throw new Error("colab:set-drive-backup-enabled requires { enabled: boolean }.");
    }
    oauth.saveDriveSettings({ enabled });
    return getDriveStatus();
  });

  ipcMain.handle("colab:set-drive-archive-settings", async (_e, payload) => {
    const patch = payload && typeof payload === "object" ? payload : {};
    writeArchiveSettings({
      autoArchive: patch.autoArchive,
      autoPrune: patch.autoPrune,
    });
    return getDriveStatus();
  });

  // One-button Drive setup, idempotent: sign in when needed, create or
  // reuse both Drive folders, then enable backup and auto-archive.
  // Auto-prune is never switched on by setup. Concurrent Setup clicks
  // share one in-flight run instead of racing folder creation.
  let setupDriveInFlight = null;
  async function setupDriveOnce() {
    let auth = oauth.getAuthStatus();
    if (!auth.configured) {
      const err = new Error(
        "OAuth Desktop Client ID is not saved yet. Create a Desktop client in Google Cloud Console (APIs and Services, Credentials), enable the Google Drive API, then save the Client ID and secret in Settings and press Setup Drive again.",
      );
      err.code = "DRIVE_CLIENT_NOT_CONFIGURED";
      throw err;
    }
    if (!auth.authenticated || auth.driveScopeGranted !== true) {
      await oauth.startInteractiveAuth();
      auth = oauth.getAuthStatus();
      if (!auth.authenticated || auth.driveScopeGranted !== true) {
        const err = new Error(
          "Google sign-in finished without Drive access. Press Setup Drive again and approve Drive access on the consent screen.",
        );
        err.code = "DRIVE_SCOPE_MISSING";
        throw err;
      }
    }
    const fetchFn = ctx.driveFetch || globalThis.fetch;
    const token = await oauth.getDriveAccessToken();
    const existing =
      typeof oauth.getDriveSettings === "function"
        ? oauth.getDriveSettings()
        : {};
    // A saved folder id can be stale (folder deleted or trashed in
    // Drive). Verify it still exists and is a folder before reusing
    // it; recreate by name when it is gone. Folder lookup paginates
    // and converges on the oldest same-name folder.
    async function ensureSetupFolder(savedId, name) {
      if (savedId) {
        try {
          const meta = await getDriveFileMeta(fetchFn, token, savedId);
          if (
            meta &&
            meta.id === savedId &&
            (!meta.mimeType ||
              meta.mimeType === "application/vnd.google-apps.folder")
          ) {
            return savedId;
          }
        } catch (err) {
          if (!err || err.code !== "DRIVE_NOT_FOUND") throw err;
        }
      }
      return createDriveFolder(fetchFn, token, name);
    }
    const folderId = await ensureSetupFolder(
      existing.folderId,
      DRIVE_BACKUP_FOLDER_NAME,
    );
    const archiveFolderId = await ensureSetupFolder(
      existing.archiveFolderId,
      DRIVE_ARCHIVE_FOLDER_NAME,
    );
    oauth.saveDriveSettings({ enabled: true, folderId, archiveFolderId });
    writeArchiveSettings({ autoArchive: true });
    if (
      driveArchive &&
      typeof driveArchive.invalidateFolderCache === "function"
    ) {
      driveArchive.invalidateFolderCache();
    }
    return getDriveStatus();
  }
  function setupDrive() {
    if (!setupDriveInFlight) {
      setupDriveInFlight = setupDriveOnce().finally(() => {
        setupDriveInFlight = null;
      });
    }
    return setupDriveInFlight;
  }

  ipcMain.handle("colab:setup-drive", async () => {
    return setupDrive();
  });

  // Kept for backward compatibility with older renderer builds.
  ipcMain.handle("colab:setup-drive-folder", async () => {
    return setupDrive();
  });

  ipcMain.handle("colab:get-archive-status", async (_e, payload) => {
    const jobId = payload && payload.jobId;
    if (jobId === undefined || jobId === null) {
      return { drive: getDriveStatus(), job: null };
    }
    return {
      drive: getDriveStatus(),
      job: driveArchive.getJobArchiveStatus(jobId),
    };
  });

  ipcMain.handle("colab:archive-job", async (_e, payload) => {
    const jobId = payload && payload.jobId;
    const prune = Boolean(payload && payload.prune === true);
    return driveArchive.archiveJob(jobId, { prune, reason: "manual" });
  });

  ipcMain.handle("colab:prune-archived-job", async (_e, payload) => {
    const jobId = payload && payload.jobId;
    return driveArchive.pruneJob(jobId);
  });

  // Liveness for the reconciler: either backend's live map counts.
  function isColabJobLive(jobId) {
    for (const r of [cliRunner, runner]) {
      try {
        if (r && typeof r.isJobActive === "function" && r.isJobActive(jobId)) {
          return true;
        }
      } catch {
        // A runner probe failure means "not proven live": keep checking.
      }
    }
    return false;
  }

  function reconcileDeps() {
    return {
      fs,
      path,
      cacheDir: paths.ANALYSIS_CACHE_DIR,
      isJobLive: isColabJobLive,
      getActiveJob: (jobId) => {
        for (const r of [cliRunner, runner]) {
          try {
            if (r && typeof r.getAnyActiveJob === "function") {
              const any = r.getAnyActiveJob();
              if (any && any.jobId === jobId) return any;
            }
          } catch {
            // A runner probe failure means "not proven live": keep checking.
          }
        }
        return null;
      },
    };
  }

  ipcMain.handle("colab:get-backend", async () => {
    return { backend: readBackendSetting() };
  });

  ipcMain.handle("colab:set-backend", async (_e, payload) => {
    const backend = payload && payload.backend;
    return { backend: writeBackendSetting(backend) };
  });

  ipcMain.handle("colab:get-vlm-model", async () => {
    return { vlmModel: readVlmModelSetting() };
  });

  ipcMain.handle("colab:set-vlm-model", async (_e, payload) => {
    const vlmModel = payload && payload.vlmModel;
    return { vlmModel: writeVlmModelSetting(vlmModel) };
  });

  ipcMain.handle("colab:get-whisper-model", async () => {
    return { whisperModel: readWhisperModelSetting() };
  });

  ipcMain.handle("colab:set-whisper-model", async (_e, payload) => {
    const whisperModel = payload && payload.whisperModel;
    return { whisperModel: writeWhisperModelSetting(whisperModel) };
  });

  ipcMain.handle("colab:get-cli-status", async () => {
    const wsl = await cli.checkWslAvailable();
    if (!wsl.available) {
      return {
        wslAvailable: false,
        installed: false,
        version: null,
        error: wsl.error || "WSL2 unavailable",
        code: wsl.code || "WSL_MISSING",
      };
    }
    const ver = await cli.checkCliVersion();
    let usageText = "";
    if (ver.installed) {
      try {
        const u = await cli.usage();
        usageText = (u.stdout || "").trim();
      } catch {
        usageText = "";
      }
    }
    // Note: google-colab-cli 0.8.1 `colab usage` omits the signed-in email; verify hoky230726@gmail.com manually in WSL.
    return {
      wslAvailable: true,
      // installed:null means unknown (timeout/DNS), not missing.
      installed: ver.installed,
      version: ver.version,
      raw: ver.raw || "",
      usageText,
      error: ver.error || null,
      code: ver.code || null,
    };
  });

  // m20: a logout must never silently kill a running Colab job. Both
  // runners are checked in the main process (not renderer state, so a
  // stale renderer cannot bypass it). Blocked, with a clear message, is
  // the chosen behavior: no confirmation dance, the user waits or
  // cancels the job first. Runners without getAnyActiveJob (older mocks)
  // report no job rather than blocking every logout.
  function findActiveColabJob() {
    return (
      (typeof cliRunner.getAnyActiveJob === "function" &&
        cliRunner.getAnyActiveJob()) ||
      (typeof runner.getAnyActiveJob === "function" &&
        runner.getAnyActiveJob()) ||
      null
    );
  }

  function buildLogoutBlocked(active) {
    return {
      ok: false,
      blocked: true,
      jobId: active.jobId,
      vodId: active.vodId,
      backend: active.backend,
      message: `A Colab job is still running (job ${active.jobId}, ${active.backend}). Wait for it to finish or cancel it first, then sign out.`,
    };
  }

  ipcMain.handle("colab:cli-logout", async () => {
    const active = findActiveColabJob();
    if (active) return buildLogoutBlocked(active);
    await cliRunner.cleanupAll();
    await cli.logout();
    return { ok: true };
  });

  ipcMain.handle("colab:get-auth-status", async () => {
    return oauth.getAuthStatus();
  });

  ipcMain.handle("colab:save-oauth-config", async (_e, payload) => {
    const { clientId, clientSecret } = payload || {};
    return oauth.saveOAuthConfig({ clientId, clientSecret });
  });

  ipcMain.handle("colab:start-oauth", async () => {
    return await oauth.startInteractiveAuth();
  });

  ipcMain.handle("colab:get-manual-auth-url", async () => {
    return oauth.createManualAuthSession();
  });

  ipcMain.handle("colab:complete-oauth-code", async (_e, payload) => {
    const code = typeof payload === "string" ? payload : payload && payload.code;
    return await oauth.completeManualCode(code);
  });

  ipcMain.handle("colab:logout", async () => {
    const active = findActiveColabJob();
    if (active) return buildLogoutBlocked(active);
    await runtimeManager.cleanupAll(mcp);
    return oauth.logout();
  });

  ipcMain.handle("colab:start-analysis", async (_e, params) => {
    if (params && params.vodId && ctx.helpers && ctx.helpers.loadRegistry) {
      const record = (ctx.helpers.loadRegistry().vods || []).find(
        (vod) => vod.id === params.vodId,
      );
      params = {
        ...params,
        vodPath: assertVodUsable(record, params.vodPath, {
          fs,
          mediaDir: paths.MEDIA_DIR,
        }),
      };
    }
    const backend = readBackendSetting();
    if (backend === "cli-wsl") {
      return await cliRunner.startColabJob(params || {});
    }
    return await runner.startColabJob(params || {});
  });

  ipcMain.handle("colab:cancel-analysis", async (_e, payload) => {
    const jobId = payload && payload.jobId;
    const cliRes = cliRunner.cancelColabJob(jobId);
    if (cliRes && cliRes.ok) return cliRes;
    return runner.cancelColabJob(jobId);
  });

  // Active Colab job lookup for the review workspace, now reconciled
  // (Phase 2): the live registry still wins for a running job, but a job
  // with no live runner is reported from durable sources instead of
  // reading as inactive with no explanation. The latest checkpoint for
  // the VOD decides which job is reported when nothing is live.
  ipcMain.handle("colab:get-active-job", async (_e, payload) => {
    const vodId =
      payload && typeof payload.vodId === "string" ? payload.vodId : null;
    const found =
      (vodId && typeof cliRunner.getActiveJobForVod === "function" &&
        cliRunner.getActiveJobForVod(vodId)) ||
      (vodId && typeof runner.getActiveJobForVod === "function" &&
        runner.getActiveJobForVod(vodId)) ||
      null;
    if (found) {
      return {
        active: true,
        jobId: found.jobId,
        vodId: found.vodId,
        backend: found.backend,
        status: "RUNNING",
        health: "HEALTHY",
        reconciled: true,
        hasCandidateResults: false,
        needsRecovery: false,
        errorMessage: null,
        lastVerifiedStage: null,
        retryFromStage: "transcribe",
        retryFromScratch: true,
        derivedCompleted: false,
        canReattach: false,
        reattachOffer: false,
        reattachNeedsProbe: false,
        orphaned: false,
      };
    }
    if (!vodId) {
      return {
        active: false,
        jobId: null,
        vodId: null,
        backend: null,
        status: null,
        health: null,
        reconciled: false,
        hasCandidateResults: false,
        needsRecovery: false,
        errorMessage: null,
        lastVerifiedStage: null,
        retryFromStage: null,
        retryFromScratch: true,
        derivedCompleted: false,
        canReattach: false,
        reattachOffer: false,
        reattachNeedsProbe: false,
        orphaned: false,
      };
    }
    const latest = findLatestJobForVod(vodId);
    if (!latest) {
      return {
        active: false,
        jobId: null,
        vodId,
        backend: null,
        status: null,
        health: null,
        reconciled: false,
        hasCandidateResults: false,
        needsRecovery: false,
        errorMessage: null,
        lastVerifiedStage: null,
        retryFromStage: null,
        retryFromScratch: true,
        derivedCompleted: false,
        canReattach: false,
        reattachOffer: false,
        reattachNeedsProbe: false,
        orphaned: false,
      };
    }
    const rec = reconcileColabJob(latest, reconcileDeps());
    return {
      active: false,
      jobId: rec.jobId,
      vodId,
      backend: rec.backend,
      status: rec.status,
      health: rec.health,
      reconciled: true,
      hasCandidateResults: rec.hasCandidateResults,
      needsRecovery: rec.needsRecovery,
      errorMessage: rec.errorMessage,
      lastVerifiedStage: rec.lastVerifiedStage,
      retryFromStage: rec.retryFromStage,
      retryFromScratch: rec.retryFromScratch,
      derivedCompleted: rec.derivedCompleted,
      canReattach: rec.canReattach,
      reattachOffer: rec.reattachOffer,
      reattachNeedsProbe: rec.reattachNeedsProbe,
      orphaned: rec.orphaned,
    };
  });

  // Latest checkpoint jobId for a VOD, by updated_at/created_at. Returns
  // null when the cache dir has no checkpoint for the VOD.
  function findLatestJobForVod(vodId) {
    const cacheDir = paths.ANALYSIS_CACHE_DIR;
    let entries;
    try {
      if (!fs.existsSync(cacheDir)) return null;
      entries = fs.readdirSync(cacheDir, { withFileTypes: true });
    } catch {
      return null;
    }
    let latest = null;
    let latestMs = -1;
    for (const entry of entries) {
      if (!entry.isDirectory() || !/^job_[A-Za-z0-9_-]+$/.test(entry.name)) continue;
      let checkpoint;
      try {
        checkpoint = JSON.parse(
          fs.readFileSync(path.join(cacheDir, entry.name, "checkpoint.json"), "utf8"),
        );
      } catch {
        continue;
      }
      if (!checkpoint || checkpoint.vod_id !== vodId) continue;
      const ms = Date.parse(checkpoint.updated_at || checkpoint.created_at || "");
      const at = Number.isFinite(ms) ? ms : 0;
      if (at >= latestMs) {
        latestMs = at;
        latest = entry.name;
      }
    }
    return latest;
  }

  // Phase 2: reconcile one job on demand (renderer "Refresh state" and
  // the review workspace). Pure read, no probe, no writes.
  ipcMain.handle("colab:reconcile-job", async (_e, payload) => {
    const jobId = payload && payload.jobId;
    assertSafeJobIdForColab(jobId);
    return reconcileColabJob(jobId, reconcileDeps());
  });

  // Phase 2: re-attach to a detached live job. Runs a live state probe
  // and resumes polling the same session only when the probe confirms
  // the runtime id matches the session record. Never resumes blindly.
  ipcMain.handle("colab:reattach-job", async (_e, payload) => {
    const jobId = payload && payload.jobId;
    assertSafeJobIdForColab(jobId);
    const rec = reconcileColabJob(jobId, reconcileDeps());
    if (!rec.reattachOffer) {
      return {
        ok: false,
        jobId,
        backend: rec.backend,
        reason: "no-session-identity",
        error:
          "This job cannot be re-attached: no session identity was recorded for it. Jobs from before the session record existed cannot be re-attached; start a new analysis instead.",
      };
    }
    const confirmed = await confirmReattach(jobId, {
      ...reconcileDeps(),
      probe: async ({ sessionName, _runtimeName, backend }) => {
        if (backend === "cli-wsl") {
          if (!cli || typeof cli.execCode !== "function") return null;
          const probeCall = await probeCliRuntimeState(cli, sessionName);
          if (!probeCall.ok) {
            if (probeCall.error && probeCall.error.code === "RUNTIME_CRASH") {
              return { alive: false, runtimeId: null, hasOutputs: false };
            }
            return null;
          }
          const state = probeCall.state;
          if (!state) return null;
          const outputs = ["candidates.json", "whisper.json", "qwen_raw.json", ".done"];
          return {
            alive: true,
            runtimeId: state.runtimeId,
            hasOutputs:
              state.progressExists ||
              state.listing.some((name) => outputs.includes(name)),
          };
        }
        if (!mcp || typeof mcp.executeCode !== "function") return null;
        const state = await probeMcpPipelineState(mcp, { session: sessionName });
        return {
          alive: state.alive,
          runtimeId: state.runtimeId,
          hasOutputs: state.hasOutputs,
        };
      },
    });
    if (!confirmed.confirmed) {
      return {
        ok: false,
        jobId,
        backend: confirmed.backend,
        reason: confirmed.reason,
        health: confirmed.health,
        runtimeId: confirmed.runtimeId,
        error:
          confirmed.reason === "runtime-id-mismatch"
            ? "The runtime id from the probe does not match the session record: the runtime was replaced. Re-attach refused; Retry starts a fresh runtime and resumes from the last verified stage."
            : confirmed.reason === "runtime-dead"
              ? "The probe proves the session is dead. Re-attach refused; Retry starts a fresh runtime and resumes from the last verified stage."
              : "The probe could not confirm the runtime identity. Re-attach refused; Retry starts a fresh runtime and resumes from the last verified stage.",
      };
    }
    const target = confirmed.backend === "cli-wsl" ? cliRunner : runner;
    if (!target || typeof target.reattachColabJob !== "function") {
      return {
        ok: false,
        jobId,
        backend: confirmed.backend,
        reason: "reattach-unsupported",
        error: "This backend does not support re-attach in this build.",
      };
    }
    const started = await target.reattachColabJob({ jobId });
    return {
      ok: true,
      jobId: started.jobId || jobId,
      backend: confirmed.backend,
      runtimeId: confirmed.runtimeId,
    };
  });

  // Phase 2: stop an orphaned runtime. Ask-first by design (OQ-2 is
  // undecided; the design proposes asking every time): without an
  // explicit confirm the handler refuses and tells the caller what to
  // confirm. Stopping destroys the only copy of un-checkpointed
  // progress, so it never happens silently.
  ipcMain.handle("colab:stop-orphaned-runtime", async (_e, payload) => {
    const jobId = payload && payload.jobId;
    assertSafeJobIdForColab(jobId);
    if (!payload || payload.confirm !== true) {
      return {
        ok: false,
        jobId,
        needsConfirmation: true,
        message:
          "Stopping the orphaned runtime destroys any progress that was never checkpointed. Confirm explicitly to stop it.",
      };
    }
    const jobDir = path.join(paths.ANALYSIS_CACHE_DIR, jobId);
    const { record: session } = readSessionRecord(fs, jobDir, path);
    let checkpoint;
    try {
      checkpoint = JSON.parse(fs.readFileSync(path.join(jobDir, "checkpoint.json"), "utf8"));
    } catch {
      checkpoint = null;
    }
    const backend = (session && session.backend) || resolveBackend(checkpoint);
    const sessionName =
      session && typeof session.session_name === "string" ? session.session_name : null;
    if (!sessionName) {
      return {
        ok: false,
        jobId,
        error: "No session name was recorded for this job, so there is no runtime to stop.",
      };
    }
    if (backend === "cli-wsl") {
      if (!cli || typeof cli.stop !== "function") {
        return { ok: false, jobId, error: "The CLI backend is unavailable." };
      }
      await cli.stop(sessionName);
      return { ok: true, jobId, backend, sessionName, stopped: true };
    }
    if (!mcp || typeof mcp.deleteSession !== "function") {
      return { ok: false, jobId, error: "The MCP backend is unavailable." };
    }
    await mcp.deleteSession({ name: sessionName });
    if (
      session &&
      session.runtime_name &&
      runtimeManager &&
      typeof runtimeManager.scheduleIdleCleanup === "function"
    ) {
      runtimeManager.scheduleIdleCleanup(session.runtime_name, mcp);
    }
    return { ok: true, jobId, backend, sessionName, stopped: true };
  });

  // Phase 2 startup reconciliation, run once by main.js on app ready and
  // re-runnable on demand. Only jobs whose checkpoint still says RUNNING
  // are reconciled; results are surfaced, never silently applied.
  let startupReconciliation = null;
  function runStartupReconciliation() {
    const jobs = reconcileStartupJobs({
      fs,
      path,
      cacheDir: paths.ANALYSIS_CACHE_DIR,
      isJobLive: isColabJobLive,
    });
    startupReconciliation = { ranAt: new Date().toISOString(), jobs };
    if (log && typeof log.info === "function") {
      log.info("colab_startup_reconciliation", {
        jobs: jobs.length,
        reattachOffers: jobs.filter((j) => j.reattachOffer).length,
        orphaned: jobs.filter((j) => j.orphaned).length,
        derivedCompleted: jobs.filter((j) => j.derivedCompleted).length,
      });
    }
    return startupReconciliation;
  }

  ipcMain.handle("colab:get-startup-reconciliation", async () => {
    return startupReconciliation || runStartupReconciliation();
  });

  function assertSafeJobIdForColab(jobId) {
    if (ctx.helpers && typeof ctx.helpers.assertSafeJobId === "function") {
      ctx.helpers.assertSafeJobId(jobId);
      return;
    }
    if (typeof jobId !== "string" || !/^job_[a-zA-Z0-9_-]+$/.test(jobId)) {
      throw new Error(`Invalid job ID: ${jobId}`);
    }
  }

  // Last polled progress for a Colab CLI job, so the review workspace can
  // restore the progress bar after remount instead of showing 0%. The file
  // is written by the CLI runner's poll loop (jobDir/colab_progress.json).
  // Returns progress: null when the file is missing or unparsable.
  ipcMain.handle("colab:get-last-progress", async (_e, payload) => {
    const jobId = payload && payload.jobId;
    const assertSafeJobId =
      (ctx.helpers && typeof ctx.helpers.assertSafeJobId === "function"
        ? ctx.helpers.assertSafeJobId
        : (id) => {
            if (typeof id !== "string" || !/^job_[a-zA-Z0-9_-]+$/.test(id)) {
              throw new Error(`Invalid job ID: ${id}`);
            }
          });
    assertSafeJobId(jobId);
    const progressPath = path.join(
      paths.ANALYSIS_CACHE_DIR,
      jobId,
      "colab_progress.json",
    );
    try {
      if (!fs.existsSync(progressPath)) return { progress: null };
      const parsed = JSON.parse(fs.readFileSync(progressPath, "utf8"));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return { progress: null };
      }
      return {
        progress: {
          stage: typeof parsed.stage === "string" ? parsed.stage : null,
          percent:
            typeof parsed.percent === "number" && Number.isFinite(parsed.percent)
              ? parsed.percent
              : null,
          message: typeof parsed.message === "string" ? parsed.message : null,
        },
      };
    } catch {
      return { progress: null };
    }
  });

  ipcMain.handle("colab:cleanup-runtime", async () => {
    await Promise.allSettled([
      runtimeManager.cleanupAll(mcp),
      cliRunner.cleanupAll(),
    ]);
    return { ok: true };
  });

  return {
    oauth,
    mcp,
    runtimeManager,
    runner,
    cli,
    cliRunner,
    // Phase 2: startup reconciliation (main.js calls this on app ready),
    // the power-resume heartbeat reset (main.js calls this on resume),
    // and the shared per-VOD owner checker (main.js wires it into the
    // local worker start path).
    runStartupReconciliation,
    resetHeartbeatBaselines: () => ({
      cli:
        typeof cliRunner.resetHeartbeatBaselines === "function"
          ? cliRunner.resetHeartbeatBaselines()
          : 0,
      mcp:
        typeof runner.resetHeartbeatBaselines === "function"
          ? runner.resetHeartbeatBaselines()
          : 0,
    }),
    checkAnalysisOwner,
    driveArchive,
    getDriveStatus,
    setupDrive,
  };
}

module.exports = {
  VALID_COLAB_BACKENDS,
  registerColabIpc,
};
