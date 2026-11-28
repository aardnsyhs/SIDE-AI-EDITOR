#!/usr/bin/env node
/**
 * Process-level end-to-end demonstration of the ADS control plane.
 *
 * Everything below is real except two external services, which are replaced by
 * a local HTTP server: the GitHub REST API and the code.ml.ai routine endpoint.
 * The controller itself runs as a separate process through the real CLI entry
 * point, driven by real GitHub event payload shapes and real environment
 * variables, so the wiring that GitHub Actions uses is the wiring that is tested.
 *
 * Run: node tests/ads/e2e_local.js
 */

'use strict';

const assert = require('assert/strict');
const { spawn } = require('child_process');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const { createFakeGitHub } = require('./fake_github');
const { readState } = require('../../ads/controller/state_store');
const { createGitHubStore } = require('../../ads/controller/github_store');
const { getBlock } = require('../../ads/controller/ledger');
const { reviewBody } = require('./helpers');

const ROOT = path.resolve(__dirname, '..', '..');
const REPO = 'owner/repo';
const API_KEY = ['local', 'e2e', 'placeholder', 'key'].join('-');
const LOCAL_TOKEN = ['local', 'e2e', 'placeholder', 'token'].join('-');
const REVIEW_AUTHOR = 'muse-reviewer';

const results = [];
function check(name, fn) {
  try {
    fn();
    results.push({ name, ok: true });
    process.stdout.write(`  PASS  ${name}\n`);
  } catch (err) {
    results.push({ name, ok: false, error: err });
    process.stdout.write(`  FAIL  ${name}\n        ${String(err.message).split('\n')[0]}\n`);
  }
}

function startServer(fake) {
  const routineCalls = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString('utf8');

    if (req.url.startsWith('/api/routines/')) {
      routineCalls.push({ url: req.url, method: req.method, body, headers: req.headers });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ accepted: true }));
      return;
    }

    const response = await fake.fetch(`http://127.0.0.1${req.url}`, {
      method: req.method,
      headers: req.headers,
      body: body || undefined,
    });
    const text = await response.text();
    res.writeHead(response.status, { 'content-type': 'application/json' });
    res.end(text);
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, routineCalls, port: server.address().port });
    });
  });
}

function runCli(env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(ROOT, 'ads', 'controller', 'cli.js')], {
      cwd: ROOT,
      env: { ...process.env, ...env },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (data) => {
      stdout += data;
    });
    child.stderr.on('data', (data) => {
      stderr += data;
    });
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

async function main() {
  const fake = createFakeGitHub({
    repository: REPO,
    token: LOCAL_TOKEN,
    files: { 'PRD.md': '# PRD', 'AGENTS.md': '# AGENTS' },
  });
  fake.setPullRequest(1, {
    head: { ref: 'feature', sha: fake.seed.commit, repo: { full_name: REPO } },
  });
  fake.setFiles(1, ['electron/main.js']);

  const { server, routineCalls, port } = await startServer(fake);
  const base = `http://127.0.0.1:${port}`;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ads-e2e-'));

  const commonEnv = {
    GITHUB_TOKEN: LOCAL_TOKEN,
    GITHUB_REPOSITORY: REPO,
    ADS_REPOSITORY: REPO,
    ADS_GITHUB_API_BASE: base,
    ADS_ROUTINE_BASE_URL: base,
    ADS_ROUTINE_ID: 'stub-routine',
    ADS_ROUTINE_API_KEY: API_KEY,
    ADS_ALLOWED_REVIEWERS: REVIEW_AUTHOR,
    ADS_ALLOW_BOOTSTRAP: '1',
    ADS_DRY_RUN: '0',
  };
  const dispatchEnv = (inputs) => {
    const env = { ...commonEnv, GITHUB_EVENT_NAME: 'workflow_dispatch', ADS_RUN_ID: `dispatch-${Date.now()}` };
    for (const [key, value] of Object.entries(inputs)) env[`ADS_INPUT_${key.toUpperCase()}`] = String(value);
    return env;
  };
  let reviewSeq = 100;
  const reviewEnv = (sha, verdict, author = REVIEW_AUTHOR) => {
    reviewSeq += 1;
    const file = path.join(tmp, `review-${reviewSeq}.json`);
    fs.writeFileSync(
      file,
      JSON.stringify({
        action: 'submitted',
        repository: { full_name: REPO },
        pull_request: { number: 1 },
        review: { id: reviewSeq, user: { login: author }, submitted_at: new Date().toISOString(), body: reviewBody({ sha, verdict }) },
      }),
      'utf8',
    );
    return { ...commonEnv, GITHUB_EVENT_NAME: 'pull_request_review', GITHUB_EVENT_PATH: file, ADS_RUN_ID: `review-${reviewSeq}` };
  };
  const readLedger = async () => {
    const store = createGitHubStore({ token: LOCAL_TOKEN, repository: REPO, fetchImpl: fake.fetch });
    return readState(store);
  };

  try {
    process.stdout.write('ADS local process-level end-to-end\n\n');

    const register = await runCli(
      dispatchEnv({
        action: 'register',
        block_id: 'stage-demo',
        title: 'ADS demo block',
        pr_number: 1,
        branch: 'feature',
        baseline_sha: fake.seed.commit,
        authorized_scope: 'electron/main.js',
        remediation_max: 2,
      }),
    );
    check('registration writes the ledger on ads-control and exits 0', () => {
      assert.equal(register.code, 0, register.stdout + register.stderr);
      assert.equal(fake.refs.has('ads-control'), true);
    });

    const head1 = fake.prs.get(1).head.sha;
    const firstReviewEnv = reviewEnv(head1, 'NOT READY');
    const review1 = await runCli(firstReviewEnv);
    check('a marked review dispatches the routine exactly once', () => {
      assert.equal(review1.code, 0, review1.stdout + review1.stderr);
      assert.equal(routineCalls.length, 1);
      assert.match(routineCalls[0].url, /^\/api\/routines\/stub-routine\/run$/);
      assert.match(routineCalls[0].headers.authorization, /^Bearer /);
    });

    const ledgerAfterReview = await readLedger();
    const blockAfterReview = getBlock(ledgerAfterReview.state, { block_id: 'stage-demo' });
    check('ledger records the verdict, one round and an UNKNOWN execution', () => {
      assert.equal(blockAfterReview.verdict, 'NOT_READY');
      assert.equal(blockAfterReview.remediation.used, 1);
      assert.equal(blockAfterReview.remediation.max, 2);
      assert.equal(blockAfterReview.execution.status, 'UNKNOWN');
      assert.equal(blockAfterReview.execution.evidence.http_status, 200);
    });
    check('the ledger never contains the credential', () => {
      assert.equal(JSON.stringify(ledgerAfterReview.state).includes(API_KEY), false);
      assert.equal(review1.stdout.includes(API_KEY), false, 'stdout must be redacted too');
    });

    const refBefore = fake.getRefSha('ads-control');
    const duplicate = await runCli({ ...firstReviewEnv, ADS_RUN_ID: 'redelivery-1' });
    check('duplicate delivery of the same review is rejected without a second dispatch', () => {
      assert.equal(duplicate.code, 0, duplicate.stdout + duplicate.stderr);
      assert.equal(routineCalls.length, 1);
      assert.equal(fake.getRefSha('ads-control'), refBefore);
    });

    const head2 = fake.addCommit({ message: 'new head', tree: fake.seed.tree, parents: [head1] });
    fake.setPullRequest(1, { head: { ref: 'feature', sha: head2, repo: { full_name: REPO } } });
    const stale = await runCli(reviewEnv(head1, 'NOT READY'));
    check('a review of a superseded SHA is refused', () => {
      assert.equal(stale.code, 0, stale.stdout + stale.stderr);
      assert.match(stale.stdout, /STALE_REVIEW_SHA_REJECTED/);
      assert.equal(routineCalls.length, 1);
    });

    const round2 = await runCli(reviewEnv(head2, 'NOT READY'));
    check('the second remediation round is dispatched', () => {
      assert.equal(round2.code, 0, round2.stdout + round2.stderr);
      assert.equal(routineCalls.length, 2);
    });

    const head3 = fake.addCommit({ message: 'third head', tree: fake.seed.tree, parents: [head2] });
    fake.setPullRequest(1, { head: { ref: 'feature', sha: head3, repo: { full_name: REPO } } });
    const round3 = await runCli(reviewEnv(head3, 'NOT READY'));
    check('a third remediation round is refused by the two-round cap', () => {
      assert.equal(round3.code, 0, round3.stdout + round3.stderr);
      assert.match(round3.stdout, /ROUNDS_EXHAUSTED_REJECTED/);
      assert.equal(routineCalls.length, 2);
    });

    const head4 = fake.addCommit({ message: 'fourth head', tree: fake.seed.tree, parents: [head3] });
    fake.setPullRequest(1, { head: { ref: 'feature', sha: head4, repo: { full_name: REPO } } });
    const blocked = await runCli(reviewEnv(head4, 'BLOCKED'));
    check('BLOCKED escalates to the owner and dispatches nothing', () => {
      assert.equal(blocked.code, 0, blocked.stdout + blocked.stderr);
      assert.match(blocked.stdout, /ESCALATE_TO_OWNER/);
      assert.equal(routineCalls.length, 2);
    });

    const stranger = await runCli(reviewEnv(head4, 'NOT READY', 'random-user'));
    check('a review from an unauthorized author is refused', () => {
      assert.match(stranger.stdout, /REVIEWER_NOT_AUTHORIZED_REJECTED/);
      assert.equal(routineCalls.length, 2);
    });

    const lockTree = fake.addTree([]);
    const lockSha = fake.addCommit({
      message: `${JSON.stringify({
        ads_lock: 1,
        run_id: 'other-run',
        holder: 'other-machine',
        acquired_at: new Date().toISOString(),
        expires_at: new Date(Date.now() + 600000).toISOString(),
      })}`,
      tree: lockTree,
      parents: [],
    });
    fake.setRef('ads-lock', lockSha);
    const contention = await runCli(reviewEnv(head4, 'NOT READY'));
    check('a live execution lock makes the next run retry instead of racing', () => {
      assert.equal(contention.code, 2, contention.stdout + contention.stderr);
      assert.match(contention.stdout, /LOCK_HELD/);
    });
    fake.deleteRef('ads-lock');

    const recovered = await runCli(reviewEnv(head4, 'NOT READY'));
    check('after the lock is released the run proceeds', () => {
      assert.equal(recovered.code, 0, recovered.stdout + recovered.stderr);
      assert.match(recovered.stdout, /ROUNDS_EXHAUSTED_REJECTED/);
    });

    const statusRun = await runCli(dispatchEnv({ action: 'status', block_id: 'stage-demo', pr_number: 1 }));
    check('the status action reports the block without writing', () => {
      assert.equal(statusRun.code, 0, statusRun.stdout + statusRun.stderr);
      assert.match(statusRun.stdout, /stage-demo/);
      assert.equal(fake.refs.has('ads-lock'), false, 'no lock is left behind');
    });

    const finalLedger = await readLedger();
    const finalBlock = getBlock(finalLedger.state, { block_id: 'stage-demo' });
    check('the final ledger is schema-valid and internally consistent', () => {
      assert.equal(finalLedger.ok, true);
      assert.equal(finalBlock.remediation.used, 2);
      assert.equal(finalBlock.verdict, 'BLOCKED');
      assert.equal(finalBlock.events.length >= 4, true);
    });

    const commitCount = fake.calls.filter((call) => call.method === 'POST' && call.path.endsWith('/git/commits')).length;
    process.stdout.write(`\n  ledger commits on ads-control: ${commitCount}\n  routine calls: ${routineCalls.length}\n`);
  } finally {
    server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  const failed = results.filter((entry) => !entry.ok);
  process.stdout.write(`\n${results.length - failed.length} passed, ${failed.length} failed\n`);
  return failed.length === 0 ? 0 : 1;
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((err) => {
    process.stderr.write(`ADS e2e crashed: ${err && err.stack ? err.stack : err}\n`);
    process.exitCode = 1;
  });
