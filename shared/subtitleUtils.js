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
// Whisper DTW word-timestamp bias correction (live defect: subtitles
// still appear before the voice after pause-aware grouping removed
// every negative constant from this chain; card start was exactly the
// Whisper word start). FA-Bench (arXiv 2609.32396) measured Whisper
// word boundaries about 150ms early at both start and end against
// human-annotated boundaries, durations right to within 16ms, so the
// correction is a pure +150ms shift of AI cards and their words at
// display normalization, the one sequence preview and export share.
// Manual cards are exempt: their timing is the user's explicit edit.
// Stored cards keep raw Whisper times; recalibrate by comparing card
// starts against forced alignment or known onsets on a real clip and
// adjusting this single constant (mirrored in
// worker/import_colab_transcript.py; keep both in sync).
const WHISPER_TIMESTAMP_BIAS_SEC = 0.15;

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
  if (w.alignment_status !== undefined) copy.alignment_status = w.alignment_status;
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
// - AI card and word times shift by WHISPER_TIMESTAMP_BIAS_SEC, the
//   measured Whisper early-boundary bias correction;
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
      const shifted = {
        ...c,
        start_sec: roundSec(Number(c.start_sec) + WHISPER_TIMESTAMP_BIAS_SEC),
        end_sec: roundSec(Number(c.end_sec) + WHISPER_TIMESTAMP_BIAS_SEC),
      };
      if (Array.isArray(c.words)) {
        shifted.words = c.words.map((w) => ({
          ...w,
          start_sec: roundSec(Number(w.start_sec) + WHISPER_TIMESTAMP_BIAS_SEC),
          end_sec: roundSec(Number(w.end_sec) + WHISPER_TIMESTAMP_BIAS_SEC),
        }));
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
    const words = card.words.map((w, i) => ({ ...cloneWord(w), word: tokens[i] }));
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
      ? seg.words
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
      : [];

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
          if (w.alignment_status !== undefined) out.alignment_status = w.alignment_status;
          return out;
        });

        cards.push({
          id: `sub-${nextCardNum++}`,
          start_sec: cStart,
          end_sec: cEnd,
          text: group.map((w) => w.word).join(' '),
          words: clampedWords,
          source: 'ai',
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
  effectiveWordEndSec,
  cardDisplayEndSec,
  wordsAlignWithText,
  normalizeSubtitleCardsForDisplay,
  shiftSubtitleCards,
};
