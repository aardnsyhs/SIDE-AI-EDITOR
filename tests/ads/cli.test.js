'use strict';

const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { test } = require('./harness');
const { buildConfig, flag, readEvent } = require('../../ads/controller/cli');

function withEventFile(payload, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ads-cli-test-'));
  const file = path.join(dir, 'event.json');
  fs.writeFileSync(file, JSON.stringify(payload), 'utf8');
  try {
    return fn(file);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('cli: config defaults to the safe side (dry run on, bootstrap off)', () => {
  const config = buildConfig({ GITHUB_REPOSITORY: 'owner/repo' });
  assert.equal(config.dry_run, true);
  assert.equal(config.allow_bootstrap, false);
  assert.deepEqual(config.allowed_reviewers, []);
  assert.equal(config.routine_base_url, 'https://code.ml.ai');
  assert.equal(config.lock_ttl_seconds, 900);
});

test('cli: booleans and integers parse predictably', () => {
  assert.equal(flag('TRUE'), true);
  assert.equal(flag('0'), false);
  assert.equal(flag('', true), true);
  assert.equal(buildConfig({ GITHUB_REPOSITORY: 'o/r', ADS_LOCK_TTL_SECONDS: '60' }).lock_ttl_seconds, 60);
  assert.equal(buildConfig({ GITHUB_REPOSITORY: 'o/r', ADS_LOCK_TTL_SECONDS: 'nope' }).lock_ttl_seconds, 900);
});

test('cli: there is no free-form routine request body to configure', () => {
  const config = buildConfig({
    GITHUB_REPOSITORY: 'owner/repo',
    ADS_ROUTINE_ID: 'routine-1',
    ADS_ROUTINE_REQUEST_BODY: '{"anything":{"operator":"supplied"}}',
  });
  assert.equal(Object.prototype.hasOwnProperty.call(config, 'routine_request_body'), false);
  assert.equal(config.routine_id, 'routine-1');
});

test('cli: dispatch inputs are read from environment variables', () => {
  const event = readEvent({
    GITHUB_EVENT_NAME: 'workflow_dispatch',
    GITHUB_REPOSITORY: 'owner/repo',
    ADS_INPUT_ACTION: 'register',
    ADS_INPUT_BLOCK_ID: 'blk',
    ADS_INPUT_PR_NUMBER: '2',
    ADS_INPUT_BRANCH: 'feature',
    ADS_INPUT_AUTHORIZED_SCOPE: 'a.js,b/',
  });
  assert.equal(event.kind, 'dispatch');
  assert.equal(event.action, 'register');
  assert.equal(event.pr_number, 2);
  assert.equal(event.authorized_scope, 'a.js,b/');
  assert.equal(event.remediation_max, undefined);
});

test('cli: a pull_request_review payload maps to a review event', () => {
  const payload = {
    action: 'submitted',
    repository: { full_name: 'owner/repo' },
    pull_request: { number: 2 },
    review: { id: 77, user: { login: 'muse-reviewer' }, submitted_at: '2026-11-28T00:00:00Z', body: 'x' },
  };
  withEventFile(payload, (file) => {
    const event = readEvent({ GITHUB_EVENT_NAME: 'pull_request_review', GITHUB_EVENT_PATH: file, GITHUB_REPOSITORY: 'owner/repo' });
    assert.equal(event.kind, 'review');
    assert.equal(event.source, 'review');
    assert.equal(event.pr_number, 2);
    assert.equal(event.review_id, 77);
    assert.equal(event.review_author, 'muse-reviewer');
    assert.equal(event.body, 'x');
  });
});

test('cli: unknown events are surfaced, not guessed at', () => {
  const event = readEvent({ GITHUB_EVENT_NAME: 'push', GITHUB_REPOSITORY: 'owner/repo' });
  assert.equal(event.kind, 'unsupported');
});

test('cli: a missing event file yields an empty review that fails validation', () => {
  const event = readEvent({
    GITHUB_EVENT_NAME: 'pull_request_review',
    GITHUB_EVENT_PATH: '/nonexistent/event.json',
    GITHUB_REPOSITORY: 'owner/repo',
  });
  assert.equal(event.kind, 'review');
  assert.equal(event.body, '');
});
