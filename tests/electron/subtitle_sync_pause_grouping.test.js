'use strict';

/**
 * Regression tests: subtitle cards must not span a speech pause.
 *
 * Bug (job mxir1tlx): subtitles appeared ahead of the streamer's voice.
 * Card construction grouped timed words by fixed count (target 4) inside
 * a Whisper segment, and segments only split at gaps > 1.0s. A shorter
 * pause stayed inside one card, so post-pause words were displayed on a
 * card that activated at the pre-pause words -- readable up to a
 * pause-length before they were spoken (1.45s in the fixture below).
 *
 * Fix: pause-aware grouping in shared/subtitleUtils.js, mirrored in
 * worker/import_colab_transcript.py (see
 * tests/test_subtitle_sync_pause_grouping.py).
 *
 * Run: node --test tests/electron/subtitle_sync_pause_grouping.test.js
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  buildSubtitleCardsFromSpeech,
  findActiveSubtitleSync,
  validateSubtitleCards,
  normalizeSubtitleCardsForDisplay,
  projectSubtitleCardsForHandoff,
  shiftSubtitleCards,
  cardDisplayEndSec,
  sanitizeTimedWords,
} = require('../../shared/subtitleUtils');

// Fast RP dialogue with a 0.75s pause after "dulu" (10.70 -> 11.45).
const WORDS = [
  ['bang', 10.0, 10.22],
  ['tunggu', 10.22, 10.48],
  ['dulu', 10.48, 10.7],
  ['itu', 11.45, 11.62],
  ['mobil', 11.62, 11.9],
  ['siapa', 11.9, 12.18],
  ['woi', 12.18, 12.4],
  ['gas', 12.4, 12.6],
  ['terus', 12.6, 12.88],
  ['jangan', 12.88, 13.14],
  ['berhenti', 13.14, 13.52],
];

function segment(words) {
  return {
    start_sec: words[0][1],
    end_sec: words[words.length - 1][2],
    text: words.map(([w]) => w).join(' '),
    words: words.map(([word, start_sec, end_sec]) => ({ word, start_sec, end_sec })),
  };
}

test('card does not span a pause gap; post-pause words not shown early', () => {
  const cards = buildSubtitleCardsFromSpeech([segment(WORDS)]);
  assert.deepEqual(
    cards.map((c) => c.text),
    ['bang tunggu dulu', 'itu mobil siapa woi', 'gas terus jangan berhenti']
  );
  // Was: first card "bang tunggu dulu itu" at 10.00, showing "itu" 1.45s
  // before it is spoken. Now the post-pause card starts at its first word.
  assert.equal(cards[1].start_sec, 11.45);
  assert.equal(cards[0].end_sec, 10.7);
  assert.equal(validateSubtitleCards(cards), true);

  // Nothing active during the pause; boundary behaviour is half-open.
  assert.equal(findActiveSubtitleSync(cards, 10.69).activeCardId, 'sub-1');
  assert.equal(findActiveSubtitleSync(cards, 10.7).activeCardId, null);
  assert.equal(findActiveSubtitleSync(cards, 11.0).activeCardId, null);
  assert.equal(findActiveSubtitleSync(cards, 11.44).activeCardId, null);
  assert.equal(findActiveSubtitleSync(cards, 11.45).activeCardId, 'sub-2');
  assert.equal(findActiveSubtitleSync(cards, 11.45).activeWordIndex, 0);
});

test('card does not span a pause absorbed into word duration (contiguous DTW)', () => {
  const words = WORDS.map(([w, s, e]) => [w, s, w === 'dulu' ? 11.45 : e]);
  const cards = buildSubtitleCardsFromSpeech([segment(words)]);
  assert.equal(cards[0].text, 'bang tunggu dulu');
  assert.equal(cards[1].text, 'itu mobil siapa woi');
  assert.equal(cards[1].start_sec, 11.45);
  assert.equal(validateSubtitleCards(cards), true);
});

test('card start equals first word start (no systematic lead)', () => {
  const cards = buildSubtitleCardsFromSpeech([segment(WORDS)]);
  for (const card of cards) {
    assert.equal(card.start_sec, card.words[0].start_sec);
  }
});

test('short phrase before a pause stays a small card', () => {
  const words = [
    ['woi', 20.0, 20.2],
    ['bang', 20.2, 20.45],
    ['lari', 21.25, 21.5],
    ['cepat', 21.5, 21.8],
    ['sekarang', 21.8, 22.15],
    ['juga', 22.15, 22.4],
  ];
  const cards = buildSubtitleCardsFromSpeech([segment(words)]);
  assert.deepEqual(
    cards.map((c) => c.text),
    ['woi bang', 'lari cepat sekarang juga']
  );
  assert.equal(cards[1].start_sec, 21.25);
});

test('no-pause grouping unchanged: 9 words split [4, 5]', () => {
  const words = [
    ['satu', 5.1, 5.5],
    ['dua', 5.6, 6.0],
    ['tiga', 6.1, 6.5],
    ['empat', 6.6, 7.0],
    ['lima', 7.5, 8.0],
    ['enam', 8.1, 8.5],
    ['tujuh', 8.6, 9.0],
    ['delapan', 9.1, 9.5],
    ['sembilan', 9.6, 10.2],
  ];
  const cards = buildSubtitleCardsFromSpeech([segment(words)]);
  assert.deepEqual(
    cards.map((c) => c.words.length),
    [4, 5]
  );
  assert.equal(cards[0].start_sec, 5.1);
  assert.equal(cards[0].end_sec, 7.0);
  assert.equal(cards[1].start_sec, 7.5);
  assert.equal(cards[1].end_sec, 10.2);
});

test('word exactly at absorbed-pause threshold does not break (float guard)', () => {
  // 11.0 - 10.2 === 0.8000000000000007; epsilon guards the break.
  const words = [
    ['polisi', 10.2, 11.0],
    ['datang', 11.2, 12.0],
    ['cepat', 12.2, 13.5],
  ];
  const cards = buildSubtitleCardsFromSpeech([segment(words)]);
  assert.deepEqual(
    cards.map((c) => c.text),
    ['polisi datang cepat']
  );
});

// --- Card end cap across silence + preview/export parity (2026-12-11) ---
// Live defect: "ITU BERAPA YA? TERIMA KASIH," stayed ~20s across
// silence, then ~11s had no captions; export subtitles also differed
// from preview subtitles.

test('segment-final word absorbing 20s silence does not stick the card', () => {
  const cards = buildSubtitleCardsFromSpeech([
    segment([
      ['itu', 10.0, 10.2],
      ['berapa', 10.2, 10.55],
      ['ya', 10.55, 10.75],
      ['terima', 10.75, 11.05],
      // DTW absorbed the following silence into the final word.
      ['kasih', 11.05, 31.05],
    ]),
    segment([
      ['lanjut', 42.0, 42.3],
      ['lagi', 42.3, 42.55],
      ['bro', 42.55, 42.8],
    ]),
  ]);
  // Capped at last word start + max word display (0.8s), not 31.05.
  assert.equal(cards[0].end_sec, 11.85);
  assert.equal(cards[0].words[4].end_sec, 11.85);
  assert.equal(validateSubtitleCards(cards), true);
  // Silence shows no caption; the next card still starts on its word.
  assert.equal(findActiveSubtitleSync(cards, 11.84).activeCardId, 'sub-1');
  assert.equal(findActiveSubtitleSync(cards, 15.0).activeCardId, null);
  assert.equal(findActiveSubtitleSync(cards, 41.0).activeCardId, null);
  assert.equal(findActiveSubtitleSync(cards, 42.0).activeCardId, 'sub-2');
});

test('wordless segment with silence tail caps card display duration', () => {
  const cards = buildSubtitleCardsFromSpeech([
    { start_sec: 10.0, end_sec: 35.0, text: 'itu berapa ya terima kasih' },
  ]);
  assert.equal(cards.length, 1);
  // 5 tokens at 1.0s/token, not the proportional 25s segment span.
  assert.equal(cards[0].end_sec, 15.0);
  assert.equal(findActiveSubtitleSync(cards, 20.0).activeCardId, null);
});

test('legacy card ending far past its last word caps at last word + hold', () => {
  const legacy = [
    {
      id: 'sub-1',
      start_sec: 10.0,
      end_sec: 31.0,
      text: 'itu berapa ya terima kasih',
      source: 'ai',
      words: [
        { word: 'itu', start_sec: 10.0, end_sec: 10.2 },
        { word: 'berapa', start_sec: 10.2, end_sec: 10.55 },
        { word: 'ya', start_sec: 10.55, end_sec: 10.75 },
        { word: 'terima', start_sec: 10.75, end_sec: 11.05 },
        { word: 'kasih', start_sec: 11.05, end_sec: 11.4 },
      ],
    },
  ];
  assert.equal(cardDisplayEndSec(legacy[0]), 11.65);
  const display = normalizeSubtitleCardsForDisplay(legacy);
  assert.equal(display[0].end_sec, 11.8); // +0.15s Whisper bias
  assert.equal(display[0].text, 'ITU BERAPA YA TERIMA KASIH');
  assert.equal(findActiveSubtitleSync(legacy, 11.64).activeCardId, 'sub-1');
  assert.equal(findActiveSubtitleSync(legacy, 12.0).activeCardId, null);
  assert.equal(findActiveSubtitleSync(display, 20.0).activeCardId, null);
});

test('legacy card spanning an internal pause splits in display sequence', () => {
  const legacy = [
    {
      id: 'sub-1',
      start_sec: 10.0,
      end_sec: 31.0,
      text: 'bang tunggu dulu itu mobil',
      source: 'ai',
      words: [
        { word: 'bang', start_sec: 10.0, end_sec: 10.22 },
        { word: 'tunggu', start_sec: 10.22, end_sec: 10.48 },
        { word: 'dulu', start_sec: 10.48, end_sec: 10.7 },
        { word: 'itu', start_sec: 30.0, end_sec: 30.2 },
        { word: 'mobil', start_sec: 30.2, end_sec: 30.5 },
      ],
    },
  ];
  const display = normalizeSubtitleCardsForDisplay(legacy);
  assert.deepEqual(
    display.map((c) => [c.id, c.start_sec, c.end_sec, c.text]),
    [
      ['sub-1', 10.15, 11.1, 'BANG TUNGGU DULU'], // +0.15s bias
      ['sub-1-p2', 30.15, 30.9, 'ITU MOBIL'],
    ]
  );
  assert.equal(findActiveSubtitleSync(display, 20.0).activeCardId, null);
});

test('preview sequence and handoff sequence are identical modulo shift', () => {
  const stored = [
    {
      id: 'sub-1',
      start_sec: 110.0,
      end_sec: 131.0,
      text: 'itu berapa ya terima kasih',
      source: 'ai',
      emphasis_words: ['KASIH'],
      words: [
        { word: 'itu', start_sec: 110.0, end_sec: 110.2 },
        { word: 'berapa', start_sec: 110.2, end_sec: 110.55 },
        { word: 'ya', start_sec: 110.55, end_sec: 110.75 },
        { word: 'terima', start_sec: 110.75, end_sec: 111.05 },
        { word: 'kasih', start_sec: 111.05, end_sec: 111.4, emphasis: true },
      ],
    },
    {
      id: 'sub-2',
      start_sec: 115.0,
      end_sec: 116.0,
      text: 'lanjut lagi bro',
      source: 'ai',
      words: [
        { word: 'lanjut', start_sec: 115.0, end_sec: 115.3 },
        { word: 'lagi', start_sec: 115.3, end_sec: 115.55 },
        { word: 'bro', start_sec: 115.55, end_sec: 115.8 },
      ],
    },
    {
      id: 'sub-manual-1',
      start_sec: 118.0,
      end_sec: 122.0,
      text: 'sirine keras',
      source: 'manual',
    },
  ];
  const preview = normalizeSubtitleCardsForDisplay(stored);
  const handoff = projectSubtitleCardsForHandoff(stored, 110.0, 125.0, 60);
  assert.equal(handoff.length, preview.length);
  for (let i = 0; i < preview.length; i++) {
    assert.equal(handoff[i].id, preview[i].id);
    assert.equal(handoff[i].text, preview[i].text);
    assert.equal(handoff[i].start_sec, Math.round((preview[i].start_sec - 110) * 1000) / 1000);
    assert.equal(handoff[i].end_sec, Math.round((preview[i].end_sec - 110) * 1000) / 1000);
    assert.equal(handoff[i].startFrame, Math.round(handoff[i].start_sec * 60));
    assert.equal(handoff[i].endFrame, Math.round(handoff[i].end_sec * 60));
    const previewWords = preview[i].words || [];
    const handoffWords = handoff[i].words || [];
    assert.equal(handoffWords.length, previewWords.length);
    handoffWords.forEach((w, j) => {
      assert.equal(w.word, previewWords[j].word);
      assert.equal(w.token_index, j);
      assert.equal(w.start_sec, Math.round((previewWords[j].start_sec - 110) * 1000) / 1000);
      assert.equal(w.end_sec, Math.round((previewWords[j].end_sec - 110) * 1000) / 1000);
    });
  }
  // Word emphasis metadata survives the handoff (it was dropped before).
  assert.equal(handoff[0].words[4].emphasis, true);
  // Manual timing is authoritative in both sequences.
  assert.equal(preview[2].end_sec, 122.0);
  assert.equal(handoff[2].end_sec, 12.0);
});

test('edited text drops stale words in both sequences (plain card)', () => {
  const stored = [
    {
      id: 'sub-1',
      start_sec: 10.0,
      end_sec: 11.4,
      text: 'teks hasil edit final',
      source: 'ai',
      words: [
        { word: 'itu', start_sec: 10.0, end_sec: 10.2 },
        { word: 'berapa', start_sec: 10.2, end_sec: 10.55 },
        { word: 'ya', start_sec: 10.55, end_sec: 10.75 },
      ],
    },
  ];
  const preview = normalizeSubtitleCardsForDisplay(stored);
  assert.equal(preview[0].words, undefined);
  assert.equal(findActiveSubtitleSync(preview, 10.3).activeWordIndex, -1);
  const handoff = projectSubtitleCardsForHandoff(stored, 10.0, 15.0, 60);
  assert.equal(handoff[0].words, undefined);
  assert.equal(handoff[0].text, 'TEKS HASIL EDIT FINAL');
});

test('active word holds through inter-word gap, matching ASS karaoke', () => {
  const cards = normalizeSubtitleCardsForDisplay([
    {
      id: 'sub-1',
      start_sec: 10.0,
      end_sec: 11.2,
      text: 'gas pol terus',
      source: 'ai',
      words: [
        { word: 'gas', start_sec: 10.0, end_sec: 10.25 },
        { word: 'pol', start_sec: 10.6, end_sec: 10.85 },
        { word: 'terus', start_sec: 10.9, end_sec: 11.2 },
      ],
    },
  ]);
  assert.equal(findActiveSubtitleSync(cards, 10.25).activeWordIndex, 0); // +0.15s bias
  // In the shifted 10.40-10.75 gap the ASS event still colors "gas".
  assert.equal(findActiveSubtitleSync(cards, 10.55).activeWordIndex, 0);
  assert.equal(findActiveSubtitleSync(cards, 10.85).activeWordIndex, 1);
});

test('hook prepend is a pure shift, no card suppressed', () => {
  const handoff = projectSubtitleCardsForHandoff(
    [
      {
        id: 'sub-1',
        start_sec: 100.0,
        end_sec: 101.0,
        text: 'awal banget ini',
        source: 'ai',
        words: [
          { word: 'awal', start_sec: 100.0, end_sec: 100.3 },
          { word: 'banget', start_sec: 100.3, end_sec: 100.65 },
          { word: 'ini', start_sec: 100.65, end_sec: 100.9 },
        ],
      },
    ],
    100.0,
    115.0,
    60
  );
  // Card starts at clip 0.15 (stored 0 + Whisper bias), inside the
  // old 0-1.5s hook window: it must survive the hook shift.
  assert.equal(handoff[0].start_sec, 0.15);
  const shifted = shiftSubtitleCards(handoff, 1.5, 60);
  assert.equal(shifted.length, 1);
  assert.equal(shifted[0].start_sec, 1.65);
  assert.equal(shifted[0].end_sec, handoff[0].end_sec + 1.5);
  assert.equal(shifted[0].startFrame, 99);
  assert.equal(shifted[0].words[0].start_sec, 1.65);
  assert.equal(shifted[0].words[0].startFrame, 99);
});

test('AI cards shift by the measured Whisper early-boundary bias, manual cards do not', () => {
  // FA-Bench measured Whisper word boundaries ~150ms early; Mazino
  // still saw subtitles before the voice after pause grouping. The
  // display sequence (preview + export) shifts AI cards/words +0.15s.
  const display = normalizeSubtitleCardsForDisplay([
    {
      id: 'sub-1',
      start_sec: 10.0,
      end_sec: 11.0,
      text: 'halo dunia',
      source: 'ai',
      words: [
        { word: 'halo', start_sec: 10.0, end_sec: 10.4 },
        { word: 'dunia', start_sec: 10.4, end_sec: 10.9 },
      ],
    },
    {
      id: 'sub-2',
      start_sec: 12.0,
      end_sec: 13.0,
      text: 'manual edit',
      source: 'manual',
    },
  ]);
  assert.equal(display[0].start_sec, 10.15);
  assert.equal(display[0].words[0].start_sec, 10.15);
  assert.equal(display[0].words[1].start_sec, 10.55);
  assert.equal(display[1].start_sec, 12.0);
  // Stored cards are untouched; only the display sequence shifts.
});

test('measured-alignment cards are not re-shifted by the legacy bias', () => {
  const display = normalizeSubtitleCardsForDisplay([
    {
      id: 'sub-1',
      start_sec: 10.0,
      end_sec: 11.0,
      text: 'halo dunia',
      source: 'ai',
      timing_corrected: true,
      subtitle_timing: {
        method: 'energy_onset_refinement',
        timing_corrected: true,
        measured_offset_sec: 0.15,
        correction_applied_sec: 0.15,
      },
      words: [
        {
          word: 'halo', start_sec: 10.0, end_sec: 10.4,
          alignment_status: 'ALIGNED', timing_source: 'energy_onset',
          confidence: 0.8,
        },
        {
          word: 'dunia', start_sec: 10.5, end_sec: 11.0,
          timing_source: 'measured_offset',
        },
      ],
    },
  ]);
  assert.equal(display[0].start_sec, 10.0);
  assert.equal(display[0].words[0].start_sec, 10.0);
  assert.equal(display[0].words[0].confidence, 0.8);
  assert.equal(display[0].words[1].start_sec, 10.5);
});

test('sanitizeTimedWords drops degenerate/duplicate and splits overlaps', () => {
  const words = sanitizeTimedWords([
    { word: 'Hai', start_sec: 1.0, end_sec: 1.01 },
    { word: 'bang', start_sec: 1.0, end_sec: 1.6, confidence: 0.9 },
    { word: 'tunggu', start_sec: 1.4, end_sec: 2.0 },
    { word: 'ceng', start_sec: 1.45, end_sec: 1.55 },
  ]);
  assert.deepEqual(words.map((w) => w.word), ['bang', 'tunggu']);
  assert.equal(words[0].end_sec, 1.5);
  assert.equal(words[1].start_sec, 1.5);
  assert.equal(words[0].confidence, 0.9);
});

test('buildSubtitleCardsFromSpeech sanitizes legacy overlapping words', () => {
  const cards = buildSubtitleCardsFromSpeech([
    {
      start_sec: 1.0,
      end_sec: 2.0,
      text: 'Hai bang tunggu',
      words: [
        { word: 'Hai', start_sec: 1.0, end_sec: 1.01 },
        { word: 'bang', start_sec: 1.0, end_sec: 1.6 },
        { word: 'tunggu', start_sec: 1.4, end_sec: 2.0 },
      ],
    },
  ]);
  assert.equal(cards[0].text, 'bang tunggu');
  assert.ok(cards[0].words[1].start_sec >= cards[0].words[0].end_sec - 0.001);
});
