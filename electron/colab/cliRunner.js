"use strict";

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { spawn: spawnDefault } = require("child_process");
const {
  ColabMcpError,
  plainColabErrorMessage,
  redactSensitiveText,
} = require("./mcpClient");
const {
  resolveSliceDurationSec,
  resolveNotebookCommit,
  writeColabCheckpoint,
  runPythonWorker,
  createHeartbeatTracker,
  assertFreeSpace,
} = require("./colabRunner");
const {
  sanitizeSessionName,
  classifyCliError,
  RUNNER_UPLOAD_CONCURRENCY,
  normalizeUploadConcurrency,
} = require("./cliClient");
const { updateSessionRecord, readSessionRecord } = require("./sessionRecord");
const { buildAlreadyRunningError } = require("./analysisOwner");
const { provisionDriveToken, DRIVE_TOKEN_REMOTE_PATH } = require("./driveProvision");
const { downloadDriveFile } = require("./driveApi");
const { resolveVlmModel } = require("./vlmModel");
const { resolveWhisperModel } = require("./whisperModel");

// Source-file identity for local recovery matching. Re-importing the
// same file mints a new vodId (live job mxj5f6s3), so recovery keyed
// only to vodId never matches the natural user action. The checkpoint
// records size + mtime of the source file; recovery matches by vodId
// OR by normalized path, and when identity was recorded the current
// file must still carry it, so a different video overwritten onto the
// same path does not resurrect stale candidates.
function sourceFileIdentity(fsApi, vodPath) {
  try {
    const stat = fsApi.statSync(vodPath);
    if (!stat || !Number.isFinite(stat.size)) return {};
    const identity = { vod_file_size: stat.size };
    const mtimeMs = stat.mtimeMs !== undefined ? stat.mtimeMs : Date.parse(stat.mtime);
    if (Number.isFinite(mtimeMs)) identity.vod_file_mtime_ms = Math.round(mtimeMs);
    return identity;
  } catch {
    return {};
  }
}

function sameSourcePath(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || !a || !b) return false;
  const resolvedA = path.resolve(a);
  const resolvedB = path.resolve(b);
  return process.platform === "win32"
    ? resolvedA.toLowerCase() === resolvedB.toLowerCase()
    : resolvedA === resolvedB;
}

function buildCliErrorHint(code, err) {
  // fallbackHint mirrors the plain job message (CLI wording) except
  // for the sign-in link, which only exists on err.loginUrl and must
  // reach the UI as an action. reportJobOutcome suppresses the
  // mirrored hint in the renderer event to avoid a duplicated second
  // sentence; retryable is the field the UI branches on.
  if (code === "CLI_NOT_LOGGED_IN" && err && err.loginUrl) {
    return {
      retryable: true,
      fallbackHint: `Masuk di ${err.loginUrl} lalu jalankan ulang.`,
    };
  }
  const nonRetryableCodes = new Set([
    "ALREADY_RUNNING",
    "TOKEN_EXPIRED",
    "WSL_MISSING",
    "CLI_NOT_INSTALLED",
    "DISK_FULL",
    "PERMISSION_DENIED",
    "HTTP_403",
    "VOD_TOO_LONG",
  ]);
  return {
    retryable: !nonRetryableCodes.has(code),
    fallbackHint: plainColabErrorMessage(code, { backend: "cli-wsl" }),
  };
}

// ---------------------------------------------------------------------------
// Phase 1 durability: per-stage checkpoint manifest
// (<jobDir>/colab_checkpoints.json, atomic temp + replace writes).
//
// One entry per stage artifact: stage, artifact (runtime path),
// local_path, bytes, sha256, downloaded_at (ISO-8601 UTC), runtime_id
// (the launchRuntimeId the artifact came from, provenance only), and
// verified (bool). A stage counts as DONE for resume purposes when its
// entry exists and verified is true. runtime_id does NOT need to equal
// the current runtime id: artifacts are restored FROM the dead runtime,
// that is the point. Entries live per jobDir, so cross-job mixing is
// impossible by construction.
//
// Identity binding: whisper.json and qwen_raw.json carry no job_id, so
// the manifest (sha256 + runtime_id + the fact the file lives in this
// job's jobDir) is their identity binding. job_id matching applies only
// where the artifact carries job_id (candidates.json, .done).
// ---------------------------------------------------------------------------

const QWEN_PARSED_KEYS = [
  "kategori_utama",
  "skor",
  "layak_render",
  "ringkasan_visual",
  "hud_verbatim",
  "hud_events",
  "proper_noun_corrections",
];
// Optional parsed keys: Qwen-localized moment bounds and the validated
// attention beat (schema v2), plus pipeline-appended limitations.
// This list must mirror QWEN_OPTIONAL_KEYS in worker/colab_pipeline.py:
// the live job mxj2srbr completed analyzing, then final download threw
// the whole run away because attention_line/attention_start_detik were
// missing here. Legacy checkpoints without them stay valid; partial
// qwen_raw.json (complete=false, slices[]) verifies by the same parsed
// shape in the top-level mirror and every slices[] entry.
const QWEN_OPTIONAL_KEYS = [
  "momen_mulai_detik",
  "momen_selesai_detik",
  "attention_line",
  "attention_start_detik",
  "limitations",
];
const QWEN_HUD_EVENTS = [
  "HUD_KILL_FEED",
  "HUD_MONEY_TRANSFER",
  "HUD_POLICE_DISPATCH",
  "HUD_CHAT_LOG",
];
// Observed clip taxonomy; "seru" is the legacy category from
// pre-taxonomy checkpoints and stays accepted on restore.
const QWEN_CATEGORIES = [
  "lucu",
  "grup",
  "romantis",
  "konfrontasi",
  "aksi",
  "kejar_kejaran",
  "polisi",
  "seru",
  "netral",
];
const QWEN_SCORE_KEYS = [
  "lucu",
  "grup",
  "romantis",
  "konfrontasi",
  "aksi",
  "kejar_kejaran",
  "polisi",
  "seru",
];

const CHECKPOINT_ARTIFACTS = [
  { fileName: "whisper.json", stage: "transcribing" },
  { fileName: "qwen_raw.json", stage: "analyzing" },
  { fileName: "candidates.json", stage: "validating" },
  { fileName: ".done", stage: "done" },
  { fileName: "progress.json", stage: "done" },
];

function isFiniteNumber(value) {
  return typeof value === "number" && Number.isFinite(value);
}

// Pipeline progress is remote-worker output, so model timing fields are
// validated before they reach structured logs. Seconds become integer
// milliseconds to match the runner stage timing surface; unavailable
// measurements stay null instead of becoming invented zeroes.
function sanitizeModelTimingsForLog(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const secondsToMs = (seconds) =>
    isFiniteNumber(seconds) && seconds >= 0 ? Math.round(seconds * 1000) : null;
  const bytes = (count) =>
    Number.isSafeInteger(count) && count >= 0 ? count : null;
  const downloadStatus = (status) =>
    ["ok", "failed", "unavailable"].includes(status) ? status : null;
  // Qwen placement evidence (device map, dtype, attention backend).
  // Short identifier-shaped strings only; anything else is null, so a
  // hostile or broken worker cannot push free text into the log.
  const placementToken = (token) =>
    typeof token === "string" && /^[a-z][a-z0-9_.]{0,31}$/.test(token)
      ? token
      : null;
  const deviceList = (devices) =>
    Array.isArray(devices) &&
    devices.length > 0 &&
    devices.length <= 8 &&
    devices.every(
      (device) =>
        typeof device === "string" && /^[a-z]+(:[0-9]+)?$/.test(device),
    )
      ? [...devices]
      : null;
  const fields = {};
  let sawModel = false;
  for (const model of ["whisper", "qwen"]) {
    const entry = value[model];
    const prefix = model === "whisper" ? "whisper" : "qwen";
    if (entry && typeof entry === "object" && !Array.isArray(entry)) {
      sawModel = true;
      fields[`${prefix}DownloadMs`] = secondsToMs(entry.download_sec);
      fields[`${prefix}LoadMs`] = secondsToMs(entry.load_sec);
      fields[`${prefix}DownloadedBytes`] = bytes(entry.downloaded_bytes);
      fields[`${prefix}SnapshotBytes`] = bytes(entry.snapshot_bytes);
      fields[`${prefix}DownloadStatus`] = downloadStatus(entry.download_status);
      fields[`${prefix}LoadIncludesDownload`] =
        typeof entry.load_includes_download === "boolean"
          ? entry.load_includes_download
          : null;
      if (model === "qwen") {
        fields.qwenDeviceMapAllCuda =
          typeof entry.device_map_all_cuda === "boolean"
            ? entry.device_map_all_cuda
            : null;
        fields.qwenDeviceMapDevices = deviceList(entry.device_map_devices);
        fields.qwenModelDtype = placementToken(entry.model_dtype);
        fields.qwenAttnImplementation = placementToken(
          entry.attn_implementation,
        );
      }
    } else if (entry === null) {
      sawModel = true;
      fields[`${prefix}DownloadMs`] = null;
      fields[`${prefix}LoadMs`] = null;
      fields[`${prefix}DownloadedBytes`] = null;
      fields[`${prefix}SnapshotBytes`] = null;
      fields[`${prefix}DownloadStatus`] = null;
      fields[`${prefix}LoadIncludesDownload`] = null;
      if (model === "qwen") {
        fields.qwenDeviceMapAllCuda = null;
        fields.qwenDeviceMapDevices = null;
        fields.qwenModelDtype = null;
        fields.qwenAttnImplementation = null;
      }
    }
  }
  return sawModel ? fields : null;
}

// Merge sanitized model timing fields across polls: a later poll
// carrying nulls (for example a progress write that lost the timing
// fields, or a model not measured yet) must not erase a record an
// earlier poll already earned. Non-null values always win, including
// false for loadIncludesDownload.
function mergeModelTimingFields(previous, next) {
  if (!next) return previous || null;
  if (!previous) return { ...next };
  const merged = { ...previous };
  for (const [key, value] of Object.entries(next)) {
    if (value !== null && value !== undefined) merged[key] = value;
    else if (!(key in merged)) merged[key] = null;
  }
  return merged;
}

// Per-slice timing from progress.json slice_timings (remote output,
// so whitelist numeric fields only). Seconds and tokens/sec stay
// floats; token and retry counts must be safe integers. Invalid or
// missing measurements become null, never invented zeroes. Returns
// null when the payload carries none of the known fields.
function sanitizeSliceTimingForLog(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const seconds = (n) => (isFiniteNumber(n) && n >= 0 ? n : null);
  const count = (n) => (Number.isSafeInteger(n) && n >= 0 ? n : null);
  const spec = [
    ["frame_extract_sec", "frameExtractSec", seconds],
    ["frame_wait_sec", "frameWaitSec", seconds],
    ["qwen_generate_sec", "qwenGenerateSec", seconds],
    ["hook_generate_sec", "hookGenerateSec", seconds],
    ["prompt_tokens", "promptTokens", count],
    ["generated_tokens", "generatedTokens", count],
    ["qwen_retry_count", "qwenRetryCount", count],
    ["generation_tokens_per_sec", "generationTokensPerSec", seconds],
  ];
  const fields = {};
  let sawField = false;
  for (const [sourceKey, logKey, validate] of spec) {
    if (sourceKey in value) {
      sawField = true;
      fields[logKey] = validate(value[sourceKey]);
    }
  }
  return sawField ? fields : null;
}

/**
 * Validate one parsed Qwen object (top-level mirror or a slices[]
 * entry) against the producer schema in worker/colab_pipeline.py
 * (normalize_qwen_parsed / _validate_qwen_parsed_shape). Strict on
 * keys and types, fail closed: a checkpoint written by a finished
 * pipeline stage always carries real types, so a string score or an
 * unknown key means the file was not written by that stage.
 */
function verifyQwenParsed(parsed, label) {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, reason: `${label} has no parsed object` };
  }
  const extra = Object.keys(parsed).filter(
    (k) => !QWEN_PARSED_KEYS.includes(k) && !QWEN_OPTIONAL_KEYS.includes(k),
  );
  if (extra.length > 0) {
    return { ok: false, reason: `${label} parsed has unexpected keys: ${extra.join(",")}` };
  }
  for (const key of QWEN_PARSED_KEYS) {
    if (!(key in parsed)) {
      return { ok: false, reason: `${label} parsed is missing ${key}` };
    }
  }
  if (!QWEN_CATEGORIES.includes(parsed.kategori_utama)) {
    return { ok: false, reason: `${label} parsed has an invalid kategori_utama` };
  }
  if (
    !parsed.skor ||
    typeof parsed.skor !== "object" ||
    Array.isArray(parsed.skor) ||
    Object.keys(parsed.skor).length === 0 ||
    !Object.entries(parsed.skor).every(
      ([k, v]) => QWEN_SCORE_KEYS.includes(k) && isFiniteNumber(v) && v >= 0 && v <= 10,
    )
  ) {
    return { ok: false, reason: `${label} parsed has invalid skor values` };
  }
  if (typeof parsed.layak_render !== "boolean") {
    return { ok: false, reason: `${label} parsed layak_render is not a boolean` };
  }
  if (typeof parsed.ringkasan_visual !== "string") {
    return { ok: false, reason: `${label} parsed ringkasan_visual is not a string` };
  }
  // Element types of hud_verbatim/limitations are unvalidated by the
  // producer (normalize_qwen_parsed checks list-ness only), so this
  // verifier must not be stricter than the pipeline that wrote the
  // file: that inversion is what killed job mxj2srbr.
  if (!Array.isArray(parsed.hud_verbatim)) {
    return { ok: false, reason: `${label} parsed hud_verbatim is not a list` };
  }
  if (
    !Array.isArray(parsed.hud_events) ||
    !parsed.hud_events.every((ev) => QWEN_HUD_EVENTS.includes(ev))
  ) {
    return { ok: false, reason: `${label} parsed hud_events has an invalid event` };
  }
  if (
    !Array.isArray(parsed.proper_noun_corrections) ||
    !parsed.proper_noun_corrections.every(
      (corr) =>
        corr &&
        typeof corr === "object" &&
        !Array.isArray(corr) &&
        typeof corr.koreksi === "string" &&
        corr.koreksi.length > 0,
    )
  ) {
    return { ok: false, reason: `${label} parsed proper_noun_corrections is invalid` };
  }
  for (const key of ["momen_mulai_detik", "momen_selesai_detik", "attention_start_detik"]) {
    if (key in parsed && !(isFiniteNumber(parsed[key]) && parsed[key] >= 0)) {
      return { ok: false, reason: `${label} parsed ${key} is not a finite number >= 0` };
    }
  }
  if (
    "attention_line" in parsed &&
    !(typeof parsed.attention_line === "string" && parsed.attention_line.trim())
  ) {
    return { ok: false, reason: `${label} parsed attention_line is not a non-empty string` };
  }
  if ("limitations" in parsed && !Array.isArray(parsed.limitations)) {
    return { ok: false, reason: `${label} parsed limitations is not a list` };
  }
  return { ok: true };
}

/**
 * Validate one downloaded stage artifact by its parsed JSON shape.
 * Returns { ok: true } or { ok: false, reason }. Fail closed: anything
 * unrecognized is not verified, never assumed good.
 */
function verifyArtifactObject(fileName, data, jobId) {
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return { ok: false, reason: "artifact is not a JSON object" };
  }
  if (fileName === "whisper.json") {
    if (typeof data.model !== "string" || !data.model) {
      return { ok: false, reason: "whisper.json has no model" };
    }
    if (typeof data.language !== "string" || !data.language) {
      return { ok: false, reason: "whisper.json has no language" };
    }
    if (typeof data.text !== "string" || !data.text.trim()) {
      return { ok: false, reason: "whisper.json has empty text" };
    }
    if (!Array.isArray(data.segments) || data.segments.length === 0) {
      return { ok: false, reason: "whisper.json has no segments" };
    }
    // Producer shape (build_speech_segments): every segment carries
    // finite bounds, text, and a words list. Extra segment keys are
    // tolerated: restored checkpoints can carry them through.
    const segmentsValid = data.segments.every(
      (s) =>
        s &&
        typeof s === "object" &&
        !Array.isArray(s) &&
        isFiniteNumber(s.start_sec) &&
        isFiniteNumber(s.end_sec) &&
        typeof s.text === "string" &&
        (s.words === undefined || Array.isArray(s.words)),
    );
    if (!segmentsValid) {
      return { ok: false, reason: "whisper.json has an invalid segment" };
    }
    return { ok: true };
  }
  if (fileName === "qwen_raw.json") {
    if (typeof data.model !== "string" || !data.model) {
      return { ok: false, reason: "qwen_raw.json has no model" };
    }
    if (typeof data.quantization !== "string" || !data.quantization) {
      return { ok: false, reason: "qwen_raw.json has no quantization" };
    }
    if (typeof data.raw !== "string" || !data.raw.trim()) {
      return { ok: false, reason: "qwen_raw.json has empty raw output" };
    }
    const topParsed = verifyQwenParsed(data.parsed, "qwen_raw.json");
    if (!topParsed.ok) return topParsed;
    if ("complete" in data && typeof data.complete !== "boolean") {
      return { ok: false, reason: "qwen_raw.json complete is not a boolean" };
    }
    if (
      "duration_sec" in data &&
      !(isFiniteNumber(data.duration_sec) && data.duration_sec > 0)
    ) {
      return { ok: false, reason: "qwen_raw.json duration_sec is not a finite number > 0" };
    }
    // Schema v2 slices[]: every entry carries the same parsed shape as
    // the top-level mirror. Validating only the mirror let drift hide
    // in slices[].parsed (and, inverted, let the mirror's attention
    // fields kill a finished job). Legacy files without slices[] stay
    // valid as single-slice results.
    if ("slices" in data && data.slices !== undefined) {
      if (!Array.isArray(data.slices) || data.slices.length === 0) {
        return { ok: false, reason: "qwen_raw.json slices is not a non-empty list" };
      }
      const seen = new Set();
      for (const entry of data.slices) {
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
          return { ok: false, reason: "qwen_raw.json slice entry is not an object" };
        }
        if (
          !Number.isInteger(entry.slice_index) ||
          entry.slice_index < 0 ||
          seen.has(entry.slice_index)
        ) {
          return { ok: false, reason: "qwen_raw.json slice_index is invalid or duplicated" };
        }
        seen.add(entry.slice_index);
        if (
          !isFiniteNumber(entry.slice_start_sec) ||
          !isFiniteNumber(entry.slice_end_sec) ||
          entry.slice_end_sec <= entry.slice_start_sec
        ) {
          return { ok: false, reason: "qwen_raw.json slice bounds are invalid" };
        }
        if (typeof entry.raw !== "string" || !entry.raw.trim()) {
          return { ok: false, reason: "qwen_raw.json slice has empty raw output" };
        }
        const sliceParsed = verifyQwenParsed(
          entry.parsed,
          `qwen_raw.json slice ${entry.slice_index}`,
        );
        if (!sliceParsed.ok) return sliceParsed;
        if (typeof entry.hook_text !== "string") {
          return { ok: false, reason: "qwen_raw.json slice hook_text is not a string" };
        }
        if (
          !Array.isArray(entry.frame_times_sec) ||
          !entry.frame_times_sec.every((t) => isFiniteNumber(t))
        ) {
          return { ok: false, reason: "qwen_raw.json slice frame_times_sec is invalid" };
        }
      }
    }
    return { ok: true };
  }
  if (fileName === "candidates.json") {
    if (data.job_id !== jobId) {
      return { ok: false, reason: "candidates.json job_id does not match this job" };
    }
    if (!Array.isArray(data.candidates) || data.candidates.length === 0) {
      return { ok: false, reason: "candidates.json has no candidates" };
    }
    // Deep candidate validation belongs to the importer; here only the
    // identity every producer candidate carries is checked, and extra
    // producer fields (attention trio, slice timings) are tolerated.
    if (
      !data.candidates.every(
        (c) =>
          c &&
          typeof c === "object" &&
          !Array.isArray(c) &&
          typeof c.candidate_id === "string" &&
          c.candidate_id.length > 0,
      )
    ) {
      return { ok: false, reason: "candidates.json has a candidate without candidate_id" };
    }
    return { ok: true };
  }
  if (fileName === ".done") {
    if (data.job_id !== jobId) {
      return { ok: false, reason: ".done job_id does not match this job" };
    }
    if (!isFiniteNumber(data.candidates) || data.candidates < 0) {
      return { ok: false, reason: ".done candidates count is not a finite number >= 0" };
    }
    return { ok: true };
  }
  if (fileName === "progress.json") {
    if (data.stage !== "done") {
      return { ok: false, reason: "progress.json stage is not done" };
    }
    return { ok: true };
  }
  return { ok: false, reason: `unknown artifact ${fileName}` };
}

function manifestPath(jobDir) {
  return path.join(jobDir, "colab_checkpoints.json");
}

function readCheckpointManifest(fsApi, jobDir) {
  try {
    const parsed = JSON.parse(fsApi.readFileSync(manifestPath(jobDir), "utf8"));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeCheckpointManifest(fsApi, jobDir, entries) {
  const target = manifestPath(jobDir);
  const tmp = `${target}.tmp`;
  fsApi.mkdirSync(jobDir, { recursive: true });
  fsApi.writeFileSync(tmp, JSON.stringify(entries, null, 2), "utf8");
  fsApi.renameSync(tmp, target);
}

function sha256File(fsApi, filePath) {
  const buf = fsApi.readFileSync(filePath);
  const bytes = Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf), "utf8");
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

function manifestEntryFor(entries, fileName) {
  const list = Array.isArray(entries) ? entries : [];
  return list.find((e) => e && path.basename(e.artifact || "") === fileName) || null;
}

/**
 * Completeness metadata for a qwen_raw.json payload. Schema v2 writes
 * complete=false after every finished slice and complete=true only when
 * every slice is done; legacy single-slice files carry neither field
 * and count as complete. slices_completed is how many finished slices
 * the file carries, the monotonic measure partial downloads compare.
 */
function qwenCheckpointMeta(data) {
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const slices = Array.isArray(data.slices) ? data.slices : null;
  return {
    complete: data.complete !== false,
    slices_completed: slices ? slices.length : 1,
  };
}

/**
 * Pure resume-stage derivation from manifest entries: candidates.json
 * verified -> validate; else a COMPLETE qwen_raw.json verified ->
 * validate; else whisper.json verified (or a partial qwen_raw.json,
 * whose finished slices analyze reuses) -> analyze; else transcribe.
 * A partial qwen_raw.json must never derive validate: the pipeline
 * would only downgrade it back to analyze, and the planned-skip log
 * would claim analyzing was skipped when it was not.
 */
function deriveResumeStage(entries) {
  const verified = (fileName) => {
    const entry = manifestEntryFor(entries, fileName);
    return !!entry && entry.verified === true;
  };
  if (verified("candidates.json")) return "validate";
  const qwen = manifestEntryFor(entries, "qwen_raw.json");
  if (qwen && qwen.verified === true && qwen.complete !== false) return "validate";
  if (verified("whisper.json")) return "analyze";
  if (qwen && qwen.verified === true) return "analyze";
  return "transcribe";
}

/**
 * Effective resume stage after restore outcomes are known. Dependencies:
 * analyze needs whisper.json on the runtime; validate needs whisper.json
 * AND qwen_raw.json. Any required artifact that was not restored
 * downgrades to the earliest stage that can rerun safely, so the
 * pipeline never launches a stage whose input is absent. Restore
 * failure therefore costs time, never the job.
 */
function computeEffectiveResumeStage(requestedStage, restored) {
  const has = (fileName) => !!(restored && restored[fileName]);
  if (requestedStage === "validate") {
    if (has("whisper.json") && has("qwen_raw.json")) return "validate";
    if (has("whisper.json")) return "analyze";
    return "transcribe";
  }
  if (requestedStage === "analyze") {
    // A restored partial qwen_raw.json alone still earns analyze: the
    // pipeline re-transcribes, then reuses the finished slices instead
    // of paying Qwen for them again.
    return has("whisper.json") || has("qwen_raw.json") ? "analyze" : "transcribe";
  }
  return "transcribe";
}

function skippedStagesForStage(stage) {
  if (stage === "validate") return ["transcribing", "analyzing"];
  if (stage === "analyze") return ["transcribing"];
  return [];
}

/**
 * Validate one local artifact file against its manifest entry (sha256
 * match when an entry exists) plus its JSON shape and job_id rules.
 * Returns { ok: true, entry } or { ok: false, reason }.
 */
function verifyLocalArtifact(fsApi, jobDir, fileName, localPath, jobId, opts = {}) {
  let buf;
  try {
    buf = fsApi.readFileSync(localPath);
  } catch (err) {
    return { ok: false, reason: `cannot read ${fileName}: ${redactSensitiveText(err.message)}` };
  }
  const bytes = Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf), "utf8");
  const sha = crypto.createHash("sha256").update(bytes).digest("hex");
  let data;
  try {
    data = JSON.parse(bytes.toString("utf8"));
  } catch (err) {
    return { ok: false, reason: `${fileName} is not valid JSON: ${redactSensitiveText(err.message)}` };
  }
  const shape = verifyArtifactObject(fileName, data, jobId);
  if (!shape.ok) return shape;
  // A fresh download is the new source of truth for its artifact: its
  // sha256 legitimately differs from the manifest entry it replaces
  // (a partial qwen_raw.json grows slice by slice). Callers verifying
  // a download they just fetched pass skipManifestSha; callers
  // verifying the durable local copy keep the manifest check.
  if (!opts.skipManifestSha) {
    const entry = manifestEntryFor(readCheckpointManifest(fsApi, jobDir), fileName);
    if (entry && entry.sha256 && entry.sha256 !== sha) {
      return { ok: false, reason: `${fileName} sha256 does not match the manifest` };
    }
  }
  const result = { ok: true, sha, bytes: bytes.length };
  if (fileName === "qwen_raw.json") result.qwenMeta = qwenCheckpointMeta(data);
  return result;
}

/**
 * Record a verified local artifact in the manifest (atomic write).
 * Returns the entry, or null when the file fails verification.
 * driveInfo ({ file_id, verified }) is the pipeline's prog.drive_backup
 * entry for this artifact, merged in when present. An entry that already
 * carries a Drive copy keeps it when the new recording has no Drive
 * info, so a later re-record never drops a known off-machine copy.
 */
function recordVerifiedArtifact(fsApi, jobDir, fileName, localPath, jobId, runtimeId, driveInfo, opts = {}) {
  const stage = (CHECKPOINT_ARTIFACTS.find((a) => a.fileName === fileName) || {}).stage || "done";
  const checked = verifyLocalArtifact(fsApi, jobDir, fileName, localPath, jobId, {
    skipManifestSha: opts.freshDownload === true,
  });
  if (!checked.ok) return null;
  const entries = readCheckpointManifest(fsApi, jobDir);
  const previous = manifestEntryFor(entries, fileName);
  const entry = {
    stage,
    artifact: `/content/output/${fileName}`,
    local_path: localPath,
    bytes: checked.bytes,
    sha256: checked.sha,
    downloaded_at: new Date().toISOString(),
    runtime_id: runtimeId || null,
    verified: true,
  };
  if (checked.qwenMeta) {
    entry.complete = checked.qwenMeta.complete;
    entry.slices_completed = checked.qwenMeta.slices_completed;
  }
  if (driveInfo && typeof driveInfo.file_id === "string" && driveInfo.file_id) {
    entry.drive_file_id = driveInfo.file_id;
    entry.drive_verified = driveInfo.verified === true;
  } else if (previous && typeof previous.drive_file_id === "string" && previous.drive_file_id) {
    entry.drive_file_id = previous.drive_file_id;
    entry.drive_verified = previous.drive_verified === true;
  }
  const idx = entries.findIndex((e) => path.basename(e.artifact || "") === fileName);
  if (idx >= 0) entries[idx] = entry;
  else entries.push(entry);
  writeCheckpointManifest(fsApi, jobDir, entries);
  return entry;
}

/**
 * Phase 3: restore one stage artifact from its verified Drive copy when
 * the local copy is missing or fails sha256. Downloads via the Drive
 * API, verifies sha256 against the manifest entry, and returns
 * { ok: true } or { ok: false, reason }. Never throws, and never logs
 * the access token. A failed restore means the caller skips the file
 * and the pipeline falls back to the earlier stage.
 */
async function restoreFromDrive({ fetchFn, getDriveAccessToken, fsApi, log, jobId, fileName, entry, localPath }) {
  const base = { jobId: jobId || null, fileName };
  if (!entry || typeof entry.drive_file_id !== "string" || !entry.drive_file_id || entry.drive_verified !== true) {
    return { ok: false, reason: "no verified Drive copy in the manifest" };
  }
  if (typeof getDriveAccessToken !== "function") {
    return { ok: false, reason: "no Drive token provider configured" };
  }
  let token;
  try {
    token = await getDriveAccessToken();
  } catch (err) {
    if (log && typeof log.warn === "function") {
      log.warn("colab_cli_drive_restore", { ...base, ok: false, reason: "drive token unavailable" });
    }
    return { ok: false, reason: `Drive token unavailable: ${redactSensitiveText(err.message)}` };
  }
  try {
    await downloadDriveFile(fetchFn, token, entry.drive_file_id, localPath, fsApi);
  } catch (err) {
    if (log && typeof log.warn === "function") {
      log.warn("colab_cli_drive_restore", { ...base, ok: false, reason: redactSensitiveText(err.message), code: err.code || null });
    }
    return { ok: false, reason: `Drive download failed: ${redactSensitiveText(err.message)}` };
  }
  let sha;
  try {
    sha = sha256File(fsApi, localPath);
  } catch (err) {
    if (log && typeof log.warn === "function") {
      log.warn("colab_cli_drive_restore", { ...base, ok: false, reason: `cannot hash restored file: ${redactSensitiveText(err.message)}` });
    }
    return { ok: false, reason: `Cannot hash restored file: ${redactSensitiveText(err.message)}` };
  }
  if (sha !== entry.sha256) {
    if (log && typeof log.warn === "function") {
      log.warn("colab_cli_drive_restore", { ...base, ok: false, reason: "sha256 mismatch with the manifest" });
    }
    return { ok: false, reason: "Restored file sha256 does not match the manifest." };
  }
  if (log && typeof log.info === "function") {
    log.info("colab_cli_drive_restore", { ...base, ok: true, driveFileId: entry.drive_file_id });
  }
  return { ok: true };
}

/**
 * One-shot state probe run against a Colab runtime after repeated
 * progress.json download failures. Prints a single JSON line reporting
 * whether progress.json still exists on the runtime, what /content/output
 * holds, whether the pipeline process is alive, and the runtime identity
 * marker written at launch. The pgrep pattern uses a bracket expression
 * (colab_pipeline[.]py) so the probe's own Python process, whose command
 * line contains the literal probe source, does not match itself.
 */
const PROBE_RUNTIME_STATE_CODE = [
  "import json, pathlib, subprocess",
  "out = pathlib.Path('/content/output')",
  "try:",
  "    listing = sorted(p.name for p in out.iterdir()) if out.exists() else []",
  "except Exception:",
  "    listing = []",
  "try:",
  "    rid = (out / '.runtime_id').read_text().strip() or None",
  "except Exception:",
  "    rid = None",
  "try:",
  "    alive = subprocess.run(['pgrep', '-f', 'colab_pipeline[.]py'], capture_output=True).returncode == 0",
  "except Exception:",
  "    alive = False",
  "print(json.dumps({'progress_exists': (out / 'progress.json').exists(), 'listing': listing, 'pipeline_alive': alive, 'runtime_id': rid}))",
].join("\n");

/**
 * Parse the runtime id printed by the launch exec (RUNTIME_ID=<boot_id>).
 * Returns the id string, or null when the launch output carries none (a
 * failed marker write and a mock CLI both land here). Null means the
 * caller can only check marker existence, never compare values.
 */
function extractRuntimeId(execResult) {
  const stdout =
    execResult && typeof execResult.stdout === "string" ? execResult.stdout : "";
  const match = stdout.match(/^RUNTIME_ID=([0-9a-f-]{8,})[ \t]*$/m);
  return match ? match[1] : null;
}

/**
 * Validate one probe exec result into a state object, or null when the
 * output is missing, unparseable, or the wrong shape. Fail closed: any
 * doubt about the runtime state is INCONCLUSIVE, never healthy.
 */
function parseProbeState(execResult) {
  const stdout =
    execResult && typeof execResult.stdout === "string" ? execResult.stdout : "";
  const lastLine = stdout.trim().split(/\r?\n/).pop();
  if (!lastLine) return null;
  let parsed;
  try {
    parsed = JSON.parse(lastLine);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  if (typeof parsed.progress_exists !== "boolean") return null;
  if (typeof parsed.pipeline_alive !== "boolean") return null;
  if (parsed.runtime_id !== null && typeof parsed.runtime_id !== "string") return null;
  return {
    progressExists: parsed.progress_exists,
    pipelineAlive: parsed.pipeline_alive,
    runtimeId: parsed.runtime_id,
    listing: Array.isArray(parsed.listing)
      ? parsed.listing.filter((n) => typeof n === "string")
      : [],
  };
}

/**
 * Log one probe invocation through the runner log, preferring info and
 * falling back to warn/error so a log object with only error still records
 * it. Every probe is logged with its findings and conclusion so the next
 * failure is diagnosable from the main log alone.
 */
function logProbeEvent(log, data) {
  if (!log) return;
  const fn =
    typeof log.info === "function"
      ? log.info
      : typeof log.warn === "function"
        ? log.warn
        : typeof log.error === "function"
          ? log.error
          : null;
  if (fn) fn.call(log, "colab_cli_probe_result", data);
}

/**
 * WSL liveness check for an inconclusive probe: returns { dead: true,
 * error } when WSL itself is down, { dead: false } when it answers, or
 * null when the check could not run (no checkWslAvailable on the cli,
 * or the check itself threw). Callers keep the original error on null.
 */
async function checkWslDead(cli) {
  if (!cli || typeof cli.checkWslAvailable !== "function") return null;
  let wsl;
  try {
    wsl = await cli.checkWslAvailable();
  } catch {
    return null;
  }
  if (wsl && wsl.available === false) {
    return { dead: true, error: wsl.error || "" };
  }
  return { dead: false };
}

/**
 * Distinguish a dead or replaced Colab runtime from a transient download
 * failure, after progress.json downloaded fine at least once and then
 * failed repeatedly. Runs ONE state probe (file existence, output listing,
 * pipeline process, runtime identity marker) and returns a verdict:
 * { outcome: "resume" } when the runtime is healthy and polling should
 * continue, or { outcome: "fail", error } when the job must fail.
 *
 * Rules:
 * - Probe exec fails with RUNTIME_CRASH (dead session): RUNTIME_CRASH,
 *   same as before.
 * - Probe succeeds but progress.json is gone: the file existed, so it
 *   cannot vanish on a healthy runtime (the pipeline writes it atomically
 *   via temp file + rename). RUNTIME_CRASH either way; the marker says
 *   whether the runtime was replaced (marker gone or changed) or the
 *   output was lost in place (marker still matches the launch id).
 * - Probe succeeds, progress.json present, pipeline alive: healthy
 *   runtime, the download failures are a download-layer problem. Resume.
 * - Probe succeeds, progress.json present, pipeline dead: resume too.
 *   The heartbeat tracker owns pipeline-death detection (PIPELINE_TIMEOUT);
 *   failing here would misclassify a transient download blip as a
 *   pipeline death. If downloads recover, staleness trips correctly; if
 *   they keep failing, the probe runs again, still bounded by maxPolls.
 * - Probe inconclusive (timeout, unexpected error, unparseable output):
 *   keep the original download error, and log the inconclusive result.
 *   When the probe is inconclusive, a cheap WSL liveness check tells a
 *   dead WSL apart from a dead Colab runtime: dead WSL fails as
 *   WSL_MISSING with the install guidance instead of a Colab error.
 */
/**
 * One-shot state probe against a live CLI session (Phase 2 re-attach
 * confirmation reuses the same probe the poll loop uses). Returns
 * { ok: true, state } where state is the parsed probe state or null when
 * the output is unparseable, or { ok: false, error } when the exec itself
 * failed. Never throws for a probe outcome: the caller decides what an
 * exec failure or an unparseable output means.
 */
async function probeCliRuntimeState(cli, sessionName, opts = {}) {
  let probeResult;
  try {
    probeResult = await cli.execCode(sessionName, PROBE_RUNTIME_STATE_CODE, {
      timeoutMs: 30_000,
      execTimeoutSec: 10,
      onChild: opts.onChild || null,
      // Diagnostic read: transient failures (DNS included) retry, a
      // timeout stays single-attempt because an inconclusive probe
      // already has defined handling.
      operation: "colab exec probe-runtime-state",
      retryTransient: true,
      retryTimeout: false,
      isCanceled: opts.isCanceled || null,
      sleepFn: opts.sleepFn || null,
      retryBackoffMs: opts.retryBackoffMs,
    });
  } catch (err) {
    return { ok: false, error: err };
  }
  return { ok: true, state: parseProbeState(probeResult) };
}

async function classifyPollDownloadFailure(cli, sessionName, pollErr, opts = {}) {
  const {
    onChild = null,
    log = null,
    launchRuntimeId = null,
    jobId = null,
    vodId = null,
  } = opts;
  const base = { jobId, vodId, sessionName };
  const probeCall = await probeCliRuntimeState(cli, sessionName, { onChild });
  if (!probeCall.ok) {
    const probeErr = probeCall.error;
    if (probeErr && probeErr.code === "RUNTIME_CRASH") {
      logProbeEvent(log, {
        ...base,
        outcome: "fail",
        conclusion: "runtime_crash",
        reason: "probe_exec_session_dead",
        probeError: redactSensitiveText(probeErr.detail || probeErr.message),
      });
      return {
        outcome: "fail",
        error: new ColabMcpError(
          "RUNTIME_CRASH",
          "Colab runtime disconnected while polling progress.json: the file downloaded fine before, then became unreachable 3 times in a row. The T4 runtime was likely reclaimed (free-tier Colab). Retry the analysis to start a fresh runtime.",
        ),
      };
    }
    logProbeEvent(log, {
      ...base,
      outcome: "fail",
      conclusion: "inconclusive",
      reason: "probe_exec_failed",
      probeCode: probeErr && probeErr.code ? probeErr.code : null,
      probeError: redactSensitiveText(
        probeErr && (probeErr.detail || probeErr.message)
          ? probeErr.detail || probeErr.message
          : String(probeErr),
      ),
    });
    const wslCheck = await checkWslDead(cli);
    if (wslCheck && wslCheck.dead) {
      logProbeEvent(log, {
        ...base,
        outcome: "fail",
        conclusion: "inconclusive",
        reason: "probe_inconclusive_wsl_dead",
        wslError: redactSensitiveText(wslCheck.error),
      });
      return {
        outcome: "fail",
        error: new ColabMcpError(
          "WSL_MISSING",
          "Install WSL2 (wsl --install) and Ubuntu, then retry.",
        ),
      };
    }
    return { outcome: "fail", error: pollErr };
  }

  const state = probeCall.state;
  if (!state) {
    logProbeEvent(log, {
      ...base,
      outcome: "fail",
      conclusion: "inconclusive",
      reason: "probe_output_unparseable",
    });
    const wslCheck = await checkWslDead(cli);
    if (wslCheck && wslCheck.dead) {
      logProbeEvent(log, {
        ...base,
        outcome: "fail",
        conclusion: "inconclusive",
        reason: "probe_inconclusive_wsl_dead",
        wslError: redactSensitiveText(wslCheck.error),
      });
      return {
        outcome: "fail",
        error: new ColabMcpError(
          "WSL_MISSING",
          "Install WSL2 (wsl --install) and Ubuntu, then retry.",
        ),
      };
    }
    return { outcome: "fail", error: pollErr };
  }

  if (!state.progressExists) {
    // Marker missing, or changed since launch: a fresh runtime answered
    // the probe, so the runtime was replaced or restarted with /content
    // wiped. Marker still matching the launch id means the runtime is the
    // same but its output is gone anyway; marker present with no launch id
    // means identity could not be compared. Either way the file cannot
    // come back, so retrying on a fresh runtime is the only recovery.
    const markerMissing = state.runtimeId === null;
    const markerMismatch =
      launchRuntimeId !== null && state.runtimeId !== launchRuntimeId;
    const markerMatches =
      launchRuntimeId !== null && state.runtimeId === launchRuntimeId;
    const replaced = markerMissing || markerMismatch;
    const reason = replaced
      ? "runtime_replaced"
      : markerMatches
        ? "progress_vanished_same_runtime"
        : "progress_vanished_identity_unknown";
    logProbeEvent(log, {
      ...base,
      outcome: "fail",
      conclusion: "runtime_crash",
      reason,
      progressExists: false,
      pipelineAlive: state.pipelineAlive,
      runtimeId: state.runtimeId,
      launchRuntimeId,
      listing: state.listing,
    });
    const message = replaced
      ? "Colab runtime was likely restarted or replaced while polling progress.json: the file downloaded fine before, then became unreachable 3 times in a row and the runtime identity marker is gone or does not match the one recorded at launch. Retry the analysis to start a fresh runtime."
      : markerMatches
        ? "Colab progress.json vanished from the runtime while polling: the file downloaded fine before, then became unreachable 3 times in a row, and the runtime identity marker still matches the one recorded at launch, so the runtime was not replaced but its output is gone. Retry the analysis to start a fresh runtime."
        : "Colab progress.json vanished from the runtime while polling: the file downloaded fine before, then became unreachable 3 times in a row, and the runtime identity could not be compared with the launch record (no id was captured at launch). Retry the analysis to start a fresh runtime.";
    return {
      outcome: "fail",
      error: new ColabMcpError("RUNTIME_CRASH", message),
    };
  }

  logProbeEvent(log, {
    ...base,
    outcome: "resume",
    conclusion: state.pipelineAlive ? "healthy_runtime" : "file_present_pipeline_dead",
    progressExists: true,
    pipelineAlive: state.pipelineAlive,
    runtimeId: state.runtimeId,
    launchRuntimeId,
    listing: state.listing,
  });
  return { outcome: "resume" };
}

/**
 * Orchestrate end-to-end Colab analysis via google-colab-cli in WSL2:
 * new -> upload slice -> install pinned deps -> background exec + progress.json poll -> download -> merge + import -> stop.
 */
function createColabCliRunner(opts) {
  const { cli, paths, sendToRenderer, log } = opts;
  const fsApi = opts.fs || fs;
  const spawnFn = opts.spawn || spawnDefault;
  const sleepFn =
    opts.sleepFn || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const pollIntervalMs = Number.isFinite(opts.pollIntervalMs)
    ? opts.pollIntervalMs
    : 30_000;

  const activeJobs = new Map();
  // Synchronous per-VOD start guard: recovery scan and the duration
  // probe await before the new job registers in activeJobs, so two
  // concurrent starts could otherwise both pass the duplicate check.
  const startingVods = new Set();
  const activeSessions = new Set();

  // Phase 3: Drive backup settings for this runner, from the OAuth
  // manager via colabIpc (getDriveSettings). A missing provider or a
  // read failure disables Drive backup for the attempt, never the job.
  function resolveDriveSettings() {
    try {
      if (typeof opts.getDriveSettings === "function") {
        const s = opts.getDriveSettings();
        if (s && typeof s === "object") {
          return {
            enabled: s.enabled === true,
            folderId: typeof s.folderId === "string" && s.folderId ? s.folderId : null,
          };
        }
      }
    } catch {
      // A settings read failure disables Drive backup for this attempt.
    }
    return { enabled: false, folderId: null };
  }

  const driveFetchFn = opts.driveFetch || opts.fetchFn || globalThis.fetch;

  // VLM selection for this runner: an explicit per-job value wins,
  // then the persisted Settings value via opts.getVlmModel, then the
  // Qwen3 default. Invalid values throw before provisioning.
  function resolveJobVlmModel(explicit) {
    const configured =
      explicit !== undefined && explicit !== null && explicit !== ""
        ? explicit
        : typeof opts.getVlmModel === "function"
          ? opts.getVlmModel()
          : undefined;
    return resolveVlmModel(configured);
  }

  function resolveJobWhisperModel(explicit) {
    const configured =
      explicit !== undefined && explicit !== null && explicit !== ""
        ? explicit
        : typeof opts.getWhisperModel === "function"
          ? opts.getWhisperModel()
          : undefined;
    return resolveWhisperModel(configured);
  }

  // Live heartbeat trackers, one per polling attempt. Power-resume
  // (main.js) resets all of them so a sleep gap does not false-positive
  // PIPELINE_TIMEOUT (spec Section 3.9).
  const heartbeatTrackers = new Set();

  function resetHeartbeatBaselines() {
    let reset = 0;
    for (const tracker of heartbeatTrackers) {
      try {
        tracker.reset();
        reset += 1;
      } catch {
        // A broken tracker must not block the rest of the reset.
      }
    }
    if (log && typeof log.info === "function") {
      log.info("colab_heartbeat_baseline_reset", { backend: "cli-wsl", reset });
    }
    return reset;
  }

  // Best-effort session-record update: a record write must never fail a
  // running job, so failures are logged and polling continues.
  function updateSessionRecordBestEffort(jobDir, patch) {
    try {
      updateSessionRecord(fsApi, jobDir, patch);
    } catch (err) {
      if (log && typeof log.warn === "function") {
        log.warn("colab_session_record_write_failed", {
          jobDir,
          error: redactSensitiveText(err.message),
        });
      }
    }
  }

  // Phase 2: one terminal-outcome writer shared by start and re-attach,
  // so the two paths cannot drift apart on checkpoint shape or emit.
  function reportJobOutcome({ jobId, vodId, vodPath, jobDir, createdAt, canceled, error }) {
    const sourceIdentity = sourceFileIdentity(fsApi, vodPath);
    if (canceled) {
      writeColabCheckpoint(fsApi, jobDir, {
        job_id: jobId,
        vod_id: vodId,
        vod_path: vodPath,
        ...sourceIdentity,
        status: "CANCELED",
        source: "colab",
        backend: "cli-wsl",
        analysis_owner: `colab:${jobId}`,
        created_at: createdAt,
      });
      emitProgress(jobId, vodId, {
        stage: "CANCELED",
        status: "CANCELED",
        percent: 0,
        message: "CLI (WSL): Colab analysis canceled.",
      });
      return;
    }
    if (error) {
      const code = error && error.code ? error.code : "COLAB_CLI_ERROR";
      const hint = buildCliErrorHint(code, error);
      // One plain sentence for checkpoint and renderer; the full
      // redacted diagnostic (raw stderr/traceback) goes to log.error
      // only, never to checkpoint.json or the UI.
      const safeMessage = plainColabErrorMessage(code, {
        backend: "cli-wsl",
        stage: (error && error.failedStage) || null,
      });
      const detail = redactSensitiveText(
        (error && (error.detail || error.message)) || String(error),
      );
      writeColabCheckpoint(fsApi, jobDir, {
        job_id: jobId,
        vod_id: vodId,
        vod_path: vodPath,
        ...sourceIdentity,
        status: "FAILED",
        source: "colab",
        backend: "cli-wsl",
        analysis_owner: `colab:${jobId}`,
        error_message: safeMessage,
        created_at: createdAt,
      });
      if (log && typeof log.error === "function") {
        log.error("colab_cli_job_failed", {
          jobId,
          vodId,
          code,
          message: safeMessage,
          detail,
          commandName: error.commandName || null,
        });
      }
      emitProgress(jobId, vodId, {
        stage: "FAILED",
        status: "FAILED",
        percent: 0,
        error: safeMessage,
        errorCode: code,
        retryable: hint.retryable,
        // Only the sign-in link hint survives: the plain message
        // already names cause and next action, and appending the
        // mirrored hint would duplicate it as a second sentence.
        fallbackHint:
          code === "CLI_NOT_LOGGED_IN" && error && error.loginUrl
            ? hint.fallbackHint
            : "",
      });
      return;
    }
    writeColabCheckpoint(fsApi, jobDir, {
      job_id: jobId,
      vod_id: vodId,
      vod_path: vodPath,
      ...sourceIdentity,
      status: "COMPLETED",
      source: "colab",
      backend: "cli-wsl",
      analysis_owner: `colab:${jobId}`,
      created_at: createdAt,
    });
    emitProgress(jobId, vodId, {
      stage: "COMPLETED",
      status: "COMPLETED",
      percent: 100,
      message: "CLI (WSL): Colab transcript and candidates imported.",
    });
    // Auto-archive hook: fire and forget, archiving must never fail
    // a completed analysis. Failures are recorded by the archive
    // service in the job manifest and surfaced in Settings.
    if (typeof opts.onJobCompleted === "function") {
      try {
        opts.onJobCompleted(jobId);
      } catch (err) {
        if (log && typeof log.warn === "function") {
          log.warn("drive_auto_archive_hook_failed", {
            jobId,
            error: err && err.message ? err.message : String(err),
          });
        }
      }
    }
  }

  function emitProgress(jobId, vodId, payload) {
    if (typeof sendToRenderer === "function") {
      const status = payload.status || "RUNNING";
      const event =
        status === "COMPLETED"
          ? "complete"
          : status === "CANCELED"
            ? "canceled"
            : status === "FAILED"
              ? "error"
              : "progress";
      sendToRenderer("vod:analysis-event", {
        event,
        data: {
          job_id: jobId,
          vod_id: vodId,
          source: "colab",
          backend: "cli-wsl",
          ...payload,
          message: payload.message || payload.error || "",
        },
      });
    }
  }

  // Returns true only when the session is confirmed stopped, so callers
  // can release early (after final download) without the finally block
  // paying for a second stop, while a failed stop is still retried by
  // the finally block / quit cleanup via activeSessions.
  // Concurrent stop requests for one session (cancel racing the attempt
  // finally, quit cleanup racing both) share a single cli.stop call
  // instead of paying for duplicate stops. The entry clears on settle,
  // so a later retry after a failed stop still runs.
  const stopInFlight = new Map();
  function stopSessionSafe(sessionName) {
    if (!sessionName) return Promise.resolve(true);
    const existing = stopInFlight.get(sessionName);
    if (existing) return existing;
    const promise = (async () => {
      try {
        await cli.stop(sessionName);
        activeSessions.delete(sessionName);
        return true;
      } catch {
        // Keep in activeSessions so quit cleanup can retry
        return false;
      } finally {
        stopInFlight.delete(sessionName);
      }
    })();
    stopInFlight.set(sessionName, promise);
    return promise;
  }

  async function runSingleAttempt({
    jobId,
    vodId,
    vodPath,
    jobDir,
    cancelState,
    resumeStage = "transcribe",
    resumeAttempt = 0,
    vlmModel,
    whisperModel,
    // Phase 2 re-attach: { sessionName, runtimeId } from a
    // probe-confirmed session record. Skips provisioning, upload,
    // install, restore, and launch and resumes polling the same session.
    reattach,
  }) {
    const repoRoot = paths.REPO_ROOT || path.resolve(__dirname, "..", "..");
    const pipelineScriptPath = path.join(repoRoot, "worker", "colab_pipeline.py");
    const mergeScriptPath = path.join(repoRoot, "worker", "merge_colab_candidates.py");
    const importScriptPath = path.join(repoRoot, "worker", "import_colab_transcript.py");
    const notebookCommit = resolveNotebookCommit(repoRoot, opts.notebookCommit);
    const vlm = resolveJobVlmModel(vlmModel);
    const whisper = resolveJobWhisperModel(whisperModel);
    // Resume attempts get a fresh session name (side-<jobId>-r<N>); the
    // first attempt keeps side-<jobId>. A resume never reuses the dead
    // session, and the suffix stays under the 63-char cap by construction.
    // A re-attach reuses the recorded session name instead.
    const sessionName =
      reattach && reattach.sessionName
        ? reattach.sessionName
        : resumeAttempt > 0
          ? sanitizeSessionName(`${jobId}-r${resumeAttempt}`)
          : sanitizeSessionName(jobId);
    // Keep cancel targeting the session this attempt actually uses.
    cancelState.sessionName = sessionName;
    // Stage artifacts land here during polling too, so the final download
    // can skip files the poll loop already verified.
    const sliceOutputDir = path.join(jobDir, "colab_jobs", jobId, "output");
    // Phase 3: Drive backup for this attempt. driveProvisioned turns
    // true only when a fresh token actually reached the runtime; the
    // pipeline gets --drive-backup only then.
    const driveSettings = resolveDriveSettings();
    let driveProvisioned = false;

    // Parallel chunk uploads / overlapped install run several CLI
    // children at once, so cancel must be able to kill all of them, not
    // only the most recent. activeChild stays for compatibility.
    if (!cancelState.activeChildren) cancelState.activeChildren = new Set();
    const trackChild = (proc) => {
      cancelState.activeChild = proc;
      if (proc) {
        cancelState.activeChildren.add(proc);
        if (typeof proc.once === "function") {
          proc.once("close", () => cancelState.activeChildren.delete(proc));
        }
      }
    };

    // Stage timing instrumentation (efficiency, 2026-12-11): one
    // structured log line per stage with a monotonic duration, so a live
    // run finally yields a per-stage breakdown (provision / upload /
    // install / launch / poll / download / import) instead of inference
    // from progress timestamps. Fields are ids and numbers only: never
    // paths, tokens, or command text. Overlapped stages (upload and
    // install run concurrently) carry overlapped: true; their durations
    // sum to more than wall clock by design.
    const monotonicNow =
      typeof opts.monotonicNowFn === "function"
        ? opts.monotonicNowFn
        : () => performance.now();
    function logStageTiming(stage, startedAt, outcome, extra = {}) {
      if (log && typeof log.info === "function") {
        log.info("colab_cli_stage_timing", {
          jobId,
          vodId,
          sessionName,
          attempt: resumeAttempt,
          reattach: Boolean(reattach),
          stage,
          durationMs:
            extra.durationMs !== undefined
              ? Math.max(0, Math.round(extra.durationMs))
              : Math.max(0, Math.round(monotonicNow() - startedAt)),
          outcome,
          ...extra,
        });
      }
    }
    async function timedStage(stage, fn, extra = {}) {
      const startedAt = monotonicNow();
      try {
        const result = await fn();
        logStageTiming(
          stage,
          startedAt,
          cancelState.canceled ? "canceled" : "ok",
          extra,
        );
        return result;
      } catch (err) {
        logStageTiming(stage, startedAt, "error", {
          ...extra,
          code: err && err.code ? err.code : null,
        });
        throw err;
      }
    }
    // Checkpoint downloads happen inside the poll loop; aggregate them
    // into the poll timing line instead of logging per artifact.
    let checkpointDownloadCount = 0;
    let checkpointDownloadMs = 0;
    // Set once the session is confirmed stopped after the final
    // download, so merge/import run without holding the T4 idle and the
    // finally block does not stop a second time.
    let sessionReleased = false;
    // Poll timing is logged from the attempt finally (the loop has many
    // throw/return exits), with the exact end time captured at loop exit.
    let pollStartedAt = null;
    let pollEndedAt = null;
    let pollCount = 0;
    let pollOutcome = "error";
    let lastPollStage = null;
    let lastModelTimingFields = null;
    let lastModelTimingSignature = null;
    const warnedByteMismatchSignatures = new Set();
    let lastSliceTimingSignature = null;

    // Download one stage artifact when the poll observes it exists (a
    // completed stage, or a partial qwen_raw.json that grew), verify
    // it, and record it in the manifest. The download lands on a temp
    // path first: a failed or stale download must never clobber the
    // durable local copy a resume would restore. A failure here never
    // fails the job: the next poll retries, and the final-download
    // repair pass is the last chance.
    async function downloadAndRecordCheckpoint(fileName, stage, runtimeId, driveInfo) {
      const localPath = path.join(sliceOutputDir, fileName);
      const tempPath = `${localPath}.download.tmp`;
      const downloadStartedAt = monotonicNow();
      checkpointDownloadCount += 1;
      const discardTemp = () => {
        try {
          fsApi.unlinkSync(tempPath);
        } catch {
          // Already gone; the durable copy is what matters.
        }
      };
      try {
        // The real colab CLI does not create the destination directory:
        // on a fresh job colab_jobs/<jobId>/output does not exist yet
        // during polling, so without this every checkpoint download
        // fails with ENOENT until the final repair pass (live bug,
        // job mxiokgvy 2026-12-11).
        fsApi.mkdirSync(sliceOutputDir, { recursive: true });
        await cli.download(sessionName, `/content/output/${fileName}`, tempPath, {
          timeoutMs: 120_000,
          onChild: trackChild,
          // Next poll plus the final repair pass own the retry cadence.
          maxAttempts: 1,
          isCanceled: () => cancelState.canceled,
        });
      } catch (err) {
        checkpointDownloadMs += monotonicNow() - downloadStartedAt;
        discardTemp();
        if (log && typeof log.warn === "function") {
          log.warn("colab_cli_checkpoint_download_failed", {
            jobId,
            vodId,
            fileName,
            code: err && err.code ? err.code : null,
            error: redactSensitiveText(err.detail || err.message),
          });
        }
        return { ok: false, reason: `download failed: ${redactSensitiveText(err.message)}` };
      }
      checkpointDownloadMs += monotonicNow() - downloadStartedAt;
      const checked = verifyLocalArtifact(fsApi, jobDir, fileName, tempPath, jobId, {
        skipManifestSha: true,
      });
      if (!checked.ok) {
        discardTemp();
        if (log && typeof log.warn === "function") {
          log.warn("colab_cli_checkpoint_verify_failed", {
            jobId,
            vodId,
            fileName,
            reason: checked.reason || "verification failed",
          });
        }
        return { ok: false, reason: checked.reason || "verification failed" };
      }
      // Monotonic guard for partial qwen_raw.json: never replace the
      // durable copy with one carrying fewer finished slices (a stale
      // read, or a replaced runtime that restarted analyze from zero).
      if (fileName === "qwen_raw.json" && checked.qwenMeta) {
        const existing = manifestEntryFor(readCheckpointManifest(fsApi, jobDir), fileName);
        const existingSlices =
          existing && existing.verified === true && Number.isFinite(existing.slices_completed)
            ? existing.slices_completed
            : 0;
        const existingComplete =
          !!existing && existing.verified === true && existing.complete !== false;
        if (
          existingSlices > checked.qwenMeta.slices_completed ||
          (existingComplete && !checked.qwenMeta.complete)
        ) {
          discardTemp();
          return { ok: true, entry: existing, keptExisting: true };
        }
      }
      fsApi.renameSync(tempPath, localPath);
      const recorded = recordVerifiedArtifact(
        fsApi,
        jobDir,
        fileName,
        localPath,
        jobId,
        runtimeId,
        driveInfo || null,
        { freshDownload: true },
      );
      if (!recorded) {
        if (log && typeof log.warn === "function") {
          log.warn("colab_cli_checkpoint_verify_failed", {
            jobId,
            vodId,
            fileName,
            reason: "verification failed after download",
          });
        }
        return { ok: false, reason: "verification failed after download" };
      }
      return { ok: true, entry: recorded };
    }

    // Fail closed before provisioning: refuse to provision over a session
    // name the listing already shows, which may be a live session for
    // another attempt. A listing that cannot be read logs a warning and
    // proceeds (absence of evidence is not a collision); a cli without
    // sessions() skips the check entirely.
    async function checkSessionCollision() {
      if (!cli || typeof cli.sessions !== "function") return;
      let listed;
      try {
        listed = await cli.sessions();
      } catch (err) {
        if (log && typeof log.warn === "function") {
          log.warn("colab_cli_session_collision_check_failed", {
            jobId,
            vodId,
            sessionName,
            code: err && err.code ? err.code : null,
            error: redactSensitiveText(err.detail || err.message),
          });
        }
        return;
      }
      const stdout =
        listed && typeof listed.stdout === "string" ? listed.stdout : "";
      const tokens = stdout.split(/[\s,;|]+/).filter(Boolean);
      const collided = tokens.includes(sessionName);
      if (log && typeof log.info === "function") {
        log.info("colab_cli_session_collision_check", {
          jobId,
          vodId,
          sessionName,
          collided,
        });
      }
      if (collided) {
        throw new ColabMcpError(
          "COLAB_CLI_ERROR",
          plainColabErrorMessage("COLAB_CLI_ERROR", { backend: "cli-wsl" }),
          {
            detail: `Colab session name ${sessionName} already exists; refusing to provision over a possibly live session`,
          },
        );
      }
    }

    emitProgress(jobId, vodId, {
      stage: "COLAB_CONNECTING",
      status: "RUNNING",
      percent: 5,
      message: "CLI (WSL): checking WSL2 and google-colab-cli...",
    });

    // Preflight reads are independent (WSL status, CLI version, session
    // collision listing): run them concurrently instead of paying three
    // sequential WSL spawns per attempt, but keep the exact error
    // precedence of the sequential version (WSL, then version, then
    // collision). The collision check also moves out of the try block
    // below: previously its throw landed in the catch/finally that
    // downloads pipeline.log from, and stops, the very session name that
    // collided, which may be another attempt's live session.
    const preflightStartedAt = monotonicNow();
    const [wslResult, verResult, collisionResult] = await Promise.allSettled([
      cli.checkWslAvailable(),
      cli.checkCliVersion(),
      reattach ? Promise.resolve() : checkSessionCollision(),
    ]);
    const preflightFailed =
      wslResult.status === "rejected" ||
      verResult.status === "rejected" ||
      collisionResult.status === "rejected" ||
      !(wslResult.value && wslResult.value.available) ||
      Boolean(verResult.value && (verResult.value.timedOut || !verResult.value.installed));
    logStageTiming("preflight", preflightStartedAt, preflightFailed ? "error" : "ok");
    if (wslResult.status === "rejected") throw wslResult.reason;
    const wslStatus = wslResult.value;
    if (!wslStatus.available) {
      if (wslStatus.code && wslStatus.code !== "WSL_MISSING") {
        throw new ColabMcpError(
          wslStatus.code,
          plainColabErrorMessage(wslStatus.code, { backend: "cli-wsl" }),
          { detail: redactSensitiveText(wslStatus.detail || wslStatus.error || "") },
        );
      }
      throw classifyCliError(`wsl.exe not installed: ${wslStatus.error || ""}`, -1);
    }
    if (verResult.status === "rejected") throw verResult.reason;
    const ver = verResult.value;
    if (!ver.installed) {
      // installed:false is a proven missing binary; installed:null
      // (timeout, DNS, other failure) proves nothing about the CLI,
      // so it must never be reported as not installed.
      if (ver.installed === false) {
        throw classifyCliError("command not found: colab", 127);
      }
      const code = ver.code || (ver.timedOut ? "DEADLINE_EXCEEDED" : "COLAB_CLI_ERROR");
      throw new ColabMcpError(
        code,
        plainColabErrorMessage(code, { backend: "cli-wsl" }),
        {
          detail: redactSensitiveText(
            ver.detail || ver.error || "colab version check failed",
          ),
          commandName: ver.commandName || "colab version",
          operation: "colab version",
        },
      );
    }
    if (collisionResult.status === "rejected") throw collisionResult.reason;
    if (cancelState.canceled) return { canceled: true };

    emitProgress(jobId, vodId, {
      stage: "COLAB_RUNTIME",
      status: "RUNNING",
      percent: 10,
      message: `CLI (WSL): allocating T4 GPU session ${sessionName} (~5 min)...`,
    });

    // Phase 2 re-attach: a probe-confirmed live session skips
    // provisioning, upload, install, restore, and launch, and resumes
    // polling the same session. Everything after this block (poll,
    // final download, merge, import) is shared.
    let launchRuntimeId = reattach && reattach.runtimeId ? reattach.runtimeId : null;
    let heartbeat = null;
    try {
      if (reattach) {
        activeSessions.add(sessionName);
        updateSessionRecordBestEffort(jobDir, {
          last_seen_at: new Date().toISOString(),
        });
      } else {
        await timedStage("provision", () =>
          cli.newSession(sessionName, {
            gpu: "T4",
            timeoutMs: opts.newSessionTimeoutMs || 660_000,
            onChild: trackChild,
          }),
        );
        // Only track the session after provision succeeded: a failed
        // newSession must not leave a ghost name for quit cleanup to chase.
        activeSessions.add(sessionName);
        // Phase 2: session record starts at provision, so a restart can
        // tell a detached live job from a dead one.
        updateSessionRecordBestEffort(jobDir, {
          runtime_id: null,
          session_name: sessionName,
          runtime_name: null,
          attempt: resumeAttempt,
          backend: "cli-wsl",
          provisioned_at: new Date().toISOString(),
          last_seen_at: new Date().toISOString(),
          last_stage: null,
          last_heartbeat_at: null,
          checkpoint_manifest: manifestPath(jobDir),
          analysis_owner: `colab:${jobId}`,
          drive_backup_enabled: driveSettings.enabled,
          drive_folder_id: driveSettings.folderId,
        });
        if (cancelState.canceled) return { canceled: true };

        const remoteVideoName = path.basename(vodPath);
        emitProgress(jobId, vodId, {
          stage: "COLAB_UPLOADING",
          status: "RUNNING",
          percent: 20,
          message: `CLI (WSL): uploading ${remoteVideoName} to /content/...`,
        });
        // Phase 2 free-space preflight before upload: the slice size
        // plus a headroom margin, reported as DISK_FULL with the path
        // and the free-space figure instead of a generic failure.
        let vodBytes = 0;
        try {
          vodBytes = fsApi.statSync(vodPath).size;
        } catch {
          vodBytes = 0;
        }
        assertFreeSpace(fsApi, jobDir, vodBytes);
        // Efficiency (2026-12-11): upload and install are independent
        // (Contents API part writes vs pip install on the runtime; neither
        // reads the other's output), so they overlap instead of leaving
        // the provisioned T4 idle through the upload and then idling the
        // uplink through the install. Chunk parts upload with bounded
        // concurrency (opts.uploadConcurrency, default 3, cap 4; set 1 to
        // revert to fully sequential).
        //
        // Failure semantics: user cancel wins over everything. If the
        // upload fails first, its error wins and install settles as
        // before. If install fails first (live job mxiz7gmc: WSL DNS
        // killed install while a 317 MB upload kept going to
        // completion), the upload is aborted promptly instead of
        // waiting for it: an abort flag stops new chunk claims,
        // retries, and reassembly inside uploadChunked, the tracked
        // upload wsl.exe children specifically are killed, and the
        // in-WSL session processes are pkilled best-effort without
        // awaiting verification. The install error then wins over the
        // resulting upload CANCELED error. Partial remote parts are
        // harmless: the attempt finally stops this session, a resume
        // provisions a fresh session and re-uploads from scratch, and
        // the checkpoint manifest is never touched by part uploads.
        const uploadConcurrency = normalizeUploadConcurrency(
          opts.uploadConcurrency === undefined
            ? RUNNER_UPLOAD_CONCURRENCY
            : opts.uploadConcurrency,
        );
        let uploadAborted = false;
        const uploadChildren = new Set();
        const trackUploadChild = (proc) => {
          trackChild(proc);
          if (proc) {
            uploadChildren.add(proc);
            if (typeof proc.once === "function") {
              proc.once("close", () => uploadChildren.delete(proc));
            }
          }
        };
        let firstOverlapFailure = null;
        const uploadPromise = timedStage(
          "upload",
          () =>
            cli.uploadChunked(sessionName, vodPath, `/content/${remoteVideoName}`, {
              concurrency: uploadConcurrency,
              onChild: trackUploadChild,
              isCanceled: () => cancelState.canceled || uploadAborted,
              onProgress: ({ uploadedBytes, totalBytes }) => {
                if (cancelState.canceled || uploadAborted) return;
                const mb = (n) => (n / 1024 / 1024).toFixed(1);
                emitProgress(jobId, vodId, {
                  stage: "COLAB_UPLOADING",
                  status: "RUNNING",
                  percent: 20 + Math.floor((uploadedBytes / totalBytes) * 9),
                  message: `CLI (WSL): uploading ${remoteVideoName} (${mb(uploadedBytes)} / ${mb(totalBytes)} MB), installing dependencies in parallel...`,
                });
              },
            }),
          { overlapped: true, concurrency: uploadConcurrency, bytes: vodBytes },
        );
        const installPromise = timedStage(
          "install",
          () =>
            cli.install(sessionName, undefined, {
              onChild: trackChild,
              isCanceled: () => cancelState.canceled,
            }),
          { overlapped: true },
        );
        uploadPromise.catch(() => {
          if (!firstOverlapFailure) firstOverlapFailure = "upload";
        });
        installPromise.catch((installErr) => {
          if (firstOverlapFailure) return;
          firstOverlapFailure = "install";
          if (cancelState.canceled) return;
          uploadAborted = true;
          if (log && typeof log.warn === "function") {
            log.warn("colab_cli_upload_aborted_install_failed", {
              jobId,
              vodId,
              sessionName,
              code: installErr && installErr.code ? installErr.code : null,
              uploadChildren: uploadChildren.size,
            });
          }
          for (const child of [...uploadChildren]) {
            try {
              child.kill();
            } catch {
              // ignore kill error: the abort flag still bounds claims
            }
          }
          // Killing wsl.exe does not kill the colab upload inside WSL.
          // pkill it there, best-effort and unawaited: the session is
          // stopped by the attempt finally either way, and a slow or
          // failing kill must never delay the install error.
          if (cli && typeof cli.killSessionProcesses === "function") {
            try {
              const res = cli.killSessionProcesses(sessionName, { verify: false });
              if (res && typeof res.catch === "function") res.catch(() => {});
            } catch {
              // ignore cleanup error
            }
          }
        });
        // If the upload lands first, surface the install wait in the UI;
        // percent never goes backwards (upload progress caps at 29).
        uploadPromise.then(
          () => {
            if (!cancelState.canceled && !uploadAborted) {
              emitProgress(jobId, vodId, {
                stage: "COLAB_INSTALLING",
                status: "RUNNING",
                percent: 30,
                message: "CLI (WSL): installing pinned ML dependencies on T4 runtime...",
              });
            }
          },
          () => {},
        );
        const [uploadResult, installResult] = await Promise.allSettled([
          uploadPromise,
          installPromise,
        ]);
        if (cancelState.canceled) return { canceled: true };
        if (firstOverlapFailure === "install" && installResult.status === "rejected") {
          throw installResult.reason;
        }
        if (uploadResult.status === "rejected") throw uploadResult.reason;
        if (installResult.status === "rejected") throw installResult.reason;

        // Phase 3: provision a fresh short-lived Drive access token for
        // this attempt (including resume attempts). Re-attach skips
        // provisioning: it never relaunches, so no token is needed. A
        // provisioning failure only disables Drive backup for this
        // attempt; the pipeline runs without --drive-backup and Phase 1
        // local durability continues.
        const driveProvisionStartedAt = monotonicNow();
        if (driveSettings.enabled && driveSettings.folderId) {
          const provisioned = await provisionDriveToken({
            getTokenFn: opts.getDriveAccessToken,
            uploadFn: (localPath, remotePath) =>
              // Plain upload owns the transient retry; provisioning
              // stays non-fatal if it still fails.
              cli.upload(sessionName, localPath, remotePath, {
                onChild: trackChild,
                isCanceled: () => cancelState.canceled,
              }),
            remotePath: DRIVE_TOKEN_REMOTE_PATH,
            jobDir,
            fsApi,
            log,
            jobId,
          });
          driveProvisioned = provisioned.provisioned === true;
          if (!driveProvisioned && log && typeof log.warn === "function") {
            log.warn("colab_cli_drive_provision_failed", {
              jobId,
              vodId,
              error: redactSensitiveText(provisioned.error || "unknown error"),
            });
          }
        } else if (driveSettings.enabled && log && typeof log.warn === "function") {
          log.warn("colab_cli_drive_provision_failed", {
            jobId,
            vodId,
            error:
              "Drive backup is enabled but no Drive folder is configured; run the Drive folder setup in Settings.",
          });
        }
        if (driveSettings.enabled) {
          logStageTiming("drive_provision", driveProvisionStartedAt, "ok", {
            provisioned: driveProvisioned,
          });
        }
        if (cancelState.canceled) return { canceled: true };

        // Phase 1 resume: restore verified stage artifacts into
        // /content/output/ on the fresh runtime, so the pipeline can skip
        // completed stages. Each local copy is re-checked against the
        // manifest sha256 before upload; a mismatch is skipped (never
        // uploaded). Live 2026-12-11 (job mxipmwg0): the restore upload
        // died with HTTP 500 because /content/output does not exist on a
        // fresh runtime yet (only the launch exec created it, after
        // restore), there was no retry, and the failure killed the job.
        // Now: ensure the directory first, plain upload retries
        // transient failures, and any artifact that still cannot be
        // restored downgrades the effective resume stage instead of
        // failing the job or launching a stage without its input.
        let effectiveResumeStage = resumeStage;
        const restoreStartedAt = monotonicNow();
        if (resumeStage !== "transcribe") {
          const entries = readCheckpointManifest(fsApi, jobDir);
          // Analyze restores the partial qwen_raw.json too when one is
          // recorded: its finished slices are the whole point of the
          // per-slice checkpoint. Without a qwen entry the restore
          // loop below simply skips it as unverified.
          const qwenEntry = manifestEntryFor(entries, "qwen_raw.json");
          const needed =
            resumeStage === "validate" || (qwenEntry && qwenEntry.verified === true)
              ? ["whisper.json", "qwen_raw.json"]
              : ["whisper.json"];
          // Phase A: decide which artifacts have a verified local copy
          // (Drive repair included). Nothing uploads yet.
          const uploadable = [];
          const restored = {};
          for (const fileName of needed) {
            restored[fileName] = false;
            const entry = manifestEntryFor(entries, fileName);
            if (!entry || entry.verified !== true) {
              if (log && typeof log.warn === "function") {
                log.warn("colab_cli_restore_skipped", {
                  jobId,
                  vodId,
                  fileName,
                  reason: "no verified manifest entry for this artifact",
                });
              }
              continue;
            }
            let localOk = false;
            try {
              localOk =
                fsApi.existsSync(entry.local_path) &&
                sha256File(fsApi, entry.local_path) === entry.sha256;
            } catch {
              localOk = false;
            }
            if (!localOk) {
              // Phase 3: a verified Drive copy repairs a missing or
              // corrupt local copy before the pipeline falls back to an
              // earlier stage. A failed restore only skips the file,
              // and the downgrade below reruns the stage it fed.
              const driveRestored = await restoreFromDrive({
                fetchFn: driveFetchFn,
                getDriveAccessToken: opts.getDriveAccessToken,
                fsApi,
                log,
                jobId,
                fileName,
                entry,
                localPath: entry.local_path,
              });
              if (!driveRestored.ok) {
                if (log && typeof log.warn === "function") {
                  log.warn("colab_cli_restore_skipped", {
                    jobId,
                    vodId,
                    fileName,
                    reason: redactSensitiveText(
                      `local copy missing or sha256 mismatch with the manifest; Drive restore failed: ${driveRestored.reason}`,
                    ),
                  });
                }
                continue;
              }
            }
            uploadable.push({ fileName, entry });
          }
          if (cancelState.canceled) return { canceled: true };
          // Phase B: create /content/output on the fresh runtime before
          // the first restore upload, once per attempt. A failure here
          // never kills the restore by itself: the uploads (with their
          // own retry) and the downgrade decide the outcome.
          if (uploadable.length > 0 && typeof cli.execCode === "function") {
            try {
              await cli.execCode(
                sessionName,
                "import os\nos.makedirs('/content/output', exist_ok=True)\nprint('OUTPUT_DIR_READY')",
                {
                  timeoutMs: 60_000,
                  execTimeoutSec: 30,
                  onChild: trackChild,
                  operation: "colab exec ensure-output-dir",
                  retryTransient: true,
                  isCanceled: () => cancelState.canceled,
                },
              );
            } catch (ensureErr) {
              if (log && typeof log.warn === "function") {
                log.warn("colab_cli_restore_ensure_dir_failed", {
                  jobId,
                  vodId,
                  sessionName,
                  code: ensureErr && ensureErr.code ? ensureErr.code : null,
                  error: redactSensitiveText(
                    ensureErr && (ensureErr.detail || ensureErr.message)
                      ? ensureErr.detail || ensureErr.message
                      : String(ensureErr),
                  ),
                });
              }
            }
          }
          // Phase C: upload each artifact. A failure is recorded, never
          // thrown: the downgrade below reruns the stage it fed.
          for (const { fileName, entry } of uploadable) {
            if (cancelState.canceled) return { canceled: true };
            try {
              await cli.upload(
                sessionName,
                entry.local_path,
                `/content/output/${fileName}`,
                {
                  onChild: trackChild,
                  isCanceled: () => cancelState.canceled,
                },
              );
              restored[fileName] = true;
            } catch (uploadErr) {
              if (cancelState.canceled) return { canceled: true };
              if (log && typeof log.warn === "function") {
                log.warn("colab_cli_restore_failed", {
                  jobId,
                  vodId,
                  fileName,
                  code: uploadErr && uploadErr.code ? uploadErr.code : null,
                  commandName:
                    uploadErr && uploadErr.commandName
                      ? uploadErr.commandName
                      : null,
                  error: redactSensitiveText(
                    uploadErr && (uploadErr.detail || uploadErr.message)
                      ? uploadErr.detail || uploadErr.message
                      : String(uploadErr),
                  ),
                });
              }
            }
          }
          effectiveResumeStage = computeEffectiveResumeStage(resumeStage, restored);
          if (log && typeof log.info === "function") {
            log.info("colab_cli_restore_effective_stage", {
              jobId,
              vodId,
              requestedStage: resumeStage,
              effectiveStage: effectiveResumeStage,
              skippedStages: skippedStagesForStage(effectiveResumeStage),
              restoredFiles: needed.filter((f) => restored[f]),
              failedFiles: needed.filter((f) => !restored[f]),
            });
          }
          updateSessionRecordBestEffort(jobDir, {
            requested_resume_stage: resumeStage,
            effective_resume_stage: effectiveResumeStage,
            last_seen_at: new Date().toISOString(),
          });
          if (cancelState.canceled) return { canceled: true };
          logStageTiming("restore", restoreStartedAt, "ok", {
            requestedStage: resumeStage,
            effectiveStage: effectiveResumeStage,
          });
        }

        // Transmit worker/colab_pipeline.py via exec stdin (reads locally; no extra upload needed)
        // and launch it detached in background so polling handles 10+ minute runs safely.
        const scriptB64 = fsApi.readFileSync(pipelineScriptPath).toString("base64");
        // Phase 3: transmit worker/drive_backup.py the same way, so the
        // pipeline can upload stage artifacts to Drive from the runtime.
        // A missing file only disables Drive backup for this attempt.
        let driveBackupB64 = null;
        try {
          driveBackupB64 = fsApi
            .readFileSync(path.join(repoRoot, "worker", "drive_backup.py"))
            .toString("base64");
        } catch {
          driveBackupB64 = null;
        }
        if (driveProvisioned && !driveBackupB64 && log && typeof log.warn === "function") {
          log.warn("colab_cli_drive_backup_unavailable", {
            jobId,
            vodId,
            reason: "worker/drive_backup.py could not be read; Drive backup disabled for this attempt.",
          });
          driveProvisioned = false;
        }
        // Drive args for the pipeline launch: only when a fresh token
        // was provisioned and the uploader reached the runtime.
        const driveLaunchArgs = driveProvisioned
          ? [
              "  '--drive-backup',",
              `  '--drive-token-file', ${JSON.stringify(DRIVE_TOKEN_REMOTE_PATH)},`,
              `  '--drive-folder-id', ${JSON.stringify(driveSettings.folderId)},`,
            ]
          : [];
        const launchCode = [
          "import base64, os, pathlib, signal, subprocess",
          "os.makedirs('/content/output', exist_ok=True)",
          // Re-analysis on a reused runtime: a detached pipeline
          // from a previous job (start_new_session survives session
          // stop) can still write /content/output/progress.json and
          // resurrect its error into this job (live mxj9937j,
          // mxjwnkha byte-identical OOM detail). Kill stale pipeline
          // processes and remove stale progress before launch.
          "for _pid in pathlib.Path('/proc').glob('[0-9]*'):",
          "    try:",
          "        _cmd = (_pid / 'cmdline').read_bytes().replace(b'\\x00', b' ').decode('utf-8', 'ignore')",
          "        if 'colab_pipeline.py' in _cmd and int(_pid.name) != os.getpid():",
          "            os.kill(int(_pid.name), signal.SIGKILL)",
          "    except Exception:",
          "        pass",
          "try:",
          "    pathlib.Path('/content/output/progress.json').unlink()",
          "except Exception:",
          "    pass",
          `pathlib.Path('/content/colab_pipeline.py').write_bytes(base64.b64decode(${JSON.stringify(scriptB64)}))`,
          ...(driveBackupB64
            ? [
                `pathlib.Path('/content/drive_backup.py').write_bytes(base64.b64decode(${JSON.stringify(driveBackupB64)}))`,
              ]
            : []),
          // Phase 3: restrict the provisioned token file on the runtime
          // (best-effort; a missing file just means no Drive backup).
          ...(driveProvisioned
            ? [
                "try:",
                "    os.chmod('/content/.drive_access_token', 0o600)",
                "except Exception:",
                "    pass",
              ]
            : []),
          // Runtime identity marker: this runtime's boot id, written before
          // the pipeline starts and printed so the launcher can record it. A
          // later probe compares the marker with this id: a missing or
          // changed marker proves the runtime was replaced or restarted with
          // /content wiped, even when the session still answers exec. The
          // read and the write share one try so a failed write also clears
          // the id: the probe then falls back to marker-existence checks
          // only, and a missing marker fails closed as RUNTIME_CRASH. That
          // can false-positive only when the marker write itself failed at
          // launch, which is logged as a warning below.
          "try:",
          "    _boot_id = pathlib.Path('/proc/sys/kernel/random/boot_id').read_text().strip()",
          "    pathlib.Path('/content/output/.runtime_id').write_text(_boot_id)",
          "except Exception:",
          "    _boot_id = ''",
          "print(f'RUNTIME_ID={_boot_id}')",
          "args = ['python3', '/content/colab_pipeline.py',",
          `  '--video-path', ${JSON.stringify(`/content/${remoteVideoName}`)},`,
          "  '--output-dir', '/content/output',",
          `  '--job-id', ${JSON.stringify(jobId)},`,
          `  '--notebook-commit', ${JSON.stringify(notebookCommit)},`,
          `  '--vlm-model', ${JSON.stringify(vlm.key)},`,
          `  '--whisper-model', ${JSON.stringify(whisper.key)},`,
          ...(effectiveResumeStage !== "transcribe"
            ? [`  '--resume-from-stage', ${JSON.stringify(effectiveResumeStage)},`]
            : []),
          ...driveLaunchArgs,
          "]",
          "logf = open('/content/output/pipeline.log', 'w')",
          "p = subprocess.Popen(args, stdout=logf, stderr=subprocess.STDOUT, start_new_session=True)",
          "print(f'LAUNCHED pid={p.pid}')",
        ].join("\n");

        emitProgress(jobId, vodId, {
          stage: "COLAB_TRANSCRIBING",
          status: "RUNNING",
          percent: 35,
          message: `CLI (WSL): starting Whisper + ${vlm.label} pipeline in background...`,
        });
        const launchRes = await timedStage("launch", () =>
          cli.execCode(sessionName, launchCode, {
            execTimeoutSec: 0,
            timeoutMs: 600_000,
            onChild: trackChild,
            // Side-effecting pipeline start: never auto-retried, a timeout
            // must name this operation so it is not confused with others.
            operation: "colab exec launch-pipeline",
          }),
        );
        launchRuntimeId = extractRuntimeId(launchRes);
        if (!launchRuntimeId && log && typeof log.warn === "function") {
          log.warn("colab_cli_runtime_id_missing", {
            jobId,
            vodId,
            sessionName,
            reason:
              "launch output carried no RUNTIME_ID line; the probe falls back to marker-existence checks only",
          });
        }
        updateSessionRecordBestEffort(jobDir, {
          runtime_id: launchRuntimeId,
          last_seen_at: new Date().toISOString(),
        });

      }
      const progressLocalPath = path.join(jobDir, "colab_progress.json");
      const maxPolls = opts.maxPolls || 120;
      const maxConsecutiveDlErrors = opts.maxConsecutiveDownloadFailures || 3;
      let consecutiveDlErrors = 0;
      let everDownloadedProgress = false;
      let pipelineDone = false;
      // Heartbeat staleness (M3): same tracker as the MCP runner. A poll
      // that downloads progress.json fine arms/updates it; a stale
      // heartbeat with successful downloads fails PIPELINE_TIMEOUT.
      heartbeat = createHeartbeatTracker({
        nowFn: opts.nowFn,
        staleAfterMs: opts.heartbeatStaleAfterMs,
      });
      heartbeatTrackers.add(heartbeat);
      // The launch emit is 35% but the first polled pipeline percent is 15
      // (transcribing), so clamp polled percents to never go backwards.
      let lastEmittedPercent = 35;
      // Last stage the poll observed, for the durability log line below.
      let lastObservedStage = null;
      // Phase 3: the last prog.drive_backup map the poll observed. The
      // poll loop merges each artifact's entry into the manifest when
      // recording it, so the manifest knows about the off-machine copy.
      let lastDriveBackup = {};

      pollStartedAt = monotonicNow();
      for (let poll = 0; poll < maxPolls; poll += 1) {
        pollCount = poll + 1;
        if (cancelState.canceled) return { canceled: true };
        await sleepFn(pollIntervalMs);
        if (cancelState.canceled) return { canceled: true };

        if (fsApi.existsSync(progressLocalPath)) {
          try {
            fsApi.unlinkSync(progressLocalPath);
          } catch {
            // ignore
          }
        }

        let downloadedProgress = false;
        try {
          await cli.download(
            sessionName,
            "/content/output/progress.json",
            progressLocalPath,
            {
              timeoutMs: 45_000,
              onChild: trackChild,
              // The poll loop itself is the retry cadence; strike
              // counting and the state probe depend on one attempt
              // per poll.
              maxAttempts: 1,
              isCanceled: () => cancelState.canceled,
            },
          );
          downloadedProgress = fsApi.existsSync(progressLocalPath);
          if (downloadedProgress) {
            everDownloadedProgress = true;
          } else {
            // The CLI reported success but wrote no file: count it as a
            // failed poll instead of spinning silently until maxPolls.
            throw new Error(
              "Colab download completed but progress.json was not written.",
            );
          }
        } catch (pollErr) {
          if (pollErr && pollErr.code === "RUNTIME_CRASH") throw pollErr;
          consecutiveDlErrors += 1;
          if (poll >= 2 && consecutiveDlErrors >= maxConsecutiveDlErrors) {
            if (everDownloadedProgress) {
              const verdict = await classifyPollDownloadFailure(cli, sessionName, pollErr, {
                onChild: trackChild,
                log,
                launchRuntimeId,
                jobId,
                vodId,
              });
              if (verdict.outcome === "resume") {
                // Healthy runtime, transient download layer failure: reset
                // the strike counter and keep polling, still bounded by
                // the existing maxPolls cap.
                consecutiveDlErrors = 0;
                // Phase 2: the probe findings follow the session record.
                updateSessionRecordBestEffort(jobDir, {
                  last_seen_at: new Date().toISOString(),
                  last_stage: lastObservedStage,
                });
                continue;
              }
              throw verdict.error;
            }
            throw pollErr;
          }
        }

        if (downloadedProgress) {
          let prog;
          try {
            prog = JSON.parse(fsApi.readFileSync(progressLocalPath, "utf8"));
          } catch (parseErr) {
            // A corrupt progress.json is a transient poll error, not a job
            // failure: count it and try the next poll.
            consecutiveDlErrors += 1;
            if (poll >= 2 && consecutiveDlErrors >= maxConsecutiveDlErrors) {
              throw new ColabMcpError(
                "COLAB_MCP_ERROR",
                `Colab progress.json is not valid JSON: ${parseErr.message}`,
              );
            }
            continue;
          }
          // Only a valid, readable progress.json resets the failure streak:
          // a file that downloads but does not parse is still a failure.
          // Foreign progress (previous job on a reused runtime)
          // must never fail or advance this job: live mxj9937j and
          // mxjwnkha surfaced a previous job's byte-identical OOM
          // detail. An error payload is only this job's failure
          // when it carries this job_id; legacy error progress
          // without job_id is unowned and must never resurrect
          // another job's error. Non-error legacy progress is
          // still accepted for stage display.
          if (
            (prog.job_id && prog.job_id !== jobId) ||
            (prog.stage === "error" && prog.job_id !== jobId)
          ) {
            consecutiveDlErrors += 1;
            if (poll >= 2 && consecutiveDlErrors >= maxConsecutiveDlErrors) {
              throw new ColabMcpError(
                "COLAB_MCP_ERROR",
                "Colab progress.json belongs to a different job; refusing stale progress.",
              );
            }
            continue;
          }
          consecutiveDlErrors = 0;
          if (prog.stage === "error") {
            throw classifyCliError(
              prog.error || prog.message || "Colab worker failed.",
              1,
              { stage: prog.failed_stage || lastObservedStage || null },
            );
          }
          heartbeat.observe(prog);
          // Phase 3: remember the pipeline's Drive backup map so the
          // manifest merge below can attach file ids to entries.
          if (
            prog.drive_backup &&
            typeof prog.drive_backup === "object" &&
            !Array.isArray(prog.drive_backup)
          ) {
            lastDriveBackup = prog.drive_backup;
          }
          const modelTimingFields = sanitizeModelTimingsForLog(prog.model_timings);
          if (modelTimingFields) {
            lastModelTimingFields = mergeModelTimingFields(
              lastModelTimingFields,
              modelTimingFields,
            );
            // Log as soon as a model timing record is earned or
            // changes during polling, not only in the final poll
            // timing line: a reclaim mid-analyzing used to leave no
            // timing evidence at all. Identical polls dedupe.
            const signature = JSON.stringify(lastModelTimingFields);
            if (signature !== lastModelTimingSignature) {
              lastModelTimingSignature = signature;
              if (log && typeof log.info === "function") {
                log.info("colab_cli_model_timing", {
                  jobId,
                  vodId,
                  ...lastModelTimingFields,
                });
              }
              for (const model of ["whisper", "qwen"]) {
                const downloaded = lastModelTimingFields[`${model}DownloadedBytes`];
                const snapshot = lastModelTimingFields[`${model}SnapshotBytes`];
                if (
                  Number.isSafeInteger(downloaded) &&
                  Number.isSafeInteger(snapshot) &&
                  snapshot > 0 &&
                  downloaded > snapshot * 1.05
                ) {
                  const warnSignature = `${model}:${downloaded}:${snapshot}`;
                  if (!warnedByteMismatchSignatures.has(warnSignature)) {
                    warnedByteMismatchSignatures.add(warnSignature);
                    if (log && typeof log.warn === "function") {
                      log.warn("colab_cli_model_timing_bytes_mismatch", {
                        jobId,
                        vodId,
                        model,
                        downloadedBytes: downloaded,
                        snapshotBytes: snapshot,
                      });
                    }
                  }
                }
              }
            }
          }
          const sliceTimingFields = sanitizeSliceTimingForLog(prog.slice_timings);
          if (sliceTimingFields) {
            const slicesCompleted = Number.isSafeInteger(prog.slices_completed)
              ? prog.slices_completed
              : null;
            const slicesTotal = Number.isSafeInteger(prog.slices_total)
              ? prog.slices_total
              : null;
            const signature = JSON.stringify({
              slicesCompleted,
              slicesTotal,
              ...sliceTimingFields,
            });
            if (signature !== lastSliceTimingSignature) {
              lastSliceTimingSignature = signature;
              if (log && typeof log.info === "function") {
                log.info("colab_cli_slice_timing", {
                  jobId,
                  vodId,
                  slicesCompleted,
                  slicesTotal,
                  ...sliceTimingFields,
                });
              }
            }
          }
          // Phase 2: session record follows every successful poll, so a
          // restart can tell a detached live job from a dead one. The
          // heartbeat field is only patched when the poll carried one, so
          // a poll without heartbeat_at never clears the last known value.
          {
            const pollPatch = {
              last_seen_at: new Date().toISOString(),
              last_stage: typeof prog.stage === "string" ? prog.stage : null,
            };
            if (typeof prog.heartbeat_at === "string") {
              pollPatch.last_heartbeat_at = prog.heartbeat_at;
            }
            updateSessionRecordBestEffort(jobDir, pollPatch);
          }
          // A .done marker wins over staleness: a pipeline that finished
          // after a quiet gap completed, it did not die.
          if (prog.stage !== "done") {
            // Downloads keep succeeding but the pipeline has neither
            // updated its heartbeat nor changed percent/stage/message for
            // over 5 minutes: it stopped responding.
            const staleness = heartbeat.check();
            if (staleness.stale) {
              throw new ColabMcpError(
                "PIPELINE_TIMEOUT",
                `CLI (WSL) pipeline stopped responding: no heartbeat for ${staleness.minutes} minute${staleness.minutes === 1 ? "" : "s"} and no progress change while downloads kept succeeding. Retry the analysis to start a fresh runtime.`,
              );
            }
          }
          if (prog.stage) {
            if (prog.stage !== lastObservedStage) {
              if (log && typeof log.info === "function") {
                log.info("colab_cli_poll_stage", {
                  jobId,
                  vodId,
                  stage: prog.stage,
                  previousStage: lastObservedStage,
                });
              }
              lastObservedStage = prog.stage;
              lastPollStage = prog.stage;
            }
            // Phase 1 durability: when a poll observes a new stage, the
            // previous stage's artifact already exists on the runtime
            // (the pipeline writes it before the next progress write), so
            // download it now. Completed but unverified artifacts are
            // retried on the next poll; a failure never fails the job.
            // During analyzing the pipeline also rewrites qwen_raw.json
            // (complete=false) after every finished slice and reports
            // slices_completed in progress; pull that partial as soon
            // as it grows, or a reclaim loses every finished slice
            // (live job mxj1purn: 9m25s into analyzing, checkpoint
            // downloads still 1, whisper only).
            const stageOrder = ["transcribing", "analyzing", "validating", "done"];
            const stageIdx = stageOrder.indexOf(prog.stage);
            if (stageIdx >= 1) {
              const completed = [{ fileName: "whisper.json", stage: "transcribing" }];
              if (stageIdx >= 2) {
                completed.push({ fileName: "qwen_raw.json", stage: "analyzing" });
              } else if (prog.stage === "analyzing") {
                const entriesNow = readCheckpointManifest(fsApi, jobDir);
                const qwenEntry = manifestEntryFor(entriesNow, "qwen_raw.json");
                const recordedSlices =
                  qwenEntry && qwenEntry.verified === true && Number.isFinite(qwenEntry.slices_completed)
                    ? qwenEntry.slices_completed
                    : 0;
                let reportedSlices = Number.isFinite(prog.slices_completed)
                  ? prog.slices_completed
                  : null;
                if (reportedSlices === null && typeof prog.message === "string") {
                  const match = prog.message.match(/Qwen slice (\d+)\/\d+ done/);
                  if (match) reportedSlices = Number(match[1]);
                }
                if (reportedSlices !== null && reportedSlices > recordedSlices) {
                  completed.push({ fileName: "qwen_raw.json", stage: "analyzing" });
                }
              }
              if (stageIdx >= 3) {
                completed.push(
                  { fileName: "candidates.json", stage: "validating" },
                  { fileName: ".done", stage: "done" },
                  { fileName: "progress.json", stage: "done" },
                );
              }
              const entries = readCheckpointManifest(fsApi, jobDir);
              for (const item of completed) {
                const existing = manifestEntryFor(entries, item.fileName);
                // A verified partial qwen_raw.json never satisfies:
                // during analyzing it is only queued when progress
                // reports more finished slices than recorded, and at
                // validating/done the complete file must replace it.
                const satisfied =
                  existing &&
                  existing.verified &&
                  !(item.fileName === "qwen_raw.json" && existing.complete === false);
                if (satisfied) continue;
                if (item.fileName === "progress.json") {
                  // Already on disk at progressLocalPath: copy it into
                  // the output dir and record it, no extra download.
                  const dest = path.join(sliceOutputDir, "progress.json");
                  try {
                    fsApi.mkdirSync(sliceOutputDir, { recursive: true });
                    fsApi.writeFileSync(dest, fsApi.readFileSync(progressLocalPath));
                    recordVerifiedArtifact(fsApi, jobDir, "progress.json", dest, jobId, launchRuntimeId, lastDriveBackup["progress.json"] || null, { freshDownload: true });
                  } catch (err) {
                    if (log && typeof log.warn === "function") {
                      log.warn("colab_cli_checkpoint_download_failed", {
                        jobId,
                        vodId,
                        fileName: "progress.json",
                        error: redactSensitiveText(err.message),
                      });
                    }
                  }
                  continue;
                }
                await downloadAndRecordCheckpoint(item.fileName, item.stage, launchRuntimeId, lastDriveBackup[item.fileName] || null);
              }
            }
            const rawPercent = Number(prog.percent);
            // Polled percents never go backwards (first poll is 15% while
            // the launch emit is 35%) and never reach 100%: the download
            // (88) and import (94) phases still follow the pipeline.
            const clampedPercent = Math.min(
              85,
              Math.max(
                lastEmittedPercent,
                Number.isFinite(rawPercent) ? rawPercent : 50,
              ),
            );
            lastEmittedPercent = clampedPercent;
            emitProgress(jobId, vodId, {
              stage: `COLAB_${String(prog.stage).toUpperCase()}`,
              status: "RUNNING",
              percent: clampedPercent,
              message: `CLI (WSL): ${prog.message || prog.stage}`,
            });
          }
          if (prog.stage === "done") {
            pipelineDone = true;
            break;
          }
        }
      }

      pollEndedAt = monotonicNow();
      pollOutcome = pipelineDone ? "ok" : "error";
      if (!pipelineDone) {
        throw new ColabMcpError(
          "PIPELINE_TIMEOUT",
          `CLI (WSL) pipeline did not finish within ${maxPolls} polls.`,
        );
      }

      const finalDownloadStartedAt = monotonicNow();
      emitProgress(jobId, vodId, {
        stage: "COLAB_DOWNLOADING",
        status: "RUNNING",
        percent: 88,
        message: "CLI (WSL): downloading candidates, whisper, qwen, and .done...",
      });

      fsApi.mkdirSync(sliceOutputDir, { recursive: true });
      // Phase 2 free-space preflight before final download: the expected
      // output sizes come from the manifest; without one, a 64 MiB
      // estimate stands in (the outputs are small JSON).
      {
        const manifestEntries = readCheckpointManifest(fsApi, jobDir);
        const expectedBytes = manifestEntries.reduce(
          (sum, e) => sum + (e && Number.isFinite(e.bytes) ? e.bytes : 0),
          0,
        );
        assertFreeSpace(
          fsApi,
          jobDir,
          expectedBytes > 0 ? expectedBytes : 64 * 1024 * 1024,
        );
      }
      // Final download is a verification/repair pass against the durable
      // local copies: a local copy that exists and verifies against the
      // manifest (sha256 + JSON shape + job_id rules) is never
      // re-downloaded. Anything missing or unverifiable is downloaded
      // (up to 3 attempts, as before) and verified; a file that still
      // cannot be verified fails the job naming the artifact, with one
      // exception below for qwen_raw.json alone.
      const finalDownloadFailures = [];
      for (const fileName of ["candidates.json", "whisper.json", "qwen_raw.json", ".done", "progress.json"]) {
        const localPath = path.join(sliceOutputDir, fileName);
        const localChecked = verifyLocalArtifact(fsApi, jobDir, fileName, localPath, jobId);
        // A durable partial qwen_raw.json verifies against its own
        // manifest entry, but the pipeline is done: only the complete
        // file satisfies this pass.
        const localPartialQwen =
          fileName === "qwen_raw.json" &&
          localChecked.ok &&
          localChecked.qwenMeta &&
          !localChecked.qwenMeta.complete;
        if (localChecked.ok && !localPartialQwen) {
          recordVerifiedArtifact(fsApi, jobDir, fileName, localPath, jobId, launchRuntimeId, lastDriveBackup[fileName] || null);
          continue;
        }
        let lastDownloadError = localChecked.reason
          ? new Error(localChecked.reason)
          : null;
        let verified = false;
        for (let attempt = 0; attempt < 3; attempt += 1) {
          if (cancelState.canceled) return { canceled: true };
          const tempPath = `${localPath}.download.tmp`;
          try {
            await cli.download(
              sessionName,
              `/content/output/${fileName}`,
              tempPath,
              {
                onChild: trackChild,
                // This loop already allows 3 attempts per file; the
                // plain download must not multiply that to 9.
                maxAttempts: 1,
                isCanceled: () => cancelState.canceled,
              },
            );
            const checkedDownload = verifyLocalArtifact(fsApi, jobDir, fileName, tempPath, jobId, {
              skipManifestSha: true,
            });
            const stillPartial =
              fileName === "qwen_raw.json" &&
              checkedDownload.ok &&
              checkedDownload.qwenMeta &&
              !checkedDownload.qwenMeta.complete;
            if (checkedDownload.ok && !stillPartial) {
              fsApi.renameSync(tempPath, localPath);
              const recorded = recordVerifiedArtifact(
                fsApi,
                jobDir,
                fileName,
                localPath,
                jobId,
                launchRuntimeId,
                lastDriveBackup[fileName] || null,
                { freshDownload: true },
              );
              if (recorded) {
                verified = true;
                lastDownloadError = null;
                break;
              }
            }
            try {
              fsApi.unlinkSync(tempPath);
            } catch {
              // Temp already gone; the durable copy is untouched.
            }
            const checked = stillPartial
              ? { ok: false, reason: "qwen_raw.json is still partial (complete=false) after pipeline done" }
              : checkedDownload;
            lastDownloadError = new Error(
              `downloaded ${fileName} failed verification: ${checked.reason || "unknown reason"}`,
            );
          } catch (downloadErr) {
            try {
              fsApi.unlinkSync(tempPath);
            } catch {
              // Temp already gone; the durable copy is untouched.
            }
            lastDownloadError = downloadErr;
          }
          if (attempt < 2) await sleepFn(1000);
        }
        if (!verified) {
          finalDownloadFailures.push({ fileName, error: lastDownloadError });
        }
      }
      if (finalDownloadFailures.length > 0) {
        // Recovery: qwen_raw.json is provenance/checkpoint data, not an
        // import input. When candidates.json, whisper.json, .done and
        // progress.json (stage done) all verified locally, the pipeline
        // provably finished validate on the runtime (it writes those
        // after the complete qwen_raw.json), so a qwen_raw copy that
        // fails shape verification here is verifier drift or a corrupt
        // copy, never a reason to throw away a finished analysis
        // (live job mxj2srbr). Proceed to merge/import with a loud
        // warning; qwen_raw stays unrecorded in the manifest. Any other
        // artifact failure still fails the job.
        const onlyQwenFailed =
          finalDownloadFailures.length === 1 &&
          finalDownloadFailures[0].fileName === "qwen_raw.json";
        if (!onlyQwenFailed) {
          const { fileName, error: lastDownloadError } = finalDownloadFailures[0];
          // Preserve the classified cause (DNS, HTTP, session lost)
          // so the plain job message names it; the file name and the
          // full diagnostic stay in detail for logs.
          const code =
            lastDownloadError && lastDownloadError.code
              ? lastDownloadError.code
              : "COLAB_CLI_ERROR";
          throw new ColabMcpError(
            code,
            plainColabErrorMessage(code, { backend: "cli-wsl" }),
            {
              detail: `Colab output ${fileName} could not be downloaded and verified after 3 attempts: ${
                lastDownloadError
                  ? lastDownloadError.detail || lastDownloadError.message
                  : "unknown error"
              }`,
            },
          );
        }
        if (log && typeof log.warn === "function") {
          log.warn("colab_cli_qwen_raw_unverified_proceeding", {
            jobId,
            vodId,
            reason: redactSensitiveText(
              finalDownloadFailures[0].error
                ? finalDownloadFailures[0].error.message
                : "unknown error",
            ),
          });
        }
      }
      logStageTiming("download", finalDownloadStartedAt, "ok", {
        checkpointDownloads: checkpointDownloadCount,
      });
      if (cancelState.canceled) return { canceled: true };

      // Every output is verified locally, so the runtime has no further
      // role: release the T4 now instead of holding it idle through the
      // local merge/import. A failed stop leaves sessionReleased false
      // and the finally block retries it; pipeline.log capture on a
      // later merge/import failure is skipped only when the release
      // actually succeeded (the pipeline already finished and its
      // outputs are verified, so the log is diagnostic only).
      {
        const stopStartedAt = monotonicNow();
        sessionReleased = await stopSessionSafe(sessionName);
        logStageTiming("stop", stopStartedAt, sessionReleased ? "ok" : "error", {
          early: true,
        });
      }
      if (cancelState.canceled) return { canceled: true };

      emitProgress(jobId, vodId, {
        stage: "COLAB_IMPORTING",
        status: "RUNNING",
        percent: 94,
        message: "CLI (WSL): merging and importing Colab transcript...",
      });

      const pythonExe =
        paths.VENV_INTEL_PYTHON && fsApi.existsSync(paths.VENV_INTEL_PYTHON)
          ? paths.VENV_INTEL_PYTHON
          : "python";
      const mergedPath = path.join(jobDir, "colab_merged.json");

      await timedStage("merge", () =>
        runPythonWorker(
          spawnFn,
          pythonExe,
          [
            mergeScriptPath,
          path.join(jobDir, "colab_jobs"),
          "--vod-id",
          vodId,
          "-o",
            mergedPath,
          ],
          repoRoot,
          { timeoutMs: 300_000, onChild: trackChild },
        ),
      );
      if (cancelState.canceled) return { canceled: true };

      await timedStage("import", () =>
        runPythonWorker(
          spawnFn,
          pythonExe,
          [importScriptPath, mergedPath, "--job-dir", jobDir],
          repoRoot,
          { timeoutMs: 300_000, onChild: trackChild },
        ),
      );

      return { canceled: false, sessionName };
    } catch (err) {
      if (cancelState.canceled) return { canceled: true };
      // Skip the log capture when the session was already released after
      // a verified final download: it would only fail against a stopped
      // session and delay the error report.
      if (sessionReleased) throw err;
      try {
        await cli.download(
          sessionName,
          "/content/output/pipeline.log",
          path.join(jobDir, "pipeline.log"),
          { timeoutMs: 20_000, maxAttempts: 1 },
        );
        // Failure evidence: attach the runtime stderr tail so the
        // next failure is diagnosable from the log alone, and so a
        // stale progress detail can be checked against what this
        // job's pipeline actually printed.
        const tail = redactSensitiveText(
          fsApi
            .readFileSync(path.join(jobDir, "pipeline.log"), "utf8")
            .slice(-4000),
        );
        if (tail.trim()) {
          err.detail = `${err.detail || err.message || ""}\n--- pipeline.log tail ---\n${tail}`.trim();
          if (log && typeof log.error === "function") {
            log.error("colab_cli_pipeline_log_tail", { jobId, vodId, tail });
          }
        }
      } catch {
        // Best-effort log capture before session teardown
      }
      throw err;
    } finally {
      if (heartbeat) heartbeatTrackers.delete(heartbeat);
      cancelState.activeChild = null;
      if (pollStartedAt !== null) {
        logStageTiming(
          "poll",
          pollStartedAt,
          cancelState.canceled ? "canceled" : pollOutcome,
          {
            durationMs: (pollEndedAt || monotonicNow()) - pollStartedAt,
            pollCount,
            pollIntervalMs,
            checkpointDownloads: checkpointDownloadCount,
            checkpointDownloadMs: Math.round(checkpointDownloadMs),
            lastStage: lastPollStage,
            ...(lastModelTimingFields || {}),
          },
        );
      }
      if (!sessionReleased) {
        const stopStartedAt = monotonicNow();
        const stopped = await stopSessionSafe(sessionName);
        logStageTiming("stop", stopStartedAt, stopped ? "ok" : "error", {
          early: false,
        });
      }
    }
  }


  // Recovery for a job whose pipeline finished on the runtime but whose
  // final download verification failed (live job mxj2srbr: done stage
  // reached, candidates/whisper/.done/progress already local, only the
  // qwen_raw.json copy was rejected by a stale verifier whitelist).
  // On the next start for the same VOD, a recent FAILED cli-wsl job
  // whose import-critical artifacts verify locally is merged/imported
  // locally instead of paying a full Colab rerun. qwen_raw.json is not
  // required: it is provenance, and candidates/.done/progress(done)
  // prove the pipeline completed validate. The 24h window keeps a
  // deliberate re-analysis days later from silently resurrecting stale
  // candidates. Returns the recovered jobId, or null to start fresh.
  // Matching is by source file, not only vodId: re-importing the same
  // file mints a new vodId (live job mxj5f6s3 paid a full fresh run
  // because the old FAILED job carried the previous vodId). A match
  // needs the same vodId or the same normalized source path; when the
  // checkpoint recorded file size/mtime, the current file must still
  // carry that identity. Legacy checkpoints without identity that
  // match only by path additionally need the artifact duration to
  // agree with the known VOD duration when one is supplied.
  async function recoverLocalCompletedJob({ vodId, vodPath, durationSec }) {
    const cacheDir = paths.ANALYSIS_CACHE_DIR;
    const currentIdentity = sourceFileIdentity(fsApi, vodPath);
    let entries;
    try {
      entries = fsApi.readdirSync(cacheDir, { withFileTypes: true });
    } catch {
      return null;
    }
    let best = null;
    for (const entry of entries) {
      if (!entry.isDirectory() || !/^job_[A-Za-z0-9_-]+$/.test(entry.name)) continue;
      const jobDir = path.join(cacheDir, entry.name);
      let checkpoint;
      try {
        checkpoint = JSON.parse(
          fsApi.readFileSync(path.join(jobDir, "checkpoint.json"), "utf8"),
        );
      } catch {
        continue;
      }
      if (
        !checkpoint ||
        checkpoint.status !== "FAILED" ||
        checkpoint.backend !== "cli-wsl" ||
        checkpoint.job_id !== entry.name
      ) {
        continue;
      }
      const sameVodId = checkpoint.vod_id === vodId;
      const samePath = sameSourcePath(checkpoint.vod_path, vodPath);
      if (!sameVodId && !samePath) continue;
      const recordedSize = checkpoint.vod_file_size;
      const recordedMtime = checkpoint.vod_file_mtime_ms;
      if (Number.isFinite(recordedSize) || Number.isFinite(recordedMtime)) {
        if (
          (Number.isFinite(recordedSize) &&
            recordedSize !== currentIdentity.vod_file_size) ||
          (Number.isFinite(recordedMtime) &&
            recordedMtime !== currentIdentity.vod_file_mtime_ms)
        ) {
          continue;
        }
      }
      const createdMs = Date.parse(checkpoint.created_at || "");
      if (!Number.isFinite(createdMs) || Date.now() - createdMs > 24 * 60 * 60 * 1000) {
        continue;
      }
      const outputDir = path.join(jobDir, "colab_jobs", entry.name, "output");
      const artifactsOk = ["candidates.json", "whisper.json", ".done", "progress.json"].every(
        (fileName) =>
          verifyLocalArtifact(fsApi, jobDir, fileName, path.join(outputDir, fileName), entry.name, {
            skipManifestSha: true,
          }).ok,
      );
      if (!artifactsOk) continue;
      const legacyPathOnly =
        !sameVodId &&
        !Number.isFinite(recordedSize) &&
        !Number.isFinite(recordedMtime);
      if (legacyPathOnly && Number.isFinite(durationSec) && durationSec > 0) {
        let artifactDuration;
        try {
          const payload = JSON.parse(
            fsApi.readFileSync(path.join(outputDir, "candidates.json"), "utf8"),
          );
          artifactDuration = Number(payload && payload.total_duration_sec);
        } catch {
          artifactDuration = null;
        }
        if (
          !Number.isFinite(artifactDuration) ||
          Math.abs(artifactDuration - durationSec) > 1.0
        ) {
          continue;
        }
      }
      if (!best || createdMs > best.createdMs) {
        best = {
          jobId: entry.name,
          jobDir,
          createdMs,
          createdAt: checkpoint.created_at,
          matchedBy: sameVodId ? "vod_id" : "source_path",
        };
      }
    }
    if (!best) return null;
    const { jobId, jobDir, createdAt, matchedBy } = best;
    const cancelState = {
      canceled: false,
      activeChild: null,
      activeChildren: new Set(),
      sessionName: sanitizeSessionName(jobId),
      vodId,
    };
    activeJobs.set(jobId, cancelState);
    try {
      const repoRoot = paths.REPO_ROOT || path.resolve(__dirname, "..", "..");
      const pythonExe =
        paths.VENV_INTEL_PYTHON && fsApi.existsSync(paths.VENV_INTEL_PYTHON)
          ? paths.VENV_INTEL_PYTHON
          : "python";
      const mergedPath = path.join(jobDir, "colab_merged.json");
      const trackChild = (proc) => {
        cancelState.activeChild = proc;
        if (proc) cancelState.activeChildren.add(proc);
      };
      emitProgress(jobId, vodId, {
        stage: "COLAB_IMPORTING",
        status: "RUNNING",
        percent: 94,
        message: "CLI (WSL): recovering completed Colab analysis from local artifacts...",
      });
      await runPythonWorker(
        spawnFn,
        pythonExe,
        [
          path.join(repoRoot, "worker", "merge_colab_candidates.py"),
          path.join(jobDir, "colab_jobs"),
          "--vod-id",
          vodId,
          "-o",
          mergedPath,
        ],
        repoRoot,
        { timeoutMs: 300_000, onChild: trackChild },
      );
      await runPythonWorker(
        spawnFn,
        pythonExe,
        [path.join(repoRoot, "worker", "import_colab_transcript.py"), mergedPath, "--job-dir", jobDir],
        repoRoot,
        { timeoutMs: 300_000, onChild: trackChild },
      );
      if (log && typeof log.info === "function") {
        log.info("colab_cli_local_recovery_completed", { jobId, vodId, matchedBy });
      }
      reportJobOutcome({ jobId, vodId, vodPath, jobDir, createdAt });
      return jobId;
    } catch (err) {
      if (log && typeof log.warn === "function") {
        log.warn("colab_cli_local_recovery_failed", {
          jobId,
          vodId,
          error: redactSensitiveText(err.detail || err.message),
        });
      }
      return null;
    } finally {
      activeJobs.delete(jobId);
    }
  }

  async function startColabJob({ vodId, vodPath, durationSec, vlmModel, whisperModel }) {
    if (!vodId || !vodPath) {
      throw new Error("vodId and vodPath are required for Colab CLI analysis.");
    }
    const vlm = resolveJobVlmModel(vlmModel);
    const whisper = resolveJobWhisperModel(whisperModel);
    if (!fsApi.existsSync(vodPath)) {
      throw new Error(`VOD file not found: ${vodPath}`);
    }
    if (getActiveJobForVod(vodId) || startingVods.has(vodId)) {
      throw new ColabMcpError(
        "ALREADY_RUNNING",
        "A Colab analysis is already running for this VOD. Wait for it to finish or cancel it first.",
      );
    }
    startingVods.add(vodId);
    try {
      return await startColabJobGuarded({ vodId, vodPath, durationSec, vlmModel: vlm.key, whisperModel: whisper.key });
    } finally {
      startingVods.delete(vodId);
    }
  }

  async function startColabJobGuarded({ vodId, vodPath, durationSec, vlmModel, whisperModel }) {
    // Phase 2 per-VOD analysisOwner lock: a live local or other-backend
    // analysis for the same VOD rejects with ALREADY_RUNNING.
    if (typeof opts.checkAnalysisOwner === "function") {
      const owner = opts.checkAnalysisOwner(vodId);
      if (owner) throw buildAlreadyRunningError(owner, vodId);
    }
    const recoveredJobId = await recoverLocalCompletedJob({ vodId, vodPath, durationSec });
    if (recoveredJobId) return { ok: true, jobId: recoveredJobId, recovered: true };
    // Generate the job identity and register it BEFORE the first await: the
    // duration probe below yields, so a concurrent start for the same VOD
    // could otherwise slip past the guard above and collide on the jobId.
    const ts = Date.now();
    const jobId = `job_${vodId}_${ts.toString(36)}`;
    const jobDir = path.join(paths.ANALYSIS_CACHE_DIR, jobId);
    const createdAt = new Date().toISOString();
    const cancelState = {
      canceled: false,
      activeChild: null,
      activeChildren: new Set(),
      sessionName: sanitizeSessionName(jobId),
      vodId,
    };
    activeJobs.set(jobId, cancelState);
    try {
      await resolveSliceDurationSec({
        vodPath,
        durationSec,
        probeDurationSec: opts.probeDurationSec,
      });
      writeColabCheckpoint(fsApi, jobDir, {
        job_id: jobId,
        vod_id: vodId,
        vod_path: vodPath,
        ...sourceFileIdentity(fsApi, vodPath),
        status: "RUNNING",
        source: "colab",
        backend: "cli-wsl",
        analysis_owner: `colab:${jobId}`,
        created_at: createdAt,
      });
    } catch (err) {
      activeJobs.delete(jobId);
      throw err;
    }

    (async () => {
      // Phase 1 resume loop: only RUNTIME_CRASH triggers an automatic
      // resume, at most maxResumes times (default 2, matching the MCP
      // cap). A resume provisions a NEW session (side-<jobId>-r<N>),
      // re-uploads the video, re-installs deps, restores verified stage
      // artifacts, and launches with --resume-from-stage derived from
      // the manifest. Every other error fails immediately, as before.
      const maxResumes =
        Number.isFinite(opts.maxResumes) && opts.maxResumes >= 0
          ? opts.maxResumes
          : 2;
      let resumesUsed = 0;
      let result = null;
      let lastError = null;
      while (true) {
        const resumeStage =
          resumesUsed === 0
            ? "transcribe"
            : deriveResumeStage(readCheckpointManifest(fsApi, jobDir));
        try {
          result = await runSingleAttempt({
            jobId,
            vodId,
            vodPath,
            jobDir,
            cancelState,
            resumeStage,
            resumeAttempt: resumesUsed,
            vlmModel,
            whisperModel,
          });
          break;
        } catch (err) {
          if (cancelState.canceled) {
            result = { canceled: true };
            break;
          }
          if (err && err.code === "RUNTIME_CRASH" && resumesUsed < maxResumes) {
            resumesUsed += 1;
            const nextStage = deriveResumeStage(readCheckpointManifest(fsApi, jobDir));
            const skippedStages =
              nextStage === "validate"
                ? ["transcribing", "analyzing"]
                : nextStage === "analyze"
                  ? ["transcribing"]
                  : [];
            if (log && typeof log.info === "function") {
              log.info("colab_cli_resume_attempt", {
                jobId,
                vodId,
                attempt: resumesUsed,
                resumeStage: nextStage,
                // Planned skips only: if restore cannot land an
                // artifact, colab_cli_restore_effective_stage logs the
                // downgraded stage and its real skipped stages.
                plannedSkippedStages: skippedStages,
              });
            }
            if (cancelState.canceled) {
              result = { canceled: true };
              break;
            }
            continue;
          }
          // Only a final failure records lastError: a resume that later
          // succeeds must not leave a stale error for the post-loop
          // "if (lastError) throw" below to fail the completed job.
          lastError = err;
          break;
        }
      }

      try {
        if (result && result.canceled) {
          reportJobOutcome({
            jobId,
            vodId,
            vodPath,
            jobDir,
            createdAt,
            canceled: true,
          });
          return;
        }
        if (lastError) throw lastError;

        reportJobOutcome({ jobId, vodId, vodPath, jobDir, createdAt });
      } catch (err) {
        reportJobOutcome({ jobId, vodId, vodPath, jobDir, createdAt, error: err });
      } finally {
        activeJobs.delete(jobId);
      }
    })();

    return { ok: true, jobId };
  }

  /**
   * Phase 2 re-attach: resume polling a probe-confirmed live CLI session
   * after an app restart, using the session name from the session record
   * (re-derivable from the jobId). One attempt, no automatic resume: a
   * RUNTIME_CRASH fails FAILED and the manifest tells Retry where to
   * resume from. The caller must have run the probe confirmation first
   * (colabIpc does); this function re-checks the record and the owner
   * lock, then resumes polling the same session.
   */
  async function reattachColabJob({ jobId, vodId, vodPath } = {}) {
    if (typeof jobId !== "string" || !/^job_[A-Za-z0-9_-]+$/.test(jobId)) {
      throw new Error(`Invalid job ID: ${jobId}`);
    }
    if (isJobActive(jobId)) {
      throw new ColabMcpError(
        "ALREADY_RUNNING",
        "A Colab analysis is already running for this job. Wait for it to finish or cancel it first.",
      );
    }
    const jobDir = path.join(paths.ANALYSIS_CACHE_DIR, jobId);
    let checkpoint;
    try {
      checkpoint = JSON.parse(fsApi.readFileSync(path.join(jobDir, "checkpoint.json"), "utf8"));
    } catch {
      checkpoint = null;
    }
    const resolvedVodId = vodId || (checkpoint && checkpoint.vod_id) || null;
    const resolvedVodPath = vodPath || (checkpoint && checkpoint.vod_path) || null;
    if (!resolvedVodId || !resolvedVodPath) {
      throw new Error(
        `Cannot re-attach job ${jobId}: the checkpoint carries no VOD identity.`,
      );
    }
    if (!fsApi.existsSync(resolvedVodPath)) {
      throw new Error(`VOD file not found: ${resolvedVodPath}`);
    }
    const { record: session, error: sessionError } = readSessionRecord(fsApi, jobDir);
    if (!session) {
      throw new Error(
        `Cannot re-attach job ${jobId}: no usable session record (${sessionError || "missing"}). Jobs from before the session record existed cannot be re-attached.`,
      );
    }
    const sessionName =
      (typeof session.session_name === "string" && session.session_name) ||
      sanitizeSessionName(jobId);
    if (typeof opts.checkAnalysisOwner === "function") {
      const owner = opts.checkAnalysisOwner(resolvedVodId);
      if (owner && owner !== `colab:${jobId}`) {
        throw buildAlreadyRunningError(owner, resolvedVodId);
      }
    }
    const createdAt =
      (checkpoint && checkpoint.created_at) || new Date().toISOString();
    const cancelState = {
      canceled: false,
      activeChild: null,
      activeChildren: new Set(),
      sessionName,
      vodId: resolvedVodId,
    };
    activeJobs.set(jobId, cancelState);
    writeColabCheckpoint(fsApi, jobDir, {
      job_id: jobId,
      vod_id: resolvedVodId,
      vod_path: resolvedVodPath,
      status: "RUNNING",
      source: "colab",
      backend: "cli-wsl",
      analysis_owner: `colab:${jobId}`,
      created_at: createdAt,
    });

    (async () => {
      try {
        const result = await runSingleAttempt({
          jobId,
          vodId: resolvedVodId,
          vodPath: resolvedVodPath,
          jobDir,
          cancelState,
          resumeStage: "transcribe",
          resumeAttempt: 0,
          reattach: {
            sessionName,
            runtimeId: session.runtime_id || null,
          },
        });
        reportJobOutcome({
          jobId,
          vodId: resolvedVodId,
          vodPath: resolvedVodPath,
          jobDir,
          createdAt,
          canceled: !!(result && result.canceled),
        });
      } catch (err) {
        reportJobOutcome({
          jobId,
          vodId: resolvedVodId,
          vodPath: resolvedVodPath,
          jobDir,
          createdAt,
          error: err,
        });
      } finally {
        activeJobs.delete(jobId);
      }
    })();

    return { ok: true, jobId };
  }

  function getActiveJobForVod(vodId) {
    if (!vodId) return null;
    for (const [jobId, state] of activeJobs.entries()) {
      if (state && state.vodId === vodId) {
        return { jobId, vodId, backend: "cli-wsl" };
      }
    }
    return null;
  }

  // Any live job regardless of VOD, for the logout guard and the stale
  // RUNNING reconciliation (colabIpc / vodIpc read this, not renderer state).
  function getAnyActiveJob() {
    for (const [jobId, state] of activeJobs.entries()) {
      if (state) return { jobId, vodId: state.vodId, backend: "cli-wsl" };
    }
    return null;
  }

  // Per-job liveness for the stale RUNNING reconciliation: is THIS job
  // (not just any job) still running in this runner?
  function isJobActive(jobId) {
    return activeJobs.has(jobId);
  }

  function cancelColabJob(jobId) {
    const state = activeJobs.get(jobId);
    if (!state) return { ok: false, error: "No active Colab CLI job with that ID" };
    state.canceled = true;
    // Parallel uploads / overlapped install can have several CLI
    // children in flight: kill every tracked child, not only the last.
    const children = new Set(state.activeChildren || []);
    if (state.activeChild) children.add(state.activeChild);
    for (const child of children) {
      try {
        child.kill();
      } catch {
        // ignore kill error
      }
    }
    // Killing the local wsl.exe child does not kill the `colab` process
    // inside WSL: also pkill it there (m6). Best-effort: a cleanup
    // failure must not mask the cancel.
    if (cli && typeof cli.killSessionProcesses === "function") {
      try {
        const res = cli.killSessionProcesses(state.sessionName);
        if (res && typeof res.catch === "function") res.catch(() => {});
      } catch {
        // ignore cleanup error
      }
    }
    stopSessionSafe(state.sessionName).catch(() => {});
    return { ok: true };
  }

  async function cleanupAll() {
    const sessions = [...activeSessions];
    // Stops are independent: run them in parallel so quit cleanup does not
    // pay one 30s stop timeout per session in sequence.
    await Promise.allSettled(sessions.map((s) => stopSessionSafe(s)));
  }

  return {
    startColabJob,
    reattachColabJob,
    resetHeartbeatBaselines,
    cancelColabJob,
    cleanupAll,
    getActiveJobForVod,
    getAnyActiveJob,
    isJobActive,
  };
}

module.exports = {
  buildCliErrorHint,
  createColabCliRunner,
  deriveResumeStage,
  computeEffectiveResumeStage,
  readCheckpointManifest,
  writeCheckpointManifest,
  verifyArtifactObject,
  qwenCheckpointMeta,
  recordVerifiedArtifact,
  sanitizeModelTimingsForLog,
  mergeModelTimingFields,
  sanitizeSliceTimingForLog,
  restoreFromDrive,
  probeCliRuntimeState,
  CHECKPOINT_ARTIFACTS,
};
