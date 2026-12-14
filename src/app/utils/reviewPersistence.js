'use strict';

const { cloneSubtitleCards } = require('./subtitleUtils');

function buildReviewStatePayload(jobId, candidates) {
  const candidatesDict = {};
  for (const c of candidates || []) {
    if (!c || !c.id) continue;
    candidatesDict[c.id] = {
      status: c.status,
      trim_start_sec: c.trim_start_sec,
      trim_end_sec: c.trim_end_sec,
      crop_offset_x: c.crop_offset_x,
      notes: c.notes,
      hook_text: c.hook_text || '',
      ...(Array.isArray(c.beat_times_sec) ? { beat_times_sec: c.beat_times_sec.slice() } : {}),
      ...(Array.isArray(c.emphasis_words) ? { emphasis_words: c.emphasis_words.slice() } : {}),
      ...(Array.isArray(c.disabled_edit_markers) ? { disabled_edit_markers: c.disabled_edit_markers.slice() } : {}),
      ...(c.subtitle_style ? { subtitle_style: { ...c.subtitle_style } } : {}),
      ...(c.reference_toggles ? { reference_toggles: { ...c.reference_toggles } } : {}),
      ...(Array.isArray(c.custom_render_segments) ? { custom_render_segments: c.custom_render_segments.map((s) => ({ ...s })) } : {}),
      ...(c.has_custom_subtitles ? { subtitle_cards: cloneSubtitleCards(c.subtitle_cards || []) } : {}),
    };
  }
  return {
    version: 1,
    job_id: jobId,
    candidates: candidatesDict,
  };
}

// Coalesces rapid edits into single-flight sequential IPC writes per jobId so slow
// earlier requests can never overwrite newer edits, and callers can flush before export.
function createReviewPersistenceController({ saveFn, onStatusChange } = {}) {
  const jobs = new Map();

  function getOrCreateEntry(jobId) {
    let entry = jobs.get(jobId);
    if (!entry) {
      entry = {
        latestSeq: 0,
        savedSeq: 0,
        pendingSnapshot: null,
        inFlightPromise: null,
        dirtyCandidateRevs: new Map(),
      };
      jobs.set(jobId, entry);
    }
    return entry;
  }

  function emitStatus(jobId, state) {
    if (typeof onStatusChange === 'function') {
      onStatusChange({ jobId, ...state });
    }
  }

  function runLoop(jobId, entry) {
    if (entry.inFlightPromise) return entry.inFlightPromise;

    const promise = (async () => {
      try {
        while (entry.pendingSnapshot) {
          const snapshot = entry.pendingSnapshot;
          entry.pendingSnapshot = null;
          emitStatus(jobId, { status: 'SAVING', revision: snapshot.seq, error: null });

          try {
            if (typeof saveFn === 'function') {
              await saveFn(jobId, snapshot.payload);
            }
            entry.savedSeq = Math.max(entry.savedSeq, snapshot.seq);

            for (const [cid, dirtySeq] of entry.dirtyCandidateRevs.entries()) {
              if (dirtySeq <= snapshot.seq) {
                entry.dirtyCandidateRevs.delete(cid);
              }
            }

            // Only report SAVED when no newer edit was queued while this write ran.
            if (!entry.pendingSnapshot && snapshot.seq >= entry.latestSeq) {
              emitStatus(jobId, { status: 'SAVED', revision: snapshot.seq, error: null });
            }
          } catch (err) {
            emitStatus(jobId, {
              status: 'ERROR',
              revision: snapshot.seq,
              error: err && err.message ? err.message : 'Failed to save review state',
            });
            throw err;
          }
        }
      } finally {
        if (entry.inFlightPromise === promise) {
          entry.inFlightPromise = null;
        }
      }
    })();

    entry.inFlightPromise = promise;
    return promise;
  }

  function scheduleSave(jobId, candidates, editedCandidateId = null) {
    if (!jobId) return Promise.resolve({ ok: false, skipped: true });
    const entry = getOrCreateEntry(jobId);
    entry.latestSeq += 1;
    const seq = entry.latestSeq;
    if (editedCandidateId) {
      entry.dirtyCandidateRevs.set(editedCandidateId, seq);
    }
    entry.pendingSnapshot = {
      seq,
      payload: buildReviewStatePayload(jobId, candidates),
    };
    return runLoop(jobId, entry);
  }

  async function flush(jobId) {
    if (!jobId) return { ok: true, revision: 0 };
    const entry = jobs.get(jobId);
    if (!entry) return { ok: true, revision: 0 };

    while (entry.inFlightPromise || entry.pendingSnapshot) {
      if (entry.inFlightPromise) {
        await entry.inFlightPromise;
      }
      if (entry.pendingSnapshot) {
        await runLoop(jobId, entry);
      }
    }
    return { ok: true, revision: entry.savedSeq };
  }

  function getLatestRevision(jobId) {
    const entry = jobs.get(jobId);
    return entry ? entry.latestSeq : 0;
  }

  function getDirtyCandidateIds(jobId, minRevision = 0) {
    const entry = jobs.get(jobId);
    if (!entry) return new Set();
    const ids = new Set();
    for (const [cid, rev] of entry.dirtyCandidateRevs.entries()) {
      if (rev > minRevision) {
        ids.add(cid);
      }
    }
    return ids;
  }

  function hasPendingWork(jobId) {
    const entry = jobs.get(jobId);
    return Boolean(entry && (entry.inFlightPromise || entry.pendingSnapshot || entry.dirtyCandidateRevs.size > 0));
  }

  return {
    scheduleSave,
    flush,
    getLatestRevision,
    getDirtyCandidateIds,
    hasPendingWork,
  };
}

// Preserves user review fields on candidates edited after a load started so background
// analysis events or stale IPC fetches never clobber newer local subtitle/trim edits.
function mergeLoadedCandidatesWithLocalEdits(freshCandidates, currentCandidates, protectedCandidateIds) {
  if (!Array.isArray(freshCandidates)) return [];
  if (!protectedCandidateIds || protectedCandidateIds.size === 0 || !Array.isArray(currentCandidates)) {
    return freshCandidates;
  }

  const localById = new Map();
  for (const cand of currentCandidates) {
    if (cand && cand.id) localById.set(cand.id, cand);
  }

  return freshCandidates.map((fresh) => {
    if (!fresh || !protectedCandidateIds.has(fresh.id)) return fresh;
    const local = localById.get(fresh.id);
    if (!local) return fresh;
    return {
      ...fresh,
      status: local.status,
      trim_start_sec: local.trim_start_sec,
      trim_end_sec: local.trim_end_sec,
      crop_offset_x: local.crop_offset_x,
      notes: local.notes,
      hook_text: local.hook_text || '',
      beat_times_sec: Array.isArray(local.beat_times_sec) ? local.beat_times_sec.slice() : fresh.beat_times_sec,
      emphasis_words: Array.isArray(local.emphasis_words) ? local.emphasis_words.slice() : fresh.emphasis_words,
      disabled_edit_markers: Array.isArray(local.disabled_edit_markers) ? local.disabled_edit_markers.slice() : fresh.disabled_edit_markers,
      subtitle_style: local.subtitle_style ? { ...local.subtitle_style } : fresh.subtitle_style,
      reference_toggles: local.reference_toggles ? { ...local.reference_toggles } : fresh.reference_toggles,
      custom_render_segments: Array.isArray(local.custom_render_segments) ? local.custom_render_segments.map((s) => ({ ...s })) : fresh.custom_render_segments,
      subtitle_cards: cloneSubtitleCards(local.subtitle_cards || []),
      has_custom_subtitles: Boolean(local.has_custom_subtitles),
    };
  });
}

module.exports = {
  buildReviewStatePayload,
  createReviewPersistenceController,
  mergeLoadedCandidatesWithLocalEdits,
};
