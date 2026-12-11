# Plane 1 Remote GPU Worker

This folder holds the versioned worker scripts for the approved Plane 1
remote GPU worker (PRD Section 3.3.1, ADR-002). The desktop app itself
stays offline; these scripts run on a user-operated remote GPU worker
(Google Colab Tesla T4; Kaggle 2xT4 as fallback) and their results are
imported as files.

## Contents

- `SIDE-AI-EDITOR-Colab-v2.ipynb`: Colab notebook (v2, corrected).
  Cell 1 holds the only per-run config (VOD path, job id, Drive mount).
  It runs Whisper large-v3-turbo for transcription and, by default,
  Qwen3-VL-8B-Instruct from the pre-quantized static bnb-4bit checkpoint
  (`unsloth/Qwen3-VL-8B-Instruct-bnb-4bit`) for visual analysis.
  Qwen2.5-VL-7B-Instruct remains selectable as fallback (`VLM_MODEL` in
  notebook Cell 1, `--vlm-model qwen2.5-vl-7b` for the pipeline, or the
  Vision Model setting in the app). It writes one `candidates.json` per slice
  plus a `.done` marker. Requires a GPU runtime; it is not feasible on
  the target CPU.
- `merge_colab_candidates.py`: merges per-slice `candidates.json` files
  into a single VOD ledger with VOD-absolute timestamps. Stdlib only.
  Run locally on Windows:
  `python merge_colab_candidates.py <jobs_dir> --vod-id <vod_stem> -o merged.json`
  Slice times are slice-relative; the script re-bases them by cumulative
  slice offsets and fails loudly if a middle slice is missing. Word
  timings inside `speech_segments` are rebased by the same offset.
- `import_colab_transcript.py`: imports a merged ledger into the app's
  analysis dir for the VOD. Stdlib only. It writes
  `candidate_highlights.json` (merged candidates verbatim except status
  forced to `PENDING`, plus per-candidate transcript provenance) and
  merges `review_state.json` (subtitle cards built from the Colab word
  timings, 3-6 words per card mirroring `buildSubtitleCardsFromSpeech`;
  existing review entries keep their status, trim, crop, and notes).
  Run locally on Windows:
  `python import_colab_transcript.py <merged.json> --job-dir <job_dir>`
  The job dir must already exist (import the VOD in the app and open
  Highlight Review once). A second import of the same job refuses
  unless `--force` is passed; `--force` replaces the transcript and
  cards but never alters approval status. `--dry-run` validates and
  reports without writing. Imported transcripts are recorded as
  `transcript_source: "colab-large-v3-turbo"`; the local analysis
  worker skips any job whose review state carries that source.
- `COLAB_FIXES.md`: changelog of the fixes applied to the v2 notebook
  (including the cell 7 `pathlib` import-order fix).

## Rules (PRD Section 3.3.1, AGENTS.md Section 7)

- Worker output is untrusted input. Import must validate schema and
  version. Candidates always enter as `PENDING`; the worker never sets
  approval state.
- Each result must record model names, quantization, and the commit hash
  of the worker script that produced it. An unversioned worker run is
  not a valid Plane 1 result: if you change a script here, commit it
  first, then run, then record the new hash in the result.
- No result means no candidates. No silent fallback to a different
  pipeline.
- The import contract is specified in PRD Section 3.3.1. Colab results
  are merged with the script above and imported with
  `import_colab_transcript.py` (see the end-to-end flow below).

## End-to-end flow (Colab transcript into the review UI)

1. Commit any change to the worker scripts first. The commit hash is
   recorded as the result's provenance (`NOTEBOOK_COMMIT` in the
   notebook, cell 1); an unversioned run is not a valid Plane 1 result.
2. In Colab (T4 GPU runtime), open `SIDE-AI-EDITOR-Colab-v2.ipynb`.
   Cell 1: set `VIDEO_PATH` and `NOTEBOOK_COMMIT` to the commit hash
   from step 1. Run All (cells 1-8; if cell 2 installs transformers,
   restart the runtime once and run again from cell 3). Cell 8 must
   print `SEMUA CHECK PASS`. Each slice writes `candidates.json`,
   `whisper.json` (with word timings), `qwen_raw.json`, and `.done`
   under `SIDE-AI-EDITOR/jobs/<job_id>/output/` in Drive.
3. Copy each slice `output/` folder to the Windows machine under
   `jobs/<job_id>/output/`.
4. Merge (repo root, PowerShell):
   `python worker\merge_colab_candidates.py .\jobs --vod-id <vod_stem> -o <vod_stem>_merged.json`
5. Find the app job dir for the VOD
   (`%APPDATA%\side-ai-video-editor\side-editor\vod-analysis\job_<vodId>_<ts>`,
   newest one for this VOD). If it does not exist, import the VOD in
   the app and open Highlight Review once, then re-run.
6. Import (repo root, PowerShell):
   `python worker\import_colab_transcript.py <vod_stem>_merged.json --job-dir "<that dir>"`
7. Re-open Highlight Review for the VOD. Candidates show Colab subtitle
   cards with word chips, status `PENDING`, and provenance naming the
   Colab transcript source.
