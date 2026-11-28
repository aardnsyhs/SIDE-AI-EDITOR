/**
 * ADS pilot exclusions.
 *
 * Pull request #2 (`stage-4f-phase-2`) is a published, owner-controlled change
 * that must never be processed by the pilot. It is already registered in the
 * `ads-control` ledger, so a review on that PR would otherwise resolve a block and
 * dispatch work. Do not rely on that PR not carrying a copy of this workflow:
 * `pull_request_review` runs the workflow from the pull request's merge ref, so
 * once this workflow is merged to the default branch the trigger fires for every
 * pull request in the repository, PR #2 included.
 *
 * A block is excluded when either key matches (block id or PR number), so a
 * mistyped block id cannot re-open an excluded PR. Lifting an exclusion is a
 * deliberate owner edit to this list, recorded in review.
 */

'use strict';

const PILOT_EXCLUSIONS = Object.freeze([
  Object.freeze({
    block_id: 'stage-4f-phase-2',
    pr_number: 2,
    reason:
      'Stage 4F Phase 2 is published separately and is outside the ADS pilot; the pilot must not dispatch work for it.',
  }),
]);

function sameBlockId(left, right) {
  return typeof left === 'string' && typeof right === 'string' && left.trim() === right.trim();
}

function samePrNumber(left, right) {
  return Number.isInteger(left) && Number.isInteger(right) && left === right;
}

/**
 * @param {{block_id?: string, pr_number?: number}} candidate
 * @param {Array<object>} [exclusions]
 * @returns {object|null} the matching exclusion, or null
 */
function findPilotExclusion({ block_id: blockId, pr_number: prNumber } = {}, exclusions = PILOT_EXCLUSIONS) {
  for (const entry of exclusions) {
    if (sameBlockId(entry.block_id, blockId) || samePrNumber(entry.pr_number, prNumber)) return entry;
  }
  return null;
}

module.exports = { PILOT_EXCLUSIONS, findPilotExclusion };
