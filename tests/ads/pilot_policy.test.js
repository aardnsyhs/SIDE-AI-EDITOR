'use strict';

const assert = require('assert/strict');
const { test } = require('./harness');
const { PILOT_EXCLUSIONS, findPilotExclusion } = require('../../ads/controller/pilot_policy');
const { createFakeGitHub } = require('./fake_github');
const { createGitHubStore } = require('../../ads/controller/github_store');
const { runController, EXIT_CODES } = require('../../ads/controller/controller');
const { createEmptyState, upsertBlock } = require('../../ads/controller/ledger');
const { writeState } = require('../../ads/controller/state_store');
const { REPO, baseConfig, makeRoutine, registerBlock, reviewEvent } = require('./helpers');
const { invokeRoutine } = require('../../ads/controller/routine_client');

const PR2_BRANCH = 'stage-4f-phase-2';

function makeFake() {
  const fake = createFakeGitHub({ repository: REPO, files: { 'PRD.md': '# PRD', 'AGENTS.md': '# AGENTS' } });
  fake.setPullRequest(1, { head: { ref: 'feature', sha: fake.seed.commit, repo: { full_name: REPO } } });
  fake.setFiles(1, ['electron/main.js']);
  fake.setPullRequest(2, { head: { ref: PR2_BRANCH, sha: fake.seed.commit, repo: { full_name: REPO } } });
  fake.setFiles(2, ['electron/main.js', 'electron/smoke_runner.js']);
  return fake;
}

function storeFor(fake) {
  return createGitHubStore({ token: fake.token, repository: REPO, fetchImpl: fake.fetch });
}

function routine() {
  const fakeRoutine = makeRoutine();
  return { ...fakeRoutine, invoke: (args) => invokeRoutine({ ...args, fetchImpl: fakeRoutine.fetchImpl }) };
}

test('pilot: the shipped policy excludes PR #2 and the stage-4f-phase-2 block', () => {
  assert.equal(PILOT_EXCLUSIONS.length >= 1, true);
  assert.equal(findPilotExclusion({ pr_number: 2 }).block_id, PR2_BRANCH);
  assert.equal(findPilotExclusion({ block_id: PR2_BRANCH }).pr_number, 2);
  assert.equal(findPilotExclusion({ block_id: PR2_BRANCH, pr_number: 2 }).pr_number, 2);
});

test('pilot: exclusion matches on either key and never on an unrelated block', () => {
  assert.equal(findPilotExclusion({ block_id: 'stage-4f-phase-2 ' }).pr_number, 2, 'whitespace is tolerated');
  assert.equal(findPilotExclusion({ pr_number: 3 }), null);
  assert.equal(findPilotExclusion({ block_id: 'stage-x', pr_number: 1 }), null);
  assert.equal(findPilotExclusion({}), null);
  assert.equal(findPilotExclusion(), null);
  assert.equal(findPilotExclusion({ pr_number: 2 }, []), null, 'an empty policy excludes nothing');
});

test('pilot: PR #2 cannot be registered at all', async () => {
  const fake = makeFake();
  const store = storeFor(fake);
  const result = await registerBlock({
    fake,
    store,
    config: {},
    overrides: {
      block_id: PR2_BRANCH,
      pr_number: 2,
      branch: PR2_BRANCH,
      authorized_scope: ['electron/main.js'],
    },
  });
  assert.equal(result.code, 'PILOT_EXCLUDED_REJECTED');
  assert.equal(result.exit_code, EXIT_CODES.HANDLED, 'a controlled rejection, not an uncaught error');
  assert.equal(fake.getRefSha('ads-control'), undefined, 'no ledger branch is created');
  assert.match(JSON.stringify(result.steps), /excluded from the pilot/);
});

test('pilot: a legacy PR #2 registration cannot dispatch, even with a fresh review', async () => {
  const fake = makeFake();
  const store = storeFor(fake);

  // Seed the ledger the way the accepted foundation already has it for PR #2: a
  // registration that predates the pilot exclusion.
  const seeded = upsertBlock(createEmptyState({ repository: REPO }), {
    block_id: 'stage-pilot',
    title: 'Pilot work on PR #2',
    pr_number: 2,
    branch: PR2_BRANCH,
    authorized_scope: ['electron/main.js'],
    baseline_sha: fake.seed.commit,
    prd_sha: fake.seed.commit,
    agents_sha: fake.seed.commit,
  });
  assert.equal(seeded.ok, true, JSON.stringify(seeded.errors || []));
  const written = await writeState(store, { state: seeded.state, message: 'seed PR #2 registration', expectedRefSha: null });
  assert.equal(written.ok, true, written.detail);
  const ledgerBefore = fake.getRefSha('ads-control');

  const r = routine();
  const result = await runController({
    config: baseConfig(),
    event: reviewEvent({ sha: fake.prs.get(2).head.sha, verdict: 'NOT READY', pr: 2, reviewId: 9001 }),
    github: store,
    invoke: r.invoke,
  });

  assert.equal(result.code, 'PILOT_EXCLUDED_REJECTED', JSON.stringify(result.steps));
  assert.equal(result.exit_code, EXIT_CODES.HANDLED);
  assert.match(String(result.detail || JSON.stringify(result.steps)), /excluded from the pilot/);
  assert.equal(r.calls.length, 0, 'no routine call may be made for PR #2');
  assert.equal(fake.getRefSha('ads-control'), ledgerBefore, 'the approach must not write the ledger');
  assert.equal(fake.getRefSha('ads-lock'), undefined, 'the lock is released');
});
