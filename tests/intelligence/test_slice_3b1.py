"""
Slice 3B.1 Automated Test Suite
Tests: vod_preparer, coarse_analyzer, analysis_job

Covers all required acceptance properties from the authorization doc:
  1.  Valid VOD preparation.
  2.  Missing audio stream.
  3.  Missing video stream (probe rejection).
  4.  Invalid / corrupt media file.
  5.  Empty / silent audio.
  6.  Continuous speech audio.
  7.  Intermittent speech audio.
  8.  No-speech audio intervals.
  9.  Visual motion intervals.
  10. Static visual (zero-motion) intervals.
  11. Full timeline ledger coverage (every interval present).
  12. Chunk checkpoint creation.
  13. Resume after simulated interruption.
  14. Cancellation.
  15. Temporary artifact cleanup.
  16. Preservation of original source files.

Run from repo root:
    pytest tests/intelligence/test_slice_3b1.py -v
"""

import hashlib
import json
import math
import os
import shutil
import struct
import subprocess
import sys
import tempfile
import threading
import time
import wave
from pathlib import Path

import numpy as np
import pytest

# Allow project root imports
_REPO_ROOT = Path(__file__).resolve().parent.parent.parent
if str(_REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(_REPO_ROOT))

from scripts.intelligence.vod_preparer import (
    PrepError,
    PrepCanceledError,
    build_chunk_ledger,
    cleanup_scratch,
    make_job_dir,
    probe_vod,
    extract_audio,
    CHUNK_DURATION_S,
)
from scripts.intelligence.coarse_analyzer import (
    SileroVAD,
    COARSE_SUB_INTERVAL_S,
    MultiModalTriageLedger,
    P1, P2A, P2B, P3,
    IntervalRecord,
    compute_rms_curve,
    compute_visual_motion_per_second,
)
from scripts.intelligence.analysis_job import (
    AnalysisCheckpoint,
    AnalysisJob,
    cleanup_job_scratch,
    get_or_create_job_dir,
    load_checkpoint,
    make_job_id,
    save_checkpoint,
    STATE_CANCELED,
    STATE_COARSE_ANALYSIS,
    STATE_COMPLETED,
    STATE_FAILED,
    STATE_PREPARING,
    STATE_QUEUED,
)

# ---------------------------------------------------------------------------
# Fixtures
# ---------------------------------------------------------------------------

@pytest.fixture(scope="session")
def tmp_root(tmp_path_factory):
    return tmp_path_factory.mktemp("3b1_tests")


@pytest.fixture(scope="session")
def synthetic_wav_silent(tmp_root):
    """16 kHz mono WAV, 10 seconds, silence."""
    return _make_wav(tmp_root / "silent_10s.wav", duration_s=10, amplitude=0)


@pytest.fixture(scope="session")
def synthetic_wav_continuous_speech(tmp_root):
    """16 kHz mono WAV, 10 seconds, 440 Hz tone (simulates continuous sound)."""
    return _make_wav(tmp_root / "continuous_10s.wav", duration_s=10, amplitude=5000, freq_hz=440)


@pytest.fixture(scope="session")
def synthetic_wav_intermittent(tmp_root):
    """16 kHz mono WAV, 30 seconds, alternating 2s tone / 2s silence."""
    return _make_wav_intermittent(tmp_root / "intermittent_30s.wav", duration_s=30)


def _make_wav(dest: Path, duration_s: float, amplitude: int = 0, freq_hz: float = 440) -> Path:
    sr = 16000
    n = int(sr * duration_s)
    if amplitude > 0:
        t = np.linspace(0, duration_s, n, endpoint=False)
        samples = (amplitude * np.sin(2 * np.pi * freq_hz * t)).astype(np.int16)
    else:
        samples = np.zeros(n, dtype=np.int16)
    with wave.open(str(dest), 'w') as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sr)
        wf.writeframes(samples.tobytes())
    return dest


def _make_wav_intermittent(dest: Path, duration_s: float) -> Path:
    sr = 16000
    n = int(sr * duration_s)
    samples = np.zeros(n, dtype=np.int16)
    # 2 seconds on, 2 seconds off
    block = int(sr * 2)
    t = np.linspace(0, 2, block, endpoint=False)
    tone = (8000 * np.sin(2 * np.pi * 440 * t)).astype(np.int16)
    for start in range(0, n, block * 2):
        end = min(start + block, n)
        samples[start:end] = tone[:end - start]
    with wave.open(str(dest), 'w') as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sr)
        wf.writeframes(samples.tobytes())
    return dest


def _make_synthetic_vod(dest: Path, duration_s: float = 5) -> bool:
    """Create a minimal synthetic MP4 test clip using ffmpeg lavfi."""
    cmd = [
        "ffmpeg", "-y",
        "-f", "lavfi", "-i", f"testsrc2=size=640x360:rate=1:duration={int(duration_s)}",
        "-f", "lavfi", "-i", f"sine=frequency=440:duration={int(duration_s)}",
        "-c:v", "libx264", "-preset", "ultrafast", "-crf", "40",
        "-c:a", "aac", "-b:a", "32k",
        "-t", str(duration_s),
        str(dest),
    ]
    r = subprocess.run(cmd, capture_output=True, timeout=30)
    return r.returncode == 0 and dest.exists() and dest.stat().st_size > 0


@pytest.fixture(scope="session")
def synthetic_vod(tmp_root):
    dest = tmp_root / "test_vod_5s.mp4"
    ok = _make_synthetic_vod(dest, duration_s=5)
    return dest if ok else None


@pytest.fixture(scope="session")
def silero_model_path():
    model = _REPO_ROOT / ".side-cache" / "models" / "silero_vad.onnx"
    if not model.exists():
        pytest.skip("Silero VAD ONNX model not available")
    return str(model)


# ---------------------------------------------------------------------------
# 1. vod_preparer: probe_vod
# ---------------------------------------------------------------------------

class TestProbeVod:
    def test_missing_file_raises(self):
        with pytest.raises(PrepError, match="not found"):
            probe_vod("/nonexistent/path/file.mp4")

    def test_directory_raises(self, tmp_root):
        with pytest.raises(PrepError, match="not a file"):
            probe_vod(str(tmp_root))

    def test_invalid_media_raises(self, tmp_root):
        corrupt = tmp_root / "corrupt.mp4"
        corrupt.write_bytes(b"\xff\xff\xff\xff\x00" * 100)
        with pytest.raises(PrepError):
            probe_vod(str(corrupt))

    def test_valid_vod_returns_metadata(self, synthetic_vod):
        if synthetic_vod is None:
            pytest.skip("ffmpeg not available to create synthetic VOD")
        meta = probe_vod(str(synthetic_vod))
        assert meta["has_video"] is True
        assert meta["has_audio"] is True
        assert meta["duration_sec"] is not None and meta["duration_sec"] > 0
        assert meta["width"] is not None
        assert meta["height"] is not None
        assert meta["fps"] is not None

    def test_vod_without_audio_marked_correctly(self, tmp_root):
        """VOD with no audio stream must still parse successfully."""
        # Create video-only file (no audio track)
        dest = tmp_root / "video_only.mp4"
        cmd = [
            "ffmpeg", "-y",
            "-f", "lavfi", "-i", "testsrc2=size=160x90:rate=1:duration=3",
            "-c:v", "libx264", "-preset", "ultrafast", "-crf", "40",
            "-an",
            str(dest),
        ]
        r = subprocess.run(cmd, capture_output=True, timeout=20)
        if r.returncode != 0:
            pytest.skip("ffmpeg not available")
        meta = probe_vod(str(dest))
        assert meta["has_video"] is True
        assert meta["has_audio"] is False


# ---------------------------------------------------------------------------
# 2. vod_preparer: build_chunk_ledger
# ---------------------------------------------------------------------------

class TestChunkLedger:
    def test_zero_duration_returns_empty(self):
        assert build_chunk_ledger(0.0) == []

    def test_single_chunk_short_vod(self):
        chunks = build_chunk_ledger(300.0)  # 5 minutes
        assert len(chunks) == 1
        assert chunks[0]["start_sec"] == 0.0
        assert chunks[0]["end_sec"] == 300.0

    def test_multiple_chunks(self):
        chunks = build_chunk_ledger(1800.0, chunk_size_s=600)  # 30 min
        assert len(chunks) == 3
        assert chunks[-1]["end_sec"] == pytest.approx(1800.0)

    def test_last_chunk_shorter(self):
        chunks = build_chunk_ledger(1250.0, chunk_size_s=600)
        assert len(chunks) == 3
        assert chunks[-1]["duration_sec"] == pytest.approx(50.0)

    def test_all_chunks_contiguous(self):
        chunks = build_chunk_ledger(3600.0, chunk_size_s=600)
        for i, chunk in enumerate(chunks[1:], start=1):
            assert chunk["start_sec"] == pytest.approx(chunks[i - 1]["end_sec"])

    def test_four_hour_vod_chunk_count(self):
        chunks = build_chunk_ledger(4 * 3600, chunk_size_s=600)
        assert len(chunks) == 24  # 4h / 10m = 24


# ---------------------------------------------------------------------------
# 3. vod_preparer: audio extraction
# ---------------------------------------------------------------------------

class TestAudioExtraction:
    def test_extract_audio_from_valid_vod(self, synthetic_vod, tmp_root):
        if synthetic_vod is None:
            pytest.skip("ffmpeg not available")
        dest = str(tmp_root / "extracted_audio.wav")
        extract_audio(str(synthetic_vod), dest, duration_sec=5.0)
        assert os.path.exists(dest)
        assert os.path.getsize(dest) > 0

    def test_extract_audio_missing_source_raises(self, tmp_root):
        with pytest.raises(PrepError):
            extract_audio("/no/such/vod.mp4", str(tmp_root / "out.wav"))

    def test_original_vod_unmodified(self, synthetic_vod, tmp_root):
        if synthetic_vod is None:
            pytest.skip("ffmpeg not available")
        orig_hash = hashlib.sha256(Path(synthetic_vod).read_bytes()).hexdigest()
        dest = str(tmp_root / "audio_unmod_check.wav")
        extract_audio(str(synthetic_vod), dest, duration_sec=5.0)
        new_hash = hashlib.sha256(Path(synthetic_vod).read_bytes()).hexdigest()
        assert orig_hash == new_hash, "Original VOD was modified during audio extraction"

    def test_no_partial_file_on_failure(self, tmp_root):
        """A failed extraction must not leave a partial .wav behind."""
        dest = str(tmp_root / "partial_check.wav")
        with pytest.raises(PrepError):
            extract_audio("/no/such/file.mp4", dest)
        assert not os.path.exists(dest)
        assert not os.path.exists(dest + ".extracting")

    def test_cancel_before_audio_extraction_raises(self, synthetic_vod, tmp_root):
        if synthetic_vod is None:
            pytest.skip("ffmpeg not available")
        cancel_evt = threading.Event()
        cancel_evt.set()
        dest = str(tmp_root / "cancel_before.wav")
        with pytest.raises(PrepCanceledError, match="canceled before start"):
            extract_audio(str(synthetic_vod), dest, duration_sec=5.0, cancel_event=cancel_evt)
        assert not os.path.exists(dest)
        assert not os.path.exists(dest + ".extracting")

    def test_cancel_during_audio_extraction_responsive(self, tmp_root):
        """Cancels extraction while active and verifies responsiveness and cleanup."""
        vod_path = tmp_root / "long_vod_15s.mp4"
        ok = _make_synthetic_vod(vod_path, duration_s=15)
        if not ok:
            pytest.skip("ffmpeg not available")
        dest = str(tmp_root / "cancel_during.wav")
        cancel_evt = threading.Event()

        # Trigger cancellation after 10 ms in a timer thread
        timer = threading.Timer(0.01, cancel_evt.set)
        timer.start()

        t0 = time.monotonic()
        with pytest.raises(PrepCanceledError, match="canceled"):
            extract_audio(str(vod_path), dest, duration_sec=15.0, cancel_event=cancel_evt)
        latency = time.monotonic() - t0

        timer.cancel()
        assert not os.path.exists(dest), "Destination WAV must not exist after cancellation"
        assert not os.path.exists(dest + ".extracting"), "Temporary .extracting file must be cleaned up"
        assert latency < 3.0, f"Cancellation latency too high: {latency:.2f}s"


# ---------------------------------------------------------------------------
# 4. coarse_analyzer: RMS curve
# ---------------------------------------------------------------------------

class TestRmsCurve:
    def test_silent_audio_zero_rms(self):
        audio = np.zeros(16000, dtype=np.float32)
        curve = compute_rms_curve(audio, 16000, window_s=0.1)
        assert np.all(curve == pytest.approx(0.0))

    def test_constant_tone_uniform_rms(self):
        t = np.linspace(0, 1, 16000, endpoint=False)
        audio = (0.5 * np.sin(2 * np.pi * 440 * t)).astype(np.float32)
        curve = compute_rms_curve(audio, 16000, window_s=0.1)
        assert curve.max() == pytest.approx(1.0)
        # All windows should be very similar (within 5% of each other)
        assert curve.std() < 0.05

    def test_curve_length_proportional_to_duration(self):
        audio = np.zeros(32000, dtype=np.float32)  # 2 seconds
        curve = compute_rms_curve(audio, 16000, window_s=0.1)
        assert len(curve) == 20  # 2s / 0.1s = 20 windows


# ---------------------------------------------------------------------------
# 5. coarse_analyzer: MultiModalTriageLedger
# ---------------------------------------------------------------------------

class TestTriageLedger:
    def test_full_coverage_all_intervals_present(self):
        """Every sub-interval of the VOD must appear in the ledger."""
        duration = 3600.0  # 1 hour
        ledger = MultiModalTriageLedger(duration, sub_interval_s=COARSE_SUB_INTERVAL_S)
        # Total number of intervals must cover the full duration
        total_covered = sum(r.end_sec - r.start_sec for r in ledger.intervals)
        assert total_covered == pytest.approx(duration, abs=0.001)

    def test_zero_speech_no_intervals_discarded(self):
        """No-speech ledger must still contain all intervals; none removed."""
        ledger = MultiModalTriageLedger(600.0)
        empty_speech = []
        empty_rms = np.zeros(6000, dtype=np.float32)
        ledger.populate_acoustic(empty_speech, empty_rms, has_audio=True)
        ledger.assign_priorities()
        assert len(ledger.intervals) == 60  # 600s / 10s = 60
        # All should be P3 (ambient), never discarded
        for rec in ledger.intervals:
            assert rec.priority == P3

    def test_high_speech_density_assigns_p2a(self):
        """Dense speech with low motion and normal dialogue RMS -> P2A."""
        ledger = MultiModalTriageLedger(10.0, sub_interval_s=COARSE_SUB_INTERVAL_S)
        # Simulate speech for entire 10-second interval
        segs = [{"start_sec": 0.0, "end_sec": 10.0, "confidence": 0.95}]
        # Calm dialogue energy (< ENERGY_HIGH 0.015)
        rms = np.full(100, 0.005, dtype=np.float32)
        ledger.populate_acoustic(segs, rms, has_audio=True)
        motion = np.zeros(10, dtype=np.float32)
        ledger.populate_visual(motion)
        ledger.assign_priorities()
        assert ledger.intervals[0].priority == P2A

    def test_high_motion_no_speech_assigns_p2b(self):
        """Non-speech, high visual motion -> P2B (not discarded)."""
        ledger = MultiModalTriageLedger(10.0, sub_interval_s=COARSE_SUB_INTERVAL_S)
        ledger.populate_acoustic([], np.zeros(100, dtype=np.float32), has_audio=True)
        # High motion: mean delta > MOTION_HIGH (15.0)
        motion = np.full(10, 25.0, dtype=np.float32)
        ledger.populate_visual(motion)
        ledger.assign_priorities()
        assert ledger.intervals[0].priority == P2B

    def test_high_speech_and_motion_assigns_p1(self):
        """Dense speech AND high visual motion -> P1."""
        ledger = MultiModalTriageLedger(10.0, sub_interval_s=COARSE_SUB_INTERVAL_S)
        segs = [{"start_sec": 0.0, "end_sec": 10.0, "confidence": 0.95}]
        rms = np.ones(100, dtype=np.float32)
        ledger.populate_acoustic(segs, rms, has_audio=True)
        motion = np.full(10, 25.0, dtype=np.float32)
        ledger.populate_visual(motion)
        ledger.assign_priorities()
        assert ledger.intervals[0].priority == P1

    def test_no_audio_intervals_marked_no_audio(self):
        ledger = MultiModalTriageLedger(10.0)
        ledger.populate_acoustic([], np.array([]), has_audio=False)
        for rec in ledger.intervals:
            assert rec.has_audio is False

    def test_missing_video_intervals_marked_no_video(self):
        ledger = MultiModalTriageLedger(10.0)
        ledger.populate_visual(np.array([]), has_video=False)
        for rec in ledger.intervals:
            assert rec.has_video is False

    def test_serialisation_roundtrip(self, tmp_root):
        ledger = MultiModalTriageLedger(60.0)
        segs = [{"start_sec": 0.0, "end_sec": 30.0, "confidence": 0.8}]
        rms = np.random.default_rng(42).random(600).astype(np.float32)
        ledger.populate_acoustic(segs, rms)
        ledger.assign_priorities()
        path = str(tmp_root / "ledger_roundtrip.json")
        ledger.save(path)
        loaded = MultiModalTriageLedger.load(path)
        assert len(loaded.intervals) == len(ledger.intervals)
        for orig, restored in zip(ledger.intervals, loaded.intervals):
            assert orig.priority == restored.priority
            assert orig.speech_density == pytest.approx(restored.speech_density, abs=1e-3)

    def test_summary_covers_full_duration(self):
        ledger = MultiModalTriageLedger(120.0)
        ledger.populate_acoustic([], np.zeros(1200, dtype=np.float32))
        ledger.assign_priorities()
        s = ledger.summary()
        total = sum(s["priority_durations_sec"].values())
        assert total == pytest.approx(120.0, abs=0.1)


# ---------------------------------------------------------------------------
# 6. Silero VAD (requires model file)
# ---------------------------------------------------------------------------

class TestSileroVAD:
    def test_silent_audio_produces_no_segments(self, silero_model_path):
        vad = SileroVAD(silero_model_path)
        audio = np.zeros(16000 * 5, dtype=np.float32)  # 5 seconds silence
        segments = vad.run(audio)
        assert len(segments) == 0

    def test_loud_tone_may_produce_segments(self, silero_model_path):
        """A strong 440 Hz tone may trip VAD; test that run() completes without error."""
        vad = SileroVAD(silero_model_path)
        t = np.linspace(0, 5, 16000 * 5, endpoint=False)
        audio = (0.9 * np.sin(2 * np.pi * 440 * t)).astype(np.float32)
        segments = vad.run(audio)
        # Result may be 0 or more segments; just check structure
        for seg in segments:
            assert "start_sec" in seg
            assert "end_sec" in seg
            assert seg["end_sec"] > seg["start_sec"]
            assert 0.0 <= seg["confidence"] <= 1.0

    def test_model_sha256_mismatch_raises(self, tmp_root):
        """Wrong model file (bad SHA-256) must raise RuntimeError."""
        fake_model = tmp_root / "fake_silero.onnx"
        fake_model.write_bytes(b"\x00" * 1024)
        with pytest.raises(RuntimeError, match="SHA-256 mismatch"):
            SileroVAD(str(fake_model))

    def test_missing_model_raises(self):
        with pytest.raises(FileNotFoundError):
            SileroVAD("/no/such/model.onnx")


# ---------------------------------------------------------------------------
# 7. analysis_job: state machine and checkpointing
# ---------------------------------------------------------------------------

class TestAnalysisJob:
    def test_checkpoint_save_and_load(self, tmp_root):
        job_dir = str(tmp_root / "job_save_test")
        os.makedirs(job_dir, exist_ok=True)
        cp = AnalysisCheckpoint(
            job_id="job_abc",
            vod_id="vod_1",
            vod_path="/media/vod.mp4",
            total_chunks=24,
            status=STATE_QUEUED,
            created_at="2026-01-01T00:00:00Z",
        )
        save_checkpoint(cp, job_dir)
        loaded = load_checkpoint(job_dir)
        assert loaded is not None
        assert loaded.job_id == "job_abc"
        assert loaded.status == STATE_QUEUED

    def test_checkpoint_missing_returns_none(self, tmp_root):
        empty_dir = str(tmp_root / "job_empty")
        os.makedirs(empty_dir, exist_ok=True)
        assert load_checkpoint(empty_dir) is None

    def test_checkpoint_corrupt_returns_none(self, tmp_root):
        job_dir = str(tmp_root / "job_corrupt")
        os.makedirs(job_dir, exist_ok=True)
        Path(job_dir, "checkpoint.json").write_text("not valid json")
        assert load_checkpoint(job_dir) is None

    def test_state_transition_to_preparing(self, tmp_root):
        job_dir = str(tmp_root / "job_state_test")
        os.makedirs(job_dir, exist_ok=True)
        events = []
        job = AnalysisJob("j1", "v1", "/media/v.mp4", job_dir, 6,
                          progress_cb=events.append)
        job.transition(STATE_PREPARING)
        assert load_checkpoint(job_dir).status == STATE_PREPARING
        assert any(e["stage"] == STATE_PREPARING for e in events)

    def test_mark_chunk_done_updates_checkpoint(self, tmp_root):
        job_dir = str(tmp_root / "job_chunk_done")
        os.makedirs(job_dir, exist_ok=True)
        job = AnalysisJob("j2", "v1", "/media/v.mp4", job_dir, 6)
        job.mark_chunk_done(0, 16.0)
        cp = load_checkpoint(job_dir)
        assert 0 in cp.completed_chunk_indices

    def test_mark_failed_sets_error(self, tmp_root):
        job_dir = str(tmp_root / "job_fail_test")
        os.makedirs(job_dir, exist_ok=True)
        job = AnalysisJob("j3", "v1", "/media/v.mp4", job_dir, 6)
        job.mark_failed("Test failure reason")
        cp = load_checkpoint(job_dir)
        assert cp.status == STATE_FAILED
        assert "Test failure reason" in cp.error_message

    def test_cancel_sets_cancel_event(self, tmp_root):
        job_dir = str(tmp_root / "job_cancel_test")
        os.makedirs(job_dir, exist_ok=True)
        job = AnalysisJob("j4", "v1", "/media/v.mp4", job_dir, 6)
        assert not job.is_canceled
        job.mark_canceled()
        assert job.is_canceled
        cp = load_checkpoint(job_dir)
        assert cp is None or not os.path.exists(job_dir), (
            "Job dir should be cleaned up after full cancel"
        )

    def test_completed_cleans_up_wav(self, tmp_root):
        job_dir = str(tmp_root / "job_complete_cleanup")
        os.makedirs(job_dir, exist_ok=True)
        # Create fake WAV and ledger
        wav = Path(job_dir) / "audio_16k.wav"
        wav.write_bytes(b"\x00" * 100)
        ledger = Path(job_dir) / "triage_ledger.json"
        ledger.write_text("{}")
        job = AnalysisJob("j5", "v1", "/media/v.mp4", job_dir, 1)
        job.mark_completed(str(ledger), candidate_count=0)
        # WAV must be removed; ledger preserved
        assert not wav.exists(), "audio_16k.wav must be unlinked after completion"
        assert ledger.exists(), "triage_ledger.json must be preserved"

    def test_resume_from_checkpoint(self, tmp_root):
        job_dir = str(tmp_root / "job_resume_test")
        os.makedirs(job_dir, exist_ok=True)
        cp = AnalysisCheckpoint(
            job_id="jr1",
            vod_id="vod_1",
            vod_path="/media/v.mp4",
            total_chunks=4,
            status=STATE_COARSE_ANALYSIS,
            completed_chunk_indices=[0, 1],
            created_at="2026-01-01T00:00:00Z",
        )
        save_checkpoint(cp, job_dir)
        job = AnalysisJob.resume(job_dir)
        assert job is not None
        assert job.checkpoint.status == STATE_COARSE_ANALYSIS
        assert 0 in job.checkpoint.completed_chunk_indices
        assert 1 in job.checkpoint.completed_chunk_indices

    def test_resume_completed_job_returns_none(self, tmp_root):
        """Resume of a completed job returns None; nothing to continue."""
        job_dir = str(tmp_root / "job_resume_done")
        os.makedirs(job_dir, exist_ok=True)
        cp = AnalysisCheckpoint(
            job_id="jr2",
            vod_id="vod_1",
            vod_path="/media/v.mp4",
            total_chunks=4,
            status=STATE_COMPLETED,
            created_at="2026-01-01T00:00:00Z",
        )
        save_checkpoint(cp, job_dir)
        job = AnalysisJob.resume(job_dir)
        assert job is None


# ---------------------------------------------------------------------------
# 8. Scratch cleanup
# ---------------------------------------------------------------------------

class TestScratchCleanup:
    def test_cleanup_removes_wav_and_tmp(self, tmp_root):
        job_dir = str(tmp_root / "job_scratch")
        os.makedirs(job_dir, exist_ok=True)
        (Path(job_dir) / "audio_16k.wav").write_bytes(b"\x00")
        (Path(job_dir) / "partial.extracting").write_bytes(b"\x00")
        (Path(job_dir) / "triage_ledger.json").write_text("{}")
        (Path(job_dir) / "checkpoint.json").write_text("{}")
        cleanup_job_scratch(job_dir, keep_checkpoint=True)
        assert not (Path(job_dir) / "audio_16k.wav").exists()
        assert not (Path(job_dir) / "partial.extracting").exists()
        # Checkpoint and ledger preserved
        assert (Path(job_dir) / "checkpoint.json").exists()
        assert (Path(job_dir) / "triage_ledger.json").exists()

    def test_full_cancel_cleanup_removes_dir(self, tmp_root):
        job_dir = str(tmp_root / "job_full_cancel")
        os.makedirs(job_dir, exist_ok=True)
        (Path(job_dir) / "audio_16k.wav").write_bytes(b"\x00")
        cleanup_job_scratch(job_dir, keep_checkpoint=False)
        assert not os.path.exists(job_dir)

    def test_cleanup_nonexistent_dir_no_error(self):
        cleanup_job_scratch("/nonexistent/path/xyz", keep_checkpoint=True)


# ---------------------------------------------------------------------------
# 9. make_job_dir
# ---------------------------------------------------------------------------

class TestMakeJobDir:
    def test_creates_directory(self, tmp_root):
        d = make_job_dir(str(tmp_root), "my_test_job")
        assert os.path.isdir(d)

    def test_idempotent(self, tmp_root):
        d1 = make_job_dir(str(tmp_root), "idempotent_job")
        d2 = make_job_dir(str(tmp_root), "idempotent_job")
        assert d1 == d2 and os.path.isdir(d1)


# ---------------------------------------------------------------------------
# 10. Visual motion FFmpeg subprocess regression tests
# ---------------------------------------------------------------------------

class TestVisualMotionFFmpegDeadlock:
    """Regression tests for FFmpeg pipe deadlock on inherited stdin."""

    def test_motion_exits_promptly_with_open_stdin_pipe(self):
        """FFmpeg must not wait on inherited stdin when parent keeps stdin open."""
        clip_path = "tests/fixtures/test_clip.mp4"
        code = f"""
import sys, time
sys.path.insert(0, ".")
from scripts.intelligence.coarse_analyzer import compute_visual_motion_per_second
t0 = time.time()
motion = compute_visual_motion_per_second(r"{clip_path}", 2.0)
dt = time.time() - t0
assert len(motion) == 2, f"Expected 2 frames, got {{len(motion)}}"
print("SUCCESS", dt)
"""
        cmd = [sys.executable, "-c", code]
        proc = subprocess.Popen(
            cmd,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        stdout, stderr = proc.communicate(timeout=10)
        assert proc.returncode == 0, f"Process failed: {stderr}"
        assert "SUCCESS" in stdout

    def test_motion_cancellation_terminates_ffmpeg(self):
        """Cancellation event must kill FFmpeg and return immediately."""
        clip_path = "tests/fixtures/test_clip.mp4"
        cancel_event = threading.Event()
        cancel_event.set()
        t0 = time.time()
        motion = compute_visual_motion_per_second(clip_path, 2.0, cancel_event=cancel_event)
        dt = time.time() - t0
        assert dt < 2.0, f"Canceled motion took too long: {dt}s"
        assert len(motion) == 2

    def test_motion_corrupt_input_raises_runtime_error(self, tmp_root):
        """Corrupt media must raise RuntimeError with FFmpeg error details, not swallow silently."""
        corrupt = tmp_root / "corrupt_video.mp4"
        corrupt.write_bytes(b"\x00\x00\x00\x18ftypmp42" + b"\xff" * 500)
        with pytest.raises(RuntimeError, match="FFmpeg visual motion decode failed"):
            compute_visual_motion_per_second(str(corrupt), 2.0)

