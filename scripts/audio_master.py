"""
SIDE AI VIDEO EDITOR - Dialogue & BGM Audio Mastering Pipeline
Implements the vocal chain, local BGM validation, duration alignment,
adaptive speech-triggered sidechain BGM ducking (-18 to -24 dB relative
during speech with smooth recovery), and EBU R128 normalization targets.
"""

import importlib
import json
import re
import subprocess
import sys
from pathlib import Path
from typing import Any

_BASE_DIR = str(Path(__file__).resolve().parent.parent)
if _BASE_DIR not in sys.path:
    sys.path.insert(0, _BASE_DIR)

from scripts.runtime_safety import configure_logging, decode_stderr_excerpt, run_subprocess  # noqa: E402 - repo-root sys.path bootstrap above

_config_loader: Any = importlib.import_module("scripts.config_loader")

logger = configure_logging("side.audio_master")

ALLOWED_BGM_EXTENSIONS = {".mp3", ".wav", ".flac", ".aac", ".m4a", ".ogg", ".opus"}


def get_audio_config() -> dict[str, Any]:
    return _config_loader.get_audio_config()


def validate_bgm_asset(bgm_path: str, timeout_sec: int = 15) -> dict:
    """
    Validate a local BGM audio asset before rendering.
    Rejects missing paths, unsupported extensions, directories, or non-audio files.
    """
    if not isinstance(bgm_path, str) or not bgm_path.strip():
        raise ValueError("BGM file path must be a non-empty string")

    resolved = Path(bgm_path).resolve()
    if not resolved.is_file():
        raise FileNotFoundError(f"BGM audio file not found: {bgm_path}")

    ext = resolved.suffix.lower()
    if ext not in ALLOWED_BGM_EXTENSIONS:
        raise ValueError(
            f"Unsupported BGM audio format '{ext}'. Allowed: {', '.join(sorted(ALLOWED_BGM_EXTENSIONS))}"
        )

    if resolved.stat().st_size <= 0:
        raise ValueError(f"BGM audio file is empty: {bgm_path}")

    cmd = [
        "ffprobe", "-v", "quiet",
        "-print_format", "json",
        "-show_format", "-show_streams",
        str(resolved),
    ]
    try:
        res = run_subprocess(
            cmd,
            timeout_sec=float(timeout_sec),
            text=True,
            runner=subprocess.run,
            logger=logger,
            context="validate_bgm_ffprobe",
        )
    except (subprocess.TimeoutExpired, OSError) as exc:
        raise ValueError(f"FFprobe failed for BGM asset {bgm_path}: {exc}") from exc
    if res.returncode != 0:
        raise ValueError(
            f"Invalid or unreadable BGM audio file ({bgm_path}): {decode_stderr_excerpt(res.stderr, 300)}"
        )

    try:
        meta = json.loads(res.stdout)
    except Exception as exc:
        raise ValueError(f"FFprobe returned invalid JSON for BGM asset {bgm_path}: {exc}") from exc

    streams = meta.get("streams") or []
    audio_stream = next((s for s in streams if s.get("codec_type") == "audio"), None)
    if audio_stream is None:
        raise ValueError(f"Selected BGM file has no audio stream: {bgm_path}")

    fmt = meta.get("format") or {}
    dur_raw = fmt.get("duration") or audio_stream.get("duration")
    try:
        duration_sec = float(dur_raw)
    except (TypeError, ValueError):
        duration_sec = 0.0
    if duration_sec <= 0.0:
        raise ValueError(f"BGM audio duration must be positive (got {duration_sec}): {bgm_path}")

    return {
        "file_path": str(resolved),
        "filename": resolved.name,
        "duration_sec": round(duration_sec, 3),
        "codec": audio_stream.get("codec_name"),
        "sample_rate_hz": int(audio_stream["sample_rate"]) if audio_stream.get("sample_rate") else None,
        "channels": int(audio_stream["channels"]) if audio_stream.get("channels") else None,
    }


def measure_integrated_lufs(media_path: str, trim_start: float = 0.0, duration: float | None = None, timeout_sec: int = 25) -> float | None:
    """Measure EBU R128 integrated loudness (LUFS) for gain matching."""
    cmd = ["ffmpeg", "-nostdin"]
    if trim_start > 0.0:
        cmd.extend(["-ss", f"{trim_start:.3f}"])
    if duration is not None and duration > 0.0:
        cmd.extend(["-t", f"{duration:.3f}"])
    cmd.extend(["-i", str(media_path), "-af", "ebur128", "-vn", "-f", "null", "-"])
    try:
        res = run_subprocess(
            cmd,
            timeout_sec=float(timeout_sec),
            text=True,
            runner=subprocess.run,
            logger=logger,
            context="measure_integrated_lufs",
        )
    except (subprocess.TimeoutExpired, OSError) as exc:
        logger.warning("LUFS measurement failed for %s: %s", media_path, exc)
        return None
    if res.returncode != 0:
        logger.warning(
            "LUFS measurement returned rc=%s for %s: %s",
            res.returncode,
            media_path,
            decode_stderr_excerpt(res.stderr, 200),
        )
        return None
    tail = res.stderr[res.stderr.rfind("Summary:"):] if "Summary:" in res.stderr else res.stderr
    m = re.search(r"\bI:\s*(-?\d+(?:\.\d+)?)\s*LUFS\b", tail)
    if m:
        val = float(m.group(1))
        if -70.0 <= val <= 0.0:
            return val
    return None


def compute_bgm_gain_db(
    voice_lufs: float | None,
    bgm_lufs: float | None,
    baseline_relative_db: float = -14.0,
) -> float:
    """
    Compute static trim (dB) so un-ducked BGM sits safely below gameplay dialogue
    before speech-triggered sidechain compression ducks it further to -18..-24 dB.
    """
    if voice_lufs is not None and bgm_lufs is not None:
        target_bgm_lufs = voice_lufs + baseline_relative_db
        gain = target_bgm_lufs - bgm_lufs
        return round(max(-42.0, min(12.0, gain)), 2)
    return -18.0


def build_bgm_input_args(bgm_path: str, duration_sec: float, bgm_duration_sec: float | None = None) -> list:
    """Build FFmpeg input flags that loop short BGM or trim long BGM cleanly to clip duration."""
    args = []
    if bgm_duration_sec is None or bgm_duration_sec < duration_sec:
        args.extend(["-stream_loop", "-1"])
    args.extend(["-t", f"{max(0.1, float(duration_sec)):.3f}", "-i", str(bgm_path)])
    return args


SFX_POP_DEFAULTS = {
    "peak_amplitude": 0.10,
    "decay_per_sec": 26.0,
    "start_hz": 880.0,
    "end_hz": 360.0,
    "duration_sec": 0.2,
}
MAX_SFX_POPS = 4


def resolve_sfx_pop_settings(cfg: dict | None = None) -> dict:
    """Mode 1 SFX pop synthesis settings from config/audio.json sfx_pops."""
    raw = {}
    if cfg is None:
        try:
            raw = get_audio_config().get("sfx_pops") or {}
        except Exception:
            raw = {}
    elif isinstance(cfg, dict):
        raw = cfg.get("sfx_pops") or {}
    if not isinstance(raw, dict):
        raise ValueError("audio.sfx_pops configuration must be a JSON object")
    merged = {**SFX_POP_DEFAULTS, **raw}
    settings = {key: float(merged[key]) for key in SFX_POP_DEFAULTS}
    if not 0.0 < settings["peak_amplitude"] <= 0.5:
        raise ValueError("audio.sfx_pops.peak_amplitude must be in (0, 0.5]")
    if settings["duration_sec"] <= 0 or settings["decay_per_sec"] <= 0:
        raise ValueError("audio.sfx_pops duration/decay must be positive")
    return settings


SFX_EVENT_KINDS = ("pop", "tick", "whoosh", "sub")


def _sfx_event_expr(kind: str, idx: int, cfg: dict) -> tuple[str, float]:
    """Synthesized event-mapped SFX set (no external assets; Earshot was
    deferred by Mazino 2026-12-09, so variants are synthesized in code).
    Pitch varies per event index so repeats never sound identical."""
    pitch = (1.0, 0.89, 1.12, 0.94)[idx % 4]
    if kind == "whoosh":
        dur = 0.35
        expr = (
            f"0.06*sin(2*PI*(300+900*t/{dur:g})*t*{pitch:g})"
            f"*sin(PI*t/{dur:g})"
        )
        return expr, dur
    if kind == "sub":
        dur = 0.4
        expr = f"0.18*sin(2*PI*(90-45*t/{dur:g})*t*{pitch:g})*exp(-t*9)"
        return expr, dur
    if kind == "tick":
        dur = 0.07
        expr = f"0.05*sin(2*PI*1800*t*{pitch:g})*exp(-t*60)"
        return expr, dur
    amp = cfg["peak_amplitude"]
    decay = cfg["decay_per_sec"]
    start = cfg["start_hz"] * pitch
    sweep = (cfg["start_hz"] - cfg["end_hz"]) * pitch
    dur = cfg["duration_sec"]
    return f"{amp:g}*sin(2*PI*({start:g}-{sweep:g}*t)*t)*exp(-t*{decay:g})", dur


def build_sfx_pop_chain(
    sfx_times_sec: list,
    duration_sec: float,
    sample_rate: int = 48000,
    settings: dict | None = None,
    out_label: str = "sfx_pops",
) -> str:
    """
    Synthesizes event-mapped SFX at the given render-timeline times.
    Entries are floats (legacy pop) or dicts {time_sec, kind, reason}
    with kind in SFX_EVENT_KINDS: whoosh on transitions/reframes, sub
    on an explicit payoff beat, tick on explicit keyword emphasis, pop
    legacy. Returns a filter_complex fragment producing [out_label]
    trimmed to duration_sec, or "" when no events. Capped at
    MAX_SFX_POPS events, tidak lebay.
    """
    events: list[tuple[float, str]] = []
    for entry in sfx_times_sec or []:
        if isinstance(entry, dict):
            t = float(entry.get("time_sec", -1))
            kind = str(entry.get("kind") or "pop")
            if kind not in SFX_EVENT_KINDS:
                kind = "pop"
        else:
            t = float(entry)
            kind = "pop"
        if 0.0 <= t < duration_sec:
            events.append((round(t, 3), kind))
    events = sorted(set(events))[:MAX_SFX_POPS]
    if not events:
        return ""
    cfg = resolve_sfx_pop_settings() if settings is None else settings
    # adelay shifts timestamps rather than inserting silence, so a silent
    # anchor starting at t=0 pins the amix timeline; without it events
    # land early and the last one is truncated (proven on a real render).
    parts = [
        f"anullsrc=r={int(sample_rate)}:cl=stereo,atrim=0:{duration_sec:.3f},"
        f"asetpts=PTS-STARTPTS,aformat=sample_fmts=fltp:channel_layouts=stereo[sfx_anchor]"
    ]
    labels = ["[sfx_anchor]"]
    for idx, (t, kind) in enumerate(events):
        expr, dur = _sfx_event_expr(kind, idx, cfg)
        label = f"sfx_pop_{idx}"
        delay_ms = int(round(t * 1000))
        parts.append(
            f"aevalsrc=exprs='{expr}|{expr}':s={int(sample_rate)}:d={dur:g},"
            f"aformat=sample_fmts=fltp:channel_layouts=stereo,"
            f"adelay={delay_ms}|{delay_ms}[{label}]"
        )
        labels.append(f"[{label}]")
    parts.append(
        f"{''.join(labels)}amix=inputs={len(labels)}:duration=first:normalize=0,"
        f"atrim=0:{duration_sec:.3f}[{out_label}]"
    )
    return ";".join(parts) + ";"


def build_bgm_sidechain_mix_filter(
    voice_pre_filter: str,
    duration_sec: float,
    audio_settings: dict,
    bgm_cfg: dict,
    bgm_gain_db: float = -18.0,
    measured_loudnorm: dict | None = None,
    headroom_db: float = 0.45,
    voice_input_idx: int = 0,
    bgm_input_idx: int = 1,
    fade_in_sec: float = 0.5,
    fade_out_sec: float = 0.8,
    sfx_times_sec: list | None = None,
) -> str:
    """
    Build deterministic dialogue + sidechain-ducked BGM filter_complex graph.
    Speech triggers sidechaincompress on BGM (attack/release from config/audio.json)
    before final two-pass loudnorm and true-peak limiter.
    """
    attack_ms = float(bgm_cfg.get("ducking_attack_ms", 50))
    release_ms = float(bgm_cfg.get("ducking_release_ms", 450))
    sample_rate = int(audio_settings.get("sample_rate_hz", 48000))

    dur = max(0.5, float(duration_sec))
    fin = min(fade_in_sec, dur * 0.2)
    fout = min(fade_out_sec, dur * 0.25)
    fout_start = max(0.0, dur - fout)

    official_tp = float(audio_settings["true_peak_limit_dbfs"])
    internal_tp = round(official_tp - max(0.0, float(headroom_db)), 2)
    linear_ceiling = min(1.0, max(0.0625, round(10.0 ** (internal_tp / 20.0), 4)))

    ln_filter = (
        f"loudnorm=I={audio_settings['integrated_lufs']}:"
        f"TP={internal_tp}:LRA={audio_settings['lra_max']}"
    )
    if measured_loudnorm:
        ln_filter += (
            f":measured_I={measured_loudnorm['input_i']}:"
            f"measured_TP={measured_loudnorm['input_tp']}:"
            f"measured_LRA={measured_loudnorm['input_lra']}:"
            f"measured_thresh={measured_loudnorm['input_thresh']}:"
            f"offset={measured_loudnorm['target_offset']}:"
            f"linear=true"
        )
    limiter = f"alimiter=limit={linear_ceiling}:attack=2:release=50:level=disabled"

    # Voice stem splits identically to mix + sidechain detector so speech levels trigger BGM ducking.
    voice_chain = (
        f"[{voice_input_idx}:a]"
        f"aresample={sample_rate},aformat=sample_fmts=fltp:channel_layouts=stereo,"
        f"{voice_pre_filter},asplit=2[clean_voice][sc_voice];"
    )

    # BGM aligns to duration, fades cleanly, trims to relative baseline, and ducks ~6-9 dB further under speech.
    bgm_chain = (
        f"[{bgm_input_idx}:a]"
        f"aresample={sample_rate},aformat=sample_fmts=fltp:channel_layouts=stereo,"
        f"atrim=0:{dur:.3f},asetpts=PTS-STARTPTS,"
        f"highpass=f=70,lowpass=f=14000,"
        f"afade=t=in:st=0:d={fin:.3f},"
        f"afade=t=out:st={fout_start:.3f}:d={fout:.3f},"
        f"volume={bgm_gain_db:.2f}dB[base_bgm];"
        f"[base_bgm][sc_voice]sidechaincompress="
        f"threshold=0.05:ratio=4:attack={attack_ms:g}:release={release_ms:g}:knee=2.828[ducked_bgm];"
    )

    # Mode 1 SFX pops join after ducking (they are not speech, so they must
    # not trigger the sidechain) and before loudnorm/limiter.
    sfx_chain = build_sfx_pop_chain(sfx_times_sec or [], dur, sample_rate=sample_rate)
    if sfx_chain:
        mix_chain = (
            f"[clean_voice][ducked_bgm][sfx_pops]amix=inputs=3:duration=first:normalize=0[mixed];"
            f"[mixed]{ln_filter},{limiter}[master_out]"
        )
    else:
        mix_chain = (
            f"[clean_voice][ducked_bgm]amix=inputs=2:duration=first:normalize=0[mixed];"
            f"[mixed]{ln_filter},{limiter}[master_out]"
        )

    return voice_chain + bgm_chain + sfx_chain + mix_chain


def build_audio_filter_graph(voice_input_idx: int = 0, bgm_input_idx: int = 1) -> str:
    """
    Backward-compatible entrypoint for standalone audio filter graph generation
    from config/audio.json.
    """
    cfg = get_audio_config()
    vocal = cfg["vocal_chain"]
    comp = vocal["compressor"]
    master = cfg["mastering"]
    bgm = cfg["bgm_mixing"]

    voice_pre = (
        f"highpass=f={vocal['highpass_hz']},"
        f"afftdn=nr={vocal['denoise_nr_db']}:nf={vocal['denoise_floor_db']}:tn=1,"
        f"equalizer=f=300:width_type=o:width=1.5:g=-2.0,"
        f"equalizer=f={vocal['presence_eq_hz']}:width_type=o:width=1.2:g={vocal['presence_eq_gain_db']},"
        f"deesser=i={vocal['deesser']['intensity']}:f={vocal['deesser']['max_frequency_khz']},"
        f"acompressor=threshold={comp['threshold_db']}dB:ratio={comp['ratio']}:"
        f"attack={comp['attack_ms']}:release={comp['release_ms']}:makeup={comp['makeup_gain_db']}dB"
    )
    settings = {
        "integrated_lufs": master["integrated_lufs"],
        "true_peak_limit_dbfs": master["true_peak_limit_dbfs"],
        "lra_max": master["lra_max"],
        "sample_rate_hz": master["sample_rate_hz"],
    }
    return build_bgm_sidechain_mix_filter(
        voice_pre_filter=voice_pre,
        duration_sec=30.0,
        audio_settings=settings,
        bgm_cfg=bgm,
        bgm_gain_db=float(bgm.get("baseline_level_dbfs", -22.0)),
        voice_input_idx=voice_input_idx,
        bgm_input_idx=bgm_input_idx,
    )
