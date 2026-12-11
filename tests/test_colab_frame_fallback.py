"""Unit tests for the ffmpeg frame-extraction fallback (AV1 VODs OpenCV cannot decode).

Live failure 2026-12-10: a 317 MB AV1 VOD uploaded fine via chunked upload, Whisper
transcribed it, then Qwen frame extraction failed 0/5 because the native av1 decoder
bundled with opencv-python-headless fails on seek ("Missing Sequence Header").
The pipeline now falls back to the ffmpeg CLI (which decodes AV1 via dav1d) for any
timestamp OpenCV missed.
"""

from __future__ import annotations

import json
import shutil
import subprocess
from pathlib import Path

import pytest
from PIL import Image

from worker.colab_pipeline import (
    FRAME_H,
    FRAME_W,
    N_FRAMES,
    extract_frame_ffmpeg,
    fill_missing_frames,
    frame_outputs,
)

FIXTURE_DURATION = 5.0


@pytest.fixture(scope="module")
def mp4_video(tmp_path_factory: pytest.TempPathFactory) -> Path:
    if shutil.which("ffmpeg") is None:
        pytest.skip("ffmpeg CLI not on PATH")
    out = tmp_path_factory.mktemp("frames") / "testsrc.mp4"
    subprocess.run(
        [
            "ffmpeg",
            "-y",
            "-f",
            "lavfi",
            "-i",
            f"testsrc=duration={FIXTURE_DURATION}:size=320x240:rate=30",
            "-c:v",
            "libx264",
            "-pix_fmt",
            "yuv420p",
            str(out),
        ],
        check=True,
        capture_output=True,
        timeout=60,
    )
    return out


@pytest.fixture(scope="module")
def av1_video(tmp_path_factory: pytest.TempPathFactory) -> Path:
    if shutil.which("ffmpeg") is None:
        pytest.skip("ffmpeg CLI not on PATH")
    out = tmp_path_factory.mktemp("frames") / "testsrc_av1.webm"
    subprocess.run(
        [
            "ffmpeg",
            "-y",
            "-f",
            "lavfi",
            "-i",
            f"testsrc=duration={FIXTURE_DURATION}:size=320x240:rate=30",
            "-c:v",
            "libsvtav1",
            "-preset",
            "10",
            "-pix_fmt",
            "yuv420p",
            str(out),
        ],
        check=True,
        capture_output=True,
        timeout=120,
    )
    return out


def test_frame_outputs_geometry_and_hud_content() -> None:
    img = Image.new("RGB", (1920, 1080), (0, 0, 255))
    top = Image.new("RGB", (1920, 432), (255, 0, 0))
    img.paste(top, (0, 0))
    full, hud = frame_outputs(img)
    assert full.size == (FRAME_W, FRAME_H)
    assert hud.size == (FRAME_W, int(FRAME_H * 0.40))
    assert full.getpixel((480, 100)) == (255, 0, 0)
    assert full.getpixel((480, 400)) == (0, 0, 255)
    assert hud.getpixel((480, 100)) == (255, 0, 0)


def test_extract_frame_ffmpeg_mp4(mp4_video: Path) -> None:
    img = extract_frame_ffmpeg(mp4_video, 2.5)
    assert img is not None
    # Scaled to the Qwen input size inside ffmpeg, before PNG encode.
    assert img.size == (FRAME_W, FRAME_H)
    assert img.mode == "RGB"


def test_extract_frame_ffmpeg_av1_webm(av1_video: Path) -> None:
    # Exact live failure: OpenCV's bundled av1 decoder cannot seek this stream,
    # the ffmpeg CLI must still return a real frame.
    img = extract_frame_ffmpeg(av1_video, 2.5)
    assert img is not None
    assert img.size == (FRAME_W, FRAME_H)
    assert img.mode == "RGB"


def test_extract_frame_ffmpeg_missing_file(tmp_path: Path) -> None:
    assert extract_frame_ffmpeg(tmp_path / "tidak-ada.mp4", 1.0) is None


def test_extract_frame_ffmpeg_garbage_file(tmp_path: Path) -> None:
    junk = tmp_path / "junk.mp4"
    junk.write_text("bukan video", encoding="utf-8")
    assert extract_frame_ffmpeg(junk, 1.0) is None


def test_extract_frame_ffmpeg_timeout(mp4_video: Path) -> None:
    assert extract_frame_ffmpeg(mp4_video, 2.5, timeout_sec=0) is None


def test_fill_missing_frames_fills_all_via_ffmpeg(mp4_video: Path) -> None:
    target_times = [(i + 0.5) * FIXTURE_DURATION / N_FRAMES for i in range(N_FRAMES)]
    frames, hud_crops, frame_times = fill_missing_frames(mp4_video, [], [], [], target_times)
    assert len(frames) == N_FRAMES
    assert len(hud_crops) == N_FRAMES
    assert frame_times == [round(t, 2) for t in target_times]
    assert all(f.size == (FRAME_W, FRAME_H) for f in frames)
    assert all(h.size == (FRAME_W, int(FRAME_H * 0.40)) for h in hud_crops)


def test_fill_missing_frames_partial_keeps_order(mp4_video: Path) -> None:
    target_times = [(i + 0.5) * FIXTURE_DURATION / N_FRAMES for i in range(N_FRAMES)]
    first = Image.new("RGB", (FRAME_W, FRAME_H), (255, 0, 0))
    last = Image.new("RGB", (FRAME_W, FRAME_H), (0, 0, 255))
    first_hud = Image.new("RGB", (FRAME_W, int(FRAME_H * 0.40)), (255, 0, 0))
    last_hud = Image.new("RGB", (FRAME_W, int(FRAME_H * 0.40)), (0, 0, 255))
    frames, hud_crops, frame_times = fill_missing_frames(
        mp4_video,
        [first, last],
        [first_hud, last_hud],
        [round(target_times[0], 2), round(target_times[-1], 2)],
        target_times,
    )
    assert len(frames) == N_FRAMES
    assert frame_times == [round(t, 2) for t in target_times]
    assert frames[0].getpixel((0, 0)) == (255, 0, 0)
    assert frames[-1].getpixel((0, 0)) == (0, 0, 255)


def test_fill_missing_frames_noop_when_complete(mp4_video: Path) -> None:
    target_times = [(i + 0.5) * FIXTURE_DURATION / N_FRAMES for i in range(N_FRAMES)]
    frames = [Image.new("RGB", (FRAME_W, FRAME_H)) for _ in range(N_FRAMES)]
    hud_crops = [Image.new("RGB", (FRAME_W, int(FRAME_H * 0.40))) for _ in range(N_FRAMES)]
    frame_times = [round(t, 2) for t in target_times]
    out_frames, out_hud, out_times = fill_missing_frames(
        mp4_video, frames, hud_crops, frame_times, target_times
    )
    assert out_frames is frames
    assert out_hud is hud_crops
    assert out_times is frame_times


def test_notebook_cell4_has_ffmpeg_fallback() -> None:
    nb = json.loads(Path("worker/SIDE-AI-EDITOR-Colab-v2.ipynb").read_text(encoding="utf-8"))
    cell4_src = "".join(nb["cells"][4]["source"])
    assert "_extract_frame_ffmpeg" in cell4_src
    assert "target_times" in cell4_src
    assert "missing" in cell4_src
    assert "Hanya dapat" in cell4_src
    assert "timeout_sec=20" in cell4_src
    assert 'f"scale={FRAME_W}:{FRAME_H}"' in cell4_src
    assert "_OPENCV_UNDECODABLE_VIDEO_PATHS" in cell4_src
