"use strict";

/**
 * Runtime-validating Electron IPC boundary client for renderer consumers.
 * Compatible with both Webpack/Babel ESM imports and Node CommonJS require().
 */

const ERROR_CODES = Object.freeze({
  BRIDGE_UNAVAILABLE: "BRIDGE_UNAVAILABLE",
  METHOD_UNAVAILABLE: "METHOD_UNAVAILABLE",
  INVALID_ARGUMENT: "INVALID_ARGUMENT",
  MALFORMED_RESPONSE: "MALFORMED_RESPONSE",
  IPC_REJECTED: "IPC_REJECTED",
});

const VALID_REVIEW_STATUSES = new Set(["PENDING", "APPROVED", "REJECTED"]);
const VALID_SUBTITLE_SOURCES = new Set(["ai", "manual"]);
const BRAND_BANDS = Object.freeze({ top: 460, center: 1000, bottom: 460 });

class ElectronIpcError extends Error {
  constructor(code, method, message, options) {
    super(message, options);
    this.name = "ElectronIpcError";
    this.code = code;
    this.method = method;
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function isFiniteNumber(value) {
  return typeof value === "number" && Number.isFinite(value);
}

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function failMalformed(method, detail) {
  throw new ElectronIpcError(
    ERROR_CODES.MALFORMED_RESPONSE,
    method,
    `Invalid IPC response from ${method}: ${detail}`,
  );
}

function safeReadStringProp(obj, prop) {
  try {
    const value = obj[prop];
    return typeof value === "string" && value.trim().length > 0 ? value : "";
  } catch (_err) {
    return "";
  }
}

function deriveErrorMessage(method, originalValue) {
  if (originalValue === null) return `${method} rejected with null`;
  if (originalValue === undefined) return `${method} rejected with undefined`;

  const valueType = typeof originalValue;
  if (valueType === "string") {
    return originalValue.trim().length > 0
      ? originalValue
      : `${method} rejected with empty string`;
  }
  if (valueType !== "object" && valueType !== "function") {
    try {
      return String(originalValue);
    } catch (_err) {
      return `${method} rejected with ${valueType}`;
    }
  }

  const fromMessage = safeReadStringProp(originalValue, "message");
  if (fromMessage) return fromMessage;

  const fromError = safeReadStringProp(originalValue, "error");
  if (fromError) return fromError;

  try {
    const serialized = JSON.stringify(originalValue, (_k, v) =>
      typeof v === "bigint" ? v.toString() : v,
    );
    if (
      typeof serialized === "string" &&
      serialized.length > 0 &&
      serialized !== "{}"
    ) {
      return serialized;
    }
  } catch (_err) {
    // Circular structure, throwing toJSON, or throwing property getter.
  }

  try {
    const asString = String(originalValue);
    if (
      typeof asString === "string" &&
      asString.length > 0 &&
      asString !== "[object Object]"
    ) {
      return asString;
    }
  } catch (_err) {
    // Custom toString/Symbol.toPrimitive failure.
  }

  try {
    const tag = Object.prototype.toString.call(originalValue);
    if (typeof tag === "string" && tag.length > 0) return tag;
  } catch (_err) {
    // Throwing Symbol.toStringTag getter or revoked Proxy.
  }

  return `${method} rejected with non-serializable ${valueType}`;
}

function wrapIpcError(method, originalValue) {
  try {
    if (originalValue instanceof ElectronIpcError) {
      return originalValue;
    }
  } catch (_err) {
    // Unusual Proxy with throwing Symbol.hasInstance / getPrototypeOf trap.
  }
  const message = deriveErrorMessage(method, originalValue);
  return new ElectronIpcError(ERROR_CODES.IPC_REJECTED, method, message, {
    cause: originalValue,
  });
}

const PROBE_FINITE_NUM_KEYS = [
  "duration",
  "width",
  "height",
  "fps",
  "audioChannels",
  "fileSize",
];
const PROBE_STR_KEYS = ["videoCodec", "audioCodec", "formatName"];

function validateProbedMeta(meta, { requireAllKeys, method }) {
  if (!isPlainObject(meta))
    failMalformed(method, "expected probed metadata object");

  for (const key of PROBE_FINITE_NUM_KEYS) {
    if (requireAllKeys && !hasOwn(meta, key))
      failMalformed(method, `missing metadata field "${key}"`);
    if (
      hasOwn(meta, key) &&
      meta[key] !== undefined &&
      meta[key] !== null &&
      !isFiniteNumber(meta[key])
    ) {
      failMalformed(
        method,
        `metadata field "${key}" must be finite number or null`,
      );
    }
  }

  if (requireAllKeys && !hasOwn(meta, "audioSampleRate")) {
    failMalformed(method, 'missing metadata field "audioSampleRate"');
  }
  // Preserve parseInt(audioStream.sample_rate) NaN quirk from main.js parseProbedMeta.
  if (
    hasOwn(meta, "audioSampleRate") &&
    meta.audioSampleRate !== undefined &&
    meta.audioSampleRate !== null &&
    typeof meta.audioSampleRate !== "number"
  ) {
    failMalformed(
      method,
      'metadata field "audioSampleRate" must be number or null',
    );
  }

  for (const key of PROBE_STR_KEYS) {
    if (requireAllKeys && !hasOwn(meta, key))
      failMalformed(method, `missing metadata field "${key}"`);
    if (
      hasOwn(meta, key) &&
      meta[key] !== undefined &&
      meta[key] !== null &&
      typeof meta[key] !== "string"
    ) {
      failMalformed(method, `metadata field "${key}" must be string or null`);
    }
  }
}

function validateVodRecord(
  vod,
  { requireHasThumbnail, requireFullMeta, method },
) {
  if (!isPlainObject(vod)) failMalformed(method, "expected VOD record object");
  if (!isNonEmptyString(vod.id))
    failMalformed(method, "VOD record missing non-empty id");
  if (typeof vod.originalName !== "string")
    failMalformed(method, "VOD record missing string originalName");
  if (requireHasThumbnail && typeof vod.hasThumbnail !== "boolean") {
    failMalformed(method, "VOD record missing boolean hasThumbnail");
  }

  if (requireFullMeta) {
    if (typeof vod.storedPath !== "string")
      failMalformed(method, "VOD record missing string storedPath");
    if (typeof vod.status !== "string")
      failMalformed(method, "VOD record missing string status");
    validateProbedMeta(vod.meta, { requireAllKeys: true, method });
    return;
  }

  for (const optStrKey of [
    "storedName",
    "storedPath",
    "status",
    "importedAt",
    "importMode",
    "sourcePath",
  ]) {
    if (
      hasOwn(vod, optStrKey) &&
      vod[optStrKey] !== undefined &&
      typeof vod[optStrKey] !== "string"
    ) {
      failMalformed(method, `VOD record field "${optStrKey}" must be a string`);
    }
  }
  for (const nullStrKey of [
    "thumbnailPath",
    "sha256",
    "fingerprint",
    "headerFingerprint",
  ]) {
    if (
      hasOwn(vod, nullStrKey) &&
      vod[nullStrKey] !== undefined &&
      vod[nullStrKey] !== null &&
      typeof vod[nullStrKey] !== "string"
    ) {
      failMalformed(
        method,
        `VOD record field "${nullStrKey}" must be string or null`,
      );
    }
  }
  if (hasOwn(vod, "meta") && vod.meta !== undefined && vod.meta !== null) {
    validateProbedMeta(vod.meta, { requireAllKeys: false, method });
  }
  if (hasOwn(vod, "analysisJobs")) {
    if (!Array.isArray(vod.analysisJobs))
      failMalformed(method, "VOD analysisJobs must be an array");
    for (const job of vod.analysisJobs) {
      if (
        !isPlainObject(job) ||
        !/^job_[A-Za-z0-9_-]+$/.test(job.jobId || "")
      ) {
        failMalformed(method, "VOD analysis job has an invalid jobId");
      }
      if (
        typeof job.status !== "string" ||
        typeof job.hasCandidateResults !== "boolean" ||
        typeof job.needsRecovery !== "boolean"
      ) {
        failMalformed(
          method,
          "VOD analysis job has invalid status or result flags",
        );
      }
      if (job.updatedAt !== null && typeof job.updatedAt !== "string") {
        failMalformed(
          method,
          "VOD analysis job updatedAt must be a string or null",
        );
      }
    }
  }
}

function validateRenderOutputItem(item) {
  const method = "getRenderOutputs";
  if (!isPlainObject(item))
    failMalformed(method, "expected output record object");
  for (const key of [
    "filename",
    "filePath",
    "createdAt",
    "status",
    "qa_status",
  ]) {
    if (!isNonEmptyString(item[key]))
      failMalformed(method, `output missing non-empty "${key}"`);
  }
  if (!isFiniteNumber(item.sizeBytes) || item.sizeBytes < 0) {
    failMalformed(
      method,
      'output "sizeBytes" must be a non-negative finite number',
    );
  }
  for (const key of ["bgm_applied", "qa_passed", "approved_export_eligible"]) {
    if (typeof item[key] !== "boolean")
      failMalformed(method, `output "${key}" must be boolean`);
  }
  if (
    !Array.isArray(item.failed_gates) ||
    !item.failed_gates.every((g) => typeof g === "string")
  ) {
    failMalformed(method, 'output "failed_gates" must be an array of strings');
  }
  for (const key of ["candidate_id", "encoder", "engine"]) {
    if (
      !hasOwn(item, key) ||
      (item[key] !== null && typeof item[key] !== "string")
    ) {
      failMalformed(
        method,
        `output "${key}" must be explicitly present as string or null`,
      );
    }
  }
  if (!hasOwn(item, "seven_gates"))
    failMalformed(method, 'output missing explicit "seven_gates" key');
  if (item.seven_gates !== null) {
    if (!isPlainObject(item.seven_gates))
      failMalformed(method, 'output "seven_gates" must be object or null');
    for (const [gateName, gate] of Object.entries(item.seven_gates)) {
      if (!isPlainObject(gate))
        failMalformed(method, `seven_gates.${gateName} must be an object`);
      if (
        hasOwn(gate, "passed") &&
        gate.passed !== undefined &&
        typeof gate.passed !== "boolean"
      ) {
        failMalformed(method, `seven_gates.${gateName}.passed must be boolean`);
      }
      if (
        hasOwn(gate, "status") &&
        gate.status !== undefined &&
        typeof gate.status !== "string"
      ) {
        failMalformed(method, `seven_gates.${gateName}.status must be string`);
      }
    }
  }
}

function validateReviewStatePayload(res) {
  const method = "getReviewState";
  if (!isPlainObject(res))
    failMalformed(method, "expected review state object");
  if (!isNonEmptyString(res.job_id))
    failMalformed(method, "missing non-empty job_id");
  if (
    hasOwn(res, "version") &&
    res.version !== undefined &&
    !isFiniteNumber(res.version)
  ) {
    failMalformed(method, "version must be finite number");
  }
  if (
    hasOwn(res, "updated_at") &&
    res.updated_at !== undefined &&
    res.updated_at !== null &&
    typeof res.updated_at !== "string"
  ) {
    failMalformed(method, "updated_at must be string or null");
  }
  if (!isPlainObject(res.candidates))
    failMalformed(method, "candidates must be a plain object dictionary");

  for (const [cid, c] of Object.entries(res.candidates)) {
    if (!isPlainObject(c))
      failMalformed(method, `candidates["${cid}"] must be a plain object`);
    if (hasOwn(c, "status") && c.status !== undefined && c.status !== null) {
      if (
        typeof c.status !== "string" ||
        !VALID_REVIEW_STATUSES.has(c.status)
      ) {
        failMalformed(method, `candidates["${cid}"].status invalid`);
      }
    }
    if (
      hasOwn(c, "trim_start_sec") &&
      c.trim_start_sec !== undefined &&
      c.trim_start_sec !== null
    ) {
      if (!isFiniteNumber(c.trim_start_sec) || c.trim_start_sec < 0) {
        failMalformed(
          method,
          `candidates["${cid}"].trim_start_sec must be finite number >= 0`,
        );
      }
    }
    if (
      hasOwn(c, "trim_end_sec") &&
      c.trim_end_sec !== undefined &&
      c.trim_end_sec !== null
    ) {
      const effectiveStart = isFiniteNumber(c.trim_start_sec)
        ? c.trim_start_sec
        : 0;
      if (!isFiniteNumber(c.trim_end_sec) || c.trim_end_sec <= effectiveStart) {
        failMalformed(
          method,
          `candidates["${cid}"].trim_end_sec must be > start`,
        );
      }
    }
    if (
      hasOwn(c, "crop_offset_x") &&
      c.crop_offset_x !== undefined &&
      c.crop_offset_x !== null
    ) {
      if (
        !isFiniteNumber(c.crop_offset_x) ||
        c.crop_offset_x < 0 ||
        c.crop_offset_x > 1.0
      ) {
        failMalformed(
          method,
          `candidates["${cid}"].crop_offset_x must be in [0, 1]`,
        );
      }
    }
    if (
      hasOwn(c, "notes") &&
      c.notes !== undefined &&
      c.notes !== null &&
      typeof c.notes !== "string"
    ) {
      failMalformed(
        method,
        `candidates["${cid}"].notes must be string or null`,
      );
    }
    if (hasOwn(c, "subtitle_cards") && c.subtitle_cards !== undefined) {
      if (!Array.isArray(c.subtitle_cards)) {
        failMalformed(
          method,
          `candidates["${cid}"].subtitle_cards must be an array`,
        );
      }
      for (let i = 0; i < c.subtitle_cards.length; i++) {
        if (!isPlainObject(c.subtitle_cards[i])) {
          failMalformed(
            method,
            `candidates["${cid}"].subtitle_cards[${i}] must be a plain object`,
          );
        }
      }
    }
  }
}

function validateHandoffPayload(res) {
  const method = "getRendererHandoff";
  if (res === null) return;
  if (!isPlainObject(res))
    failMalformed(method, "expected handoff object or null");
  if (!isNonEmptyString(res.job_id))
    failMalformed(method, "missing non-empty job_id");
  if (
    !Array.isArray(res.approved_candidates) ||
    res.approved_candidates.length === 0
  ) {
    failMalformed(method, "approved_candidates must be a non-empty array");
  }

  for (let i = 0; i < res.approved_candidates.length; i++) {
    const cand = res.approved_candidates[i];
    if (!isPlainObject(cand))
      failMalformed(method, `approved_candidates[${i}] must be an object`);
    if (!isNonEmptyString(cand.candidate_id))
      failMalformed(method, `approved_candidates[${i}] missing candidate_id`);
    if (!isFiniteNumber(cand.trim_start_sec) || cand.trim_start_sec < 0) {
      failMalformed(method, `approved_candidates[${i}] invalid trim_start_sec`);
    }
    if (
      !isFiniteNumber(cand.trim_end_sec) ||
      cand.trim_end_sec <= cand.trim_start_sec
    ) {
      failMalformed(method, `approved_candidates[${i}] invalid trim_end_sec`);
    }
    if (
      hasOwn(cand, "crop_9_16") &&
      cand.crop_9_16 !== undefined &&
      cand.crop_9_16 !== null
    ) {
      const crop = cand.crop_9_16;
      if (!isPlainObject(crop))
        failMalformed(
          method,
          `approved_candidates[${i}].crop_9_16 must be object or null`,
        );
      if (
        crop.x_offset_pct != null &&
        (!isFiniteNumber(crop.x_offset_pct) ||
          crop.x_offset_pct < 0 ||
          crop.x_offset_pct > 1.0)
      ) {
        failMalformed(
          method,
          `approved_candidates[${i}].crop_9_16.x_offset_pct must be in [0, 1]`,
        );
      }
      if (crop.top_band_px != null && crop.top_band_px !== BRAND_BANDS.top) {
        failMalformed(
          method,
          `approved_candidates[${i}].crop_9_16.top_band_px must be ${BRAND_BANDS.top}`,
        );
      }
      if (
        crop.center_band_px != null &&
        crop.center_band_px !== BRAND_BANDS.center
      ) {
        failMalformed(
          method,
          `approved_candidates[${i}].crop_9_16.center_band_px must be ${BRAND_BANDS.center}`,
        );
      }
      if (
        crop.bottom_band_px != null &&
        crop.bottom_band_px !== BRAND_BANDS.bottom
      ) {
        failMalformed(
          method,
          `approved_candidates[${i}].crop_9_16.bottom_band_px must be ${BRAND_BANDS.bottom}`,
        );
      }
    }
    if (hasOwn(cand, "subtitle_cards") && cand.subtitle_cards !== undefined) {
      if (!Array.isArray(cand.subtitle_cards)) {
        failMalformed(
          method,
          `approved_candidates[${i}].subtitle_cards must be an array`,
        );
      }
      for (let j = 0; j < cand.subtitle_cards.length; j++) {
        const sc = cand.subtitle_cards[j];
        if (!isPlainObject(sc))
          failMalformed(method, `subtitle_cards[${j}] must be an object`);
        if (!isNonEmptyString(sc.id))
          failMalformed(method, `subtitle_cards[${j}] missing id`);
        if (!isNonEmptyString(sc.text))
          failMalformed(method, `subtitle_cards[${j}] missing text`);
        if (!Number.isInteger(sc.startFrame) || sc.startFrame < 0) {
          failMalformed(method, `subtitle_cards[${j}] invalid startFrame`);
        }
        if (!Number.isInteger(sc.endFrame) || sc.endFrame <= sc.startFrame) {
          failMalformed(method, `subtitle_cards[${j}] invalid endFrame`);
        }
        if (
          sc.source != null &&
          (typeof sc.source !== "string" ||
            !VALID_SUBTITLE_SOURCES.has(sc.source))
        ) {
          failMalformed(method, `subtitle_cards[${j}] invalid source`);
        }
        if (sc.words != null && !Array.isArray(sc.words)) {
          failMalformed(method, `subtitle_cards[${j}].words must be an array`);
        }
      }
    }
  }
}

function defaultGetBridge() {
  return typeof window !== "undefined" ? window.electronAPI : undefined;
}

function createElectronClient(options = {}) {
  const getBridge =
    typeof options.getBridge === "function"
      ? options.getBridge
      : defaultGetBridge;
  const onContractViolation =
    typeof options.onContractViolation === "function"
      ? options.onContractViolation
      : null;

  function resolveMethod(method, { allowMissing }) {
    let bridge;
    try {
      bridge = getBridge();
    } catch (err) {
      throw wrapIpcError(method, err);
    }
    if (!bridge || typeof bridge !== "object") {
      if (allowMissing) return null;
      throw new ElectronIpcError(
        ERROR_CODES.BRIDGE_UNAVAILABLE,
        method,
        `Electron IPC bridge is unavailable for ${method}`,
      );
    }
    const fn = bridge[method];
    if (typeof fn !== "function") {
      if (allowMissing) return null;
      throw new ElectronIpcError(
        ERROR_CODES.METHOD_UNAVAILABLE,
        method,
        `Electron IPC method "${method}" is unavailable`,
      );
    }
    return (...args) => fn.apply(bridge, args);
  }

  function isBridgeAvailable() {
    try {
      const bridge = getBridge();
      return Boolean(bridge && typeof bridge === "object");
    } catch (_err) {
      return false;
    }
  }

  async function invokeValidated(
    method,
    args,
    { allowMissing = false, fallback = undefined, validate },
  ) {
    const fn = resolveMethod(method, { allowMissing });
    if (!fn) {
      return typeof fallback === "function" ? fallback() : fallback;
    }
    let result;
    try {
      result = await fn(...args);
    } catch (err) {
      throw wrapIpcError(method, err);
    }
    return validate(result);
  }

  function safeReportViolation(violation, handle) {
    try {
      if (onContractViolation) {
        onContractViolation(violation);
      } else {
        console.error(violation);
      }
    } catch (reportErr) {
      handle.reportingError = reportErr;
      try {
        console.error(
          "[electronClient] Contract violation reporter threw:",
          reportErr,
        );
      } catch (_sinkErr) {
        // Fallback console sink failure must never break cleanup.
      }
    }
  }

  function subscribe(method, cb) {
    if (typeof cb !== "function") {
      throw new ElectronIpcError(
        ERROR_CODES.INVALID_ARGUMENT,
        method,
        `${method} requires a callback function`,
      );
    }

    const fn = resolveMethod(method, { allowMissing: true });
    if (!fn) {
      const noop = () => {};
      noop.hasUnsubscribeHandle = false;
      noop.physicalRemovalSucceeded = false;
      noop.contractViolation = null;
      noop.reportingError = null;
      return noop;
    }

    let active = true;
    const listener = (...args) => {
      if (active) cb(...args);
    };

    let rawUnsub;
    try {
      rawUnsub = fn(listener);
    } catch (err) {
      active = false;
      throw wrapIpcError(method, err);
    }

    const unsubscribe = () => {
      active = false;
      const unsubFn = rawUnsub;
      rawUnsub = null;
      if (typeof unsubFn === "function") {
        try {
          unsubFn();
          unsubscribe.physicalRemovalSucceeded = true;
        } catch (err) {
          unsubscribe.physicalRemovalSucceeded = false;
          const violation = wrapIpcError(method, err);
          unsubscribe.contractViolation = violation;
          safeReportViolation(violation, unsubscribe);
        }
      }
    };

    unsubscribe.physicalRemovalSucceeded = false;
    unsubscribe.contractViolation = null;
    unsubscribe.reportingError = null;

    if (typeof rawUnsub === "function") {
      unsubscribe.hasUnsubscribeHandle = true;
    } else {
      rawUnsub = null;
      unsubscribe.hasUnsubscribeHandle = false;
      const violation = new ElectronIpcError(
        ERROR_CODES.MALFORMED_RESPONSE,
        method,
        `Subscription "${method}" returned a non-function unsubscribe handle`,
      );
      unsubscribe.contractViolation = violation;
      safeReportViolation(violation, unsubscribe);
    }

    return unsubscribe;
  }

  function validateDriveStatus(method, res) {
    if (
      !isPlainObject(res) ||
      typeof res.enabled !== "boolean" ||
      typeof res.driveScopeGranted !== "boolean" ||
      typeof res.authenticated !== "boolean"
    )
      failMalformed(method, "expected Drive status object");
    return res;
  }

  function validateStorageSettings(method, res) {
    if (
      !isPlainObject(res) ||
      !isNonEmptyString(res.rendersDir) ||
      typeof res.mediaAutoClean !== "boolean"
    )
      failMalformed(method, "expected storage settings object");
    return res;
  }

  function validateNullableArtifact(method) {
    return (res) => {
      if (res === null) return null;
      if (!isPlainObject(res))
        failMalformed(method, "expected plain object or null");
      return res;
    };
  }

  return {
    ERROR_CODES,
    ElectronIpcError,
    wrapIpcError,
    isBridgeAvailable,

    openFileDialog: () =>
      invokeValidated("openFileDialog", [], {
        validate: (res) => {
          if (res === null) return null;
          if (
            !isPlainObject(res) ||
            !isNonEmptyString(res.filePath) ||
            !isNonEmptyString(res.fileName) ||
            !isFiniteNumber(res.fileSize) ||
            res.fileSize < 0
          ) {
            failMalformed(
              "openFileDialog",
              "expected null or { filePath, fileName, fileSize }",
            );
          }
          return res;
        },
      }),

    probeVideo: (filePath) =>
      invokeValidated("probeVideo", [filePath], {
        validate: (res) => {
          validateProbedMeta(res, {
            requireAllKeys: true,
            method: "probeVideo",
          });
          return res;
        },
      }),

    importVod: (filePath, mode) =>
      invokeValidated("importVod", [filePath, mode], {
        validate: (res) => {
          if (!isPlainObject(res) || typeof res.duplicate !== "boolean") {
            failMalformed("importVod", "expected { duplicate: boolean, vod }");
          }
          validateVodRecord(res.vod, {
            requireHasThumbnail: false,
            requireFullMeta: !res.duplicate,
            method: "importVod",
          });
          return res;
        },
      }),

    relinkVod: (vodId) =>
      invokeValidated("relinkVod", [vodId], {
        validate: (res) => {
          if (!isPlainObject(res) || typeof res.ok !== "boolean")
            failMalformed("relinkVod", "expected { ok: boolean }");
          if (res.ok && res.vod) {
            validateVodRecord(res.vod, {
              requireHasThumbnail: false,
              requireFullMeta: false,
              method: "relinkVod",
            });
          }
          return res;
        },
      }),

    listVods: () =>
      invokeValidated("listVods", [], {
        allowMissing: true,
        fallback: () => [],
        validate: (res) => {
          if (!Array.isArray(res)) failMalformed("listVods", "expected array");
          for (const item of res) {
            validateVodRecord(item, {
              requireHasThumbnail: true,
              requireFullMeta: false,
              method: "listVods",
            });
          }
          return res;
        },
      }),

    deleteVodRecord: (id) =>
      invokeValidated("deleteVodRecord", [id], {
        validate: (res) => {
          if (!isPlainObject(res) || res.ok !== true)
            failMalformed("deleteVodRecord", "expected { ok: true }");
          return res;
        },
      }),

    getThumbnailData: (vodId) =>
      invokeValidated("getThumbnailData", [vodId], {
        allowMissing: true,
        fallback: null,
        validate: (res) => {
          if (res === null) return null;
          if (typeof res !== "string" || !res.startsWith("data:image/")) {
            failMalformed(
              "getThumbnailData",
              "expected null or data:image/ URL string",
            );
          }
          return res;
        },
      }),

    getAppInfo: () =>
      invokeValidated("getAppInfo", [], {
        allowMissing: true,
        fallback: () => ({
          version: "dev",
          dataDir: "--",
          mediaDir: "--",
          ffprobeAvailable: false,
        }),
        validate: (res) => {
          if (
            !isPlainObject(res) ||
            typeof res.version !== "string" ||
            typeof res.dataDir !== "string" ||
            typeof res.mediaDir !== "string" ||
            typeof res.ffprobeAvailable !== "boolean"
          ) {
            failMalformed(
              "getAppInfo",
              "expected { version, dataDir, mediaDir, ffprobeAvailable }",
            );
          }
          return res;
        },
      }),

    startAnalysis: (params) =>
      invokeValidated("startAnalysis", [params], {
        validate: (res) => {
          if (
            !isPlainObject(res) ||
            !isNonEmptyString(res.jobId) ||
            !isNonEmptyString(res.jobDir)
          ) {
            failMalformed("startAnalysis", "expected { jobId, jobDir }");
          }
          return res;
        },
      }),

    cancelAnalysis: (jobId) =>
      invokeValidated("cancelAnalysis", [jobId], {
        validate: (res) => {
          if (
            !isPlainObject(res) ||
            typeof res.ok !== "boolean" ||
            !isNonEmptyString(res.jobId)
          ) {
            failMalformed("cancelAnalysis", "expected { ok: boolean, jobId }");
          }
          if (res.ok && !isNonEmptyString(res.status)) {
            failMalformed(
              "cancelAnalysis",
              "ok response requires non-empty status",
            );
          }
          if (!res.ok && !isNonEmptyString(res.error)) {
            failMalformed(
              "cancelAnalysis",
              "refusal response requires non-empty error",
            );
          }
          return res;
        },
      }),

    pauseAnalysis: (jobId) =>
      invokeValidated("pauseAnalysis", [jobId], {
        validate: (res) => {
          if (!isPlainObject(res) || res.ok !== true)
            failMalformed("pauseAnalysis", "expected { ok: true }");
          return res;
        },
      }),

    getActiveAnalysis: (params) =>
      invokeValidated("getActiveAnalysis", [params], {
        allowMissing: true,
        fallback: () => ({
          isAnalyzing: false,
          active: false,
          jobId: null,
          vodId: null,
        }),
        validate: (res) => {
          if (
            !isPlainObject(res) ||
            !hasOwn(res, "isAnalyzing") ||
            !hasOwn(res, "active") ||
            !hasOwn(res, "jobId") ||
            !hasOwn(res, "vodId")
          ) {
            failMalformed(
              "getActiveAnalysis",
              "expected { isAnalyzing, active, jobId, vodId }",
            );
          }
          if (
            typeof res.isAnalyzing !== "boolean" ||
            typeof res.active !== "boolean"
          ) {
            failMalformed(
              "getActiveAnalysis",
              "isAnalyzing and active must be booleans",
            );
          }
          if (res.isAnalyzing !== res.active) {
            failMalformed(
              "getActiveAnalysis",
              "isAnalyzing and active must match",
            );
          }
          if (res.jobId !== null && !isNonEmptyString(res.jobId)) {
            failMalformed(
              "getActiveAnalysis",
              "jobId must be non-empty string or null",
            );
          }
          if (res.vodId !== null && !isNonEmptyString(res.vodId)) {
            failMalformed(
              "getActiveAnalysis",
              "vodId must be non-empty string or null",
            );
          }
          if (res.active && !isNonEmptyString(res.jobId)) {
            failMalformed(
              "getActiveAnalysis",
              "active analysis requires non-empty jobId",
            );
          }
          return res;
        },
      }),

    getTriageLedger: (jobId) =>
      invokeValidated("getTriageLedger", [jobId], {
        allowMissing: true,
        fallback: null,
        validate: validateNullableArtifact("getTriageLedger"),
      }),

    getDetailedEvidence: (jobId) =>
      invokeValidated("getDetailedEvidence", [jobId], {
        allowMissing: true,
        fallback: null,
        validate: validateNullableArtifact("getDetailedEvidence"),
      }),

    getVisualEvidence: (jobId) =>
      invokeValidated("getVisualEvidence", [jobId], {
        allowMissing: true,
        fallback: null,
        validate: validateNullableArtifact("getVisualEvidence"),
      }),

    getCandidateHighlights: (jobId) =>
      invokeValidated("getCandidateHighlights", [jobId], {
        allowMissing: true,
        fallback: null,
        validate: validateNullableArtifact("getCandidateHighlights"),
      }),

    getAnalysisStatus: (jobId) =>
      invokeValidated("getAnalysisStatus", [jobId], {
        allowMissing: true,
        fallback: null,
        validate: (res) => {
          if (res === null) return null;
          if (
            !isPlainObject(res) ||
            !isNonEmptyString(res.job_id) ||
            !isNonEmptyString(res.vod_id) ||
            !isNonEmptyString(res.status)
          ) {
            failMalformed(
              "getAnalysisStatus",
              "expected null or checkpoint with job_id, vod_id, status",
            );
          }
          if (
            hasOwn(res, "completed_chunk_indices") &&
            res.completed_chunk_indices !== undefined
          ) {
            if (
              !Array.isArray(res.completed_chunk_indices) ||
              !res.completed_chunk_indices.every(
                (idx) => Number.isInteger(idx) && idx >= 0,
              )
            ) {
              failMalformed(
                "getAnalysisStatus",
                "completed_chunk_indices must be array of non-negative integers",
              );
            }
          }
          return res;
        },
      }),

    getReviewState: (jobId) =>
      invokeValidated("getReviewState", [jobId], {
        allowMissing: true,
        fallback: () => ({
          version: 1,
          job_id: jobId,
          updated_at: null,
          candidates: {},
        }),
        validate: (res) => {
          validateReviewStatePayload(res);
          return res;
        },
      }),

    saveReviewState: (jobId, reviewState) =>
      invokeValidated("saveReviewState", [jobId, reviewState], {
        validate: (res) => {
          if (
            !isPlainObject(res) ||
            res.ok !== true ||
            !isNonEmptyString(res.savedAt)
          ) {
            failMalformed("saveReviewState", "expected { ok: true, savedAt }");
          }
          return res;
        },
      }),

    exportRendererHandoff: (jobId, handoffData) =>
      invokeValidated("exportRendererHandoff", [jobId, handoffData], {
        validate: (res) => {
          if (
            !isPlainObject(res) ||
            res.ok !== true ||
            !isNonEmptyString(res.handoffPath) ||
            !isNonEmptyString(res.exportedAt) ||
            !isFiniteNumber(res.candidateCount) ||
            res.candidateCount < 0
          ) {
            failMalformed(
              "exportRendererHandoff",
              "expected { ok: true, handoffPath, exportedAt, candidateCount }",
            );
          }
          return res;
        },
      }),

    getRendererHandoff: (jobId) =>
      invokeValidated("getRendererHandoff", [jobId], {
        allowMissing: true,
        fallback: null,
        validate: (res) => {
          validateHandoffPayload(res);
          return res;
        },
      }),

    getVideoUrl: (vodId) => {
      if (!isNonEmptyString(vodId)) {
        throw new ElectronIpcError(
          ERROR_CODES.INVALID_ARGUMENT,
          "getVideoUrl",
          "getVideoUrl requires a non-empty vodId",
        );
      }
      const fn = resolveMethod("getVideoUrl", { allowMissing: true });
      const url = fn
        ? (() => {
            try {
              return fn(vodId);
            } catch (err) {
              throw wrapIpcError("getVideoUrl", err);
            }
          })()
        : `vod-media://vod/${encodeURIComponent(vodId)}`;
      if (typeof url !== "string" || !url.startsWith("vod-media://vod/")) {
        failMalformed("getVideoUrl", "expected vod-media://vod/ URL string");
      }
      return url;
    },

    selectBgmFile: () =>
      invokeValidated("selectBgmFile", [], {
        validate: (res) => {
          if (!isPlainObject(res) || typeof res.canceled !== "boolean") {
            failMalformed("selectBgmFile", "expected { canceled: boolean }");
          }
          if (res.canceled) return res;
          if (
            !isNonEmptyString(res.filePath) ||
            !isNonEmptyString(res.filename) ||
            !isFiniteNumber(res.durationSec) ||
            res.durationSec <= 0 ||
            (res.codec !== null && typeof res.codec !== "string") ||
            (res.sampleRate !== null && !isFiniteNumber(res.sampleRate))
          ) {
            failMalformed(
              "selectBgmFile",
              "invalid selected BGM audio metadata",
            );
          }
          return res;
        },
      }),

    startRender: (params) =>
      invokeValidated("startRender", [params], {
        validate: (res) => {
          if (
            !isPlainObject(res) ||
            res.ok !== true ||
            !isNonEmptyString(res.jobId) ||
            !isNonEmptyString(res.outDir) ||
            !isNonEmptyString(res.engine) ||
            !isNonEmptyString(res.encoder)
          ) {
            failMalformed(
              "startRender",
              "expected { ok: true, jobId, outDir, engine, encoder }",
            );
          }
          return res;
        },
      }),

    cancelRender: (jobId) =>
      invokeValidated("cancelRender", [jobId], {
        validate: (res) => {
          if (!isPlainObject(res) || res.ok !== true)
            failMalformed("cancelRender", "expected { ok: true }");
          return res;
        },
      }),

    getRenderOutputs: (jobId) =>
      invokeValidated("getRenderOutputs", [jobId], {
        allowMissing: true,
        fallback: () => [],
        validate: (res) => {
          if (!Array.isArray(res))
            failMalformed("getRenderOutputs", "expected array");
          for (const item of res) {
            validateRenderOutputItem(item);
          }
          return res;
        },
      }),

    revealRenderOutput: (params) =>
      invokeValidated("revealRenderOutput", [params], {
        validate: (res) => {
          if (
            !isPlainObject(res) ||
            res.ok !== true ||
            !isNonEmptyString(res.targetPath)
          ) {
            failMalformed(
              "revealRenderOutput",
              "expected { ok: true, targetPath }",
            );
          }
          return res;
        },
      }),

    saveRenderCopy: (params) =>
      invokeValidated("saveRenderCopy", [params], {
        validate: (res) => {
          if (!isPlainObject(res) || typeof res.ok !== "boolean") {
            failMalformed("saveRenderCopy", "expected { ok: boolean }");
          }
          if (res.ok === false) {
            if (res.canceled !== true)
              failMalformed(
                "saveRenderCopy",
                "failed saveRenderCopy without error must have canceled: true",
              );
            return res;
          }
          if (
            !isNonEmptyString(res.destinationPath) ||
            !isNonEmptyString(res.filename) ||
            res.qa_passed !== true
          ) {
            failMalformed(
              "saveRenderCopy",
              "approved saveRenderCopy requires destinationPath, filename, qa_passed: true",
            );
          }
          return res;
        },
      }),

    onRenderEvent: (cb) => subscribe("onRenderEvent", cb),
    onAnalysisEvent: (cb) => subscribe("onAnalysisEvent", cb),
    onMenuImportVod: (cb) => subscribe("onMenuImportVod", cb),

    getColabDriveStatus: () =>
      invokeValidated("getColabDriveStatus", [], {
        allowMissing: true,
        fallback: () => ({
          enabled: false,
          folderId: null,
          folderName: "SIDE AI Editor Colab backups",
          archiveFolderId: null,
          archiveFolderName: "SIDE-AI-EDITOR-archive",
          autoArchive: false,
          autoPrune: false,
          clientConfigured: false,
          authenticated: false,
          driveScopeGranted: false,
          backupFolderReady: false,
          archiveFolderReady: false,
          ready: false,
          issues: [],
        }),
        validate: (res) => validateDriveStatus("getColabDriveStatus", res),
      }),

    setColabDriveBackupEnabled: (enabled) =>
      invokeValidated("setColabDriveBackupEnabled", [enabled], {
        validate: (res) => validateDriveStatus("setColabDriveBackupEnabled", res),
      }),

    setColabDriveArchiveSettings: (settings) =>
      invokeValidated("setColabDriveArchiveSettings", [settings], {
        validate: (res) =>
          validateDriveStatus("setColabDriveArchiveSettings", res),
      }),

    setupColabDrive: () =>
      invokeValidated("setupColabDrive", [], {
        validate: (res) => validateDriveStatus("setupColabDrive", res),
      }),

    setupColabDriveFolder: () =>
      invokeValidated("setupColabDriveFolder", [], {
        validate: (res) => validateDriveStatus("setupColabDriveFolder", res),
      }),

    getColabArchiveStatus: (jobId) =>
      invokeValidated("getColabArchiveStatus", [jobId], {
        validate: (res) => {
          if (!isPlainObject(res) || !isPlainObject(res.drive))
            failMalformed("getColabArchiveStatus", "expected { drive, job }");
          validateDriveStatus("getColabArchiveStatus", res.drive);
          return res;
        },
      }),

    archiveColabJob: (jobId, prune) =>
      invokeValidated("archiveColabJob", [jobId, prune], {
        validate: (res) => {
          if (!isPlainObject(res) || typeof res.ok !== "boolean")
            failMalformed("archiveColabJob", "expected archive result object");
          return res;
        },
      }),

    pruneArchivedColabJob: (jobId) =>
      invokeValidated("pruneArchivedColabJob", [jobId], {
        validate: (res) => {
          if (!isPlainObject(res) || typeof res.ok !== "boolean")
            failMalformed("pruneArchivedColabJob", "expected prune result object");
          return res;
        },
      }),

    getStorageOverview: () =>
      invokeValidated("getStorageOverview", [], {
        validate: (res) => {
          if (
            !isPlainObject(res) ||
            !Array.isArray(res.categories) ||
            !Array.isArray(res.jobs) ||
            !isPlainObject(res.settings)
          )
            failMalformed("getStorageOverview", "expected storage overview object");
          validateStorageSettings("getStorageOverview", res.settings);
          return res;
        },
      }),

    restoreArchivedJob: (jobId) =>
      invokeValidated("restoreArchivedJob", [jobId], {
        validate: (res) => {
          if (!isPlainObject(res) || typeof res.ok !== "boolean")
            failMalformed("restoreArchivedJob", "expected restore result object");
          return res;
        },
      }),

    bulkPruneVerifiedRenders: () =>
      invokeValidated("bulkPruneVerifiedRenders", [], {
        validate: (res) => {
          if (!isPlainObject(res) || typeof res.ok !== "boolean")
            failMalformed("bulkPruneVerifiedRenders", "expected bulk prune result object");
          return res;
        },
      }),

    openJobInDrive: (jobId) =>
      invokeValidated("openJobInDrive", [jobId], {
        validate: (res) => {
          if (!isPlainObject(res) || res.ok !== true)
            failMalformed("openJobInDrive", "expected { ok: true }");
          return res;
        },
      }),

    getStorageSettings: () =>
      invokeValidated("getStorageSettings", [], {
        validate: (res) => validateStorageSettings("getStorageSettings", res),
      }),

    chooseRendersDir: () =>
      invokeValidated("chooseRendersDir", [], {
        validate: (res) => {
          if (!isPlainObject(res) || typeof res.canceled !== "boolean")
            failMalformed("chooseRendersDir", "expected { canceled, settings }");
          validateStorageSettings("chooseRendersDir", res.settings);
          return res;
        },
      }),

    setRendersDir: (path) =>
      invokeValidated("setRendersDir", [path], {
        validate: (res) => {
          if (!isPlainObject(res) || typeof res.canceled !== "boolean")
            failMalformed("setRendersDir", "expected { canceled, settings }");
          validateStorageSettings("setRendersDir", res.settings);
          return res;
        },
      }),

    setMediaAutoClean: (enabled) =>
      invokeValidated("setMediaAutoClean", [enabled], {
        validate: (res) => validateStorageSettings("setMediaAutoClean", res),
      }),

    onDriveArchiveEvent: (cb) => subscribe("onDriveArchiveEvent", cb),

    getColabAuthStatus: () =>
      invokeValidated("getColabAuthStatus", [], {
        allowMissing: true,
        fallback: () => ({
          configured: false,
          authenticated: false,
          safeStorageAvailable: false,
        }),
        validate: (res) => {
          if (!isPlainObject(res))
            failMalformed("getColabAuthStatus", "expected auth status object");
          return res;
        },
      }),

    saveColabOAuthConfig: (params) =>
      invokeValidated("saveColabOAuthConfig", [params], {
        validate: (res) => {
          if (!isPlainObject(res))
            failMalformed("saveColabOAuthConfig", "expected auth status object");
          return res;
        },
      }),

    startColabOAuth: () =>
      invokeValidated("startColabOAuth", [], {
        validate: (res) => {
          if (!isPlainObject(res))
            failMalformed("startColabOAuth", "expected auth status object");
          return res;
        },
      }),

    getColabManualAuthUrl: () =>
      invokeValidated("getColabManualAuthUrl", [], {
        validate: (res) => {
          if (!isPlainObject(res) || !isNonEmptyString(res.authUrl))
            failMalformed("getColabManualAuthUrl", "expected { authUrl }");
          return res;
        },
      }),

    completeColabOAuthCode: (code) =>
      invokeValidated("completeColabOAuthCode", [code], {
        validate: (res) => {
          if (!isPlainObject(res))
            failMalformed("completeColabOAuthCode", "expected auth status object");
          return res;
        },
      }),

    logoutColab: () =>
      invokeValidated("logoutColab", [], {
        validate: (res) => {
          if (!isPlainObject(res))
            failMalformed("logoutColab", "expected auth status object");
          return res;
        },
      }),

    startColabAnalysis: (params) =>
      invokeValidated("startColabAnalysis", [params], {
        validate: (res) => {
          if (!isPlainObject(res) || res.ok !== true || !isNonEmptyString(res.jobId))
            failMalformed("startColabAnalysis", "expected { ok: true, jobId }");
          return res;
        },
      }),

    cancelColabAnalysis: (jobId) =>
      invokeValidated("cancelColabAnalysis", [jobId], {
        validate: (res) => {
          if (!isPlainObject(res) || typeof res.ok !== "boolean")
            failMalformed("cancelColabAnalysis", "expected { ok: boolean }");
          return res;
        },
      }),

    getActiveColabJob: (params) =>
      invokeValidated("getActiveColabJob", [params], {
        allowMissing: true,
        fallback: () => ({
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
        }),
        validate: (res) => {
          if (
            !isPlainObject(res) ||
            typeof res.active !== "boolean" ||
            (res.jobId !== null && !isNonEmptyString(res.jobId)) ||
            (res.vodId !== null && !isNonEmptyString(res.vodId)) ||
            (res.backend !== null && !isNonEmptyString(res.backend)) ||
            (res.status !== null &&
              res.status !== undefined &&
              typeof res.status !== "string") ||
            (res.health !== null &&
              res.health !== undefined &&
              typeof res.health !== "string")
          )
            failMalformed(
              "getActiveColabJob",
              "expected { active, jobId, vodId, backend, status, health }",
            );
          if (res.active && !isNonEmptyString(res.jobId)) {
            failMalformed(
              "getActiveColabJob",
              "active Colab job requires non-empty jobId",
            );
          }
          return res;
        },
      }),

    // Phase 2 durability: reconciled state, re-attach, orphaned-runtime
    // stop (ask-first), and the startup reconciliation snapshot.
    reconcileColabJob: (jobId) =>
      invokeValidated("reconcileColabJob", [jobId], {
        validate: (res) => {
          if (
            !isPlainObject(res) ||
            !isNonEmptyString(res.jobId) ||
            !isNonEmptyString(res.status) ||
            !isNonEmptyString(res.health)
          )
            failMalformed(
              "reconcileColabJob",
              "expected reconciled job { jobId, status, health }",
            );
          return res;
        },
      }),

    reattachColabJob: (jobId) =>
      invokeValidated("reattachColabJob", [jobId], {
        validate: (res) => {
          if (
            !isPlainObject(res) ||
            typeof res.ok !== "boolean" ||
            !isNonEmptyString(res.jobId)
          )
            failMalformed("reattachColabJob", "expected { ok, jobId }");
          return res;
        },
      }),

    stopOrphanedRuntime: (jobId, confirm) =>
      invokeValidated("stopOrphanedRuntime", [jobId, confirm], {
        validate: (res) => {
          if (
            !isPlainObject(res) ||
            typeof res.ok !== "boolean" ||
            !isNonEmptyString(res.jobId)
          )
            failMalformed("stopOrphanedRuntime", "expected { ok, jobId }");
          return res;
        },
      }),

    getStartupReconciliation: () =>
      invokeValidated("getStartupReconciliation", [], {
        allowMissing: true,
        fallback: () => ({ ranAt: new Date().toISOString(), jobs: [] }),
        validate: (res) => {
          if (!isPlainObject(res) || !Array.isArray(res.jobs))
            failMalformed(
              "getStartupReconciliation",
              "expected { ranAt, jobs }",
            );
          return res;
        },
      }),

    getLastColabProgress: (jobId) =>
      invokeValidated("getLastColabProgress", [jobId], {
        allowMissing: true,
        fallback: () => ({ progress: null }),
        validate: (res) => {
          if (!isPlainObject(res) || !hasOwn(res, "progress"))
            failMalformed("getLastColabProgress", "expected { progress }");
          if (res.progress !== null) {
            if (
              !isPlainObject(res.progress) ||
              (res.progress.stage !== null &&
                typeof res.progress.stage !== "string") ||
              (res.progress.percent !== null &&
                typeof res.progress.percent !== "number") ||
              (res.progress.message !== null &&
                typeof res.progress.message !== "string")
            ) {
              failMalformed(
                "getLastColabProgress",
                "progress must be null or { stage, percent, message }",
              );
            }
          }
          return res;
        },
      }),

    cleanupColabRuntime: () =>
      invokeValidated("cleanupColabRuntime", [], {
        validate: (res) => {
          if (!isPlainObject(res) || res.ok !== true)
            failMalformed("cleanupColabRuntime", "expected { ok: true }");
          return res;
        },
      }),

    getColabBackend: () =>
      invokeValidated("getColabBackend", [], {
        allowMissing: true,
        fallback: () => ({ backend: "mcp" }),
        validate: (res) => {
          if (!isPlainObject(res) || !isNonEmptyString(res.backend))
            failMalformed("getColabBackend", "expected { backend }");
          return res;
        },
      }),

    setColabBackend: (backend) =>
      invokeValidated("setColabBackend", [backend], {
        validate: (res) => {
          if (!isPlainObject(res) || !isNonEmptyString(res.backend))
            failMalformed("setColabBackend", "expected { backend }");
          return res;
        },
      }),

    getColabVlmModel: () =>
      invokeValidated("getColabVlmModel", [], {
        allowMissing: true,
        fallback: () => ({ vlmModel: "qwen3-vl-8b-bnb-4bit" }),
        validate: (res) => {
          if (!isPlainObject(res) || !isNonEmptyString(res.vlmModel))
            failMalformed("getColabVlmModel", "expected { vlmModel }");
          return res;
        },
      }),

    setColabVlmModel: (vlmModel) =>
      invokeValidated("setColabVlmModel", [vlmModel], {
        validate: (res) => {
          if (!isPlainObject(res) || !isNonEmptyString(res.vlmModel))
            failMalformed("setColabVlmModel", "expected { vlmModel }");
          return res;
        },
      }),

    getColabWhisperModel: () =>
      invokeValidated("getColabWhisperModel", [], {
        allowMissing: true,
        fallback: () => ({ whisperModel: "large-v3" }),
        validate: (res) => {
          if (!isPlainObject(res) || !isNonEmptyString(res.whisperModel))
            failMalformed("getColabWhisperModel", "expected { whisperModel }");
          return res;
        },
      }),

    setColabWhisperModel: (whisperModel) =>
      invokeValidated("setColabWhisperModel", [whisperModel], {
        validate: (res) => {
          if (!isPlainObject(res) || !isNonEmptyString(res.whisperModel))
            failMalformed("setColabWhisperModel", "expected { whisperModel }");
          return res;
        },
      }),

    getColabCliStatus: () =>
      invokeValidated("getColabCliStatus", [], {
        allowMissing: true,
        fallback: () => ({ wslAvailable: false, installed: false, version: null }),
        validate: (res) => {
          if (!isPlainObject(res))
            failMalformed("getColabCliStatus", "expected CLI status object");
          return res;
        },
      }),

    logoutColabCli: () =>
      invokeValidated("logoutColabCli", [], {
        validate: (res) => {
          if (!isPlainObject(res) || typeof res.ok !== "boolean")
            failMalformed("logoutColabCli", "expected { ok: boolean }");
          // m20: a logout blocked by a running job returns
          // { ok: false, blocked: true, ... } instead of { ok: true }.
          if (res.ok !== true && res.blocked !== true)
            failMalformed(
              "logoutColabCli",
              "expected { ok: true } or a blocked logout",
            );
          return res;
        },
      }),
  };
}

const defaultClient = createElectronClient();

module.exports = {
  ...defaultClient,
  createElectronClient,
};
