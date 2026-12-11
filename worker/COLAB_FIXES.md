# Colab fixes — Untitled0.ipynb (source_slice_15s.mp4)

> **SUPERSEDED — 2026-11-27:** perbaikan di file ini sudah masuk ke notebook v2
> (`workspace/your_files/SIDE-AI-EDITOR-Colab-v2.ipynb`, sudah diverifikasi +
> di-patch — lihat `V2_VERIFICATION.md`). File ini disimpan sebagai arsip saja;
> pakai v2 untuk run berikutnya.

Dibuat 2026-11-27 dari notebook yang di-upload Mazino + `candidate_models.py`
di `aardnsyhs/SIDE-AI-EDITOR` (main). Main agent sudah mendiagnosis masalahnya;
file ini berisi perbaikan yang bisa langsung ditempel, bukan diagnosis ulang.

## 1. Decode bug — cell 5 dan 6 (paling penting)

Cell 3 dan 5 sama-sama error:
```
TypeError: slice indices must be integers or None
generated_ids[:, inputs.input_ids.shape:]
```
`inputs.input_ids.shape` itu tuple `(1, seq_len)`, bukan int.

Cell 4 sudah benar (`shape[1]`). Cell 6 workaround-nya salah:
```python
panjang_input = len(inputs.input_ids)   # = 1, itu batch size, bukan panjang sequence
```
Akibatnya `batch_decode` mengembalikan seluruh prompt + jawaban sebagai
list Python — itulah output `['system\nYou are a helpful assistant.\nuser\n...']`
yang di-paste. `json.loads()` downstream pasti gagal.

**Ganti decode di semua cell Qwen dengan ini:**
```python
new_tokens = generated_ids[0, inputs.input_ids.shape[1]:]
output_text = vlm_processor.batch_decode(
    new_tokens.unsqueeze(0), skip_special_tokens=True
)[0]
print(output_text)
```
`[0]` penting: `batch_decode` mengembalikan list, ambil elemen pertamanya
(string), jangan simpan list-nya.

## 2. Prompt anchoring — kenapa skor 0.0 tapi layak_render true

Cell 5 menulis contoh nilai secara harfiah di dalam prompt:
```json
"skor": {"lucu": 0.0, "seru": 0.0, "romantis": 0.0}, "layak_render": true
```
Model meniru contoh itu. Jangan taruh nilai contoh — taruh placeholder
dan aturan eksplisit. Skala juga tidak konsisten: cell 3 minta 0.0–10.0,
cell 5 tidak menyebut skala sama sekali.

**Prompt pengganti cell 5 (pakai ini, bukan yang lama):**
```python
prompt = f"""Kamu adalah editor TikTok/Shorts (@side.ox) spesialis GTA V Roleplay (FiveM) Indonesia.
Analisis 5 frame ini beserta transkrip dialog: "{transkrip_penuh}"

Balas HANYA dalam JSON valid dengan persis 5 key berikut, tanpa contoh nilai:
{{
  "kategori_utama": "lucu | seru | romantis | netral",
  "skor": {{"lucu": <float 0-10>, "seru": <float 0-10>, "romantis": <float 0-10>}},
  "layak_render": <true/false>,
  "ringkasan_visual_hud": "1-2 kalimat: lokasi, aksi karakter, dan info HUD/chat PENTING yang terbaca verbatim (angka uang, nama, isi chat). Tulis 'tidak terbaca' kalau tidak ada.",
  "transkrip_bersih": "Transkrip dengan ejaan/kapitalisasi diperbaiki, JANGAN ubah kata-katanya"
}}
Aturan: layak_render = true HANYA JIKA kategori_utama != "netral" DAN skor tertinggi >= 6.0.
Kalau semua skor di bawah 6.0, layak_render harus false."""
```

Tambahan: set system role yang proper, jangan biarkan default
`"You are a helpful assistant"`:
```python
messages = [
    {"role": "system", "content": "Kamu adalah editor TikTok/Shorts (@side.ox) spesialis GTA V Roleplay FiveM Indonesia. Jawab hanya dengan JSON valid."},
    {"role": "user", "content": [{"type": "image", "image": img} for img in frames] + [{"type": "text", "text": prompt}]},
]
```

## 3. HUD hilang + transkrip "dibersihkan" tidak bisa dipercaya

- `ringkasan_visual_hud` hasil final tidak berisi angka uang, nama, isi chat,
  atau kill feed — hanya "HUD menunjukkan informasi seperti uang dan nama
  karakter". Penyebab: frame di-resize ke 640x360, teks HUD kecil tidak terbaca.
- Cell 4 malah menghalusinasi nama HUD (Grimm 3x, semua peran "freelance").

Untuk iterasi berikutnya, kirim juga crop ROI HUD resolusi penuh bersama
full frame, dan minta ekstrak verbatim, bukan ringkasan. Sampai itu ada,
Qwen **bukan** pengganti WinRT OCR — perlakukan klaim HUD-nya sebagai
untrusted. Whisper + timestamp-nya yang jadi source of truth subtitle;
Qwen hanya boleh koreksi proper noun dari allowlist: Bastian, Bonar, Batavia.

## 4. Reproducibility — cell 1

`!pip install -q -U transformers accelerate bitsandbytes qwen-vl-utils opencv-python-headless`
tanpa pin versi + tanpa `HF_TOKEN` (notebook sudah menampilkan warning
unauthenticated HF Hub). Di Colab, capture versi yang terinstal sekarang:
```python
!pip freeze | grep -iE "transformers|accelerate|bitsandbytes|qwen|opencv|torch"
```
lalu pin versi itu di `requirements-colab.txt`. Jangan `-U` tanpa pin lagi.

## 5. Yang sudah benar — jangan diubah

- Cell 2 Whisper: ekstrak audio 16kHz mono, `whisper-large-v3-turbo` fp16,
  `language: indonesian`, `return_timestamps=True`, lalu `del` model +
  `empty_cache()` sebelum load Qwen. Pola sekuensial ini tepat untuk T4 15 GB.
- Transkrip 7 chunk 0–15 dtk koheren dan cocok dengan dialog di video.

## Hasil setelah mapper (sudah dijalankan di sini)

`qwen_to_candidate.py` (stdlib only) di folder ini mem-parsing output cell 6
yang berantakan itu, lalu memetakannya ke kontrak lokal
(`CandidateHighlight` / `HighlightProposalLedger`). Output-nya
`candidates_source_slice_15s.json`, sudah tervalidasi:

- scenario `CHARACTER_INTERACTION`, window 0–15 dtk, core 10–14 dtk
  (chunk Whisper "mungkin mau culik bonar"), 7 `speech_segments` dari Whisper
- ranking_score 0.0, confidence 0.0, status `REJECTED`,
  `recomputed_layak_render: false`
- Verdict: **jangan render slice 15 dtk ini** — dialog setup di dermaga,
  belum ada aksi/tawa/klimaks. Yang tervalidasi adalah pipelinenya, bukan klipnya.

Jalankan ulang: `python3 qwen_to_candidate.py` (di Colab, ganti
`QWEN_RAW_CELL6` dengan output cell yang baru, atau import fungsinya).

## 6. Fix round 2026-12-10: pipeline heartbeat (M3) and snapshot provenance (m17)

### M3: heartbeat di progress.json

Masalah: kalau proses pipeline Colab mati tanpa menulis stage `error`,
poller desktop jalan sampai batas 60 menit. Threshold
unchanged-`updated_at` yang naif SALAH karena Qwen diam ~9 menit selama
inference.

Perbaikan (`worker/colab_pipeline.py`):
- `write_progress` selalu menulis `heartbeat_at` (ISO-8601 UTC, contoh
  `2026-12-10T11:00:00Z`) bersama `updated_at`, tetap atomic (temp +
  `os.replace`).
- `ProgressHeartbeat`: thread daemon yang menulis ulang `heartbeat_at`
  setiap 30 detik selama stage berjalan, termasuk selama inference Qwen.
  Daemon (tidak pernah menahan process exit), gagal tulis hanya di-log,
  tidak pernah menjatuhkan pipeline. `run_pipeline` dibungkus
  `_with_heartbeat` sehingga thread berhenti bersih saat selesai maupun
  error; `main()` menulis progress `error` sesudah thread berhenti.
- `refresh()` mentoleransi progress.json yang hilang, rusak, atau model
  lama tanpa `heartbeat_at` (tidak crash, field lama dipertahankan).

Catatan jujur: cell 4 notebook TIDAK di-mirror untuk heartbeat. Cell 4
hanya berisi helper ekstraksi frame (duplikat `frame_outputs` /
`extract_frame_ffmpeg` / `fill_missing_frames` dari `colab_pipeline.py`,
sudah dicek tetap sinkron: ukuran 960x540, crop HUD 40%, perintah ffmpeg
sama, assert fail-closed `len(frames) == N_FRAMES` sama). Notebook manual
tidak pernah menulis progress.json dan tidak ada poller yang membacanya,
jadi tidak ada heartbeat yang bisa di-mirror di sana. Heartbeat hanya
berlaku untuk path CLI/MCP yang menjalankan `colab_pipeline.py`.
Perilaku live di Colab UNKNOWN sampai Mazino re-test di Windows.

### m17: provenance snapshot commit

Masalah: `NOTEBOOK_COMMIT` mencatat HEAD lokal, bukan SHA snapshot yang
di-push.

Perbaikan:
- Pipeline menerima `--snapshot-commit` dan/atau env `SNAPSHOT_COMMIT`
  (`worker/colab_pipeline.py`: `resolve_snapshot_commit`,
  `resolve_commit_provenance`).
- `candidates.json` provenance mencatat `worker_commit` (tetap wajib,
  divalidasi importer), `notebook_commit` (nilai yang sama, nama
  eksplisit), `snapshot_commit` (SHA snapshot, atau `null`), dan
  `commit_provenance` (`"snapshot"` hanya bila SHA snapshot ada, kalau
  tidak `"local-head"`). Nilai yang sama juga ditulis di progress `done`.
- Notebook cell 1 mendefinisikan `SNAPSHOT_COMMIT = ""` (dengan komentar:
  isi dengan SHA sesudah push); cell 7 mencatat ketiga field di
  provenance. `worker/import_colab_transcript.py` meneruskan ketiga field
  secara eksplisit; ledger lama tanpa field snapshot mendapat
  `snapshot_commit: null` dan label `local-head`.

Batasan yang harus dibaca apa adanya: SHA snapshot hanya bisa dipercaya
bila operator benar-benar menyimpan ulang notebook dari salinan repo yang
sudah di-push lalu mengisi `SNAPSHOT_COMMIT` dengan SHA itu. Kalau tidak,
provenance tetap `local-head` saja. Di path CLI, `electron/colab/`
saat ini hanya meneruskan `--notebook-commit` dari `git rev-parse HEAD`
lokal (lihat `resolveNotebookCommit` di `colabRunner.js`); sampai sisi
Electron meneruskan `--snapshot-commit`, run CLI juga tercatat
`local-head`. Itu di luar scope file worker; jangan klaim provenance
snapshot untuk run yang tidak menyertakan SHA-nya.

## Phase 1 durability: per-stage checkpoints + resume (2026-12-10)

Checkpointed durably (local, poll-driven): `whisper.json`,
`qwen_raw.json`, `candidates.json`, `.done`, final `progress.json`.
Not checkpointed: extracted frames, `temp_16k.wav`, model weights.

- Pipeline (`worker/colab_pipeline.py`): new `--resume-from-stage`
  (`transcribe` / `analyze` / `validate`). `analyze` restores a
  validated `whisper.json` and skips Whisper, re-extracts frames, and
  re-runs Qwen. `validate` restores `whisper.json` + `qwen_raw.json`
  and rebuilds candidates with no model load. Any restored artifact
  that is missing or fails validation falls back to the earlier stage
  (fail closed, never forward on unverified input). Peak host RSS and
  GPU memory are recorded in `progress.json` before each model load
  (`peak_host_rss_mb`, `peak_gpu_allocated_mb`, `peak_gpu_reserved_mb`).
- Runner (`electron/colab/cliRunner.js`): downloads each stage
  artifact on the first poll that observes the stage advance, verifies
  it (JSON parse + expected keys + `.done` contents), and records it in
  `<jobDir>/colab_checkpoints.json` (atomic temp + replace; fields:
  stage, artifact, local_path, bytes, sha256, downloaded_at ISO-8601
  UTC, runtime_id, verified). A `RUNTIME_CRASH` resumes the job (max 2
  resumes) on a fresh session (`side-<jobId>-r<N>`) with the video
  re-uploaded, deps re-installed, verified artifacts restored to
  `/content/output/`, and `--resume-from-stage` from the manifest. The
  final download is a verification/repair pass: verified local copies
  are never re-downloaded. A pre-provision `colab sessions` listing
  check fails closed on a session-name collision. When the state probe
  is inconclusive, a WSL liveness check reports `WSL_MISSING` with
  guidance instead of a Colab error when WSL itself is dead.
- Upload (`electron/colab/cliClient.js`): each chunk part retries up
  to 3 times (1s between attempts); a reassembly verification failure
  retries the full chunked upload once. Classifier fix: the live
  wording "[colab] Session '...' appears to be lost (404/401).
  Cleaning up." now maps to `RUNTIME_CRASH` (job mxhl0p9k, 2026-12-10);
  the old session branch required "not found" / "does not exist" /
  "no active session", so the wording fell through to the 401 rule and
  misclassified as `TOKEN_EXPIRED`.
- Notebook (`worker/SIDE-AI-EDITOR-Colab-v2.ipynb`): minimal mirror
  (cell 1 `RESUME_FROM_STAGE`, cell 3 Whisper restore, cell 4 frame
  restore/skip, cell 5 Qwen load skip, cell 6 generate-or-restore,
  cell 7 stored-hook-first). Pins unchanged.

Spec clarifications (decided during implementation, not silently
assumed):

- Artifact identity: `whisper.json` and `qwen_raw.json` carry no
  `job_id`, so their identity binding is the runner manifest (sha256 +
  runtime_id + the fact the file lives in this job's jobDir). `job_id`
  matching applies only where the artifact carries `job_id`
  (`candidates.json`, `.done`). The pipeline validates restored
  artifacts by JSON parse + required keys + non-empty content
  (segments non-empty with at least one timed segment; parsed keys
  exactly the asserted set, plus optional `limitations`).
- Hook on validate resume: the hook is drafted in the analyze stage
  immediately after Qwen parse succeeds and stored as an additive
  top-level `hook_text` field in `qwen_raw.json`. The validate stage
  uses the stored hook when present and drafts normally only when no
  hook is available. A `qwen_raw.json` without a stored hook falls back
  to the analyze stage, because the hook cannot be drafted without the
  loaded model. Full-run behavior is unchanged (same hook, same
  candidate).
- Validate-resume metadata: `frame_times_sec` and `duration_sec` are
  stored in `qwen_raw.json` at write time. When absent (old artifacts),
  duration is re-derived from the video via cv2 and frame times are
  evenly spaced targets; if that fails, the run falls back to analyze.
- `runtime_id` in the manifest records provenance only; it does not
  need to equal the new runtime id on resume.
- Frames are re-extracted on analyze resume; the video is re-uploaded
  on every resume attempt, so no frame checkpoint is needed.

Verification fixes (coordinator, 2026-12-10, before snapshot):

- Peak memory unit: `peak_memory_fields` used a magnitude heuristic
  (ru_maxrss above 10M read as bytes). On Linux ru_maxrss is KiB, so
  the 2026-12-07 peak of 11.6 GiB (~12,165,120 KiB) was reported as
  ~12 MB instead of ~11,880 MB. The unit now comes from the platform
  (macOS bytes, otherwise KiB). Regression tests pin both cases.
- Notebook fallback chain: cell 5 gated the Qwen load on the config
  (`RESUME_FROM_STAGE == "validate"`) while cell 6 gated the generate
  on the restore outcome. A missing/invalid qwen_raw.json made cell 4
  fall back to frame extraction while cell 5 still skipped the load,
  so cell 6 crashed with NameError (vlm_model undefined). Cell 4 now
  does the full qwen_raw.json validation and sets `_qwen_restored` /
  `_restored_qwen_raw`; cell 5 loads Qwen unless the restore
  succeeded; cell 6 reuses the cell-4 restore. Regression tests pin
  the gate dynamically (load happens when restore failed, skipped
  when it succeeded).

## Phase 2 record (reconciler + session record, 2026-12-11, unpushed)

No push, no snapshot; stacked unpushed with Phase 1 for a combined
push at the end (decision 2026-12-11 12:20 WIB).

- New: `electron/colab/sessionRecord.js` (atomic temp+replace
  read/write of `<jobDir>/colab_session.json`, fail-closed parsing),
  `electron/colab/reconciler.js` (pure-read state derivation,
  `confirmReattach` with probe-confirmed runtime id match),
  `electron/colab/analysisOwner.js` (per-VOD owner lock).
- Both runners write/update the session record on launch, every
  successful poll, and probe findings. The MCP launch writes the
  `/content/output/.runtime_id` marker (same as CLI) and persists
  its server-assigned runtime/session names in the record.
- The reconciler never offers re-attach for a terminal job
  (COMPLETED, CANCELED, FAILED, or a pass-through local status);
  the offer exists only for RUNNING detached-live and orphaned
  jobs. Found by the existing get-active-job test after Phase 2
  landed: a COMPLETED job with a fresh session record was offering
  re-attach; fixed in `reconciler.js` (terminal, pass-through,
  derived-COMPLETED, and missing-checkpoint branches clear the
  offer) and pinned by the same test. Coordinator follow-up: the
  live RUNNING branch had the same leak (a live job reported
  reattachOffer true, and the UI shows the Re-attach button on that
  flag; the runner-side reattach guard would have refused it with
  ALREADY_RUNNING, so no double-start was possible, only a wasted
  probe and a confusing error). Fixed the same way in the live
  branch and pinned by the live-runner test; the Electron suite has
  NOT been re-run after this fix (runtime execution-risk flag, see
  the Phase 2 coordinator report), so the fix is read-verified only.
- `analysis_owner` is checked by both Colab runners and by
  `vod:start-analysis` before start; a second live analysis for
  the same VOD rejects with `ALREADY_RUNNING` regardless of
  backend. A stale RUNNING checkpoint never blocks.
- Stopping an orphaned runtime is ask-first: the IPC handler
  returns `needsConfirmation: true` unless `confirm: true` is
  passed.
- `powerMonitor` `resume` resets all active heartbeat tracker
  baselines on both runners (F9 automated: one sleep gap forgiven,
  staleness still trips afterwards). Free-space preflight before
  upload and final download reports `DISK_FULL` with path and
  free-space figure.
- Assumption revisions: design A8 is FALSE for CLI after Phase 1
  (manifest already verifies `.done` contents); A9 is FALSE for
  CLI after Phase 1 (resume-from-artifacts exists). The MCP path
  is still existence-only for `.done` and has no
  reattach/resume-from-artifacts.
- Tests: 17 new Electron tests in `tests/electron/run_tests.js`
  (session record round-trip/corrupt, every derived state in spec
  Section 6, cross-backend duplicate rejection, DISK_FULL
  preflight, F9 heartbeat reset, F6 quit cleanup, IPC handlers,
  listAnalysisJobs derivation, MCP launch marker + record, CLI
  record + re-attach end-to-end). Suite: 168 passed / 2 failed
  (the 2 failures are the known Linux-env baseline: missing
  `.venv-intelligence` Python, missing
  `tests/fixtures/test_clip.mp4`).
- Live gates F6/F9 on real Windows/Colab are DEFERRED until the
  combined push exists.

## Phase 3 record (Drive API off-machine copy, 2026-12-11, unpushed)

No push, no snapshot; stacked unpushed with Phases 1-2 for a combined
push at the end (decision 2026-12-11 12:20 WIB). OQ-1 is answered by
the coordinator decision, not by the design doc alone: a short-lived
access token is provisioned to the runtime at launch, the refresh
token never leaves the local machine (safeStorage), and the Drive
scope is `https://www.googleapis.com/auth/drive.file` (least
privilege, only files the app creates).

- Auth (`electron/colab/oauth.js`): `buildAuthUrl` requests both
  scopes (Colab + `drive.file`) in one consent. The scopes requested
  at consent time are recorded in the token store at exchange
  (from the pending auth session) and survive refresh. `getAuthStatus`
  reports `driveScopeGranted` (false for a legacy store with no
  scopes field, fail closed). `getDriveAccessToken()` behaves like
  `getValidAccessToken` but throws `DRIVE_SCOPE_MISSING` when the
  stored token lacks Drive scope; a pre-Phase-3 token keeps working
  for MCP/Colab and simply reports Drive as not granted until the
  user re-signs in. `getDriveSettings()` / `saveDriveSettings()`
  store `driveBackupEnabled` (bool, off by default) and
  `driveFolderId` (string or null) in the same encrypted store.
- Runtime uploader (`worker/drive_backup.py`, stdlib urllib only):
  resumable upload, 1 MiB chunks (multiple of 256 KiB), 308 resume
  via status query, final 200/201 plus a confirming `files.get`
  (id + size + md5Checksum when reported). Retry per spec R-1:
  5xx/network retry on the SAME session URI with exponential
  backoff (max 3 attempts, status re-queried first); 4xx including
  403 abandons the session URI and restarts with a NEW session URI
  (max 2 restarts); 401 returns an auth error immediately. All
  failures return `{ok: false, error, code}` and never raise into
  the pipeline. Bounded 60 s timeout per HTTP call.
- Pipeline (`worker/colab_pipeline.py`): new args `--drive-backup`,
  `--drive-token-file` (default `/content/.drive_access_token`),
  `--drive-folder-id` (default None, `DRIVE_FOLDER_ID` env
  fallback). `drive_backup` is lazy-imported inside the helper, so a
  missing module degrades to "backup unavailable" (logged once),
  never a crash. After each artifact write (`whisper.json`,
  `qwen_raw.json`, `candidates.json`, `.done`, final
  `progress.json`) a `maybe_backup_drive()` helper uploads it and
  records the result in a `drive_backup` map that rides in
  `progress.json` (merged without dropping other fields, so the
  heartbeat refresh preserves it). Drive backup failure is always
  non-fatal. No changes to `PINNED_PACKAGES`.
- Token provisioning (`electron/colab/driveProvision.js`, shared by
  both runners): writes the fresh access token to a local temp file
  in the job dir, uploads it to `/content/.drive_access_token`,
  deletes the local temp file in a `finally`, returns
  `{provisioned: bool, error?}`. The token value never appears in
  any log line. A fresh token is provisioned per attempt (including
  resume attempts); re-attach skips provisioning.
- CLI (`electron/colab/cliRunner.js`): transmits
  `worker/drive_backup.py` to `/content/drive_backup.py` via base64
  in the launch snippet (same pattern as `colab_pipeline.py`);
  chmod 600 the token file in the snippet; passes
  `--drive-backup` / `--drive-token-file` / `--drive-folder-id`
  only when provisioned. The poll loop merges
  `prog.drive_backup[fileName]` into manifest entries
  (`drive_file_id`, `drive_verified`) when recording. Restore from
  Drive in the CLI resume-restore block: when a needed local copy
  is missing or fails sha256 and the manifest entry has a verified
  `drive_file_id`, the file is downloaded via `driveApi`, sha256
  verified, then uploaded to the runtime through the existing
  restore path; `colab_cli_drive_restore` lines are logged.
- MCP (`electron/colab/colabRunner.js`): uploads `drive_backup.py`
  alongside `colab_pipeline.py`, uploads the token file the same
  way, same args. The MCP poll loop logs observed
  `prog.drive_backup` file ids (`colab_mcp_drive_backup`,
  best-effort). MCP has no manifest and no restore; Drive restore
  stays CLI-only (recorded gap, not a silent omission).
- Manifest + session record: entries gain optional `drive_file_id`
  and `drive_verified`; `recordVerifiedArtifact` accepts optional
  Drive info and keeps a previously recorded Drive copy when a
  re-record carries none. Session records gain optional
  `drive_backup_enabled` (bool) and `drive_folder_id`
  (string or null), written at provision from the job's Drive
  settings. Old entries without these fields mean "no Drive copy".
- Local Drive client (`electron/colab/driveApi.js`, global fetch,
  no new deps): `createDriveFolder` (list-then-create by name),
  `downloadDriveFile` (alt=media, atomic write),
  `getDriveFileMeta`. Structured errors (`DRIVE_AUTH` on 401,
  `DRIVE_NOT_FOUND` on 404); never logs tokens; fetch injectable
  for tests.
- Settings + IPC + preload + types: `colab:get-drive-status`,
  `colab:set-drive-backup-enabled` (validated `{enabled:
  boolean}`), `colab:setup-drive-folder` (creates/reuses the
  folder, stores the id, returns status) in `colabIpc.js`;
  the three methods in `preload.js`,
  `src/types/electron-api.d.ts` (`ColabDriveStatus`), and
  `src/app/utils/electronClient.js`. `Settings.jsx` gains a Drive
  backup section under the Colab section: toggle, status line
  (scope granted vs needs re-sign-in), folder name/id, "Set up
  Drive folder" button, and a note that backup is off by default
  and jobs work without it.
- Docs: `docs/colab-cli-wsl-spec.md` gains a Phase 3 section;
  `docs/drive-backup-setup.md` is the exact GCP setup guide for
  Mazino (no credentials in the doc). The notebook
  (`worker/SIDE-AI-EDITOR-Colab-v2.ipynb`) gains only a short
  Cell 1 comment: Drive API backup is an in-app feature, and the
  manual path already persists outputs to the mounted Drive
  (best-effort). The uploader is NOT duplicated into the notebook.
- Tests: new `tests/test_colab_durability_phase3.py` (resumable
  upload happy path, 308 resume, 5xx backoff retry same session,
  4xx new-session restart, 401 auth error, verify mismatch, token
  file missing/empty, disabled no-op, backup never raises, pipeline
  integration: `drive_backup` map reaches `progress.json`) and new
  Electron tests in `tests/electron/run_tests.js` (manifest
  drive-field round-trip, poll merging of `prog.drive_backup`,
  token provisioning with the token value absent from every log
  line, restore-from-Drive fallback, OAuth scope tracking, session
  record new-field validation, IPC validators, plus negative
  paths).
- Live resolution deferred: spec R-1 (403 retry-vs-restart) is
  implemented per the upload guide, not proven live; the 403 live
  behavior, the 750 GB/day cap wording for a personal account, and
  the end-to-end Drive backup on a real job are UNKNOWN until a
  live run. Drive backup is off by default until Mazino enables it
  in Settings and re-consents; Phase 1 local durability works
  without any Drive setup.

## Live fix 2026-12-11: checkpoint download ENOENT on fresh jobs

- Found live on job `job_vod_1796806951424_013psy_mxiokgvy`
  (snapshot `6b6a717`): every poll-time checkpoint download failed
  with local ENOENT on
  `colab_jobs/<jobId>/output/whisper.json`. Root cause:
  `downloadAndRecordCheckpoint` in `electron/colab/cliRunner.js`
  downloaded into `sliceOutputDir` without creating it. Only the
  final-download pass and the progress.json copy branch called
  `mkdirSync(sliceOutputDir)`. The real colab CLI does not create
  the destination directory, so on a fresh job all per-stage
  checkpoint downloads failed until the final repair pass,
  defeating Phase 1 incremental durability: a mid-Qwen reclaim
  would leave no local `whisper.json` and resume would restart
  from transcribe.
- Fix: `downloadAndRecordCheckpoint` creates `sliceOutputDir`
  (`mkdirSync(..., { recursive: true })`) before the download,
  inside the existing try so a mkdir failure is a logged
  checkpoint failure, never a job failure. One place, covering
  every caller.
- Same-class audit: both runners and the colab modules were
  checked for downloads or writes whose parent directory is
  assumed to exist. No other instance: the MCP runner mkdirs
  `sliceOutputDir` before its final downloads and has no
  per-stage checkpoint downloads; `sessionRecord.js`,
  `driveProvision.js`, `driveApi.js` (Drive restore), the IPC
  settings write, and the chunked-upload part split all create
  their directories; progress and pipeline.log downloads target
  `jobDir`, which exists.
- Why tests missed it: the Phase 1 manifest test mock created
  the destination directory itself (`mkdirSync(path.dirname(dest))`)
  before writing, which the real CLI never does. New regression
  test uses a real temp filesystem, a mock that writes without
  mkdir (real CLI behavior), and asserts zero checkpoint
  download failures plus exactly one download per artifact
  (checkpoint landed during polling, final pass had nothing to
  repair). Verified failing without the fix with the exact live
  ENOENT pattern, passing with it.

## Live fix 2026-12-11: resume restore HTTP 500, unnamed timeout, token in error

- Found live on job `mxipmwg0`: `whisper.json` checkpointed, the
  runtime was reclaimed during Qwen, the probe correctly reported
  `runtime_crash`, the resume attempt skipped transcribing, and the
  restore upload to `/content/output/whisper.json` failed with HTTP
  500 and killed the job. Root cause: `/content/output` does not
  exist on a fresh runtime at restore time. Only the launch exec
  created it, after restore. There was also no retry on the plain
  upload, and a restore failure was fatal instead of downgrading
  the resume stage. The HTTP 500 text embedded the Contents API
  URL with its query string, so the runtime proxy token reached
  the error surface. Earlier job `mxipg1bh` died
  `DEADLINE_EXCEEDED` after a 120s WSL timeout with no command
  named and no retry. Which command that was is UNKNOWN: the 120s
  budgets in the code are the reassemble exec, checkpoint
  download, final download default, and the generic exec default.
  The timeout error now names the command so the next one is
  diagnosable from the log alone.
- Fix, CLI runner: before the first restore upload of an attempt,
  one ensure-dir exec creates `/content/output`
  (`colab exec ensure-output-dir`, transient retry). Its failure
  is a redacted warning only; the uploads and the downgrade
  decide the outcome. Each restore upload failure is caught,
  logged (`colab_cli_restore_failed`), and downgrades the
  effective resume stage by dependency: analyze without whisper
  becomes transcribe; validate without qwen becomes analyze;
  validate without whisper becomes transcribe even if qwen
  restored. Missing, corrupt, or Drive-unrepairable local copies
  downgrade the same way (the old `continue` left the stage
  unchanged and could launch a stage without its input). Launch
  args use the effective stage, transcribe omits
  `--resume-from-stage`, and
  `colab_cli_restore_effective_stage` plus the session record
  (`requested_resume_stage`, `effective_resume_stage`) record the
  truth. The resume-attempt log now says `plannedSkippedStages`.
- Fix, CLI client: plain `upload` and `download` retry transient
  failures (HTTP 5xx, 408, 429, connection reset, timeout) up to
  3 total attempts with 1s/2s backoff. Permanent failures (auth,
  login, session lost, disk full, permission, other 4xx, quota)
  never retry. Callers that own a retry loop cap the plain call
  at 1 attempt so attempts never multiply: chunk parts stay at 3
  total, final download stays at 3 per file, poll and checkpoint
  downloads keep their cadence. The Drive token provision upload
  and the chunked small-file path get the plain-upload retry.
  Safe reads (`wsl --status`, `colab version`, `sessions`,
  `usage`) retry once. Install retries once on transient
  transport or server errors, not on its 600s timeout.
  Reassemble and ensure-dir execs opt in to transient retry
  because both are deterministic overwrites. `newSession`, the
  launch exec, the state probe, `stop`, and `logout` do not
  retry: provisioning or launching twice is worse than failing
  with a named command, and quit cleanup already retries stop.
  Cancellation is checked before every retry.
- Fix, timeout naming: every WSL timeout error names the command
  (`colab upload session=... remote=/content/output/whisper.json`,
  `colab exec launch-pipeline session=...`, `wsl --status`, and
  so on) and carries `commandName`, `operation`, `sessionName`,
  and `timeoutMs` fields. Stdin code, env values, and local paths
  never enter the description.
- Fix, redaction: `electron/colab/redact.js` strips URL query
  strings and fragments, Bearer values, and token or secret
  key-value forms. `ColabMcpError` and `ColabAuthError` apply it
  to every message, so `classifyCliError` and
  `classifyColabError` output is safe by construction, and direct
  `err.message` logging sites in the colab modules call it too
  (Drive provision and restore, checkpoint download, probe, job
  failure checkpoint, log, and UI event in both runners). Host
  and path stay for diagnosis. The Google sign-in URL stays on
  `err.loginUrl` for the UI sign-in action only; the error
  message no longer embeds it and no log prints it.
- MCP ordering audit: the MCP runner has no restore uploads into
  `/content/output` (its uploads go to `/content/` root) and its
  launch code creates the directory before the pipeline starts,
  so no ensure-dir step is needed there. Its job-failure surface
  got the same redaction.
- Tests: new Electron tests drive the restore upload through the
  real CLI client with a fake `wsl.exe` spawn failing like the
  live CLI (HTTP 500, Contents URL, dummy token query): retry
  then success with ensure-dir ordered before the first restore
  upload, persistent failure downgrading analyze to transcribe,
  validate dependency downgrades both ways, corrupt local copy
  and failed ensure-dir fallbacks, redaction units plus the job
  failure surface, and client retry bounds (chunk parts stay at
  3 attempts, 403 never retries, sessions timeout retries,
  timeout naming without stdin or env secrets). Live proof on a
  real reclaim-and-resume is still owed.

## Candidate generation, taxonomy, honesty, efficiency (2026-12-11)

Job `mxir1tlx` completed with one 411.3s full-span `OTHER` candidate.
Root cause: the worker built exactly one slice-level candidate with
window `0..duration`, Qwen categories were only
lucu/seru/romantis/netral, low scores were forced to netral/OTHER, and
several evidence fields were placeholders.

- Slicing: long inputs are sliced inside one session into 180s slices
  with 30s overlap (`--slice-sec`, `--slice-overlap-sec`). Whisper runs
  once over the whole input; Qwen loads once and scores each slice from
  5 frames + HUD crops (`--n-frames`, default 5) plus that slice's
  timestamped transcript only. Qwen localizes the moment
  (`momen_mulai_detik`/`momen_selesai_detik`, absolute seconds);
  invalid/absent bounds fall back to densest-speech refinement. Cores
  and windows are bounded to 15-90s (whole input only when shorter),
  trim equals core, margins are actual. Overlapping cores (overlap at
  least half the shorter core) dedupe to the higher ranking score.
- Taxonomy: lucu->COMEDIC_MOMENT, grup->GROUP_INTERACTION,
  romantis->CHARACTER_INTERACTION, konfrontasi->CONFRONTATION,
  aksi->COMBAT_ACTION, kejar_kejaran->VEHICLE_PURSUIT,
  polisi->POLICE_ENCOUNTER, netral->OTHER. Legacy `seru` checkpoints
  still restore as CONFRONTATION. kategori_utama is the observed type
  and is preserved at low score; layak_render is the separate machine
  rule (max skor >= 6 and kategori != netral). HUD events only override
  generic categories (netral/seru/konfrontasi).
- Honesty: no invented crop offset, acoustic events, calibrated
  confidence, audio/visual coverage, motion or clipping values; those
  fields are absent (downstream defaults tolerate absence) and
  confidence is null. score_breakdown carries only the Qwen label and
  measured speech values; evidence_quality carries measured speech
  coverage/counts, sampled frame count and observed HUD lines.
- Durability: qwen_raw.json schema v2 adds `slices[]`, `complete`,
  slice config and timings; top-level raw/parsed/hook_text/
  frame_times_sec mirror the first slice for older verifiers. It is
  written after every slice with complete=false (local only; Drive
  backup waits for the final complete file), so an interrupted analyze
  reuses finished slices whose bounds match the plan and only re-runs
  missing slices. Validate resume requires complete; partial downgrades
  to analyze. Legacy single-slice qwen_raw.json still restores.
- Efficiency: per-stage timings (install, import, duration probe, audio
  extract, Whisper download/load/transcribe, frame extract, Qwen
  download/load/generate, hook generate, candidate build, validate,
  pipeline total) ride in progress.json, qwen_raw.json and the
  candidates summary, with per-slice timings in each slice entry and
  candidate provenance. Model download is measured by prefetching the
  runtime-file snapshot before the unchanged from_pretrained load;
  `model_timings` records download/load seconds, downloaded
  cache-delta bytes, snapshot bytes and status per model, with null
  for unavailable measurements and `load_includes_download` marking
  the fallback path. The CLI runner repeats validated model timings
  on the poll `colab_cli_stage_timing` line. CPU
  frame extraction for the next slice prefetches on one thread while
  the GPU runs Whisper (first slice) or the previous slice's Qwen
  generate; one slice ahead bounds memory. Hooks are drafted only for
  layak slices, scoped to the core transcript. faster-whisper and
  5->3 frames are NOT default changes: frames are configurable for a
  measured A/B, and a Whisper backend swap needs word-timestamp quality
  measurement first; the timing instrumentation is the measurement base.
  Notebook mirror: same helpers, taxonomy, slicing, checkpoint and
  timings; frame prefetch overlaps Qwen generate (cells run
  sequentially, so Whisper overlap is CLI-pipeline only).

## Visual-token budget and OOM retry (2026-12-12, jobs mxj7wt88/mxj8j1k4)

Qwen3 bnb-4bit prefill at 5x960x540 + 5x960x216 HUD crops allocated
14.20 GiB on a 14.56 GiB T4 and OOM'd; expandable_segments alone did
not fix it. Default visual profile is now compact: 5x768x432 frames
+ 5x768x160 HUD crops, Qwen3 visual tokens 3600 -> 2280 (-36.7%),
modelled peak below 13.5 GiB. `--visual-profile standard` (or
`SIDE_VISUAL_PROFILE=standard`, notebook `VISUAL_PROFILE`) restores
the old geometry for larger GPUs. A CUDA OOM during a slice retries
that slice once at reduced (3x640x352, no HUD crops), loudly in
progress/log, with effective visual_config in qwen_raw and candidate
provenance. HUD text remains in full frames at lower effective
resolution, so hud_verbatim recall can drop; live peak evidence in
model_timings is the proof still owed.
