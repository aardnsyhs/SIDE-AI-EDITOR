'use strict';

/**
 * Candidate Synthesizer for SIDE AI Review Workspace.
 * Merges multi-stage intelligence artifacts into reviewable candidate moments
 * while preserving original AI evidence bounds alongside user review edits.
 */

const {
  extractSpeechSegments,
  extractAcousticEvents,
  buildSubtitleCardsFromSpeech,
  cloneSubtitleCards,
} = require('./subtitleUtils');

function cloneSpeechSegment(seg) {
  const copy = { ...seg };
  if (Array.isArray(seg.words)) {
    copy.words = seg.words.map((w) => ({ ...w }));
  }
  return copy;
}

function resolveCandidateSubtitles(relatedSpeech, userReview) {
  const hasExplicitUserSubtitles = Boolean(
    userReview &&
    Object.prototype.hasOwnProperty.call(userReview, 'subtitle_cards') &&
    Array.isArray(userReview.subtitle_cards)
  );
  const subtitleCards = hasExplicitUserSubtitles
    ? cloneSubtitleCards(userReview.subtitle_cards)
    : buildSubtitleCardsFromSpeech(relatedSpeech);

  return {
    subtitle_cards: subtitleCards,
    has_custom_subtitles: hasExplicitUserSubtitles,
  };
}

function synthesizeCandidates(
  triageLedger,
  detailedEvidence,
  visualEvidence,
  reviewState = null,
  candidateHighlights = null
) {
  const candidates = [];
  const existingReviews = reviewState?.candidates || {};

  const speechSegments = extractSpeechSegments(detailedEvidence);
  const acousticEvents = extractAcousticEvents(detailedEvidence);

  function getSpeechInRange(start, end) {
    return speechSegments
      .filter((s) => s.start_sec < end && s.end_sec > start)
      .map(cloneSpeechSegment);
  }

  function getAcousticsInRange(start, end) {
    return acousticEvents
      .filter((a) => a.start_sec < end && a.end_sec > start)
      .map((a) => ({ ...a }));
  }

  // Path 0: Canonical Candidate Highlights (Phase 4 Slice 4A)
  const canonicalList = candidateHighlights?.candidates || visualEvidence?.candidate_highlights;
  if (Array.isArray(canonicalList) && canonicalList.length > 0) {
    for (const c of canonicalList) {
      const id = c.candidate_id || c.id;
      const userReview = existingReviews[id] || {};

      const winStart = c.window_start_sec ?? c.original_start_sec ?? 0.0;
      const winEnd = c.window_end_sec ?? c.original_end_sec ?? (winStart + 30.0);
      const coreStart = c.core_start_sec ?? winStart;
      const coreEnd = c.core_end_sec ?? winEnd;

      const rawConf = c.confidence ?? c.overall_confidence;
      const confidence = typeof rawConf === 'number' && !Number.isNaN(rawConf) ? rawConf : null;

      const rawScenario = c.scenario || c.scenario_type;
      const scenario = typeof rawScenario === 'string' && rawScenario.trim().length > 0 ? rawScenario.trim() : 'UNKNOWN';

      const rawScore = c.ranking_score;
      const ranking_score = typeof rawScore === 'number' && !Number.isNaN(rawScore) ? rawScore : (confidence ?? 0.0);

      const actualPreMargin = c.actual_pre_margin_sec != null
        ? Number(c.actual_pre_margin_sec)
        : Math.max(0.0, Math.round((coreStart - winStart) * 1000) / 1000);
      const actualPostMargin = c.actual_post_margin_sec != null
        ? Number(c.actual_post_margin_sec)
        : Math.max(0.0, Math.round((winEnd - coreEnd) * 1000) / 1000);

      const relatedSpeech = (c.speech_segments && c.speech_segments.length > 0)
        ? c.speech_segments.map(cloneSpeechSegment)
        : getSpeechInRange(winStart, winEnd);
      const relatedAcoustics = (c.acoustic_events && c.acoustic_events.length > 0)
        ? c.acoustic_events.map((a) => ({ ...a }))
        : getAcousticsInRange(winStart, winEnd);
      const subtitleState = resolveCandidateSubtitles(relatedSpeech, userReview);

      candidates.push({
        id,
        candidate_id: id,
        scenario,
        scenario_type: scenario,
        confidence,
        overall_confidence: confidence,
        ranking_score,
        concordance: c.concordance || 'DISCORDANT',

        // Window & context boundaries
        original_start_sec: winStart,
        original_end_sec: winEnd,
        original_duration: c.window_duration_sec ?? c.original_duration ?? (winEnd - winStart),
        core_start_sec: coreStart,
        core_end_sec: coreEnd,
        pre_context_sec: c.pre_context_sec ?? 0.0,
        post_context_sec: c.post_context_sec ?? 0.0,
        actual_pre_margin_sec: actualPreMargin,
        actual_post_margin_sec: actualPostMargin,

        // User trim bounds (defaulting to suggested trim or window)
        trim_start_sec: userReview.trim_start_sec ?? c.suggested_trim_in_sec ?? c.trim_start_sec ?? winStart,
        trim_end_sec: userReview.trim_end_sec ?? c.suggested_trim_out_sec ?? c.trim_end_sec ?? winEnd,
        crop_offset_x: userReview.crop_offset_x ?? c.suggested_crop_offset_x ?? c.crop_offset_x ?? 0.50,
        status: userReview.status || c.status || 'PENDING',
        notes: userReview.notes || c.notes || '',

        // Evidence and explainability
        trigger_reason: c.trigger_reason || '',
        reasoning_tags: c.reasoning_tags || [],
        limitations: c.limitations || [],
        speech_summary: c.speech_summary || '',
        speech_segments: relatedSpeech,
        acoustic_events: relatedAcoustics,
        subtitle_cards: subtitleState.subtitle_cards,
        has_custom_subtitles: subtitleState.has_custom_subtitles,
        provenance: c.provenance || { source: 'UNIFIED_CANDIDATE_SCORER_4A' },
      });
    }
  }
  // Path 1: Multimodal Correlated Moments Fallback (Slice 3B.3)
  else if (visualEvidence?.correlated_moments && visualEvidence.correlated_moments.length > 0) {
    for (const m of visualEvidence.correlated_moments) {
      const id = m.candidate_id || m.id || m.moment_id || `moment_${m.start_sec.toFixed(1)}_${m.end_sec.toFixed(1)}`;
      const userReview = existingReviews[id] || {};

      const rawConf = m.confidence ?? m.overall_confidence;
      const confidence = typeof rawConf === 'number' && !Number.isNaN(rawConf) ? rawConf : null;

      const rawScenario = m.scenario || m.scenario_type || m.primary_scenario;
      const scenario = typeof rawScenario === 'string' && rawScenario.trim().length > 0 ? rawScenario.trim() : 'UNKNOWN';

      const rawScore = m.ranking_score;
      const ranking_score = typeof rawScore === 'number' && !Number.isNaN(rawScore) ? rawScore : (confidence ?? 0.0);

      const relatedSpeech = getSpeechInRange(m.start_sec, m.end_sec);
      const relatedAcoustics = getAcousticsInRange(m.start_sec, m.end_sec);
      const subtitleState = resolveCandidateSubtitles(relatedSpeech, userReview);

      candidates.push({
        id,
        candidate_id: id,
        scenario,
        scenario_type: scenario,
        confidence,
        overall_confidence: confidence,
        ranking_score,
        concordance: m.concordance || 'CONCORDANT',
        original_start_sec: m.start_sec,
        original_end_sec: m.end_sec,
        original_duration: m.duration_sec || (m.end_sec - m.start_sec),
        core_start_sec: m.start_sec,
        core_end_sec: m.end_sec,
        pre_context_sec: 0.0,
        post_context_sec: 0.0,
        actual_pre_margin_sec: 0.0,
        actual_post_margin_sec: 0.0,
        trim_start_sec: userReview.trim_start_sec ?? m.start_sec,
        trim_end_sec: userReview.trim_end_sec ?? m.end_sec,
        crop_offset_x: userReview.crop_offset_x ?? 0.50,
        status: userReview.status || 'PENDING',
        notes: userReview.notes || '',
        speech_summary: m.speech_summary || '',
        speech_segments: relatedSpeech,
        acoustic_events: relatedAcoustics,
        subtitle_cards: subtitleState.subtitle_cards,
        has_custom_subtitles: subtitleState.has_custom_subtitles,
        reasoning_tags: m.reasoning ? [m.reasoning] : [],
        provenance: m.provenance || { source: 'MULTIMODAL_INTELLIGENCE' },
      });
    }
  }
  // Path 2: Coarse Triage Fallback (Slice 3B.1 / 3B.2)
  // Canonical ledger key is `intervals` (real Python producer shape, coarse_analyzer.py).
  // Legacy `triage_intervals` is supported for backward compatibility and is only
  // consulted when `intervals` is absent, so both keys are never double-counted.
  else {
    const realIntervals = Array.isArray(triageLedger?.intervals) ? triageLedger.intervals : null;
    const legacyIntervals = !realIntervals && Array.isArray(triageLedger?.triage_intervals) ? triageLedger.triage_intervals : null;
    const sourceIntervals = realIntervals || legacyIntervals;
    if (sourceIntervals && sourceIntervals.length > 0) {
      const isRealLedger = realIntervals === sourceIntervals;
      const INCLUDED_PRIORITIES = new Set(['P1_MULTIMODAL', 'P2A_DIALOGUE', 'P1_DENSE', 'P2_PACED']);
      const usedIds = new Set();
      let position = 0;
      for (const iv of sourceIntervals) {
        const startSec = Number(iv && iv.start_sec);
        const endSec = Number(iv && iv.end_sec);
        if (!Number.isFinite(startSec) || !Number.isFinite(endSec) || endSec <= startSec) continue;

        const priority = typeof (iv && iv.priority) === 'string' ? iv.priority : (iv ? iv.pacing_tier : undefined);
        if (!INCLUDED_PRIORITIES.has(priority)) continue;

        const idxValue = Number.isInteger(iv.index) ? iv.index : (Number.isInteger(iv.interval_idx) ? iv.interval_idx : position);
        let id = `iv_${idxValue}_${startSec.toFixed(1)}`;
        while (usedIds.has(id)) id = `${id}_x`;
        usedIds.add(id);
        position += 1;
        const userReview = existingReviews[id] || {};

        const rawConf = iv.heuristic_score;
        const confidence = typeof rawConf === 'number' && !Number.isNaN(rawConf) ? rawConf : null;

        const explicitScenario = typeof iv.scenario === 'string' && iv.scenario.trim().length > 0 ? iv.scenario.trim() : null;
        const scenario = explicitScenario
          || (isRealLedger ? 'UNKNOWN' : (priority === 'P1_DENSE' ? 'CONFRONTATION' : (priority === 'P2_PACED' ? 'AMBIENT_TRANSITION' : 'UNKNOWN')));

        const ranking_score = confidence ?? 0.0;

        const relatedSpeech = getSpeechInRange(startSec, endSec);
        const relatedAcoustics = getAcousticsInRange(startSec, endSec);
        const subtitleState = resolveCandidateSubtitles(relatedSpeech, userReview);

        candidates.push({
          id,
          candidate_id: id,
          scenario,
          scenario_type: scenario,
          confidence,
          overall_confidence: confidence,
          ranking_score,
          concordance: relatedSpeech.length > 0 ? 'CONCORDANT' : 'AUDIO_ONLY',
          original_start_sec: startSec,
          original_end_sec: endSec,
          original_duration: iv.duration_sec || (endSec - startSec),
          core_start_sec: startSec,
          core_end_sec: endSec,
          pre_context_sec: 0.0,
          post_context_sec: 0.0,
          actual_pre_margin_sec: 0.0,
          actual_post_margin_sec: 0.0,
          trim_start_sec: userReview.trim_start_sec ?? startSec,
          trim_end_sec: userReview.trim_end_sec ?? endSec,
          crop_offset_x: userReview.crop_offset_x ?? 0.50,
          status: userReview.status || 'PENDING',
          notes: userReview.notes || '',
          speech_segments: relatedSpeech,
          acoustic_events: relatedAcoustics,
          subtitle_cards: subtitleState.subtitle_cards,
          has_custom_subtitles: subtitleState.has_custom_subtitles,
          provenance: iv.provenance || { source: 'COARSE_TRIAGE' },
        });
      }
    }
  }

  // Sort candidates by ranking score descending (if present) or original start time ascending
  return candidates.sort((a, b) => {
    if (a.ranking_score !== undefined && b.ranking_score !== undefined && a.ranking_score !== b.ranking_score) {
      return b.ranking_score - a.ranking_score;
    }
    return a.original_start_sec - b.original_start_sec;
  });
}

module.exports = { synthesizeCandidates };
