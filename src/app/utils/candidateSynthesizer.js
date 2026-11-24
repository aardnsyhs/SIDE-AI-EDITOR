/**
 * Candidate Synthesizer for SIDE AI Review Workspace.
 * Merges multi-stage intelligence artifacts into reviewable candidate moments
 * while preserving original AI evidence bounds alongside user review edits.
 */

export function synthesizeCandidates(triageLedger, detailedEvidence, visualEvidence, reviewState = null) {
  const candidates = [];
  const existingReviews = reviewState?.candidates || {};

  const speechSegments = detailedEvidence?.speech_segments || [];
  const acousticEvents = detailedEvidence?.acoustic_events || [];

  // Helper to find speech segments in time range
  function getSpeechInRange(start, end) {
    return speechSegments.filter((s) => s.start_sec <= end && s.end_sec >= start);
  }

  // Helper to find acoustic events in time range
  function getAcousticsInRange(start, end) {
    return acousticEvents.filter((a) => a.start_sec <= end && a.end_sec >= start);
  }

  // Path 1: Multimodal Correlated Moments (Slice 3B.3)
  if (visualEvidence?.correlated_moments && visualEvidence.correlated_moments.length > 0) {
    for (const m of visualEvidence.correlated_moments) {
      const id = m.moment_id || `moment_${m.start_sec.toFixed(1)}_${m.end_sec.toFixed(1)}`;
      const userReview = existingReviews[id] || {};

      const relatedSpeech = getSpeechInRange(m.start_sec, m.end_sec);
      const relatedAcoustics = getAcousticsInRange(m.start_sec, m.end_sec);

      candidates.push({
        id,
        scenario: m.scenario_type || 'CONFRONTATION',
        confidence: m.overall_confidence ?? 0.8,
        concordance: m.concordance || 'CONCORDANT',
        original_start_sec: m.start_sec,
        original_end_sec: m.end_sec,
        original_duration: m.duration_sec || (m.end_sec - m.start_sec),
        // User adjustable fields (defaulting to AI bounds)
        trim_start_sec: userReview.trim_start_sec ?? m.start_sec,
        trim_end_sec: userReview.trim_end_sec ?? m.end_sec,
        crop_offset_x: userReview.crop_offset_x ?? 0.50,
        status: userReview.status || 'PENDING',
        notes: userReview.notes || '',
        // Evidence attachments
        speech_segments: relatedSpeech,
        acoustic_events: relatedAcoustics,
        provenance: m.provenance || { source: 'MULTIMODAL_INTELLIGENCE' },
      });
    }
  }
  // Path 2: Fallback to Detailed Evidence or Coarse Triage (Slice 3B.1 / 3B.2)
  else if (triageLedger?.triage_intervals && triageLedger.triage_intervals.length > 0) {
    const candidateIntervals = triageLedger.triage_intervals.filter((iv) => iv.pacing_tier === 'P1_DENSE' || iv.pacing_tier === 'P2_PACED');
    for (const iv of candidateIntervals) {
      const id = `iv_${iv.interval_idx}_${iv.start_sec.toFixed(1)}`;
      const userReview = existingReviews[id] || {};

      const relatedSpeech = getSpeechInRange(iv.start_sec, iv.end_sec);
      const relatedAcoustics = getAcousticsInRange(iv.start_sec, iv.end_sec);

      candidates.push({
        id,
        scenario: iv.pacing_tier === 'P1_DENSE' ? 'CONFRONTATION' : 'AMBIENT_TRANSITION',
        confidence: iv.heuristic_score ?? 0.75,
        concordance: relatedSpeech.length > 0 ? 'CONCORDANT' : 'AUDIO_ONLY',
        original_start_sec: iv.start_sec,
        original_end_sec: iv.end_sec,
        original_duration: iv.duration_sec || (iv.end_sec - iv.start_sec),
        trim_start_sec: userReview.trim_start_sec ?? iv.start_sec,
        trim_end_sec: userReview.trim_end_sec ?? iv.end_sec,
        crop_offset_x: userReview.crop_offset_x ?? 0.50,
        status: userReview.status || 'PENDING',
        notes: userReview.notes || '',
        speech_segments: relatedSpeech,
        acoustic_events: relatedAcoustics,
        provenance: iv.provenance || { source: 'COARSE_TRIAGE' },
      });
    }
  }

  // Sort candidates by original start time ascending
  return candidates.sort((a, b) => a.original_start_sec - b.original_start_sec);
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { synthesizeCandidates };
}
