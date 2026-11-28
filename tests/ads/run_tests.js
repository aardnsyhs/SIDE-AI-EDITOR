#!/usr/bin/env node
/**
 * ADS test suite entry point.
 *
 * Zero dependencies, matching the repository's existing node test style.
 * Usage: node tests/ads/run_tests.js [name-substring]
 */

'use strict';

const { run } = require('./harness');

require('./ledger.test');
require('./review.test');
require('./routine_client.test');
require('./payload.test');
require('./pilot_policy.test');
require('./workflow.test');
require('./lock.test');
require('./github_store.test');
require('./controller.test');
require('./cli.test');

const filter = process.argv[2];

run({ filter })
  .then((summary) => {
    process.exitCode = summary.failed === 0 ? 0 : 1;
  })
  .catch((err) => {
    process.stderr.write(`ADS test harness error: ${err && err.stack ? err.stack : err}\n`);
    process.exitCode = 1;
  });
