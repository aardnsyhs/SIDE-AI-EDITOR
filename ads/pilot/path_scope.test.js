'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const { isWithinRoot } = require('./path_scope');

const root = path.resolve('/workspace/ads/pilot');

assert.equal(isWithinRoot(root, path.join(root, 'fixture.js')), true);
assert.equal(isWithinRoot(root, path.resolve('/workspace/ads/pilot-escape/secret.js')), false,
  'a sibling path sharing the root prefix must not be treated as inside the root');
assert.equal(isWithinRoot(root, path.resolve('/workspace/ads/other/secret.js')), false);

process.stdout.write('pilot scope guard tests passed\\n');
