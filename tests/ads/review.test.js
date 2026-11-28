'use strict';

const assert = require('assert/strict');
const { test } = require('./harness');
const { hasMarkerAtStart, parseReview, reviewTemplate } = require('../../ads/controller/review');
const { reviewBody, MARKER } = require('./helpers');

const SHA = 'a'.repeat(40);

test('review: a well-formed marker review parses into a review record', () => {
  const parsed = parseReview({
    source: 'review',
    body: reviewBody({ sha: SHA, verdict: 'NOT READY', nonBlocking: ['N1: naming'] }),
    review_id: 99,
    submitted_at: '2026-11-28T00:00:00Z',
    repository: 'owner/repo',
  });
  assert.equal(parsed.ok, true, JSON.stringify(parsed));
  assert.equal(parsed.review.marker, MARKER);
  assert.equal(parsed.review.reviewed_sha, SHA);
  assert.equal(parsed.review.verdict, 'NOT_READY');
  assert.deepEqual(parsed.review.blocking, ['B1: missing guard at electron/main.js:42']);
  assert.deepEqual(parsed.review.non_blocking, ['N1: naming']);
  assert.equal(parsed.review.evidence.length, 1);
  assert.equal(parsed.review.review_id, 99);
});

test('review: the marker must open the body', () => {
  const body = `Approved with notes.\n\n${reviewBody({ sha: SHA })}`;
  assert.equal(hasMarkerAtStart(body), false);
  const parsed = parseReview({ source: 'review', body });
  assert.equal(parsed.ok, false);
  assert.equal(parsed.code, 'MARKER_MISSING');
});

test('review: leading blank lines before the marker are tolerated', () => {
  assert.equal(hasMarkerAtStart(`\n\n${reviewBody({ sha: SHA })}`), true);
});

test('review: an issue comment is refused even when it carries the marker', () => {
  const parsed = parseReview({ source: 'issue_comment', body: reviewBody({ sha: SHA }) });
  assert.equal(parsed.ok, false);
  assert.equal(parsed.code, 'NOT_A_REVIEW');
});

test('review: abbreviated SHAs are refused', () => {
  const parsed = parseReview({ source: 'review', body: reviewBody({ sha: SHA.slice(0, 7) }) });
  assert.equal(parsed.ok, false);
  assert.equal(parsed.code, 'INVALID_REVIEWED_SHA');
});

test('review: unknown verdicts and missing SHAs are refused', () => {
  const unknown = parseReview({ source: 'review', body: reviewBody({ sha: SHA, verdict: 'SHIP IT' }) });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.code, 'INVALID_VERDICT');

  const noSha = parseReview({
    source: 'review',
    body: [MARKER, '', 'Verdict: READY', '', '### Blocking findings', '- None', '', '### Non-blocking findings', '- None', '', '### Evidence and test results', '- none'].join('\n'),
  });
  assert.equal(noSha.ok, false);
  assert.equal(noSha.code, 'MISSING_REVIEWED_SHA');
});

test('review: every required section must be present', () => {
  const body = [MARKER, '', `Reviewed commit: ${SHA}`, 'Verdict: READY', '', '### Blocking findings', '- None'].join('\n');
  const parsed = parseReview({ source: 'review', body });
  assert.equal(parsed.ok, false);
  assert.equal(parsed.code, 'MISSING_SECTIONS');
  assert.match(parsed.detail, /non_blocking/);
});

test('review: "None" bullets become empty finding lists, CRLF is handled', () => {
  const body = reviewBody({ sha: SHA, verdict: 'READY', blocking: [], nonBlocking: [], evidence: ['n/a'] }).replace(/\n/g, '\r\n');
  const parsed = parseReview({ source: 'review', body });
  assert.equal(parsed.ok, true, JSON.stringify(parsed));
  assert.deepEqual(parsed.review.blocking, []);
  assert.deepEqual(parsed.review.non_blocking, []);
});

test('review: the published template round-trips', () => {
  const filled = reviewTemplate().replace('<40-character SHA>', SHA).replace('Verdict: NOT READY', 'Verdict: NOT READY');
  const parsed = parseReview({ source: 'review', body: filled });
  assert.equal(parsed.ok, true, JSON.stringify(parsed));
  assert.equal(parsed.review.reviewed_sha, SHA);
  assert.equal(parsed.review.verdict, 'NOT_READY');
});

test('review: verdict spellings map to ledger verdicts', () => {
  for (const [text, expected] of [
    ['READY', 'READY'],
    ['NOT READY', 'NOT_READY'],
    ['BLOCKED', 'BLOCKED'],
    ['NEEDS OWNER DECISION', 'NEEDS_OWNER_DECISION'],
    ['PROJECT COMPLETE', 'PROJECT_COMPLETE'],
    ['  not   ready ', 'NOT_READY'],
  ]) {
    const parsed = parseReview({ source: 'review', body: reviewBody({ sha: SHA, verdict: text }) });
    assert.equal(parsed.ok, true, `${text} should parse`);
    assert.equal(parsed.review.verdict, expected);
  }
});
