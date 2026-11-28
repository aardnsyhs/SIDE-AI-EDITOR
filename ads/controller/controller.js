/**
 * ADS controller orchestration.
 *
 * One invocation = one GitHub event. The controller is idempotent at this layer:
 * every review reduces to a logical key (PR, reviewed SHA, verdict) that is kept
 * in the ledger's durable `applied_reviews` record, so redelivering the same
 * review never consumes a second remediation round. A dispatch marker is
 * persisted before the routine is called, so a dispatch whose result write fails
 * is reconciled on replay instead of being dispatched twice.
 *
 * Exit codes: 0 handled (accepted or controlled rejection), 1 unexpected error,
 * 2 retryable contention (lock held or ledger moved), 3 execution failed.
 */

'use strict';

const {
  LEDGER_BRANCH,
  advanceHead,
  applyReview,
  beginExecution,
  createEmptyState,
  describeBlock,
  eventKey,
  finishExecution,
  getBlock,
  getPendingDispatch,
  hasEvent,
  isSha,
  normalizeVerdict,
  upsertBlock,
} = require('./ledger');
const { parseReview } = require('./review');
const { acquireLock, releaseLock } = require('./lock');
const { readState, writeState } = require('./state_store');
const { OUTCOMES, invokeRoutine, statusForOutcome, validateRoutineConfig } = require('./routine_client');
const { buildRoutinePayload } = require('./routine_payload');
const { findPilotExclusion } = require('./pilot_policy');

const EXIT_CODES = Object.freeze({ HANDLED: 0, ERROR: 1, CONTENTION: 2, EXECUTION_FAILED: 3 });

function isInScope(filePath, authorizedScope) {
  return (authorizedScope || []).some((entry) => {
    if (typeof entry !== 'string' || entry.length === 0) return false;
    if (entry.endsWith('/')) return filePath.startsWith(entry);
    if (entry.endsWith('*')) return filePath.startsWith(entry.slice(0, -1));
    return filePath === entry;
  });
}

function executionKeyFor({ blockId, round, reviewedSha }) {
  return eventKey('execution', { block_id: blockId, round, reviewed_sha: reviewedSha });
}

function describeExclusion(entry) {
  const block = entry.block_id ? `block ${entry.block_id}` : 'block';
  const pr = entry.pr_number ? `pr #${entry.pr_number}` : 'its PR';
  return `${block} (${pr}) is excluded from the pilot by ads/controller/pilot_policy.js: ${entry.reason}`;
}

function summarize(result) {
  const lines = [];
  lines.push(`### ADS controller: ${result.code}`);
  if (result.detail) lines.push('', result.detail);
  if (result.block) lines.push('', `- ${describeBlock(result.block)}`);
  lines.push('', '| Step | Status | Detail |', '| --- | --- | --- |');
  for (const step of result.steps || []) {
    const detail = (step.detail || '').replace(/\|/g, '\\|').replace(/\n/g, ' ');
    lines.push(`| ${step.name} | ${step.status} | ${detail} |`);
  }
  if (result.evidence) {
    lines.push('', '#### Routine invocation evidence (secrets redacted)', '', '```json', JSON.stringify(result.evidence, null, 2), '```');
  }
  return lines.join('\n');
}

async function runController({ config, event, github, invoke = invokeRoutine, now = Date.now() } = {}) {
  const steps = [];
  const mark = (name, status, detail) => {
    steps.push({ name, status, detail: detail === undefined ? null : detail });
  };
  const runId = config.run_id || `run-${now}`;
  const holder = config.holder || `github-actions:${runId}`;

  const bail = (code, extra = {}) => ({
    ok: code === 'ACCEPTED' || code === 'DUPLICATE_EVENT' || code.endsWith('_REJECTED'),
    code,
    exit_code: EXIT_CODES.HANDLED,
    steps,
    run_id: runId,
    ...extra,
  });

  if (!event || typeof event !== 'object') {
    mark('validate_event', 'failed', 'no event supplied');
    return { ok: false, code: 'INVALID_EVENT', exit_code: EXIT_CODES.ERROR, steps, run_id: runId };
  }
  if (event.repository !== config.repository) {
    mark('authorize_repository', 'rejected', `event repository ${event.repository} != ${config.repository}`);
    return { ok: false, code: 'REPOSITORY_MISMATCH', exit_code: EXIT_CODES.HANDLED, steps, run_id: runId };
  }
  mark('authorize_repository', 'ok', config.repository);

  let plan;
  if (event.kind === 'review') {
    // Reviews are only trusted from an explicit allowlist: this repository is
    // public, so any GitHub user can submit a review on a PR.
    const allowedReviewers = Array.isArray(config.allowed_reviewers) ? config.allowed_reviewers : [];
    if (allowedReviewers.length === 0) {
      mark('authorize_reviewer', 'rejected', 'ADS_ALLOWED_REVIEWERS is not configured');
      return bail('REVIEWER_ALLOWLIST_MISSING_REJECTED', {
        detail: 'set ADS_ALLOWED_REVIEWERS to the reviewer login(s) allowed to drive remediation',
      });
    }
    const author = String(event.review_author || '').toLowerCase();
    if (!author || !allowedReviewers.map((login) => String(login).toLowerCase()).includes(author)) {
      mark('authorize_reviewer', 'rejected', `author "${event.review_author || 'unknown'}" not in allowlist`);
      return bail('REVIEWER_NOT_AUTHORIZED_REJECTED', {
        detail: `review author "${event.review_author || 'unknown'}" is not an authorized reviewer`,
      });
    }
    mark('authorize_reviewer', 'ok', event.review_author);
    const parsed = parseReview({
      source: event.source || 'review',
      body: event.body,
      review_id: event.review_id,
      submitted_at: event.submitted_at,
      repository: event.repository,
    });
    if (!parsed.ok) {
      mark('parse_review', 'rejected', `${parsed.code}: ${parsed.detail}`);
      return bail(`${parsed.code}_REJECTED`, { detail: parsed.detail });
    }
    mark('parse_review', 'ok', `${parsed.review.verdict} @ ${parsed.review.reviewed_sha}`);
    plan = { type: 'review', review: parsed.review, pr_number: event.pr_number };
  } else if (event.kind === 'dispatch') {
    const action = event.action || 'status';
    if (!['register', 'invoke', 'status'].includes(action)) {
      mark('parse_dispatch', 'rejected', `unsupported action ${action}`);
      return bail('DISPATCH_ACTION_REJECTED', { detail: `unsupported action ${action}` });
    }
    if (action !== 'status' && (!Number.isInteger(event.pr_number) || event.pr_number <= 0)) {
      mark('parse_dispatch', 'rejected', 'pr_number is required');
      return bail('DISPATCH_INPUT_REJECTED', { detail: 'pr_number is required' });
    }
    mark('parse_dispatch', 'ok', `action=${action}`);
    plan = { type: action, event };
  } else {
    mark('validate_event', 'rejected', `unsupported kind ${event.kind}`);
    return { ok: false, code: 'UNSUPPORTED_EVENT', exit_code: EXIT_CODES.HANDLED, steps, run_id: runId };
  }

  let lock;
  try {
    lock = await acquireLock({
      store: github,
      runId,
      holder,
      ttlSeconds: config.lock_ttl_seconds,
      now,
    });
  } catch (err) {
    mark('acquire_lock', 'failed', err.message);
    return {
      ok: false,
      code: 'GITHUB_ERROR',
      exit_code: EXIT_CODES.CONTENTION,
      steps,
      run_id: runId,
      detail: 'could not acquire the execution lock; re-dispatch the event',
    };
  }
  if (!lock.acquired) {
    mark(
      'acquire_lock',
      'busy',
      lock.raced
        ? `lost ref race to run ${lock.run_id}`
        : `held by ${lock.holder} until ${lock.expires_at}`,
    );
    return {
      ok: false,
      code: 'LOCK_HELD',
      exit_code: EXIT_CODES.CONTENTION,
      steps,
      run_id: runId,
      detail: 'another ADS run holds the execution lock; re-dispatch the event',
    };
  }
  mark(
    'acquire_lock',
    'ok',
    lock.taken_over ? `took over expired lock held by ${lock.taken_over.run_id}` : 'acquired',
  );

  try {
    return await runLocked({ config, event, plan, github, invoke, now, runId, steps, mark, bail });
  } finally {
    let released;
    try {
      released = await releaseLock({ store: github, runId });
    } catch (err) {
      released = { released: false, code: 'RELEASE_ERROR', detail: err.message };
    }
    mark(
      'release_lock',
      released.released ? 'ok' : 'failed',
      released.released ? 'released' : `${released.code}${released.run_id ? ` (${released.run_id})` : ''}`,
    );
  }
}

async function runLocked({ config, event, plan, github, invoke, now, runId, steps, mark, bail }) {
  const read = await readState(github);
  if (!read.ok) {
    mark('read_ledger', 'failed', read.errors.join('; '));
    return { ok: false, code: 'CORRUPT_STATE', exit_code: EXIT_CODES.ERROR, steps, run_id: runId };
  }
  mark('read_ledger', read.exists ? 'ok' : 'absent', read.ref_sha ? `${LEDGER_BRANCH}@${read.ref_sha}` : 'no ledger yet');

  let state;
  if (!read.exists) {
    if (plan.type === 'status') {
      mark('report_status', 'ok', 'ledger does not exist yet');
      return bail('ACCEPTED', { detail: 'ledger does not exist yet; nothing to report' });
    }
    if (!config.dry_run && !config.allow_bootstrap) {
      mark('read_ledger', 'rejected', 'ledger missing and ADS_ALLOW_BOOTSTRAP is not enabled');
      return bail('LEDGER_MISSING_REJECTED', { detail: 'ledger missing; register a block first (ADS_ALLOW_BOOTSTRAP=1 for the initial registration)' });
    }
    state = createEmptyState({ repository: config.repository, now });
  } else {
    state = read.state;
  }

  if (plan.type === 'status') {
    const block = getBlock(state, { block_id: event.block_id, pr_number: event.pr_number });
    mark('report_status', block ? 'ok' : 'absent', describeBlock(block));
    return bail('ACCEPTED', { block, detail: block ? describeBlock(block) : 'no matching block' });
  }

  if (plan.type === 'register') {
    return registerBlock({ config, event, state, read, github, now, runId, steps, mark, bail });
  }

  return remediate({
    config,
    event,
    plan,
    state,
    read,
    github,
    invoke,
    now,
    runId,
    steps,
    mark,
    bail,
  });
}

async function registerBlock({ config, event, state, read, github, now, runId, steps, mark, bail }) {
  if (!event.block_id || !event.branch || !event.baseline_sha) {
    mark('register_block', 'rejected', 'block_id, branch and baseline_sha are required');
    return bail('DISPATCH_INPUT_REJECTED');
  }
  const excluded = findPilotExclusion({ block_id: event.block_id, pr_number: event.pr_number });
  if (excluded) {
    mark('pilot_policy', 'rejected', describeExclusion(excluded));
    return bail('PILOT_EXCLUDED_REJECTED', { detail: describeExclusion(excluded) });
  }
  // Validate SHA-shaped inputs before any repository content is resolved: an
  // invalid baseline must be a controlled rejection, not a failed content call.
  const shaInputs = [
    ['baseline_sha', event.baseline_sha],
    ['prd_sha', event.prd_sha],
    ['agents_sha', event.agents_sha],
    ['head_sha', event.head_sha],
  ];
  const badSha = shaInputs.find(([, value]) => value !== undefined && value !== null && value !== '' && !isSha(value));
  if (badSha) {
    mark('validate_baseline', 'rejected', `${badSha[0]} is not a 40-char lowercase SHA`);
    return bail('DISPATCH_INPUT_REJECTED', { detail: `${badSha[0]} must be a 40-char lowercase SHA` });
  }
  mark('validate_baseline', 'ok', event.baseline_sha);

  let prdSha = event.prd_sha;
  let agentsSha = event.agents_sha;
  try {
    if (!prdSha) prdSha = await github.getFileSha('PRD.md', event.baseline_sha);
    if (!agentsSha) agentsSha = await github.getFileSha('AGENTS.md', event.baseline_sha);
  } catch (err) {
    mark('resolve_spec_shas', 'failed', err.message);
    return { ok: false, code: 'SPEC_SHA_UNRESOLVED', exit_code: EXIT_CODES.ERROR, steps, run_id: runId };
  }
  if (!prdSha || !agentsSha) {
    mark('resolve_spec_shas', 'rejected', 'PRD.md or AGENTS.md not found at baseline');
    return bail('SPEC_SHA_UNRESOLVED_REJECTED');
  }
  mark('resolve_spec_shas', 'ok', `prd=${prdSha} agents=${agentsSha}`);

  let headSha = event.head_sha || null;
  try {
    const pr = await github.getPullRequest(event.pr_number);
    mark('verify_pull_request', 'ok', `#${pr.number} ${pr.state} head=${pr.head.sha}`);
    if (pr.state !== 'open') return bail('PR_NOT_OPEN_REJECTED', { detail: `PR #${pr.number} is ${pr.state}` });
    if (pr.base && pr.base.repo && pr.base.repo.full_name && pr.base.repo.full_name !== config.repository) {
      return bail('BASE_REPOSITORY_REJECTED', { detail: `PR base repo ${pr.base.repo.full_name}` });
    }
    if (pr.head.ref !== event.branch) {
      return bail('BRANCH_MISMATCH_REJECTED', { detail: `PR head branch ${pr.head.ref} != ${event.branch}` });
    }
    if (headSha && headSha !== pr.head.sha) {
      return bail('STALE_HEAD_REJECTED', { detail: `supplied head ${headSha} != live head ${pr.head.sha}` });
    }
    headSha = pr.head.sha;
  } catch (err) {
    mark('verify_pull_request', 'failed', err.message);
    return { ok: false, code: 'GITHUB_ERROR', exit_code: EXIT_CODES.CONTENTION, steps, run_id: runId };
  }

  const scope = Array.isArray(event.authorized_scope)
    ? event.authorized_scope
    : String(event.authorized_scope || '')
        .split(',')
        .map((entry) => entry.trim())
        .filter(Boolean);
  if (scope.length === 0) {
    mark('register_block', 'rejected', 'authorized_scope is required');
    return bail('DISPATCH_INPUT_REJECTED');
  }

  const upserted = upsertBlock(state, {
    block_id: event.block_id,
    title: event.title || event.block_id,
    pr_number: event.pr_number,
    branch: event.branch,
    authorized_scope: scope,
    baseline_sha: event.baseline_sha,
    prd_sha: prdSha,
    agents_sha: agentsSha,
    head_sha: headSha,
    remediation_max: event.remediation_max,
    now,
  });
  if (!upserted.ok) {
    mark('register_block', 'rejected', upserted.errors.join('; '));
    return { ok: false, code: upserted.code, exit_code: EXIT_CODES.ERROR, steps, run_id: runId, detail: upserted.errors.join('; ') };
  }
  if (upserted.duplicate) {
    mark('register_block', 'duplicate', 'block already registered with identical identity');
    return bail('DUPLICATE_EVENT', { block: upserted.block });
  }
  mark('register_block', 'ok', describeBlock(upserted.block));

  const bootstrapping = !read.exists;
  if (config.dry_run) {
    // A dry run must not create the ledger branch or write persistent state.
    mark('write_ledger', 'skipped', 'dry run: registration is not persisted');
    return {
      ok: true,
      code: 'ACCEPTED',
      exit_code: EXIT_CODES.HANDLED,
      steps,
      run_id: runId,
      action: 'DRY_RUN',
      block: upserted.block,
      ledger_commit: null,
      bootstrap: bootstrapping,
      detail: 'dry run: nothing was written; re-run without ADS_DRY_RUN to persist the registration',
    };
  }
  if (bootstrapping && !config.allow_bootstrap) {
    // Creating the ledger is a bootstrap write; it needs explicit authorization.
    mark('write_ledger', 'rejected', 'ledger missing and ADS_ALLOW_BOOTSTRAP is not enabled');
    return bail('LEDGER_MISSING_REJECTED', {
      block: upserted.block,
      detail: 'the ledger does not exist yet; creating it requires ADS_ALLOW_BOOTSTRAP=1',
    });
  }

  const written = await writeState(github, {
    state: upserted.state,
    message: `ads: register ${event.block_id} (pr #${event.pr_number}) [run ${runId}]`,
    expectedRefSha: read.ref_sha,
  });
  if (!written.ok) {
    mark('write_ledger', 'failed', written.code);
    return { ok: false, code: written.code, exit_code: EXIT_CODES.CONTENTION, steps, run_id: runId };
  }
  mark('write_ledger', 'ok', `${LEDGER_BRANCH}@${written.commit_sha}`);
  return {
    ok: true,
    code: 'ACCEPTED',
    exit_code: EXIT_CODES.HANDLED,
    steps,
    run_id: runId,
    block: upserted.block,
    ledger_commit: written.commit_sha,
  };
}

async function remediate({ config, event, plan, state, read, github, invoke, now, runId, steps, mark, bail }) {
  const isReview = plan.type === 'review';
  const selector = isReview ? { pr_number: plan.pr_number } : { block_id: event.block_id, pr_number: event.pr_number };
  const block = getBlock(state, selector);
  if (!block) {
    mark('resolve_block', 'rejected', `no registered block for ${JSON.stringify(selector)}`);
    return bail('BLOCK_UNKNOWN_REJECTED', {
      detail: 'event does not match a registered ADS work block; register the block before dispatching',
    });
  }
  mark('resolve_block', 'ok', describeBlock(block));

  // Pilot isolation: an excluded PR never proceeds, whatever the review says.
  const excluded = findPilotExclusion({ block_id: block.block_id, pr_number: block.pr_number });
  if (excluded) {
    mark('pilot_policy', 'rejected', describeExclusion(excluded));
    return bail('PILOT_EXCLUDED_REJECTED', { block, detail: describeExclusion(excluded) });
  }

  const reviewedSha = isReview ? plan.review.reviewed_sha : event.reviewed_sha;
  const verdict = isReview ? plan.review.verdict : normalizeVerdict(event.verdict);
  if (!reviewedSha || !verdict) {
    mark('validate_review', 'rejected', 'reviewed_sha and verdict are required');
    return bail('DISPATCH_INPUT_REJECTED');
  }

  let pr;
  try {
    pr = await github.getPullRequest(block.pr_number);
  } catch (err) {
    mark('verify_pull_request', 'failed', err.message);
    return { ok: false, code: 'GITHUB_ERROR', exit_code: EXIT_CODES.CONTENTION, steps, run_id: runId };
  }
  if (pr.state !== 'open') {
    mark('verify_pull_request', 'rejected', `PR #${pr.number} is ${pr.state}`);
    return bail('PR_NOT_OPEN_REJECTED', { block });
  }
  if (pr.base && pr.base.repo && pr.base.repo.full_name && pr.base.repo.full_name !== config.repository) {
    mark('verify_pull_request', 'rejected', `PR base repo ${pr.base.repo.full_name}`);
    return bail('BASE_REPOSITORY_REJECTED', { block });
  }
  if (pr.head.ref !== block.branch) {
    mark('verify_pull_request', 'rejected', `PR head ${pr.head.ref} != block branch ${block.branch}`);
    return bail('BRANCH_MISMATCH_REJECTED', { block });
  }
  mark('verify_pull_request', 'ok', `#${pr.number} head=${pr.head.sha}`);

  if (reviewedSha !== pr.head.sha) {
    mark('verify_review_sha', 'rejected', `reviewed ${reviewedSha} != live head ${pr.head.sha}`);
    return bail('STALE_REVIEW_SHA_REJECTED', {
      block,
      detail: `review refers to ${reviewedSha} but PR #${pr.number} head is ${pr.head.sha}`,
    });
  }
  mark('verify_review_sha', 'ok', reviewedSha);

  let files;
  try {
    files = await github.listPullRequestFiles(block.pr_number);
  } catch (err) {
    if (err && err.code === 'INCOMPLETE_FILE_LISTING') {
      mark('verify_scope', 'rejected', err.message);
      return bail('SCOPE_LISTING_INCOMPLETE_REJECTED', { block, detail: err.message });
    }
    mark('verify_scope', 'failed', err.message);
    return { ok: false, code: 'GITHUB_ERROR', exit_code: EXIT_CODES.CONTENTION, steps, run_id: runId };
  }
  if (!Array.isArray(files)) {
    mark('verify_scope', 'rejected', 'file listing was not a list');
    return bail('SCOPE_LISTING_INCOMPLETE_REJECTED', { block, detail: 'file listing was not a list' });
  }
  const outside = files.map((file) => file.filename).filter((file) => !isInScope(file, block.authorized_scope));
  if (outside.length > 0) {
    mark('verify_scope', 'rejected', `out-of-scope changes: ${outside.join(', ')}`);
    return bail('SCOPE_VIOLATION_REJECTED', { block, detail: `out-of-scope changes: ${outside.join(', ')}` });
  }
  mark('verify_scope', 'ok', `${files.length} changed file(s) inside authorized scope`);

  let working = state;
  if (block.head_sha !== reviewedSha) {
    const advanced = advanceHead(working, { block_id: block.block_id, head_sha: reviewedSha }, { now });
    if (!advanced.ok) {
      mark('advance_head', 'failed', advanced.code);
      return { ok: false, code: advanced.code, exit_code: EXIT_CODES.ERROR, steps, run_id: runId };
    }
    working = advanced.state;
    mark('advance_head', 'ok', `${advanced.previous || 'none'} -> ${reviewedSha}`);
  } else {
    mark('advance_head', 'skipped', 'head already current');
  }

  const applied = applyReview(
    working,
    {
      block_id: block.block_id,
      reviewed_sha: reviewedSha,
      verdict,
      review_id: isReview ? plan.review.review_id : event.review_id,
      submitted_at: isReview ? plan.review.submitted_at : null,
      blocking: isReview ? plan.review.blocking : [],
      non_blocking: isReview ? plan.review.non_blocking : [],
      evidence: isReview ? plan.review.evidence : [],
    },
    { now },
  );

  let decision = applied;
  if (!applied.ok) {
    if (applied.code === 'DUPLICATE_EVENT') {
      const current = getBlock(working, { block_id: block.block_id });
      const round = current.remediation.used;
      const recoveryKey = executionKeyFor({ blockId: block.block_id, round, reviewedSha });
      const alreadyExecuted = hasEvent(current, recoveryKey);
      const pending = getPendingDispatch(current);
      if (pending && pending.key === recoveryKey) {
        // A dispatch marker was persisted but no outcome was written: the routine
        // may or may not have received the call. Do not dispatch again.
        mark('apply_review', 'reconciled', 'a dispatch was already issued for this review; outcome unverified');
        const reconciled = finishExecution(
          working,
          {
            block_id: block.block_id,
            event_key: recoveryKey,
            run_id: pending.run_id,
            status: 'UNKNOWN',
            outcome: 'DISPATCH_RECONCILE_REQUIRED',
            detail: 'dispatch marker predates the call; outcome could not be verified; no second dispatch was issued',
          },
          { now },
        );
        if (!reconciled.ok) {
          mark('reconcile_execution', 'failed', reconciled.code);
          return { ok: false, code: reconciled.code, exit_code: EXIT_CODES.ERROR, steps, run_id: runId };
        }
        const reconciledWrite = await writeState(github, {
          state: reconciled.state,
          message: `ads: reconcile pending dispatch for ${block.block_id} round ${round} [run ${runId}]`,
          expectedRefSha: read.ref_sha,
        });
        if (!reconciledWrite.ok) {
          mark('reconcile_execution', 'failed', reconciledWrite.code);
          return { ok: false, code: reconciledWrite.code, exit_code: EXIT_CODES.CONTENTION, steps, run_id: runId };
        }
        mark('reconcile_execution', 'ok', `UNKNOWN recorded, marker ${reconciledWrite.commit_sha}`);
        return {
          ok: true,
          code: 'DISPATCH_RECONCILE_REQUIRED',
          exit_code: EXIT_CODES.HANDLED,
          steps,
          run_id: runId,
          action: 'RECONCILE',
          block: getBlock(reconciled.state, { block_id: block.block_id }),
          ledger_commit: reconciledWrite.commit_sha,
          detail: 'a dispatch was already issued for this review; it was not invoked again and its outcome is UNKNOWN',
        };
      }
      if (current.review && current.review.sha === reviewedSha && current.verdict === verdict && !alreadyExecuted) {
        // The review was recorded but no dispatch marker exists: the crash happened
        // before the call, so no dispatch was issued and resuming is safe.
        mark('apply_review', 'recovered', 'review recorded but never dispatched; resuming once');
        decision = {
          ok: true,
          action: 'REMEDIATE',
          rounds_used: round,
          rounds_max: current.remediation.max,
          rounds_remaining: current.remediation.max - round,
          event_key: recoveryKey,
          recovered: true,
          state: working,
        };
      } else {
        mark('apply_review', 'duplicate', alreadyExecuted ? 'review and execution already recorded' : 'review already applied');
        return bail('DUPLICATE_EVENT', { block: current, detail: 'identical review event already processed' });
      }
    } else {
      mark('apply_review', 'rejected', `${applied.code}${applied.detail ? `: ${applied.detail}` : ''}`);
      return bail(`${applied.code}_REJECTED`, { block, detail: applied.detail || null });
    }
  } else {
    mark(
      'apply_review',
      'ok',
      `verdict=${applied.verdict} action=${applied.action} rounds=${applied.rounds_used}/${applied.rounds_max}`,
    );
  }

  const executionKey = decision.recovered
    ? decision.event_key
    : executionKeyFor({
        blockId: block.block_id,
        round: decision.rounds_used,
        reviewedSha,
      });

  if (decision.action !== 'REMEDIATE') {
    const written = await writeState(github, {
      state: decision.state,
      message: `ads: review ${verdict} for ${block.block_id} [${decision.action}] [run ${runId}]`,
      expectedRefSha: read.ref_sha,
    });
    if (!written.ok) {
      mark('write_ledger', 'failed', written.code);
      return { ok: false, code: written.code, exit_code: EXIT_CODES.CONTENTION, steps, run_id: runId };
    }
    mark('write_ledger', 'ok', `${LEDGER_BRANCH}@${written.commit_sha}`);
    mark('route', 'ok', `${decision.action}: no routine invocation`);
    return {
      ok: true,
      code: 'ACCEPTED',
      exit_code: EXIT_CODES.HANDLED,
      steps,
      run_id: runId,
      action: decision.action,
      block: getBlock(decision.state, { block_id: block.block_id }),
      ledger_commit: written.commit_sha,
    };
  }

  // Configuration and request payload are established BEFORE the pending-dispatch
  // marker is persisted. A missing or malformed routine configuration, or a
  // payload that cannot be built from validated state, fails closed here: no
  // marker is written, the remediation round is not consumed, and the same review
  // can be replayed once the configuration is fixed.
  const routineConfig = validateRoutineConfig(config);
  if (!routineConfig.ok) {
    mark('validate_routine_config', 'rejected', `${routineConfig.code}: ${routineConfig.detail}`);
    return bail('ROUTINE_CONFIG_REJECTED', {
      block,
      detail: `${routineConfig.code}: ${routineConfig.detail} (no dispatch, no round consumed)`,
    });
  }

  const payloadSource = isReview
    ? plan.review
    : {
        reviewed_sha: reviewedSha,
        verdict,
        review_id: event.review_id,
        submitted_at: null,
        blocking: [],
        non_blocking: [],
        evidence: [],
        summary: [],
      };
  const payloadResult = buildRoutinePayload({
    repository: config.repository,
    run_id: runId,
    execution_key: executionKey,
    block: getBlock(decision.state, { block_id: block.block_id }) || block,
    pull_request: { number: pr.number, head_sha: pr.head.sha },
    review: payloadSource,
    now: typeof now === 'function' ? now() : now,
  });
  if (!payloadResult.ok) {
    mark('build_payload', 'rejected', `${payloadResult.code}: ${payloadResult.detail}`);
    return bail('ROUTINE_PAYLOAD_REJECTED', {
      block,
      detail: `${payloadResult.code}: ${payloadResult.detail} (no dispatch, no round consumed)`,
    });
  }
  const routinePayload = payloadResult.payload;
  mark(
    'build_payload',
    'ok',
    `${routinePayload.kind} v${routinePayload.schema_version} round ${routinePayload.remediation.round}/${routinePayload.remediation.max_rounds}, body {"input":"<payload>"} ${payloadResult.bytes} bytes`,
  );

  // Crash consistency: the pending-dispatch marker is persisted BEFORE the
  // routine is invoked. If the dispatch succeeds but the result write fails (or
  // the runner dies), the ledger still shows a PENDING record carrying this
  // dispatch key, and a replay of the same review will reconcile instead of
  // dispatching a second time. Exactly-once delivery to the routine is not
  // claimed: the marker proves a dispatch was attempted, not that it landed.
  const markerState = beginExecution(decision.state, {
    block_id: block.block_id,
    event_key: executionKey,
    run_id: runId,
    detail: `round ${decision.rounds_used}/${decision.rounds_max}`,
  }, { now });
  if (!markerState.ok) {
    mark('begin_execution', 'failed', markerState.code);
    return { ok: false, code: markerState.code, exit_code: EXIT_CODES.ERROR, steps, run_id: runId };
  }

  let expectedRefSha = read.ref_sha;
  if (config.dry_run) {
    mark('begin_execution', 'skipped', 'dry run: no dispatch is issued, so no marker is persisted');
  } else {
    let markerWritten;
    try {
      markerWritten = await writeState(github, {
        state: markerState.state,
        message: `ads: dispatch marker for ${block.block_id} round ${decision.rounds_used} [run ${runId}]`,
        expectedRefSha,
      });
    } catch (err) {
      mark('begin_execution', 'failed', err.message);
      return {
        ok: false,
        code: 'GITHUB_ERROR',
        exit_code: EXIT_CODES.CONTENTION,
        steps,
        run_id: runId,
        detail: 'pending-execution marker could not be recorded, so the routine was not invoked',
      };
    }
    if (!markerWritten.ok) {
      mark('begin_execution', 'failed', markerWritten.code);
      return {
        ok: false,
        code: markerWritten.code,
        exit_code: EXIT_CODES.CONTENTION,
        steps,
        run_id: runId,
        detail: 'pending-execution marker could not be recorded, so the routine was not invoked',
      };
    }
    expectedRefSha = markerWritten.ref_sha;
    mark('begin_execution', 'ok', `round ${decision.rounds_used}/${decision.rounds_max} marker ${markerWritten.commit_sha}`);
  }

  const invocation = await invoke({
    routineId: config.routine_id,
    apiKey: config.api_key,
    baseUrl: config.routine_base_url,
    eventKey: executionKey,
    body: payloadResult.body,
    timeoutMs: config.routine_timeout_ms,
    dryRun: config.dry_run,
  });
  const status = statusForOutcome(invocation.outcome);
  // HTTP 200 is the documented duplicate answer: an earlier run already exists for
  // this key, so this call started nothing. It is reported as its own outcome, not
  // as a fresh acceptance, and its status stays UNKNOWN (see the return below).
  const duplicatePriorRun = invocation.outcome === OUTCOMES.DUPLICATE_PRIOR_RUN;
  mark(
    'invoke_routine',
    duplicatePriorRun ? 'duplicate' : status === 'COMPLETED' ? 'ok' : status === 'FAILED' ? 'failed' : 'unknown',
    `${invocation.outcome}${invocation.http_status ? ` (HTTP ${invocation.http_status})` : ''}: ${invocation.detail}`,
  );

  const evidence = {
    outcome: invocation.outcome,
    http_status: invocation.http_status,
    request: invocation.request,
    response: invocation.response || null,
    credential_fingerprint: invocation.credential_fingerprint,
    dry_run: Boolean(invocation.dry_run),
    routine_id: invocation.routine_id,
  };

  const finished = finishExecution(
    markerState.state,
    {
      block_id: block.block_id,
      event_key: executionKey,
      run_id: runId,
      status,
      outcome: invocation.outcome,
      detail: invocation.detail,
      evidence,
    },
    { now },
  );
  if (!finished.ok) {
    mark('finish_execution', 'failed', finished.code);
    return { ok: false, code: finished.code, exit_code: EXIT_CODES.ERROR, steps, run_id: runId };
  }
  mark('finish_execution', 'ok', status);

  const written = await writeState(github, {
    state: finished.state,
    message: `ads: execution ${status} for ${block.block_id} round ${decision.rounds_used} [run ${runId}]`,
    expectedRefSha,
  });
  if (!written.ok) {
    mark('write_ledger', 'failed', written.code);
    return {
      ok: false,
      code: written.code,
      exit_code: EXIT_CODES.CONTENTION,
      steps,
      run_id: runId,
      evidence,
      detail: config.dry_run
        ? 'routine was invoked (dry run) but the ledger write lost the compare-and-swap; re-run to reconcile'
        : 'routine was invoked and the ledger still holds a PENDING dispatch marker; a replay of this review reconciles it instead of dispatching again',
    };
  }
  mark('write_ledger', 'ok', `${LEDGER_BRANCH}@${written.commit_sha}`);

  // UNKNOWN is reported as UNKNOWN (never SUCCESS) but is not a controller fault:
  // the dispatch was accepted and the API exposes no way to observe the run. A
  // duplicate (HTTP 200) is also not a fault, but it is not a new dispatch either:
  // it says an earlier run holds this key, and the API may not identify it.
  const failure = status === 'FAILED';
  return {
    ok: !failure,
    code: failure ? 'EXECUTION_FAILED' : duplicatePriorRun ? 'DUPLICATE_PRIOR_RUN' : 'ACCEPTED',
    exit_code: failure ? EXIT_CODES.EXECUTION_FAILED : EXIT_CODES.HANDLED,
    steps,
    run_id: runId,
    action: 'REMEDIATE',
    block: getBlock(finished.state, { block_id: block.block_id }),
    evidence,
    ledger_commit: written.commit_sha,
    detail: failure || duplicatePriorRun ? invocation.detail : null,
  };
}

module.exports = {
  EXIT_CODES,
  executionKeyFor,
  isInScope,
  runController,
  summarize,
};
