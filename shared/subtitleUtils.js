'use strict';

const MIN_CARD_DURATION_SEC = 0.1;
const MIN_INTERSECTION_SEC = 0.05;
const EPSILON = 1e-6;
const WORD_EPSILON = 1e-3;
const TARGET_WORDS_PER_CARD = 4;
const MIN_WORDS_PER_CARD = 3;
const MAX_WORDS_PER_CARD = 6;
// Pause-aware card grouping (subtitle sync): a card must never span a
// speech pause. Fixed-count grouping alone put post-pause words on a card
// that activates at the pre-pause words, so those words were readable up
// to a pause-length (plus the pre-pause words) before they were spoken --
// subtitles visibly ahead of the voice. Whisper segments only split at
// gaps > 1.0s (worker/colab_pipeline.py build_speech_segments), so pauses
// under that stayed inside one segment and inside one card. Break phrases
// at inter-word gaps over PAUSE_BREAK_GAP_SEC, and after a word whose
// duration is over PAUSE_ABSORBED_WORD_SEC: DTW word timings are
// contiguous, so a pause is often absorbed into the preceding word's end
// instead of appearing as a gap.
const PAUSE_BREAK_GAP_SEC = 0.4;
const PAUSE_ABSORBED_WORD_SEC = 0.8;
const VALID_SOURCES = new Set(['ai', 'manual']);

// Card display-end contract (live defect: a card stayed on screen ~20s
// across silence, then ~11s had no captions). A card's stored end_sec is
// not trusted as its display end for AI cards: DTW timings absorb a
// following pause into the last word's end (segment-final words have no
// next word, so the pause-break grouping never sees it), wordless
// segments spread cards proportionally over a silence tail, and legacy
// persisted cards may carry an end far past their last word. Display
// end is therefore capped at the last word's effective end plus a small
// hold. "Effective" caps one word's display duration at
// PAUSE_ABSORBED_WORD_SEC, the same threshold grouping already treats
// as an absorbed pause. Silence after the cap shows no caption, which
// is correct. Manual cards are exempt: their timing is the user's
// explicit edit and is authoritative in preview and export alike.
// Mirrored in worker/import_colab_transcript.py; keep both in sync.
const CARD_END_HOLD_SEC = 0.25;
const MAX_WORD_DISPLAY_SEC = PAUSE_ABSORBED_WORD_SEC;
// Wordless AI cards have no trustworthy speech timing, so their display
// duration is capped per token (builder) with a floor at consumption
// time so short hand-checked cards are not cut early.
const WORDLESS_MAX_SEC_PER_WORD = 1.0;
const WORDLESS_MIN_DISPLAY_SEC = 2.5;
// Legacy Whisper DTW bias shift. The worker now sanitizes word times
// and runs energy-onset forced alignment after Whisper unload, storing
// the measured onset offset as subtitle_timing provenance; words/cards
// carrying that measured correction (timing_source energy_onset or
// measured_offset, alignment_status ALIGNED, or card timing_corrected)
// must NOT be shifted again. This blind +150ms shift remains only as
// the fallback for legacy cards with no measured provenance. Manual
// cards are exempt: their timing is the user's explicit edit.
// Mirrored in worker/import_colab_transcript.py; keep both in sync.
const WHISPER_TIMESTAMP_BIAS_SEC = 0.15;
const MIN_WORD_DURATION_SEC = 0.02;
// Drag-to-shift snap: a dragged card start within this distance of a
// speech onset (word start / segment start) snaps onto it.
const SNAP_THRESHOLD_SEC = 0.25;
// Hook kinetic typography SSOT: per-word pop/slide during the hook
// segment. The live preview (CropGuide916) animates from these values
// and the export payload carries them verbatim (hook_kinetic +
// hook_words) so the ASS builder renders the same timing: word i
// starts at i * wordStaggerMs, pops from popFromScalePct through
// popOvershootScalePct to 100% over popMs while sliding up slideUpPx
// and fading in over fadeMs. Mirrored in scripts/typography_utils.py;
// keep both in sync.
const HOOK_KINETIC = Object.freeze({
  wordStaggerMs: 90,
  popMs: 160,
  popFromScalePct: 60,
  popOvershootScalePct: 112,
  slideUpPx: 36,
  fadeMs: 120,
});

function wordConfidence(w) {
  if (!w || typeof w !== 'object') return null;
  for (const key of ['confidence', 'token_probability']) {
    const v = Number(w[key]);
    if (w[key] !== undefined && Number.isFinite(v) && v >= 0 && v <= 1) return v;
  }
  return null;
}

function cardTimingCorrected(card) {
  if (!card || typeof card !== 'object') return false;
  if (card.timing_corrected === true) return true;
  const prov = card.subtitle_timing;
  return Boolean(prov && typeof prov === 'object' && prov.timing_corrected === true);
}

// Display shift for one AI word/card: 0 when measured alignment already
// corrected it, the legacy bias otherwise.
function wordTimingShiftSec(card, word) {
  if (cardTimingCorrected(card)) return 0;
  if (word && (word.timing_source === 'energy_onset' || word.timing_source === 'measured_offset')) return 0;
  if (word && word.alignment_status === 'ALIGNED') return 0;
  return WHISPER_TIMESTAMP_BIAS_SEC;
}

// Sanitize timed words to monotonic, non-overlapping timing, mirroring
// worker/colab_pipeline.py sanitize_timed_words: drop invalid and
// degenerate (<20ms) words, duplicate starts, and same-text overlap
// duplicates (keeping higher confidence/longer); split remaining
// different-word overlaps at the midpoint, dropping a contained word
// that cannot keep the minimum duration.
function sanitizeTimedWords(words) {
  if (!Array.isArray(words)) return [];
  const candidates = [];
  words.forEach((raw, index) => {
    if (!raw || typeof raw.word !== 'string' || !raw.word.trim()) return;
    const start = roundSec(Number(raw.start_sec));
    const end = roundSec(Number(raw.end_sec));
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0) return;
    if (end - start < MIN_WORD_DURATION_SEC - WORD_EPSILON) return;
    candidates.push({ index, word: { ...raw, word: raw.word.trim(), start_sec: start, end_sec: end } });
  });
  candidates.sort((a, b) => a.word.start_sec - b.word.start_sec || a.word.end_sec - b.word.end_sec || a.index - b.index);
  const rank = (item) => {
    const conf = wordConfidence(item.word);
    return [conf === null ? -1 : conf, item.word.end_sec - item.word.start_sec, -item.index];
  };
  const outranks = (a, b) => {
    const ra = rank(a); const rb = rank(b);
    return ra[0] !== rb[0] ? ra[0] > rb[0] : ra[1] !== rb[1] ? ra[1] > rb[1] : ra[2] > rb[2];
  };
  const deduped = [];
  for (const item of candidates) {
    const prev = deduped[deduped.length - 1];
    if (prev && Math.abs(item.word.start_sec - prev.word.start_sec) <= WORD_EPSILON) {
      if (outranks(item, prev)) deduped[deduped.length - 1] = item;
      continue;
    }
    deduped.push(item);
  }
  const out = [];
  for (const item of deduped) {
    const word = item.word;
    const prevItem = out[out.length - 1];
    if (prevItem) {
      const prev = prevItem.word;
      const overlap = Math.min(word.end_sec, prev.end_sec) - Math.max(word.start_sec, prev.start_sec);
      if (overlap > WORD_EPSILON) {
        const shorter = Math.min(word.end_sec - word.start_sec, prev.end_sec - prev.start_sec);
        const sameText = wordCore(word.word) === wordCore(prev.word);
        if (sameText && shorter > 0 && overlap / shorter > 0.5) {
          if (outranks(item, prevItem)) out[out.length - 1] = item;
          continue;
        }
        const boundary = roundSec((word.start_sec + prev.end_sec) / 2);
        const prevOk = boundary - prev.start_sec >= MIN_WORD_DURATION_SEC - WORD_EPSILON;
        const wordOk = word.end_sec - boundary >= MIN_WORD_DURATION_SEC - WORD_EPSILON;
        if (prevOk && wordOk) {
          prev.end_sec = boundary;
          word.start_sec = boundary;
        } else if (wordOk && !prevOk) {
          if (outranks(item, prevItem) || rank(item)[0] === rank(prevItem)[0]) out[out.length - 1] = item;
          continue;
        } else {
          if (!prevOk && outranks(item, prevItem)) out[out.length - 1] = item;
          continue;
        }
      }
    }
    out.push(item);
  }
  const final = [];
  for (const item of out) {
    const word = item.word;
    const prev = final[final.length - 1];
    if (prev && word.start_sec < prev.word.end_sec) word.start_sec = prev.word.end_sec;
    if (word.end_sec - word.start_sec < MIN_WORD_DURATION_SEC - WORD_EPSILON) continue;
    final.push(word);
  }
  return final;
}

function roundSec(value) {
  return Math.round(value * 1000) / 1000;
}

function splitTokensIntoGroups(tokens) {
  if (!Array.isArray(tokens) || tokens.length === 0) return [];
  if (tokens.length <= MAX_WORDS_PER_CARD) return [tokens.slice()];

  const groups = [];
  for (let i = 0; i < tokens.length; i += TARGET_WORDS_PER_CARD) {
    groups.push(tokens.slice(i, i + TARGET_WORDS_PER_CARD));
  }

  // Rebalance tiny trailing tails (< 3 words) into the prior card to keep 3-6 words per card.
  if (groups.length >= 2) {
    const last = groups[groups.length - 1];
    const prev = groups[groups.length - 2];
    if (last.length < MIN_WORDS_PER_CARD && prev.length + last.length <= MAX_WORDS_PER_CARD) {
      groups[groups.length - 2] = prev.concat(last);
      groups.pop();
    }
  }
  return groups;
}

// Split timed words into phrases at speech pauses (see constants above),
// then apply the usual 3-6 word grouping inside each phrase. A phrase
// shorter than MIN_WORDS_PER_CARD stays a small card: showing 1-2 words
// on time beats padding the card with words from after the pause, which
// would display them before they are spoken.
function groupTimedWordsIntoCards(words) {
  const phrases = [];
  let phrase = [];
  for (let i = 0; i < words.length; i++) {
    phrase.push(words[i]);
    const next = words[i + 1];
    if (!next) break;
    const gapSec = next.start_sec - words[i].end_sec;
    const wordDurSec = words[i].end_sec - words[i].start_sec;
    const pauseBreak =
      gapSec > PAUSE_BREAK_GAP_SEC + WORD_EPSILON ||
      (wordDurSec > PAUSE_ABSORBED_WORD_SEC + WORD_EPSILON && gapSec >= -0.05);
    if (pauseBreak) {
      phrases.push(phrase);
      phrase = [];
    }
  }
  if (phrase.length > 0) phrases.push(phrase);

  const groups = [];
  for (const p of phrases) {
    groups.push(...splitTokensIntoGroups(p));
  }
  return groups;
}

function cloneWord(w) {
  const copy = {
    word: String(w.word),
    start_sec: Number(w.start_sec),
    end_sec: Number(w.end_sec),
  };
  if (w.token_probability !== undefined) copy.token_probability = w.token_probability;
  if (w.confidence !== undefined) copy.confidence = w.confidence;
  if (w.alignment_status !== undefined) copy.alignment_status = w.alignment_status;
  if (w.timing_source !== undefined) copy.timing_source = w.timing_source;
  if (w.onset_delta_sec !== undefined) copy.onset_delta_sec = w.onset_delta_sec;
  if (w.emphasis !== undefined) copy.emphasis = Boolean(w.emphasis);
  return copy;
}

function cloneSubtitleCards(cards) {
  if (!Array.isArray(cards)) return [];
  return cards.map((card) => {
    const copy = {
      id: card.id,
      start_sec: card.start_sec,
      end_sec: card.end_sec,
      text: card.text,
      source: card.source || 'ai',
    };
    if (Array.isArray(card.words)) {
      copy.words = card.words.map(cloneWord);
    }
    if (Array.isArray(card.emphasis_words)) {
      copy.emphasis_words = card.emphasis_words.slice();
    }
    // Review edits ride on the card so review_state persistence
    // (cloneSubtitleCards in buildReviewStatePayload) keeps them:
    // timing_offset_sec is the cumulative drag shift, word_edits maps
    // word index -> { text, original } for per-word text edits.
    if (Number.isFinite(Number(card.timing_offset_sec)) && Number(card.timing_offset_sec) !== 0) {
      copy.timing_offset_sec = roundSec(Number(card.timing_offset_sec));
    }
    if (card.word_edits && typeof card.word_edits === 'object') {
      const edits = {};
      for (const [idx, edit] of Object.entries(card.word_edits)) {
        if (edit && typeof edit.text === 'string' && edit.text.trim()) {
          edits[idx] = {
            text: edit.text.trim(),
            original: typeof edit.original === 'string' ? edit.original : '',
          };
        }
      }
      if (Object.keys(edits).length > 0) copy.word_edits = edits;
    }
    if (card.timing_corrected !== undefined) copy.timing_corrected = Boolean(card.timing_corrected);
    if (card.subtitle_timing && typeof card.subtitle_timing === 'object') {
      copy.subtitle_timing = { ...card.subtitle_timing };
    }
    return copy;
  });
}

function wordCore(token) {
  return String(token || '').replace(/[^0-9A-Za-zÀ-ÿ-]/g, '').toLowerCase();
}

// True when timed words line up 1:1 with the card text tokens (the only
// case where word timings may drive karaoke highlighting or splitting).
// Edited text that no longer matches its words must render plain in
// both preview and ASS, never on estimated or stale timings.
function wordsAlignWithText(card) {
  if (!card || !Array.isArray(card.words) || card.words.length === 0) return false;
  const tokens = String(card.text || '').trim().split(/\s+/).filter(Boolean);
  if (tokens.length !== card.words.length) return false;
  return card.words.every(
    (w, i) =>
      w &&
      typeof w.word === 'string' &&
      wordCore(w.word) === wordCore(tokens[i]) &&
      Number.isFinite(Number(w.start_sec)) &&
      Number.isFinite(Number(w.end_sec))
  );
}

function effectiveWordEndSec(word) {
  const start = Number(word.start_sec);
  const end = Number(word.end_sec);
  return Math.min(end, start + MAX_WORD_DISPLAY_SEC);
}

// Display end for one card under the contract above. nextStartSec, when
// given, bounds the hold so a card never overlaps the following card.
function cardDisplayEndSec(card, nextStartSec = null) {
  const start = Number(card.start_sec);
  const end = Number(card.end_sec);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return end;
  if (card.source === 'manual') return end;

  let cap = end;
  const words = Array.isArray(card.words)
    ? card.words.filter(
        (w) => w && Number.isFinite(Number(w.start_sec)) && Number.isFinite(Number(w.end_sec))
      )
    : [];
  if (words.length > 0) {
    const last = words.reduce((a, b) => (Number(b.start_sec) >= Number(a.start_sec) ? b : a));
    cap = effectiveWordEndSec(last) + CARD_END_HOLD_SEC;
  } else {
    const tokenCount = String(card.text || '').trim().split(/\s+/).filter(Boolean).length;
    if (tokenCount > 0) {
      cap = start + Math.max(WORDLESS_MIN_DISPLAY_SEC, tokenCount * WORDLESS_MAX_SEC_PER_WORD);
    }
  }
  if (Number.isFinite(nextStartSec) && nextStartSec > start) {
    cap = Math.min(cap, nextStartSec);
  }
  return roundSec(Math.max(start + MIN_CARD_DURATION_SEC, Math.min(end, cap)));
}

// Canonical display card sequence: the single source of truth consumed
// by the live preview (MasterPlayer, VOD-absolute seconds) and by
// projectSubtitleCardsForHandoff (pure clip + time-shift of this
// sequence, no regrouping). The ASS builder must consume the handoff
// sequence verbatim; it must not regroup, re-estimate word timings, or
// suppress cards. Hook contract: card times are clip-relative in the
// handoff (0 = first clip frame); when the hook becomes a prepended
// segment, render shifts every card and word time by +hookDurationSec
// (see shiftSubtitleCards) and no hook-window suppression applies.
//
// Normalization, AI cards only (manual cards pass through untouched
// apart from text casing, which export already applied):
// - AI words with measured alignment provenance keep their times;
//   legacy words without it shift by WHISPER_TIMESTAMP_BIAS_SEC;
// - text is uppercased, matching the exported ASS text literally;
// - a card whose aligned words span a speech pause is split at the
//   pause, so legacy persisted cards cannot span silence either;
// - each part's end is capped by cardDisplayEndSec and its words are
//   clamped inside it, with word text rewritten to the card token so
//   preview and ASS alignment checks agree;
// - words that do not align with the (edited) text are dropped, so
//   both renderers show the plain card instead of divergent karaoke.
function normalizeSubtitleCardsForDisplay(cards) {
  if (!Array.isArray(cards) || cards.length === 0) return [];
  const sorted = cloneSubtitleCards(cards)
    .filter((c) => c && typeof c.text === 'string' && c.text.trim().length > 0)
    .map((c) => {
      if (c.source === 'manual') return c;
      const words = Array.isArray(c.words) ? c.words : null;
      const startShift = words && words.length > 0
        ? wordTimingShiftSec(c, words[0])
        : wordTimingShiftSec(c, null);
      const endShift = words && words.length > 0
        ? wordTimingShiftSec(c, words[words.length - 1])
        : wordTimingShiftSec(c, null);
      const shifted = {
        ...c,
        start_sec: roundSec(Number(c.start_sec) + startShift),
        end_sec: roundSec(Number(c.end_sec) + endShift),
      };
      if (words) {
        shifted.words = words.map((w) => {
          const shift = wordTimingShiftSec(c, w);
          return {
            ...w,
            start_sec: roundSec(Number(w.start_sec) + shift),
            end_sec: roundSec(Number(w.end_sec) + shift),
          };
        });
      }
      return shifted;
    })
    .sort((a, b) => Number(a.start_sec) - Number(b.start_sec));
  const usedIds = new Set(sorted.map((c) => c.id));

  const parts = [];
  for (const card of sorted) {
    const text = card.text.trim().toUpperCase();
    if (card.source === 'manual' || !wordsAlignWithText(card)) {
      const copy = { ...card, text };
      if (card.source !== 'manual') delete copy.words;
      parts.push(copy);
      continue;
    }
    const tokens = text.split(/\s+/).filter(Boolean);
    const sanitized = sanitizeTimedWords(
      card.words.map((w, i) => ({ ...cloneWord(w), word: tokens[i] }))
    );
    if (sanitized.length !== tokens.length) {
      const copy = { ...card, text };
      delete copy.words;
      parts.push(copy);
      continue;
    }
    const words = sanitized;
    // Split at the same pause breaks the builder uses.
    const groups = [];
    let group = [];
    for (let i = 0; i < words.length; i++) {
      group.push(words[i]);
      const next = words[i + 1];
      if (!next) break;
      const gapSec = next.start_sec - words[i].end_sec;
      const wordDurSec = words[i].end_sec - words[i].start_sec;
      const pauseBreak =
        gapSec > PAUSE_BREAK_GAP_SEC + WORD_EPSILON ||
        (wordDurSec > PAUSE_ABSORBED_WORD_SEC + WORD_EPSILON && gapSec >= -0.05);
      if (pauseBreak) {
        groups.push(group);
        group = [];
      }
    }
    if (group.length > 0) groups.push(group);

    groups.forEach((g, groupIdx) => {
      let id = card.id;
      if (groupIdx > 0) {
        let suffix = groupIdx + 1;
        id = `${card.id}-p${suffix}`;
        while (usedIds.has(id)) {
          suffix += 1;
          id = `${card.id}-p${suffix}`;
        }
        usedIds.add(id);
      }
      const part = {
        id,
        start_sec: groupIdx === 0 ? card.start_sec : roundSec(g[0].start_sec),
        end_sec: card.end_sec,
        text: g.map((w) => w.word).join(' '),
        words: g,
        source: card.source || 'ai',
      };
      if (Array.isArray(card.emphasis_words)) {
        part.emphasis_words = card.emphasis_words.slice();
      }
      if (card.timing_offset_sec) part.timing_offset_sec = card.timing_offset_sec;
      if (groupIdx === 0 && card.word_edits) part.word_edits = card.word_edits;
      parts.push(part);
    });
  }

  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    const nextStart = i + 1 < parts.length ? Number(parts[i + 1].start_sec) : null;
    part.end_sec = cardDisplayEndSec(part, nextStart);
    if (Array.isArray(part.words)) {
      part.words = part.words.map((w) => ({
        ...w,
        start_sec: roundSec(Math.min(w.start_sec, part.end_sec)),
        end_sec: roundSec(Math.max(Math.min(w.start_sec, part.end_sec), Math.min(w.end_sec, part.end_sec))),
      }));
    }
  }
  return parts;
}

// Pure time-shift of a card sequence (hook prepend: offsetSec is the
// hook segment duration). Shifts card and word seconds and, when
// present, 60fps frame fields by the same offset. No card is dropped
// or suppressed; the hook occupies [0, offsetSec) in the output.
function shiftSubtitleCards(cards, offsetSec, fps = 60) {
  const offset = Number(offsetSec);
  if (!Array.isArray(cards) || !Number.isFinite(offset)) return [];
  if (offset === 0) {
    return cards.map((card) => ({
      ...card,
      ...(Array.isArray(card.words) ? { words: card.words.map((w) => ({ ...w })) } : {}),
      ...(Array.isArray(card.emphasis_words)
        ? { emphasis_words: card.emphasis_words.slice() }
        : {}),
    }));
  }
  const frameOffset = Math.round(offset * fps);
  return cards.map((card) => {
    const copy = { ...card };
    if (Number.isFinite(Number(card.start_sec))) copy.start_sec = roundSec(Number(card.start_sec) + offset);
    if (Number.isFinite(Number(card.end_sec))) copy.end_sec = roundSec(Number(card.end_sec) + offset);
    if (Number.isInteger(card.startFrame)) copy.startFrame = card.startFrame + frameOffset;
    if (Number.isInteger(card.endFrame)) copy.endFrame = card.endFrame + frameOffset;
    if (Array.isArray(card.words)) {
      copy.words = card.words.map((w) => ({
        ...w,
        start_sec: roundSec(Number(w.start_sec) + offset),
        end_sec: roundSec(Number(w.end_sec) + offset),
        ...(Number.isInteger(w.startFrame) ? { startFrame: w.startFrame + frameOffset } : {}),
        ...(Number.isInteger(w.endFrame) ? { endFrame: w.endFrame + frameOffset } : {}),
      }));
    }
    if (Array.isArray(card.emphasis_words)) copy.emphasis_words = card.emphasis_words.slice();
    return copy;
  });
}

function extractSpeechSegments(detailedEvidence) {
  if (!detailedEvidence || typeof detailedEvidence !== 'object') return [];

  const collected = [];
  if (Array.isArray(detailedEvidence.speech_segments)) {
    collected.push(...detailedEvidence.speech_segments);
  }
  if (Array.isArray(detailedEvidence.intervals)) {
    for (const iv of detailedEvidence.intervals) {
      if (iv && Array.isArray(iv.speech_segments)) {
        collected.push(...iv.speech_segments);
      }
    }
  }

  if (collected.length <= 1) return collected;

  const seen = new Set();
  const deduped = [];
  for (const seg of collected) {
    if (!seg || typeof seg !== 'object') continue;
    const key = `${seg.start_sec}|${seg.end_sec}|${String(seg.text || '').trim()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(seg);
  }
  return deduped.sort((a, b) => Number(a.start_sec || 0) - Number(b.start_sec || 0));
}

function extractAcousticEvents(detailedEvidence) {
  if (!detailedEvidence || typeof detailedEvidence !== 'object') return [];

  const collected = [];
  if (Array.isArray(detailedEvidence.acoustic_events)) {
    collected.push(...detailedEvidence.acoustic_events);
  }
  if (Array.isArray(detailedEvidence.intervals)) {
    for (const iv of detailedEvidence.intervals) {
      if (iv && Array.isArray(iv.acoustic_events)) {
        collected.push(...iv.acoustic_events);
      }
    }
  }
  return collected;
}

function buildSubtitleCardsFromSpeech(speechSegments) {
  if (!Array.isArray(speechSegments) || speechSegments.length === 0) return [];

  const sortedSegments = speechSegments
    .filter((seg) => seg && typeof seg === 'object' && typeof seg.text === 'string' && seg.text.trim().length > 0)
    .map((seg) => ({
      ...seg,
      start_sec: Number(seg.start_sec),
      end_sec: Number(seg.end_sec),
    }))
    .filter((seg) => Number.isFinite(seg.start_sec) && Number.isFinite(seg.end_sec) && seg.start_sec >= 0 && seg.end_sec > seg.start_sec)
    .sort((a, b) => a.start_sec - b.start_sec);

  const cards = [];
  let nextCardNum = 1;
  let prevEndSec = 0;

  for (const seg of sortedSegments) {
    const validWords = Array.isArray(seg.words)
      ? sanitizeTimedWords(
          seg.words
            .filter(
              (w) =>
                w &&
                typeof w === 'object' &&
                typeof w.word === 'string' &&
                w.word.trim().length > 0 &&
                Number.isFinite(Number(w.start_sec)) &&
                Number.isFinite(Number(w.end_sec)) &&
                Number(w.start_sec) >= 0 &&
                Number(w.end_sec) >= Number(w.start_sec)
            )
            .map((w) => ({
              ...w,
              word: w.word.trim(),
              start_sec: Number(w.start_sec),
              end_sec: Number(w.end_sec),
            }))
        )
      : [];
    const segTimingCorrected =
      seg.timing_corrected === true ||
      Boolean(seg.subtitle_timing && seg.subtitle_timing.timing_corrected === true);

    if (validWords.length > 0) {
      const wordGroups = groupTimedWordsIntoCards(validWords);
      for (const group of wordGroups) {
        const rawStart = group[0].start_sec;
        // Cap the last word's effective end: a segment-final word has
        // no following word, so pause-break grouping cannot see the
        // silence DTW absorbed into its end (the ~20s stuck card).
        const rawEnd = effectiveWordEndSec(group[group.length - 1]);
        const cStart = roundSec(Math.max(0, prevEndSec, rawStart));
        const cEnd = roundSec(Math.max(cStart + MIN_CARD_DURATION_SEC, rawEnd));

        let wordFloor = cStart;
        const clampedWords = group.map((w) => {
          const wStart = roundSec(Math.max(wordFloor, Math.min(cEnd, w.start_sec)));
          const wEnd = roundSec(Math.max(wStart, Math.min(cEnd, w.end_sec)));
          wordFloor = wStart;
          const out = { word: w.word, start_sec: wStart, end_sec: wEnd };
          if (w.token_probability !== undefined) out.token_probability = w.token_probability;
          if (w.confidence !== undefined) out.confidence = w.confidence;
          if (w.alignment_status !== undefined) out.alignment_status = w.alignment_status;
          if (w.timing_source !== undefined) out.timing_source = w.timing_source;
          if (w.onset_delta_sec !== undefined) out.onset_delta_sec = w.onset_delta_sec;
          return out;
        });

        cards.push({
          id: `sub-${nextCardNum++}`,
          start_sec: cStart,
          end_sec: cEnd,
          text: group.map((w) => w.word).join(' '),
          words: clampedWords,
          source: 'ai',
          ...(segTimingCorrected ? { timing_corrected: true } : {}),
          ...(seg.subtitle_timing ? { subtitle_timing: { ...seg.subtitle_timing } } : {}),
        });
        prevEndSec = cEnd;
      }
    } else {
      const tokens = seg.text.trim().split(/\s+/).filter(Boolean);
      const tokenGroups = splitTokensIntoGroups(tokens);
      const totalTokens = tokens.length;
      const segStart = Math.max(prevEndSec, seg.start_sec);
      const segDur = Math.max(tokenGroups.length * MIN_CARD_DURATION_SEC, seg.end_sec - segStart);
      let cursor = segStart;

      tokenGroups.forEach((group, idx) => {
        const proportion = totalTokens > 0 ? group.length / totalTokens : 1 / tokenGroups.length;
        const cStart = roundSec(cursor);
        const rawEnd = idx === tokenGroups.length - 1 ? segStart + segDur : cursor + segDur * proportion;
        // Wordless timing is proportional guesswork; never let it
        // spread a card across a long silence tail in the segment.
        // The proportional cursor still advances by rawEnd so later
        // cards keep their proportional starts.
        const cappedEnd = Math.min(rawEnd, cStart + group.length * WORDLESS_MAX_SEC_PER_WORD);
        const cEnd = roundSec(Math.max(cStart + MIN_CARD_DURATION_SEC, cappedEnd));

        cards.push({
          id: `sub-${nextCardNum++}`,
          start_sec: cStart,
          end_sec: cEnd,
          text: group.join(' '),
          source: 'ai',
        });
        cursor = rawEnd;
        prevEndSec = cEnd;
      });
    }
  }

  return cards;
}

function validateWordTimings(words, cardStart, cardEnd, cardLabel) {
  if (!Array.isArray(words)) {
    throw new Error(`Invalid words for ${cardLabel}: must be an array`);
  }
  let prevStart = -Infinity;
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    if (!w || typeof w !== 'object') {
      throw new Error(`Invalid word entry at index ${i} in ${cardLabel}`);
    }
    if (typeof w.word !== 'string' || w.word.trim().length === 0) {
      throw new Error(`Word entry at index ${i} in ${cardLabel} must have non-empty text`);
    }
    if (typeof w.start_sec !== 'number' || !Number.isFinite(w.start_sec) || w.start_sec < 0) {
      throw new Error(`Invalid word start_sec at index ${i} in ${cardLabel}`);
    }
    if (typeof w.end_sec !== 'number' || !Number.isFinite(w.end_sec) || w.end_sec < w.start_sec) {
      throw new Error(`Invalid word end_sec at index ${i} in ${cardLabel}: must be >= start_sec`);
    }
    if (w.start_sec < cardStart - WORD_EPSILON || w.end_sec > cardEnd + WORD_EPSILON) {
      throw new Error(`Word timing at index ${i} in ${cardLabel} falls outside card bounds`);
    }
    if (w.start_sec < prevStart - WORD_EPSILON) {
      throw new Error(`Word timings in ${cardLabel} must be in chronological order`);
    }
    prevStart = w.start_sec;
  }
}

function validateSubtitleCard(card, index = 0) {
  const label = card && card.id ? `subtitle card "${card.id}"` : `subtitle card at index ${index}`;
  if (!card || typeof card !== 'object') {
    throw new Error(`${label} must be an object`);
  }
  if (typeof card.id !== 'string' || card.id.trim().length === 0) {
    throw new Error(`Subtitle card at index ${index} requires a non-empty string id`);
  }
  if (!VALID_SOURCES.has(card.source)) {
    throw new Error(`Invalid source "${card.source}" for ${label}: must be "ai" or "manual"`);
  }
  if (typeof card.text !== 'string' || card.text.trim().length === 0) {
    throw new Error(`Subtitle text cannot be empty for ${label}`);
  }
  if (typeof card.start_sec !== 'number' || !Number.isFinite(card.start_sec) || card.start_sec < 0) {
    throw new Error(`Invalid start_sec for ${label}: must be a finite number >= 0`);
  }
  if (typeof card.end_sec !== 'number' || !Number.isFinite(card.end_sec) || card.end_sec <= card.start_sec) {
    throw new Error(`Invalid end_sec for ${label}: must be greater than start_sec`);
  }
  if (card.end_sec - card.start_sec < MIN_CARD_DURATION_SEC - EPSILON) {
    throw new Error(`Duration too short for ${label}: minimum is ${MIN_CARD_DURATION_SEC}s`);
  }
  if (card.words !== undefined && card.words !== null) {
    validateWordTimings(card.words, card.start_sec, card.end_sec, label);
  }
  return true;
}

function validateSubtitleCards(cards) {
  if (!Array.isArray(cards)) {
    throw new Error('subtitle_cards must be an array');
  }
  const seenIds = new Set();
  for (let i = 0; i < cards.length; i++) {
    const card = cards[i];
    validateSubtitleCard(card, i);
    if (seenIds.has(card.id)) {
      throw new Error(`Duplicate subtitle card id "${card.id}"`);
    }
    seenIds.add(card.id);
    if (i > 0) {
      const prev = cards[i - 1];
      if (card.start_sec < prev.end_sec - EPSILON) {
        throw new Error(`Overlapping or out-of-order subtitle card "${card.id}" (${card.start_sec}s < ${prev.end_sec}s)`);
      }
    }
  }
  return true;
}

function nextUniqueCardId(cards, prefix = 'sub-manual-') {
  const existing = new Set((cards || []).map((c) => c.id));
  let idx = 1;
  while (existing.has(`${prefix}${idx}`)) {
    idx++;
  }
  return `${prefix}${idx}`;
}

function createManualSubtitleCard({ id, start_sec, end_sec, text }, existingCards = []) {
  const card = {
    id: id && String(id).trim() ? String(id).trim() : nextUniqueCardId(existingCards),
    start_sec: roundSec(Number(start_sec)),
    end_sec: roundSec(Number(end_sec)),
    text: typeof text === 'string' ? text.trim() : '',
    source: 'manual',
  };
  validateSubtitleCard(card);
  return card;
}

function insertSubtitleCardSorted(cards, newCard) {
  const next = cloneSubtitleCards(cards);
  next.push(newCard);
  next.sort((a, b) => a.start_sec - b.start_sec);
  validateSubtitleCards(next);
  return next;
}

function updateSubtitleCard(cards, cardId, patch) {
  const next = cloneSubtitleCards(cards);
  const idx = next.findIndex((c) => c.id === cardId);
  if (idx === -1) {
    throw new Error(`Subtitle card "${cardId}" not found`);
  }

  const current = next[idx];
  const updated = {
    ...current,
    ...(patch.text !== undefined ? { text: String(patch.text) } : {}),
    ...(patch.start_sec !== undefined ? { start_sec: roundSec(Number(patch.start_sec)) } : {}),
    ...(patch.end_sec !== undefined ? { end_sec: roundSec(Number(patch.end_sec)) } : {}),
    ...(patch.source !== undefined ? { source: patch.source } : {}),
  };

  // Drop stale word timings when text is rewritten or card boundaries shrink past words.
  if (patch.text !== undefined && patch.text.trim() !== current.text.trim()) {
    delete updated.words;
    delete updated.word_edits;
  } else if (Array.isArray(updated.words)) {
    const outOfBounds = updated.words.some(
      (w) => w.start_sec < updated.start_sec - WORD_EPSILON || w.end_sec > updated.end_sec + WORD_EPSILON
    );
    if (outOfBounds) delete updated.words;
  }

  next[idx] = updated;
  validateSubtitleCards(next);
  return next;
}

function splitSubtitleCard(cards, cardId, splitSec = null) {
  const next = cloneSubtitleCards(cards);
  const idx = next.findIndex((c) => c.id === cardId);
  if (idx === -1) {
    throw new Error(`Subtitle card "${cardId}" not found`);
  }

  const card = next[idx];
  const cutSec = roundSec(splitSec == null ? (card.start_sec + card.end_sec) / 2 : Number(splitSec));
  if (!Number.isFinite(cutSec) || cutSec - card.start_sec < MIN_CARD_DURATION_SEC - EPSILON || card.end_sec - cutSec < MIN_CARD_DURATION_SEC - EPSILON) {
    throw new Error(`Cannot split "${cardId}" at ${cutSec}s: each half must be at least ${MIN_CARD_DURATION_SEC}s`);
  }

  const words = card.text.trim().split(/\s+/).filter(Boolean);
  if (words.length < 2) {
    throw new Error(`Cannot split "${cardId}": requires at least 2 words`);
  }

  let splitWordIdx = Math.max(1, Math.min(words.length - 1, Math.round(((cutSec - card.start_sec) / (card.end_sec - card.start_sec)) * words.length)));
  if (Array.isArray(card.words) && card.words.length === words.length) {
    const timedIdx = card.words.findIndex((w) => w.start_sec >= cutSec);
    if (timedIdx > 0 && timedIdx < words.length) {
      splitWordIdx = timedIdx;
    }
  }

  const secondId = nextUniqueCardId(next, `${card.id}-part-`);
  const firstCard = {
    id: card.id,
    start_sec: card.start_sec,
    end_sec: cutSec,
    text: words.slice(0, splitWordIdx).join(' '),
    source: card.source,
  };
  const secondCard = {
    id: secondId,
    start_sec: cutSec,
    end_sec: card.end_sec,
    text: words.slice(splitWordIdx).join(' '),
    source: card.source,
  };

  if (card.timing_offset_sec) {
    firstCard.timing_offset_sec = card.timing_offset_sec;
    secondCard.timing_offset_sec = card.timing_offset_sec;
  }
  if (Array.isArray(card.words) && card.words.length === words.length) {
    const wFirst = card.words.slice(0, splitWordIdx).map((w) => ({
      ...cloneWord(w),
      start_sec: roundSec(Math.max(firstCard.start_sec, Math.min(cutSec, w.start_sec))),
      end_sec: roundSec(Math.max(firstCard.start_sec, Math.min(cutSec, w.end_sec))),
    }));
    const wSecond = card.words.slice(splitWordIdx).map((w) => ({
      ...cloneWord(w),
      start_sec: roundSec(Math.max(cutSec, Math.min(secondCard.end_sec, w.start_sec))),
      end_sec: roundSec(Math.max(cutSec, Math.min(secondCard.end_sec, w.end_sec))),
    }));
    firstCard.words = wFirst;
    secondCard.words = wSecond;
  }

  next.splice(idx, 1, firstCard, secondCard);
  validateSubtitleCards(next);
  return next;
}

function mergeSubtitleCards(cards, firstCardId) {
  const next = cloneSubtitleCards(cards);
  const idx = next.findIndex((c) => c.id === firstCardId);
  if (idx === -1 || idx >= next.length - 1) {
    throw new Error(`Cannot merge "${firstCardId}": missing following card`);
  }

  const first = next[idx];
  const second = next[idx + 1];
  const merged = {
    id: first.id,
    start_sec: first.start_sec,
    end_sec: second.end_sec,
    text: `${first.text.trim()} ${second.text.trim()}`.trim(),
    source: first.source === 'manual' || second.source === 'manual' ? 'manual' : 'ai',
  };
  if (Array.isArray(first.words) && Array.isArray(second.words)) {
    merged.words = first.words.map(cloneWord).concat(second.words.map(cloneWord));
  }

  next.splice(idx, 2, merged);
  validateSubtitleCards(next);
  return next;
}

function deleteSubtitleCard(cards, cardId) {
  const next = cloneSubtitleCards(cards);
  const idx = next.findIndex((c) => c.id === cardId);
  if (idx === -1) {
    throw new Error(`Subtitle card "${cardId}" not found`);
  }
  next.splice(idx, 1);
  return next;
}

function projectSubtitleCardsForHandoff(cards, trimStartSec, trimEndSec, fps = 60) {
  if (!Array.isArray(cards) || cards.length === 0) return [];
  const trimStart = Number(trimStartSec);
  const trimEnd = Number(trimEndSec);
  if (!Number.isFinite(trimStart) || !Number.isFinite(trimEnd) || trimEnd <= trimStart) {
    throw new Error('Invalid trim bounds for subtitle handoff projection');
  }

  const maxClipFrames = Math.max(1, Math.round((trimEnd - trimStart) * fps));
  const projected = [];
  let minStartFrame = 0;

  // Export consumes the same canonical display sequence as the
  // preview; projection is only trim-clipping plus a time shift.
  // start_sec/end_sec (clip-relative) are authoritative; startFrame/
  // endFrame are derived 60fps quantizations of the same times.
  for (const card of normalizeSubtitleCardsForDisplay(cards)) {
    if (!card || typeof card !== 'object') continue;
    const text = typeof card.text === 'string' ? card.text.trim().toUpperCase() : '';
    if (!text) continue;

    const cStart = Number(card.start_sec);
    const cEnd = Number(card.end_sec);
    if (!Number.isFinite(cStart) || !Number.isFinite(cEnd) || cEnd <= cStart) continue;

    const clampedStart = Math.max(trimStart, cStart);
    const clampedEnd = Math.min(trimEnd, cEnd);
    if (clampedEnd - clampedStart < MIN_INTERSECTION_SEC - EPSILON) {
      continue;
    }

    const relStartSec = roundSec(clampedStart - trimStart);
    const relEndSec = roundSec(clampedEnd - trimStart);
    const startFrame = Math.max(minStartFrame, Math.round(relStartSec * fps));
    const endFrame = Math.min(maxClipFrames, Math.max(startFrame + 1, Math.round(relEndSec * fps)));
    if (startFrame >= maxClipFrames || endFrame <= startFrame) {
      continue;
    }

    const outCard = {
      ...(Array.isArray(card.emphasis_words) ? { emphasis_words: card.emphasis_words.slice() } : {}),
      id: card.id,
      start_sec: relStartSec,
      end_sec: relEndSec,
      vod_start_sec: roundSec(clampedStart),
      vod_end_sec: roundSec(clampedEnd),
      startFrame,
      endFrame,
      text,
      source: card.source || 'ai',
      ...(card.timing_offset_sec ? { timing_offset_sec: card.timing_offset_sec } : {}),
      ...(card.word_edits ? { word_edits: card.word_edits } : {}),
    };

    if (Array.isArray(card.words)) {
      const projectedWords = [];
      for (let wordIdx = 0; wordIdx < card.words.length; wordIdx++) {
        const w = card.words[wordIdx];
        if (!w || typeof w.word !== 'string' || !w.word.trim()) continue;
        const rawWStart = Number(w.start_sec);
        const rawWEnd = Number(w.end_sec);
        if (!Number.isFinite(rawWStart) || !Number.isFinite(rawWEnd) || rawWEnd < rawWStart) continue;
        // Skip words that lie completely outside the clamped trim intersection.
        if (rawWEnd < clampedStart - EPSILON || rawWStart > clampedEnd + EPSILON) continue;
        if (rawWEnd > rawWStart && (rawWEnd <= clampedStart + EPSILON || rawWStart >= clampedEnd - EPSILON)) continue;

        const wStart = Math.max(clampedStart, rawWStart);
        const wEnd = Math.min(clampedEnd, rawWEnd);
        if (wEnd < wStart) continue;

        const wfStart = Math.max(startFrame, Math.round((wStart - trimStart) * fps));
        const wfEnd = Math.min(endFrame, Math.max(wfStart, Math.round((wEnd - trimStart) * fps)));
        projectedWords.push({
          word: w.word.trim().toUpperCase(),
          // Position in the card text, so a trim-clipped subset of
          // words still aligns to its tokens on the ASS side instead
          // of falling back to estimated even-split karaoke timing.
          token_index: wordIdx,
          ...(w.emphasis ? { emphasis: true } : {}),
          start_sec: roundSec(wStart - trimStart),
          end_sec: roundSec(wEnd - trimStart),
          vod_start_sec: roundSec(wStart),
          vod_end_sec: roundSec(wEnd),
          startFrame: wfStart,
          endFrame: wfEnd,
        });
      }
      if (projectedWords.length > 0) {
        outCard.words = projectedWords;
      }
    }

    projected.push(outCard);
    minStartFrame = endFrame;
  }

  return projected;
}

const MAX_RECOMMENDED_CHARS = 32;

function resetSubtitleCardToAi(cards, cardId, speechSegments) {
  const aiCards = buildSubtitleCardsFromSpeech(speechSegments || []);
  const aiMatch = aiCards.find((c) => c.id === cardId);
  if (!aiMatch) {
    throw new Error(`Original AI content unavailable for subtitle card "${cardId}"`);
  }

  const next = cloneSubtitleCards(cards);
  const idx = next.findIndex((c) => c.id === cardId);
  if (idx === -1) {
    throw new Error(`Subtitle card "${cardId}" not found`);
  }

  next[idx] = cloneSubtitleCards([aiMatch])[0];
  validateSubtitleCards(next);
  return next;
}

function findActiveSubtitleSync(cards, playSec) {
  if (!Array.isArray(cards) || cards.length === 0 || typeof playSec !== 'number' || !Number.isFinite(playSec)) {
    return { activeCardId: null, activeCardIndex: -1, activeWordIndex: -1 };
  }

  let activeCardIndex = -1;
  for (let i = 0; i < cards.length; i++) {
    const card = cards[i];
    if (!card) continue;
    // Display end, not stored end: a legacy AI card whose end_sec runs
    // far past its last word must not stay up across the silence.
    const nextStart =
      i + 1 < cards.length && cards[i + 1] ? Number(cards[i + 1].start_sec) : null;
    const displayEnd = cardDisplayEndSec(card, nextStart);
    if (playSec >= card.start_sec - WORD_EPSILON && playSec < displayEnd) {
      // Avoid matching next card early when adjacent cards touch without a gap.
      if (playSec < card.start_sec && i > 0 && cards[i - 1] && playSec < cards[i - 1].end_sec) {
        continue;
      }
      activeCardIndex = i;
      break;
    }
  }

  if (activeCardIndex === -1) {
    return { activeCardId: null, activeCardIndex: -1, activeWordIndex: -1 };
  }

  const activeCard = cards[activeCardIndex];
  let activeWordIndex = -1;
  // Karaoke rule shared with the ASS builder: the active word is the
  // last word that has started; it holds its highlight through the
  // inter-word gap until the next word starts. Before the first word
  // (or when words no longer align with the edited text) there is no
  // active word and the card renders plain in both renderers.
  if (wordsAlignWithText(activeCard)) {
    for (let j = 0; j < activeCard.words.length; j++) {
      if (playSec >= activeCard.words[j].start_sec - WORD_EPSILON) {
        activeWordIndex = j;
      }
    }
  }

  return {
    activeCardId: activeCard.id,
    activeCardIndex,
    activeWordIndex,
  };
}

function nudgeSubtitleCardTiming(cards, cardId, field, deltaSec) {
  if (field !== 'start_sec' && field !== 'end_sec') {
    throw new Error(`Invalid timing field "${field}"`);
  }
  if (typeof deltaSec !== 'number' || !Number.isFinite(deltaSec)) {
    throw new Error('Timing adjustment deltaSec must be a finite number');
  }
  const current = Array.isArray(cards) ? cards.find((c) => c.id === cardId) : null;
  if (!current) {
    throw new Error(`Subtitle card "${cardId}" not found`);
  }
  const nextValue = roundSec(current[field] + deltaSec);
  return updateSubtitleCard(cards, cardId, { [field]: nextValue });
}

function resolveSplitTargetSec(card, playheadSec) {
  if (!card || typeof card !== 'object') {
    return { canSplit: false, usesPlayhead: false, targetSec: null, reason: 'No card selected' };
  }
  const words = typeof card.text === 'string' ? card.text.trim().split(/\s+/).filter(Boolean) : [];
  if (words.length < 2) {
    return { canSplit: false, usesPlayhead: false, targetSec: null, reason: 'Needs at least 2 words to split' };
  }
  const duration = Number(card.end_sec) - Number(card.start_sec);
  if (!Number.isFinite(duration) || duration < (2 * MIN_CARD_DURATION_SEC) - EPSILON) {
    return { canSplit: false, usesPlayhead: false, targetSec: null, reason: 'Card duration too short to split' };
  }

  if (
    typeof playheadSec === 'number' &&
    Number.isFinite(playheadSec) &&
    playheadSec >= card.start_sec + MIN_CARD_DURATION_SEC - EPSILON &&
    playheadSec <= card.end_sec - MIN_CARD_DURATION_SEC + EPSILON
  ) {
    return { canSplit: true, usesPlayhead: true, targetSec: roundSec(playheadSec), reason: null };
  }

  return {
    canSplit: true,
    usesPlayhead: false,
    targetSec: roundSec((card.start_sec + card.end_sec) / 2),
    reason: null,
  };
}

function suggestManualCardBounds(cards, playheadSec, trimStartSec = 0, trimEndSec = 30, totalDurationSec = null) {
  const safeTrimStart = Number.isFinite(Number(trimStartSec)) ? Math.max(0, Number(trimStartSec)) : 0;
  const rawAnchor = Number.isFinite(playheadSec) && playheadSec >= 0 ? playheadSec : safeTrimStart;
  const anchor = roundSec(rawAnchor);
  const maxVod = Number.isFinite(Number(totalDurationSec)) && Number(totalDurationSec) > 0
    ? Number(totalDurationSec)
    : Infinity;

  const sorted = Array.isArray(cards)
    ? cards.slice().sort((a, b) => a.start_sec - b.start_sec)
    : [];

  if (sorted.length === 0) {
    const limit = Number.isFinite(Number(trimEndSec)) && Number(trimEndSec) > anchor ? Number(trimEndSec) : maxVod;
    const end = roundSec(Math.min(limit, Math.max(anchor + MIN_CARD_DURATION_SEC, anchor + 2.0)));
    return {
      start_sec: anchor,
      end_sec: Math.max(roundSec(anchor + MIN_CARD_DURATION_SEC), end),
    };
  }

  // Build sorted candidate gaps between existing cards, preferring a gap at or after the playhead.
  const gaps = [];
  let cursor = 0;
  for (const c of sorted) {
    if (c.start_sec - cursor >= MIN_CARD_DURATION_SEC - EPSILON) {
      gaps.push({ start: roundSec(cursor), end: roundSec(c.start_sec) });
    }
    cursor = Math.max(cursor, c.end_sec);
  }
  gaps.push({ start: roundSec(cursor), end: maxVod });

  const containingOrNext = gaps.find((g) => anchor < g.end - MIN_CARD_DURATION_SEC + EPSILON && Math.max(anchor, g.start) + MIN_CARD_DURATION_SEC <= g.end + EPSILON);
  const chosen = containingOrNext || gaps[gaps.length - 1];
  const slotStart = roundSec(Math.max(chosen.start, containingOrNext && anchor >= chosen.start ? anchor : chosen.start));
  const rawEnd = Math.min(chosen.end, slotStart + 2.0);
  const slotEnd = roundSec(Math.max(slotStart + MIN_CARD_DURATION_SEC, Number.isFinite(rawEnd) ? rawEnd : slotStart + 2.0));
  return { start_sec: slotStart, end_sec: slotEnd };
}

function getSubtitleCardWarnings(card, trimStartSec, trimEndSec) {
  if (!card || typeof card !== 'object') return [];
  const warnings = [];
  const tStart = Number(trimStartSec);
  const tEnd = Number(trimEndSec);
  if (Number.isFinite(tStart) && Number.isFinite(tEnd) && tEnd > tStart) {
    const overlap = Math.min(tEnd, card.end_sec) - Math.max(tStart, card.start_sec);
    if (overlap < MIN_INTERSECTION_SEC - EPSILON) {
      warnings.push({
        code: 'OUTSIDE_TRIM',
        message: 'Outside active trim bounds; excluded from rendered output unless trim changes.',
      });
    } else if (card.start_sec < tStart - EPSILON || card.end_sec > tEnd + EPSILON) {
      warnings.push({
        code: 'CLIPPED_BY_TRIM',
        message: 'Partially outside trim bounds; rendered card will be clipped to trim limits.',
      });
    }
  }

  const trimmed = typeof card.text === 'string' ? card.text.trim() : '';
  const wordCount = trimmed ? trimmed.split(/\s+/).length : 0;
  if (trimmed.length > MAX_RECOMMENDED_CHARS || wordCount > MAX_WORDS_PER_CARD) {
    warnings.push({
      code: 'LINE_TOO_LONG',
      message: `Long line (${trimmed.length} chars, ${wordCount} words); recommended <= ${MAX_WORDS_PER_CARD} words / ${MAX_RECOMMENDED_CHARS} chars.`,
    });
  }
  return warnings;
}

// Speech onsets for drag snapping: every timed word start plus every
// speech segment start, deduped and sorted (VOD-absolute seconds).
function collectSpeechOnsets(cards, speechSegments) {
  const onsets = new Set();
  const add = (v) => {
    const n = Number(v);
    if (Number.isFinite(n) && n >= 0) onsets.add(roundSec(n));
  };
  for (const card of Array.isArray(cards) ? cards : []) {
    if (!card) continue;
    if (Array.isArray(card.words)) for (const w of card.words) add(w && w.start_sec);
  }
  for (const seg of Array.isArray(speechSegments) ? speechSegments : []) {
    if (!seg) continue;
    add(seg.start_sec);
    if (Array.isArray(seg.words)) for (const w of seg.words) add(w && w.start_sec);
  }
  return [...onsets].sort((a, b) => a - b);
}

function snapToSpeechOnset(sec, onsets, thresholdSec = SNAP_THRESHOLD_SEC) {
  const target = Number(sec);
  if (!Number.isFinite(target) || !Array.isArray(onsets) || onsets.length === 0) {
    return { sec: target, snapped: false, onsetSec: null };
  }
  let best = null;
  for (const onset of onsets) {
    const dist = Math.abs(onset - target);
    if (dist <= thresholdSec && (best === null || dist < best.dist)) {
      best = { onset, dist };
    }
  }
  return best
    ? { sec: roundSec(best.onset), snapped: true, onsetSec: roundSec(best.onset) }
    : { sec: roundSec(target), snapped: false, onsetSec: null };
}

// Drag-shift one card (and its words) by deltaSec, preserving duration.
// The shift is clamped so the card never overlaps its neighbours or
// goes before 0, then the resulting start snaps to the nearest speech
// onset within SNAP_THRESHOLD_SEC when that snap still respects the
// neighbour bounds. Cumulative shift persists on the card as
// timing_offset_sec; source is untouched so display bias/cap rules
// behave exactly as before the drag. Returns the new card list plus
// what actually applied, so callers can show snap feedback.
function shiftSubtitleCard(cards, cardId, deltaSec, options = {}) {
  const next = cloneSubtitleCards(cards);
  const idx = next.findIndex((c) => c.id === cardId);
  if (idx === -1) throw new Error(`Subtitle card "${cardId}" not found`);
  const card = next[idx];
  const duration = roundSec(card.end_sec - card.start_sec);
  const minStart = idx > 0 ? next[idx - 1].end_sec : 0;
  const maxStart = idx + 1 < next.length ? next[idx + 1].start_sec - duration : Infinity;
  let desiredStart = card.start_sec + (Number(deltaSec) || 0);
  const snap = snapToSpeechOnset(
    desiredStart,
    options.onsets || [],
    options.snapThresholdSec ?? SNAP_THRESHOLD_SEC
  );
  if (snap.snapped) desiredStart = snap.sec;
  const newStart = roundSec(Math.max(minStart, Math.min(maxStart, desiredStart)));
  const appliedDeltaSec = roundSec(newStart - card.start_sec);
  if (appliedDeltaSec !== 0) {
    card.start_sec = newStart;
    card.end_sec = roundSec(newStart + duration);
    if (Array.isArray(card.words)) {
      card.words = card.words.map((w) => ({
        ...w,
        start_sec: roundSec(w.start_sec + appliedDeltaSec),
        end_sec: roundSec(w.end_sec + appliedDeltaSec),
      }));
    }
    const offset = roundSec((Number(card.timing_offset_sec) || 0) + appliedDeltaSec);
    if (offset !== 0) card.timing_offset_sec = offset;
    else delete card.timing_offset_sec;
  }
  validateSubtitleCards(next);
  return {
    cards: next,
    appliedDeltaSec,
    snappedToSec: snap.snapped && appliedDeltaSec !== 0 ? snap.onsetSec : null,
  };
}

// Per-word text edit: replace one token, keep its timing and every
// other word untouched, so karaoke alignment survives (unlike a whole
// card text rewrite, which drops word timings). The edit is recorded
// in card.word_edits[index] = { text, original }; editing back to the
// original clears the record. Single token only: spaces would break
// the 1:1 token/word alignment both renderers rely on.
function applyWordEdit(cards, cardId, wordIndex, newText) {
  const token = typeof newText === 'string' ? newText.trim() : '';
  if (!token || /\s/.test(token)) {
    throw new Error('Word edit must be a single non-empty word');
  }
  const next = cloneSubtitleCards(cards);
  const idx = next.findIndex((c) => c.id === cardId);
  if (idx === -1) throw new Error(`Subtitle card "${cardId}" not found`);
  const card = next[idx];
  if (!Array.isArray(card.words) || !card.words[wordIndex]) {
    throw new Error(`Subtitle card "${cardId}" has no timed word at index ${wordIndex}`);
  }
  const tokens = String(card.text || '').trim().split(/\s+/).filter(Boolean);
  if (tokens.length !== card.words.length) {
    throw new Error(`Subtitle card "${cardId}" text does not align with its word timings`);
  }
  const priorEdit = card.word_edits && card.word_edits[wordIndex];
  const original = priorEdit ? priorEdit.original : card.words[wordIndex].word;
  card.words[wordIndex] = { ...card.words[wordIndex], word: token };
  tokens[wordIndex] = token;
  card.text = tokens.join(' ');
  const edits = { ...(card.word_edits || {}) };
  if (token === original) delete edits[wordIndex];
  else edits[wordIndex] = { text: token, original };
  if (Object.keys(edits).length > 0) card.word_edits = edits;
  else delete card.word_edits;
  validateSubtitleCards(next);
  return next;
}

// Deterministic hook word animation state at a hook-elapsed time.
// Preview and ASS both derive from HOOK_KINETIC: word i starts at
// i*wordStaggerMs, scale pops popFrom -> popOvershoot (at 60% of
// popMs) -> 100, translateY slides slideUpPx -> 0, opacity fades in.
function hookWordKineticState(wordIndex, hookElapsedSec, kinetic = HOOK_KINETIC) {
  const startSec = (wordIndex * kinetic.wordStaggerMs) / 1000;
  const localMs = (Number(hookElapsedSec) - startSec) * 1000;
  if (!Number.isFinite(localMs) || localMs < 0) {
    return { visible: false, startSec, scale: kinetic.popFromScalePct / 100, translateYPx: kinetic.slideUpPx, opacity: 0 };
  }
  const popT = Math.min(1, localMs / kinetic.popMs);
  const overshootAt = 0.6;
  const scalePct = popT < overshootAt
    ? kinetic.popFromScalePct + (kinetic.popOvershootScalePct - kinetic.popFromScalePct) * (popT / overshootAt)
    : kinetic.popOvershootScalePct + (100 - kinetic.popOvershootScalePct) * ((popT - overshootAt) / (1 - overshootAt));
  return {
    visible: true,
    startSec,
    scale: Math.round(scalePct) / 100,
    translateYPx: Math.round(kinetic.slideUpPx * (1 - popT)),
    opacity: Math.min(1, localMs / kinetic.fadeMs),
  };
}

// Hook word timings for the export payload, same stagger the preview
// animates with. Last word holds to the end of the hook segment.
function buildHookWordTimings(hookText, hookDurationSec, kinetic = HOOK_KINETIC) {
  const tokens = typeof hookText === 'string' ? hookText.trim().split(/\s+/).filter(Boolean) : [];
  const dur = Number(hookDurationSec);
  if (tokens.length === 0 || !Number.isFinite(dur) || dur <= 0) return [];
  return tokens.map((word, i) => {
    const start = roundSec(Math.min(dur, (i * kinetic.wordStaggerMs) / 1000));
    const nextStart = i + 1 < tokens.length
      ? roundSec(Math.min(dur, ((i + 1) * kinetic.wordStaggerMs) / 1000))
      : roundSec(dur);
    return { word, start_sec: start, end_sec: Math.max(start, nextStart) };
  });
}

module.exports = {
  MIN_CARD_DURATION_SEC,
  MIN_INTERSECTION_SEC,
  MIN_WORDS_PER_CARD,
  MAX_WORDS_PER_CARD,
  MAX_RECOMMENDED_CHARS,
  cloneSubtitleCards,
  extractSpeechSegments,
  extractAcousticEvents,
  buildSubtitleCardsFromSpeech,
  validateSubtitleCard,
  validateSubtitleCards,
  createManualSubtitleCard,
  insertSubtitleCardSorted,
  updateSubtitleCard,
  splitSubtitleCard,
  mergeSubtitleCards,
  deleteSubtitleCard,
  resetSubtitleCardToAi,
  findActiveSubtitleSync,
  nudgeSubtitleCardTiming,
  resolveSplitTargetSec,
  suggestManualCardBounds,
  getSubtitleCardWarnings,
  projectSubtitleCardsForHandoff,
  CARD_END_HOLD_SEC,
  MAX_WORD_DISPLAY_SEC,
  WORDLESS_MAX_SEC_PER_WORD,
  WORDLESS_MIN_DISPLAY_SEC,
  WHISPER_TIMESTAMP_BIAS_SEC,
  MIN_WORD_DURATION_SEC,
  sanitizeTimedWords,
  wordTimingShiftSec,
  cardTimingCorrected,
  effectiveWordEndSec,
  cardDisplayEndSec,
  wordsAlignWithText,
  normalizeSubtitleCardsForDisplay,
  shiftSubtitleCards,
  SNAP_THRESHOLD_SEC,
  HOOK_KINETIC,
  collectSpeechOnsets,
  snapToSpeechOnset,
  shiftSubtitleCard,
  applyWordEdit,
  hookWordKineticState,
  buildHookWordTimings,
};
