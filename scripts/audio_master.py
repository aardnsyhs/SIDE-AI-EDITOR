"""
SIDE AI VIDEO EDITOR - Dialogue & BGM Audio Mastering Pipeline
Implements the vocal chain, local BGM validation, duration alignment,
adaptive speech-triggered sidechain BGM ducking (-18 to -24 dB relative
during speech with smooth recovery), and EBU R128 normalization targets.
"""

import json
import os
import re
import subprocess
import sys
from pathlib import Path
from typing import Optional

_BASE_DIR = str(Path(__file__).resolve().parent.parent)
if _BASE_DIR not in sys.path:
    sys.path.insert(0, _BASE_DIR)

from scripts.runtime_safety import configure_logging, decode_stderr_excerpt, run_subprocess

logger = configure_logging("side.audio_master")

ALLOWED_BGM_EXTENSIONS = {".mp3", ".wav", ".flac", ".aac", ".m4a", ".ogg", ".opus"}


def get_audio_config() -> dict:
    base_dir = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    with open(os.path.join(base_dir, "config", "audio.json"), "r", encoding="utf-8") as f:
        return json.load(f)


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


def measure_integrated_lufs(media_path: str, trim_start: float = 0.0, duration: Optional[float] = None, timeout_sec: int = 25) -> Optional[float]:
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
    voice_lufs: Optional[float],
    bgm_lufs: Optional[float],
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


def build_bgm_input_args(bgm_path: str, duration_sec: float, bgm_duration_sec: Optional[float] = None) -> list:
    """Build FFmpeg input flags that loop short BGM or trim long BGM cleanly to clip duration."""
    args = []
    if bgm_duration_sec is None or bgm_duration_sec < duration_sec:
        args.extend(["-stream_loop", "-1"])
    args.extend(["-t", f"{max(0.1, float(duration_sec)):.3f}", "-i", str(bgm_path)])
    return args


def build_bgm_sidechain_mix_filter(
    voice_pre_filter: str,
    duration_sec: float,
    audio_settings: dict,
    bgm_cfg: dict,
    bgm_gain_db: float = -18.0,
    measured_loudnorm: Optional[dict] = None,
    headroom_db: float = 0.45,
    voice_input_idx: int = 0,
    bgm_input_idx: int = 1,
    fade_in_sec: float = 0.5,
    fade_out_sec: float = 0.8,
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

    mix_chain = (
        f"[clean_voice][ducked_bgm]amix=inputs=2:duration=first:normalize=0[mixed];"
        f"[mixed]{ln_filter},{limiter}[master_out]"
    )

    return voice_chain + bgm_chain + mix_chain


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
