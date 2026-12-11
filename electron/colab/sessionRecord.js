"use strict";

// Phase 2 durability: per-job Colab session record.
//
// <jobDir>/colab_session.json carries the runtime identity and liveness
// observations that used to live only in main-process memory, so a restart
// can tell a detached live job apart from a dead one. Writes are atomic
// (temp + replace, per ENGINEERING_STANDARDS Section 8). Reads are
// fail-closed: a missing or corrupt record is UNKNOWN, never a favorable
// state, so callers must treat "no record" as "cannot prove anything".

const pathDefault = require("path");

const VALID_BACKENDS = new Set(["cli-wsl", "mcp"]);

function sessionRecordPath(jobDir, pathApi = pathDefault) {
  return pathApi.join(jobDir, "colab_session.json");
}

function isIsoString(value) {
  return typeof value === "string" && value.length > 0;
}

function isNullableString(value) {
  return value === null || typeof value === "string";
}

/**
 * Validate a parsed session record. Returns true only when every field
 * present has the expected shape. Unknown extra fields are tolerated
 * (forward compatibility), but a wrong type on a known field fails.
 */
function isValidSessionRecord(record) {
  if (!record || typeof record !== "object" || Array.isArray(record)) return false;
  if (record.backend !== undefined && !VALID_BACKENDS.has(record.backend)) return false;
  if (record.runtime_id !== undefined && !isNullableString(record.runtime_id)) return false;
  if (record.session_name !== undefined && !isNullableString(record.session_name)) return false;
  if (record.runtime_name !== undefined && !isNullableString(record.runtime_name)) return false;
  if (
    record.attempt !== undefined &&
    (typeof record.attempt !== "number" || !Number.isFinite(record.attempt) || record.attempt < 0)
  ) {
    return false;
  }
  for (const field of ["provisioned_at", "last_seen_at", "last_heartbeat_at"]) {
    if (record[field] !== undefined && record[field] !== null && !isIsoString(record[field])) {
      return false;
    }
  }
  if (record.last_stage !== undefined && !isNullableString(record.last_stage)) return false;
  // Restore outcome for the latest resume attempt: requested vs the
  // effective stage after any restore downgrade.
  if (
    record.requested_resume_stage !== undefined &&
    !isNullableString(record.requested_resume_stage)
  ) {
    return false;
  }
  if (
    record.effective_resume_stage !== undefined &&
    !isNullableString(record.effective_resume_stage)
  ) {
    return false;
  }
  if (record.checkpoint_manifest !== undefined && !isNullableString(record.checkpoint_manifest)) {
    return false;
  }
  if (record.analysis_owner !== undefined && !isNullableString(record.analysis_owner)) {
    return false;
  }
  // Phase 3: Drive backup settings recorded at provision. Old records
  // without these fields mean "no Drive copy was configured".
  if (
    record.drive_backup_enabled !== undefined &&
    typeof record.drive_backup_enabled !== "boolean"
  ) {
    return false;
  }
  if (
    record.drive_folder_id !== undefined &&
    record.drive_folder_id !== null &&
    typeof record.drive_folder_id !== "string"
  ) {
    return false;
  }
  return true;
}

/**
 * Read the session record for a job. Returns
 * { record, error } where error is null on success, "missing" when the
 * file does not exist, and "corrupt" when it cannot be parsed or fails
 * validation. Callers must treat "corrupt" exactly like "missing":
 * no identity, no freshness, no re-attach.
 */
function readSessionRecord(fsApi, jobDir, pathApi = pathDefault) {
  const target = sessionRecordPath(jobDir, pathApi);
  let raw;
  try {
    raw = fsApi.readFileSync(target, "utf8");
  } catch (err) {
    if (err && err.code === "ENOENT") return { record: null, error: "missing" };
    return { record: null, error: "corrupt" };
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { record: null, error: "corrupt" };
  }
  if (!isValidSessionRecord(parsed)) return { record: null, error: "corrupt" };
  return { record: parsed, error: null };
}

/**
 * Write a full session record atomically. The record must already be a
 * complete object; use updateSessionRecord for partial updates.
 */
function writeSessionRecord(fsApi, jobDir, record, pathApi = pathDefault) {
  if (!isValidSessionRecord(record)) {
    throw new Error("Refusing to write an invalid Colab session record");
  }
  const target = sessionRecordPath(jobDir, pathApi);
  const tmp = `${target}.tmp`;
  fsApi.mkdirSync(jobDir, { recursive: true });
  fsApi.writeFileSync(tmp, JSON.stringify(record, null, 2), "utf8");
  fsApi.renameSync(tmp, target);
  return record;
}

/**
 * Merge a patch into the existing record and write it back atomically.
 * A missing record starts from the patch alone; a corrupt record is
 * discarded and replaced by the patch alone (never merged with garbage).
 * Returns { record, hadCorrupt }.
 */
function updateSessionRecord(fsApi, jobDir, patch, pathApi = pathDefault) {
  const { record: existing, error } = readSessionRecord(fsApi, jobDir, pathApi);
  const base = existing && typeof existing === "object" ? existing : {};
  const merged = { ...base, ...patch };
  writeSessionRecord(fsApi, jobDir, merged, pathApi);
  return { record: merged, hadCorrupt: error === "corrupt" };
}

module.exports = {
  VALID_BACKENDS,
  sessionRecordPath,
  isValidSessionRecord,
  readSessionRecord,
  writeSessionRecord,
  updateSessionRecord,
};
