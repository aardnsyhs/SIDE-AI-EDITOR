/**
 * Shared fixtures for ADS controller tests.
 *
 * No real credentials live here: the routine API key is an obvious placeholder
 * and any token-shaped strings are assembled at runtime.
 */

'use strict';

const { createGitHubStore } = require('../../ads/controller/github_store');
const { runController } = require('../../ads/controller/controller');

const REPO = 'owner/repo';
const MARKER = '[SIDE-AGENT-REVIEW]';
const PLACEHOLDER_KEY = ['placeholder', 'unit', 'test', 'key'].join('-');

function baseConfig(overrides = {}) {
  return {
    repository: REPO,
    dry_run: false,
    routine_id: 'routine-abc',
    api_key: PLACEHOLDER_KEY,
    routine_base_url: 'https://code.ml.ai',
    routine_timeout_ms: 5000,
    lock_ttl_seconds: 900,
    allow_bootstrap: true,
    allowed_reviewers: ['muse-reviewer'],
    run_id: 'run-1',
    holder: 'test-suite',
    ...overrides,
  };
}

function makeStore(fake) {
  return createGitHubStore({ token: fake.token, repository: REPO, fetchImpl: fake.fetch });
}

// Documented statuses: 202 means a run started, 200 means the request duplicated
// an earlier run (nothing new started). The fake defaults to 202 so that tests
// exercise the accepted-path outcome; duplicate tests ask for 200 explicitly.
function makeRoutine({ status = 202, payload = { accepted: true }, error = null } = {}) {
  const calls = [];
  async function fetchImpl(url, init) {
    calls.push({
      url,
      method: init.method,
      headers: init.headers,
      body: init.body ? JSON.parse(init.body) : null,
    });
    if (error) throw error;
    return {
      status,
      headers: { get: () => null },
      text: async () => JSON.stringify(payload),
    };
  }
  return { fetchImpl, calls };
}

function reviewBody({
  sha,
  verdict = 'NOT READY',
  blocking = ['B1: missing guard at electron/main.js:42'],
  nonBlocking = [],
  evidence = ['node tests/ads/run_tests.js -> 42 passed'],
} = {}) {
  return [
    MARKER,
    '',
    `Reviewed commit: ${sha}`,
    `Verdict: ${verdict}`,
    '',
    '### Blocking findings',
    ...(blocking.length ? blocking.map((item) => `- ${item}`) : ['- None']),
    '',
    '### Non-blocking findings',
    ...(nonBlocking.length ? nonBlocking.map((item) => `- ${item}`) : ['- None']),
    '',
    '### Evidence and test results',
    ...evidence.map((item) => `- ${item}`),
  ].join('\n');
}

function reviewEvent({ sha, verdict, pr = 1, reviewId = 5001, body } = {}) {
  return {
    kind: 'review',
    repository: REPO,
    source: 'review',
    pr_number: pr,
    review_id: reviewId,
    review_author: 'muse-reviewer',
    submitted_at: '2026-11-28T00:00:00Z',
    body: body === undefined ? reviewBody({ sha, verdict }) : body,
  };
}

function registerEvent(overrides = {}) {
  return {
    kind: 'dispatch',
    repository: REPO,
    action: 'register',
    block_id: 'stage-x',
    pr_number: 1,
    branch: 'feature',
    baseline_sha: null,
    authorized_scope: ['electron/main.js', 'src/'],
    remediation_max: 2,
    ...overrides,
  };
}

async function registerBlock({ fake, store, config = {}, overrides = {} } = {}) {
  const event = registerEvent({ baseline_sha: fake.seed.commit, ...overrides });
  return runController({ config: baseConfig(config), event, github: store });
}

/** Advance the fake PR head to a fresh commit and return its SHA. */
function advancePrHead(fake, { pr = 1, branch = 'feature' } = {}) {
  const current = fake.prs.get(pr);
  const sha = fake.addCommit({ message: `head ${Date.now()}`, tree: fake.seed.tree, parents: [current.head.sha] });
  fake.setPullRequest(pr, {
    head: { ref: branch, sha, repo: { full_name: REPO } },
  });
  return sha;
}

module.exports = {
  MARKER,
  PLACEHOLDER_KEY,
  REPO,
  advancePrHead,
  baseConfig,
  makeRoutine,
  makeStore,
  registerBlock,
  registerEvent,
  reviewBody,
  reviewEvent,
};
