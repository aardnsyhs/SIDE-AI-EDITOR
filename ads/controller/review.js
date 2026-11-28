/**
 * Muse.ai reviewer protocol parser.
 *
 * Contract: the marker must be the first line of the actual GitHub *review*
 * body. A standalone issue comment is rejected by design: reviews carry a
 * commit SHA that GitHub binds to the reviewed code.
 */

'use strict';

const { normalizeVerdict, isSha } = require('./ledger');

const REVIEW_MARKER = '[SIDE-AGENT-REVIEW]';
const REQUIRED_SECTIONS = Object.freeze(['blocking', 'non_blocking', 'evidence']);

const SECTION_PATTERNS = [
  { key: 'blocking', re: /^#{0,6}\s*blocking findings\s*:?\s*$/i },
  { key: 'non_blocking', re: /^#{0,6}\s*non[- ]blocking findings\s*:?\s*$/i },
  { key: 'evidence', re: /^#{0,6}\s*(evidence|evidence and test results|test results)\s*:?\s*$/i },
  { key: 'summary', re: /^#{0,6}\s*(summary|verdict summary)\s*:?\s*$/i },
];

const FIELD_PATTERNS = [
  { key: 'reviewed_sha', re: /^(?:[-*]\s*)?reviewed[ _-]commit(?:[ _-]sha)?\s*:\s*`?([0-9a-fA-F]{7,40})`?\s*$/i },
  { key: 'reviewed_sha', re: /^(?:[-*]\s*)?reviewed_sha\s*:\s*`?([0-9a-fA-F]{7,40})`?\s*$/i },
  { key: 'verdict', re: /^(?:[-*]\s*)?verdict\s*:\s*(.+?)\s*$/i },
  { key: 'remediation_round', re: /^(?:[-*]\s*)?remediation[ _-]round\s*:\s*(.+?)\s*$/i },
];

function splitLines(body) {
  return String(body || '').replace(/\r\n/g, '\n').split('\n');
}

/** The marker must open the review body (leading blank lines tolerated, nothing else). */
function hasMarkerAtStart(body) {
  const lines = splitLines(body);
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    return trimmed.startsWith(REVIEW_MARKER);
  }
  return false;
}

function collectBullets(lines) {
  return lines
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => line.replace(/^[-*]\s+/, '').replace(/^\d+[.)]\s+/, '').trim())
    .filter((line) => line.length > 0 && !/^none\.?$/i.test(line));
}

function parseSections(lines) {
  const buckets = {};
  const found = [];
  let current = null;
  for (const line of lines) {
    const heading = SECTION_PATTERNS.find((pattern) => pattern.re.test(line.trim()));
    if (heading) {
      current = heading.key;
      buckets[current] = [];
      found.push(current);
      continue;
    }
    if (current) buckets[current].push(line);
  }
  return {
    found,
    blocking: collectBullets(buckets.blocking || []),
    non_blocking: collectBullets(buckets.non_blocking || []),
    evidence: collectBullets(buckets.evidence || []),
    summary: collectBullets(buckets.summary || []),
  };
}

/**
 * Parse a GitHub review payload.
 * `source` is 'review' for pull_request_review events; anything else is refused.
 */
function parseReview({ source, body, review_id: reviewId, submitted_at: submittedAt, repository } = {}) {
  if (source !== 'review') {
    return { ok: false, code: 'NOT_A_REVIEW', detail: `source must be "review", received "${source}"` };
  }
  if (!hasMarkerAtStart(body)) {
    return { ok: false, code: 'MARKER_MISSING', detail: `review body must start with ${REVIEW_MARKER}` };
  }
  const lines = splitLines(body);
  const fields = {};
  for (const line of lines) {
    for (const pattern of FIELD_PATTERNS) {
      const match = pattern.re.exec(line.trim());
      if (match) {
        if (fields[pattern.key] === undefined) fields[pattern.key] = match[1].trim();
        break;
      }
    }
  }
  if (!fields.reviewed_sha) {
    return { ok: false, code: 'MISSING_REVIEWED_SHA', detail: 'review must state "Reviewed commit: <sha>"' };
  }
  if (!isSha(fields.reviewed_sha.toLowerCase())) {
    return {
      ok: false,
      code: 'INVALID_REVIEWED_SHA',
      detail: 'reviewed commit must be a full 40-character SHA; abbreviated SHAs are refused',
    };
  }
  const verdict = normalizeVerdict(fields.verdict);
  if (!verdict) {
    return {
      ok: false,
      code: 'INVALID_VERDICT',
      detail: 'verdict must be one of READY, NOT READY, BLOCKED, NEEDS OWNER DECISION, PROJECT COMPLETE',
    };
  }
  const sections = parseSections(lines);
  const missing = REQUIRED_SECTIONS.filter((key) => !sections.found.includes(key));
  if (missing.length > 0) {
    return {
      ok: false,
      code: 'MISSING_SECTIONS',
      detail: `review must contain sections: ${missing.join(', ')}`,
    };
  }
  return {
    ok: true,
    review: {
      marker: REVIEW_MARKER,
      source: 'review',
      repository: repository || null,
      review_id: reviewId === undefined ? null : reviewId,
      submitted_at: submittedAt || null,
      reviewed_sha: fields.reviewed_sha.toLowerCase(),
      verdict,
      remediation_round: fields.remediation_round || null,
      blocking: sections.blocking,
      non_blocking: sections.non_blocking,
      evidence: sections.evidence,
      summary: sections.summary,
    },
  };
}

/** Canonical review template for Muse to fill in. */
function reviewTemplate() {
  return [
    REVIEW_MARKER,
    '',
    'Reviewed commit: <40-character SHA>',
    'Verdict: NOT READY',
    '',
    '### Blocking findings',
    '- <finding with file:line and evidence>',
    '',
    '### Non-blocking findings',
    '- <finding>',
    '',
    '### Evidence and test results',
    '- <command> -> <result>',
  ].join('\n');
}

module.exports = {
  MARKER: REVIEW_MARKER,
  REQUIRED_SECTIONS,
  REVIEW_MARKER,
  hasMarkerAtStart,
  parseReview,
  reviewTemplate,
};
