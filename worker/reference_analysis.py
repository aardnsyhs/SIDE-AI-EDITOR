"""Reference-video style analysis on Colab T4 (Plane 1, advisory only).

Primary backend: Qwen/Qwen2.5-Omni-7B-AWQ (Apache-2.0, thinker weights
4-bit AWQ-quantized by Qwen; AWQ kernels support T4 sm75). The model
HEARS the embedded audio and SEES frames in one pass via
load_audio_from_video + use_audio_in_video, and emits text only:
Qwen2_5OmniThinkerForConditionalGeneration + Qwen2_5OmniProcessor,
falling back to the full Qwen2_5OmniForConditionalGeneration with
enable_audio_output=False if the thinker-only class cannot load the
AWQ checkpoint (that loading path is UNPROVEN live; failure is reported
honestly with the fallback documented, never silently swallowed).

VRAM honesty: compact settings are mandatory on a 15 GiB T4 -
fp16 (T4 has no bf16), SDPA, fps<=1, max_pixels=128*28*28, batch 1,
max_new_tokens<=256. Estimated peak 8.5-11.5 GiB. Default Omni video
settings OOM'd at 17.84 GB on a 30 s clip in published reports, so
defaults must never be used here. OOM raises ReferenceAnalysisOOM with
the measured peak; the caller surfaces it, no retry loop.

Output is a schema-v1 preset JSON (shared/referencePreset.js /
scripts/reference_preset.py) plus provenance. Model output is untrusted:
it is parsed, validated, identity-lock checked, and only then written.
The preset schema is backend-agnostic so a future offline Kaggle
Qwen3-Omni notebook (thinker-only 4-bit, split across 2xT4 via
device_map=auto, talker excluded) can emit the same JSON; see
docs/REFERENCE_VIDEO.md for feasibility caveats. Kaggle automation is
explicitly out of scope and must not block this path.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import sys
import time
from pathlib import Path

for _cand in (Path(__file__).resolve().parent.parent / "scripts",
              Path(__file__).resolve().parent / "scripts"):
    if (_cand / "reference_preset.py").exists():
        sys.path.insert(0, str(_cand)); break
from reference_preset import validate_reference_preset  # noqa: E402

CHECKPOINT = "Qwen/Qwen2.5-Omni-7B-AWQ"
LICENSE = "Apache-2.0"
# Compact T4 settings; see module docstring. Do not raise casually.
COMPACT = {
    "dtype": "float16",          # T4 sm75: fp16 only, never bf16
    "attn_implementation": "sdpa",
    "fps": 1,
    "max_pixels": 128 * 28 * 28,
    "batch_size": 1,
    "max_new_tokens": 256,
    "use_audio_in_video": True,
}

PROMPT = """You hear the audio and see the frames of a short vertical reference clip.
Describe ONLY its editing style as one JSON object, no markdown, exactly:
{"schema_version":1,"preset_id":"reference-style","name":"Reference style",
"style_label":"funny|cinematic|bucin|dialogue",
"elements":{
"hook":{"enabled":true,"duration_sec":1.5,"style":"pre-clip-beat"},
"cut":{"enabled":true,"median_shot_sec":2.3,"min_shot_sec":0.5,"rapid_burst":false},
"zoom":{"enabled":true,"punch_scale":1.15,"punch_hold_sec":0.6,"slow_push_total":0.06},
"flash":{"enabled":false,"duration_sec":0.12,"color":"#ffffff","opacity":0.5,"every_nth_cut":3},
"tint":{"enabled":false,"color":"#7dff8a","opacity":0.28,"duration_sec":0.35,"mode":"punch"},
"sticker":{"enabled":false,"kind":"emoji-text","scale":1.0,"position":"top-right"},
"onomatopoeia":{"enabled":false,"words":["duk"],"rotation_deg":-8,"duration_sec":0.7,"every_nth_cut":2},
"replay":{"enabled":false,"tail_sec":2.5,"speed":0.5},
"sfx":{"enabled":true,"kinds":["pop","whoosh"],"gain_db":-14,"duck_bgm":true},
"subtitle":{"enabled":true,"word_pop_scale":1.08,"keyword_color":"#ffb020","max_words_per_card":4}},
"notes":"one short sentence"}
Judge from both sound (SFX, music, silence) and picture (cuts, zooms,
flashes, tints, stickers, onomatopoeia text, replay). Do not copy any
watermark, channel name, or subtitle font from the reference."""


class ReferenceAnalysisOOM(RuntimeError):
    """CUDA OOM with measured peak; caller must surface, not retry blind."""


class ReferenceAnalysisError(RuntimeError):
    pass


def parse_model_preset(raw_text: str, provenance: dict) -> dict:
    """Extract + validate the preset JSON from raw model text."""
    start, end = raw_text.find("{"), raw_text.rfind("}")
    if start < 0 or end <= start:
        raise ReferenceAnalysisError("model output contained no JSON object")
    try:
        preset = json.loads(raw_text[start:end + 1])
    except json.JSONDecodeError as exc:
        raise ReferenceAnalysisError(f"model JSON unparsable: {exc}") from exc
    if not isinstance(preset, dict):
        raise ReferenceAnalysisError("model JSON is not an object")
    preset.pop("identity_lock", None)  # brand is never model-controlled
    preset["provenance"] = provenance
    errors = validate_reference_preset(preset)
    if errors:
        raise ReferenceAnalysisError(f"model preset failed schema: {'; '.join(errors)}")
    return preset


def _load_thinker():
    """Load AWQ thinker-only; documented fallback to full class, text out."""
    import torch
    from transformers import Qwen2_5OmniProcessor

    processor = Qwen2_5OmniProcessor.from_pretrained(CHECKPOINT)
    kwargs = dict(
        torch_dtype=torch.float16,
        attn_implementation=COMPACT["attn_implementation"],
        device_map="auto",
    )
    try:
        from transformers import Qwen2_5OmniThinkerForConditionalGeneration

        model = Qwen2_5OmniThinkerForConditionalGeneration.from_pretrained(
            CHECKPOINT, **kwargs)
        return model, processor, "thinker-only"
    except Exception as thinker_exc:  # AWQ thinker loading is unproven
        try:
            from transformers import Qwen2_5OmniForConditionalGeneration

            model = Qwen2_5OmniForConditionalGeneration.from_pretrained(
                CHECKPOINT, **kwargs)
            if hasattr(model, "disable_talker"):
                model.disable_talker()
            return model, processor, f"full-class-fallback ({type(thinker_exc).__name__})"
        except Exception as full_exc:
            raise ReferenceAnalysisError(
                "Omni AWQ load failed both paths: thinker-only "
                f"({thinker_exc}); full class ({full_exc}). Fallback: use "
                "the built-in funny preset or re-run with the non-AWQ "
                "checkpoint on a larger GPU; do not raise compact limits."
            ) from full_exc


def analyze_reference(video_path: str) -> dict:
    import torch
    from qwen_omni_utils import load_audio_from_video, process_mm_info

    started = time.time()
    model, processor, load_path = _load_thinker()
    conversation = [{
        "role": "user",
        "content": [
            {"type": "video", "video": video_path,
             "fps": COMPACT["fps"], "max_pixels": COMPACT["max_pixels"]},
            {"type": "text", "text": PROMPT},
        ],
    }]
    try:
        text = processor.apply_chat_template(
            conversation, add_generation_prompt=True, tokenize=False)
        audios, images, videos = process_mm_info(
            conversation, use_audio_in_video=COMPACT["use_audio_in_video"])
        # Embedded-audio guarantee: fail loudly rather than analyze mute.
        if not audios:
            audios = [load_audio_from_video(video_path)]
        inputs = processor(
            text=text, audio=audios, images=images, videos=videos,
            return_tensors="pt", padding=True,
            use_audio_in_video=COMPACT["use_audio_in_video"],
        ).to(model.device).to(torch.float16)
        with torch.no_grad():
            generated = model.generate(
                **inputs, max_new_tokens=COMPACT["max_new_tokens"],
                use_audio_in_video=COMPACT["use_audio_in_video"],
                enable_audio_output=False,
            )
        trimmed = generated[:, inputs["input_ids"].shape[1]:]
        raw = processor.batch_decode(
            trimmed, skip_special_tokens=True)[0]
    except torch.cuda.OutOfMemoryError as exc:
        peak = torch.cuda.max_memory_allocated() / (1024 ** 3)
        raise ReferenceAnalysisOOM(
            f"CUDA OOM at peak {peak:.2f} GiB with compact settings "
            f"{COMPACT}; reference too long/dense for T4 15 GiB. "
            "Shorten the reference (<=45s) or use the built-in preset."
        ) from exc
    sha = hashlib.sha256(Path(video_path).read_bytes()).hexdigest()
    provenance = {
        "backend": "colab-qwen2.5-omni",
        "model": CHECKPOINT,
        "license": LICENSE,
        "load_path": load_path,
        "reference_sha256": sha,
        "compact": COMPACT,
        "peak_vram_gib": round(torch.cuda.max_memory_allocated() / (1024 ** 3), 2),
        "elapsed_sec": round(time.time() - started, 1),
    }
    return parse_model_preset(raw, provenance)


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--input", required=True, help="reference video path")
    parser.add_argument("--output", required=True, help="preset JSON output path")
    args = parser.parse_args(argv)
    try:
        preset = analyze_reference(args.input)
    except (ReferenceAnalysisOOM, ReferenceAnalysisError) as exc:
        print(json.dumps({"ok": False, "error": str(exc)}))
        return 1
    Path(args.output).write_text(json.dumps(preset, indent=2) + "\n", encoding="utf-8")
    print(json.dumps({"ok": True, "preset_id": preset["preset_id"],
                      "provenance": preset["provenance"]}))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
