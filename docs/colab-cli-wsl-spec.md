# Colab CLI via WSL2 — Implementation Spec for SIDE-AI-EDITOR

Status: DRAFT 2026-12-09. Premise test (Section 1) must pass on Mazino's Windows
machine before any code is written. This spec is the fallback for the hosted MCP
path, which is blocked: `CreateRuntime` fails 100% with `PERMISSION_DENIED`
("The caller does not have permission") because the hosted MCP endpoint requires
a billed Cloud quota project, and Mazino will not attach billing.

## 0. Why the CLI path

- The official `google-colab-cli` talks to Colab as the user (same backend as the
  browser notebook), not through the Cloud API project. Field report
  (blog.maz.tools): the same account that got 403 on the hosted MCP endpoint
  creates T4 runtimes fine via the CLI, with no billed Cloud project.
- Official README (googlecolab/google-colab-cli, verified 2026-12-09):
  "Platform support: the Colab CLI currently supports Linux and macOS only.
  Windows is not supported at this time."
- Mazino's machine has WSL2. Therefore the CLI runs inside WSL2 and the Electron
  app spawns it via `wsl.exe`. That is the whole workaround.

## 1. Premise test (manual, in WSL — must pass first)

Run inside WSL (Ubuntu) on Mazino's Windows machine, signed in as
hoky230726@gmail.com:

```bash
# Install FIRST with uv (README-recommended). Plain `pip install` fails on
# Ubuntu 24.04+ with PEP 668 `externally-managed-environment` — do NOT use
# --break-system-packages.
curl -LsSf https://astral.sh/uv/install.sh | sh
source ~/.bashrc   # or close and reopen the WSL terminal
uv tool install google-colab-cli
colab version  # prints e.g. "Version: 0.8.1" (verified 2026-12-09);
               # this CLI has NO --version flag, use the `version` subcommand
colab -h       # lists commands (verified 0.8.1: new, exec, run, upload,
               # download, install, status, sessions, stop, usage,
               # drivemount, url, skill, logout, ssh, repl, edit, ls, rm,
               # restart-kernel, log, pay, update, readme, help)

# KEYRING FIX (required in WSL, do this BEFORE first login): WSL has no OS
# keyring backend, so the CLI cannot save the OAuth token and asks to sign in
# again on every command. Fix: install keyrings.alt INTO the CLI's uv tool
# env, and point keyring at its plaintext file backend.
uv tool install --force --with keyrings.alt google-colab-cli
mkdir -p ~/.config/python_keyring
printf '[backend]\ndefault-keyring = keyrings.alt.file.PlaintextKeyring\n' \
  > ~/.config/python_keyring/keyringrc.cfg
# Note: the token is then stored as a plaintext file in WSL home. Acceptable
# on a personal machine (same risk level as the CLI's own session file), but
# the app must never copy, log, or upload that file.
# Fallbacks if uv is unavailable: `pipx install google-colab-cli` (then
# `pipx ensurepath`), or a venv: python3 -m venv ~/.venv/colab-cli &&
# ~/.venv/colab-cli/bin/pip install google-colab-cli (binary then lives at
# ~/.venv/colab-cli/bin/colab — record the path, the app needs it).
colab new -s test --gpu T4   # first run triggers browser OAuth login; the
                             # browser opens on Windows, complete it there
colab status -s test         # expect T4, GPU RAM ~15 GB
echo 'print("hello from T4")' | colab exec -s test
colab upload -s test <local-file> /content/test.bin
colab download -s test /content/test.bin <local-out>
colab stop -s test
```

Pass criteria: T4 session allocates, exec returns output, upload/download
round-trip works, stop releases the runtime. If login fails, or `new --gpu T4`
fails, STOP and report the exact error — do not build the integration.
Verified 2026-12-09 ~17:02: `colab new -s test --gpu T4` → `[colab] Session
READY.` — T4 allocation works via the CLI with no billed Cloud project. The
keyring warning above was hit on that same run and is fixed by the keyring
step; it did not block session creation.
PREMISE PASSED 4/4, 2026-12-09 ~17:14: status shows T4/IDLE, exec returns
`hello from T4`, upload + download round-trip verified (`premise-test`
survived the trip), stop terminates the session. Session creation took
4m 51s. Integration build is authorized to proceed from this spec.

## 2. Architecture

- Keep the MCP code (`electron/colab/mcpClient.js`, `runtimeManager.js`,
  `colabRunner.js`, `oauth.js`) intact. Do NOT delete or refactor it.
- Add a second backend behind the same job interface:
  - `electron/colab/cliClient.js` — spawns the CLI through WSL, builds commands,
    parses stdout/stderr/exit codes. No MCP, no OAuth PKCE, no Cloud project.
  - `electron/colab/cliRunner.js` — mirrors `colabRunner.js` stages
    (provision → upload → install deps → execute → poll → download → merge →
    import → cleanup) using `cliClient.js`.
  - `electron/ipc/colabIpc.js` — add a Settings-selectable backend:
    `colab_backend: "mcp" | "cli-wsl"`. Default stays `"mcp"` until the CLI path
    passes the end-to-end acceptance test (Section 7). The existing
    "Analisis di Colab" button uses the selected backend.
- The merge/import stage is UNCHANGED: reuse `worker/merge_colab_candidates.py`
  and `worker/import_colab_transcript.py` exactly as `colabRunner.js` calls
  them (no `--force`; same precedence guard). Only the remote-execution half
  changes.

## 3. WSL spawning and path translation

- Spawn via `wsl.exe` (same `child_process.spawn` pattern as `runPythonWorker`
  in `colabRunner.js`). All CLI invocations go through WSL; never call a
  Windows `colab.exe` (it does not exist / is unsupported).
- Path translation (unit-test this): Windows `C:\Users\...\file.mp4` becomes
  `/mnt/c/Users/.../file.mp4` inside WSL. Drive letters lowercase, backslashes
  to slashes. Job dirs, slice paths, pipeline script path, and download targets
  all pass through this translation.
- CLI state lives in WSL home: `~/.config/colab-cli/sessions.json`
  (session names + tokens). The app must never assume Windows paths for CLI
  state.
- Detect WSL availability at startup of a CLI job: run `wsl.exe --status`
  (or `wsl.exe -l -v`) and fail with a clear message if WSL is missing.
  Detect CLI availability: `wsl.exe colab version` (no --version flag exists); if missing, show the
  install command from Section 1 instead of failing cryptically.

## 4. Auth

- The CLI manages its own OAuth (browser login on first use, token stored in
  WSL). The app's existing OAuth (PKCE loopback, `oauth.js`, safeStorage) is
  NOT reused for the CLI backend and must not be mixed with it.
- Token persistence in WSL requires the keyring fix from Section 1
  (keyrings.alt + keyringrc.cfg); without it the CLI asks to sign in again on
  every command. The app assumes the user has run that one-time fix in WSL;
  it must never read, copy, or log the token file itself.
- The app must detect "CLI not logged in" (CLI prints a login URL / exits
  non-zero with an auth error) and surface a guided action: open the login URL
  (or instruct the user to run `colab new` once in a WSL terminal) and retry.
  Never paste or store the user's CLI token in the app; the CLI owns it.
- Account must be hoky230726@gmail.com — the account holding the Colab T4
  quota / Drive notebook. If `colab usage` shows a different account, stop and
  tell the user to run `colab logout` + login again in WSL.

## 5. Job flow (CLI backend)

Session name: `side-<jobId>` (sanitize: lowercase alphanumerics + `-` only;
jobIds contain `_`, replace with `-`).

1. `colab new -s side-<jobId> --gpu T4` — provision. Fail closed on
   non-zero exit. Map "no capacity / quota" output to FAILED_PRECONDITION,
   rate-limit output to RESOURCE_EXHAUSTED (same taxonomy as `mcpClient.js`
   `classifyColabError`). PROVISIONING TAKES ~5 MINUTES (verified 2026-12-09:
   `colab new -s test --gpu T4` took 4m 51s before printing Session READY).
   The spawn timeout for `new` must be at least 10 minutes; do NOT treat a
   slow `new` as hung.
2. `colab upload -s side-<jobId> <slice.mp4> /content/<slice.mp4>`.
   Syntax verified against the official 0.8.1 PyPI docs:
   `colab upload [-s NAME] LOCAL REMOTE`, `colab download [-s NAME] REMOTE LOCAL`.
   NOTE: `colab exec -f file.py` reads the script LOCALLY and transmits its
   content to the VM — the pipeline script does NOT need uploading, only the
   slice video does.
   Chunked upload (added 2026-12-09 after a live 400 on a 317 MB file):
   `colab upload` sends the whole file base64-encoded in one JSON body
   (~423 MB for 317 MB), and the Contents API is unreliable above ~100 MB
   (effective limit ~384 MiB). Files over 24 MiB are split locally with a
   read stream into 24 MiB parts (`<name>.partNN`), uploaded one by one
   (300s per part), then reassembled on the runtime by a Python snippet
   that verifies the reassembled byte count and deletes the parts. Files
   at most 24 MiB take the single-upload path unchanged. Local temp parts
   are removed on success and on failure.
   Duration guard (same round, fail closed): the VOD_TOO_LONG check rejects
   when the duration is unknown and ffprobe cannot determine it, instead of
   letting an unbounded file reach upload. Both runners share
   `resolveSliceDurationSec` in `colabRunner.js`.
   Frame fallback (added 2026-12-10 after a live 0/5-frame failure on a 317 MB
   AV1 VOD): OpenCV's bundled ffmpeg uses the native av1 decoder, which fails
   on seek ("Missing Sequence Header"), so `worker/colab_pipeline.py` (and
   notebook cell 4, kept in sync) tries OpenCV first, then fills any missing
   timestamps with the ffmpeg CLI (`-ss` after `-i`, one PNG per frame), which
   decodes AV1 via dav1d. The fail-closed assert (exactly 5 frames) stays.
   Session-loss classification (added 2026-12-10 after a live failure where
   `progress.json` downloaded fine for ~20 polls, then failed 3x): the poll
   loop now tracks whether any poll succeeded. On repeated download failure
   after a success it runs a one-shot liveness probe (`colab exec` printing
   a sentinel); if the probe reports the session gone, the job fails as
   `RUNTIME_CRASH` ("runtime likely reclaimed, retry") instead of a generic
   download error. If the session is alive, the original download error is
   kept. Remount restore: the review UI asks `colab:get-active-job` (CLI +
   MCP runners) so a running Colab job shows Pause/Cancel instead of a fresh
   "Analisis di Colab", and seeds the progress bar from
   `colab_progress.json` via `colab:get-last-progress`. Duplicate start is
   rejected (`ALREADY_RUNNING`) in the UI and in both runners.
   State probe (replaces the sentinel probe above, 2026-12-10, after the
   live 4eccf3c re-test failed the same way at ~17.5 min): the old probe
   only asked whether some runtime answered exec, so a runtime that was
   replaced or restarted with `/content` wiped still looked alive while
   `progress.json` was gone. The launch now writes the runtime boot id to
   `/content/output/.runtime_id` and prints it (`RUNTIME_ID=<boot_id>`);
   the runner records it as `launchRuntimeId`. After 3 consecutive download
   failures following a successful poll, one state-probe exec prints a
   single JSON line with `progress_exists`, the `/content/output` listing,
   `pipeline_alive` (`pgrep -f colab_pipeline[.]py`, bracketed so the probe
   does not match its own process), and `runtime_id`. Classification:
   probe exec fails with `RUNTIME_CRASH` (dead session) -> `RUNTIME_CRASH`;
   probe succeeds but `progress.json` is gone -> `RUNTIME_CRASH` (the file
   existed, and the pipeline writes it atomically, so it cannot vanish on a
   healthy runtime; the marker says whether the runtime was replaced or
   the output was lost in place); probe succeeds with the file present and
   the pipeline alive -> resume polling (download-layer problem, strike
   counter reset, still bounded by `maxPolls`); file present but pipeline
   dead -> resume as well, because the heartbeat tracker owns
   pipeline-death detection (`PIPELINE_TIMEOUT`) and failing here would
   misclassify a transient download blip as a pipeline death; probe
   inconclusive (timeout, unexpected error, unparseable output) -> keep the
   original download error. Every probe invocation is logged as
   `colab_cli_probe_result` with its findings and conclusion, so the next
   failure is diagnosable from the main log alone. If the launch captures
   no `RUNTIME_ID` (marker write failed), a `colab_cli_runtime_id_missing`
   warning is logged and the probe falls back to marker-existence checks
   only, failing closed on a missing marker. The MCP runner was checked
   for the same blind spot and left unchanged: its `probeMcpPipelineState`
   already gates every resume on `hasOutputs`, so a replaced runtime (no
   outputs on a fresh `/content`) is never treated as healthy.
3. Install deps: `colab install -s side-<jobId> -r <requirements>` if a
   requirements file exists for the worker, else `colab install -s
   side-<jobId> transformers==4.57.1 accelerate==1.10.0 bitsandbytes==0.48.0
   qwen-vl-utils==0.0.11 opencv-python-headless==4.10.0.84`. (`install` uses
   uv, falls back to pip; accepts `-r FILE` or package names — verified in
   the 0.8.1 docs.) Reuse the exact pins from the notebook cell 2.
4. Execute `worker/colab_pipeline.py` on the runtime. OPEN QUESTIONS the
   builder must resolve by running `colab exec --help` / `colab run --help`
   on the machine (do not guess):
   - Does `colab exec -f file.py` forward CLI args to the script? If not,
     pass the pipeline arguments (video path, job id, output dir,
     NOTEBOOK_COMMIT) via env vars (`--env KEY=VALUE`) or a small generated
     driver script uploaded alongside. (Known: `colab run SCRIPT [ARGS...]`
     DOES forward args — verified in the 0.8.1 docs — but `run` provisions a
     fresh VM and releases it, so it does not fit the upload + poll flow.)
   - What is the `exec` timeout behavior (`--timeout SEC`)? The pipeline run
     takes 10+ minutes (model download + Whisper + Qwen). If `exec` cannot
     stay attached that long, run the pipeline detached in background
     (nohup / `%%bash` background) and poll instead of holding the call.
   - The pipeline writes `progress.json` and `.done`. Poll by downloading
     `progress.json` every ~30s (`colab download`) and parsing it, same
     progress stages/percents as the MCP path. Stop polling on `.done`
     present or on a terminal error in `progress.json`.
   - `colab exec` reads the file locally and transmits its content — confirm
     the working directory on the VM is `/content` (README says so) and use
     absolute `/content/...` paths everywhere.
5. Download outputs: `candidates.json`, `whisper.json`, `qwen_raw.json`,
   `.done` (and `progress.json`) from `/content/...` into
   `<jobDir>/colab_jobs/<slice>/` (same layout the merge step expects).
6. Merge + import: call the two Python workers exactly as `colabRunner.js`
   does. No `--force`.
7. Cleanup: `colab stop -s side-<jobId>` on success, failure, cancel, and app
   quit (best-effort, bounded, same pattern as the MCP idle cleanup).
   Never leave a T4 session running after the job ends.

## 6. UI and errors

- Settings → Colab section: add backend selector (MCP / CLI via WSL) + CLI
  status line (`colab version` output or "not installed / not logged in")
  + the same Sign Out / connection status affordances, scoped to the CLI
  backend (sign-out = `colab logout` in WSL, with confirmation).
- Progress streaming reuses the existing stages/percents; add a stage note
  naming the backend ("CLI (WSL)") so logs make clear which path ran.
- Error mapping: reuse the `classifyColabError` taxonomy. New case:
  CLI-not-installed / WSL-missing / not-logged-in must surface as a guided
  action (install/login command), not as a generic COLAB_MCP_ERROR.
- Cancel wiring: cancelling stops the CLI exec (kill the spawned `wsl.exe`
  child) and runs `colab stop`.

## 7. Tests and acceptance

- Unit tests (run in Linux VM, no Windows needed): WSL path translation
  (drive letters, spaces, backslashes), CLI command building per job stage,
  stdout/stderr/exit-code parsing, error classification mapping. Mock `spawn`.
- Do NOT claim Windows verification from Linux. Windows checks are manual, on
  Mazino's machine, by Antigravity:
  1. Premise test (Section 1) passes.
  2. End-to-end on a FRESH slice ≤600s (NOT the already-imported 180s slice
     job `job_vod_1796792427526_7gfbx0_mxfntsao` — the importer refuses
     re-import without `--force`): candidate appears in Highlight Review as
     PENDING with subtitle cards and a Qwen-drafted `hook_text`.
  3. Cancel mid-run stops the session; retry after a failed run works;
     `colab sessions` shows no leftover `side-*` session after success,
     failure, and quit.
  4. The MCP backend still works unchanged (regression: existing tests pass,
     `colabIpc` backend switch does not alter the MCP flow).
- Known unknowns to record in the implementation report (do not silently
  decide): `exec` arg-forwarding, `exec` timeout limit, upload size limits
  for slices, exact CLI version pinned/tested (record `colab version` output;
  verified 0.8.1 on 2026-12-09). Note two commands the builder should
  evaluate but the spec does not require: `colab run` (fresh VM + run script
  + release — one-shot, no upload/poll step, so it does NOT fit the
  slice-upload + progress-poll flow) and `colab drivemount` (mount Drive on
  the VM — a possible alternative to uploading slices, untested).

## 8. Risks

- The CLI is officially Linux/macOS-only; the WSL route is a workaround, not
  a supported configuration. A future CLI release may break WSL usage or
  change commands — pin the tested version and record it.
- Two Colab backends to maintain (MCP + CLI). If the CLI path proves stable,
  a later decision can deprecate the MCP backend; do not deprecate it in this
  change.
- OAuth tokens live in WSL, outside the app's safeStorage. The app never
  reads, copies, or logs them.
- `colab exec` long-run behavior is unverified; if it cannot hold a 10+ min
  run, the background-execution + polling design (Section 5 step 4) is
  mandatory, not optional.

## 9. Fix round notes (2026-12-10, Electron side)

Contract with the pipeline: `progress.json` carries `heartbeat_at`
(ISO-8601 UTC), refreshed at least every 60s even during quiet Qwen
inference. The Electron runners only arm the staleness check after the
first heartbeat is observed; old progress files without `heartbeat_at`
keep the old behavior and never trip.

- M3: both runners fail with `PIPELINE_TIMEOUT` when downloads/polls
  keep succeeding but no heartbeat update and no percent/stage/message
  change is observed for over 300s. A `.done` marker wins over
  staleness. The clock uses local observation time, never the remote
  timestamp, so clock skew cannot trip it.
- M4: the MCP pipeline launch is attempted once. On a deadline or
  rate-limit error the runner probes session state first (read-only
  probe of `/content/output`) and relaunches only when the probe proves
  nothing is running; when the probe proves the pipeline is running it
  proceeds to polling. Idempotent reads (polls, probes) still retry.
- m6: a timed-out or cancelled WSL call also kills the `colab` process
  inside WSL with targeted `pkill -f <session-name>` (never
  `wsl --terminate`), then verifies via the `colab sessions` listing.
  Cleanup failure never masks the original timeout/cancel error. Live
  WSL behavior is unverified in the Linux VM.
- m16: on `RUNTIME_CRASH` mid-poll or mid-download, the MCP runner
  probes the session; when the runtime is alive and holds outputs it
  resumes polling / re-downloads only, with at most 2 poll resumes.
  Any doubt restarts the whole pipeline from scratch.
- m7: the `KERNEL` error pattern now matches only specific kernel
  failure phrasing (died/crashed/restarted, no kernel, connection lost,
  failed, disconnected, dead kernel). New mappings: `HTTP_403`,
  `HTTP_500`, `HTTP_502`, `HTTP_503`, `DISK_FULL` (ENOSPC / no space
  left), `CONNECTION_RESET` (ECONNRESET / socket hang up),
  `PERMISSION_DENIED` (EACCES / permission denied), each with a
  distinct hint.
- m8: quit now waits up to 30s for Colab session stops (the old 4s
  budget raced quit), then logs and quits anyway so a hung cleanup
  never blocks exit. See `electron/quitCleanup.js`.
- m9: chunked upload splits by the explicit byte offsets in
  `planUploadChunks` (fs reads at exact `[start, end)`), not stream
  chunk boundaries. 24 MiB chunks, part naming, reassembly
  verification, and best-effort part deletion are unchanged.
- m20: both logout flows are blocked in the main process while any
  Colab job is active (checked on both runners, not renderer state),
  with a message telling the user to wait or cancel first.
- Stale RUNNING: `listAnalysisJobs` reconciles at read time. A
  `RUNNING` checkpoint with no live runner job reads as `UNKNOWN`
  with a recovery notice; it is never silently `FAILED` or
  `COMPLETED`, and the checkpoint file is not rewritten by the read.
  Liveness comes from the local worker registry and both Colab
  runners, wired in `main.js` as `ctx.isAnalysisJobLive`.

## 10. Phase 1 durability contract (2026-12-10)

Durability contract for the CLI backend (Phase 1 only; Phase 2
reconciler/session record and Phase 3 Drive API are out of scope).

- Checkpoint manifest: `<jobDir>/colab_checkpoints.json`, written
  atomically (temp + replace). One entry per stage artifact with
  stage, artifact (runtime path), local_path, bytes, sha256,
  downloaded_at (ISO-8601 UTC), runtime_id (provenance only), and
  verified (bool). A stage counts as DONE for resume purposes when
  its entry exists and verified is true.
- Checkpointed: `whisper.json`, `qwen_raw.json`, `candidates.json`,
  `.done`, final `progress.json`. Not checkpointed: extracted frames,
  `temp_16k.wav`, model weights. The poll loop downloads each stage
  artifact on the first poll that observes the stage advance
  (`analyzing` -> `whisper.json`, `validating` -> `qwen_raw.json`,
  `done` -> `candidates.json` + `.done` + final `progress.json`) and
  verifies it immediately (JSON parse + expected keys + byte
  count/SHA-256 + `.done` contents: `job_id` match, candidates count
  a finite number >= 0). A checkpoint-download failure never fails
  the job; the next poll retries, and the final download is a
  verification/repair pass that skips verified local copies.
- Resume: `--resume-from-stage` (`transcribe` / `analyze` /
  `validate`) in `worker/colab_pipeline.py` (mirrored minimally in
  the notebook). `analyze` restores a validated `whisper.json` and
  skips Whisper, re-extracts frames, and re-runs Qwen. `validate`
  restores `whisper.json` + `qwen_raw.json` and rebuilds candidates
  with no model load. Any restored artifact that fails validation
  falls back to the earlier stage. The hook is drafted in the analyze
  stage and stored as `hook_text` in `qwen_raw.json` (with
  `frame_times_sec` and `duration_sec`), so validate resume needs no
  model. `whisper.json` and `qwen_raw.json` carry no `job_id`; their
  identity binding is the manifest, and `job_id` matching applies
  only to `candidates.json` and `.done`.
- Retry budget: only `RUNTIME_CRASH` triggers an automatic resume,
  at most 2 resumes per job, each on a fresh session
  (`side-<jobId>-r<N>`) with the video re-uploaded, deps
  re-installed, and verified artifacts restored. Before every
  provision, a `colab sessions` listing check fails closed on a
  session-name collision. Cancel stops the loop.
- Upload: each chunk part retries up to 3 times (1s between
  attempts); a reassembly verification failure retries the full
  chunked upload once.
- Efficiency (2026-12-11, area G): chunk parts upload with bounded
  concurrency (runner opts in at 3, cap 4, `uploadConcurrency: 1`
  reverts to sequential; the client default stays sequential). Each
  worker materializes only its own part file, so temp disk is bounded
  by concurrency x 24 MiB instead of a full second copy. A part that
  exhausts its attempts, or a cancel, stops new part claims and new
  retries; in-flight attempts settle and reassembly never runs on a
  partial upload. Upload overlaps the pinned-deps install (independent
  channels; error precedence cancel, then whichever side failed first).
  An install failure aborts the overlapped upload promptly (abort flag
  stops new chunk claims, retries, and reassembly; tracked upload
  children are killed and in-WSL session processes pkilled without a
  verification wait) instead of waiting for a large upload to finish
  on a session that is about to be stopped. Partial remote parts are
  harmless: resume provisions a fresh session and re-uploads, and the
  checkpoint manifest is untouched by part uploads.
  Preflight reads (WSL status, CLI version, collision listing) run
  concurrently with sequential error precedence; the collision check
  runs before the attempt try block so a collision never stops the
  other session. After the final download verifies every output, the
  session is released before the local merge/import instead of being
  held idle; a failed release is retried by the finally block, and
  concurrent stop requests share one `colab stop` call. Every stage
  logs `colab_cli_stage_timing` (jobId, sessionName, attempt, stage,
  monotonic durationMs, outcome; overlapped stages flagged), and the
  chunked upload logs `colab_cli_upload_chunked_timing` with attempts
  and throughput, so the next live run yields a measured per-stage
  breakdown. The pipeline prefetches each model snapshot separately
  from `from_pretrained`, so progress.json carries `model_timings`
  (Whisper/Qwen download seconds, load seconds, downloaded cache-delta
  bytes, snapshot bytes, status; null when unmeasurable) and the poll
  stage timing line repeats the validated values as
  `whisperDownloadMs`, `whisperLoadMs`, `whisperDownloadedBytes`,
  `whisperSnapshotBytes`, `qwenDownloadMs`, `qwenLoadMs`,
  `qwenDownloadedBytes`, and `qwenSnapshotBytes`. Poll interval stays
  30s until that breakdown exists.
  Warm runtime reuse across jobs is NOT implemented: it needs an
  explicit idle-TTL lifecycle, /content and token wipe between jobs,
  install-state verification, and reclaim/quota handling that the
  current per-job session ownership does not provide. Same-job
  re-attach and resume-restore remain the safe reuse paths.
- Probe: when the state probe is inconclusive, a WSL liveness check
  reports `WSL_MISSING` with install guidance instead of a Colab
  error when WSL itself is dead. The classifier maps the live
  session-lost wording ("appears to be lost") to `RUNTIME_CRASH`
  before the 401 rule can claim it as `TOKEN_EXPIRED`.
- Peak memory: the pipeline records `peak_host_rss_mb`,
  `peak_gpu_allocated_mb`, and `peak_gpu_reserved_mb` in
  `progress.json` before each model load, so the next failure can
  distinguish GPU OOM from host-RAM OOM.
- Window of vulnerability: the runner learns a stage completed only
  on the next poll (at most 30s later) plus the download time. A
  runtime death inside that window loses the stage, which is then
  re-run, not the whole job.

## 11. Phase 2 durability contract (2026-12-11)

Reconciler + session record (Phase 2). No push, no snapshot; the
work is stacked unpushed with Phase 1 for a combined push at the
end (decision 2026-12-11 12:20 WIB).

- Session record: `<jobDir>/colab_session.json`, written atomically
  (temp + replace), best-effort (a write failure is logged, never
  fails a running job). Fields: `runtime_id`, `session_name`,
  `runtime_name`, `attempt`, `backend` (`cli-wsl` or `mcp`),
  `provisioned_at`, `last_seen_at`, `last_stage`,
  `last_heartbeat_at`, `checkpoint_manifest`,
  `analysis_owner`. Written at provision/session creation, updated
  on launch (runtime id) and on every successful poll
  (`last_seen_at`, `last_stage`, `last_heartbeat_at`). Parsing is
  fail-closed: a missing or corrupt record is UNKNOWN, never a
  favorable state, and a corrupt record is discarded on update,
  never merged.
- Runtime identity on both backends: the MCP launch writes the same
  `/content/output/.runtime_id` marker as the CLI launch and prints
  `RUNTIME_ID`, so both backends produce the same runtime identity.
  The MCP runner also persists its server-assigned
  `runtime_name`/`session_name` in the session record at launch
  (before Phase 2 they were memory-only, so old MCP jobs cannot be
  re-attached).
- Reconciler (`electron/colab/reconciler.js`, pure read, never
  writes, never probes): derives health/state from durable sources
  in this order: (1) live runner registry, (2) checkpoint manifest
  plus `checkpoint.json` plus local stage artifacts, (3) session
  record, (4) a live state probe ONLY on explicit user action
  (Retry / Re-attach) or on app startup for jobs that were RUNNING.
  Never a background probe loop. Health enum: HEALTHY, DEGRADED,
  RESTARTED, DEAD, ORPHANED, UNKNOWN.
- Derived states: RUNNING with a live runner (HEALTHY); RUNNING
  detached-live with a fresh heartbeat (re-attach offered, confirmed
  only when a probe proves the session alive AND the runtime id
  matches the session record; fail-closed on mismatch (RESTARTED),
  dead session (DEAD), inconclusive probe, or unverifiable id);
  UNKNOWN/ORPHANED with a stale heartbeat (recovery notice plus last
  verified stage from the manifest; an orphan can still be probed
  for re-attach); UNKNOWN with no session record (recovery notice
  plus last verified stage); RUNNING with valid outputs on disk
  (`candidate_highlights.json` and `review_state.json` both parse
  to expected shapes) but no terminal checkpoint (derives COMPLETED
  with a provenance note that the status was derived, not
  checkpointed); FAILED with a manifest (Retry resumes from the last
  verified stage); FAILED without a manifest (Retry restarts from
  scratch and says so); COMPLETED stays COMPLETED even if outputs
  are later missing (surfaces `hasCandidateResults: false`, never
  downgrades); a terminal job never offers re-attach. Local statuses
  the reconciler does not own (PAUSED, PARTIAL, COMPLETED_EMPTY)
  pass through unchanged. Startup reconciliation surfaces results,
  never silently applies FAILED/COMPLETED.
- Backend default (D-1): MCP checkpoints carry no `backend` field;
  an absent `backend` plus `source: "colab"` means `mcp`.
- AnalysisOwner lock (`electron/colab/analysisOwner.js`): one
  `analysis_owner` per vodId (`local` or `colab:<jobId>`), recorded
  in the checkpoint and in the session record, checked by both
  Colab runners AND the local worker start path
  (`vod:start-analysis`) before start. A second analysis for the
  same VOD while one is live is rejected with `ALREADY_RUNNING`
  regardless of backend. A stale RUNNING checkpoint (job not live)
  never blocks. This closes the local-versus-Colab concurrency gap.
- Re-attach: single attempt, no auto-resume. The runner resumes
  polling the same session (no re-provision, no re-upload, no
  re-install, no relaunch). A `RUNTIME_CRASH` during re-attach
  fails FAILED; Retry resumes from the manifest stage.
- Orphaned runtimes: ask-first, always. Stopping an orphaned
  runtime requires explicit user confirmation (`confirm: true`);
  without it the IPC handler returns `needsConfirmation: true` and
  stops nothing. An orphan is never stopped silently and never left
  running silently without being surfaced.
- Power-resume: `main.js` listens for `powerMonitor` `resume` and
  calls `resetHeartbeatBaselines()` on both runners, resetting all
  active heartbeat trackers so a sleep gap over 300 s does not
  false-positive `PIPELINE_TIMEOUT`. The reset forgives exactly one
  gap; staleness still trips afterwards.
- Free-space preflight: `checkFreeSpace`/`assertFreeSpace` in
  `colabRunner.js` (shared by both runners) before upload (VOD size
  plus 256 MiB headroom) and before final download (CLI: manifest
  byte sum; MCP: 64 MiB estimate, since the MCP path has no
  manifest). A full disk fails with `DISK_FULL` naming the path and
  the free-space figure. When `statfsSync` is unavailable the check
  passes unchecked (`checked: false`) rather than blocking jobs.
- IPC: `colab:get-active-job` and `listAnalysisJobs` return the
  reconciled state instead of the registry alone.
  `colab:reconcile-job` (pure read), `colab:reattach-job` (probe
  then resume), `colab:stop-orphaned-runtime` (ask-first),
  `colab:get-startup-reconciliation` (lazy run). All four channels
  are also in `preload.js`, `src/types/electron-api.d.ts`, and
  `src/app/utils/electronClient.js`. The UI shows the reconciled
  state in `HighlightReviewWorkspace.jsx` with a Re-attach button
  for detached live jobs and a confirm-first Stop runtime button
  for orphans.
- Assumption revisions against the design (Phase 1 changed the
  worktree after the design was written): A8 is FALSE for CLI after
  Phase 1 (the CLI manifest already verifies `.done` contents:
  `job_id` match, candidates count finite >= 0; the MCP path is
  still existence-only), so the reconciler uses manifest-verified
  entries, never bare `.done` existence. A9 is FALSE for CLI after
  Phase 1 (resume-from-artifacts exists: `deriveResumeStage`,
  restore, `--resume-from-stage`, resume loop); the MCP path still
  has no reattach/resume-from-artifacts (only in-attempt poll
  resume). A1-A7 and A10 hold as written.
- Live gates F6/F9 on real Windows/Colab are DEFERRED until the
  combined push exists; only automated VM-level versions are in
  scope for Phase 2.

## 12. Phase 3 durability contract (2026-12-11)

Drive API off-machine copy (Phase 3). No push, no snapshot; the
work is stacked unpushed with Phases 1-2 for a combined push at
the end (decision 2026-12-11 12:20 WIB). Setup steps for Mazino:
`docs/drive-backup-setup.md`. Drive backup is OFF by default until
he enables it in Settings and re-consents; Phase 1 local
durability works without any Drive setup.

- Upload side is the PIPELINE (runtime-side), not the runner. Only
  a runtime-side upload closes the up-to-30 s poll window (design
  Section 2.2): the pipeline uploads each artifact the moment it
  is written. A runner-side upload after local download would add
  nothing for reclaim durability, because the local copy already
  exists by then.
- Auth: a SHORT-LIVED access token is provisioned to the runtime
  at launch (`electron/colab/driveProvision.js`, shared by both
  runners). The refresh token NEVER leaves the local machine (it
  stays in safeStorage). The provisioned token is 1 h,
  `drive.file`-scoped, never logged anywhere, and dies with the
  ephemeral runtime. If it expires mid-run, Drive backup degrades
  non-fatally (logged) while Phase 1 local durability continues.
- Scope: `https://www.googleapis.com/auth/drive.file` (least
  privilege: only files the app creates). One consent requests
  both scopes (Colab + `drive.file`); `getAuthStatus` reports
  `driveScopeGranted`, fail-closed for pre-Phase-3 tokens until
  the user re-signs in.
- Upload (`worker/drive_backup.py`, stdlib urllib only): resumable
  upload per stage artifact, 1 MiB chunks, 308 resume via status
  query, verification after each upload (200/201 plus file id
  plus a confirming `files.get`: id + size + md5Checksum when
  reported). Retry (spec R-1, per the upload guide; live
  resolution deferred): 5xx and network errors retry on the SAME
  session URI with exponential backoff (max 3 attempts, status
  re-queried first); 4xx including 403 abandons the session URI
  and restarts with a NEW session URI (max 2 restarts); 401
  returns an auth error immediately. All failures return a
  structured `{ok: false, error, code}` dict and never raise into
  the pipeline. Bounded 60 s timeout per HTTP call.
- Pipeline args: `--drive-backup`, `--drive-token-file` (default
  `/content/.drive_access_token`), `--drive-folder-id` (default
  None, `DRIVE_FOLDER_ID` env fallback). After each artifact write
  (`whisper.json`, `qwen_raw.json`, `candidates.json`, `.done`,
  final `progress.json`) the pipeline backs it up and records the
  result in a `drive_backup` map in `progress.json` (`{artifact:
  {file_id, verified, uploaded_at} | {error, code}}`). The
  heartbeat refresh preserves the map. Drive backup failure is
  always non-fatal.
- Token provisioning: fresh token per attempt (including resume
  attempts); re-attach skips provisioning. CLI transmits
  `worker/drive_backup.py` via base64 in the launch snippet and
  chmod 600 the token file there; MCP uploads `drive_backup.py`
  alongside `colab_pipeline.py` and the token file the same way.
  Both runners pass `--drive-backup` / `--drive-token-file` /
  `--drive-folder-id` only when provisioning succeeded.
- Manifest: entries gain optional `drive_file_id` and
  `drive_verified`. The CLI poll loop merges
  `prog.drive_backup[fileName]` into the entry when recording;
  a re-record keeps a previously recorded Drive copy when the new
  recording carries none. Old entries without these fields mean
  "no Drive copy".
- Restore from Drive (CLI only): when a needed local copy is
  missing or fails sha256 and the manifest entry has a verified
  `drive_file_id`, the CLI downloads it via `driveApi`, verifies
  sha256, then uploads it to the runtime through the existing
  restore path. `colab_cli_drive_restore` lines are logged. The
  MCP path has no manifest and no restore; its poll loop only logs
  observed `prog.drive_backup` file ids
  (`colab_mcp_drive_backup`). That gap is recorded, not silent.
- Session record: optional `drive_backup_enabled` (bool) and
  `drive_folder_id` (string or null), written at provision from
  the job's Drive settings.
- Settings + IPC: `colab:get-drive-status` (enabled, folderId,
  driveScopeGranted, authenticated),
  `colab:set-drive-backup-enabled` (validated `{enabled:
  boolean}`), `colab:setup-drive-folder` (creates/reuses the
  folder `SIDE AI Editor Colab backups` via `driveApi`, stores
  the id, returns status). All three are in `preload.js`,
  `src/types/electron-api.d.ts`, and
  `src/app/utils/electronClient.js`. Settings shows a Drive backup
  section under the Colab section: toggle, status line (scope
  granted vs needs re-sign-in), folder name/id, "Set up Drive
  folder" button, and a note that backup is off by default and
  jobs work without it.
- What the app stores where: the refresh token stays in
  safeStorage-encrypted `colab-auth.enc` (with the recorded
  consent scopes and the Drive backup settings); only a 1 h
  access token ever goes to the runtime, at
  `/content/.drive_access_token` (chmod 600), and it dies with
  the runtime.
- Notebook: Cell 1 gains only a short comment that Drive API
  backup is an in-app feature and the manual path already persists
  outputs to the mounted Drive (best-effort). The uploader is NOT
  duplicated into the notebook; the manual path's durability story
  is the mount copy plus Phase 1 resume.
- Gates: automated tests only (new
  `tests/test_colab_durability_phase3.py` plus new Electron tests
  in `tests/electron/run_tests.js`). Live proof is still owed: a
  real Drive-backed job end to end, and the live 403 behavior
  (spec R-1) is UNKNOWN until a live run exercises it. The 750
  GB/day cap wording for a personal Google One account is UNKNOWN
  (design R-3) and irrelevant at this workload.

## 13. Resume-restore resilience (2026-12-11)

Live jobs `mxipmwg0` (restore upload HTTP 500 killed the resume)
and `mxipg1bh` (unnamed 120s `DEADLINE_EXCEEDED`) set this
contract:

- Restore ordering: on a resume attempt the runner creates
  `/content/output` on the fresh runtime with one ensure-dir exec
  before the first restore upload. Ensure-dir failure is a
  redacted warning, never fatal by itself.
- Restore failure never kills the job. The effective resume
  stage downgrades by dependency (analyze needs `whisper.json`;
  validate needs `whisper.json` and `qwen_raw.json`), covering
  upload failure, missing or corrupt local copy, and failed
  Drive repair. Launch uses the effective stage; transcribe
  omits `--resume-from-stage`. Logs:
  `colab_cli_restore_failed`, `colab_cli_restore_skipped`,
  `colab_cli_restore_ensure_dir_failed`,
  `colab_cli_restore_effective_stage`. The session record carries
  `requested_resume_stage` and `effective_resume_stage`.
- Transient retry: plain upload and download retry HTTP 5xx,
  408, 429, connection reset, DNS failure, and timeout up to 3
  total attempts (1s/2s backoff). Permanent errors never retry.
  Callers with their own loop (chunk parts, final download, poll,
  checkpoint download) cap the plain call at 1 attempt so totals
  stay bounded; chunk parts retry transient or unknown failures, while known permanent errors fail the part at once.
  Status reads (`wsl --status`, `sessions`, `usage`) retry once;
  `version` and install retry up to 3 total attempts, install
  except on a true 600s timeout. Reassemble, ensure-dir, and
  probe execs opt in (probe except on timeout). `new`, launch
  exec, arbitrary exec, `stop`, and `logout` never auto-retry.
  MCP read tools (`list_*`, `get_runtime`), poll/probe reads, and
  Contents downloads retry transient failures up to 3 total
  attempts; Contents chunk uploads retry DNS only, because a DNS
  failure proves the request never reached the runtime and a
  resend cannot duplicate a chunk append.
- DNS classification (live job `mxiz7gmc`): name-resolution
  failures (`NameResolutionError`, `gaierror`, `getaddrinfo`,
  `EAI_AGAIN`, `ENOTFOUND`, "Name or service not known",
  "Temporary failure in name resolution", "Failed to resolve
  host", and Node fetch cause chains) classify as
  `DNS_RESOLUTION_FAILED` before the generic timeout/HTTP rules,
  because the traceback also contains `TimeoutSauce` and
  `ConnectTimeoutError` wording. Dependency/module resolution
  errors do not match. DNS is transient even where timeouts do
  not retry, so install retries it. A version-check DNS failure
  reports installed as unknown (null), never as not installed.
- Plain job errors: checkpoint `error_message` and the renderer
  error/message are one plain sentence naming the cause and the
  next action (for example "DNS gagal di WSL, periksa koneksi
  atau jalankan ulang."). The full redacted stderr/traceback
  stays in `err.detail` and reaches `log.error` only. The
  renderer fallback hint is empty except for the CLI sign-in
  link, so the UI never appends a duplicated second sentence.
  Legacy checkpoint messages that carry a raw traceback are
  sanitized to the plain sentence at read time (reconciler and
  job listing); short already-plain messages are preserved.
- Timeout errors name the command (subcommand, session, remote
  path or operation label) and carry `commandName`, `operation`,
  `sessionName`, `timeoutMs`. No stdin, env values, or local
  paths. Budgets: status and version 15s, sessions, usage, and
  logout 20s, stop 30s, probe exec 30s, poll download 45s,
  ensure-dir exec 60s, reassemble exec 120s, checkpoint and
  final downloads 120s, plain upload and Drive token upload
  300s, chunk parts 300s each, install 600s, launch exec 600s,
  new session 660s.
- Redaction: every Colab error message and detail strips URL
  query strings and fragments, Bearer values, and token or
  secret key-value forms (`electron/colab/redact.js`, applied in
  the error constructors and at direct logging sites). The
  sign-in URL lives only on `err.loginUrl` for the UI action and
  never enters message or detail.
- MCP backend: no restore uploads and launch creates
  `/content/output` first, so no ensure-dir step applies.
