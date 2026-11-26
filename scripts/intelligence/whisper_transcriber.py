"""
Faster-Whisper speech transcription adapter for Indonesian GTA V Roleplay audio.

Executes CTranslate2 INT8 transcription on CPU (capped at 4 threads).
Preserves segment metadata, word-level timestamps, and partial results on cancellation.
"""

import hashlib
import json
import os
from pathlib import Path
from typing import Callable, List, Optional, Tuple

import numpy as np

from scripts.intelligence.audio_models import (
    ALIGNMENT_ALIGNED,
    ALIGNMENT_UNCERTAIN,
    SpeechSegment,
    WordTiming,
)
from scripts.intelligence.data_models import ArtifactVerificationError

# Default Indonesian GTA RP prompt conditioning to bias model vocabulary
DEFAULT_RP_PROMPT = (
    "Percakapan GTA V Roleplay Indonesia: warga, polisi, rampok, senpi, sultan, "
    "tilang, komandan, paleto, bapak, bro, santai, tembak, cabut, gas."
)


def verify_model_directory(directory: str, manifest_path: str) -> bool:
    """Verify all model files in directory against a per-file SHA-256 manifest."""
    if not os.path.isfile(manifest_path):
        raise ArtifactVerificationError(f"Model manifest not found: {manifest_path}")

    with open(manifest_path, "r", encoding="utf-8") as fh:
        manifest = json.load(fh)

    for filename, expected_hash in manifest.items():
        file_path = os.path.join(directory, filename)
        if not os.path.isfile(file_path):
            raise ArtifactVerificationError(f"Missing model file: {file_path}")

        digest = hashlib.sha256()
        with open(file_path, "rb") as fh:
            while chunk := fh.read(1024 * 1024):
                digest.update(chunk)

        if digest.hexdigest().lower() != expected_hash.lower():
            raise ArtifactVerificationError(
                f"Model file digest mismatch for {filename}: "
                f"expected {expected_hash}, got {digest.hexdigest()}"
            )

    return True


class WhisperTranscriber:
    """
    Faster-Whisper speech transcriber with word alignment and cancellation support.
    """

    def __init__(
        self,
        model_size_or_path: str = "base",
        cpu_threads: int = 4,
        manifest_path: Optional[str] = None,
        model_instance: Optional[object] = None,
        initial_prompt: Optional[str] = None,
        local_files_only: bool = True,
    ):
        self.model_size_or_path = model_size_or_path
        self.cpu_threads = max(1, min(4, int(cpu_threads)))
        self.manifest_path = manifest_path
        self.initial_prompt = initial_prompt or DEFAULT_RP_PROMPT
        self.local_files_only = bool(local_files_only)

        # Allow injected model instance for testing/mocking
        if model_instance is not None:
            self.model = model_instance
        else:
            self._load_model()

    @staticmethod
    def resolve_local_model_target(model_size_or_path: str) -> str:
        """
        Prefer explicit directory or .side-cache/models/faster-whisper-<size>
        before falling back to HuggingFace local cache identifier.
        """
        if os.path.isdir(model_size_or_path):
            return model_size_or_path
        repo_root = Path(__file__).resolve().parent.parent.parent
        local_dir = repo_root / ".side-cache" / "models" / f"faster-whisper-{model_size_or_path}"
        if local_dir.is_dir() and (local_dir / "model.bin").is_file():
            return str(local_dir)
        return model_size_or_path

    def _load_model(self) -> None:
        """Initialize Faster-Whisper model offline on CPU with INT8 quantization."""
        target = self.resolve_local_model_target(self.model_size_or_path)
        if self.manifest_path and os.path.isdir(target):
            verify_model_directory(target, self.manifest_path)

        from faster_whisper import WhisperModel

        try:
            self.model = WhisperModel(
                target,
                device="cpu",
                compute_type="int8",
                cpu_threads=self.cpu_threads,
                local_files_only=self.local_files_only,
            )
        except Exception as exc:
            raise RuntimeError(
                f"Faster-Whisper model '{self.model_size_or_path}' failed to load offline "
                f"(local_files_only={self.local_files_only}). Populate a local CTranslate2 model "
                f"under .side-cache/models/faster-whisper-{self.model_size_or_path} or the local "
                f"HuggingFace hub cache before running analysis. Cause: {exc}"
            ) from exc

    def transcribe(
        self,
        audio: np.ndarray,
        start_offset_sec: float = 0.0,
        cancel_check: Optional[Callable[[], bool]] = None,
    ) -> Tuple[List[SpeechSegment], bool]:
        """Transcribe audio array and emit speech segments with word timings.

        Explicitly consumes the lazy segment generator, checking cancel_check()
        between segments.

        Returns:
            Tuple[List[SpeechSegment], bool]: (completed_segments, was_canceled)
        """
        if audio.ndim > 1:
            audio = audio.flatten()

        # Ensure float32 normalized [-1.0, 1.0]
        if audio.dtype != np.float32:
            audio = audio.astype(np.float32)

        # Invoke Faster-Whisper transcribe
        segments_gen, _info = self.model.transcribe(
            audio,
            language="id",
            initial_prompt=self.initial_prompt,
            word_timestamps=True,
            condition_on_previous_text=False,
            no_speech_threshold=0.6,
            compression_ratio_threshold=2.4,
            log_prob_threshold=-1.0,
        )

        completed_segments: List[SpeechSegment] = []
        was_canceled = False

        for seg in segments_gen:
            if cancel_check and cancel_check():
                was_canceled = True
                break

            text = str(getattr(seg, "text", "") or "").strip()
            if not text:
                continue

            avg_lp = float(getattr(seg, "avg_logprob", 0.0))
            no_speech = float(getattr(seg, "no_speech_prob", 0.0))
            if avg_lp < -1.1 or (no_speech >= 0.85 and avg_lp < -0.5):
                continue

            words: List[WordTiming] = []
            if getattr(seg, "words", None):
                for w in seg.words:
                    prob = float(getattr(w, "probability", 0.0))
                    status = (
                        ALIGNMENT_ALIGNED if prob >= 0.4 else ALIGNMENT_UNCERTAIN
                    )
                    words.append(
                        WordTiming(
                            word=str(w.word).strip(),
                            start_sec=round(start_offset_sec + float(w.start), 3),
                            end_sec=round(start_offset_sec + float(w.end), 3),
                            token_probability=round(prob, 4),
                            alignment_status=status,
                        )
                    )

            completed_segments.append(
                SpeechSegment(
                    start_sec=round(start_offset_sec + float(seg.start), 3),
                    end_sec=round(start_offset_sec + float(seg.end), 3),
                    text=text,
                    avg_logprob=round(avg_lp, 4),
                    no_speech_prob=round(no_speech, 4),
                    compression_ratio=round(float(seg.compression_ratio), 4),
                    words=words,
                )
            )

        return completed_segments, was_canceled
