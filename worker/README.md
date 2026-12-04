# Plane 1 Remote GPU Worker

This folder holds the versioned worker scripts for the approved Plane 1
remote GPU worker (PRD Section 3.3.1, ADR-002). The desktop app itself
stays offline; these scripts run on a user-operated remote GPU worker
(Google Colab Tesla T4; Kaggle 2xT4 as fallback) and their results are
imported as files.

## Contents

- `SIDE-AI-EDITOR-Colab-v2.ipynb`: Colab notebook (v2, corrected).
  Cell 1 holds the only per-run config (VOD path, job id, Drive mount).
  It runs Whisper large-v3-turbo for transcription and Qwen2.5-VL-7B-Instruct
  4-bit for visual analysis, and writes one `candidates.json` per slice
  plus a `.done` marker. Requires a GPU runtime; it is not feasible on
  the target CPU.
- `merge_colab_candidates.py`: merges per-slice `candidates.json` files
  into a single VOD ledger with VOD-absolute timestamps. Stdlib only.
  Run locally on Windows:
  `python merge_colab_candidates.py <jobs_dir> --vod-id <vod_stem> -o merged.json`
  Slice times are slice-relative; the script re-bases them by cumulative
  slice offsets and fails loudly if a middle slice is missing.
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
- The import contract is specified in PRD Section 3.3.1. No importer
  for Colab results exists in the repo yet; until one exists, results
  are merged with the script above and imported as files.
