'use strict';

const assert = require('assert/strict');
const { test } = require('./harness');
const { createGitHubStore } = require('../../ads/controller/github_store');
const { acquireLock, parseLockMessage, readLock, releaseLock } = require('../../ads/controller/lock');
const { readState, writeState } = require('../../ads/controller/state_store');
const { createEmptyState } = require('../../ads/controller/ledger');
const { REPO, makeStore } = require('./helpers');
const { createFakeGitHub } = require('./fake_github');

function setup() {
  const fake = createFakeGitHub({ repository: REPO, files: { 'PRD.md': '# PRD', 'AGENTS.md': '# AGENTS' } });
  return { fake, store: makeStore(fake) };
}

test('lock: acquiring creates an atomic ref and is visible to a second run', async () => {
  const { fake, store } = setup();
  const first = await acquireLock({ store, runId: 'run-a', holder: 'machine-a', now: Date.parse('2026-11-28T00:00:00Z') });
  assert.equal(first.acquired, true);
  assert.equal(fake.getRefSha('ads-lock'), first.ref_sha);

  const second = await acquireLock({ store, runId: 'run-b', holder: 'machine-b', now: Date.parse('2026-11-28T00:00:10Z') });
  assert.equal(second.acquired, false);
  assert.equal(second.code, 'LOCK_HELD');
  assert.equal(second.run_id, 'run-a');
  assert.equal(fake.getRefSha('ads-lock'), first.ref_sha, 'the loser must not disturb the holder');
});

test('lock: an expired lock is taken over and the previous holder is recorded', async () => {
  const { fake, store } = setup();
  const t0 = Date.parse('2026-11-28T00:00:00Z');
  const first = await acquireLock({ store, runId: 'run-a', holder: 'machine-a', ttlSeconds: 60, now: t0 });
  assert.equal(first.acquired, true);

  const early = await acquireLock({ store, runId: 'run-b', holder: 'machine-b', ttlSeconds: 60, now: t0 + 30_000 });
  assert.equal(early.acquired, false);

  const late = await acquireLock({ store, runId: 'run-c', holder: 'machine-c', ttlSeconds: 60, now: t0 + 61_000 });
  assert.equal(late.acquired, true);
  assert.equal(late.taken_over.run_id, 'run-a');
  assert.equal(late.taken_over.reason, 'expired');
  assert.notEqual(fake.getRefSha('ads-lock'), first.ref_sha);
});

test('lock: unreadable lock metadata is treated as stale, not as a permanent deadlock', async () => {
  const { fake, store } = setup();
  const tree = fake.addTree([]);
  const sha = fake.addCommit({ message: 'not json at all', tree, parents: [] });
  fake.setRef('ads-lock', sha);

  const result = await acquireLock({ store, runId: 'run-x', holder: 'machine-x', now: Date.parse('2026-11-28T00:00:00Z') });
  assert.equal(result.acquired, true);
  assert.equal(result.taken_over.reason, 'unreadable lock metadata');
});

test('lock: release is owner-only and idempotent', async () => {
  const { fake, store } = setup();
  const lock = await acquireLock({ store, runId: 'run-a', holder: 'machine-a' });

  const foreign = await releaseLock({ store, runId: 'run-b' });
  assert.equal(foreign.released, false);
  assert.equal(foreign.code, 'HELD_BY_OTHER');
  assert.equal(fake.getRefSha('ads-lock'), lock.ref_sha);

  const own = await releaseLock({ store, runId: 'run-a' });
  assert.equal(own.released, true);
  assert.equal(fake.getRefSha('ads-lock'), undefined);

  const again = await releaseLock({ store, runId: 'run-a' });
  assert.equal(again.released, true);
  assert.equal(again.already, true);
});

test('lock: takeover is a fast-forward of the observed lock, never a delete-and-recreate', async () => {
  const { fake, store } = setup();
  const t0 = Date.parse('2026-11-28T00:00:00Z');
  const first = await acquireLock({ store, runId: 'run-a', holder: 'machine-a', ttlSeconds: 60, now: t0 });
  const late = await acquireLock({ store, runId: 'run-c', holder: 'machine-c', ttlSeconds: 60, now: t0 + 61_000 });
  assert.equal(late.acquired, true);
  assert.equal(late.takeover, 'fast-forward');
  const commit = fake.objects.get(late.ref_sha);
  assert.equal(commit.parents[0], first.ref_sha, 'the new lock commit must descend from the lock it replaced');
  assert.equal(fake.getRefSha('ads-lock'), late.ref_sha);
});

test('lock: a takeover that loses the compare-and-swap never disturbs the winner', async () => {
  const { fake, store } = setup();
  const t0 = Date.parse('2026-11-28T00:00:00Z');
  const first = await acquireLock({ store, runId: 'run-a', holder: 'machine-a', ttlSeconds: 60, now: t0 });
  const staleSha = first.ref_sha;
  const staleCommit = fake.objects.get(staleSha);

  // Runner B read the expired lock first; runner A then wins the takeover. B's
  // compare-and-swap is now against a ref that has moved.
  const winner = await acquireLock({ store, runId: 'run-b', holder: 'machine-b', ttlSeconds: 600, now: t0 + 61_000 });
  assert.equal(winner.acquired, true);

  let reads = 0;
  const staleView = {
    getRef: async (branch) => {
      reads += 1;
      if (reads === 1) return staleSha;
      return store.getRef(branch);
    },
    getCommit: async (sha) =>
      sha === staleSha
        ? { sha: staleSha, message: staleCommit.message, tree: { sha: staleCommit.tree }, parents: [] }
        : store.getCommit(sha),
    createBlob: (...args) => store.createBlob(...args),
    createTree: (...args) => store.createTree(...args),
    createCommit: (...args) => store.createCommit(...args),
    createRef: (...args) => store.createRef(...args),
    updateRef: (...args) => store.updateRef(...args),
    deleteRef: (...args) => store.deleteRef(...args),
  };

  const loser = await acquireLock({ store: staleView, runId: 'run-c', holder: 'machine-c', ttlSeconds: 600, now: t0 + 62_000 });
  assert.equal(loser.acquired, false, 'the loser must not take the lock');
  assert.equal(loser.code, 'LOCK_HELD');
  assert.equal(loser.raced, true);
  assert.equal(loser.run_id, 'run-b');
  assert.equal(fake.getRefSha('ads-lock'), winner.ref_sha, 'the winner keeps its lock');
});

test('lock: release refuses to delete when its compare-and-swap fails', async () => {
  const { fake, store } = setup();
  const lock = await acquireLock({ store, runId: 'run-a', holder: 'machine-a' });

  let deletes = 0;
  const watched = {
    getRef: (...args) => store.getRef(...args),
    getCommit: (...args) => store.getCommit(...args),
    createBlob: (...args) => store.createBlob(...args),
    createTree: (...args) => store.createTree(...args),
    createCommit: (...args) => store.createCommit(...args),
    createRef: (...args) => store.createRef(...args),
    updateRef: async () => ({ ok: false, code: 'CAS_CONFLICT' }),
    deleteRef: async (...args) => {
      deletes += 1;
      return store.deleteRef(...args);
    },
  };

  const result = await releaseLock({ store: watched, runId: 'run-a' });
  assert.equal(result.released, false);
  assert.equal(result.code, 'RELEASE_CONFLICT');
  assert.equal(deletes, 0, 'no DELETE may be issued without a successful compare-and-swap');
  assert.equal(fake.getRefSha('ads-lock'), lock.ref_sha, 'the lock survives a refused release');
});

test('lock: a late release cannot delete a successor lock', async () => {
  const { fake, store } = setup();
  const t0 = Date.parse('2026-11-28T00:00:00Z');
  const first = await acquireLock({ store, runId: 'run-a', holder: 'machine-a', ttlSeconds: 60, now: t0 });
  assert.equal(first.acquired, true);

  const successor = await acquireLock({ store, runId: 'run-b', holder: 'machine-b', ttlSeconds: 600, now: t0 + 61_000 });
  assert.equal(successor.acquired, true);

  const late = await releaseLock({ store, runId: 'run-a', now: t0 + 62_000 });
  assert.equal(late.released, false);
  assert.equal(late.code, 'HELD_BY_OTHER');
  assert.equal(late.run_id, 'run-b');
  assert.equal(fake.getRefSha('ads-lock'), successor.ref_sha, "the successor's lock is intact");
});

test('lock: the lock commit carries readable metadata, not just a message', async () => {
  const { fake, store } = setup();
  const lock = await acquireLock({ store, runId: 'run-a', holder: 'machine-a' });
  const commit = fake.objects.get(lock.ref_sha);
  const entry = fake.objects.get(commit.tree).entries.find((item) => item.path === 'ads/lock.json');
  assert.ok(entry, 'lock tree must contain ads/lock.json');
  const content = JSON.parse(fake.objects.get(entry.sha).content);
  assert.equal(content.run_id, 'run-a');
  assert.equal(content.ads_lock, 1);
});

test('lock: losing the ref-creation race reports contention instead of stealing', async () => {
  const { fake, store } = setup();
  fake.injectFault('POST', '/git/refs', 422);
  const result = await acquireLock({ store, runId: 'run-a', holder: 'machine-a' });
  assert.equal(result.acquired, false);
  assert.equal(result.code, 'LOCK_HELD');
});

test('lock: lock metadata is machine readable', async () => {
  const { store } = setup();
  await acquireLock({ store, runId: 'run-a', holder: 'machine-a', ttlSeconds: 120, now: Date.parse('2026-11-28T00:00:00Z') });
  const info = await readLock(store);
  assert.equal(info.info.run_id, 'run-a');
  assert.equal(info.info.expires_at, '2026-11-28T00:02:00.000Z');
  assert.equal(parseLockMessage('{"ads_lock":1,"run_id":"x"}').run_id, 'x');
  assert.equal(parseLockMessage('nope'), null);
});

test('state store: the first write bootstraps the ledger branch, later writes append commits', async () => {
  const { fake, store } = setup();
  const state = createEmptyState({ repository: REPO, now: '2026-11-28T00:00:00Z' });

  const first = await writeState(store, { state, message: 'ads: bootstrap', expectedRefSha: null });
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(first.created_branch, true);
  assert.equal(fake.getRefSha('ads-control'), first.commit_sha);

  const reread = await readState(store);
  assert.equal(reread.exists, true);
  assert.equal(reread.state.repository, REPO);

  state.updated_at = '2026-11-28T00:10:00.000Z';
  const second = await writeState(store, { state, message: 'ads: second', expectedRefSha: first.ref_sha });
  assert.equal(second.ok, true, JSON.stringify(second));
  const commit = fake.objects.get(second.commit_sha);
  assert.equal(commit.parents[0], first.commit_sha, 'ledger history must be linear');
});

test('state store: a moved branch is refused instead of overwritten', async () => {
  const { fake, store } = setup();
  const state = createEmptyState({ repository: REPO, now: '2026-11-28T00:00:00Z' });
  const first = await writeState(store, { state, message: 'ads: bootstrap', expectedRefSha: null });

  const moved = await writeState(store, { state, message: 'ads: stale write', expectedRefSha: null });
  assert.equal(moved.ok, false);
  assert.equal(moved.code, 'CAS_CONFLICT');
  assert.equal(fake.getRefSha('ads-control'), first.commit_sha);

  const missing = await writeState(store, { state, message: 'ads: missing branch', expectedRefSha: null });
  assert.equal(missing.ok, false);
});

test('state store: corrupt ledger JSON is reported, never parsed into a fresh state', async () => {
  const { fake, store } = setup();
  const blob = fake.addBlob('{not json');
  const tree = fake.addTree([{ path: 'ads/state.json', mode: '100644', type: 'blob', sha: blob }]);
  const commit = fake.addCommit({ message: 'corrupt', tree, parents: [] });
  fake.setRef('ads-control', commit);

  const read = await readState(store);
  assert.equal(read.ok, false);
  assert.equal(read.code, 'CORRUPT_STATE');
});

test('state store: a document that fails the schema is rejected before writing', async () => {
  const { store } = setup();
  const bad = createEmptyState({ repository: REPO });
  bad.schema_version = 42;
  const result = await writeState(store, { state: bad, message: 'ads: bad', expectedRefSha: null });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'INVALID_STATE');
});

test('github store: failures surface with status and path', async () => {
  const fake = createFakeGitHub({ repository: REPO });
  const store = createGitHubStore({ token: 'x', repository: REPO, fetchImpl: fake.fetch });
  fake.injectFault('GET', '/pulls/1', 500);
  await assert.rejects(() => store.getPullRequest(1), (err) => err.status === 500 && /pulls\/1/.test(err.message));
  assert.equal(await store.getRef('no-such-branch'), null);
});
