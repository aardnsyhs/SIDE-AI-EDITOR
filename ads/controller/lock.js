/**
 * Execution lock built on a Git ref.
 *
 * Creating a ref is atomic server-side (a second create returns 422), which is
 * the only race-free primitive available without extra infrastructure. The lock
 * branch name is kept off the ledger branch so ledger commits never contend with
 * lock acquisition.
 *
 * A crashed run cannot release its own lock, so locks carry an expiry and a
 * later run may take over an expired lock. Takeover is a fast-forward-only ref
 * update against the SHA that was read, never a delete-and-recreate, so of two
 * concurrent takeovers exactly one wins and the loser is told it lost. Release
 * is compare-and-swap too: the ref is moved to a claim only this run authored
 * before it is deleted, so a late release cannot destroy a successor's lock.
 */

'use strict';

const { LOCK_BRANCH } = require('./ledger');

const LOCK_REF = `refs/heads/${LOCK_BRANCH}`;
const DEFAULT_TTL_SECONDS = 900;
const RELEASE_CLAIM_TTL_SECONDS = 60;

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

async function createLockCommit(store, info, { parents = [] } = {}) {
  // GitHub refuses `POST /git/trees` with an empty tree (HTTP 422), so the lock
  // commit carries a real file as well as the metadata in its message.
  const blob = await store.createBlob(`${JSON.stringify(info, null, 2)}\n`);
  const tree = await store.createTree([{ path: 'ads/lock.json', mode: '100644', type: 'blob', sha: blob }]);
  const message = `${JSON.stringify(info)}\n\nADS execution lock. Created by the ADS controller; safe to delete when no run is active.`;
  return store.createCommit({ message, tree, parents });
}

function lockInfo(result) {
  return {
    acquired: false,
    code: 'LOCK_HELD',
    holder: result && result.info ? result.info.holder || null : null,
    run_id: result && result.info ? result.info.run_id || null : null,
    expires_at: result && result.info ? result.info.expires_at || null : null,
    ref_sha: result ? result.ref_sha : null,
    raced: true,
  };
}

async function acquireLock({ store, runId, holder, ttlSeconds = DEFAULT_TTL_SECONDS, now = Date.now() } = {}) {
  if (!runId) throw new Error('acquireLock requires runId');
  const acquiredAt = new Date(now).toISOString();
  const expiresAt = new Date(now + ttlSeconds * 1000).toISOString();
  const info = { ads_lock: 1, run_id: runId, holder: holder || null, acquired_at: acquiredAt, expires_at: expiresAt };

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

    // Atomic, fast-forward-only takeover. The new lock commit is a child of the
    // ref SHA read above, so the PATCH succeeds only while the ref still points
    // at that commit; any concurrent winner makes it a lost swap. The old lock is
    // never deleted, so a "scan expired, then delete" race cannot remove a
    // successor's freshly created lock.
    const takeoverSha = await createLockCommit(store, info, { parents: [existing.ref_sha] });
    const updated = await store.updateRef(LOCK_BRANCH, takeoverSha, { force: false });
    if (updated.ok) {
      return { acquired: true, ref_sha: takeoverSha, run_id: runId, expires_at: expiresAt, taken_over: takenOver, takeover: 'fast-forward' };
    }
    // The ref moved under us. If it vanished (a legitimate release beat us), the
    // atomic create is still safe; otherwise the lock is held by the winner.
    const raced = await readLock(store);
    if (!raced) {
      const lockSha = await createLockCommit(store, info);
      const created = await store.createRef(LOCK_REF, lockSha);
      if (created.ok) {
        return { acquired: true, ref_sha: lockSha, run_id: runId, expires_at: expiresAt, taken_over: takenOver, takeover: 'create-after-release' };
      }
      return lockInfo(await readLock(store));
    }
    return { ...lockInfo(raced), taken_over: takenOver, conflict: 'CAS_CONFLICT' };
  }

  const lockSha = await createLockCommit(store, info);
  const created = await store.createRef(LOCK_REF, lockSha);
  if (!created.ok) return lockInfo(await readLock(store));
  return { acquired: true, ref_sha: lockSha, run_id: runId, expires_at: expiresAt, taken_over: takenOver };
}

/**
 * Release only a lock this run still owns.
 *
 * GitHub's DELETE has no conditional form, so a read-then-delete could remove a
 * successor's lock when our run outlived its own expiry and another runner took
 * over in between. Instead the ref is first fast-forwarded (compare-and-swap) to
 * a short-lived "releasing" commit that only this run authored; if that swap is
 * lost, the ref belongs to someone else and is left alone. The DELETE then only
 * ever removes our own claim, which is live, so no legitimate takeover can have
 * replaced it in the window.
 */
async function releaseLock({ store, runId, now = Date.now() } = {}) {
  const existing = await readLock(store);
  if (!existing) return { released: true, already: true };
  if (existing.info && existing.info.run_id && existing.info.run_id !== runId) {
    return { released: false, code: 'HELD_BY_OTHER', holder: existing.info.holder || null, run_id: existing.info.run_id };
  }

  const claimInfo = {
    ads_lock: 1,
    run_id: runId || null,
    holder: existing.info ? existing.info.holder || null : null,
    state: 'releasing',
    acquired_at: existing.info ? existing.info.acquired_at || null : null,
    expires_at: new Date(now + RELEASE_CLAIM_TTL_SECONDS * 1000).toISOString(),
  };
  const claimSha = await createLockCommit(store, claimInfo, { parents: [existing.ref_sha] });
  const claimed = await store.updateRef(LOCK_BRANCH, claimSha, { force: false });
  if (!claimed.ok) {
    const raced = await readLock(store);
    if (!raced) return { released: true, already: true };
    if (raced.info && raced.info.run_id && raced.info.run_id !== runId) {
      return {
        released: false,
        code: 'HELD_BY_OTHER',
        holder: raced.info.holder || null,
        run_id: raced.info.run_id,
        detail: 'a successor holds the lock; the late release was refused',
      };
    }
    return { released: false, code: 'RELEASE_CONFLICT', detail: 'lock moved without a successful compare-and-swap; not deleted' };
  }

  const deleted = await store.deleteRef(LOCK_REF);
  if (!deleted.ok) return { released: false, code: 'REF_MISSING' };
  return { released: true, claim_sha: claimSha };
}

module.exports = {
  DEFAULT_TTL_SECONDS,
  LOCK_REF,
  RELEASE_CLAIM_TTL_SECONDS,
  acquireLock,
  createLockCommit,
  parseLockMessage,
  readLock,
  releaseLock,
};
