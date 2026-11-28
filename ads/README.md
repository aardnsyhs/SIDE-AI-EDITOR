# ADS control plane

Autonomous Development System (ADS) foundation for this repository. It coordinates
bounded, owner-authorized remediation work through GitHub, invokes the
code.ml.ai Routine API, and keeps durable state in Git instead of in workflow
artifacts or agent memory.

This is infrastructure only. It does not change product behaviour, rendering,
visual specifications, `PRD.md`, or `AGENTS.md`.

## 1. What exists

| Piece | Location | Purpose |
| --- | --- | --- |
| State ledger | branch `ads-control`, file `ads/state.json` | Durable work-block state: scope, baseline/PRD/AGENTS/head/review SHAs, remediation count, verdict, execution status, timestamps, event audit |
| Execution lock | branch `ads-lock` | Atomic mutual exclusion between controller runs; carries holder, run id and expiry |
| Controller | `ads/controller/*.js` | Validate event, lock, transition ledger, call the routine, record evidence |
| Workflows | `.github/workflows/ads-controller.yml`, `ads-selftest.yml` | Trigger path and secret-free CI |
| Review contract | `ads/MUSE_REVIEW_CONTRACT.md` | Marker, required fields, verdict semantics |
| Tests | `tests/ads/` | 95 unit/contract tests plus a 14-step process-level end-to-end run |

State is a commit history, so every transition is reviewable (`git log ads-control`).

## 2. Flow

```
GitHub event (pull_request_review with marker, or workflow_dispatch)
        |
        v
[ads controller job]  actions/checkout of the DEFAULT branch only
        |
        v
cli.js -> controller.js
  1 authorize repository            (event.repository == ADS_REPOSITORY)
  2 authorize reviewer              (ADS_ALLOWED_REVIEWERS, reviews only)
  3 parse review marker + SHA + verdict + sections
  4 acquire lock                    (atomic create, or fast-forward CAS takeover)
  5 read ledger                     (branch ads-control)
  6 verify live PR: open, base repo, head branch, reviewed SHA == PR head
  7 verify scope: changed files inside authorized_scope (full listing or fail)
  8 transition ledger               (duplicate / stale / rounds gates)
  9 write dispatch marker           (PENDING, persisted before the call)
 10 invoke routine                  (POST /api/routines/{id}/run, bearer from Secrets)
 11 record evidence + write ledger  (non-forced ref update = compare-and-swap)
 12 release lock                    (CAS claim, then delete; always, even on failure)
```

## 3. State machine

Per work block:

| From | Event | Transition | Rounds used |
| --- | --- | --- | --- |
| (none) | `register` | block created, `head_sha` = live PR head | 0 |
| any | review `READY` | verdict recorded, `OWNER_MERGE_DECISION` | 0 |
| any | review `BLOCKED` | verdict recorded, `ESCALATE_TO_OWNER` | 0 |
| any | review `NEEDS OWNER DECISION` | verdict recorded, `ESCALATE_TO_OWNER` | 0 |
| any | review `PROJECT COMPLETE` | verdict recorded, `OWNER_COMPLETION_CONFIRMATION` | 0 |
| rounds `< max` | review `NOT READY` | round consumed, routine dispatched | +1 |
| rounds `== max` | review `NOT READY` | `ROUNDS_EXHAUSTED`, no dispatch | 0 |
| any | same logical review (PR + reviewed SHA + verdict) redelivered | `DUPLICATE_EVENT`, no write, no dispatch | 0 |
| any | reviewed SHA != live PR head | `STALE_REVIEW_SHA_REJECTED`, no write | 0 |
| any | files outside scope | `SCOPE_VIOLATION_REJECTED`, no write | 0 |
| any | pull request file listing truncated | `SCOPE_LISTING_INCOMPLETE_REJECTED`, no dispatch | 0 |
| any | previous dispatch marker with no outcome | `DISPATCH_RECONCILE_REQUIRED`, `UNKNOWN`, no second dispatch | 0 |

Two reviews are the same logical review when the PR, the reviewed SHA and the
verdict match. The GitHub review id is not part of that identity, so a
re-submitted or edited review of an unchanged verdict cannot consume a second
round. A changed reviewed SHA or a changed verdict is a new review.

Execution status is one of `IDLE`, `PENDING`, `UNKNOWN`, `COMPLETED`, `FAILED`,
`REJECTED`, `ROUNDS_EXHAUSTED`, `BUSY`. `PENDING` is the dispatch marker written
before the call; an accepted HTTP call is `UNKNOWN`, never `COMPLETED`: the
documented API exposes no run-status endpoint, so "accepted" is not evidence of
success.

Controller exit codes: `0` handled (including controlled rejections), `1`
unexpected error, `2` retryable contention (lock held, ledger moved), `3`
execution failed (auth rejected, request rejected, credential missing, upstream
error). A redelivered event is a safe no-op; recovery from an interrupted run is
driven by the ledger dispatch marker (see section 5), never by a blind retry loop.

## 4. Concurrency and idempotency

- **Lock:** creating a ref is atomic on GitHub (a second create fails with 422).
  The controller creates `refs/heads/ads-lock` with a commit whose message is the
  lock record. No heartbeat is needed because TTL is short (`ADS_LOCK_TTL_SECONDS`,
  default 900). A crashed run leaves an expired lock; the next run takes it over
  by a fast-forward-only ref update against the SHA it read (the new lock commit
  is a child of it), so of two concurrent takeovers exactly one wins and the
  loser gets `LOCK_HELD` with `raced: true` and dispatches nothing. The expired
  lock is never deleted and re-created.
- **Release:** a release first compare-and-swaps the ref to a short-lived
  "releasing" commit only that run authored, and only then deletes it. A release
  whose swap loses is refused (`HELD_BY_OTHER` / `RELEASE_CONFLICT`) and never
  deletes, so a late release cannot remove a successor's lock.
- **Ledger writes:** every write is a commit whose parent is the ref SHA that was
  read, and the ref update is non-forced, so a concurrent writer causes
  `CAS_CONFLICT` (exit 2) instead of a silent overwrite.
- **Duplicate events:** each review reduces to a logical key (PR, reviewed SHA,
  verdict) recorded in `applied_reviews`, a durable list kept outside the capped
  `events` history, so a replay is still recognised after the event log rolls
  over (100 events). Redelivery is rejected before any side effect.
- **Routine idempotency:** the controller sends `Idempotency-Key` for
  observability only; its semantics are undocumented and untested here, so the
  ledger is the authority. A `PENDING` dispatch marker is written **before** the
  call. If the call is issued and the result write then fails, the ledger keeps
  that marker, and a replay of the same review reconciles it to `UNKNOWN`
  (`DISPATCH_RECONCILE_REQUIRED`) instead of dispatching again. Exactly-once
  delivery is not claimed: the marker proves a dispatch was attempted, not that
  the routine received it. Manual reconciliation by the owner is required when
  the outcome is `UNKNOWN`.

## 5. Recovery after an interrupted run

The ledger is the source of truth. Recovery is driven by the dispatch marker, not
by guesswork:

- Review recorded, **no** `PENDING` marker for that round: the crash happened
  before the call, so no dispatch was issued. A later run with the same review
  resumes that round (`mark('apply_review','recovered')`) without consuming a
  second round.
- Review recorded **and** a `PENDING` marker for that round: a dispatch may have
  been issued. The same review reconciles the marker to `UNKNOWN` and dispatches
  nothing. The owner decides whether to re-run the routine by hand.

If the ledger itself is corrupt (invalid JSON or schema), the run stops with
`CORRUPT_STATE`, releases the lock and writes nothing. Repair is a normal commit
on `ads-control`.

## 6. Secrets and configuration

Set in GitHub repository settings; never in files.

| Name | Type | Required | Meaning |
| --- | --- | --- | --- |
| `ADS_ROUTINE_API_KEY` | Secret | for live runs | code.ml.ai API key (`Authorization: Bearer ...`) |
| `ADS_ROUTINE_ID` | Variable | for live runs | Routine id used in `/api/routines/{id}/run` |
| `ADS_ALLOWED_REVIEWERS` | Variable | for review triggers | Comma-separated GitHub logins allowed to drive remediation |
| `ADS_ALLOW_BOOTSTRAP` | Variable | first registration only | `1` allows creating the ledger branch |
| `ADS_LOCK_TTL_SECONDS` | Variable | optional | Lock expiry, default `900` |

The workflow passes `secrets.GITHUB_TOKEN` for ledger writes (scoped by the job's
`permissions: contents: write`). The routine key is only read from
`secrets.ADS_ROUTINE_API_KEY`; the ledger stores a `sha256` fingerprint prefix of
the key, never the key. Evidence, summaries and stdout are redacted
(`redact()`), and the `ADS Self-Test` workflow greps for key literals.

This repository is **public**, so reviews are only trusted from
`ADS_ALLOWED_REVIEWERS`. Without that variable every review is refused.

## 7. Why reviews, not issue comments

A GitHub review is bound to a commit and records the reviewer. An issue comment
is not, so the controller accepts only `pull_request_review` events whose body
starts with `[SIDE-AGENT-REVIEW]`. See `ads/MUSE_REVIEW_CONTRACT.md`.

## 8. Deployment and rollback

Deployment is merging the workflow files to the default branch. For
`pull_request_review`, GitHub only runs workflow files that exist on the default
branch, so automatic review-triggered runs start only after merge. Before merge,
`workflow_dispatch` works from any branch that contains the workflow file.

Rollback, in increasing scope:

1. **Stop acting on reviews:** set `ADS_ALLOWED_REVIEWERS` to an empty list, or
   disable the workflow in the Actions UI. No other change needed.
2. **Revert the workflows:** `git revert` the commit that added
   `.github/workflows/ads-*.yml`. Nothing outside `.github/` and `ads/` is touched.
3. **Reset control state:** delete the `ads-lock` branch (only when no run is
   active) and, if the ledger must be rebuilt, delete the `ads-control` branch.
   The next registration recreates it; history is lost, and that is the point of
   this step.
4. **Full removal:** revert the `ads/`, `tests/ads/`, `.github/workflows/ads-*`
   and the `eslint.config.mjs` entry. Product code is never part of the diff, so
   the application build is unaffected.

## 9. Local validation

```bash
node tests/ads/run_tests.js        # 95 unit/contract tests
node tests/ads/e2e_local.js        # 14-step process-level end-to-end
npx eslint ads tests/ads           # lint
python3 -c "import yaml,sys;[yaml.safe_load(open(p)) for p in sys.argv[1:]]" .github/workflows/ads-*.yml
```

The end-to-end run uses a local HTTP server for GitHub and for the routine
endpoint; the controller runs as a separate process through the real CLI.

## 10. Known external blockers

- **Publishing the workflows needs a token with the `workflow` scope.** A token
  without it is refused with "refusing to allow a Personal Access Token to create
  or update workflow". The controller code and docs push fine; the two files under
  `.github/workflows/` must be pushed by a token that has `workflow`, or by the
  owner's own `git push`.
- No `mlai_sk_` API key and no routine id in this environment, so a live
  code.ml.ai dispatch cannot be demonstrated here. The client is tested against
  the documented contract and against real endpoint behaviour, where the run
  endpoint answers `401` and never reports success.
- Actions secrets, variables and branch protection are not readable with the
  token used to build this branch; the owner must create the table in section 6.
- No documented run-status, cancel, resume or retry endpoint, so `UNKNOWN` is a
  terminal status here by design.
- `pull_request_review` triggers only from the default branch, so the review path
  goes live when these workflows are merged to `main`. Before that, use
  `workflow_dispatch`.

## 11. Live verification record

The controller was run against this repository's real API:

- Registration created `ads-control` at
  `5dd9dcefeeadd16ae148bf60668d65c672cc269e` with block `stage-4f-phase-2`,
  PR #2, head `fee466211d46`, `remediation {max: 2, used: 0}`.
- Re-running the identical registration returned `DUPLICATE_EVENT` and added no
  commit.
- An `invoke` with a superseded `reviewed_sha` was refused as
  `STALE_REVIEW_SHA_REJECTED` before any dispatch.
- A held `ads-lock` made the next run exit `2` with `LOCK_HELD`; releasing it
  removed the ref (`ads-lock` then answers `404`).

