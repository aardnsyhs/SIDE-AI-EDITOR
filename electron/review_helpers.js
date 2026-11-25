'use strict';

/**
 * Review workspace and renderer handoff validation helpers.
 * Shared between Electron main process and test runner.
 */

const fs = require('fs');
const path = require('path');
const { validateSubtitleCards } = require('../src/app/utils/subtitleUtils');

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
      if (match && match.storedPath && fs.existsSync(match.storedPath)) {
        return path.resolve(match.storedPath);
      }
      return null;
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

module.exports = {
  BRAND_INVARIANTS,
  validateReviewState,
  validateHandoffContract,
  resolveMediaFile,
};
