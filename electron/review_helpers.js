'use strict';

/**
 * Review workspace and renderer handoff validation helpers.
 * Shared between Electron main process and test runner.
 */

const fs = require('fs');
const path = require('path');
const { Readable } = require('stream');
const { validateSubtitleCards } = require('../shared/subtitleUtils');
const { checkVodSource } = require('./vodMedia');

function createLogger(scope = 'electron', sink = console) {
  const isDebug = () => process.env.SIDE_DEBUG === '1' || String(process.env.SIDE_LOG_LEVEL || '').toUpperCase() === 'DEBUG';
  const format = (level, msg) => `${new Date().toISOString()} [${level}] [${scope}] ${msg}`;
  return {
    debug(msg, ...args) {
      if (isDebug()) sink.debug(format('DEBUG', msg), ...args);
    },
    info(msg, ...args) {
      sink.info(format('INFO', msg), ...args);
    },
    warn(msg, ...args) {
      sink.warn(format('WARN', msg), ...args);
    },
    error(msg, ...args) {
      sink.error(format('ERROR', msg), ...args);
    },
  };
}

// Visual brand invariants according to PRD.md and layout.json / typography.json
const BRAND_INVARIANTS = {
  canvas: { width: 1080, height: 1920, fps: 60.0 },
  layout: {
    topBandPx: 460,
    centerBandPx: 1000,
    bottomBandPx: 460,
  },
  watermark: {
    text: '[ SIDE ] • oX',
    font: 'Montserrat-Bold',
    fontSizePx: 38,
    anchorY: 428,
  },
  subtitle: {
    font: 'Bungee-Regular',
    fontSizePx: 54,
    outlineWidthPx: 6.0,
    anchorY: 1562,
    maxLineLength: 32,
  },
  audio: {
    targetLufs: -16.0,
    truePeakMaxDbfs: -2.5,
  },
};

/**
 * Validate review state data before saving.
 */
function validateReviewState(state) {
  if (!state || typeof state !== 'object') {
    throw new Error('Review state must be an object');
  }
  if (!state.job_id || typeof state.job_id !== 'string') {
    throw new Error('Review state requires a valid job_id');
  }
  if (!state.candidates || typeof state.candidates !== 'object') {
    throw new Error('Review state requires a candidates dictionary');
  }

  for (const [cid, c] of Object.entries(state.candidates)) {
    if (!c || typeof c !== 'object') {
      throw new Error(`Candidate entry ${cid} must be an object`);
    }
    const validStatuses = ['PENDING', 'APPROVED', 'REJECTED'];
    if (c.status && !validStatuses.includes(c.status)) {
      throw new Error(`Invalid status "${c.status}" for candidate ${cid}`);
    }
    if (c.trim_start_sec != null && (typeof c.trim_start_sec !== 'number' || c.trim_start_sec < 0)) {
      throw new Error(`Invalid trim_start_sec for candidate ${cid}`);
    }
    if (c.trim_end_sec != null && (typeof c.trim_end_sec !== 'number' || c.trim_end_sec <= (c.trim_start_sec || 0))) {
      throw new Error(`Invalid trim_end_sec for candidate ${cid}: must be greater than trim_start_sec`);
    }
    if (c.crop_offset_x != null && (typeof c.crop_offset_x !== 'number' || c.crop_offset_x < 0 || c.crop_offset_x > 1.0)) {
      throw new Error(`Invalid crop_offset_x for candidate ${cid}: must be between 0.0 and 1.0`);
    }
    if (Object.prototype.hasOwnProperty.call(c, 'subtitle_cards') && c.subtitle_cards !== undefined) {
      validateSubtitleCards(c.subtitle_cards);
    }
  }

  return true;
}

/**
 * Validate renderer handoff contract.
 * Ensures approved moments conform to render requirements and brand invariants.
 */
function validateHandoffContract(handoff, sourceMeta = null) {
  if (!handoff || typeof handoff !== 'object') {
    throw new Error('Handoff payload must be an object');
  }
  if (!handoff.job_id || typeof handoff.job_id !== 'string') {
    throw new Error('Handoff requires job_id');
  }
  if (!handoff.vod_id || typeof handoff.vod_id !== 'string') {
    throw new Error('Handoff requires vod_id');
  }
  if (!handoff.source_path || typeof handoff.source_path !== 'string') {
    throw new Error('Handoff requires source_path');
  }
  if (!Array.isArray(handoff.approved_candidates)) {
    throw new Error('Handoff requires approved_candidates array');
  }
  if (handoff.approved_candidates.length === 0) {
    throw new Error('Handoff must contain at least one approved candidate');
  }
  if (handoff.bgm_path != null) {
    validateBgmPathFormat(handoff.bgm_path);
  }

  const durationMax = sourceMeta?.duration || handoff.source_duration_sec || Infinity;

  handoff.approved_candidates.forEach((cand, idx) => {
    if (!cand.candidate_id) {
      throw new Error(`Candidate at index ${idx} missing candidate_id`);
    }
    if (typeof cand.trim_start_sec !== 'number' || cand.trim_start_sec < 0) {
      throw new Error(`Candidate ${cand.candidate_id} has invalid trim_start_sec (${cand.trim_start_sec})`);
    }
    if (typeof cand.trim_end_sec !== 'number' || cand.trim_end_sec <= cand.trim_start_sec) {
      throw new Error(`Candidate ${cand.candidate_id} has invalid trim_end_sec: must exceed trim_start_sec`);
    }
    const duration = cand.trim_end_sec - cand.trim_start_sec;
    if (duration < 1.0) {
      throw new Error(`Candidate ${cand.candidate_id} duration too short (${duration.toFixed(2)}s, minimum is 1.0s)`);
    }
    if (cand.trim_end_sec > durationMax + 0.5) {
      throw new Error(`Candidate ${cand.candidate_id} trim_end_sec exceeds source duration (${cand.trim_end_sec} > ${durationMax})`);
    }

    // Verify 9:16 layout parameters match brand invariants
    const crop = cand.crop_9_16 || {};
    const xOffset = crop.x_offset_pct ?? 0.5;
    if (typeof xOffset !== 'number' || xOffset < 0 || xOffset > 1.0) {
      throw new Error(`Candidate ${cand.candidate_id} has invalid crop x_offset_pct (${xOffset})`);
    }
    if (crop.top_band_px != null && crop.top_band_px !== BRAND_INVARIANTS.layout.topBandPx) {
      throw new Error(`Candidate ${cand.candidate_id} top_band_px must be ${BRAND_INVARIANTS.layout.topBandPx}`);
    }
    if (crop.center_band_px != null && crop.center_band_px !== BRAND_INVARIANTS.layout.centerBandPx) {
      throw new Error(`Candidate ${cand.candidate_id} center_band_px must be ${BRAND_INVARIANTS.layout.centerBandPx}`);
    }
    if (crop.bottom_band_px != null && crop.bottom_band_px !== BRAND_INVARIANTS.layout.bottomBandPx) {
      throw new Error(`Candidate ${cand.candidate_id} bottom_band_px must be ${BRAND_INVARIANTS.layout.bottomBandPx}`);
    }

    if (Object.prototype.hasOwnProperty.call(cand, 'subtitle_cards') && cand.subtitle_cards !== undefined) {
      if (!Array.isArray(cand.subtitle_cards)) {
        throw new Error(`Candidate ${cand.candidate_id} subtitle_cards must be an array`);
      }
      const maxFrames = Math.ceil(duration * BRAND_INVARIANTS.canvas.fps) + 1;
      let prevEndFrame = 0;
      const seenCardIds = new Set();
      for (let i = 0; i < cand.subtitle_cards.length; i++) {
        const sc = cand.subtitle_cards[i];
        if (!sc || typeof sc !== 'object') {
          throw new Error(`Candidate ${cand.candidate_id} subtitle_cards[${i}] must be an object`);
        }
        if (typeof sc.id !== 'string' || !sc.id.trim()) {
          throw new Error(`Candidate ${cand.candidate_id} subtitle_cards[${i}] missing valid id`);
        }
        if (seenCardIds.has(sc.id)) {
          throw new Error(`Candidate ${cand.candidate_id} has duplicate subtitle card id "${sc.id}"`);
        }
        seenCardIds.add(sc.id);
        if (typeof sc.text !== 'string' || !sc.text.trim()) {
          throw new Error(`Candidate ${cand.candidate_id} subtitle card "${sc.id}" has empty text`);
        }
        if (sc.source !== undefined && sc.source !== 'ai' && sc.source !== 'manual') {
          throw new Error(`Candidate ${cand.candidate_id} subtitle card "${sc.id}" has invalid source "${sc.source}"`);
        }
        if (!Number.isInteger(sc.startFrame) || sc.startFrame < 0) {
          throw new Error(`Candidate ${cand.candidate_id} subtitle card "${sc.id}" has invalid startFrame`);
        }
        if (!Number.isInteger(sc.endFrame) || sc.endFrame <= sc.startFrame || sc.endFrame > maxFrames) {
          throw new Error(`Candidate ${cand.candidate_id} subtitle card "${sc.id}" has invalid endFrame`);
        }
        if (sc.startFrame < prevEndFrame) {
          throw new Error(`Candidate ${cand.candidate_id} subtitle card "${sc.id}" overlaps previous card frames`);
        }
        prevEndFrame = sc.endFrame;
      }
    }
  });

  return true;
}

/**
 * Resolve media URL for the custom vod-media:// protocol.
 * Restricts resolution strictly to registered VODs or items inside mediaDir.
 */
function resolveMediaFile(urlStr, reg, mediaDir) {
  try {
    const parsed = new URL(urlStr);
    const host = parsed.hostname || parsed.host;

    if (host === 'vod') {
      const vodId = decodeURIComponent(parsed.pathname.replace(/^\/+/, ''));
      if (!vodId) return null;
      const vods = (reg && Array.isArray(reg.vods)) ? reg.vods : [];
      const match = vods.find((v) => v.id === vodId);
      if (!match) return null;
      const source = checkVodSource(match, { fs, mediaDir });
      return source.status === 'ok' ? source.path : null;
    }

    if (host === 'media') {
      const fileName = decodeURIComponent(parsed.pathname.replace(/^\/+/, ''));
      if (!fileName || fileName.includes('..') || path.isAbsolute(fileName)) {
        return null;
      }
      const target = path.join(mediaDir, fileName);
      const resolved = path.resolve(target);
      const base = path.resolve(mediaDir);
      if ((resolved.startsWith(base + path.sep) || resolved === base) && fs.existsSync(resolved)) {
        return resolved;
      }
      return null;
    }

    return null;
  } catch {
    return null;
  }
}

const MEDIA_MIME_TYPES = {
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.mov': 'video/quicktime',
  '.mkv': 'video/x-matroska',
  '.webm': 'video/webm',
  '.avi': 'video/x-msvideo',
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
};

function getMediaMimeType(filePath) {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  return MEDIA_MIME_TYPES[ext] || 'application/octet-stream';
}

function parseByteRange(rangeHeader, totalBytes) {
  if (!Number.isInteger(totalBytes) || totalBytes <= 0) return { invalid: true };
  const match = /^bytes=(\d*)-(\d*)$/i.exec(String(rangeHeader || '').trim());
  if (!match || (!match[1] && !match[2])) return { invalid: true };

  let start;
  let end;
  if (!match[1]) {
    const suffix = Number.parseInt(match[2], 10);
    if (!Number.isFinite(suffix) || suffix <= 0) return { invalid: true };
    start = Math.max(0, totalBytes - suffix);
    end = totalBytes - 1;
  } else {
    start = Number.parseInt(match[1], 10);
    end = match[2] ? Number.parseInt(match[2], 10) : totalBytes - 1;
  }

  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= totalBytes) {
    return { invalid: true };
  }
  const clampedEnd = Math.min(end, totalBytes - 1);
  if (clampedEnd < start) return { invalid: true };
  return { invalid: false, start, end: clampedEnd };
}

/**
 * Build the Electron 45+ protocol.handle callback for vod-media:// requests.
 * Enforces registry/mediaDir containment via resolveMediaFile and serves
 * explicit 200 / 206 Partial Content / 416 byte-range responses for HTML5 <video> seeking.
 */
function createMediaProtocolHandler({
  loadRegistry,
  mediaDir,
  resolveFile = resolveMediaFile,
  existsSyncFn = fs.existsSync,
  statSyncFn = fs.statSync,
  createReadStreamFn = fs.createReadStream,
  onError = (err) => console.error('[media-protocol]', err),
} = {}) {
  return (request) => {
    try {
      const reg = typeof loadRegistry === 'function' ? loadRegistry() : { version: 1, vods: [] };
      const resolved = resolveFile(request && request.url, reg, mediaDir);
      if (!resolved || !existsSyncFn(resolved)) {
        return new Response('Media file not found', { status: 404 });
      }
      const stat = statSyncFn(resolved);
      if (!stat || (typeof stat.isFile === 'function' && !stat.isFile())) {
        return new Response('Media file not found', { status: 404 });
      }

      const totalBytes = stat.size;
      const mimeType = getMediaMimeType(resolved);
      const rawRange =
        request && request.headers && typeof request.headers.get === 'function'
          ? request.headers.get('range')
          : request && request.headers && (request.headers.range || request.headers.Range);

      if (rawRange) {
        const parsed = parseByteRange(rawRange, totalBytes);
        if (parsed.invalid) {
          return new Response(null, {
            status: 416,
            headers: {
              'Accept-Ranges': 'bytes',
              'Content-Range': `bytes */${totalBytes}`,
            },
          });
        }
        const contentLength = parsed.end - parsed.start + 1;
        const stream = createReadStreamFn(resolved, { start: parsed.start, end: parsed.end });
        return new Response(Readable.toWeb(stream), {
          status: 206,
          headers: {
            'Accept-Ranges': 'bytes',
            'Content-Range': `bytes ${parsed.start}-${parsed.end}/${totalBytes}`,
            'Content-Length': String(contentLength),
            'Content-Type': mimeType,
          },
        });
      }

      const stream = createReadStreamFn(resolved);
      return new Response(Readable.toWeb(stream), {
        status: 200,
        headers: {
          'Accept-Ranges': 'bytes',
          'Content-Length': String(totalBytes),
          'Content-Type': mimeType,
        },
      });
    } catch (err) {
      onError(err);
      return new Response('Media protocol error', { status: 500 });
    }
  };
}

const DEFAULT_RENDER_ENGINE = 'ffmpeg';
const VALID_RENDER_ENGINES = ['ffmpeg', 'remotion'];
const VALID_RENDER_ENCODERS = ['auto', 'qsv', 'cpu'];
const ALLOWED_BGM_EXTENSIONS = ['.mp3', '.wav', '.flac', '.aac', '.m4a', '.ogg', '.opus'];

function validateBgmPathFormat(bgmPath) {
  if (typeof bgmPath !== 'string' || !bgmPath.trim()) {
    throw new Error('BGM file path must be a non-empty string');
  }
  const trimmed = bgmPath.trim();
  const ext = path.extname(trimmed).toLowerCase();
  if (!ALLOWED_BGM_EXTENSIONS.includes(ext)) {
    throw new Error(`Unsupported BGM audio format "${ext}". Allowed: ${ALLOWED_BGM_EXTENSIONS.join(', ')}`);
  }
  return trimmed;
}

function isSafeSegment(value) {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    !value.includes('..') &&
    !value.includes('/') &&
    !value.includes('\\') &&
    !path.isAbsolute(value)
  );
}

/**
 * Resolve a rendered MP4 path strictly within rendersRoot/<jobId>/.
 * Rejects traversal, separators, empty names, or non-.mp4 files.
 */
function resolveSafeRenderOutputPath(rendersRoot, jobId, filename) {
  if (!isSafeSegment(jobId)) {
    throw new Error(`Invalid job ID "${jobId}"`);
  }
  if (!isSafeSegment(filename) || path.basename(filename) !== filename || !filename.toLowerCase().endsWith('.mp4')) {
    throw new Error(`Invalid render output filename "${filename}"`);
  }
  const jobDir = path.resolve(rendersRoot, jobId);
  const resolved = path.resolve(jobDir, filename);
  if (!resolved.startsWith(jobDir + path.sep)) {
    throw new Error('Path traversal rejected for render output');
  }
  return resolved;
}

function extractFailedSevenGates(qaResult) {
  if (!qaResult || typeof qaResult !== 'object') return ['qa_result_missing'];
  const sevenGates = qaResult.seven_gates;
  if (sevenGates && typeof sevenGates === 'object') {
    return Object.entries(sevenGates)
      .filter(([, gate]) => !gate || gate.passed !== true)
      .map(([gateName, gate]) => `${gateName} (${gate && gate.status ? gate.status : 'FAIL'})`);
  }
  return qaResult.passed === true ? [] : ['overall_qa_failed'];
}

/**
 * Summarize orchestrator completed/render_finished payload without hiding QA failures.
 */
function buildRenderCompletionSummary(payload) {
  const renders = Array.isArray(payload && payload.renders) ? payload.renders : [];
  const normalized = renders.map((r) => {
    const qaPassed = Boolean(r && r.status === 'SUCCESS' && r.qa_passed === true);
    const failedGates = qaPassed ? [] : extractFailedSevenGates(r && r.qa_result);
    return {
      candidate_id: (r && r.candidate_id) || null,
      status: (r && r.status) || 'FAILED',
      output_path: (r && r.output_path) || null,
      filename: r && r.output_path ? path.basename(r.output_path) : null,
      encoder: (r && r.encoder) || null,
      engine: (r && r.engine) || null,
      bgm_applied: Boolean(r && r.bgm_applied),
      duration_sec: r && typeof r.duration_sec === 'number' ? r.duration_sec : null,
      qa_passed: qaPassed,
      qa_status: (r && r.qa_result && r.qa_result.status) || (qaPassed ? 'PASS' : 'FAIL'),
      failed_gates: failedGates,
      seven_gates: (r && r.qa_result && r.qa_result.seven_gates) || null,
    };
  });

  const passedCount = normalized.filter((r) => r.qa_passed).length;
  const failedCount = normalized.length - passedCount;
  const allPassed = normalized.length > 0 && failedCount === 0;

  return {
    renders: normalized,
    totalCount: normalized.length,
    passedCount,
    failedCount,
    allPassed,
    status: normalized.length === 0 ? 'QA_FAILED' : (allPassed ? 'COMPLETED' : 'QA_FAILED'),
  };
}

/**
 * Combine on-disk MP4 files with persisted render_results.json (fail-closed if QA record is absent).
 */
function enrichRenderOutputsWithResults(mp4Entries, renderResultsDoc) {
  const records = (renderResultsDoc && Array.isArray(renderResultsDoc.renders))
    ? renderResultsDoc.renders
    : [];
  const byFilename = new Map();
  for (const rec of records) {
    const key = rec && (rec.filename || (rec.output_path ? path.basename(rec.output_path) : null));
    if (key) byFilename.set(key, rec);
  }

  return (mp4Entries || []).map((entry) => {
    const rec = byFilename.get(entry.filename) || null;
    const qaPassed = Boolean(rec && rec.status === 'SUCCESS' && rec.qa_passed === true);
    const failedGates = rec
      ? (Array.isArray(rec.failed_gates) ? rec.failed_gates : (qaPassed ? [] : extractFailedSevenGates(rec.qa_result)))
      : ['unverified_missing_qa_record'];

    return {
      ...entry,
      candidate_id: (rec && rec.candidate_id) || null,
      status: (rec && rec.status) || 'UNVERIFIED',
      encoder: (rec && rec.encoder) || null,
      engine: (rec && rec.engine) || null,
      bgm_applied: Boolean(rec && rec.bgm_applied),
      qa_passed: qaPassed,
      qa_status: rec ? (rec.qa_status || (qaPassed ? 'PASS' : 'FAIL')) : 'UNVERIFIED',
      failed_gates: failedGates,
      seven_gates: (rec && rec.seven_gates) || (rec && rec.qa_result && rec.qa_result.seven_gates) || null,
      approved_export_eligible: qaPassed,
    };
  });
}

function canSaveApprovedRenderCopy(outputRecord) {
  return Boolean(outputRecord && outputRecord.status === 'SUCCESS' && outputRecord.qa_passed === true);
}

/**
 * Build child-process environment for render_orchestrator.py with REPO_ROOT on PYTHONPATH
 * without duplicating existing PYTHONPATH entries or clobbering parent env vars.
 */
function buildRenderWorkerEnv(baseEnv, repoRoot) {
  const root = path.resolve(repoRoot);
  const existing = (baseEnv && baseEnv.PYTHONPATH) ? String(baseEnv.PYTHONPATH).trim() : '';
  const entries = existing ? existing.split(path.delimiter).filter(Boolean) : [];
  const norm = (p) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
  const rootNorm = norm(root);
  const alreadyPresent = entries.some((entry) => norm(entry) === rootNorm);
  const pythonPath = alreadyPresent
    ? existing
    : (existing ? `${root}${path.delimiter}${existing}` : root);

  return {
    ...(baseEnv || {}),
    OMP_NUM_THREADS: '4',
    MKL_NUM_THREADS: '4',
    OPENBLAS_NUM_THREADS: '4',
    PYTHONUNBUFFERED: '1',
    PYTHONPATH: pythonPath,
  };
}

module.exports = {
  createLogger,
  BRAND_INVARIANTS,
  DEFAULT_RENDER_ENGINE,
  VALID_RENDER_ENGINES,
  VALID_RENDER_ENCODERS,
  ALLOWED_BGM_EXTENSIONS,
  validateBgmPathFormat,
  validateReviewState,
  validateHandoffContract,
  resolveMediaFile,
  createMediaProtocolHandler,
  resolveSafeRenderOutputPath,
  extractFailedSevenGates,
  buildRenderCompletionSummary,
  enrichRenderOutputsWithResults,
  canSaveApprovedRenderCopy,
  buildRenderWorkerEnv,
};
