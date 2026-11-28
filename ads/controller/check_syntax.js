#!/usr/bin/env node
/**
 * Syntax gate for the trusted controller checkout.
 *
 * GitHub runs this workflow from the pull request's merge ref on
 * `pull_request_review` events, so the job checks out the default branch
 * explicitly before running anything. That checkout can legitimately lack the
 * controller (the default branch has no ADS merge yet). In Actions run
 * 46118280560 the old step was a bare shell loop:
 *
 *     for file in ads/controller/*.js tests/ads/*.js; do node --check "$file"; done
 *
 * With no matching files the glob stayed unexpanded and `node --check` failed
 * on the literal path, which reported a syntax error where the real problem was
 * an empty checkout. This module lists candidates with fs instead, so a missing
 * directory is reported as CONTROLLER_CHECKOUT_MISSING with an actionable
 * message, and the exact scenario stays reproducible from a test.
 *
 * Exit codes: 0 every file parses, 1 missing controller code or a syntax error.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const TARGET_DIRS = Object.freeze(['ads/controller', 'tests/ads']);

function listJavaScript(dir) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return null;
  }
  return entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.js'))
    .map((entry) => entry.name)
    .sort();
}

function relativeFiles({ root = ROOT } = {}) {
  const files = [];
  const missing = [];
  for (const dir of TARGET_DIRS) {
    const names = listJavaScript(path.join(root, dir));
    if (!names || names.length === 0) {
      missing.push(dir);
      continue;
    }
    for (const name of names) files.push(path.posix.join(dir, name));
  }
  return { files, missing };
}

/**
 * @returns {{ok: boolean, code: string|null, checked: string[], missing: string[],
 *   failed: Array<{file: string, detail: string}>}}
 */
function checkSyntax({ root = ROOT, spawn = spawnSync } = {}) {
  const { files, missing } = relativeFiles({ root });
  if (missing.length > 0) {
    return {
      ok: false,
      code: 'CONTROLLER_CHECKOUT_MISSING',
      checked: [],
      missing,
      failed: [],
    };
  }
  const failed = [];
  for (const file of files) {
    const result = spawn(process.execPath, ['--check', path.join(root, file)], { encoding: 'utf8' });
    if (result.status !== 0) {
      const detail = String(result.stderr || result.stdout || '').trim().split('\n').slice(0, 4).join(' ');
      failed.push({ file, detail: detail || `node --check exited ${result.status}` });
    }
  }
  return {
    ok: failed.length === 0,
    code: failed.length === 0 ? null : 'SYNTAX_ERROR',
    checked: files,
    missing: [],
    failed,
  };
}

function describe(report, { refName = process.env.GITHUB_REF_NAME || '' } = {}) {
  if (report.code === 'CONTROLLER_CHECKOUT_MISSING') {
    return (
      `::error::ADS controller code is missing from the checked-out ref${refName ? ` (${refName})` : ''}: ` +
      `${report.missing.join(', ')} not found or empty. Review events run the controller from the ` +
      'default branch, so .github/workflows/ads-*.yml and ads/ must be merged to the default branch ' +
      'before the pilot can run.'
    );
  }
  return report.failed.map((entry) => `::error file=${entry.file}::${entry.detail}`).join('\n');
}

function main() {
  const report = checkSyntax();
  if (report.ok) {
    process.stdout.write(`controller syntax ok: ${report.checked.length} file(s)\n`);
    return 0;
  }
  process.stderr.write(`${describe(report)}\n`);
  return 1;
}

if (require.main === module) {
  process.exitCode = main();
}

module.exports = { TARGET_DIRS, checkSyntax, describe, listJavaScript, relativeFiles };
