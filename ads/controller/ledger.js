/**
 * ADS state ledger: schema, validation and pure state transitions.
 *
 * The ledger is a single JSON document (ads/state.json) that lives on the
 * dedicated ads-control branch. Every transition here is pure: it receives a
 * state document and returns a new one, so rejected events provably do not
 * mutate anything.
 */

'use strict';

const crypto = require('crypto');

const SCHEMA_VERSION = 1;
const LEDGER_PATH = 'ads/state.json';
const LEDGER_BRANCH = 'ads-control';
const LOCK_BRANCH = 'ads-lock';
const DEFAULT_REMEDIATION_MAX = 2;
const MAX_EVENTS_PER_BLOCK = 100;
// Review dedupe evidence lives outside the capped event history on purpose: the
// event list is a rolling log, so keeping "this review was already applied" only
// there would forget it after 100 events and a replayed review would consume
// another remediation round.
const MAX_APPLIED_REVIEWS = 200;
const SHA_RE = /^[0-9a-f]{40}$/;
const EXECUTION_STATUSES = Object.freeze([
  'IDLE',
  'PENDING',
  'UNKNOWN',
  'COMPLETED',
  'FAILED',
  'REJECTED',
  'ROUNDS_EXHAUSTED',
  'BUSY',
]);

const VERDICT_MAP = Object.freeze({
  READY: 'READY',
  'NOT READY': 'NOT_READY',
  BLOCKED: 'BLOCKED',
  'NEEDS OWNER DECISION': 'NEEDS_OWNER_DECISION',
  'PROJECT COMPLETE': 'PROJECT_COMPLETE',
});

const VERDICTS = Object.freeze(Object.values(VERDICT_MAP));

const ROUND_FREE_VERDICTS = Object.freeze(['BLOCKED', 'NEEDS_OWNER_DECISION']);
const TERMINAL_EXECUTION_STATUSES = Object.freeze(['UNKNOWN', 'COMPLETED', 'FAILED', 'REJECTED', 'ROUNDS_EXHAUSTED', 'BUSY']);

function nowIso(now) {
  const value = now instanceof Date ? now : new Date(now === undefined ? Date.now() : now);
  return value.toISOString();
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function normalizeVerdict(raw) {
  if (typeof raw !== 'string') return null;
  const key = raw.trim().replace(/_/g, ' ').replace(/\s+/g, ' ').toUpperCase();
  return VERDICT_MAP[key] || null;
}

function isSha(value) {
  return typeof value === 'string' && SHA_RE.test(value);
}

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

/** Stable JSON serialisation so event keys do not depend on key order. */
function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const parts = Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`);
    return `{${parts.join(',')}}`;
  }
  return JSON.stringify(value === undefined ? null : value);
}

function eventKey(kind, payload) {
  return sha256(`${kind}:${canonicalJson(payload)}`);
}

function createEmptyState({ repository, now } = {}) {
  if (typeof repository !== 'string' || !/^[^/]+\/[^/]+$/.test(repository)) {
    throw new Error('createEmptyState requires repository as "owner/name"');
  }
  const stamp = nowIso(now);
  return {
    schema_version: SCHEMA_VERSION,
    repository,
    created_at: stamp,
    updated_at: stamp,
    blocks: [],
  };
}

function validateState(state) {
  const errors = [];
  if (!state || typeof state !== 'object' || Array.isArray(state)) {
    return { ok: false, errors: ['state must be an object'] };
  }
  if (state.schema_version !== SCHEMA_VERSION) {
    errors.push(`schema_version must be ${SCHEMA_VERSION}`);
  }
  if (typeof state.repository !== 'string' || !/^[^/]+\/[^/]+$/.test(state.repository)) {
    errors.push('repository must be "owner/name"');
  }
  for (const field of ['created_at', 'updated_at']) {
    if (typeof state[field] !== 'string' || Number.isNaN(Date.parse(state[field]))) {
      errors.push(`${field} must be an ISO timestamp`);
    }
  }
  if (!Array.isArray(state.blocks)) {
    errors.push('blocks must be an array');
    return { ok: false, errors };
  }
  const seen = new Set();
  state.blocks.forEach((block, index) => {
    const where = `blocks[${index}]`;
    if (!block || typeof block !== 'object') {
      errors.push(`${where} must be an object`);
      return;
    }
    if (typeof block.block_id !== 'string' || block.block_id.length === 0) {
      errors.push(`${where}.block_id is required`);
    } else if (seen.has(block.block_id)) {
      errors.push(`${where}.block_id duplicated (${block.block_id})`);
    } else {
      seen.add(block.block_id);
    }
    for (const field of ['baseline_sha', 'prd_sha', 'agents_sha']) {
      if (!isSha(block[field])) errors.push(`${where}.${field} must be a 40-char lowercase SHA`);
    }
    if (block.head_sha !== null && !isSha(block.head_sha)) {
      errors.push(`${where}.head_sha must be a 40-char lowercase SHA or null`);
    }
    if (!Number.isInteger(block.pr_number) || block.pr_number <= 0) {
      errors.push(`${where}.pr_number must be a positive integer`);
    }
    if (typeof block.branch !== 'string' || block.branch.length === 0) {
      errors.push(`${where}.branch is required`);
    }
    if (!Array.isArray(block.authorized_scope) || block.authorized_scope.length === 0) {
      errors.push(`${where}.authorized_scope must be a non-empty array`);
    }
    const remediation = block.remediation || {};
    if (!Number.isInteger(remediation.max) || remediation.max < 0) {
      errors.push(`${where}.remediation.max must be a non-negative integer`);
    }
    if (!Number.isInteger(remediation.used) || remediation.used < 0) {
      errors.push(`${where}.remediation.used must be a non-negative integer`);
    }
    if (Number.isInteger(remediation.max) && Number.isInteger(remediation.used) && remediation.used > remediation.max) {
      errors.push(`${where}.remediation.used cannot exceed max`);
    }
    if (block.verdict !== null && !VERDICTS.includes(block.verdict)) {
      errors.push(`${where}.verdict must be one of ${VERDICTS.join(', ')} or null`);
    }
    if (!Array.isArray(block.events)) {
      errors.push(`${where}.events must be an array`);
    }
    if (block.applied_reviews !== undefined) {
      if (!Array.isArray(block.applied_reviews)) {
        errors.push(`${where}.applied_reviews must be an array when present`);
      } else {
        block.applied_reviews.forEach((entry, position) => {
          if (!entry || typeof entry !== 'object') {
            errors.push(`${where}.applied_reviews[${position}] must be an object`);
            return;
          }
          if (typeof entry.key !== 'string' || entry.key.length === 0) {
            errors.push(`${where}.applied_reviews[${position}].key is required`);
          }
          if (!VERDICTS.includes(entry.verdict)) {
            errors.push(`${where}.applied_reviews[${position}].verdict must be one of ${VERDICTS.join(', ')}`);
          }
        });
      }
    }
    const execution = block.execution || {};
    if (!EXECUTION_STATUSES.includes(execution.status)) {
      errors.push(`${where}.execution.status must be one of ${EXECUTION_STATUSES.join(', ')}`);
    }
    if (execution.dispatch_key !== undefined && execution.dispatch_key !== null && typeof execution.dispatch_key !== 'string') {
      errors.push(`${where}.execution.dispatch_key must be a string when present`);
    }
  });
  return { ok: errors.length === 0, errors };
}

function createBlock(block) {
  const verdict = block.verdict === undefined ? null : block.verdict;
  if (verdict !== null && !VERDICTS.includes(verdict)) {
    throw new Error(`unknown verdict ${verdict}`);
  }
  if (!isSha(block.baseline_sha)) throw new Error('baseline_sha must be a 40-char SHA');
  if (!isSha(block.prd_sha)) throw new Error('prd_sha must be a 40-char SHA');
  if (!isSha(block.agents_sha)) throw new Error('agents_sha must be a 40-char SHA');
  if (block.head_sha !== undefined && block.head_sha !== null && !isSha(block.head_sha)) {
    throw new Error('head_sha must be a 40-char SHA or null');
  }
  const stamp = nowIso(block.now);
  return {
    block_id: block.block_id,
    title: block.title || block.block_id,
    pr_number: block.pr_number,
    branch: block.branch,
    authorized_scope: [...(block.authorized_scope || [])],
    baseline_sha: block.baseline_sha,
    prd_sha: block.prd_sha,
    agents_sha: block.agents_sha,
    head_sha: block.head_sha === undefined ? null : block.head_sha,
    review: block.review || null,
    verdict,
    remediation: {
      max: Number.isInteger(block.remediation_max) ? block.remediation_max : DEFAULT_REMEDIATION_MAX,
      used: 0,
    },
    execution: { status: 'IDLE', run_id: null, updated_at: stamp, detail: null },
    events: [],
    applied_reviews: [],
    timestamps: { created_at: stamp, updated_at: stamp },
  };
}

function getBlock(state, selector) {
  if (!state || !Array.isArray(state.blocks)) return null;
  const { block_id: blockId, pr_number: prNumber, branch } = selector || {};
  return (
    state.blocks.find((candidate) => {
      if (blockId && candidate.block_id === blockId) return true;
      if (prNumber && candidate.pr_number === prNumber) return true;
      if (branch && candidate.branch === branch) return true;
      return false;
    }) || null
  );
}

/** Register a work block. Idempotent: re-registering identical data is a no-op. */
function upsertBlock(state, block) {
  const next = clone(state);
  const incoming = createBlock(block);
  const existing = getBlock(next, { block_id: incoming.block_id });
  if (existing) {
    const sameScope = canonicalJson(existing.authorized_scope) === canonicalJson(incoming.authorized_scope);
    if (existing.baseline_sha !== incoming.baseline_sha || !sameScope) {
      return {
        ok: false,
        code: 'BLOCK_IDENTITY_CONFLICT',
        errors: ['block_id already registered with a different baseline_sha or authorized_scope'],
        state,
      };
    }
    return { ok: true, duplicate: true, state, block: existing };
  }
  if (getBlock(next, { pr_number: incoming.pr_number }) || getBlock(next, { branch: incoming.branch })) {
    return {
      ok: false,
      code: 'BLOCK_IDENTITY_CONFLICT',
      errors: ['pr_number or branch already registered to another block'],
      state,
    };
  }
  next.blocks.push(incoming);
  next.updated_at = nowIso(block.now);
  const check = validateState(next);
  if (!check.ok) return { ok: false, code: 'INVALID_STATE', errors: check.errors, state };
  return { ok: true, duplicate: false, state: next, block: incoming };
}

function appendEvent(state, blockId, event, now) {
  const next = clone(state);
  const block = getBlock(next, { block_id: blockId });
  if (!block) throw new Error(`appendEvent: unknown block ${blockId}`);
  const existing = block.events.find((candidate) => candidate.event_key === event.event_key);
  if (existing) return { ok: false, code: 'DUPLICATE_EVENT', state, block, existing };
  const stamp = nowIso(now);
  block.events.push({
    event_key: event.event_key,
    kind: event.kind,
    outcome: event.outcome,
    run_id: event.run_id || null,
    detail: event.detail || null,
    at: stamp,
  });
  if (block.events.length > MAX_EVENTS_PER_BLOCK) {
    block.events = block.events.slice(block.events.length - MAX_EVENTS_PER_BLOCK);
  }
  block.timestamps.updated_at = stamp;
  next.updated_at = stamp;
  return { ok: true, state: next, block };
}

function hasEvent(block, key) {
  return Boolean(block && Array.isArray(block.events) && block.events.some((event) => event.event_key === key));
}

/**
 * Logical identity of a review: PR, reviewed commit and verdict.
 *
 * The GitHub review id is deliberately excluded. Muse can publish the same
 * logical review twice (edited body, re-submitted review, a second review object
 * for an unchanged verdict), and each incarnation carries a different id. Keying
 * on the id would let those duplicates consume additional remediation rounds.
 */
function reviewKeyFor(block, { reviewed_sha: reviewedSha, verdict }) {
  return eventKey('review', {
    pr_number: block.pr_number,
    reviewed_sha: reviewedSha,
    verdict: normalizeVerdict(verdict) || verdict,
  });
}

/** Legacy key (pre-round-1 ledger) that included the GitHub review id. */
function legacyReviewKeyFor(block, { reviewed_sha: reviewedSha, verdict, review_id: reviewId }) {
  if (reviewId === undefined || reviewId === null) return null;
  return eventKey('review', {
    review_id: reviewId,
    pr_number: block.pr_number,
    reviewed_sha: reviewedSha,
    verdict: normalizeVerdict(verdict) || verdict,
  });
}

/**
 * Has this logical review already been applied?
 *
 * The capped event log is not sufficient evidence (it forgets after 100 events),
 * so the durable `applied_reviews` record is authoritative, with the event log
 * and the current review record as additional sources for ledgers written
 * before that record existed.
 */
function hasAppliedReview(block, key) {
  if (!block) return false;
  if (Array.isArray(block.applied_reviews) && block.applied_reviews.some((entry) => entry && entry.key === key)) {
    return true;
  }
  return hasEvent(block, key);
}

function recordAppliedReview(block, { key, reviewed_sha: reviewedSha, verdict, review_id: reviewId, at }) {
  if (!Array.isArray(block.applied_reviews)) block.applied_reviews = [];
  if (block.applied_reviews.some((entry) => entry && entry.key === key)) return;
  block.applied_reviews.push({
    key,
    sha: reviewedSha,
    verdict,
    review_id: reviewId === undefined ? null : reviewId,
    at,
  });
  if (block.applied_reviews.length > MAX_APPLIED_REVIEWS) {
    block.applied_reviews = block.applied_reviews.slice(block.applied_reviews.length - MAX_APPLIED_REVIEWS);
  }
}

/**
 * Apply a Muse review to a block.
 * Returns a decision; never mutates the caller's state.
 */
function applyReview(state, review, { now } = {}) {
  const next = clone(state);
  const block = getBlock(next, { block_id: review.block_id, pr_number: review.pr_number });
  if (!block) return { ok: false, code: 'BLOCK_UNKNOWN', state };
  const verdict = normalizeVerdict(review.verdict);
  if (!verdict) return { ok: false, code: 'INVALID_VERDICT', state };
  if (!isSha(review.reviewed_sha)) return { ok: false, code: 'INVALID_SHA', state };
  if (!isSha(block.head_sha)) {
    return { ok: false, code: 'BLOCK_HEAD_UNKNOWN', state, detail: 'block has no recorded head_sha' };
  }
  if (review.reviewed_sha !== block.head_sha) {
    return {
      ok: false,
      code: 'STALE_REVIEW_SHA',
      state,
      detail: `reviewed ${review.reviewed_sha} != current head ${block.head_sha}`,
    };
  }
  const key = reviewKeyFor(block, { reviewed_sha: review.reviewed_sha, verdict });
  if (hasAppliedReview(block, key)) {
    return { ok: false, code: 'DUPLICATE_EVENT', state, detail: 'review already applied', event_key: key };
  }
  // Ledgers written before round 1 keyed reviews by GitHub review id; a repeat of
  // such a review must still be recognised as a duplicate.
  const legacyKey = legacyReviewKeyFor(block, {
    reviewed_sha: review.reviewed_sha,
    verdict,
    review_id: review.review_id,
  });
  if (legacyKey && hasAppliedReview(block, legacyKey)) {
    return { ok: false, code: 'DUPLICATE_EVENT', state, detail: 'review already applied (legacy key)', event_key: legacyKey };
  }

  const stamp = nowIso(now);
  const record = {
    sha: review.reviewed_sha,
    verdict,
    review_id: review.review_id || null,
    submitted_at: review.submitted_at || stamp,
    blocking: Array.isArray(review.blocking) ? [...review.blocking] : [],
    non_blocking: Array.isArray(review.non_blocking) ? [...review.non_blocking] : [],
    evidence: Array.isArray(review.evidence) ? [...review.evidence] : [],
  };
  block.review = record;
  block.verdict = verdict;

  let action = 'NONE';
  let roundsRemaining = block.remediation.max - block.remediation.used;

  if (ROUND_FREE_VERDICTS.includes(verdict)) {
    action = 'ESCALATE_TO_OWNER';
  } else if (verdict === 'READY') {
    action = 'OWNER_MERGE_DECISION';
  } else if (verdict === 'PROJECT_COMPLETE') {
    action = 'OWNER_COMPLETION_CONFIRMATION';
  } else if (verdict === 'NOT_READY') {
    if (block.remediation.used >= block.remediation.max) {
      return {
        ok: false,
        code: 'ROUNDS_EXHAUSTED',
        state,
        detail: `remediation rounds used ${block.remediation.used}/${block.remediation.max}`,
      };
    }
    block.remediation.used += 1;
    roundsRemaining = block.remediation.max - block.remediation.used;
    action = 'REMEDIATE';
  }

  block.timestamps.updated_at = stamp;
  block.execution = { ...block.execution, updated_at: stamp };
  next.updated_at = stamp;
  recordAppliedReview(block, {
    key,
    reviewed_sha: review.reviewed_sha,
    verdict,
    review_id: review.review_id || null,
    at: stamp,
  });
  const appended = appendEvent(next, block.block_id, {
    event_key: key,
    kind: 'review',
    outcome: action,
    detail: `${verdict} for ${review.reviewed_sha}`,
  }, now);
  return {
    ok: true,
    action,
    verdict,
    block_id: block.block_id,
    reviewed_sha: review.reviewed_sha,
    rounds_used: block.remediation.used,
    rounds_max: block.remediation.max,
    rounds_remaining: roundsRemaining,
    event_key: key,
    state: appended.state,
  };
}

/**
 * Advance the implementation SHA under review.
 *
 * Only a commit that is currently the PR head may become the recorded head, so
 * the ledger never points at superseded code.
 */
function advanceHead(state, { block_id: blockId, head_sha: headSha, reason }, { now } = {}) {
  const next = clone(state);
  const block = getBlock(next, { block_id: blockId });
  if (!block) return { ok: false, code: 'BLOCK_UNKNOWN', state };
  if (!isSha(headSha)) return { ok: false, code: 'INVALID_SHA', state };
  if (block.head_sha === headSha) return { ok: true, changed: false, state, block };
  const stamp = nowIso(now);
  const previous = block.head_sha;
  block.head_sha = headSha;
  block.timestamps.updated_at = stamp;
  next.updated_at = stamp;
  const appended = appendEvent(next, blockId, {
    event_key: eventKey('head', { block_id: blockId, from: previous, to: headSha }),
    kind: 'head',
    outcome: 'ADVANCED',
    detail: reason || `head ${previous || 'none'} -> ${headSha}`,
  }, now);
  return { ok: true, changed: true, state: appended.state, block: appended.block, previous };
}

/**
 * Record the intent to invoke the routine, before the call is made.
 *
 * This is the crash-consistency marker: it is written to the ledger ahead of the
 * dispatch, so a dispatch that succeeded but whose result write failed leaves a
 * visible `PENDING` record instead of vanishing. `dispatch_key` is the durable
 * idempotency key for the dispatch (it survives event-log retention), so a
 * replayed review can see that a dispatch was already issued.
 *
 * Exactly-once is NOT claimed: the marker proves a dispatch was attempted, not
 * that the routine received it.
 */
function beginExecution(state, { block_id: blockId, event_key: key, run_id: runId, detail }, { now } = {}) {
  if (typeof key !== 'string' || key.length === 0) {
    return { ok: false, code: 'INVALID_EVENT_KEY', state };
  }
  const next = clone(state);
  const block = getBlock(next, { block_id: blockId });
  if (!block) return { ok: false, code: 'BLOCK_UNKNOWN', state };
  if (block.execution && block.execution.dispatch_key === key) {
    return { ok: false, code: 'DISPATCH_ALREADY_ISSUED', state, block, detail: 'dispatch marker already recorded' };
  }
  if (hasEvent(block, key)) return { ok: false, code: 'DUPLICATE_EVENT', state, block };
  const stamp = nowIso(now);
  block.execution = {
    status: 'PENDING',
    run_id: runId || null,
    updated_at: stamp,
    detail: detail || null,
    dispatch_key: key,
    dispatch_recorded_at: stamp,
    outcome_verified: false,
  };
  block.timestamps.updated_at = stamp;
  next.updated_at = stamp;
  return { ok: true, state: next, block };
}

/** The durable dispatch marker for this block, if a dispatch was ever issued. */
function getPendingDispatch(block) {
  if (!block || !block.execution) return null;
  if (block.execution.status !== 'PENDING') return null;
  const key = block.execution.dispatch_key;
  return typeof key === 'string' && key.length > 0 ? { key, run_id: block.execution.run_id || null } : null;
}

/** Record the outcome of a routine invocation and append the audit event. */
function finishExecution(state, { block_id: blockId, event_key: key, run_id: runId, status, outcome, detail, evidence }, { now } = {}) {
  if (!TERMINAL_EXECUTION_STATUSES.includes(status)) {
    return { ok: false, code: 'INVALID_STATUS', state, detail: `status must be one of ${TERMINAL_EXECUTION_STATUSES.join(', ')}` };
  }
  const next = clone(state);
  const block = getBlock(next, { block_id: blockId });
  if (!block) return { ok: false, code: 'BLOCK_UNKNOWN', state };
  const stamp = nowIso(now);
  block.execution = {
    ...block.execution,
    status,
    run_id: runId || null,
    updated_at: stamp,
    detail: detail || null,
    evidence: evidence || null,
  };
  block.timestamps.updated_at = stamp;
  next.updated_at = stamp;
  const appended = appendEvent(next, blockId, {
    event_key: key,
    kind: 'execution',
    outcome: outcome || status,
    run_id: runId || null,
    detail: detail || null,
  }, now);
  if (!appended.ok) return { ok: false, code: appended.code, state };
  return { ok: true, state: appended.state, block: appended.block };
}

function describeBlock(block) {
  if (!block) return 'no block';
  return [
    `block=${block.block_id}`,
    `pr=#${block.pr_number}`,
    `branch=${block.branch}`,
    `head=${block.head_sha || 'unknown'}`,
    `verdict=${block.verdict || 'none'}`,
    `rounds=${block.remediation.used}/${block.remediation.max}`,
    `execution=${block.execution ? block.execution.status : 'unknown'}`,
  ].join(' ');
}

module.exports = {
  DEFAULT_REMEDIATION_MAX,
  LEDGER_BRANCH,
  LEDGER_PATH,
  LOCK_BRANCH,
  MAX_EVENTS_PER_BLOCK,
  ROUND_FREE_VERDICTS,
  SCHEMA_VERSION,
  TERMINAL_EXECUTION_STATUSES,
  VERDICTS,
  VERDICT_MAP,
  advanceHead,
  appendEvent,
  applyReview,
  beginExecution,
  canonicalJson,
  clone,
  createBlock,
  createEmptyState,
  describeBlock,
  eventKey,
  finishExecution,
  getBlock,
  getPendingDispatch,
  hasAppliedReview,
  hasEvent,
  isSha,
  legacyReviewKeyFor,
  normalizeVerdict,
  nowIso,
  reviewKeyFor,
  sha256,
  upsertBlock,
  validateState,
};
