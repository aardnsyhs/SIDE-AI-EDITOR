/**
 * Tiny test harness for the ADS test suite.
 *
 * Matches the repository's existing zero-dependency node test style: plain
 * PASS/FAIL lines and a summary line, no framework.
 */

'use strict';

const tests = [];

function test(name, fn) {
  tests.push({ name, fn });
}

async function run({ filter } = {}) {
  const selected = filter ? tests.filter((entry) => entry.name.includes(filter)) : tests;
  let passed = 0;
  let failed = 0;
  for (const entry of selected) {
    try {
      await entry.fn();
      passed += 1;
      process.stdout.write(`  PASS  ${entry.name}\n`);
    } catch (err) {
      failed += 1;
      process.stdout.write(`  FAIL  ${entry.name}\n`);
      process.stdout.write(`        ${String(err && err.stack ? err.stack : err).split('\n').slice(0, 6).join('\n        ')}\n`);
    }
  }
  process.stdout.write(`\n${passed} passed, ${failed} failed\n`);
  return { passed, failed, total: selected.length };
}

module.exports = { run, test };
