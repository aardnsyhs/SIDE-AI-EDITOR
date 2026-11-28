/**
 * GitHub store tests: ref operations, compare-and-swap, and tree-based reads.
 *
 * These run against the in-memory fake, which mirrors the real API contract the
 * controller depends on: atomic ref creation, fast-forward-only updates, and a
 * flattened tree listing at recursive=1.
 */

'use strict';

const assert = require('assert/strict');
const { test } = require('./harness');
const { createFakeGitHub } = require('./fake_github');
const { createGitHubStore, GitHubApiError } = require('../../ads/controller/github_store');
const { REPO } = require('./helpers');

function makeStore(fake) {
  return createGitHubStore({ token: fake.token, repository: REPO, fetchImpl: fake.fetch });
}

function makeFake(files = { 'PRD.md': '# PRD', 'AGENTS.md': '# AGENTS' }) {
  return createFakeGitHub({ repository: REPO, files });
}

async function commitFile(store, { path, content, parent, baseTree }) {
  const blob = await store.createBlob(content);
  const tree = await store.createTree([{ path, mode: '100644', type: 'blob', sha: blob }], { baseTree });
  return store.createCommit({ message: `write ${path}`, tree, parents: parent ? [parent] : [] });
}

test('github_store: getContent reads the blob through the tree, not the contents endpoint', async () => {
  const fake = makeFake();
  const store = makeStore(fake);
  const commit = await commitFile(store, {
    path: 'ads/state.json',
    content: '{"block":"stage-4f-phase-2"}',
    parent: fake.seed.commit,
    baseTree: fake.seed.tree,
  });

  fake.resetCalls();
  const file = await store.getContent('ads/state.json', commit);

  assert.equal(file.path, 'ads/state.json');
  assert.equal(file.content, '{"block":"stage-4f-phase-2"}');
  assert.match(file.sha, /^[0-9a-f]{40}$/);
  assert.equal(fake.countCalls('GET', '/contents/'), 0, 'contents endpoint must not be used');
  assert.equal(fake.countCalls('GET', `/git/trees/${fake.objects.get(commit).tree}`), 1);
  assert.equal(fake.countCalls('GET', `/git/blobs/${file.sha}`), 1);
});

test('github_store: getContent resolves a branch name and returns the blob sha for getFileSha', async () => {
  const fake = makeFake();
  const store = makeStore(fake);
  fake.setRef('ads-control', fake.seed.commit);

  const byBranch = await store.getContent('PRD.md', 'ads-control');
  const byCommit = await store.getContent('PRD.md', fake.seed.commit);
  const fileSha = await store.getFileSha('PRD.md', fake.seed.commit);

  assert.equal(byBranch.content, '# PRD');
  assert.equal(byBranch.sha, byCommit.sha);
  assert.equal(fileSha, byCommit.sha, 'getFileSha must return the blob sha');
});

test('github_store: getContent returns null for a missing path or a missing ref', async () => {
  const fake = makeFake();
  const store = makeStore(fake);

  assert.equal(await store.getContent('ads/state.json', fake.seed.commit), null);
  assert.equal(await store.getContent('PRD.md', 'no-such-branch'), null);
  assert.equal(await store.getFileSha('ads/state.json', fake.seed.commit), null);
});

test('github_store: getContent round-trips content above the 1 MB contents-endpoint limit', async () => {
  const fake = makeFake();
  const store = makeStore(fake);
  const big = `${'x'.repeat(1024 * 1024 + 17)}END`;
  const commit = await commitFile(store, { path: 'ads/big.log', content: big, parent: fake.seed.commit, baseTree: fake.seed.tree });

  const file = await store.getContent('ads/big.log', commit);

  assert.equal(file.content.length, big.length);
  assert.equal(file.content.slice(-3), 'END');
});

test('github_store: a truncated tree listing fails closed instead of returning null', async () => {
  const fake = makeFake();
  const base = fake.fetch;
  const store = createGitHubStore({
    token: fake.token,
    repository: REPO,
    fetchImpl: async (url, init) => {
      const response = await base(url, init);
      if (!String(url).includes('/git/trees/')) return response;
      const payload = JSON.parse(await response.text());
      return { ...response, text: async () => JSON.stringify({ ...payload, truncated: true }) };
    },
  });

  await assert.rejects(
    () => store.getContent('PRD.md', fake.seed.commit),
    (err) => err instanceof GitHubApiError && /exceeds one page/.test(err.message),
  );
});

test('github_store: ref creation is atomic, updates are fast-forward only, deletion reports absence', async () => {
  const fake = makeFake();
  const store = makeStore(fake);

  const created = await store.createRef('refs/heads/ads-control', fake.seed.commit);
  assert.deepEqual(created, { ok: true, sha: fake.seed.commit });
  const duplicate = await store.createRef('refs/heads/ads-control', fake.seed.commit);
  assert.equal(duplicate.ok, false);
  assert.equal(duplicate.code, 'REF_EXISTS');

  const child = await commitFile(store, { path: 'ads/state.json', content: '{}', parent: fake.seed.commit, baseTree: fake.seed.tree });
  const moved = await store.updateRef('ads-control', child);
  assert.deepEqual(moved, { ok: true, sha: child });

  const rewound = await store.updateRef('ads-control', fake.seed.commit);
  assert.equal(rewound.ok, false);
  assert.equal(rewound.code, 'CAS_CONFLICT');
  assert.equal(fake.getRefSha('ads-control'), child, 'a refused update must leave the ref untouched');

  const forced = await store.updateRef('ads-control', fake.seed.commit, { force: true });
  assert.equal(forced.ok, true);

  assert.deepEqual(await store.deleteRef('refs/heads/ads-control'), { ok: true });
  const again = await store.deleteRef('refs/heads/ads-control');
  assert.equal(again.ok, false);
  assert.equal(again.code, 'REF_MISSING');
});

test('github_store: a 5xx on a read surfaces as GitHubApiError, not as missing content', async () => {
  const fake = makeFake();
  const store = makeStore(fake);
  fake.injectFault('GET', '/git/trees/', 500);

  await assert.rejects(
    () => store.getContent('PRD.md', fake.seed.commit),
    (err) => err instanceof GitHubApiError && err.status === 500,
  );
});
