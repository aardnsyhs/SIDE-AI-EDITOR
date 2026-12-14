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
const DRIVE_UPLOAD_BASE = "https://www.googleapis.com/upload/drive/v3";
const DRIVE_FOLDER_MIME = "application/vnd.google-apps.folder";
const DEFAULT_UPLOAD_CHUNK_BYTES = 8 * 1024 * 1024;

class DriveApiError extends Error {
  constructor(code, message, options = {}) {
    super(redactSensitiveText(message), options);
    this.name = "DriveApiError";
    this.code = code;
    this.status = options.status || null;
    this.reason = options.reason || null;
  }
}

const QUOTA_REASONS = new Set([
  "storageQuotaExceeded",
  "userRateLimitExceeded",
  "rateLimitExceeded",
  "quotaExceeded",
  "dailyLimitExceeded",
]);

function driveErrorForStatus(status, action, reason = null) {
  if (status === 401) {
    return new DriveApiError(
      "DRIVE_AUTH",
      `Drive ${action} failed: the access token was rejected (401). Sign in again to grant Drive access.`,
      { status, reason },
    );
  }
  if (status === 404) {
    return new DriveApiError(
      "DRIVE_NOT_FOUND",
      `Drive ${action} failed: the file or folder was not found (404).`,
      { status, reason },
    );
  }
  if (status === 429 || (status === 403 && QUOTA_REASONS.has(reason))) {
    return new DriveApiError(
      "DRIVE_QUOTA",
      `Drive ${action} stopped: Drive quota or rate limit reached (HTTP ${status}${reason ? `, ${reason}` : ""}). Nothing else was uploaded or deleted. Local files are kept; free Drive space or wait, then retry.`,
      { status, reason },
    );
  }
  if (status === 403) {
    return new DriveApiError(
      "DRIVE_FORBIDDEN",
      `Drive ${action} failed: access forbidden (403${reason ? `, ${reason}` : ""}). Check the Google account and Drive permissions, then retry. Local files are kept.`,
      { status, reason },
    );
  }
  return new DriveApiError(
    "DRIVE_ERROR",
    `Drive ${action} failed with HTTP ${status}.`,
    { status, reason },
  );
}

// Read the structured Google error reason when present. Test doubles
// and some proxies return no JSON body; that must never mask the
// original HTTP status.
async function driveErrorForResponse(res, action) {
  let reason = null;
  try {
    if (res && typeof res.json === "function") {
      const body = await res.json();
      const errors =
        body && body.error && Array.isArray(body.error.errors)
          ? body.error.errors
          : [];
      if (errors[0] && typeof errors[0].reason === "string") {
        reason = errors[0].reason;
      } else if (body && body.error && typeof body.error.status === "string") {
        reason = body.error.status;
      }
    }
  } catch {
    reason = null;
  }
  return driveErrorForStatus(res ? res.status : 0, action, reason);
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
async function listDriveChildren(fetchFn, accessToken, parentId, name, opts = {}) {
  const parts = [
    `name='${escapeDriveQueryLiteral(name)}'`,
    "trashed=false",
  ];
  if (opts.folderOnly) parts.push(`mimeType='${DRIVE_FOLDER_MIME}'`);
  if (opts.fileOnly) parts.push(`mimeType!='${DRIVE_FOLDER_MIME}'`);
  if (parentId) parts.push(`'${escapeDriveQueryLiteral(parentId)}' in parents`);
  const query = parts.join(" and ");
  const files = [];
  let pageToken = null;
  // Follow every page (bounded): a folder with many same-name files
  // must not hide the matching copy on page two.
  for (let page = 0; page < 50; page += 1) {
    const listUrl =
      `${DRIVE_API_BASE}/files?q=${encodeURIComponent(query)}` +
      `&fields=${encodeURIComponent("nextPageToken,files(id,name,mimeType,size,md5Checksum,parents,createdTime,modifiedTime,trashed)")}&pageSize=100` +
      (pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : "");
    const listRes = await driveFetch(fetchFn, accessToken, listUrl);
    if (!listRes.ok) {
      throw await driveErrorForResponse(listRes, "child lookup");
    }
    const listed = await listRes.json();
    if (Array.isArray(listed.files)) files.push(...listed.files);
    pageToken =
      typeof listed.nextPageToken === "string" && listed.nextPageToken
        ? listed.nextPageToken
        : null;
    if (!pageToken) break;
    if (page === 49) {
      throw new DriveApiError(
        "DRIVE_ERROR",
        "Drive child lookup exceeded 50 pages; refusing an incomplete listing.",
      );
    }
  }
  return files;
}

function normalizeDriveChild(child, fallbackName) {
  return {
    id: child.id,
    name: typeof child.name === "string" ? child.name : fallbackName,
    mimeType: typeof child.mimeType === "string" ? child.mimeType : null,
    size: typeof child.size === "string" ? Number(child.size) : child.size || null,
    md5Checksum:
      typeof child.md5Checksum === "string" ? child.md5Checksum : null,
    parents: Array.isArray(child.parents) ? child.parents : [],
    createdTime: typeof child.createdTime === "string" ? child.createdTime : null,
    modifiedTime:
      typeof child.modifiedTime === "string" ? child.modifiedTime : null,
    trashed: child.trashed === true,
  };
}

async function findDriveChildren(fetchFn, accessToken, parentId, name, opts = {}) {
  if (typeof name !== "string" || !name.trim()) {
    throw new DriveApiError("DRIVE_ERROR", "Drive child name is required.");
  }
  const children = await listDriveChildren(
    fetchFn,
    accessToken,
    parentId || null,
    name.trim(),
    opts,
  );
  return children
    .filter((child) => {
      if (!child || !child.id || child.trashed === true) return false;
      if (parentId && Array.isArray(child.parents) && child.parents.length > 0 && !child.parents.includes(parentId)) return false;
      if (!child.mimeType) return true;
      if (opts.folderOnly) return child.mimeType === DRIVE_FOLDER_MIME;
      if (opts.fileOnly) return child.mimeType !== DRIVE_FOLDER_MIME;
      return true;
    })
    .map((child) => normalizeDriveChild(child, name.trim()));
}

async function findDriveChild(fetchFn, accessToken, parentId, name, opts = {}) {
  const matches = await findDriveChildren(fetchFn, accessToken, parentId, name, opts);
  if (matches.length === 0) return null;
  // Deterministic duplicate handling: folders converge on the oldest
  // copy, files default to the newest. Callers that verify content
  // should use findDriveChildren and check every candidate.
  const pickNewest = opts.pick ? opts.pick === "newest" : !opts.folderOnly;
  const stamp = (child) =>
    Date.parse(pickNewest ? child.modifiedTime || child.createdTime || "" : child.createdTime || child.modifiedTime || "") || 0;
  return [...matches].sort((a, b) =>
    pickNewest ? stamp(b) - stamp(a) : stamp(a) - stamp(b),
  )[0];
}

async function deleteDriveFile(fetchFn, accessToken, fileId) {
  if (typeof fileId !== "string" || !fileId.trim()) {
    throw new DriveApiError("DRIVE_ERROR", "Drive file id is required.");
  }
  const res = await driveFetch(
    fetchFn,
    accessToken,
    `${DRIVE_API_BASE}/files/${encodeURIComponent(fileId)}`,
    { method: "DELETE" },
  );
  if (res.status === 404) return { deleted: false, alreadyGone: true };
  if (!res.ok && res.status !== 204) {
    throw await driveErrorForResponse(res, "file deletion");
  }
  return { deleted: true, alreadyGone: false };
}

async function createDriveFolder(fetchFn, accessToken, name, parentId = null) {
  if (typeof name !== "string" || !name.trim()) {
    throw new DriveApiError("DRIVE_ERROR", "Drive folder name is required.");
  }
  const cleanName = name.trim();
  const existing = await findDriveChild(fetchFn, accessToken, parentId, cleanName, {
    folderOnly: true,
  });
  if (existing) return existing.id;

  const metadata = { name: cleanName, mimeType: DRIVE_FOLDER_MIME };
  if (parentId) metadata.parents = [parentId];
  const createRes = await driveFetch(fetchFn, accessToken, `${DRIVE_API_BASE}/files`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(metadata),
  });
  if (!createRes.ok) {
    throw await driveErrorForResponse(createRes, "folder creation");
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
    throw await driveErrorForResponse(res, "file download");
  }
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  const tmp = `${destPath}.tmp`;
  let bytes = 0;
  try {
    if (res.body && typeof res.body.getReader === "function") {
      const reader = res.body.getReader();
      const out = fs.createWriteStream(tmp);
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          const chunk = Buffer.from(value);
          bytes += chunk.length;
          if (!out.write(chunk)) {
            await new Promise((resolve) => out.once("drain", resolve));
          }
        }
      } finally {
        await new Promise((resolve, reject) => {
          out.once("error", reject);
          out.end(resolve);
        });
      }
    } else if (res.body && typeof res.body[Symbol.asyncIterator] === "function") {
      const out = fs.createWriteStream(tmp);
      try {
        for await (const value of res.body) {
          const chunk = Buffer.from(value);
          bytes += chunk.length;
          if (!out.write(chunk)) {
            await new Promise((resolve) => out.once("drain", resolve));
          }
        }
      } finally {
        await new Promise((resolve, reject) => {
          out.once("error", reject);
          out.end(resolve);
        });
      }
    } else {
      const buf = Buffer.from(await res.arrayBuffer());
      bytes = buf.length;
      fs.writeFileSync(tmp, buf);
    }
    fs.renameSync(tmp, destPath);
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // Cleanup failure must not mask the download error.
    }
    if (err instanceof DriveApiError) throw err;
    throw new DriveApiError(
      "DRIVE_ERROR",
      `Drive file download failed: ${err && err.message ? err.message : err}`,
      { cause: err },
    );
  }
  return { bytes };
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
    `?fields=${encodeURIComponent("id,name,mimeType,size,md5Checksum,parents,createdTime,modifiedTime,trashed")}`;
  const res = await driveFetch(fetchFn, accessToken, url);
  if (!res.ok) {
    throw await driveErrorForResponse(res, "metadata lookup");
  }
  const meta = await res.json();
  if (meta.trashed === true) {
    throw new DriveApiError(
      "DRIVE_NOT_FOUND",
      "Drive metadata lookup failed: the file is in Drive trash.",
      { status: 404 },
    );
  }
  return {
    id: meta.id || null,
    name: typeof meta.name === "string" ? meta.name : null,
    mimeType: typeof meta.mimeType === "string" ? meta.mimeType : null,
    size: typeof meta.size === "string" ? Number(meta.size) : meta.size || null,
    md5Checksum: typeof meta.md5Checksum === "string" ? meta.md5Checksum : null,
    parents: Array.isArray(meta.parents) ? meta.parents : [],
    createdTime: typeof meta.createdTime === "string" ? meta.createdTime : null,
    modifiedTime: typeof meta.modifiedTime === "string" ? meta.modifiedTime : null,
    trashed: false,
  };
}

function parseResumeOffset(rangeHeader, fallback) {
  if (typeof rangeHeader !== "string") return fallback;
  const match = rangeHeader.match(/bytes=0-(\d+)/);
  if (!match) return fallback;
  return Number(match[1]) + 1;
}

function headerValue(res, name) {
  if (!res || !res.headers) return null;
  if (typeof res.headers.get === "function") return res.headers.get(name);
  const lower = name.toLowerCase();
  return res.headers[lower] || res.headers[name] || null;
}

/**
 * Resumable streaming upload of one local file. Reads the file in
 * bounded chunks (a multiple of 256 KiB, as Drive requires), honors
 * 308 Resume Incomplete plus Range, and retries 5xx and network
 * failures with backoff. The whole file is never buffered in memory.
 * Pass existingFileId to replace the content of an existing Drive
 * file instead of creating a duplicate name.
 */
async function uploadDriveFileResumable(fetchFn, accessToken, opts = {}) {
  const fs = opts.fsApi || fsDefault;
  const localPath = opts.localPath;
  const name = typeof opts.name === "string" ? opts.name.trim() : "";
  if (!localPath || !name) {
    throw new DriveApiError(
      "DRIVE_ERROR",
      "Drive upload requires localPath and name.",
    );
  }
  const stat = fs.statSync(localPath);
  if (!stat.isFile()) {
    throw new DriveApiError("DRIVE_ERROR", `Drive upload source is not a file: ${localPath}`);
  }
  const total = stat.size;
  const mimeType = opts.mimeType || "application/octet-stream";
  const chunkBytes = Math.max(
    256 * 1024,
    Math.floor((opts.chunkBytes || DEFAULT_UPLOAD_CHUNK_BYTES) / (256 * 1024)) *
      256 *
      1024,
  );
  const maxRetries = Number.isInteger(opts.maxRetries) ? opts.maxRetries : 4;
  const sleep =
    typeof opts.sleepFn === "function"
      ? opts.sleepFn
      : (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const onProgress =
    typeof opts.onProgress === "function" ? opts.onProgress : null;

  const metadata = { name, mimeType };
  if (!opts.existingFileId && opts.parentId) metadata.parents = [opts.parentId];
  const initiateUrl = opts.existingFileId
    ? `${DRIVE_UPLOAD_BASE}/files/${encodeURIComponent(opts.existingFileId)}?uploadType=resumable`
    : `${DRIVE_UPLOAD_BASE}/files?uploadType=resumable`;

  let sessionUrl;
  let initiateAttempt = 0;
  for (;;) {
    let res;
    try {
      res = await driveFetch(fetchFn, accessToken, initiateUrl, {
        method: opts.existingFileId ? "PATCH" : "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Upload-Content-Length": String(total),
          "X-Upload-Content-Type": mimeType,
        },
        body: JSON.stringify(metadata),
      });
    } catch (err) {
      if (initiateAttempt >= maxRetries) {
        throw new DriveApiError(
          "DRIVE_ERROR",
          `Drive upload session failed: ${err && err.message ? err.message : err}`,
          { cause: err },
        );
      }
      initiateAttempt += 1;
      await sleep(Math.min(8000, 500 * 2 ** initiateAttempt));
      continue;
    }
    if (res.status === 401) throw driveErrorForStatus(401, "upload session");
    if (res.status === 403 || res.status === 429) {
      throw await driveErrorForResponse(res, "upload session");
    }
    if (res.status >= 500 && initiateAttempt < maxRetries) {
      initiateAttempt += 1;
      await sleep(Math.min(8000, 500 * 2 ** initiateAttempt));
      continue;
    }
    if (!res.ok) throw await driveErrorForResponse(res, "upload session");
    sessionUrl = headerValue(res, "location");
    break;
  }
  if (!sessionUrl) {
    throw new DriveApiError(
      "DRIVE_ERROR",
      "Drive upload session returned no session URL.",
    );
  }

  const fd = fs.openSync(localPath, "r");
  try {
    let offset = 0;
    let attempt = 0;
    for (;;) {
      const end = total === 0 ? 0 : Math.min(total, offset + chunkBytes);
      const length = end - offset;
      const buffer = Buffer.alloc(length);
      if (length > 0) {
        const read = fs.readSync(fd, buffer, 0, length, offset);
        if (read !== length) {
          throw new DriveApiError(
            "DRIVE_ERROR",
            `Drive upload source changed while reading: ${localPath}`,
          );
        }
      }
      let res;
      try {
        res = await driveFetch(fetchFn, accessToken, sessionUrl, {
          method: "PUT",
          headers: {
            "Content-Length": String(length),
            "Content-Range":
              total === 0 || offset >= total
                ? `bytes */${total}`
                : `bytes ${offset}-${end - 1}/${total}`,
          },
          body: buffer,
        });
      } catch (err) {
        if (attempt >= maxRetries) {
          throw new DriveApiError(
            "DRIVE_ERROR",
            `Drive upload failed: ${err && err.message ? err.message : err}`,
            { cause: err },
          );
        }
        attempt += 1;
        await sleep(Math.min(8000, 500 * 2 ** attempt));
        continue;
      }
      if (res.status === 401) throw driveErrorForStatus(401, "upload");
      if (res.status === 308) {
        const next = parseResumeOffset(headerValue(res, "range"), end);
        const nextOffset = Math.max(0, Math.min(total, next));
        if (nextOffset <= offset) {
          if (attempt >= maxRetries) {
            throw new DriveApiError(
              "DRIVE_ERROR",
              "Drive upload stalled: the server resume offset did not advance.",
            );
          }
          attempt += 1;
          await sleep(Math.min(8000, 500 * 2 ** attempt));
        } else {
          attempt = 0;
        }
        offset = nextOffset;
        if (onProgress) onProgress({ uploadedBytes: offset, totalBytes: total });
        // When offset reaches total, the next loop sends one empty
        // status query. Repeated 308s there make no progress and are
        // bounded by the attempt counter above, never an empty loop.
        continue;
      }
      if (res.status === 403 || res.status === 429) {
        throw await driveErrorForResponse(res, "upload");
      }
      if (res.status >= 500) {
        if (attempt >= maxRetries) {
          throw await driveErrorForResponse(res, "upload");
        }
        attempt += 1;
        await sleep(Math.min(8000, 500 * 2 ** attempt));
        continue;
      }
      if (res.status === 200 || res.status === 201) {
        let created = {};
        try {
          created = await res.json();
        } catch {
          created = {};
        }
        if (onProgress) onProgress({ uploadedBytes: total, totalBytes: total });
        return {
          id: created.id || opts.existingFileId || null,
          name: typeof created.name === "string" ? created.name : name,
          size:
            typeof created.size === "string"
              ? Number(created.size)
              : created.size || total,
          md5Checksum:
            typeof created.md5Checksum === "string"
              ? created.md5Checksum
              : null,
        };
      }
      throw await driveErrorForResponse(res, "upload");
    }
  } finally {
    fs.closeSync(fd);
  }
}

module.exports = {
  DRIVE_API_BASE,
  DRIVE_UPLOAD_BASE,
  DRIVE_FOLDER_MIME,
  DEFAULT_UPLOAD_CHUNK_BYTES,
  DriveApiError,
  createDriveFolder,
  deleteDriveFile,
  driveErrorForResponse,
  driveErrorForStatus,
  findDriveChild,
  findDriveChildren,
  listDriveChildren,
  downloadDriveFile,
  getDriveFileMeta,
  uploadDriveFileResumable,
  parseResumeOffset,
};
