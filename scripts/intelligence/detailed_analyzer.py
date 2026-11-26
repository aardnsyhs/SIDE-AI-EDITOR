"""
Detailed Audio & Semantic Analysis Orchestrator (Slice 3B.2).

Consumes the coarse triage ledger (triage_ledger.json) and audio_16k.wav.
Orchestrates Faster-Whisper transcription and YAMNet acoustic event classification
across prioritized intervals, with atomic checkpointing and incremental persistence.
"""

import os
import wave
from typing import Callable, Dict, List, Optional

import numpy as np

from scripts.intelligence.audio_models import (
    DetailedAnalysisEvidence,
    IntervalDetailedResult,
    P1_MULTIMODAL,
    P2A_DIALOGUE,
    P2B_SILENT_ACTION,
    P3_AMBIENT,
)
from scripts.intelligence.coarse_analyzer import MultiModalTriageLedger
from scripts.intelligence.data_models import (
    STATUS_CANCELED,
    STATUS_COMPLETED,
    STATUS_FAILED,
    STATUS_NOT_STARTED,
    STATUS_PARTIAL,
    DetailedCheckpoint,
)
from scripts.intelligence.p3_scanner import P3Scanner
from scripts.intelligence.whisper_transcriber import WhisperTranscriber
from scripts.intelligence.yamnet_classifier import YAMNetClassifier

SAMPLE_RATE = 16000
EVIDENCE_FILENAME = "detailed_evidence.json"

# Selective recovery thresholds for P2B_SILENT_ACTION where Silero VAD yields
# false negatives under GTA V RP engine/music/game-audio noise.
P2B_SPEECH_RECOVERY_MIN_MEAN_RMS = 0.025
P2B_SPEECH_RECOVERY_MIN_PEAK_RMS = 0.10
P2B_VOCAL_CUE_MIN_SCORE = 0.25
VOCAL_EVENT_NAMES = {
    "speech",
    "conversation",
    "narration, monologue",
    "shout",
    "yell",
    "screaming",
    "laughter",
    "giggle",
    "snicker",
    "chuckle, chortle",
    "whispering",
}


def should_transcribe_p2b_interval(interval, acoustic_events: list) -> bool:
    """
    Determine selectively whether a P2B_SILENT_ACTION interval shows acoustic
    evidence of masked RP speech (elevated normalized RMS or vocal cues)
    rather than blindly transcribing every silent action interval.
    """
    mean_rms = float(getattr(interval, "mean_rms", 0.0) or 0.0)
    peak_rms = float(getattr(interval, "peak_rms", 0.0) or 0.0)
    if mean_rms >= P2B_SPEECH_RECOVERY_MIN_MEAN_RMS and peak_rms >= P2B_SPEECH_RECOVERY_MIN_PEAK_RMS:
        return True

    for ev in acoustic_events or []:
        name = str(getattr(ev, "display_name", "") or "").strip().lower()
        score = float(getattr(ev, "peak_score", 0.0) or 0.0)
        if name in VOCAL_EVENT_NAMES and score >= P2B_VOCAL_CUE_MIN_SCORE:
            return True

    return False


class AnalysisCanceledError(Exception):
    """Raised when detailed analysis is interrupted by cancellation request."""


def read_audio_slice(wav_path: str, start_sec: float, end_sec: float) -> np.ndarray:
    """Read a time slice from a 16 kHz mono 16-bit WAV file as float32 in [-1.0, 1.0]."""
    if not os.path.isfile(wav_path):
        raise FileNotFoundError(f"Audio file not found: {wav_path}")

    start_sample = max(0, int(start_sec * SAMPLE_RATE))
    end_sample = max(start_sample, int(end_sec * SAMPLE_RATE))
    num_samples = end_sample - start_sample

    with wave.open(wav_path, "rb") as wf:
        n_channels = wf.getnchannels()
        sampwidth = wf.getsampwidth()
        total_frames = wf.getnframes()

        if start_sample >= total_frames:
            return np.zeros(0, dtype=np.float32)

        read_count = min(num_samples, total_frames - start_sample)
        wf.setpos(start_sample)
        raw_bytes = wf.readframes(read_count)

    if sampwidth == 2:
        dtype = np.int16
        scale = 32768.0
    else:
        dtype = np.int16
        scale = 32768.0

    audio = np.frombuffer(raw_bytes, dtype=dtype).astype(np.float32) / scale
    if n_channels > 1:
        audio = audio.reshape(-1, n_channels).mean(axis=1)

    return audio


class DetailedAnalyzer:
    """
    Executes detailed audio and semantic analysis across coarse triage intervals.
    """

    def __init__(
        self,
        job_dir: str,
        vod_id: str,
        job_id: str,
        whisper_transcriber: Optional[WhisperTranscriber] = None,
        yamnet_classifier: Optional[YAMNetClassifier] = None,
        progress_cb: Optional[Callable[[dict], None]] = None,
    ):
        self.job_dir = job_dir
        self.vod_id = vod_id
        self.job_id = job_id
        self.whisper = whisper_transcriber
        self.yamnet = yamnet_classifier
        self.progress_cb = progress_cb
        self.p3_scanner = P3Scanner(self.yamnet) if self.yamnet else None

    def run(
        self,
        triage_ledger: MultiModalTriageLedger,
        wav_path: str,
        cancel_check: Optional[Callable[[], bool]] = None,
    ) -> DetailedAnalysisEvidence:
        """Execute detailed analysis across all ledger intervals with checkpointing."""
        total_units = len(triage_ledger.intervals)

        # 1. Load or initialize checkpoint
        checkpoint = DetailedCheckpoint.load(self.job_dir)
        if checkpoint is None or checkpoint.job_id != self.job_id:
            checkpoint = DetailedCheckpoint(
                job_id=self.job_id,
                vod_id=self.vod_id,
                total_units=total_units,
                unit_kind="ledger_interval",
            )
            checkpoint.save(self.job_dir)

        # 2. Load or initialize evidence ledger
        evidence_path = os.path.join(self.job_dir, EVIDENCE_FILENAME)
        if os.path.isfile(evidence_path):
            evidence = DetailedAnalysisEvidence.load(evidence_path)
            results_by_index: Dict[int, IntervalDetailedResult] = {
                res.interval_index: res for res in evidence.intervals
            }
        else:
            evidence = DetailedAnalysisEvidence(
                vod_id=self.vod_id,
                job_id=self.job_id,
                total_duration_sec=float(getattr(triage_ledger, "duration_sec", getattr(triage_ledger, "total_duration_s", 0.0))),
                status=STATUS_NOT_STARTED,
            )
            results_by_index = {}

        # 3. Iterate through intervals
        for idx, interval in enumerate(triage_ledger.intervals):
            # Check cancellation before unit
            if cancel_check and cancel_check():
                checkpoint.mark_canceled(at_unit=interval.index)
                checkpoint.save(self.job_dir)
                evidence.status = STATUS_CANCELED
                evidence.intervals = [results_by_index[k] for k in sorted(results_by_index.keys())]
                evidence.save(evidence_path)
                raise AnalysisCanceledError(f"Canceled before interval index {interval.index}")

            # Check if unit already completed in previous run
            if checkpoint.is_unit_done(interval.index) and interval.index in results_by_index:
                continue

            # Read audio slice for this interval
            audio_slice = read_audio_slice(wav_path, interval.start_sec, interval.end_sec)

            # Process according to priority tier
            try:
                res = self._process_interval(interval, audio_slice, cancel_check=cancel_check)
                results_by_index[interval.index] = res
                checkpoint.mark_unit_completed(interval.index)
            except AnalysisCanceledError:
                checkpoint.mark_canceled(at_unit=interval.index)
                checkpoint.save(self.job_dir)
                evidence.status = STATUS_CANCELED
                evidence.intervals = [results_by_index[k] for k in sorted(results_by_index.keys())]
                evidence.save(evidence_path)
                raise
            except Exception as exc:
                checkpoint.mark_unit_failed(interval.index, str(exc))
                results_by_index[interval.index] = IntervalDetailedResult(
                    interval_index=interval.index,
                    start_sec=interval.start_sec,
                    end_sec=interval.end_sec,
                    source_priority=interval.priority,
                    processing_status=STATUS_FAILED,
                    error_message=str(exc),
                )

            # Incremental persistence after each unit
            checkpoint.save(self.job_dir)
            evidence.status = checkpoint.status
            evidence.intervals = [results_by_index[k] for k in sorted(results_by_index.keys())]
            evidence.save(evidence_path)

            # Progress notification
            if self.progress_cb:
                pct = ((idx + 1) / total_units) * 100.0 if total_units > 0 else 100.0
                self.progress_cb(
                    {
                        "type": "progress",
                        "stage": "detailed_audio",
                        "percent": round(pct, 1),
                        "completed_units": len(checkpoint.completed_units),
                        "total_units": total_units,
                        "current_interval": interval.index,
                    }
                )

        # 4. Final summary calculation
        evidence.status = checkpoint.status
        evidence.summary = self._compute_summary(evidence.intervals)
        evidence.save(evidence_path)
        return evidence

    def _process_interval(
        self,
        interval,
        audio_slice: np.ndarray,
        cancel_check: Optional[Callable[[], bool]] = None,
    ) -> IntervalDetailedResult:
        """Process a single interval based on its source priority."""
        speech_segments = []
        acoustic_events = []
        promoted = False
        promoted_to = None

        priority = interval.priority

        if priority in (P1_MULTIMODAL, P2A_DIALOGUE):
            # Transcribe speech
            if self.whisper and len(audio_slice) > 0:
                speech_segments, canceled = self.whisper.transcribe(
                    audio_slice,
                    start_offset_sec=interval.start_sec,
                    cancel_check=cancel_check,
                )
                if canceled:
                    raise AnalysisCanceledError("Whisper transcription canceled mid-stream")

            # Classify acoustic events
            if self.yamnet and len(audio_slice) > 0:
                acoustic_events = self.yamnet.classify_audio(
                    audio_slice, start_offset_sec=interval.start_sec
                )

        elif priority == P2B_SILENT_ACTION:
            # Action scene: classify acoustic events (sirens, skids, gunshots)
            if self.yamnet and len(audio_slice) > 0:
                acoustic_events = self.yamnet.classify_audio(
                    audio_slice, start_offset_sec=interval.start_sec
                )

            # Selective RP speech recovery for intervals where Silero VAD missed
            # Indonesian dialogue under loud game/vehicle audio.
            if self.whisper and len(audio_slice) > 0 and should_transcribe_p2b_interval(interval, acoustic_events):
                speech_segments, canceled = self.whisper.transcribe(
                    audio_slice,
                    start_offset_sec=interval.start_sec,
                    cancel_check=cancel_check,
                )
                if canceled:
                    raise AnalysisCanceledError("Whisper transcription canceled mid-stream")
                if speech_segments:
                    promoted = True
                    promoted_to = P1_MULTIMODAL

        elif priority == P3_AMBIENT:
            # Low motion/quiet: scan acoustic events to see if promotion is warranted
            if self.p3_scanner and len(audio_slice) > 0:
                p3_res = self.p3_scanner.scan_interval(
                    interval.index, interval.start_sec, interval.end_sec, audio_slice
                )
                acoustic_events = p3_res.acoustic_events
                promoted = p3_res.promoted
                promoted_to = p3_res.promoted_to_priority

                # If promoted to multimodal action, trigger speech transcription
                if promoted and self.whisper:
                    speech_segments, canceled = self.whisper.transcribe(
                        audio_slice,
                        start_offset_sec=interval.start_sec,
                        cancel_check=cancel_check,
                    )
                    if canceled:
                        raise AnalysisCanceledError("Whisper transcription canceled mid-stream")

        # Compute speech duration for dialogue density
        total_speech_sec = sum(max(0.0, s.end_sec - s.start_sec) for s in speech_segments)
        interval_duration = max(0.001, interval.end_sec - interval.start_sec)
        dialogue_density = min(1.0, total_speech_sec / interval_duration)

        return IntervalDetailedResult(
            interval_index=interval.index,
            start_sec=interval.start_sec,
            end_sec=interval.end_sec,
            source_priority=priority,
            speech_segments=speech_segments,
            acoustic_events=acoustic_events,
            dialogue_density=round(dialogue_density, 4),
            promoted=promoted,
            promoted_to_priority=promoted_to,
            processing_status=STATUS_COMPLETED,
        )

    def _compute_summary(self, intervals: List[IntervalDetailedResult]) -> dict:
        total_segments = sum(len(i.speech_segments) for i in intervals)
        total_words = sum(sum(len(s.words) for s in i.speech_segments) for i in intervals)
        total_events = sum(len(i.acoustic_events) for i in intervals)
        promoted_count = sum(1 for i in intervals if i.promoted)

        event_types: Dict[str, int] = {}
        for i in intervals:
            for e in i.acoustic_events:
                event_types[e.display_name] = event_types.get(e.display_name, 0) + 1

        return {
            "total_intervals": len(intervals),
            "total_speech_segments": total_segments,
            "total_words": total_words,
            "total_acoustic_events": total_events,
            "promoted_intervals": promoted_count,
            "event_type_counts": event_types,
        }
