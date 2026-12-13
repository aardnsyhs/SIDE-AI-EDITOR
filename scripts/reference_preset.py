"""Deterministic export side of reference-video style presets.

Mirror of shared/referencePreset.js (schema v1). The handoff carries the
validated preset plus the exact effect events derived in JS, so preview
and export consume identical events; this module re-validates the preset
(untrusted input at the render boundary) and turns events into FFmpeg
filter fragments. Identity lock is enforced here too: a preset can never
change the side.ox watermark, Bungee subtitle font/anchor, or grade.
"""

from __future__ import annotations

import re

PRESET_SCHEMA_VERSION = 1
ELEMENT_KEYS = [
    "hook", "cut", "zoom", "flash", "tint", "sticker",
    "onomatopoeia", "replay", "sfx", "subtitle",
]
IDENTITY_LOCK = {
    "watermark_text": "[ SIDE ] • oX",
    "subtitle_font": "Bungee",
    "subtitle_anchor_y": 1562,
    "grade_id": "side-ox",
}
BACKENDS = ["builtin", "manual", "colab-qwen2.5-omni", "kaggle-qwen3-omni"]
_SLUG = re.compile(r"^[a-z0-9][a-z0-9-]{1,63}$")
_HEX = re.compile(r"^#[0-9a-fA-F]{6}$")


def validate_reference_preset(preset) -> list:
    errors = []
    if not isinstance(preset, dict):
        return ["preset must be an object"]
    allowed = {"schema_version", "preset_id", "name", "style_label",
               "elements", "identity_lock", "provenance", "notes"}
    for key in preset:
        if key not in allowed:
            errors.append(f"unknown top-level key: {key}")
    if preset.get("schema_version") != PRESET_SCHEMA_VERSION:
        errors.append(f"schema_version must be {PRESET_SCHEMA_VERSION}")
    if not _SLUG.match(str(preset.get("preset_id", ""))):
        errors.append("preset_id must be a lowercase slug")
    name = preset.get("name")
    if not isinstance(name, str) or not name.strip() or len(name) > 80:
        errors.append("name must be a non-empty string <= 80 chars")
    lock = preset.get("identity_lock")
    if isinstance(lock, dict):
        for k, v in IDENTITY_LOCK.items():
            if lock.get(k) is not None and lock.get(k) != v:
                errors.append(f"identity_lock.{k} is locked to {v!r}")
    prov = preset.get("provenance")
    if isinstance(prov, dict) and prov.get("backend") not in (None, *BACKENDS):
        errors.append(f"provenance.backend must be one of {', '.join(BACKENDS)}")
    elements = preset.get("elements")
    if not isinstance(elements, dict):
        errors.append("elements must be an object")
        return errors
    for key in elements:
        if key not in ELEMENT_KEYS:
            errors.append(f"unknown element: {key}")

    def num(path, value, lo, hi):
        if not isinstance(value, (int, float)) or isinstance(value, bool) or not lo <= value <= hi:
            errors.append(f"{path} must be a number in [{lo}, {hi}]")

    zoom = elements.get("zoom") or {}
    if zoom:
        num("elements.zoom.punch_scale", zoom.get("punch_scale", 1.12), 1, 1.35)
    flash = elements.get("flash") or {}
    if flash:
        num("elements.flash.opacity", flash.get("opacity", 0.55), 0, 1)
        if flash.get("color") is not None and not _HEX.match(str(flash["color"])):
            errors.append("elements.flash.color must be #rrggbb")
    tint = elements.get("tint") or {}
    if tint:
        num("elements.tint.opacity", tint.get("opacity", 0.28), 0, 0.7)
        if tint.get("color") is not None and not _HEX.match(str(tint["color"])):
            errors.append("elements.tint.color must be #rrggbb")
    ono = elements.get("onomatopoeia") or {}
    if ono:
        words = ono.get("words", [])
        if (not isinstance(words, list) or not 1 <= len(words) <= 12
                or any(not isinstance(w, str) or not 1 <= len(w) <= 16 for w in words)):
            errors.append("elements.onomatopoeia.words must be 1-12 short strings")
    return errors


def _escape_drawtext(text: str) -> str:
    return (text.replace("\\", "\\\\").replace("'", "\\'")
            .replace(":", "\\:").replace("%", "\\%"))


def build_reference_filter_fragments(events) -> list:
    """FFmpeg video filter fragments for derived effect events.

    Applied after the 3-band overlay, before ASS subtitles/watermark so
    brand typography stays ungraded and on top. Flash/tint use eq with
    enable=between(t,...); onomatopoeia uses drawtext (Bungee via
    fontfile is set by caller through ass fontsdir; drawtext falls back
    to the bundled font path when provided in the event). Zoom/replay/
    sfx are timeline/audio decisions already reflected in segments and
    the audio chain, so they intentionally emit no video fragment here
    (zoom rides the existing center-band scale expression).
    """
    fragments = []
    for ev in events or []:
        if not isinstance(ev, dict):
            continue
        kind = ev.get("kind")
        at = float(ev.get("at_sec", 0))
        dur = float(ev.get("duration_sec", 0.12))
        end = at + dur
        if kind == "flash":
            opacity = float(ev.get("opacity", 0.5))
            fragments.append(
                f"eq=brightness={opacity * 0.6:.3f}:saturation={1 - opacity * 0.5:.3f}"
                f":enable='between(t\\,{at:.3f}\\,{end:.3f})'"
            )
        elif kind == "tint":
            color = str(ev.get("color", "#7dff8a"))
            if not _HEX.match(color):
                continue
            r, g, b = (int(color[i:i + 2], 16) / 255 for i in (1, 3, 5))
            opacity = float(ev.get("opacity", 0.28))
            fragments.append(
                f"colorbalance=rs={opacity * (r - 0.5):.3f}:gs={opacity * (g - 0.5):.3f}"
                f":bs={opacity * (b - 0.5):.3f}"
                f":enable='between(t\\,{at:.3f}\\,{end:.3f})'"
            )
        elif kind == "onomatopoeia":
            text = _escape_drawtext(str(ev.get("text", ""))[:16])
            if not text:
                continue
            fragments.append(
                f"drawtext=text='{text}':fontsize=72:fontcolor=white"
                f":borderw=6:bordercolor=black:x=(w-text_w)/2:y=h*0.62"
                f":enable='between(t\\,{at:.3f}\\,{end:.3f})'"
            )
        elif kind == "sticker":
            fragments.append(
                f"drawtext=text='★':fontsize=96:fontcolor=#ffb020"
                f":borderw=4:bordercolor=black:x=w-text_w-48:y=520"
                f":enable='between(t\\,{at:.3f}\\,{end:.3f})'"
            )
    return fragments
