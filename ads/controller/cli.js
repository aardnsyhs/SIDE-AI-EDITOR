#!/usr/bin/env node
/**
 * ADS controller entry point for GitHub Actions.
 *
 * Reads the GitHub event from GITHUB_EVENT_PATH (or workflow_dispatch inputs
 * from environment variables), runs one controller invocation, writes a job
 * summary and exits with the controller's exit code.
 *
 * Credentials are read only from environment variables populated from GitHub
 * Secrets. They are never written to the summary, the ledger or stdout.
 */

'use strict';

const fs = require('fs');
const { runController, summarize, EXIT_CODES } = require('./controller');
const { createGitHubStore } = require('./github_store');

const TRUE_VALUES = new Set(['1', 'true', 'yes', 'on']);

function flag(value, fallback = false) {
  if (value === undefined || value === null || value === '') return fallback;
  return TRUE_VALUES.has(String(value).toLowerCase());
}

function integer(value, fallback) {
  const parsed = Number.parseInt(String(value === undefined ? '' : value), 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function parseRequestBody(raw) {
  if (!raw || String(raw).trim() === '') return undefined;
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new Error(`ADS_ROUTINE_REQUEST_BODY is not valid JSON: ${err.message}`, { cause: err });
  }
}

function buildConfig(env) {
  return {
    repository: env.ADS_REPOSITORY || env.GITHUB_REPOSITORY,
    dry_run: flag(env.ADS_DRY_RUN, true),
    routine_id: env.ADS_ROUTINE_ID || '',
    api_key: env.ADS_ROUTINE_API_KEY || '',
    routine_base_url: env.ADS_ROUTINE_BASE_URL || 'https://code.ml.ai',
    routine_timeout_ms: integer(env.ADS_ROUTINE_TIMEOUT_MS, 30000),
    lock_ttl_seconds: integer(env.ADS_LOCK_TTL_SECONDS, 900),
    allow_bootstrap: flag(env.ADS_ALLOW_BOOTSTRAP, false),
    allowed_reviewers: String(env.ADS_ALLOWED_REVIEWERS || '')
      .split(',')
      .map((login) => login.trim())
      .filter(Boolean),
    run_id: env.ADS_RUN_ID || `${env.GITHUB_RUN_ID || 'local'}-${env.GITHUB_RUN_ATTEMPT || '1'}`,
    holder: `github-actions:${env.GITHUB_REPOSITORY || 'local'}`,
    routine_request_body: parseRequestBody(env.ADS_ROUTINE_REQUEST_BODY),
  };
}

function readEvent(env) {
  const repository = env.GITHUB_REPOSITORY;
  if (env.GITHUB_EVENT_NAME === 'workflow_dispatch') {
    return {
      kind: 'dispatch',
      repository,
      action: env.ADS_INPUT_ACTION || 'status',
      block_id: env.ADS_INPUT_BLOCK_ID || null,
      title: env.ADS_INPUT_TITLE || null,
      pr_number: integer(env.ADS_INPUT_PR_NUMBER, 0) || null,
      branch: env.ADS_INPUT_BRANCH || null,
      baseline_sha: env.ADS_INPUT_BASELINE_SHA || null,
      authorized_scope: env.ADS_INPUT_AUTHORIZED_SCOPE || '',
      remediation_max: integer(env.ADS_INPUT_REMEDIATION_MAX, undefined),
      head_sha: env.ADS_INPUT_HEAD_SHA || null,
      reviewed_sha: env.ADS_INPUT_REVIEWED_SHA || null,
      verdict: env.ADS_INPUT_VERDICT || null,
      review_id: env.ADS_INPUT_REVIEW_ID ? integer(env.ADS_INPUT_REVIEW_ID, null) : null,
    };
  }
  if (env.GITHUB_EVENT_NAME === 'pull_request_review') {
    const path = env.GITHUB_EVENT_PATH;
    if (!path || !fs.existsSync(path)) {
      return { kind: 'review', repository, source: 'review', body: '', pr_number: null };
    }
    const payload = JSON.parse(fs.readFileSync(path, 'utf8'));
    const review = payload.review || {};
    return {
      kind: 'review',
      repository: payload.repository ? payload.repository.full_name : repository,
      source: 'review',
      action: payload.action || null,
      pr_number: payload.pull_request ? payload.pull_request.number : null,
      review_id: review.id || null,
      review_author: review.user ? review.user.login : null,
      submitted_at: review.submitted_at || null,
      body: review.body || '',
    };
  }
  return { kind: 'unsupported', repository, event_name: env.GITHUB_EVENT_NAME || null };
}

function appendSummary(result, env) {
  const path = env.GITHUB_STEP_SUMMARY;
  if (!path) return;
  const body = [
    summarize(result),
    '',
    `Controller exit code: \`${result.exit_code}\` (0 handled, 1 unexpected error, 2 retryable contention, 3 execution failed).`,
    '',
  ].join('\n');
  fs.appendFileSync(path, body, 'utf8');
}

function writeOutputs(result, env) {
  const path = env.GITHUB_OUTPUT;
  if (!path) return;
  const lines = [
    `code=${result.code}`,
    `exit_code=${result.exit_code}`,
    `action=${result.action || ''}`,
    `run_id=${result.run_id || ''}`,
    `ledger_commit=${result.ledger_commit || ''}`,
    `block_id=${result.block ? result.block.block_id : ''}`,
    `execution_status=${result.block && result.block.execution ? result.block.execution.status : ''}`,
  ];
  fs.appendFileSync(path, `${lines.join('\n')}\n`, 'utf8');
}

async function main(env = process.env) {
  const config = buildConfig(env);
  const event = readEvent(env);

  if (!config.repository) {
    process.stderr.write('ADS: GITHUB_REPOSITORY is not set\n');
    return EXIT_CODES.ERROR;
  }

  const github = createGitHubStore({
    token: env.GITHUB_TOKEN,
    repository: config.repository,
    fetchImpl: globalThis.fetch,
    apiBase: env.ADS_GITHUB_API_BASE || undefined,
  });

  const result = await runController({ config, event, github });

  process.stdout.write(`${summarize(result)}\n`);
  appendSummary(result, env);
  writeOutputs(result, env);

  if (result.code.endsWith('_REJECTED')) {
    process.stdout.write(`::warning::ADS rejected the event: ${result.code}\n`);
  } else if (result.exit_code !== 0) {
    process.stdout.write(`::error::ADS controller finished with ${result.code}\n`);
  }
  return result.exit_code;
}

if (require.main === module) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      process.stderr.write(`ADS controller crashed: ${err && err.stack ? err.stack : err}\n`);
      process.exitCode = EXIT_CODES.ERROR;
    });
}

module.exports = { buildConfig, flag, integer, main, parseRequestBody, readEvent };
