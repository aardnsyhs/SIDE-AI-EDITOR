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
