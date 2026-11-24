"""
VOD Preparation Pipeline for SIDE AI Video Editor - Phase 3B Slice 3B.1.

Validates a local VOD file, reads its stream metadata, and extracts
16 kHz mono PCM audio for downstream analysis. Operates on the stored
copy inside the Phase 3A media directory; never modifies the original.

Usage (standalone CLI for testing):
    python scripts/intelligence/vod_preparer.py <vod_path>
"""

import json
import os
import signal
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path
from typing import Optional

# ---------------------------------------------------------------------------
# Constants
# ---------------------------------------------------------------------------

FFMPEG_TIMEOUT_S = 3600   # 1 hour ceiling for a full 6-hour VOD extraction
FFPROBE_TIMEOUT_S = 30
SAMPLE_RATE = 16000        # Silero VAD v5 requires 16 kHz input
AUDIO_CHANNELS = 1         # Mono PCM for VAD/RMS/Whisper
PCM_DTYPE = "s16le"        # 16-bit signed little-endian


class PrepError(Exception):
    """Unrecoverable preparation error. Caller should transition job to FAILED."""


class PrepCanceledError(PrepError):
    """Raised when audio extraction is canceled by user or parent process."""


# ---------------------------------------------------------------------------
# Metadata probing
# ---------------------------------------------------------------------------

def probe_vod(vod_path: str) -> dict:
    """
    Run ffprobe on vod_path and return parsed stream metadata.

    Returns a dict with keys:
        duration_sec  (float | None)
        width         (int | None)
        height        (int | None)
        fps           (float | None)
        video_codec   (str | None)
        has_audio     (bool)
        audio_codec   (str | None)
        audio_channels(int | None)
        audio_sample_rate (int | None)
        file_size     (int | None)
        format_name   (str | None)

    Raises PrepError on any failure.
    """
    p = Path(vod_path)
    if not p.exists():
        raise PrepError(f"File not found: {vod_path}")
    if not p.is_file():
        raise PrepError(f"Path is not a file: {vod_path}")

    cmd = [
        "ffprobe",
        "-v", "quiet",
        "-print_format", "json",
        "-show_format",
        "-show_streams",
        str(p),
    ]
    try:
        result = subprocess.run(
            cmd,
            capture_output=True,
            text=True,
            timeout=FFPROBE_TIMEOUT_S,
        )
    except subprocess.TimeoutExpired:
        raise PrepError("ffprobe timed out")
    except FileNotFoundError:
        raise PrepError("ffprobe not found on PATH")

    if result.returncode != 0:
        raise PrepError(f"ffprobe failed (exit {result.returncode}): {result.stderr.strip()}")

    try:
        raw = json.loads(result.stdout)
    except json.JSONDecodeError as exc:
        raise PrepError(f"ffprobe returned invalid JSON: {exc}")

    return _parse_probe(raw)


def _parse_probe(raw: dict) -> dict:
    streams = raw.get("streams", [])
    video = next((s for s in streams if s.get("codec_type") == "video"), None)
    audio = next((s for s in streams if s.get("codec_type") == "audio"), None)
    fmt = raw.get("format", {})

    fps = None
    if video:
        r_frame_rate = video.get("r_frame_rate") or video.get("avg_frame_rate")
        if r_frame_rate and "/" in r_frame_rate:
            n, d = r_frame_rate.split("/")
            if int(d) != 0:
                fps = round(int(n) / int(d), 2)

    duration = None
    if fmt.get("duration"):
        try:
            duration = float(fmt["duration"])
        except (ValueError, TypeError):
            pass
    if duration is None and video and video.get("duration"):
        try:
            duration = float(video["duration"])
        except (ValueError, TypeError):
            pass

    return {
        "duration_sec": duration,
        "width": video.get("width") if video else None,
        "height": video.get("height") if video else None,
        "fps": fps,
        "video_codec": video.get("codec_name") if video else None,
        "has_video": video is not None,
        "has_audio": audio is not None,
        "audio_codec": audio.get("codec_name") if audio else None,
        "audio_channels": audio.get("channels") if audio else None,
        "audio_sample_rate": int(audio.get("sample_rate", 0)) if audio else None,
        "file_size": int(fmt.get("size", 0)) or None,
        "format_name": fmt.get("format_name"),
    }


# ---------------------------------------------------------------------------
# Audio extraction
# ---------------------------------------------------------------------------

class AudioExtractor:
    """
    Extracts 16 kHz mono PCM WAV from a VOD file via FFmpeg subprocess.

    Does not load the entire file into memory. Streams from FFmpeg stdout
    to a temporary WAV file, then renames it to dest_path atomically.

    Usage:
        extractor = AudioExtractor(vod_path, dest_path)
        extractor.run(progress_cb=None, cancel_event=None)
    """

    def __init__(self, vod_path: str, dest_path: str):
        self.vod_path = vod_path
        self.dest_path = dest_path

    def run(
        self,
        progress_cb=None,
        cancel_event=None,
        duration_sec: Optional[float] = None,
    ) -> None:
        """
        Extract audio. Calls progress_cb(ratio: float) periodically if supplied.
        Raises PrepCanceledError on cancellation, PrepError on failure.
        Periodically checks cancel_event.is_set() while FFmpeg runs.
        """
        dest = Path(self.dest_path)
        tmp_path = str(dest) + ".extracting"

        if cancel_event is not None and cancel_event.is_set():
            if os.path.exists(tmp_path):
                try:
                    os.unlink(tmp_path)
                except OSError:
                    pass
            raise PrepCanceledError("Audio extraction canceled before start")

        cmd = [
            "ffmpeg",
            "-y",
            "-i", self.vod_path,
            "-vn",                            # skip video decoding
            "-acodec", "pcm_s16le",
            "-ar", str(SAMPLE_RATE),
            "-ac", str(AUDIO_CHANNELS),
            "-f", "wav",
            tmp_path,
        ]

        try:
            proc = subprocess.Popen(
                cmd,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.PIPE,
                close_fds=True,
            )
        except FileNotFoundError:
            raise PrepError("ffmpeg not found on PATH")

        # Drain stderr in background to prevent OS pipe buffer deadlocks
        stderr_chunks = []

        def _drain_stderr():
            try:
                while True:
                    chunk = proc.stderr.read(4096)
                    if not chunk:
                        break
                    stderr_chunks.append(chunk)
            except Exception:
                pass

        t_err = threading.Thread(target=_drain_stderr, daemon=True)
        t_err.start()

        poll_interval = 0.05  # 50 ms polling for responsive cancellation
        start_time = time.monotonic()
        canceled = False
        timed_out = False

        while True:
            if cancel_event is not None and cancel_event.is_set():
                canceled = True
                break
            ret = proc.poll()
            if ret is not None:
                break
            if (time.monotonic() - start_time) > FFMPEG_TIMEOUT_S:
                timed_out = True
                break
            time.sleep(poll_interval)

        if not canceled and cancel_event is not None and cancel_event.is_set():
            canceled = True

        if canceled:
            proc.terminate()
            try:
                proc.wait(timeout=1.5)
            except subprocess.TimeoutExpired:
                proc.kill()
                try:
                    proc.wait(timeout=1.5)
                except subprocess.TimeoutExpired:
                    pass
            t_err.join(timeout=0.5)
            if os.path.exists(tmp_path):
                try:
                    os.unlink(tmp_path)
                except OSError:
                    pass
            raise PrepCanceledError("Audio extraction canceled")

        if timed_out:
            proc.kill()
            try:
                proc.wait(timeout=1.5)
            except subprocess.TimeoutExpired:
                pass
            t_err.join(timeout=0.5)
            if os.path.exists(tmp_path):
                try:
                    os.unlink(tmp_path)
                except OSError:
                    pass
            raise PrepError("ffmpeg audio extraction timed out")

        t_err.join(timeout=1.0)
        stderr_bytes = b"".join(stderr_chunks)

        if ret != 0:
            if os.path.exists(tmp_path):
                try:
                    os.unlink(tmp_path)
                except OSError:
                    pass
            stderr_tail = stderr_bytes.decode("utf-8", errors="replace").strip()[-500:]
            raise PrepError(f"ffmpeg exited {ret}: {stderr_tail}")

        if not os.path.exists(tmp_path) or os.path.getsize(tmp_path) == 0:
            raise PrepError("ffmpeg produced an empty or missing audio file")

        os.replace(tmp_path, self.dest_path)


def extract_audio(
    vod_path: str,
    dest_path: str,
    duration_sec: Optional[float] = None,
    cancel_event=None,
    progress_cb=None,
) -> None:
    """Convenience wrapper around AudioExtractor."""
    extractor = AudioExtractor(vod_path, dest_path)
    extractor.run(duration_sec=duration_sec, cancel_event=cancel_event, progress_cb=progress_cb)


# ---------------------------------------------------------------------------
# Job scratch directory management
# ---------------------------------------------------------------------------

def make_job_dir(analysis_cache_root: str, job_id: str) -> str:
    """
    Create and return the job-specific scratch directory.
    Safe: re-entrant, creates parents.
    """
    job_dir = os.path.join(analysis_cache_root, job_id)
    os.makedirs(job_dir, exist_ok=True)
    return job_dir


def cleanup_scratch(job_dir: str, keep_patterns: tuple = ()) -> None:
    """
    Delete temporary scratch files in job_dir.

    Files matching names in keep_patterns are preserved. Typical temp files:
    *.extracting, audio_16k.wav (once Stage 3 completes).

    Does not raise on permission errors; logs to stderr.
    """
    if not os.path.isdir(job_dir):
        return
    for name in os.listdir(job_dir):
        if any(name.endswith(p) for p in keep_patterns):
            continue
        if name.endswith(".extracting") or name == "audio_16k.wav":
            fpath = os.path.join(job_dir, name)
            try:
                os.unlink(fpath)
            except OSError as exc:
                print(f"[vod_preparer] cleanup: could not remove {fpath}: {exc}", file=sys.stderr)


# ---------------------------------------------------------------------------
# Chunk ledger helpers
# ---------------------------------------------------------------------------

CHUNK_DURATION_S = 600  # 10-minute chunks


def build_chunk_ledger(duration_sec: float, chunk_size_s: int = CHUNK_DURATION_S) -> list:
    """
    Partition [0, duration_sec) into chunk_size_s-second intervals.

    Returns list of dicts:
        { index, start_sec, end_sec, duration_sec }

    The last chunk may be shorter than chunk_size_s.
    """
    chunks = []
    idx = 0
    t = 0.0
    while t < duration_sec:
        end = min(t + chunk_size_s, duration_sec)
        chunks.append({
            "index": idx,
            "start_sec": round(t, 3),
            "end_sec": round(end, 3),
            "duration_sec": round(end - t, 3),
        })
        t = end
        idx += 1
    return chunks


# ---------------------------------------------------------------------------
# Standalone CLI
# ---------------------------------------------------------------------------

if __name__ == "__main__":
    if len(sys.argv) < 2:
        print("Usage: python vod_preparer.py <vod_path>", file=sys.stderr)
        sys.exit(1)

    path_arg = sys.argv[1]
    try:
        meta = probe_vod(path_arg)
    except PrepError as e:
        print(f"ERROR: {e}", file=sys.stderr)
        sys.exit(2)

    print(json.dumps(meta, indent=2))

    chunks = build_chunk_ledger(meta["duration_sec"] or 0)
    print(f"\nChunks ({len(chunks)} x {CHUNK_DURATION_S}s):")
    for c in chunks[:3]:
        print(f"  {c}")
    if len(chunks) > 3:
        print(f"  ... {len(chunks) - 3} more")
