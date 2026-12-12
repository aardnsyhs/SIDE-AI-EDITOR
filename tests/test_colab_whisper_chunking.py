"""Regression tests for single-segment <=30s Whisper transcription and notebook Cell 3 sync."""

from __future__ import annotations

import contextlib
import json
import wave
from pathlib import Path

import pytest

from worker.colab_pipeline import (
    DEFAULT_WHISPER_MODEL,
    WHISPER_MODELS,
    WHISPER_WINDOW_OVERLAP_SEC,
    WHISPER_WINDOW_SEC,
    build_speech_segments,
    clean_timed_words,
    transcribe_audio_windowed,
)


def _write_silence_wav(path: Path, duration_sec: float, sample_rate: int = 16000) -> None:
    n_frames = int(round(duration_sec * sample_rate))
    chunk = b"\x00\x00" * 16000
    with wave.open(str(path), "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sample_rate)
        remaining = n_frames
        while remaining > 0:
            take = min(remaining, 16000)
            wf.writeframes(chunk[: take * 2])
            remaining -= take


class _FakeCuda:
    def __init__(self, torch_owner) -> None:
        self._owner = torch_owner

    def is_available(self) -> bool:
        return True

    def reset_peak_memory_stats(self) -> None:
        self._owner.reset_peak_calls += 1
        self._owner.window_peak_bytes = self._owner.retained_cross_attn_bytes

    def max_memory_allocated(self) -> int:
        return self._owner.window_peak_bytes

    def memory_allocated(self) -> int:
        return self._owner.retained_cross_attn_bytes

    def empty_cache(self) -> None:
        self._owner.empty_cache_calls += 1
        self._owner.retained_cross_attn_bytes = 0


class _FakeTorch:
    def __init__(self) -> None:
        self.retained_cross_attn_bytes = 0
        self.window_peak_bytes = 0
        self.peak_retained_cross_attn_bytes = 0
        self.reset_peak_calls = 0
        self.empty_cache_calls = 0
        self.cuda = _FakeCuda(self)

    def inference_mode(self):
        return contextlib.nullcontext()


def test_transcribe_audio_windowed_bounds_memory_and_merges_overlap(tmp_path: Path) -> None:
    assert WHISPER_WINDOW_SEC <= 30.0
    assert WHISPER_WINDOW_SEC == 28.0
    assert WHISPER_WINDOW_OVERLAP_SEC == 2.0

    wav_path = tmp_path / "long_70s.wav"
    _write_silence_wav(wav_path, duration_sec=70.0)

    fake_torch = _FakeTorch()
    per_segment_attn_bytes = 820 * 1024 * 1024  # ~820 MiB for one <=28s segment

    call_durations: list[float] = []

    def fake_pipe(audio_input, **kwargs):
        assert kwargs["return_timestamps"] == "word"
        assert "chunk_length_s" not in kwargs
        arr = audio_input["array"]
        sr = audio_input["sampling_rate"]
        dur = len(arr) / sr
        call_durations.append(dur)

        fake_torch.retained_cross_attn_bytes += per_segment_attn_bytes
        fake_torch.window_peak_bytes = max(
            fake_torch.window_peak_bytes,
            fake_torch.retained_cross_attn_bytes,
        )
        fake_torch.peak_retained_cross_attn_bytes = max(
            fake_torch.peak_retained_cross_attn_bytes,
            fake_torch.retained_cross_attn_bytes,
        )

        win_idx = len(call_durations) - 1
        if win_idx == 0:
            return {
                "text": "halo dunia batas satu",
                "chunks": [
                    {"text": "halo", "timestamp": (1.0, 1.5)},
                    {"text": "dunia", "timestamp": (1.6, 2.1)},
                    {"text": "batas", "timestamp": (26.3, 26.8)},
                    {"text": "satu", "timestamp": (26.9, 27.4)},
                ],
            }
        if win_idx == 1:
            # Overlap duplicates at local 0.35s (~26.35s) and 0.95s (~26.95s), plus new word + tail overlap
            return {
                "text": "batas satu lanjut dua",
                "chunks": [
                    {"text": "batas", "timestamp": (0.35, 0.82)},
                    {"text": "satu", "timestamp": (0.95, 1.42)},
                    {"text": "lanjut", "timestamp": (15.0, 15.6)},
                    {"text": "dua", "timestamp": (26.2, 26.7)},
                ],
            }
        return {
            "text": "dua selesai",
            "chunks": [
                {"text": "dua", "timestamp": (0.22, 0.72)},
                {"text": "selesai", "timestamp": (10.0, 10.6)},
            ],
        }

    out = transcribe_audio_windowed(
        fake_pipe,
        wav_path,
        torch_module=fake_torch,
    )

    assert out["windows"] == 3
    assert len(call_durations) == 3
    assert all(d <= 28.01 for d in call_durations)
    assert fake_torch.reset_peak_calls == 3
    assert fake_torch.empty_cache_calls == 3
    assert fake_torch.peak_retained_cross_attn_bytes == per_segment_attn_bytes
    assert out["max_window_peak_bytes"] == per_segment_attn_bytes

    words = [w["word"] for w in out["word_items"]]
    assert words == ["halo", "dunia", "batas", "satu", "lanjut", "dua", "selesai"]

    timed_indexed = [(i, w) for i, w in enumerate(out["word_items"]) if w["start_sec"] is not None]
    cleaned = clean_timed_words(timed_indexed)
    seq = [w for _, w in cleaned]
    for prev, curr in zip(seq, seq[1:]):
        assert curr["start_sec"] > prev["start_sec"]
        assert curr["end_sec"] >= curr["start_sec"] + 0.01

    segments = build_speech_segments(seq)
    assert segments
    assert segments[-1]["words"][-1]["word"] == "selesai"
    assert segments[-1]["words"][-1]["start_sec"] > 60.0


def test_transcribe_audio_windowed_rejects_over_30s_window(tmp_path: Path) -> None:
    wav_path = tmp_path / "short.wav"
    _write_silence_wav(wav_path, duration_sec=5.0)
    with pytest.raises(ValueError, match="30.0"):
        transcribe_audio_windowed(lambda *_a, **_k: {}, wav_path, window_sec=60.0)


def test_notebook_cell3_synced_with_windowed_whisper() -> None:
    assert DEFAULT_WHISPER_MODEL == "large-v3"
    assert WHISPER_MODELS["large-v3"]["model_id"] == "openai/whisper-large-v3"
    nb = json.loads(Path("worker/SIDE-AI-EDITOR-Colab-v2.ipynb").read_text(encoding="utf-8"))
    cell3_src = "".join(nb["cells"][3]["source"])
    assert "WHISPER_WINDOW_SEC = 28.0" in cell3_src
    assert "def transcribe_audio_windowed(" in cell3_src
    assert "transcribe_audio_windowed(pipe, AUDIO_WAV, torch_module=torch)" in cell3_src
    assert "first_param.dtype != torch.float16" in cell3_src
    assert 'return_timestamps="word"' in cell3_src
