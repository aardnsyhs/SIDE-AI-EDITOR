/**
 * Reads and writes the ledger document as commits on the ads-control branch.
 *
 * Writes are compare-and-swap: the caller passes the ref SHA it read, and the
 * ref update is non-forced, so a concurrent writer can never be silently
 * overwritten.
 */

'use strict';

const { LEDGER_BRANCH, LEDGER_PATH, validateState } = require('./ledger');

async function readState(store) {
  const refSha = await store.getRef(LEDGER_BRANCH);
  if (!refSha) return { ok: true, exists: false, state: null, ref_sha: null };
  const file = await store.getContent(LEDGER_PATH, refSha);
  if (!file) return { ok: true, exists: false, state: null, ref_sha: refSha };
  let parsed;
  try {
    parsed = JSON.parse(file.content);
  } catch (err) {
    return { ok: false, code: 'CORRUPT_STATE', errors: [`${LEDGER_PATH} is not valid JSON: ${err.message}`], ref_sha: refSha };
  }
  const check = validateState(parsed);
  if (!check.ok) return { ok: false, code: 'CORRUPT_STATE', errors: check.errors, ref_sha: refSha };
  return { ok: true, exists: true, state: parsed, ref_sha: refSha };
}

/**
 * Commit `state` to the ledger branch.
 * `expectedRefSha` (null for bootstrap) is the SHA observed when the state was
 * read. Returns {ok:false, code:'CAS_CONFLICT'} when the branch moved.
 */
async function writeState(store, { state, message, expectedRefSha = undefined }) {
  const check = validateState(state);
  if (!check.ok) return { ok: false, code: 'INVALID_STATE', errors: check.errors };

  const currentRefSha = await store.getRef(LEDGER_BRANCH);
  if (expectedRefSha !== undefined && expectedRefSha !== currentRefSha) {
    return {
      ok: false,
      code: 'CAS_CONFLICT',
      detail: `expected ref ${expectedRefSha || 'null'} but branch is at ${currentRefSha || 'null'}`,
    };
  }

  const blobSha = await store.createBlob(`${JSON.stringify(state, null, 2)}\n`);
  const entry = { path: LEDGER_PATH, mode: '100644', type: 'blob', sha: blobSha };

  let treeSha;
  const parents = [];
  if (currentRefSha) {
    const parent = await store.getCommit(currentRefSha);
    treeSha = await store.createTree([entry], { baseTree: parent.tree.sha });
    parents.push(currentRefSha);
  } else {
    treeSha = await store.createTree([entry]);
  }

  const commitSha = await store.createCommit({ message, tree: treeSha, parents });

  if (!currentRefSha) {
    const created = await store.createRef(`refs/heads/${LEDGER_BRANCH}`, commitSha);
    if (!created.ok) return { ok: false, code: 'CAS_CONFLICT', detail: 'ledger branch created concurrently' };
    return { ok: true, commit_sha: commitSha, ref_sha: commitSha, created_branch: true };
  }
  const updated = await store.updateRef(LEDGER_BRANCH, commitSha, { force: false });
  if (!updated.ok) return { ok: false, code: 'CAS_CONFLICT', detail: 'ledger branch moved during write' };
  return { ok: true, commit_sha: commitSha, ref_sha: commitSha, created_branch: false };
}

module.exports = { readState, writeState };
