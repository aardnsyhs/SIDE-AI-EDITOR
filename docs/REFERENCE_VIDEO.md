# Reference-video style presets

Import a reference clip, learn its editing style, apply it to a reviewed
candidate with per-element toggles. The model hears audio and sees
visuals; everything after the model is deterministic.

## Flow

1. Highlight Review → **Style Referensi** → *Import video referensi*.
2. *Analisis di Colab (Omni)* runs a Colab CLI reference-analysis job
   (T4): upload reference + `worker/reference_analysis.py`, install
   pinned packages, run, download + validate preset JSON, save under
   userData `reference-presets/`, stop the session.
3. Or pick the built-in **Funny (kuclip style)** preset, measured
   locally from the kuclip0 reference (32.27 s, 576×1024@30, 14 scene
   cuts at threshold 0.3 → median shot ≈2.3 s, rapid burst
   23.0–24.9 s, green tint flash ≈14 s, desaturated flash ≈12 s,
   rotated onomatopoeia "bhaaap"/"zhaaang", punch zooms, −14.3 LUFS).
   No model call needed.
4. Toggle elements per candidate: hook, cut, zoom, flash, tint,
   sticker, onomatopoeia, replay, SFX, subtitle pop. Toggles persist
   in review state (`reference_preset`, `reference_toggles`).
5. Preview and export consume the **same** `deriveEffectEvents()`
   output (handoff carries `reference_preset` + `reference_events`;
   `scripts/render_orchestrator.py` re-validates and builds FFmpeg
   fragments via `scripts/reference_preset.py`). Flash/tint/
   onomatopoeia/sticker render in both; SFX cues join the existing
   SFX chain; zoom rides the center-band scale expression. Replay is
   currently an event/marker only — it does not yet duplicate/slow the
   tail in export (honest limitation, not silently faked).

## Identity lock

A reference suggests style, never brand. Presets cannot override:
watermark `[ SIDE ] • oX`, Bungee subtitle font, subtitle anchor
y=1562, side-ox grade. Schema validation rejects differing values in
JS, Python, and at the render boundary. The reference's own watermark,
banner, and small top-left subtitles are deliberately not copied.

## Primary backend: Colab Qwen2.5-Omni-7B-AWQ

- Checkpoint `Qwen/Qwen2.5-Omni-7B-AWQ`, Apache-2.0, thinker weights
  4-bit AWQ-quantized by Qwen (AWQ supports T4 sm75; preferred over
  GPTQ for this reason).
- Thinker-only text: `Qwen2_5OmniThinkerForConditionalGeneration` +
  `Qwen2_5OmniProcessor`. Fallback: full
  `Qwen2_5OmniForConditionalGeneration` with
  `enable_audio_output=False` / talker disabled.
- Embedded audio via `load_audio_from_video` + `use_audio_in_video`
  (fails loudly rather than analyzing mute).
- Compact settings are mandatory on 15 GiB T4: **fp16** (T4 has no
  bf16), SDPA, fps ≤ 1, `max_pixels=128*28*28`, batch 1,
  `max_new_tokens ≤ 256`. Estimated peak **8.5–11.5 GiB**. Default
  Omni video settings OOM at ~17.84 GB on a 30 s clip in published
  reports — never use defaults.
- **Unproven live:** AWQ thinker-only loading. If both load paths
  fail, or CUDA OOMs, the worker returns an honest error with the
  measured peak and the built-in preset remains available. No blind
  retry loop. Live Colab proof is still owed (see below).

## Kaggle design (later, manual notebook only)

The preset schema is backend-agnostic (`provenance.backend`:
`builtin | manual | colab-qwen2.5-omni | kaggle-qwen3-omni`), so an
offline Kaggle notebook can emit the same JSON and it will list,
validate, toggle, preview, and export identically. Dropping a preset
JSON into userData `reference-presets/` is the whole integration.

Feasibility caveats for Qwen3-Omni thinker-only 4-bit on Kaggle 2×T4:

- Talker excluded; thinker-only text generation.
- ~19 GB of 4-bit weights across 29 GB aggregate VRAM sounds roomy,
  but MoE experts must split across both GPUs (`device_map=auto`),
  and per-GPU activation/KV cache — not aggregate weights — is the
  binding constraint, same lesson as Colab-vs-Kaggle Plane 1.
- Cross-GPU expert routing over PCIe (no NVLink on T4) may be slow
  enough to eat Kaggle session quota; unmeasured.
- transformers/vLLM support for Qwen3-Omni thinker-only 4-bit split
  inference is uncertain and version-sensitive; AWQ/GPTQ kernel
  support on sm75 must be re-verified for that checkpoint.
- Kaggle has no app automation path here: manual notebook only,
  preset JSON carried back by hand. **Do not block** the Colab path
  or preset features on Kaggle.

## Deferred live proof

- Real Colab run: AWQ thinker load, peak VRAM, preset quality on a
  real reference, end-to-end app job (provision→preset saved).
- Windows GUI check of the panel + preview overlay at 1280×720/150%.
- Export render with funny preset + QA gates; replay tail rendering.
