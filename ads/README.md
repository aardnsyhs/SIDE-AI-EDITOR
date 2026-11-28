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
| Pilot policy | `ads/controller/pilot_policy.js` | PRs and blocks the pilot must never process |
| Tests | `tests/ads/` | 115 unit/contract tests plus a process-level end-to-end run |

State is a commit history, so every transition is reviewable (`git log ads-control`).

## 2. Flow

```
GitHub event (pull_request_review with marker, or workflow_dispatch)
        |
        v
[ads controller job]  actions/checkout of the trusted ref (default branch for reviews)
        |
        v
cli.js -> controller.js
  1 authorize repository            (event.repository == ADS_REPOSITORY)
  2 authorize reviewer              (ADS_ALLOWED_REVIEWERS, reviews only)
  3 parse review marker + SHA + verdict + sections
  4 acquire lock                    (atomic create, or fast-forward CAS takeover)
  5 read ledger                     (branch ads-control)
  6 resolve block + pilot exclusion (ads/controller/pilot_policy.js: excluded PRs stop here)
  7 verify live PR: open, base repo, head branch, reviewed SHA == PR head
  8 verify scope: changed files inside authorized_scope (full listing or fail)
  9 transition ledger               (duplicate / stale / rounds gates)
 10 validate routine config + build payload (fail closed; nothing written yet)
 11 write dispatch marker           (PENDING, persisted before the call)
 12 invoke routine                  (POST /api/routines/{id}/run, ads.remediation_request v1)
 13 record evidence + write ledger  (non-forced ref update = compare-and-swap)
 14 release lock                    (CAS claim, then delete; always, even on failure)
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
- **Routine idempotency:** the controller sends `Idempotency-Key` with every
  dispatch. The documented rule is: 1-100 characters of letters, digits and
  `. : _ -`; the same key returns the first run instead of starting a second one,
  and that answer is HTTP `200` with `status: "duplicate"` (a new run answers
  `202`). The controller's key is a sha256 hex digest, so it always fits that
  grammar. The ledger remains the authority for controller-side dedupe: a `PENDING`
  dispatch marker is written **before** the call. If the call is issued and the
  result write then fails, the ledger keeps that marker, and a replay of the same
  review reconciles it to `UNKNOWN` (`DISPATCH_RECONCILE_REQUIRED`) instead of
  dispatching again. The API's `200 duplicate` answer is recorded as its own
  outcome (`DUPLICATE_PRIOR_RUN`, execution status `UNKNOWN`): it proves an earlier
  run holds that key, not that this call started one. Exactly-once delivery is not
  claimed: the marker proves a dispatch was attempted, not that the routine
  received it. Manual reconciliation by the owner is required when the outcome is
  `UNKNOWN` or `DUPLICATE_PRIOR_RUN`.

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

`ADS_ROUTINE_ID` is validated by `validateRoutineConfig()` **before** the
pending-dispatch marker is written and before a remediation round is consumed. A
missing id (`ROUTINE_ID_MISSING`) or a malformed one (`ROUTINE_ID_INVALID`, allowed
characters `A-Za-z0-9._~/:+-`, at most 128, no leading `-`) returns
`ROUTINE_CONFIG_REJECTED` with no ledger write and no dispatch, so the same review
can be replayed once the variable is fixed. A missing API key is reported later as
`CREDENTIAL_MISSING` (status `FAILED`, before any network call); that path does
write the outcome, so fix both before enabling the pilot.

This repository is **public**, so reviews are only trusted from
`ADS_ALLOWED_REVIEWERS`. Without that variable every review is refused.

## 7. Why reviews, not issue comments

A GitHub review is bound to a commit and records the reviewer. An issue comment
is not, so the controller accepts only `pull_request_review` events whose body
starts with `[SIDE-AGENT-REVIEW]`. See `ads/MUSE_REVIEW_CONTRACT.md`.

## 8. Deployment and rollback

Deployment is merging the workflow files to the default branch. The two triggers
behave differently, and the difference is easy to get wrong:

- `pull_request_review` runs the workflow file GitHub finds on the pull request's
  merge ref, so a review starts a run **before** anything is merged. That is how
  Actions run `46118280560` started from PR #3 while `main` still had no workflow
  file at all. The job then checks out the **default branch** for the controller
  code. When that checkout has no controller yet,
  `ads/controller/check_syntax.js` fails the job with
  `CONTROLLER_CHECKOUT_MISSING` and says which directories are missing. So a
  review-triggered run does real work only once `.github/workflows/ads-*.yml` and
  `ads/` are merged; before that it fails closed with a readable message instead of
  running pull request code.
- `workflow_dispatch` only triggers when this file exists on the default branch; a
  copy that lives only on a topic branch cannot be dispatched. A dispatch run uses
  the ref the operator selects, which is a human, trusted choice.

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
node tests/ads/run_tests.js        # 113 unit/contract tests
node ads/controller/check_syntax.js  # what the workflow's syntax gate runs
node tests/ads/e2e_local.js        # process-level end-to-end
npx eslint ads tests/ads           # lint
actionlint .github/workflows/ads-*.yml
python3 -c "import yaml,sys;[yaml.safe_load(open(p)) for p in sys.argv[1:]]" .github/workflows/ads-*.yml
```

The syntax gate is `node ads/controller/check_syntax.js` (run from the repository
root, as the workflow does); it checks `ads/controller/*.js` and `tests/ads/*.js`
without relying on shell glob expansion.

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
- The review path goes live when these workflows are merged to `main`, because the
  controller checks out the default branch. Until then a review-triggered run stops
  at `CONTROLLER_CHECKOUT_MISSING`, and `workflow_dispatch` is unavailable because
  it requires the workflow file on the default branch.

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

## 12. Routine request payload

Every dispatch sends the documented code.ml.ai request body
(`https://code.ml.ai/docs/reference/api/run-routine`, read 2026-11-28):

```json
{ "input": "<JSON string>" }
```

`input` is the run's event data (up to 256 KB), and the string it carries is this
repository's versioned object, `ads.remediation_request` **v1**. Both halves are
built by `ads/controller/routine_payload.js` from data the controller has already
validated. The free-form `ADS_ROUTINE_REQUEST_BODY` override is gone: it was unset,
so the pilot dispatched `{}`. A body that is missing, not shaped like the documented
body, not v1, or larger than 256 KB is refused before the network call, the
`PENDING` marker and any remediation-round use (`ROUTINE_PAYLOAD_REJECTED`,
`PAYLOAD_TOO_LARGE`). The 256 KB count is the UTF-8 size of the whole body, which is
the stricter reading of "up to 256 KB".

The v1 object inside `input`:

| Field | Source |
| --- | --- |
| `schema_version`, `kind` | fixed, `1` and `ads.remediation_request` |
| `generated_at`, `run_id`, `execution_key` | this controller run; the key is also sent as `Idempotency-Key` |
| `work_block.*` | the `ads-control` ledger registration: block id, title, branch, baseline/PRD/AGENTS/head SHAs, `authorized_scope` |
| `pull_request.number`, `pull_request.head_sha` | the live pull request, after the head and scope checks |
| `review.*` | the parsed allowlisted review: reviewed SHA, verdict, review id, timestamp, blocking and non-blocking findings, evidence, summary |
| `remediation.round`, `max_rounds`, `rounds_remaining` | the ledger block's remediation counters |
| `instructions` | fixed: the payload carries no instructions of its own beyond the owner-authorized scope |

Limits: 50 findings per list, 1000 characters per item, truncation flagged in
`review.truncated`. Control characters are stripped. Review text is labelled
`content_trust: "reviewer_reported_data"`: a finding is data the implementer reads,
never a controller instruction, and nothing in the payload's authority fields comes
from review text.

**Verified against the published page:** the body is `{"input":"..."}` with a 256 KB
limit; `202` means a run started; `200` means the same `Idempotency-Key` (or an
identical body) already has a run, and "you get the earlier run".

**Still UNKNOWN, do not assume:** whether the API measures the limit on the body, on
`input`, or both; whether it counts bytes or characters; which fields the `200`
duplicate body contains (the controller therefore reports the earlier run as
`DUPLICATE_PRIOR_RUN` with status `UNKNOWN` and only surfaces a run id if the
response carries one); whether unknown top-level body fields are rejected; and
whether any run-status endpoint exists. A shape change bumps `schema_version`.

## 13. Pilot exclusions

`ads/controller/pilot_policy.js` lists work the pilot must never dispatch. It ships
with one entry: PR #2 (`stage-4f-phase-2`), which is a separate published change and
is already registered on `ads-control`. A match on either the block id or the PR
number excludes the block, so a mistyped block id cannot re-open that PR.

The check runs twice, before any ledger write in both paths:

- `register` refuses an excluded block with `PILOT_EXCLUDED_REJECTED`.
- `review`/`invoke` refuse an excluded block with `PILOT_EXCLUDED_REJECTED` before
  the pull request is verified, the round is consumed or a routine is called.

The existing PR #2 registration stays in the ledger untouched; exclusion is
enforced at the controller, not by deleting history. Do not assume a pull request
that lacks this workflow file is safe: `pull_request_review` runs the workflow from
the pull request's merge ref, so a review on PR #2 would trigger a run once the
workflow is on `main`. That is exactly why the exclusion is here.

Lifting an exclusion is a deliberate edit to that file, reviewed like any other
change.

