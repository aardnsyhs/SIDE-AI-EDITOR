# Qwen3-VL-8B Experiment Plan

Experiment branch: `qwen3-vl-8b` (copy of snapshot `4eccf3c`, branch
`feature/colab-cli-chunked-upload`). This branch is an experiment, not a
replacement. The production path stays on Qwen2.5-VL-7B-Instruct until this
experiment passes the decision rule below.

## Goal

Find out whether Qwen3-VL-8B-Instruct (`Qwen/Qwen3-VL-8B-Instruct`, 4-bit)
can replace Qwen2.5-VL-7B-Instruct in the Colab Plane 1 pipeline on a free
T4 runtime (15.0 GiB VRAM), with equal or better highlight quality.

## What changed on this branch

- `worker/colab_pipeline.py`: loader class
  `Qwen3VLForConditionalGeneration`, model id
  `Qwen/Qwen3-VL-8B-Instruct` (constant `VLM_MODEL_ID`), qwen-vl-utils pin
  `0.0.14`, `process_vision_info(..., image_patch_size=16)` (grid factor
  32, not 28), processor calls with `do_resize=False`, new helpers
  `load_vlm_model` and `build_vlm_inputs`. The 4-bit config is identical
  (`load_in_4bit`, float16 compute, double quant). Prompts,
  `max_new_tokens=1200`, `repetition_penalty=1.15`, JSON repair, hook
  drafting, 5 frames plus HUD crops, Whisper path, chunked upload, and
  heartbeat are unchanged.
- `worker/SIDE-AI-EDITOR-Colab-v2.ipynb`: cells 0, 2, 5, 6, 7 updated with
  the same swap. `transformers==4.57.1` is unchanged.
- `tests/test_qwen3_vl_8b.py`: 11 new tests (mocked loader, mocked input
  building, real 32-grid resize check, pipeline/notebook sync).

## Baseline to beat (Qwen2.5-VL-7B, VERIFIED from the 040cfda run)

- Input: a fresh 45s slice of the Oxid VOD, same slice for both runs.
- Result: run to COMPLETED in 13m12.4s, 22 subtitle cards, hook
  "Siapa yang benar-benar ingin bertemu dengan Wandau?".
- Visual tokens: about 4600 per slice (5 frame pairs at 952x532 full plus
  952x224 HUD, factor 28). The Qwen3 path uses about 3600 per slice
  (960x544 full plus 960x224 HUD, factor 32), computed from the grid sizes
  the processor reports. Fewer visual tokens is expected, not a defect.

## Pre-run checklist (do these before the live run)

1. Bump `electron/colab/cliClient.js` `PINNED_COLAB_PACKAGES` to
   `qwen-vl-utils==0.0.14`. BLOCKER for the CLI path: the CLI runner
   installs deps from that list (it does not pass `--install-deps`), and
   0.0.11 has no `image_patch_size` parameter, so the pipeline would crash
   with `TypeError` at the Qwen stage. The MCP runner and the manual
   notebook path are not affected: they use the pipeline pin (0.0.14) and
   the notebook cell 2 pin (0.0.14).
2. Confirm the runtime is a T4 with 15.0 GiB VRAM before launching.
3. Use the same 45s slice as the baseline run, same job id scheme, same
   notebook commit recording.

## Run procedure

1. Launch the pipeline on the 45s slice (CLI, MCP, or manual notebook).
2. Let it run to `.done` or to a terminal failure. Do not restart a
   reclaimed runtime mid-run and count it as the same run; a reclaim is a
   failed run, record it and retry as a new run.
3. Import with the normal importer and count subtitle cards in review.

## Metrics to record

| Metric | How to get it | Baseline |
| --- | --- | --- |
| VRAM peak (GiB) | `nvidia-smi` during the Qwen stage, or Colab RAM/GPU meter | UNKNOWN for 2.5 (not recorded) |
| Wall time, transcribe stage | `progress.json` stage timestamps | part of 13m12.4s total |
| Wall time, analyzing (Qwen) stage | `progress.json` stage timestamps | part of 13m12.4s total |
| Wall time, total to `.done` | launch to `.done` | 13m12.4s |
| OOM (yes/no) | pipeline log / progress `error` | no |
| `kategori_utama` | `qwen_raw.json` parsed | record from baseline run |
| Qwen `skor` (lucu/seru/romantis) | `qwen_raw.json` parsed | record from baseline run |
| `layak_render` | `qwen_raw.json` parsed | record from baseline run |
| `hook_text` | `candidates.json` | "Siapa yang benar-benar ingin bertemu dengan Wandau?" |
| JSON repair events | `[qwen_json_repair]` lines in the pipeline log | record from baseline run |
| Subtitle cards after import | review UI count | 22 |
| Visual tokens per slice | `image_grid_thw` in a probe run | about 4600 (2.5), about 3600 (3-VL) |

Also record a short qualitative note per run: did the hook match the clip
drama, did the scores match what a human sees, any HUD text invented or
missed. One sentence each is enough.

## Decision rule

Adopt Qwen3-VL-8B only if ALL of these hold:

1. The run completes to `.done` on a T4 with no OOM.
2. Total wall time is no worse than the baseline by more than 20 percent
   (13m12.4s baseline, so at most about 15m51s), or the extra time is
   explained by model download on a cold runtime.
3. Scores and `kategori_utama` are at least as good as the baseline on the
   same slice (same or higher top score, same category unless the new
   category is clearly more correct on viewing).
4. `hook_text` is at least as good as the baseline hook (same drama, no
   invented fact, at most 10 words).

Otherwise stay on Qwen2.5-VL-7B-Instruct. A single failed run caused by a
runtime reclaim (not by the model) does not decide the experiment: retry
once, then decide on the retry.

## Known unknowns (do NOT claim from VM tests)

- Live VRAM peak of the 8B 4-bit model plus 5 frames plus 5 HUD crops on
  a T4. The 7B 4-bit path already exceeded Kaggle T4 14.56 GiB in an
  earlier test, so 8B headroom is the main risk. UNKNOWN until a live run.
- Live runtime behavior: model download time, load time, inference speed.
  UNKNOWN until a live run.
- Live quality: scores, hook, JSON repair frequency on real RP footage.
  UNKNOWN until a live run.
- Whether `do_resize=False` plus `image_patch_size=16` produces identical
  grids on the Colab runtime as in the VM probe. The VM probe used the
  real hub processor files and real qwen-vl-utils 0.0.14, so the grid math
  is VERIFIED, but the live load is still UNKNOWN.

## Evidence labels used in this doc

- VERIFIED: directly inspected, executed, or tested in the VM.
- DOCUMENTED: supported by authoritative reference files or specs.
- UNKNOWN: insufficient evidence or unverified assumptions.
