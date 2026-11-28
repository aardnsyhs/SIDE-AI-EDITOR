'use strict';

const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { test } = require('./harness');
const { checkSyntax, describe, relativeFiles } = require('../../ads/controller/check_syntax');

const ROOT = path.resolve(__dirname, '..', '..');
const WORKFLOW = path.join(ROOT, '.github', 'workflows', 'ads-controller.yml');
const README = path.join(ROOT, 'ads', 'README.md');

function tempRoot(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeTree(root, files) {
  for (const [relative, content] of Object.entries(files)) {
    const target = path.join(root, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
}

test('workflow: the trusted checkout on this tree passes the syntax gate', () => {
  const report = checkSyntax();
  assert.equal(report.ok, true, JSON.stringify(report.failed || report.missing));
  assert.equal(report.checked.includes('ads/controller/cli.js'), true);
  assert.equal(report.checked.includes('ads/controller/check_syntax.js'), true);
  assert.equal(report.checked.includes('tests/ads/run_tests.js'), true);
});

test('workflow: the exact run 46118280560 checkout is reported as missing, not as a syntax error', () => {
  // Actions run 46118280560 checked out the default branch, which had no
  // .github/ and no ads/ directory at all, then failed the syntax step in 0 s.
  const root = tempRoot('ads-checkout-empty-');
  try {
    const report = checkSyntax({ root });
    assert.equal(report.ok, false);
    assert.equal(report.code, 'CONTROLLER_CHECKOUT_MISSING');
    assert.deepEqual(report.missing, ['ads/controller', 'tests/ads']);
    assert.deepEqual(relativeFiles({ root }), { files: [], missing: ['ads/controller', 'tests/ads'] });

    const message = describe(report, { refName: 'main' });
    assert.match(message, /^::error::/);
    assert.match(message, /ads\/controller/);
    assert.match(message, /default branch/);

    // The old step was `node --check ads/controller/*.js`, which in this checkout
    // received the unexpanded glob as a literal path and failed in 0 s.
    const legacy = spawnSync(process.execPath, ['--check', path.join(root, 'ads/controller/*.js')], { encoding: 'utf8' });
    assert.notEqual(legacy.status, 0, 'the old glob step fails on this tree, which is what run 46118280560 proved');
    assert.match(String(legacy.stderr), /Cannot find module|MODULE_NOT_FOUND|ENOENT/i);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('workflow: an empty controller directory is also a checkout problem', () => {
  const root = tempRoot('ads-checkout-blank-');
  try {
    fs.mkdirSync(path.join(root, 'ads/controller'), { recursive: true });
    fs.mkdirSync(path.join(root, 'tests/ads'), { recursive: true });
    const report = checkSyntax({ root });
    assert.equal(report.code, 'CONTROLLER_CHECKOUT_MISSING');
    assert.deepEqual(report.missing, ['ads/controller', 'tests/ads']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('workflow: a real syntax error is reported with its file', () => {
  const root = tempRoot('ads-checkout-broken-');
  try {
    writeTree(root, {
      'ads/controller/ok.js': "'use strict';\nmodule.exports = {};\n",
      'ads/controller/broken.js': "'use strict';\nfunction (\n",
      'tests/ads/ok.js': "'use strict';\n",
    });
    const report = checkSyntax({ root });
    assert.equal(report.ok, false);
    assert.equal(report.code, 'SYNTAX_ERROR');
    assert.equal(report.failed.length, 1);
    assert.equal(report.failed[0].file, 'ads/controller/broken.js');
    assert.match(describe(report), /::error file=ads\/controller\/broken\.js::/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('workflow: the job checks out the trusted ref and guards an empty checkout', () => {
  const yaml = fs.readFileSync(WORKFLOW, 'utf8');
  assert.match(
    yaml,
    /ref: \$\{\{ github\.event_name == 'pull_request_review' && github\.event\.repository\.default_branch \|\| github\.ref \}\}/,
    'reviews must run the default branch, never a pull request head',
  );
  assert.equal(yaml.includes('persist-credentials: false'), true);
  assert.equal(yaml.includes('for file in ads/controller/*.js'), false, 'the unexpandable glob loop is gone');
  assert.equal(yaml.includes('node ads/controller/check_syntax.js'), true);
  const guard = yaml.indexOf('Verify the trusted checkout contains the controller');
  const syntax = yaml.indexOf('Verify controller module syntax');
  assert.equal(guard > 0 && syntax > guard, true, 'the checkout guard runs before the syntax gate');
  assert.match(yaml, /::error::ADS controller code is missing from the checked-out ref/);
});

test('workflow: the trigger documentation matches observed GitHub behaviour', () => {
  const yaml = fs.readFileSync(WORKFLOW, 'utf8');
  assert.equal(
    yaml.includes('For pull_request_review GitHub only runs workflow files that exist on the'),
    false,
    'review events do run workflow files from the merge ref, as run 46118280560 showed',
  );
  assert.match(yaml, /pull_request_review` runs THIS file from the pull request's merge ref/);
  assert.match(yaml, /workflow_dispatch` only triggers when this file exists on the default/);

  const readme = fs.readFileSync(README, 'utf8');
  assert.equal(readme.includes('workflow_dispatch` works from any branch'), false);
  assert.equal(readme.includes('triggers only from the default branch, so the review path'), false);
  assert.match(readme, /merge ref/);
});
