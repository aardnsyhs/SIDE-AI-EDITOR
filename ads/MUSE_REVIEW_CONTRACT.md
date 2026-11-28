# Muse review contract

The controller acts only on a **GitHub pull request review** whose body begins
with the marker. An issue comment carrying the same marker is ignored: it is not
bound to a commit, so it cannot prove which code was reviewed.

## 1. Marker

The first non-empty line of the review body must be:

```
[SIDE-AGENT-REVIEW]
```

Leading blank lines are tolerated. Any other text before the marker, including a
greeting or a summary, makes the review invalid (`MARKER_MISSING`).

## 2. Required body

```markdown
[SIDE-AGENT-REVIEW]

Reviewed commit: 0123456789abcdef0123456789abcdef01234567
Verdict: NOT READY

### Blocking findings
- <finding, with file:line and what was observed>

### Non-blocking findings
- <finding>

### Evidence and test results
- <command> -> <result>
```

Rules:

- `Reviewed commit:` must be a full 40-character SHA. Abbreviated SHAs are refused.
  It must equal the current PR head, otherwise the review is refused as stale.
- `Verdict:` must be one of `READY`, `NOT READY`, `BLOCKED`,
  `NEEDS OWNER DECISION`, `PROJECT COMPLETE` (hyphen/underscore spellings also map).
- The three sections are mandatory. Write `- None` when a section is empty.
- The reviewer login must be listed in the `ADS_ALLOWED_REVIEWERS` repository
  variable. This repository is public, so without that allowlist any GitHub user
  could otherwise post a review.

## 3. Verdict semantics

| Verdict | Controller action | Remediation round |
| --- | --- | --- |
| `READY` | record, wait for the owner to merge | not consumed |
| `NOT READY` | dispatch one bounded remediation | consumed (max 2 per block) |
| `BLOCKED` | record, escalate to the owner | not consumed |
| `NEEDS OWNER DECISION` | record, escalate to the owner | not consumed |
| `PROJECT COMPLETE` | record, owner confirms completion | not consumed |

A third `NOT READY` for the same block is refused with `ROUNDS_EXHAUSTED`; it is
never dispatched.

## 4. Delivery limitation (verified)

GitHub Actions cannot wake Muse. The workflow runs when a review event arrives;
Muse must poll GitHub itself and post a review. There is no inbound webhook to
Muse in this design, and none is assumed.

Consequences:

- Muse polling interval is the effective latency of the loop.
- If Muse reposts an identical review, the controller treats it as a duplicate
  and does nothing.
- A review against a stale head is refused, so Muse must re-read the PR head
  before posting.

## 5. What the controller does with a valid review

1. Checks the reviewer allowlist.
2. Checks the PR is open, its base repository is this repository, its head branch
   matches the registered block branch, and the reviewed SHA equals the live head.
3. Checks every changed file is inside the block's `authorized_scope`.
4. Checks the review is not a duplicate and that remediation rounds remain.
5. Dispatches the routine with the documented body `{"input":"<JSON string>"}`
   (the `ads.remediation_request` v1 object, up to 256 KB) and an
   `Idempotency-Key` that is the sha256 of the logical execution key (block id,
   round, reviewed SHA), so a replayed dispatch returns the earlier run instead of
   starting a second one.
6. Records verdict, findings labels, round count and routine evidence in the
   ledger on `ads-control`, then releases the lock.

The controller never merges, never pushes to `main`, never force-pushes, and
never edits `PRD.md`, `AGENTS.md` or frozen specifications.
