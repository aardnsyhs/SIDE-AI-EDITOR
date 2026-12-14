"use strict";

// VOD media identity and path resolution for copy and reference
// imports. One resolver decides where a VOD file lives, so probe,
// thumbnail, preview, analysis, and render never guess.
//
// Reference fingerprint: size plus SHA-256 over three 1 MiB chunks
// (start, middle, end). A full hash of a multi-GB VOD at import time
// would take minutes on the target laptop, and the goal here is
// moved or replaced file detection, not cryptographic identity.
// Duplicate detection still uses the full SHA-256 when candidates
// exist, exactly as before.

const crypto = require("crypto");
const fsDefault = require("fs");
const pathDefault = require("path");

const FINGERPRINT_CHUNK_BYTES = 1024 * 1024;

function computePartialFingerprint(filePath, fsApi = fsDefault) {
  const stat = fsApi.statSync(filePath);
  const size = stat.size;
  const hash = crypto.createHash("sha256");
  hash.update(`size:${size}\n`);
  const fd = fsApi.openSync(filePath, "r");
  try {
    const offsets = [
      0,
      Math.max(0, Math.floor(size / 2) - Math.floor(FINGERPRINT_CHUNK_BYTES / 2)),
      Math.max(0, size - FINGERPRINT_CHUNK_BYTES),
    ];
    const seen = new Set();
    for (const offset of offsets) {
      if (seen.has(offset)) continue;
      seen.add(offset);
      const length = Math.min(FINGERPRINT_CHUNK_BYTES, size - offset);
      if (length <= 0) continue;
      const buf = Buffer.alloc(length);
      const read = fsApi.readSync(fd, buf, 0, length, offset);
      hash.update(`offset:${offset}\n`);
      hash.update(buf.subarray(0, read));
    }
  } finally {
    fsApi.closeSync(fd);
  }
  return {
    fingerprint: hash.digest("hex"),
    size,
    mtimeMs: Math.round(stat.mtimeMs),
  };
}

function importModeOf(record) {
  return record && record.importMode === "reference" ? "reference" : "copy";
}

// The single media path resolver. Reference records resolve to the
// original source path, copy records to the stored copy. Legacy
// records without importMode are copies.
function resolveVodMediaPath(record, mediaDir, pathApi = pathDefault) {
  if (!record || typeof record !== "object") return null;
  if (importModeOf(record) === "reference") {
    return typeof record.sourcePath === "string" && record.sourcePath
      ? pathApi.resolve(record.sourcePath)
      : null;
  }
  if (typeof record.storedPath === "string" && record.storedPath) {
    return pathApi.resolve(record.storedPath);
  }
  if (mediaDir && typeof record.storedName === "string" && record.storedName) {
    return pathApi.join(mediaDir, record.storedName);
  }
  return null;
}

// Honest source state for a registry record. Never substitutes
// another file: missing or changed reads as missing or changed.
function checkVodSource(record, opts = {}) {
  const fs = opts.fs || fsDefault;
  const mediaDir = opts.mediaDir || null;
  const mode = importModeOf(record);
  if (record && record.mediaCleanPendingAt && !record.mediaCleanedAt) {
    return {
      mode,
      status: "clean-pending",
      path: resolveVodMediaPath(record, mediaDir),
      message:
        "Media copy cleanup was interrupted after a verified render archive. Re-import the VOD to render again, or let the next verified archive finish the cleanup.",
    };
  }
  if (record && record.mediaCleanedAt) {
    return {
      mode,
      status: "cleaned",
      path: resolveVodMediaPath(record, mediaDir),
      message:
        "Media copy was auto-cleaned after the render archive was verified. Re-import the VOD to render again.",
    };
  }
  const resolved = resolveVodMediaPath(record, mediaDir);
  if (!resolved) {
    return { mode, status: "missing", path: null, message: "No media path is recorded for this VOD." };
  }
  let stat;
  try {
    stat = fs.statSync(resolved);
  } catch {
    return {
      mode,
      status: "missing",
      path: resolved,
      message:
        mode === "reference"
          ? `Reference source file is missing: ${resolved}. Relink it or re-import.`
          : `Stored media copy is missing: ${resolved}.`,
    };
  }
  if (!stat.isFile()) {
    return { mode, status: "missing", path: resolved, message: `Media path is not a file: ${resolved}.` };
  }
  const label = mode === "reference" ? "Reference source" : "Stored media copy";
  const expectedSize =
    typeof record.sourceSize === "number"
      ? record.sourceSize
      : record.meta && typeof record.meta.fileSize === "number"
        ? record.meta.fileSize
        : null;
  if (expectedSize !== null && stat.size !== expectedSize) {
    return {
      mode,
      status: "changed",
      path: resolved,
      message: `${label} changed size (${expectedSize} to ${stat.size} bytes): ${resolved}. ${mode === "reference" ? "Relink the original file or re-import." : "Re-import the VOD."}`,
    };
  }
  const hasFingerprint =
    typeof record.sourceFingerprint === "string" && record.sourceFingerprint;
  if (hasFingerprint) {
    let current;
    try {
      current = computePartialFingerprint(resolved, fs);
    } catch (err) {
      return {
        mode,
        status: "changed",
        path: resolved,
        message: `${label} cannot be verified: ${err.message}`,
      };
    }
    if (current.fingerprint !== record.sourceFingerprint) {
      return {
        mode,
        status: "changed",
        path: resolved,
        message: `${label} content changed since import: ${resolved}. ${mode === "reference" ? "Relink the original file or re-import." : "Re-import the VOD."}`,
      };
    }
  } else if (mode === "reference") {
    // Legacy reference records without a fingerprint cannot prove
    // the file at sourcePath is the imported VOD. Fail closed
    // instead of rendering from an unverified file.
    return {
      mode,
      status: "unverified",
      path: resolved,
      message: `Reference source has no recorded fingerprint, so its identity cannot be verified: ${resolved}. Re-import it as a reference to record one.`,
    };
  }
  // Legacy copy records without size/fingerprint stay usable: the
  // stored copy lives in the app-managed media dir, unlike a
  // reference path that can point at any file. New copy imports
  // record both, and any recorded identity mismatch fails above.
  return { mode, status: "ok", path: resolved, message: null };
}

// Validate a relink candidate against the recorded identity. Size and
// partial fingerprint must both match, fail closed otherwise.
function validateRelinkCandidate(record, candidatePath, opts = {}) {
  const fs = opts.fs || fsDefault;
  if (typeof candidatePath !== "string" || !candidatePath) {
    throw new Error("Relink file path is required.");
  }
  if (!fs.existsSync(candidatePath) || !fs.statSync(candidatePath).isFile()) {
    throw new Error(`Relink file does not exist: ${candidatePath}`);
  }
  if (
    typeof record.sourceSize !== "number" ||
    typeof record.sourceFingerprint !== "string" ||
    !record.sourceFingerprint
  ) {
    throw new Error(
      "This VOD has no recorded size and fingerprint, so a relink candidate cannot be verified. Re-import it as a reference instead of relinking.",
    );
  }
  const identity = computePartialFingerprint(candidatePath, fs);
  if (identity.size !== record.sourceSize) {
    throw new Error(
      `Relink file size does not match the imported VOD (${identity.size} vs ${record.sourceSize} bytes).`,
    );
  }
  if (identity.fingerprint !== record.sourceFingerprint) {
    throw new Error(
      "Relink file fingerprint does not match the imported VOD. Pick the original file.",
    );
  }
  return identity;
}

// Guard for analysis and render entry points. Returns the resolved
// path when the recorded source is present and unchanged, throws a
// clear error otherwise. Unknown records pass through with the
// caller supplied path so legacy flows keep working.
function assertVodUsable(record, fallbackPath, opts = {}) {
  if (!record) return fallbackPath;
  const source = checkVodSource(record, opts);
  if (source.status !== "ok") {
    throw new Error(source.message || "VOD source is not usable.");
  }
  return source.path;
}

module.exports = {
  assertVodUsable,
  FINGERPRINT_CHUNK_BYTES,
  computePartialFingerprint,
  importModeOf,
  resolveVodMediaPath,
  checkVodSource,
  validateRelinkCandidate,
};
