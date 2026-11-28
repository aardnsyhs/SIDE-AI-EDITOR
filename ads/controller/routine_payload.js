/**
 * Routine request contract: the documented API body, and the v1 payload inside it.
 *
 * The controller used to forward a free-form `ADS_ROUTINE_REQUEST_BODY` string
 * (undefined in the pilot, so every dispatch POSTed `{}`). The Routine therefore
 * received no block, PR, SHA, scope, verdict or round. This module owns both
 * halves of the request now:
 *
 * 1. The documented code.ml.ai request body (2026-11-28,
 *    https://code.ml.ai/docs/reference/api/run-routine):
 *
 *      { "input": "<JSON string>" }
 *
 *    `input` is the run's event data, up to 256 KB. Sending the payload object at
 *    the top level does not match that body and would leave the run without data.
 *
 * 2. The versioned `ads.remediation_request` v1 object carried as that string:
 *
 *      {
 *        "schema_version": 1,
 *        "kind": "ads.remediation_request",
 *        "generated_at": "<ISO-8601>",
 *        "repository": "owner/name",
 *        "run_id": "<controller run id>",
 *        "execution_key": "<idempotency key, also sent as Idempotency-Key>",
 *        "work_block": { block_id, title, branch, baseline_sha, head_sha,
 *                        prd_sha, agents_sha, authorized_scope[] },
 *        "pull_request": { number, head_sha },
 *        "review": { reviewed_sha, verdict, review_id, submitted_at,
 *                    blocking_findings[], non_blocking_findings[],
 *                    evidence[], summary[], content_trust, truncated{} },
 *        "remediation": { round, max_rounds, rounds_remaining },
 *        "instructions": { authority, scope_source }
 *      }
 *
 * Trust rules:
 * - Every field is copied from validated controller state, never from arbitrary
 *   pull request content. `authorized_scope` comes from the owner-authorized
 *   ledger registration; the review body contributes findings text only, which is
 *   labelled as reviewer-reported data the routine must not treat as instructions.
 * - Bounded: lists are capped and strings truncated so one review cannot inflate
 *   the request or the ledger event that records it.
 *
 * Byte limit: `encodeRoutineRequest` serialises the whole request body (not just
 * the payload string) and refuses anything above `MAX_REQUEST_BYTES` (256 KiB).
 * Measuring the outer body is the stricter reading of "up to 256 KB" and holds
 * under either reading. `buildRoutinePayload` runs this check, and the controller
 * calls it before the pending-dispatch marker, so an oversized or invalid payload
 * cannot consume a remediation round, reach the network or start a run.
 *
 * Still UNKNOWN (not documented on the page above): whether the API measures the
 * limit on the body, on `input`, or both; whether the limit counts UTF-8 bytes or
 * characters (this module counts UTF-8 bytes); which fields the 200 "duplicate"
 * body contains; and whether extra top-level body fields are rejected.
 */

'use strict';

const SCHEMA_VERSION = 1;
const KIND = 'ads.remediation_request';

// 256 KB from the documented body contract, read as 256 KiB.
const MAX_REQUEST_BYTES = 256 * 1024;

const LIMITS = Object.freeze({
  blocking_findings: 50,
  non_blocking_findings: 50,
  evidence: 50,
  summary: 10,
  scope_entries: 200,
  item_chars: 1000,
});

const SHA_RE = /^[0-9a-f]{40}$/;
const REPOSITORY_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;

// C0 control characters become spaces, except the three the review text depends
// on: tab (U+0009), line feed (U+000A) and carriage return (U+000D). This is the
// same set the old character class listed: U+0000-U+0008, U+000B, U+000C and
// U+000E-U+001F. A code-point filter replaces the regex because ESLint's
// no-control-regex rule (ES2022 target) flags control characters in a regex
// literal, and the exactly equivalent \p{Cc} subtraction needs the ES2024 `v`
// flag.
function stripControlChars(text) {
  let out = '';
  for (const char of text) {
    const code = char.codePointAt(0);
    const isControl = code <= 0x1f && code !== 0x09 && code !== 0x0a && code !== 0x0d;
    out += isControl ? ' ' : char;
  }
  return out;
}

function cleanText(value, limit) {
  const text = stripControlChars(String(value === undefined || value === null ? '' : value)).trim();
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

function cleanList(values, limit) {
  const list = Array.isArray(values) ? values : [];
  const kept = list.slice(0, limit).map((entry) => cleanText(entry, LIMITS.item_chars));
  return { items: kept, truncated: list.length > limit };
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function roundOf(block) {
  const remediation = isPlainObject(block && block.remediation) ? block.remediation : {};
  const used = Number.isInteger(remediation.used) ? remediation.used : null;
  const max = Number.isInteger(remediation.max) ? remediation.max : null;
  return { used, max, remaining: used === null || max === null ? null : Math.max(max - used, 0) };
}

function fail(code, detail) {
  return { ok: false, code, detail };
}

/**
 * Build the v1 payload from validated controller data.
 *
 * The result also carries the exact request body to send: `body` is
 * `{"input": "<serialised payload>"}` and `bytes` is its UTF-8 size. Both are
 * produced here so the documented shape and the size limit are checked before the
 * controller writes the pending-dispatch marker.
 *
 * @param {object} input
 * @param {string} input.repository   owner/name (already verified against the event)
 * @param {string} input.run_id
 * @param {string} input.execution_key idempotency key for this dispatch
 * @param {object} input.block         ledger block (authorized scope lives here)
 * @param {object} input.pull_request  { number, head_sha }
 * @param {object} input.review        { reviewed_sha, verdict, review_id, submitted_at,
 *                                       blocking, non_blocking, evidence, summary }
 * @param {string} [input.now]
 * @returns {{ok: true, payload: object, body: {input: string}, bytes: number, fingerprint: object}
 *          | {ok: false, code: string, detail: string}}
 */
function buildRoutinePayload({ repository, run_id: runId, execution_key: executionKey, block, pull_request: pullRequest, review, now } = {}) {
  if (typeof repository !== 'string' || !REPOSITORY_RE.test(repository)) {
    return fail('PAYLOAD_INCOMPLETE', 'repository must be "owner/name"');
  }
  if (typeof runId !== 'string' || runId.trim().length === 0) {
    return fail('PAYLOAD_INCOMPLETE', 'run_id is required');
  }
  if (typeof executionKey !== 'string' || executionKey.trim().length === 0) {
    return fail('PAYLOAD_INCOMPLETE', 'execution_key is required for idempotency');
  }
  if (!isPlainObject(block)) {
    return fail('PAYLOAD_INCOMPLETE', 'a registered work block is required');
  }
  const blockId = typeof block.block_id === 'string' ? block.block_id.trim() : '';
  const branch = typeof block.branch === 'string' ? block.branch.trim() : '';
  if (!blockId) return fail('PAYLOAD_INCOMPLETE', 'work_block.block_id is required');
  if (!branch) return fail('PAYLOAD_INCOMPLETE', 'work_block.branch is required');
  const scope = Array.isArray(block.authorized_scope) ? block.authorized_scope.filter((entry) => typeof entry === 'string' && entry.trim()) : [];
  if (scope.length === 0) {
    return fail('PAYLOAD_INCOMPLETE', 'work_block.authorized_scope must list at least one authorized path');
  }

  if (!isPlainObject(pullRequest)) return fail('PAYLOAD_INCOMPLETE', 'pull_request is required');
  const prNumber = pullRequest.number;
  if (!Number.isInteger(prNumber) || prNumber <= 0) {
    return fail('PAYLOAD_INCOMPLETE', 'pull_request.number must be a positive integer');
  }

  if (!isPlainObject(review)) return fail('PAYLOAD_INCOMPLETE', 'a parsed review is required');
  const reviewedSha = typeof review.reviewed_sha === 'string' ? review.reviewed_sha.toLowerCase() : '';
  if (!SHA_RE.test(reviewedSha)) {
    return fail('PAYLOAD_INCOMPLETE', 'review.reviewed_sha must be a full 40-character SHA');
  }
  const verdict = typeof review.verdict === 'string' ? review.verdict.trim() : '';
  if (!verdict) return fail('PAYLOAD_INCOMPLETE', 'review.verdict is required');

  const rounds = roundOf(block);
  if (rounds.used === null || rounds.max === null) {
    return fail('PAYLOAD_INCOMPLETE', 'work_block.remediation must record used and max rounds');
  }

  const blocking = cleanList(review.blocking, LIMITS.blocking_findings);
  const nonBlocking = cleanList(review.non_blocking, LIMITS.non_blocking_findings);
  const evidence = cleanList(review.evidence, LIMITS.evidence);
  const summary = cleanList(review.summary, LIMITS.summary);
  const scopeEntries = cleanList(scope, LIMITS.scope_entries);

  const payload = {
    schema_version: SCHEMA_VERSION,
    kind: KIND,
    generated_at: now || new Date().toISOString(),
    repository,
    run_id: runId,
    execution_key: executionKey,
    work_block: {
      block_id: blockId,
      title: cleanText(block.title, 200),
      branch,
      baseline_sha: cleanText(block.baseline_sha, 64),
      head_sha: cleanText(block.head_sha, 64),
      prd_sha: cleanText(block.prd_sha, 64),
      agents_sha: cleanText(block.agents_sha, 64),
      authorized_scope: scopeEntries.items,
    },
    pull_request: {
      number: prNumber,
      head_sha: cleanText(pullRequest.head_sha || block.head_sha, 64),
    },
    review: {
      reviewed_sha: reviewedSha,
      verdict,
      review_id: review.review_id === undefined ? null : review.review_id,
      submitted_at: review.submitted_at || null,
      blocking_findings: blocking.items,
      non_blocking_findings: nonBlocking.items,
      evidence: evidence.items,
      summary: summary.items,
      content_trust: 'reviewer_reported_data',
      truncated: {
        blocking_findings: blocking.truncated,
        non_blocking_findings: nonBlocking.truncated,
        evidence: evidence.truncated,
        summary: summary.truncated,
      },
    },
    remediation: {
      round: rounds.used,
      max_rounds: rounds.max,
      rounds_remaining: rounds.remaining,
    },
    instructions: {
      authority: 'owner_authorized_ledger_scope',
      scope_source: 'ads-control ledger registration for this block',
    },
  };

  const encoded = encodeRoutineRequest(payload);
  if (!encoded.ok) return encoded;

  return {
    ok: true,
    payload,
    body: encoded.body,
    bytes: encoded.bytes,
    fingerprint: {
      schema_version: SCHEMA_VERSION,
      kind: KIND,
      block_id: blockId,
      pr_number: prNumber,
      reviewed_sha: reviewedSha,
      verdict,
      round: rounds.used,
    },
  };
}

/**
 * Encode a v1 payload into the documented request body: `{"input": "<JSON>"}`.
 *
 * Refuses a payload that is not v1, one that cannot be serialised, and one whose
 * serialised body exceeds `MAX_REQUEST_BYTES`. Nothing here touches the network or
 * the ledger, so callers can use it as the gate before a dispatch side effect.
 *
 * @param {object} payload a payload built by this module
 * @returns {{ok: true, body: {input: string}, bytes: number} | {ok: false, code: string, detail: string}}
 */
function encodeRoutineRequest(payload) {
  if (!isRoutinePayload(payload)) {
    return fail('PAYLOAD_INCOMPLETE', 'the payload does not satisfy the ads.remediation_request v1 contract');
  }
  let body;
  let bytes;
  try {
    body = { input: JSON.stringify(payload) };
    bytes = Buffer.byteLength(JSON.stringify(body), 'utf8');
  } catch (err) {
    return fail('PAYLOAD_INVALID', `the payload could not be serialised: ${err && err.message ? err.message : String(err)}`);
  }
  if (bytes > MAX_REQUEST_BYTES) {
    return fail(
      'PAYLOAD_TOO_LARGE',
      `request body is ${bytes} bytes; the Routine API accepts up to ${MAX_REQUEST_BYTES} bytes (256 KB)`,
    );
  }
  return { ok: true, body, bytes };
}

/** Is this an object this module would build (used as a last-check before dispatch)? */
function isRoutinePayload(value) {
  return (
    isPlainObject(value) &&
    value.schema_version === SCHEMA_VERSION &&
    value.kind === KIND &&
    isPlainObject(value.work_block) &&
    typeof value.work_block.block_id === 'string' &&
    isPlainObject(value.pull_request) &&
    Number.isInteger(value.pull_request.number) &&
    isPlainObject(value.review) &&
    typeof value.review.reviewed_sha === 'string'
  );
}

module.exports = {
  KIND,
  LIMITS,
  MAX_REQUEST_BYTES,
  SCHEMA_VERSION,
  buildRoutinePayload,
  encodeRoutineRequest,
  isRoutinePayload,
};
