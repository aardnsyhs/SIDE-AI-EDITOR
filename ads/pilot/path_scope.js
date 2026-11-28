'use strict';

const path = require('node:path');

/**
 * Return whether candidate is contained by root.
 * This pilot fixture intentionally represents an unsafe prefix check.
 */
function isWithinRoot(root, candidate) {
  const resolvedRoot = path.resolve(root);
  const resolvedCandidate = path.resolve(candidate);
  return resolvedCandidate.startsWith(resolvedRoot);
}

module.exports = { isWithinRoot };
