'use strict';

const assert = require('assert/strict');
const { test } = require('./harness');
const {
  advanceHead,
  applyReview,
  createBlock,
  createEmptyState,
  eventKey,
  finishExecution,
  getBlock,
  hasEvent,
  upsertBlock,
  validateState,
} = require('../../ads/controller/ledger');

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const C = 'c'.repeat(40);
const D = 'd'.repeat(40);

function emptyState() {
  return createEmptyState({ repository: 'owner/repo', now: '2026-11-28T00:00:00.000Z' });
}

function blockInput(overrides = {}) {
  return {
    block_id: 'stage-x',
    pr_number: 2,
    branch: 'feature',
    authorized_scope: ['electron/main.js'],
    baseline_sha: A,
    prd_sha: B,
    agents_sha: C,
    head_sha: D,
    remediation_max: 2,
    now: '2026-11-28T00:00:00.000Z',
    ...overrides,
  };
}

function stateWithBlock(overrides = {}) {
  const result = upsertBlock(emptyState(), blockInput(overrides));
  assert.equal(result.ok, true, 'block registration should succeed');
  return result.state;
}

function review(overrides = {}) {
  return {
    block_id: 'stage-x',
    reviewed_sha: D,
    verdict: 'NOT_READY',
    review_id: 1001,
    submitted_at: '2026-11-28T01:00:00.000Z',
    blocking: ['one'],
    non_blocking: [],
    evidence: ['tests pass'],
    ...overrides,
  };
}

test('ledger: event keys are stable regardless of property order', () => {
  const one = eventKey('review', { a: 1, b: [1, 2] });
  const two = eventKey('review', { b: [1, 2], a: 1 });
  assert.equal(one, two);
  assert.notEqual(one, eventKey('execution', { a: 1, b: [1, 2] }));
});

test('ledger: empty state validates and rejects a bad repository', () => {
  const state = emptyState();
  assert.equal(validateState(state).ok, true);
  assert.throws(() => createEmptyState({ repository: 'no-slash' }));
});

test('ledger: upsertBlock is idempotent but refuses identity drift', () => {
  const first = upsertBlock(emptyState(), blockInput());
  assert.equal(first.ok, true);
  assert.equal(first.duplicate, false);

  const again = upsertBlock(first.state, blockInput());
  assert.equal(again.ok, true);
  assert.equal(again.duplicate, true);

  const drift = upsertBlock(first.state, blockInput({ baseline_sha: B }));
  assert.equal(drift.ok, false);
  assert.equal(drift.code, 'BLOCK_IDENTITY_CONFLICT');

  const scopeDrift = upsertBlock(first.state, blockInput({ authorized_scope: ['electron/'] }));
  assert.equal(scopeDrift.ok, false);
  assert.equal(scopeDrift.code, 'BLOCK_IDENTITY_CONFLICT');
});

test('ledger: a PR number or branch cannot be claimed by two blocks', () => {
  const state = stateWithBlock();
  const samePr = upsertBlock(state, blockInput({ block_id: 'other', branch: 'other-branch' }));
  assert.equal(samePr.ok, false);
  assert.equal(samePr.code, 'BLOCK_IDENTITY_CONFLICT');
});

test('ledger: stale review SHA is rejected and leaves state untouched', () => {
  const state = stateWithBlock();
  const before = JSON.stringify(state);
  const result = applyReview(state, review({ reviewed_sha: C }));
  assert.equal(result.ok, false);
  assert.equal(result.code, 'STALE_REVIEW_SHA');
  assert.equal(JSON.stringify(state), before, 'rejected review must not mutate the caller state');
});

test('ledger: invalid verdict and abbreviated SHA are rejected', () => {
  const state = stateWithBlock();
  assert.equal(applyReview(state, review({ verdict: 'LGTM' })).code, 'INVALID_VERDICT');
  assert.equal(applyReview(state, review({ reviewed_sha: D.slice(0, 7) })).code, 'INVALID_SHA');
});

test('ledger: unknown block is rejected without mutation', () => {
  const state = stateWithBlock();
  assert.equal(applyReview(state, review({ block_id: 'nope', pr_number: undefined })).code, 'BLOCK_UNKNOWN');
  assert.equal(applyReview(state, review({ block_id: undefined, pr_number: 99 })).code, 'BLOCK_UNKNOWN');
});

test('ledger: NOT READY consumes exactly one round and caps at two', () => {
  let state = stateWithBlock();
  const first = applyReview(state, review({ review_id: 1, reviewed_sha: D }));
  assert.equal(first.ok, true);
  assert.equal(first.action, 'REMEDIATE');
  assert.equal(first.rounds_used, 1);
  state = advanceHead(first.state, { block_id: 'stage-x', head_sha: B }, { now: '2026-11-28T02:00:00.000Z' }).state;

  const second = applyReview(state, review({ review_id: 2, reviewed_sha: B }));
  assert.equal(second.ok, true);
  assert.equal(second.rounds_used, 2);
  assert.equal(second.rounds_remaining, 0);
  state = advanceHead(second.state, { block_id: 'stage-x', head_sha: C }, { now: '2026-11-28T03:00:00.000Z' }).state;

  const third = applyReview(state, review({ review_id: 3, reviewed_sha: C }));
  assert.equal(third.ok, false);
  assert.equal(third.code, 'ROUNDS_EXHAUSTED');
  assert.equal(getBlock(third.state, { block_id: 'stage-x' }).remediation.used, 2);
});

test('ledger: a repeated review of the same PR, SHA and verdict consumes no round', () => {
  const first = applyReview(stateWithBlock(), review({ review_id: 1, reviewed_sha: D }));
  assert.equal(first.ok, true);
  assert.equal(first.rounds_used, 1);

  // Same logical review, different GitHub review id: not a new round.
  const repeat = applyReview(first.state, review({ review_id: 2, reviewed_sha: D }));
  assert.equal(repeat.ok, false);
  assert.equal(repeat.code, 'DUPLICATE_EVENT');
  assert.equal(getBlock(repeat.state, { block_id: 'stage-x' }).remediation.used, 1);

  // A changed verdict is a legitimate new review, even at the same SHA.
  const changedVerdict = applyReview(first.state, review({ review_id: 3, reviewed_sha: D, verdict: 'BLOCKED' }));
  assert.equal(changedVerdict.ok, true);
  assert.equal(changedVerdict.rounds_used, 1);

  // A changed reviewed SHA (one new commit) is a legitimate new review.
  const advanced = advanceHead(changedVerdict.state, { block_id: 'stage-x', head_sha: B }, { now: '2026-11-28T02:00:00.000Z' }).state;
  const changedSha = applyReview(advanced, review({ review_id: 4, reviewed_sha: B }));
  assert.equal(changedSha.ok, true);
  assert.equal(changedSha.rounds_used, 2);
});

test('ledger: review dedupe survives event-history retention', () => {
  const first = applyReview(stateWithBlock(), review({ review_id: 1, reviewed_sha: D }));
  assert.equal(first.ok, true);
  let state = first.state;

  // Fill the capped event log past its retention limit (100).
  for (let index = 0; index < 130; index += 1) {
    const fillerSha = (index + 1).toString(16).padStart(40, '0');
    state = advanceHead(state, { block_id: 'stage-x', head_sha: fillerSha }, { now: '2026-11-28T02:00:00.000Z' }).state;
    const appended = applyReview(state, review({ review_id: 100 + index, reviewed_sha: fillerSha, verdict: 'BLOCKED' }));
    assert.equal(appended.ok, true, `filler review ${index} should be accepted`);
    state = appended.state;
  }
  const block = getBlock(state, { block_id: 'stage-x' });
  assert.equal(block.events.length, 100, 'event history is capped');
  assert.ok(
    !hasEvent(block, eventKey('review', { pr_number: 2, reviewed_sha: D, verdict: 'NOT_READY' })),
    'the original review event has been evicted from the capped history',
  );
  assert.equal(block.applied_reviews.length > 0, true, 'dedupe evidence is kept outside the capped history');

  // Rewind the head to the originally reviewed commit and replay the review.
  state = advanceHead(state, { block_id: 'stage-x', head_sha: D }, { now: '2026-11-28T02:00:00.000Z' }).state;
  const replay = applyReview(state, review({ review_id: 9999, reviewed_sha: D }));
  assert.equal(replay.ok, false, 'a replay after retention must still be a duplicate');
  assert.equal(replay.code, 'DUPLICATE_EVENT');
  assert.equal(getBlock(replay.state, { block_id: 'stage-x' }).remediation.used, block.remediation.used);
});

test('ledger: BLOCKED and NEEDS OWNER DECISION never consume rounds', () => {
  let state = stateWithBlock();
  const shas = [D, B, C];
  ['BLOCKED', 'NEEDS_OWNER_DECISION', 'BLOCKED'].forEach((verdict, index) => {
    if (index > 0) {
      state = advanceHead(state, { block_id: 'stage-x', head_sha: shas[index] }, { now: '2026-11-28T02:00:00.000Z' }).state;
    }
    const result = applyReview(state, review({ verdict, review_id: 100 + index, reviewed_sha: shas[index] }));
    assert.equal(result.ok, true, `${verdict} should be accepted`);
    assert.equal(result.action, 'ESCALATE_TO_OWNER');
    assert.equal(result.rounds_used, 0, `${verdict} must not consume a round`);
    state = result.state;
  });
  assert.equal(getBlock(state, { block_id: 'stage-x' }).remediation.used, 0);
  assert.equal(getBlock(state, { block_id: 'stage-x' }).remediation.max, 2);
});

test('ledger: READY and PROJECT COMPLETE consume no rounds', () => {
  let state = stateWithBlock();
  const ready = applyReview(state, review({ verdict: 'READY', review_id: 11 }));
  assert.equal(ready.ok, true);
  assert.equal(ready.action, 'OWNER_MERGE_DECISION');
  assert.equal(ready.rounds_used, 0);
  state = ready.state;

  const complete = applyReview(state, review({ verdict: 'PROJECT COMPLETE', review_id: 12 }));
  assert.equal(complete.ok, true);
  assert.equal(complete.action, 'OWNER_COMPLETION_CONFIRMATION');
  assert.equal(complete.rounds_used, 0);
});

test('ledger: redelivering the same review is a duplicate and consumes no round', () => {
  const state = stateWithBlock();
  const first = applyReview(state, review({ review_id: 7 }));
  assert.equal(first.ok, true);
  const replay = applyReview(first.state, review({ review_id: 7 }));
  assert.equal(replay.ok, false);
  assert.equal(replay.code, 'DUPLICATE_EVENT');
  assert.equal(getBlock(replay.state, { block_id: 'stage-x' }).remediation.used, 1);
});

test('ledger: validateState rejects malformed documents', () => {
  const state = stateWithBlock();
  const badVersion = JSON.parse(JSON.stringify(state));
  badVersion.schema_version = 99;
  assert.equal(validateState(badVersion).ok, false);

  const badSha = JSON.parse(JSON.stringify(state));
  badSha.blocks[0].baseline_sha = 'not-a-sha';
  assert.equal(validateState(badSha).ok, false);

  const overUsed = JSON.parse(JSON.stringify(state));
  overUsed.blocks[0].remediation.used = 5;
  assert.equal(validateState(overUsed).ok, false);

  const dupIds = JSON.parse(JSON.stringify(state));
  dupIds.blocks.push(JSON.parse(JSON.stringify(dupIds.blocks[0])));
  assert.equal(validateState(dupIds).ok, false);

  assert.equal(validateState(null).ok, false);
});

test('ledger: advanceHead records a transition and is idempotent', () => {
  const state = stateWithBlock({ head_sha: D });
  const advanced = advanceHead(state, { block_id: 'stage-x', head_sha: A });
  assert.equal(advanced.ok, true);
  assert.equal(advanced.changed, true);
  assert.equal(advanced.block.head_sha, A);
  assert.equal(hasEvent(advanced.block, eventKey('head', { block_id: 'stage-x', from: D, to: A })), true);

  const again = advanceHead(advanced.state, { block_id: 'stage-x', head_sha: A });
  assert.equal(again.changed, false);
  assert.equal(advanceHead(state, { block_id: 'stage-x', head_sha: 'xyz' }).code, 'INVALID_SHA');
});

test('ledger: finishExecution refuses non-terminal statuses', () => {
  const state = stateWithBlock();
  const bad = finishExecution(state, { block_id: 'stage-x', event_key: 'k', status: 'SUCCESS', outcome: 'SUCCESS' });
  assert.equal(bad.ok, false);
  assert.equal(bad.code, 'INVALID_STATUS');

  const ok = finishExecution(state, {
    block_id: 'stage-x',
    event_key: 'k',
    status: 'UNKNOWN',
    outcome: 'ACCEPTED_UNKNOWN',
    detail: 'no status endpoint',
  });
  assert.equal(ok.ok, true);
  assert.equal(getBlock(ok.state, { block_id: 'stage-x' }).execution.status, 'UNKNOWN');
});

test('ledger: block creation refuses unset specification SHAs', () => {
  assert.throws(() => createBlock(blockInput({ prd_sha: null })), /prd_sha/);
  assert.throws(() => createBlock(blockInput({ agents_sha: 'x' })), /agents_sha/);
});
