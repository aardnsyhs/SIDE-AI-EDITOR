"""
FFprobe wrapper for SIDE AI Video Editor.

Called from the Electron IPC layer for video validation.
Can also be used standalone:
  python src/app/server/probe.py <video_file>
"""

import json
import subprocess
import sys
from pathlib import Path


FFPROBE_TIMEOUT = 30  # seconds


def probe(file_path: str) -> dict:
    """
    Run ffprobe on file_path and return parsed stream/format metadata.
    Raises ValueError for invalid or unreadable files.
    Raises FileNotFoundError if ffprobe is not on PATH.
    """
    p = Path(file_path)
    if not p.exists():
        raise ValueError(f"File does not exist: {file_path}")
    if not p.is_file():
        raise ValueError(f"Path is not a file: {file_path}")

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
            timeout=FFPROBE_TIMEOUT,
        )
    except subprocess.TimeoutExpired:
        raise ValueError("ffprobe timed out")

    if result.returncode != 0:
        raise ValueError(f"ffprobe failed (exit {result.returncode}): {result.stderr.strip()}")

    try:
        raw = json.loads(result.stdout)
    except json.JSONDecodeError as e:
        raise ValueError(f"ffprobe returned invalid JSON: {e}")

    return _parse_meta(raw)


def _parse_meta(raw: dict) -> dict:
    streams = raw.get("streams", [])
    video = next((s for s in streams if s.get("codec_type") == "video"), None)
    audio = next((s for s in streams if s.get("codec_type") == "audio"), None)
    fmt = raw.get("format", {})

    if not video:
        raise ValueError("No video stream found in file")

    fps = None
    r_frame_rate = video.get("r_frame_rate") or video.get("avg_frame_rate")
    if r_frame_rate and "/" in r_frame_rate:
        n, d = r_frame_rate.split("/")
        n, d = int(n), int(d)
        if d != 0:
            fps = round(n / d, 2)

    return {
        "duration": float(fmt["duration"]) if "duration" in fmt else None,
        "width": video.get("width"),
        "height": video.get("height"),
        "fps": fps,
        "videoCodec": video.get("codec_name"),
        "audioCodec": audio.get("codec_name") if audio else None,
        "audioChannels": audio.get("channels") if audio else None,
        "audioSampleRate": int(audio["sample_rate"]) if audio and "sample_rate" in audio else None,
        "fileSize": int(fmt["size"]) if "size" in fmt else None,
        "formatName": fmt.get("format_name"),
    }


if __name__ == "__main__":
    if len(sys.argv) != 2:
        print("Usage: probe.py <video_file>", file=sys.stderr)
        sys.exit(1)
    try:
        meta = probe(sys.argv[1])
        print(json.dumps(meta, indent=2))
    except (ValueError, FileNotFoundError) as e:
        print(f"Error: {e}", file=sys.stderr)
        sys.exit(1)
