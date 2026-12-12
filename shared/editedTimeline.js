'use strict';

const HOOK_DURATION_SEC = 1.5;
const DEAD_AIR_THRESHOLD_SEC = 0.6; // measured export: 7.88s silence/41.88s at 1.2s threshold
const DEAD_AIR_KEEP_SEC = 0.3;
const WORD_PAD_SEC = 0.2;
const SEAM_FADE_SEC = 0.0;

function round3(n) {
  return Math.round(n * 1000) / 1000;
}

function collectSpeechIntervals(subtitleCards, speechSegments, trimStart, trimEnd, padSec) {
  const raw = [];
  const addInterval = (s, e) => {
    if (typeof s !== 'number' || typeof e !== 'number' || !Number.isFinite(s) || !Number.isFinite(e)) return;
    const cs = Math.max(trimStart, s - padSec);
    const ce = Math.min(trimEnd, e + padSec);
    if (ce > cs + 0.01) raw.push([cs, ce]);
  };

  const cards = Array.isArray(subtitleCards) ? subtitleCards : [];
  for (const card of cards) {
    if (!card || typeof card !== 'object') continue;
    if (Array.isArray(card.words) && card.words.length > 0) {
      for (const w of card.words) {
        if (w) addInterval(w.start_sec, w.end_sec);
      }
    } else {
      addInterval(card.start_sec, card.end_sec);
    }
  }

  if (raw.length === 0 && Array.isArray(speechSegments)) {
    for (const seg of speechSegments) {
      if (!seg || typeof seg !== 'object') continue;
      if (Array.isArray(seg.words) && seg.words.length > 0) {
        for (const w of seg.words) {
          if (w) addInterval(w.start_sec, w.end_sec);
        }
      } else {
        addInterval(seg.start_sec, seg.end_sec);
      }
    }
  }

  if (raw.length === 0) return [];
  raw.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged = [raw[0].slice()];
  for (let i = 1; i < raw.length; i += 1) {
    const prev = merged[merged.length - 1];
    if (raw[i][0] <= prev[1] + 0.001) {
      prev[1] = Math.max(prev[1], raw[i][1]);
    } else {
      merged.push(raw[i].slice());
    }
  }
  return merged;
}

/**
 * Compute non-overlapping source segments after trimming dead-air silence gaps
 * (> thresholdSec) down to keepSec (split equally around speech boundaries).
 */
function computeDeadAirTrimmedSegments({
  trimStartSec,
  trimEndSec,
  subtitleCards = [],
  speechSegments = [],
  deadAirThresholdSec = DEAD_AIR_THRESHOLD_SEC,
  deadAirKeepSec = DEAD_AIR_KEEP_SEC,
  wordPadSec = WORD_PAD_SEC,
}) {
  const start = Math.max(0, Number(trimStartSec) || 0);
  const end = Math.max(start + 0.1, Number(trimEndSec) || start + 0.1);
  const speech = collectSpeechIntervals(subtitleCards, speechSegments, start, end, wordPadSec);
  if (speech.length === 0) {
    return [{ start_sec: round3(start), end_sec: round3(end) }];
  }

  // Note: collectSpeechIntervals already pads each speech interval by wordPadSec (0.2s),
  // so a gap > deadAirThresholdSec between unpadded speech leaves 2 * 0.2 = 0.4s total!
  const unpaddedThreshold = Math.max(0.05, deadAirThresholdSec - 2 * wordPadSec);
  const segments = [];
  let segStart = speech[0][0] - start <= deadAirThresholdSec ? start : Math.max(start, speech[0][0] - deadAirKeepSec / 2);
  let segEnd = speech[0][1];

  for (let i = 1; i < speech.length; i += 1) {
    const gap = speech[i][0] - segEnd;
    if (gap > unpaddedThreshold) {
      segments.push({ start_sec: round3(segStart), end_sec: round3(segEnd) });
      segStart = speech[i][0];
    }
    segEnd = Math.max(segEnd, speech[i][1]);
  }

  const tailGap = end - segEnd;
  const finalEnd = tailGap <= deadAirThresholdSec ? end : Math.min(end, segEnd + deadAirKeepSec / 2);
  segments.push({ start_sec: round3(segStart), end_sec: round3(Math.max(segStart + 0.05, finalEnd)) });
  return segments;
}

/**
 * Build the canonical edited timeline shared by preview playback, subtitle retiming, and export render.
 */
function buildEditedTimeline({
  trimStartSec = 0,
  trimEndSec = 30,
  coreStartSec = null,
  contextMissing = false,
  hookText = '',
  subtitleCards = [],
  speechSegments = [],
  customRenderSegments = null,
  seamFadeSec = SEAM_FADE_SEC,
}) {
  const safeTrimStart = Math.max(0, Number(trimStartSec) || 0);
  const safeTrimEnd = Math.max(safeTrimStart + 0.1, Number(trimEndSec) || safeTrimStart + 0.1);
  const cleanHook = typeof hookText === 'string' ? hookText.trim() : '';
  const hookDurationSec = cleanHook.length > 0 ? HOOK_DURATION_SEC : 0;

  const validCustom =
    Array.isArray(customRenderSegments) && customRenderSegments.length > 0
      ? customRenderSegments
          .filter(
            (s) =>
              s &&
              typeof s === 'object' &&
              typeof s.start_sec === 'number' &&
              typeof s.end_sec === 'number' &&
              s.end_sec > s.start_sec + 0.05,
          )
          .map((s) => ({ start_sec: round3(s.start_sec), end_sec: round3(s.end_sec) }))
      : null;

  const renderSegments =
    validCustom && validCustom.length > 0
      ? validCustom
      : computeDeadAirTrimmedSegments({
          trimStartSec: safeTrimStart,
          trimEndSec: safeTrimEnd,
          subtitleCards,
          speechSegments,
        });
  const isNonContiguous =
    renderSegments.length >= 2 &&
    renderSegments.some((s, i) => i > 0 && Math.abs(s.start_sec - renderSegments[i - 1].end_sec) > 0.05);

  const segments = [];
  let cursor = 0;
  if (hookDurationSec > 0) {
    segments.push({
      id: 'seg-hook',
      kind: 'HOOK',
      label: 'HOOK',
      edited_start_sec: 0,
      edited_end_sec: hookDurationSec,
      source_start_sec: round3(safeTrimStart),
      source_end_sec: round3(safeTrimStart),
      is_hook: true,
    });
    cursor = hookDurationSec;
  }

  const hasContextBoundary =
    !contextMissing &&
    typeof coreStartSec === 'number' &&
    Number.isFinite(coreStartSec) &&
    coreStartSec > safeTrimStart + 0.1 &&
    coreStartSec < safeTrimEnd;

  const renderSegOffsets = [];
  for (let idx = 0; idx < renderSegments.length; idx += 1) {
    const rs = renderSegments[idx];
    const overlapShift = idx > 0 && isNonContiguous ? seamFadeSec : 0;
    const segEditedStart = Math.max(hookDurationSec, round3(cursor - overlapShift));
    const segDur = Math.max(0, rs.end_sec - rs.start_sec);
    const segEditedEnd = round3(segEditedStart + segDur);
    renderSegOffsets.push({ ...rs, edited_start_sec: segEditedStart, edited_end_sec: segEditedEnd });

    if (hasContextBoundary && rs.start_sec < coreStartSec && rs.end_sec > coreStartSec) {
      const ctxDur = coreStartSec - rs.start_sec;
      const ctxEditedEnd = round3(segEditedStart + ctxDur);
      segments.push({
        id: `seg-ctx-${idx}`,
        kind: 'KONTEKS',
        label: 'KONTEKS',
        render_index: idx,
        edited_start_sec: segEditedStart,
        edited_end_sec: ctxEditedEnd,
        source_start_sec: rs.start_sec,
        source_end_sec: round3(coreStartSec),
        is_hook: false,
      });
      segments.push({
        id: `seg-core-${idx}`,
        kind: 'CORE',
        label: 'CORE',
        render_index: idx,
        edited_start_sec: ctxEditedEnd,
        edited_end_sec: segEditedEnd,
        source_start_sec: round3(coreStartSec),
        source_end_sec: rs.end_sec,
        is_hook: false,
      });
    } else {
      const isCtx = hasContextBoundary && rs.end_sec <= coreStartSec + 0.01;
      segments.push({
        id: `seg-${isCtx ? 'ctx' : 'core'}-${idx}`,
        kind: isCtx ? 'KONTEKS' : 'CORE',
        label: isCtx ? 'KONTEKS' : 'CORE',
        render_index: idx,
        edited_start_sec: segEditedStart,
        edited_end_sec: segEditedEnd,
        source_start_sec: rs.start_sec,
        source_end_sec: rs.end_sec,
        is_hook: false,
      });
    }
    cursor = segEditedEnd;
  }

  const totalEditedSec = round3(cursor);
  const rawTotalSec = round3(safeTrimEnd - safeTrimStart);
  const keptSourceSec = renderSegments.reduce((acc, s) => acc + (s.end_sec - s.start_sec), 0);
  const trimmedDeadAirSec = round3(Math.max(0, rawTotalSec - keptSourceSec));

  // Retime subtitle cards to edited timeline (monotonic, shifted past hook + dead-air trims)
  const editedSubtitleCards = [];
  const cards = Array.isArray(subtitleCards) ? subtitleCards : [];
  for (const seg of renderSegOffsets) {
    for (const card of cards) {
      if (!card || typeof card !== 'object') continue;
      const cStart = Number(card.start_sec);
      const cEnd = Number(card.end_sec);
      if (!Number.isFinite(cStart) || !Number.isFinite(cEnd)) continue;
      if (cEnd <= seg.start_sec || cStart >= seg.end_sec) continue;
      const relStart = round3(seg.edited_start_sec + Math.max(0, cStart - seg.start_sec));
      const relEnd = round3(seg.edited_start_sec + Math.min(seg.end_sec - seg.start_sec, cEnd - seg.start_sec));
      if (relEnd <= relStart) continue;
      const nextCard = {
        ...card,
        start_sec: relStart,
        end_sec: relEnd,
      };
      if (Array.isArray(card.words)) {
        nextCard.words = card.words
          .filter((w) => w && Number.isFinite(w.start_sec) && Number.isFinite(w.end_sec))
          .map((w) => ({
            ...w,
            start_sec: round3(seg.edited_start_sec + Math.max(0, w.start_sec - seg.start_sec)),
            end_sec: round3(seg.edited_start_sec + Math.min(seg.end_sec - seg.start_sec, w.end_sec - seg.start_sec)),
          }));
      }
      editedSubtitleCards.push(nextCard);
    }
  }
  editedSubtitleCards.sort((a, b) => a.start_sec - b.start_sec || a.end_sec - b.end_sec);
  for (let i = 1; i < editedSubtitleCards.length; i += 1) {
    if (editedSubtitleCards[i].start_sec < editedSubtitleCards[i - 1].start_sec) {
      editedSubtitleCards[i].start_sec = round3(editedSubtitleCards[i - 1].start_sec + 0.001);
      editedSubtitleCards[i].end_sec = Math.max(editedSubtitleCards[i].end_sec, round3(editedSubtitleCards[i].start_sec + 0.01));
    }
  }

  return {
    hookText: cleanHook,
    hookDurationSec,
    segments,
    render_segments: renderSegments,
    renderSegOffsets,
    editedSubtitleCards,
    totalEditedSec,
    trimmedDeadAirSec,
    isNonContiguous,
  };
}

function editedTimeToSourceTime(timeline, editedSec) {
  if (!timeline || !Array.isArray(timeline.segments) || timeline.segments.length === 0) {
    return { sourceSec: Math.max(0, editedSec || 0), segment: null, isHook: false, isContext: false };
  }
  const t = Math.max(0, Math.min(timeline.totalEditedSec || 0, Number(editedSec) || 0));
  for (const seg of timeline.segments) {
    if (t <= seg.edited_end_sec + 0.0005 || seg === timeline.segments[timeline.segments.length - 1]) {
      if (seg.is_hook) {
        return { sourceSec: seg.source_start_sec, segment: seg, isHook: true, isContext: false };
      }
      const offset = Math.max(0, t - seg.edited_start_sec);
      return {
        sourceSec: round3(Math.min(seg.source_end_sec, seg.source_start_sec + offset)),
        segment: seg,
        isHook: false,
        isContext: seg.kind === 'KONTEKS',
      };
    }
  }
  const last = timeline.segments[timeline.segments.length - 1];
  return { sourceSec: last.source_end_sec, segment: last, isHook: Boolean(last.is_hook), isContext: last.kind === 'KONTEKS' };
}

function sourceTimeToEditedTime(timeline, sourceSec) {
  if (!timeline || !Array.isArray(timeline.segments) || timeline.segments.length === 0) {
    return Math.max(0, Number(sourceSec) || 0);
  }
  const s = Number(sourceSec) || 0;
  for (const seg of timeline.segments) {
    if (seg.is_hook) continue;
    if (s >= seg.source_start_sec - 0.001 && s <= seg.source_end_sec + 0.001) {
      return round3(seg.edited_start_sec + Math.max(0, s - seg.source_start_sec));
    }
    if (s < seg.source_start_sec) {
      return seg.edited_start_sec;
    }
  }
  return timeline.totalEditedSec;
}

function splitRenderSegmentAt(timeline, editedSec, minPartSec = 0.4) {
  if (!timeline || !Array.isArray(timeline.renderSegOffsets)) return null;
  const mapped = editedTimeToSourceTime(timeline, editedSec);
  if (mapped.isHook) return null;
  const srcT = mapped.sourceSec;
  const next = [];
  let didSplit = false;
  for (const rs of timeline.render_segments) {
    if (!didSplit && srcT > rs.start_sec + minPartSec && srcT < rs.end_sec - minPartSec) {
      next.push({ start_sec: rs.start_sec, end_sec: round3(srcT) });
      next.push({ start_sec: round3(srcT), end_sec: rs.end_sec });
      didSplit = true;
    } else {
      next.push({ ...rs });
    }
  }
  return didSplit ? next : null;
}

function deleteRenderSegmentAt(renderSegments, renderIndex) {
  if (!Array.isArray(renderSegments) || renderSegments.length <= 1) return null;
  if (renderIndex < 0 || renderIndex >= renderSegments.length) return null;
  return renderSegments.filter((_, idx) => idx !== renderIndex).map((s) => ({ ...s }));
}

module.exports = {
  HOOK_DURATION_SEC,
  DEAD_AIR_THRESHOLD_SEC,
  DEAD_AIR_KEEP_SEC,
  WORD_PAD_SEC,
  SEAM_FADE_SEC,
  computeDeadAirTrimmedSegments,
  buildEditedTimeline,
  editedTimeToSourceTime,
  sourceTimeToEditedTime,
  splitRenderSegmentAt,
  deleteRenderSegmentAt,
};
