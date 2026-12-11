"use strict";

// Phase 3 durability: Google Drive API client for the local (main-process)
// side of Drive backup. Used to create/reuse the backup folder, download
// a backed-up artifact for restore, and read file metadata.
//
// The access token is passed in per call and never logged. fetchFn is
// injectable so tests can drive every branch without network access.
// Errors are structured: DRIVE_AUTH on 401, DRIVE_NOT_FOUND on 404,
// DRIVE_ERROR otherwise. Nothing here throws a raw fetch error.

const fsDefault = require("fs");
const { redactSensitiveText } = require("./redact");
const pathDefault = require("path");

const DRIVE_API_BASE = "https://www.googleapis.com/drive/v3";
const DRIVE_FOLDER_MIME = "application/vnd.google-apps.folder";

class DriveApiError extends Error {
  constructor(code, message, options) {
    super(redactSensitiveText(message), options);
    this.name = "DriveApiError";
    this.code = code;
  }
}

function driveErrorForStatus(status, action) {
  if (status === 401) {
    return new DriveApiError(
      "DRIVE_AUTH",
      `Drive ${action} failed: the access token was rejected (401). Sign in again to grant Drive access.`,
    );
  }
  if (status === 404) {
    return new DriveApiError(
      "DRIVE_NOT_FOUND",
      `Drive ${action} failed: the file or folder was not found (404).`,
    );
  }
  return new DriveApiError(
    "DRIVE_ERROR",
    `Drive ${action} failed with HTTP ${status}.`,
  );
}

async function driveFetch(fetchFn, accessToken, url, opts = {}) {
  const res = await fetchFn(url, {
    method: opts.method || "GET",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      ...(opts.headers || {}),
    },
    body: opts.body,
  });
  return res;
}

function escapeDriveQueryLiteral(value) {
  return String(value).replace(/'/g, "\\'");
}

/**
 * Find the backup folder by name, creating it when missing. Returns the
 * folder id. A list hit wins over creation, so two setups for the same
 * name converge on one folder instead of duplicating it.
 */
async function createDriveFolder(fetchFn, accessToken, name) {
  if (typeof name !== "string" || !name.trim()) {
    throw new DriveApiError("DRIVE_ERROR", "Drive folder name is required.");
  }
  const cleanName = name.trim();
  const query = `name='${escapeDriveQueryLiteral(cleanName)}' and mimeType='${DRIVE_FOLDER_MIME}' and trashed=false`;
  const listUrl =
    `${DRIVE_API_BASE}/files?q=${encodeURIComponent(query)}` +
    `&fields=${encodeURIComponent("files(id,name)")}&pageSize=10`;
  const listRes = await driveFetch(fetchFn, accessToken, listUrl);
  if (!listRes.ok) {
    throw driveErrorForStatus(listRes.status, "folder lookup");
  }
  const listed = await listRes.json();
  const existing = Array.isArray(listed.files) ? listed.files[0] : null;
  if (existing && existing.id) return existing.id;

  const createRes = await driveFetch(fetchFn, accessToken, `${DRIVE_API_BASE}/files`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: cleanName, mimeType: DRIVE_FOLDER_MIME }),
  });
  if (!createRes.ok) {
    throw driveErrorForStatus(createRes.status, "folder creation");
  }
  const created = await createRes.json();
  if (!created || !created.id) {
    throw new DriveApiError("DRIVE_ERROR", "Drive folder creation returned no id.");
  }
  return created.id;
}

/**
 * Download one Drive file to a local path (atomic temp + replace).
 * Returns { bytes }. The dest dir is created when missing.
 */
async function downloadDriveFile(fetchFn, accessToken, fileId, destPath, fsApi) {
  if (typeof fileId !== "string" || !fileId.trim()) {
    throw new DriveApiError("DRIVE_ERROR", "Drive file id is required.");
  }
  const fs = fsApi || fsDefault;
  const path = pathDefault;
  const url = `${DRIVE_API_BASE}/files/${encodeURIComponent(fileId)}?alt=media`;
  const res = await driveFetch(fetchFn, accessToken, url);
  if (!res.ok) {
    throw driveErrorForStatus(res.status, "file download");
  }
  const buf = Buffer.from(await res.arrayBuffer());
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  const tmp = `${destPath}.tmp`;
  fs.writeFileSync(tmp, buf);
  fs.renameSync(tmp, destPath);
  return { bytes: buf.length };
}

/**
 * Read one Drive file's metadata. Returns { id, name, size, md5Checksum }.
 */
async function getDriveFileMeta(fetchFn, accessToken, fileId) {
  if (typeof fileId !== "string" || !fileId.trim()) {
    throw new DriveApiError("DRIVE_ERROR", "Drive file id is required.");
  }
  const url =
    `${DRIVE_API_BASE}/files/${encodeURIComponent(fileId)}` +
    `?fields=${encodeURIComponent("id,name,size,md5Checksum")}`;
  const res = await driveFetch(fetchFn, accessToken, url);
  if (!res.ok) {
    throw driveErrorForStatus(res.status, "metadata lookup");
  }
  const meta = await res.json();
  return {
    id: meta.id || null,
    name: typeof meta.name === "string" ? meta.name : null,
    size: typeof meta.size === "string" ? Number(meta.size) : meta.size || null,
    md5Checksum: typeof meta.md5Checksum === "string" ? meta.md5Checksum : null,
  };
}

module.exports = {
  DRIVE_API_BASE,
  DRIVE_FOLDER_MIME,
  DriveApiError,
  createDriveFolder,
  downloadDriveFile,
  getDriveFileMeta,
};
