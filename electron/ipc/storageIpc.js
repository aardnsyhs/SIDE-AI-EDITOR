"use strict";

// Storage page and Phase D settings IPC: overview scan, restore,
// bulk prune, open archive in Drive, renders folder config, and the
// media auto-clean toggle. Archive and prune per job stay in
// colabIpc, this module reuses the same driveArchive service so all
// work shares one single-flight queue.

const fsDefault = require("fs");
const pathDefault = require("path");
const { scanStorage } = require("../storageService");
const {
  readAppSettings,
  writeAppSettings,
  validateRendersDir,
} = require("../appSettings");
const { assertSafeArchiveJobId } = require("../colab/driveArchive");

function driveFolderUrl(folderId) {
  if (typeof folderId !== "string" || !/^[A-Za-z0-9_-]+$/.test(folderId)) {
    return null;
  }
  return `https://drive.google.com/drive/folders/${folderId}`;
}

function registerStorageIpc(ctx) {
  const { ipcMain, dialog, shell, paths, log } = ctx;
  const fs = ctx.fs || fsDefault;
  const path = ctx.path || pathDefault;

  function getRendersDir() {
    if (typeof ctx.getRendersDir === "function") return ctx.getRendersDir();
    return paths.RENDERS_DIR;
  }

  function storageSettings() {
    const settings = readAppSettings(paths.DATA_DIR, fs, path);
    const resolved =
      typeof ctx.resolveRendersDir === "function"
        ? ctx.resolveRendersDir()
        : { rendersDir: getRendersDir(), source: "default", configuredDir: null, error: null };
    return {
      rendersDir: resolved.rendersDir,
      defaultRendersDir: paths.DEFAULT_RENDERS_DIR || paths.RENDERS_DIR,
      configuredRendersDir: resolved.configuredDir,
      rendersDirSource: resolved.source,
      rendersDirError: resolved.error,
      mediaAutoClean: settings.media_auto_clean === true,
    };
  }

  ipcMain.handle("storage:get-overview", async () => {
    const overview = scanStorage({ fs, path, paths, getRendersDir });
    return { ...overview, settings: storageSettings() };
  });

  ipcMain.handle("storage:restore-job", async (_e, payload) => {
    const jobId = payload && payload.jobId;
    assertSafeArchiveJobId(jobId);
    if (!ctx.driveArchive || typeof ctx.driveArchive.restoreJob !== "function") {
      throw new Error("Drive archive service is unavailable.");
    }
    return ctx.driveArchive.restoreJob(jobId);
  });

  ipcMain.handle("storage:bulk-prune-verified", async () => {
    if (!ctx.driveArchive || typeof ctx.driveArchive.bulkPruneVerified !== "function") {
      throw new Error("Drive archive service is unavailable.");
    }
    return ctx.driveArchive.bulkPruneVerified();
  });

  ipcMain.handle("storage:open-in-drive", async (_e, payload) => {
    const jobId = payload && payload.jobId;
    assertSafeArchiveJobId(jobId);
    let folderId = null;
    if (ctx.driveArchive && typeof ctx.driveArchive.readManifest === "function") {
      const manifest = ctx.driveArchive.readManifest(jobId);
      const entry =
        manifest &&
        manifest.files.find(
          (file) => file.status === "verified" && file.drive_folder_id,
        );
      if (entry) folderId = entry.drive_folder_id;
    }
    if (!folderId && typeof ctx.getDriveArchiveFolderId === "function") {
      folderId = ctx.getDriveArchiveFolderId();
    }
    const url = driveFolderUrl(folderId);
    if (!url) {
      throw new Error(
        "No Drive archive folder is recorded for this job yet. Archive it first.",
      );
    }
    const parsed = new URL(url);
    if (parsed.hostname !== "drive.google.com" || parsed.protocol !== "https:") {
      throw new Error("Refusing to open a non-Drive URL.");
    }
    await shell.openExternal(url);
    return { ok: true, url };
  });

  ipcMain.handle("storage:get-settings", async () => storageSettings());

  ipcMain.handle("storage:choose-renders-dir", async () => {
    const result = await dialog.showOpenDialog({
      title: "Select renders folder",
      properties: ["openDirectory", "createDirectory"],
      defaultPath: getRendersDir(),
    });
    if (result.canceled || !result.filePaths || result.filePaths.length === 0) {
      return { canceled: true, settings: storageSettings() };
    }
    return setRendersDir(result.filePaths[0]);
  });

  function setRendersDir(candidate) {
    if (candidate === null) {
      writeAppSettings(paths.DATA_DIR, { renders_dir: null }, fs, path);
      if (typeof ctx.refreshRendersDir === "function") ctx.refreshRendersDir();
      return { canceled: false, settings: storageSettings() };
    }
    const validated = validateRendersDir(candidate, {
      fs,
      path,
      mediaDir: paths.MEDIA_DIR,
      analysisDir: paths.ANALYSIS_CACHE_DIR,
    });
    writeAppSettings(paths.DATA_DIR, { renders_dir: validated }, fs, path);
    if (typeof ctx.refreshRendersDir === "function") ctx.refreshRendersDir();
    if (log && typeof log.info === "function") {
      log.info("renders_dir_changed", { rendersDir: validated });
    }
    return { canceled: false, settings: storageSettings() };
  }

  ipcMain.handle("storage:set-renders-dir", async (_e, payload) => {
    const candidate = payload ? payload.path : undefined;
    if (candidate !== null && typeof candidate !== "string") {
      throw new Error("storage:set-renders-dir requires { path: string | null }.");
    }
    return setRendersDir(candidate);
  });

  ipcMain.handle("storage:set-media-auto-clean", async (_e, payload) => {
    const enabled = payload && payload.enabled;
    if (typeof enabled !== "boolean") {
      throw new Error("storage:set-media-auto-clean requires { enabled: boolean }.");
    }
    writeAppSettings(paths.DATA_DIR, { media_auto_clean: enabled }, fs, path);
    return storageSettings();
  });

  return { storageSettings, setRendersDir };
}

module.exports = { registerStorageIpc, driveFolderUrl };
