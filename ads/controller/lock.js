/**
 * Execution lock built on a Git ref.
 *
 * Creating a ref is atomic server-side (a second create returns 422), which is
 * the only race-free primitive available without extra infrastructure. The lock
 * branch name is kept off the ledger branch so ledger commits never contend with
 * lock acquisition.
 *
 * A crashed run cannot release its own lock, so locks carry an expiry and a
 * later run may take over an expired lock. Takeover is recorded as evidence.
 */

'use strict';

const { LOCK_BRANCH } = require('./ledger');

const LOCK_REF = `refs/heads/${LOCK_BRANCH}`;
const DEFAULT_TTL_SECONDS = 900;

function parseLockMessage(message) {
  if (typeof message !== 'string') return null;
  const firstLine = message.split('\n')[0].trim();
  try {
    const parsed = JSON.parse(firstLine);
    if (parsed && parsed.ads_lock === 1) return parsed;
  } catch (_err) {
    return null;
  }
  return null;
}

async function readLock(store) {
  const refSha = await store.getRef(LOCK_BRANCH);
  if (!refSha) return null;
  const commit = await store.getCommit(refSha);
  const info = parseLockMessage(commit.message);
  return { ref_sha: refSha, info, raw_message: commit.message || null };
}

async function createLockCommit(store, info) {
  // GitHub refuses `POST /git/trees` with an empty tree (HTTP 422), so the lock
  // commit carries a real file as well as the metadata in its message.
  const blob = await store.createBlob(`${JSON.stringify(info, null, 2)}\n`);
  const tree = await store.createTree([{ path: 'ads/lock.json', mode: '100644', type: 'blob', sha: blob }]);
  const message = `${JSON.stringify(info)}\n\nADS execution lock. Created by the ADS controller; safe to delete when no run is active.`;
  return store.createCommit({ message, tree, parents: [] });
}

async function acquireLock({ store, runId, holder, ttlSeconds = DEFAULT_TTL_SECONDS, now = Date.now() } = {}) {
  if (!runId) throw new Error('acquireLock requires runId');
  const acquiredAt = new Date(now).toISOString();
  const expiresAt = new Date(now + ttlSeconds * 1000).toISOString();

  let takenOver = null;
  const existing = await readLock(store);
  if (existing) {
    const expiresAtMs = existing.info ? Date.parse(existing.info.expires_at) : NaN;
    const live = Number.isFinite(expiresAtMs) && expiresAtMs > now;
    if (live) {
      return {
        acquired: false,
        code: 'LOCK_HELD',
        holder: existing.info.holder || null,
        run_id: existing.info.run_id || null,
        expires_at: existing.info.expires_at || null,
        ref_sha: existing.ref_sha,
      };
    }
    takenOver = {
      run_id: existing.info ? existing.info.run_id || null : null,
      holder: existing.info ? existing.info.holder || null : null,
      expires_at: existing.info ? existing.info.expires_at || null : null,
      reason: existing.info ? 'expired' : 'unreadable lock metadata',
      ref_sha: existing.ref_sha,
    };
    await store.deleteRef(LOCK_REF);
  }

  const info = { ads_lock: 1, run_id: runId, holder: holder || null, acquired_at: acquiredAt, expires_at: expiresAt };
  const lockSha = await createLockCommit(store, info);
  const created = await store.createRef(LOCK_REF, lockSha);
  if (!created.ok) {
    const raced = await readLock(store);
    return {
      acquired: false,
      code: 'LOCK_HELD',
      holder: raced && raced.info ? raced.info.holder : null,
      run_id: raced && raced.info ? raced.info.run_id : null,
      expires_at: raced && raced.info ? raced.info.expires_at : null,
      ref_sha: raced ? raced.ref_sha : null,
      raced: true,
    };
  }
  return { acquired: true, ref_sha: lockSha, run_id: runId, expires_at: expiresAt, taken_over: takenOver };
}

async function releaseLock({ store, runId } = {}) {
  const existing = await readLock(store);
  if (!existing) return { released: true, already: true };
  if (existing.info && existing.info.run_id && existing.info.run_id !== runId) {
    return { released: false, code: 'HELD_BY_OTHER', holder: existing.info.holder || null, run_id: existing.info.run_id };
  }
  const deleted = await store.deleteRef(LOCK_REF);
  if (!deleted.ok) return { released: false, code: 'REF_MISSING' };
  return { released: true };
}

module.exports = {
  DEFAULT_TTL_SECONDS,
  LOCK_REF,
  acquireLock,
  createLockCommit,
  parseLockMessage,
  readLock,
  releaseLock,
};
