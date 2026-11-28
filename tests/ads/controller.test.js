'use strict';

const assert = require('assert/strict');
const { test } = require('./harness');
const { createFakeGitHub } = require('./fake_github');
const { createGitHubStore } = require('../../ads/controller/github_store');
const { runController, isInScope, EXIT_CODES } = require('../../ads/controller/controller');
const { invokeRoutine } = require('../../ads/controller/routine_client');
const { acquireLock, releaseLock } = require('../../ads/controller/lock');
const { readState, writeState } = require('../../ads/controller/state_store');
const { advanceHead, applyReview, getBlock } = require('../../ads/controller/ledger');
const { REPO, advancePrHead, baseConfig, makeRoutine, registerEvent, reviewEvent, reviewBody, registerBlock } = require('./helpers');

function makeFake({ files = { 'PRD.md': '# PRD', 'AGENTS.md': '# AGENTS' } } = {}) {
  const fake = createFakeGitHub({ repository: REPO, files });
  fake.setPullRequest(1, { head: { ref: 'feature', sha: fake.seed.commit, repo: { full_name: REPO } } });
  fake.setFiles(1, ['electron/main.js']);
  return fake;
}

async function setupRegistered({ config = {}, fake = makeFake(), registerOverrides = {} } = {}) {
  const store = createGitHubStore({ token: fake.token, repository: REPO, fetchImpl: fake.fetch });
  const reg = await registerBlock({ fake, store, config, overrides: registerOverrides });
  assert.equal(reg.ok, true, `registration failed: ${reg.code} ${JSON.stringify(reg.steps)}`);
  return { fake, store, reg, headSha: fake.prs.get(1).head.sha };
}

async function ledger(fake) {
  const store = createGitHubStore({ token: fake.token, repository: REPO, fetchImpl: fake.fetch });
  return readState(store);
}

function routine(overrides) {
  const fakeRoutine = makeRoutine(overrides);
  return { ...fakeRoutine, invoke: (args) => invokeRoutine({ ...args, fetchImpl: fakeRoutine.fetchImpl }) };
}

test('controller: an invalid baseline SHA is rejected before content is resolved', async () => {
  const fake = makeFake();
  const store = createGitHubStore({ token: fake.token, repository: REPO, fetchImpl: fake.fetch });
  const result = await runController({
    config: baseConfig(),
    event: { ...registerEvent({ baseline_sha: 'not-a-sha', authorized_scope: ['electron/main.js'] }) },
    github: store,
  });
  assert.equal(result.code, 'DISPATCH_INPUT_REJECTED');
  assert.equal(result.exit_code, EXIT_CODES.HANDLED, 'controlled rejection, not an uncaught error');
  assert.equal(fake.getRefSha('ads-control'), undefined, 'nothing is written on an invalid baseline');
  const contentCalls = fake.calls.filter((call) => call.path.includes('/contents/') || call.path.includes('/git/trees/'));
  assert.equal(contentCalls.length, 0, 'repository content is never resolved for an invalid baseline');
});

test('controller: a dry-run registration writes no persistent state', async () => {
  const fake = makeFake();
  const store = createGitHubStore({ token: fake.token, repository: REPO, fetchImpl: fake.fetch });
  const result = await registerBlock({ fake, store, config: { dry_run: true }, overrides: { authorized_scope: ['electron/main.js'] } });
  assert.equal(result.ok, true);
  assert.equal(result.action, 'DRY_RUN');
  assert.equal(result.ledger_commit, null);
  assert.equal(fake.getRefSha('ads-control'), undefined, 'a dry run must not create the ledger branch');
  assert.equal(fake.getRefSha('ads-lock'), undefined);
});

test('controller: a bootstrap write requires ADS_ALLOW_BOOTSTRAP', async () => {
  const fake = makeFake();
  const store = createGitHubStore({ token: fake.token, repository: REPO, fetchImpl: fake.fetch });
  const result = await registerBlock({
    fake,
    store,
    config: { allow_bootstrap: false },
    overrides: { authorized_scope: ['electron/main.js'] },
  });
  assert.equal(result.code, 'LEDGER_MISSING_REJECTED');
  assert.equal(result.exit_code, EXIT_CODES.HANDLED);
  assert.equal(fake.getRefSha('ads-control'), undefined, 'no ledger without bootstrap authorization');
});

test('controller: a truncated pull request file listing fails closed', async () => {
  const fake = makeFake();
  const thousand = Array.from({ length: 1000 }, (unused, index) => `src/file-${index}.js`);
  fake.setFiles(1, thousand);
  const { store, headSha } = await setupRegistered({ fake });
  const before = fake.getRefSha('ads-control');
  const r = routine();

  const result = await runController({ config: baseConfig(), event: reviewEvent({ sha: headSha }), github: store, invoke: r.invoke });
  assert.equal(result.code, 'SCOPE_LISTING_INCOMPLETE_REJECTED');
  assert.equal(result.exit_code, EXIT_CODES.HANDLED);
  assert.equal(r.calls.length, 0, 'no dispatch on an incomplete scope evaluation');
  assert.equal(fake.getRefSha('ads-control'), before, 'the ledger is untouched');
});

test('controller: a multi-page pull request file listing is read in full', async () => {
  const fake = makeFake();
  const many = Array.from({ length: 150 }, (unused, index) => `electron/generated-${index}.js`);
  fake.setFiles(1, many);
  const { store, headSha } = await setupRegistered({ fake, registerOverrides: { authorized_scope: ['electron/'] } });
  const r = routine();

  const result = await runController({ config: baseConfig(), event: reviewEvent({ sha: headSha }), github: store, invoke: r.invoke });
  assert.equal(result.ok, true, `expected acceptance, got ${result.code}`);
  assert.equal(r.calls.length, 1, 'all 150 files were listed and every one is in scope');
});

test('controller: repository mismatch is refused before any write', async () => {
  const fake = makeFake();
  const store = createGitHubStore({ token: fake.token, repository: REPO, fetchImpl: fake.fetch });
  const result = await runController({
    config: baseConfig(),
    event: { ...reviewEvent({ sha: fake.seed.commit }), repository: 'other/repo' },
    github: store,
  });
  assert.equal(result.code, 'REPOSITORY_MISMATCH');
  assert.equal(result.exit_code, EXIT_CODES.HANDLED);
  assert.equal(fake.getRefSha('ads-control'), undefined, 'unauthorized events must not write the ledger');
  assert.equal(fake.getRefSha('ads-lock'), undefined);
});

test('controller: a review without the marker is refused and writes nothing', async () => {
  const { fake, store, headSha } = await setupRegistered();
  const before = fake.getRefSha('ads-control');
  const result = await runController({
    config: baseConfig(),
    event: reviewEvent({ sha: headSha, body: `Looks good to me.\n\n${reviewBody({ sha: headSha })}` }),
    github: store,
  });
  assert.equal(result.code, 'MARKER_MISSING_REJECTED');
  assert.equal(fake.getRefSha('ads-control'), before);
  assert.equal(fake.getRefSha('ads-lock'), undefined, 'lock must be released on rejection');
  assert.equal(routine().calls.length, 0);
});

test('controller: an unregistered PR is refused without touching the ledger', async () => {
  const { fake, store } = await setupRegistered();
  const before = fake.getRefSha('ads-control');
  const result = await runController({
    config: baseConfig(),
    event: reviewEvent({ sha: fake.prs.get(1).head.sha, pr: 999 }),
    github: store,
  });
  assert.equal(result.code, 'BLOCK_UNKNOWN_REJECTED');
  assert.equal(fake.getRefSha('ads-control'), before);
  assert.equal(fake.getRefSha('ads-lock'), undefined);
});

test('controller: NOT READY review invokes the routine once and records UNKNOWN', async () => {
  const { fake, store, headSha } = await setupRegistered();
  const r = routine();
  const result = await runController({
    config: baseConfig(),
    event: reviewEvent({ sha: headSha }),
    github: store,
    invoke: r.invoke,
  });

  assert.equal(result.exit_code, EXIT_CODES.HANDLED, JSON.stringify(result.steps));
  assert.equal(result.code, 'ACCEPTED');
  assert.equal(r.calls.length, 1);
  assert.equal(r.calls[0].url, 'https://code.ml.ai/api/routines/routine-abc/run');
  assert.equal(r.calls[0].headers.Authorization, `Bearer ${baseConfig().api_key}`);
  assert.equal(fake.getRefSha('ads-lock'), undefined, 'lock must be released');

  const read = await ledger(fake);
  const block = getBlock(read.state, { block_id: 'stage-x' });
  assert.equal(block.remediation.used, 1);
  assert.equal(block.verdict, 'NOT_READY');
  assert.equal(block.execution.status, 'UNKNOWN', 'an accepted dispatch is UNKNOWN, not SUCCESS');
  assert.equal(block.execution.evidence.http_status, 202, 'the fake routine reports the documented started status');
  assert.equal(JSON.stringify(read.state).includes(baseConfig().api_key), false, 'ledger must not contain the key');

  const commits = fake.calls.filter((call) => call.method === 'POST' && call.path.endsWith('/git/commits'));
  assert.equal(commits.length >= 2, true, 'ledger history is committed, not stored in an artifact');
});

test('controller: redelivering the same review is a duplicate and does not invoke twice', async () => {
  const { fake, store, headSha } = await setupRegistered();
  const r = routine();
  const event = reviewEvent({ sha: headSha });
  const first = await runController({ config: baseConfig(), event, github: store, invoke: r.invoke });
  assert.equal(first.code, 'ACCEPTED');
  const refAfterFirst = fake.getRefSha('ads-control');

  const second = await runController({ config: baseConfig(), event, github: store, invoke: r.invoke });
  assert.equal(second.code, 'DUPLICATE_EVENT');
  assert.equal(second.exit_code, EXIT_CODES.HANDLED);
  assert.equal(r.calls.length, 1, 'the routine must be invoked exactly once');
  assert.equal(fake.getRefSha('ads-control'), refAfterFirst, 'duplicates must not add commits');

  const read = await ledger(fake);
  assert.equal(getBlock(read.state, { block_id: 'stage-x' }).remediation.used, 1);
});

test('controller: stale review SHA is refused and the ledger is unchanged', async () => {
  const { fake, store } = await setupRegistered();
  const oldHead = fake.prs.get(1).head.sha;
  const newHead = advancePrHead(fake);
  const before = fake.getRefSha('ads-control');
  const r = routine();

  const result = await runController({
    config: baseConfig(),
    event: reviewEvent({ sha: oldHead }),
    github: store,
    invoke: r.invoke,
  });
  assert.equal(result.code, 'STALE_REVIEW_SHA_REJECTED');
  assert.match(result.detail, new RegExp(newHead));
  assert.equal(r.calls.length, 0);
  assert.equal(fake.getRefSha('ads-control'), before);

  const accepted = await runController({
    config: baseConfig(),
    event: reviewEvent({ sha: newHead, reviewId: 6002 }),
    github: store,
    invoke: r.invoke,
  });
  assert.equal(accepted.code, 'ACCEPTED');
  const read = await ledger(fake);
  assert.equal(getBlock(read.state, { block_id: 'stage-x' }).head_sha, newHead, 'reviewing the new head advances it');
});

test('controller: remediation stops at two rounds and refuses a third', async () => {
  const { fake, store, headSha } = await setupRegistered();
  const r = routine();

  const round1 = await runController({ config: baseConfig(), event: reviewEvent({ sha: headSha, reviewId: 1 }), github: store, invoke: r.invoke });
  assert.equal(round1.code, 'ACCEPTED');

  const head2 = advancePrHead(fake);
  const round2 = await runController({ config: baseConfig(), event: reviewEvent({ sha: head2, reviewId: 2 }), github: store, invoke: r.invoke });
  assert.equal(round2.code, 'ACCEPTED');

  const head3 = advancePrHead(fake);
  const before = fake.getRefSha('ads-control');
  const round3 = await runController({ config: baseConfig(), event: reviewEvent({ sha: head3, reviewId: 3 }), github: store, invoke: r.invoke });
  assert.equal(round3.code, 'ROUNDS_EXHAUSTED_REJECTED');
  assert.equal(r.calls.length, 2, 'a third remediation must never be dispatched');
  assert.equal(fake.getRefSha('ads-control'), before);

  const read = await ledger(fake);
  assert.equal(getBlock(read.state, { block_id: 'stage-x' }).remediation.used, 2);
});

test('controller: BLOCKED records the verdict, consumes no round, dispatches nothing', async () => {
  const { fake, store, headSha } = await setupRegistered();
  const r = routine();
  const result = await runController({
    config: baseConfig(),
    event: reviewEvent({ sha: headSha, verdict: 'BLOCKED' }),
    github: store,
    invoke: r.invoke,
  });
  assert.equal(result.code, 'ACCEPTED');
  assert.equal(result.action, 'ESCALATE_TO_OWNER');
  assert.equal(r.calls.length, 0);
  const read = await ledger(fake);
  const block = getBlock(read.state, { block_id: 'stage-x' });
  assert.equal(block.verdict, 'BLOCKED');
  assert.equal(block.remediation.used, 0);
});

test('controller: out-of-scope PR changes are refused before the routine runs', async () => {
  const { fake, store, headSha } = await setupRegistered();
  fake.setFiles(1, ['electron/main.js', 'scripts/render_orchestrator.py']);
  const r = routine();
  const result = await runController({ config: baseConfig(), event: reviewEvent({ sha: headSha }), github: store, invoke: r.invoke });
  assert.equal(result.code, 'SCOPE_VIOLATION_REJECTED');
  assert.match(result.detail, /render_orchestrator/);
  assert.equal(r.calls.length, 0);
});

test('controller: an active lock blocks a concurrent run and never writes', async () => {
  const { fake, store, headSha } = await setupRegistered();
  const held = await acquireLock({ store, runId: 'someone-else', holder: 'machine-b' });
  assert.equal(held.acquired, true);
  const before = fake.getRefSha('ads-control');
  const r = routine();

  const result = await runController({
    config: baseConfig({ run_id: 'run-9' }),
    event: reviewEvent({ sha: headSha }),
    github: store,
    invoke: r.invoke,
  });
  assert.equal(result.code, 'LOCK_HELD');
  assert.equal(result.exit_code, EXIT_CODES.CONTENTION);
  assert.equal(r.calls.length, 0);
  assert.equal(fake.getRefSha('ads-control'), before);

  await releaseLock({ store, runId: 'someone-else' });
});

test('controller: an interrupted run is recovered from the ledger instead of double counting', async () => {
  const { fake, store, headSha } = await setupRegistered();

  // Simulate a crash after the review was recorded but before the routine ran.
  const read = await ledger(fake);
  let state = read.state;
  const advanced = advanceHead(state, { block_id: 'stage-x', head_sha: headSha });
  state = advanced.state;
  const applied = applyReview(state, {
    block_id: 'stage-x',
    reviewed_sha: headSha,
    verdict: 'NOT_READY',
    review_id: 5001,
    submitted_at: '2026-11-28T00:00:00Z',
  });
  assert.equal(applied.ok, true);
  const written = await writeState(store, { state: applied.state, message: 'ads: simulated crash', expectedRefSha: read.ref_sha });
  assert.equal(written.ok, true);

  const r = routine();
  const result = await runController({
    config: baseConfig(),
    event: reviewEvent({ sha: headSha, reviewId: 5001 }),
    github: store,
    invoke: r.invoke,
  });
  assert.equal(result.code, 'ACCEPTED', JSON.stringify(result.steps));
  assert.equal(r.calls.length, 1, 'recovery runs the routine exactly once');

  const after = await ledger(fake);
  const block = getBlock(after.state, { block_id: 'stage-x' });
  assert.equal(block.remediation.used, 1, 'recovery must not consume a second round');
  assert.equal(block.execution.status, 'UNKNOWN');
});

test('controller: a lost compare-and-swap is reported, not forced', async () => {
  const { fake, store, headSha } = await setupRegistered();
  fake.injectFault('PATCH', '/git/refs/heads/ads-control', 422);
  const r = routine();
  const before = fake.getRefSha('ads-control');

  const result = await runController({ config: baseConfig(), event: reviewEvent({ sha: headSha }), github: store, invoke: r.invoke });
  assert.equal(result.code, 'CAS_CONFLICT');
  assert.equal(result.exit_code, EXIT_CODES.CONTENTION);
  // The write that loses the swap is the pending-dispatch marker, which is
  // persisted before the call: nothing may be dispatched when it cannot be recorded.
  assert.equal(r.calls.length, 0, 'no dispatch without a persisted idempotency marker');
  assert.equal(fake.getRefSha('ads-control'), before, 'the losing write must not modify the ledger');
  assert.equal(fake.getRefSha('ads-lock'), undefined, 'lock released even on contention');
});

test('controller: a dispatch whose result write fails is not dispatched twice', async () => {
  const { fake, store, headSha } = await setupRegistered();
  const r = routine();

  // Let the marker write through, then fail the result write once.
  let patches = 0;
  const flaky = Object.create(store);
  for (const name of ['getRef', 'getCommit', 'getContent', 'getFileSha', 'createRef', 'deleteRef', 'updateRef', 'createCommit', 'createTree', 'createBlob', 'listPullRequestFiles', 'deleteRefIfExists']) {
    if (typeof store[name] === 'function') flaky[name] = (...args) => store[name](...args);
  }
  flaky.updateRef = async (...args) => {
    if (args[0] === 'ads-control') {
      patches += 1;
      if (patches === 2) return { ok: false, code: 'CAS_CONFLICT', detail: 'injected lost swap' };
    }
    return store.updateRef(...args);
  };

  const first = await runController({ config: baseConfig(), event: reviewEvent({ sha: headSha }), github: flaky, invoke: r.invoke });
  assert.equal(first.exit_code, EXIT_CODES.CONTENTION, 'the lost result write is contention, not success');
  assert.equal(r.calls.length, 1, 'the routine was invoked exactly once');

  const afterCrash = await ledger(fake);
  let block = getBlock(afterCrash.state, { block_id: 'stage-x' });
  assert.equal(block.execution.status, 'PENDING', 'the pending marker survives the failed result write');
  assert.ok(block.execution.dispatch_key, 'the marker carries a durable dispatch key');

  const second = await runController({ config: baseConfig(), event: reviewEvent({ sha: headSha }), github: store, invoke: r.invoke });
  assert.equal(second.code, 'DISPATCH_RECONCILE_REQUIRED');
  assert.equal(second.action, 'RECONCILE');
  assert.equal(r.calls.length, 1, 'a replayed review must not dispatch a second time');

  const afterReplay = await ledger(fake);
  block = getBlock(afterReplay.state, { block_id: 'stage-x' });
  assert.equal(block.execution.status, 'UNKNOWN', 'recovery records the unverified outcome, not a success');
  assert.equal(block.remediation.used, 1, 'replay consumes no extra round');
});

test('controller: dry run records the decision without calling the API', async () => {
  const { fake, store, headSha } = await setupRegistered();
  let networkCalls = 0;
  const invoke = async (args) => {
    if (args.dryRun !== true) networkCalls += 1;
    return invokeRoutine({
      ...args,
      fetchImpl: async () => {
        networkCalls += 1;
        return { status: 200, headers: { get: () => null }, text: async () => '{}' };
      },
    });
  };
  const result = await runController({ config: baseConfig({ dry_run: true }), event: reviewEvent({ sha: headSha }), github: store, invoke });
  assert.equal(result.code, 'ACCEPTED');
  assert.equal(networkCalls, 0, 'a dry run must not reach code.ml.ai');
  const read = await ledger(fake);
  const block = getBlock(read.state, { block_id: 'stage-x' });
  assert.equal(block.execution.status, 'UNKNOWN');
  assert.equal(block.execution.evidence.dry_run, true);
});

test('controller: a missing credential fails closed without a network call', async () => {
  const { fake, store, headSha } = await setupRegistered();
  let networkCalls = 0;
  const invoke = async (args) =>
    invokeRoutine({
      ...args,
      fetchImpl: async () => {
        networkCalls += 1;
        return { status: 200, headers: { get: () => null }, text: async () => '{}' };
      },
    });
  const result = await runController({
    config: baseConfig({ api_key: '' }),
    event: reviewEvent({ sha: headSha }),
    github: store,
    invoke,
  });
  assert.equal(result.code, 'EXECUTION_FAILED');
  assert.equal(result.exit_code, EXIT_CODES.EXECUTION_FAILED);
  assert.equal(networkCalls, 0);
  const read = await ledger(fake);
  assert.equal(getBlock(read.state, { block_id: 'stage-x' }).execution.status, 'FAILED');
});

test('controller: a corrupt ledger stops the run and releases the lock', async () => {
  const { fake, store, headSha } = await setupRegistered();
  const blob = fake.addBlob('{broken');
  const tree = fake.addTree([{ path: 'ads/state.json', mode: '100644', type: 'blob', sha: blob }]);
  const commit = fake.addCommit({ message: 'corrupt ledger', tree, parents: [fake.getRefSha('ads-control')] });
  fake.setRef('ads-control', commit);

  const r = routine();
  const result = await runController({ config: baseConfig(), event: reviewEvent({ sha: headSha }), github: store, invoke: r.invoke });
  assert.equal(result.code, 'CORRUPT_STATE');
  assert.equal(result.exit_code, EXIT_CODES.ERROR);
  assert.equal(fake.getRefSha('ads-lock'), undefined);
  assert.equal(r.calls.length, 0);
});

test('controller: block registration is idempotent and refuses a stale head', async () => {
  const { fake, store } = await setupRegistered();
  const again = await registerBlock({ fake, store, overrides: {} });
  assert.equal(again.code, 'DUPLICATE_EVENT');

  const stale = await registerBlock({ fake, store, overrides: { block_id: 'other', head_sha: 'f'.repeat(40) } });
  assert.equal(stale.code, 'STALE_HEAD_REJECTED');
});

test('controller: registration is refused without a bootstrap opt-in', async () => {
  const fake = makeFake();
  const store = createGitHubStore({ token: fake.token, repository: REPO, fetchImpl: fake.fetch });
  const result = await registerBlock({ fake, store, config: { allow_bootstrap: false } });
  assert.equal(result.code, 'LEDGER_MISSING_REJECTED');
  assert.equal(fake.getRefSha('ads-control'), undefined);
});

test('controller: a PR on another base repository is refused', async () => {
  const { fake, store, headSha } = await setupRegistered();
  fake.setPullRequest(1, { base: { ref: 'main', sha: fake.seed.commit, repo: { full_name: 'fork/repo' } } });
  const result = await runController({ config: baseConfig(), event: reviewEvent({ sha: headSha }), github: store });
  assert.equal(result.code, 'BASE_REPOSITORY_REJECTED');
});

test('controller: scope matching supports exact paths and directory prefixes', () => {
  assert.equal(isInScope('electron/main.js', ['electron/main.js']), true);
  assert.equal(isInScope('electron/main.js', ['electron/']), true);
  assert.equal(isInScope('electron/other.js', ['electron/main.js']), false);
  assert.equal(isInScope('electron/main.js', []), false);
});

test('controller: reviews from outside the reviewer allowlist are refused', async () => {
  const { fake, store, headSha } = await setupRegistered();
  const before = fake.getRefSha('ads-control');
  const r = routine();

  const anonymous = await runController({
    config: baseConfig({ allowed_reviewers: [] }),
    event: reviewEvent({ sha: headSha }),
    github: store,
    invoke: r.invoke,
  });
  assert.equal(anonymous.code, 'REVIEWER_ALLOWLIST_MISSING_REJECTED');

  const stranger = await runController({
    config: baseConfig(),
    event: { ...reviewEvent({ sha: headSha }), review_author: 'random-user' },
    github: store,
    invoke: r.invoke,
  });
  assert.equal(stranger.code, 'REVIEWER_NOT_AUTHORIZED_REJECTED');
  assert.equal(fake.getRefSha('ads-control'), before);
  assert.equal(r.calls.length, 0);
});

test('controller: reviewer allowlist matching is case-insensitive', async () => {
  const { fake, store, headSha } = await setupRegistered();
  const r = routine();
  const result = await runController({
    config: baseConfig({ allowed_reviewers: ['Muse-Reviewer'] }),
    event: reviewEvent({ sha: headSha }),
    github: store,
    invoke: r.invoke,
  });
  assert.equal(result.code, 'ACCEPTED', JSON.stringify(result.steps));
  assert.equal(r.calls.length, 1);
  assert.equal(fake.getRefSha('ads-lock'), undefined);
});

test('controller: the dispatch body is the documented {"input":"<payload>"} envelope', async () => {
  // Regression for the pilot blocker: the controller used to forward an unset
  // ADS_ROUTINE_REQUEST_BODY, so every dispatch POSTed "{}" and the routine
  // received no block, PR, SHA, scope, verdict or round. The body must now be the
  // documented {"input":"<JSON string>"} with the complete v1 payload inside it.
  const { fake, store, headSha } = await setupRegistered();
  const r = routine();
  const result = await runController({
    config: baseConfig(),
    event: reviewEvent({ sha: headSha, body: reviewBody({ sha: headSha, blocking: ['B1: guard missing'] }) }),
    github: store,
    invoke: r.invoke,
  });

  assert.equal(result.code, 'ACCEPTED', JSON.stringify(result.steps));
  assert.equal(r.calls.length, 1);
  const sent = r.calls[0].body;
  assert.notDeepEqual(sent, {}, 'an empty payload must never be dispatched');
  assert.deepEqual(Object.keys(sent), ['input'], 'the outer body is exactly the documented field');
  assert.equal(typeof sent.input, 'string');

  const body = JSON.parse(sent.input);
  assert.equal(body.schema_version, 1);
  assert.equal(body.kind, 'ads.remediation_request');
  assert.equal(body.repository, REPO);
  assert.equal(body.work_block.block_id, 'stage-x');
  assert.equal(body.work_block.branch, 'feature');
  assert.deepEqual(body.work_block.authorized_scope, ['electron/main.js', 'src/']);
  assert.equal(body.pull_request.number, 1);
  assert.equal(body.pull_request.head_sha, headSha);
  assert.equal(body.review.reviewed_sha, headSha);
  assert.equal(body.review.verdict, 'NOT_READY');
  assert.deepEqual(body.review.blocking_findings, ['B1: guard missing']);
  assert.equal(body.review.content_trust, 'reviewer_reported_data');
  assert.equal(body.remediation.round, 1);
  assert.equal(body.remediation.max_rounds, 2);
  assert.equal(r.calls[0].headers['Idempotency-Key'], body.execution_key);
  assert.match(body.execution_key, /^[A-Za-z0-9._:-]{1,100}$/, 'the key fits the documented grammar');
  assert.equal(fake.getRefSha('ads-lock'), undefined);
});

test('controller: an HTTP 200 duplicate is recorded as a prior run, not a new dispatch', async () => {
  const { fake, store, headSha } = await setupRegistered();
  const r = routine({ status: 200, payload: { run_id: 'run-77' } });
  const result = await runController({
    config: baseConfig(),
    event: reviewEvent({ sha: headSha }),
    github: store,
    invoke: r.invoke,
  });

  assert.equal(result.code, 'DUPLICATE_PRIOR_RUN', JSON.stringify(result.steps));
  assert.equal(result.exit_code, EXIT_CODES.HANDLED, 'a duplicate is not a controller fault');
  assert.match(result.detail, /earlier run/);
  assert.equal(r.calls.length, 1);

  const read = await ledger(fake);
  const block = getBlock(read.state, { block_id: 'stage-x' });
  assert.equal(block.execution.status, 'UNKNOWN', 'the earlier run is not claimed as this run');
  assert.equal(block.execution.evidence.outcome, 'DUPLICATE_PRIOR_RUN');
  assert.equal(block.execution.evidence.response.request_id, 'run-77', 'the earlier run id is kept as evidence');

  const replay = await runController({
    config: baseConfig(),
    event: reviewEvent({ sha: headSha }),
    github: store,
    invoke: r.invoke,
  });
  assert.equal(replay.code, 'DUPLICATE_EVENT');
  assert.equal(r.calls.length, 1, 'a duplicate response never becomes a second dispatch');
});

test('controller: an oversized payload is refused before the marker and the round', async () => {
  // Scope entries are bounded per item but not in count, so a large-but-valid
  // registration plus a long review can exceed the documented 256 KB body limit.
  const filler = 'x'.repeat(1000);
  const { fake, store, headSha } = await setupRegistered({
    registerOverrides: { authorized_scope: ['electron/main.js', ...Array.from({ length: 200 }, (_, i) => `${filler}${i}`)] },
  });
  const before = fake.getRefSha('ads-control');
  const r = routine();
  const blocking = Array.from({ length: 50 }, (_, i) => `${filler}${i}`);
  const result = await runController({
    config: baseConfig(),
    event: reviewEvent({ sha: headSha, body: reviewBody({ sha: headSha, blocking, nonBlocking: blocking, evidence: blocking }) }),
    github: store,
    invoke: r.invoke,
  });

  assert.equal(result.code, 'ROUTINE_PAYLOAD_REJECTED', JSON.stringify(result.steps));
  assert.equal(result.exit_code, EXIT_CODES.HANDLED, 'a controlled payload rejection');
  assert.equal(r.calls.length, 0, 'the oversized body never reaches the API');
  assert.equal(fake.getRefSha('ads-control'), before, 'no pending marker is written');
  assert.equal(fake.getRefSha('ads-lock'), undefined, 'the lock is released');

  const read = await ledger(fake);
  const block = getBlock(read.state, { block_id: 'stage-x' });
  assert.equal(block.remediation.used, 0, 'no remediation round is consumed');
  assert.equal(block.execution.status, 'IDLE', 'no PENDING record is left behind');
});

test('controller: a missing or invalid routine id is refused before the marker and the round', async () => {
  for (const routineId of ['', 'bad id']) {
    const { fake, store, headSha } = await setupRegistered();
    const before = fake.getRefSha('ads-control');
    const r = routine();
    const result = await runController({
      config: baseConfig({ routine_id: routineId }),
      event: reviewEvent({ sha: headSha }),
      github: store,
      invoke: r.invoke,
    });

    assert.equal(result.code, 'ROUTINE_CONFIG_REJECTED', JSON.stringify(result.steps));
    assert.equal(result.exit_code, EXIT_CODES.HANDLED, 'a controlled configuration error');
    assert.equal(r.calls.length, 0, 'no dispatch without a usable routine id');
    assert.equal(fake.getRefSha('ads-control'), before, 'no pending marker is written');
    assert.equal(fake.getRefSha('ads-lock'), undefined, 'the lock is released');

    const read = await readState(store);
    assert.equal(read.ok, true, JSON.stringify(read.errors || []));
    const block = getBlock(read.state, { block_id: 'stage-x' });
    assert.equal(block.remediation.used, 0, 'no remediation round is consumed');
    assert.equal(block.execution.status, 'IDLE', 'no PENDING record is left behind');
    assert.equal(block.verdict, null, 'the review is not recorded, so it can be replayed');
  }
});
