"""
Slice 3B.2 Automated Test Suite.
Tests: data_models, audio_models, yamnet_classes, yamnet_classifier,
       p3_scanner, whisper_transcriber, detailed_analyzer.

Covers all required acceptance properties:
  1. Model provenance and checksum verification (passes real SHA-256, rejects placeholders).
  2. YAMNet class mapping, MID resolution, and taxonomy index sets.
  3. YAMNet input/output tensor contracts, windowing, and zero-padding.
  4. Temporal event aggregation and music confusion tagging.
  5. P3 scanning, partial window handling, and dynamic promotion.
  6. Faster-Whisper generator consumption, word timestamp conversion, and repeated-word preservation.
  7. Faster-Whisper mid-stream cancellation and partial-result preservation.
  8. Detailed analyzer multi-modal orchestration across priority tiers.
  9. Atomic checkpoint save, recovery, and incremental persistence.
  10. Cancellation recovery without result duplication.
  11. Compatibility with existing Slice 3B.1 triage ledgers.

Run from repo root:
    pytest tests/intelligence/test_slice_3b2.py -v
"""

import hashlib
import json
import os
import shutil
import sys
import tempfile
import wave
from pathlib import Path
from typing import List
from unittest.mock import MagicMock

import numpy as np
import pytest

# Allow project root imports
_REPO_ROOT = Path(__file__).resolve().parent.parent.parent
if str(_REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(_REPO_ROOT))

from scripts.intelligence.audio_models import (
    ALIGNMENT_ALIGNED,
    ALIGNMENT_UNCERTAIN,
    AcousticEvent,
    DetailedAnalysisEvidence,
    IntervalDetailedResult,
    P1_MULTIMODAL,
    P2A_DIALOGUE,
    P2B_SILENT_ACTION,
    P3_AMBIENT,
    SpeechSegment,
    WordTiming,
)
from scripts.intelligence.coarse_analyzer import (
    IntervalRecord,
    MultiModalTriageLedger,
    P1,
    P2A,
    P2B,
    P3,
)
from scripts.intelligence.data_models import (
    ArtifactVerificationError,
    DetailedCheckpoint,
    ModelProvenance,
    STATUS_CANCELED,
    STATUS_COMPLETED,
    STATUS_FAILED,
    STATUS_NOT_STARTED,
    STATUS_PARTIAL,
    is_placeholder_sha256,
    sha256_file,
)
from scripts.intelligence.detailed_analyzer import (
    AnalysisCanceledError,
    DetailedAnalyzer,
    SAMPLE_RATE,
    read_audio_slice,
)
from scripts.intelligence.p3_scanner import P3Scanner
from scripts.intelligence.whisper_transcriber import (
    WhisperTranscriber,
    verify_model_directory,
)
from scripts.intelligence.yamnet_classes import YAMNetClassMap
from scripts.intelligence.yamnet_classifier import (
    YAMNetClassifier,
    YAMNet_SAMPLE_RATE,
    YAMNet_WINDOW_SAMPLES,
    YAMNet_WINDOW_S,
)


# ---------------------------------------------------------------------------
# Fixtures
# ---------------------------------------------------------------------------

@pytest.fixture
def tmp_dir():
    d = tempfile.mkdtemp(prefix="side_test_3b2_")
    yield d
    shutil.rmtree(d, ignore_errors=True)


@pytest.fixture
def synthetic_wav_10s(tmp_dir):
    """10-second 16 kHz mono WAV file."""
    path = os.path.join(tmp_dir, "audio_10s.wav")
    t = np.linspace(0, 10, 10 * SAMPLE_RATE, endpoint=False)
    samples = (0.5 * np.sin(2 * np.pi * 440 * t) * 32767).astype(np.int16)
    with wave.open(path, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(SAMPLE_RATE)
        wf.writeframes(samples.tobytes())
    return path


# ---------------------------------------------------------------------------
# 1. TestModelProvenance
# ---------------------------------------------------------------------------

class TestModelProvenance:
    def test_valid_file_and_checksum_passes(self, tmp_dir):
        path = os.path.join(tmp_dir, "model.bin")
        content = b"valid_model_binary_weights_payload"
        with open(path, "wb") as fh:
            fh.write(content)

        digest = hashlib.sha256(content).hexdigest()
        prov = ModelProvenance(
            name="test_model",
            artifact_path=path,
            sha256_expected=digest,
            source_url="https://example.com/model.bin",
            license="Apache-2.0",
            runtime="test-runtime",
        )
        actual = prov.verify()
        assert actual == digest
        assert prov.verified_at_utc is not None

    def test_checksum_mismatch_raises_error(self, tmp_dir):
        path = os.path.join(tmp_dir, "model.bin")
        with open(path, "wb") as fh:
            fh.write(b"corrupted_bytes")

        prov = ModelProvenance(
            name="corrupted_model",
            artifact_path=path,
            sha256_expected="1111111111111111111111111111111111111111111111111111111111111111",
            source_url="https://example.com/model.bin",
            license="Apache-2.0",
            runtime="test-runtime",
        )
        with pytest.raises(ArtifactVerificationError, match="SHA-256 mismatch"):
            prov.verify()

    @pytest.mark.parametrize("bad_hash", [
        "0" * 64,
        "f" * 64,
        "PLACEHOLDER",
        "placeholder",
        "CHANGEME",
        "too_short",
        "not_a_hex_string_with_proper_characters_and_length_padding_here!",
    ])
    def test_placeholder_hash_rejected_before_loading(self, tmp_dir, bad_hash):
        path = os.path.join(tmp_dir, "model.bin")
        with open(path, "wb") as fh:
            fh.write(b"bytes")

        assert is_placeholder_sha256(bad_hash) is True
        prov = ModelProvenance(
            name="placeholder_model",
            artifact_path=path,
            sha256_expected=bad_hash,
            source_url="https://example.com/model.bin",
            license="Apache-2.0",
            runtime="test-runtime",
        )
        with pytest.raises(ArtifactVerificationError, match="expected SHA-256 is a placeholder"):
            prov.verify()

    def test_missing_file_raises_error(self):
        prov = ModelProvenance(
            name="missing_model",
            artifact_path="/nonexistent/model.bin",
            sha256_expected="a" * 64,
            source_url="https://example.com/model.bin",
            license="Apache-2.0",
            runtime="test-runtime",
        )
        with pytest.raises(ArtifactVerificationError, match="not found"):
            prov.verify()


# ---------------------------------------------------------------------------
# 2. TestDetailedCheckpoint
# ---------------------------------------------------------------------------

class TestDetailedCheckpoint:
    def test_checkpoint_lifecycle_and_atomic_persistence(self, tmp_dir):
        cp = DetailedCheckpoint(job_id="job123", vod_id="vod456", total_units=5)
        assert cp.status == STATUS_NOT_STARTED

        cp.mark_unit_completed(0)
        assert cp.status == STATUS_PARTIAL
        assert cp.is_unit_done(0) is True
        assert cp.is_unit_done(1) is False

        cp.mark_unit_completed(1)
        cp.mark_unit_completed(2)
        cp.mark_unit_completed(3)
        cp.mark_unit_completed(4)
        assert cp.status == STATUS_COMPLETED

        # Save and reload
        save_path = cp.save(tmp_dir)
        assert os.path.isfile(save_path)
        assert not os.path.isfile(save_path + ".tmp")

        loaded = DetailedCheckpoint.load(tmp_dir)
        assert loaded is not None
        assert loaded.job_id == "job123"
        assert loaded.vod_id == "vod456"
        assert loaded.status == STATUS_COMPLETED
        assert loaded.completed_units == [0, 1, 2, 3, 4]

    def test_checkpoint_cancellation_and_failure(self, tmp_dir):
        cp = DetailedCheckpoint(job_id="jobA", vod_id="vodB", total_units=3)
        cp.mark_unit_completed(0)
        cp.mark_canceled(at_unit=1)
        assert cp.status == STATUS_CANCELED
        assert cp.canceled_at_unit == 1
        assert cp.is_canceled is True

        cp.save(tmp_dir)
        loaded = DetailedCheckpoint.load(tmp_dir)
        assert loaded.status == STATUS_CANCELED
        assert loaded.canceled_at_unit == 1


# ---------------------------------------------------------------------------
# 3. TestYAMNetClasses
# ---------------------------------------------------------------------------

class TestYAMNetClasses:
    def test_loads_521_classes(self):
        cm = YAMNetClassMap()
        assert len(cm) == 521

    def test_resolves_verified_gta_rp_mids(self):
        cm = YAMNetClassMap()
        gunshot = cm.get_by_mid("/m/032s66")
        assert gunshot is not None
        assert gunshot.index == 421
        assert gunshot.display_name == "Gunshot, gunfire"

        explosion = cm.get_by_mid("/m/014zdl")
        assert explosion is not None
        assert explosion.index == 420
        assert explosion.display_name == "Explosion"

        siren = cm.get_by_mid("/m/03kmc9")
        assert siren is not None
        assert siren.index == 390
        assert siren.display_name == "Siren"

        police = cm.get_by_mid("/m/04qvtq")
        assert police is not None
        assert police.index == 317
        assert police.display_name == "Police car (siren)"

        laughter = cm.get_by_mid("/m/01j3sz")
        assert laughter is not None
        assert laughter.index == 13
        assert laughter.display_name == "Laughter"

        screaming = cm.get_by_mid("/m/03qc9zr")
        assert screaming is not None
        assert screaming.index == 11
        assert screaming.display_name == "Screaming"

        skid = cm.get_by_mid("/m/07rknqz")
        assert skid is not None
        assert skid.index == 306
        assert skid.display_name == "Skidding"

        squeal = cm.get_by_mid("/m/0h9mv")
        assert squeal is not None
        assert squeal.index == 307
        assert squeal.display_name == "Tire squeal"

        vg_music = cm.get_by_mid("/m/01z7dr")
        assert vg_music is not None
        assert vg_music.index == 267
        assert vg_music.display_name == "Video game music"

    def test_case_insensitive_name_lookup(self):
        cm = YAMNetClassMap()
        cls_obj = cm.get_by_name("gunshot, gunfire")
        assert cls_obj is not None
        assert cls_obj.index == 421


# ---------------------------------------------------------------------------
# 4. TestYAMNetClassifier
# ---------------------------------------------------------------------------

class TestYAMNetClassifier:
    def test_short_audio_zero_padded(self):
        # 0.5s audio (8000 samples < 15360)
        short_audio = np.ones(8000, dtype=np.float32)

        def mock_predict(x: np.ndarray) -> np.ndarray:
            assert len(x) == YAMNet_WINDOW_SAMPLES
            res = np.zeros(521, dtype=np.float32)
            res[421] = 0.8  # Gunshot
            return res

        clf = YAMNetClassifier(predict_fn=mock_predict)
        frames = clf.classify_frames(short_audio, start_offset_sec=10.0)
        assert len(frames) == 1
        assert frames[0][0] == 10.0
        assert frames[0][1] == round(10.0 + YAMNet_WINDOW_S, 3)

        events = clf.classify_audio(short_audio, start_offset_sec=10.0)
        assert len(events) == 1
        assert events[0].display_name == "Gunshot, gunfire"
        assert events[0].peak_score == 0.8

    def test_temporal_aggregation_merges_consecutive_frames(self):
        # 2.0s audio produces 3 frames (0.0-0.96, 0.48-1.44, 0.96-1.92)
        audio = np.zeros(int(2.0 * YAMNet_SAMPLE_RATE), dtype=np.float32)

        def mock_predict(x: np.ndarray) -> np.ndarray:
            res = np.zeros(521, dtype=np.float32)
            res[317] = 0.7  # Police car siren across all frames
            return res

        clf = YAMNetClassifier(predict_fn=mock_predict)
        events = clf.classify_audio(audio, start_offset_sec=5.0)

        # Consecutive detections should merge into 1 event spanning the entire duration
        assert len(events) == 1
        assert events[0].display_name == "Police car (siren)"
        assert events[0].frame_count == 4
        assert events[0].start_sec == 5.0
        assert events[0].end_sec > 6.9

    def test_music_confusion_flagging(self):
        audio = np.zeros(int(1.0 * YAMNet_SAMPLE_RATE), dtype=np.float32)

        def mock_predict(x: np.ndarray) -> np.ndarray:
            res = np.zeros(521, dtype=np.float32)
            res[421] = 0.42  # Gunshot near threshold (< 0.50)
            res[267] = 0.85  # Video game music dominant (>= 0.60)
            return res

        clf = YAMNetClassifier(predict_fn=mock_predict)
        events = clf.classify_audio(audio)
        assert len(events) == 1
        assert events[0].display_name == "Gunshot, gunfire"
        assert events[0].review_required is True


# ---------------------------------------------------------------------------
# 5. TestP3Scanner
# ---------------------------------------------------------------------------

class TestP3Scanner:
    def test_quiet_ambient_not_promoted(self):
        audio = np.zeros(int(10.0 * YAMNet_SAMPLE_RATE), dtype=np.float32)

        def mock_predict(x: np.ndarray) -> np.ndarray:
            return np.zeros(521, dtype=np.float32)

        clf = YAMNetClassifier(predict_fn=mock_predict)
        scanner = P3Scanner(clf)
        res = scanner.scan_interval(0, 0.0, 10.0, audio)

        assert res.promoted is False
        assert res.promoted_to_priority is None
        assert len(res.acoustic_events) == 0

    def test_gunshot_in_ambient_triggers_promotion(self):
        audio = np.zeros(int(10.0 * YAMNet_SAMPLE_RATE), dtype=np.float32)

        def mock_predict(x: np.ndarray) -> np.ndarray:
            res = np.zeros(521, dtype=np.float32)
            res[421] = 0.82  # Gunshot >= 0.45
            return res

        clf = YAMNetClassifier(predict_fn=mock_predict)
        scanner = P3Scanner(clf)
        res = scanner.scan_interval(1, 10.0, 20.0, audio)

        assert res.promoted is True
        assert res.promoted_to_priority == P1_MULTIMODAL
        assert len(res.acoustic_events) == 1
        assert res.acoustic_events[0].display_name == "Gunshot, gunfire"

    def test_siren_in_ambient_triggers_promotion(self):
        audio = np.zeros(int(10.0 * YAMNet_SAMPLE_RATE), dtype=np.float32)

        def mock_predict(x: np.ndarray) -> np.ndarray:
            res = np.zeros(521, dtype=np.float32)
            res[390] = 0.65  # Siren >= 0.50
            return res

        clf = YAMNetClassifier(predict_fn=mock_predict)
        scanner = P3Scanner(clf)
        res = scanner.scan_interval(2, 20.0, 30.0, audio)

        assert res.promoted is True
        assert res.promoted_to_priority == P1_MULTIMODAL
        assert res.acoustic_events[0].display_name == "Siren"


# ---------------------------------------------------------------------------
# 6. TestWhisperTranscriber
# ---------------------------------------------------------------------------

class TestWhisperTranscriber:
    def test_generator_consumption_and_word_timing_conversion(self):
        class MockWord:
            def __init__(self, word, start, end, prob):
                self.word = word
                self.start = start
                self.end = end
                self.probability = prob

        class MockSegment:
            def __init__(self, text, start, end, words):
                self.text = text
                self.start = start
                self.end = end
                self.avg_logprob = -0.25
                self.no_speech_prob = 0.02
                self.compression_ratio = 1.15
                self.words = words

        mock_words = [
            MockWord("polisi", 0.5, 1.2, 0.95),
            MockWord("datang", 1.3, 1.9, 0.35),  # probability < 0.4 -> UNCERTAIN
        ]
        mock_segs = [MockSegment("polisi datang", 0.5, 1.9, mock_words)]

        mock_model = MagicMock()
        mock_model.transcribe.return_value = (iter(mock_segs), None)

        transcriber = WhisperTranscriber(model_instance=mock_model)
        audio = np.zeros(16000 * 2, dtype=np.float32)
        segments, canceled = transcriber.transcribe(audio, start_offset_sec=100.0)

        assert canceled is False
        assert len(segments) == 1
        seg = segments[0]
        assert seg.text == "polisi datang"
        assert seg.start_sec == 100.5
        assert seg.end_sec == 101.9
        assert len(seg.words) == 2

        assert seg.words[0].word == "polisi"
        assert seg.words[0].start_sec == 100.5
        assert seg.words[0].alignment_status == ALIGNMENT_ALIGNED

        assert seg.words[1].word == "datang"
        assert seg.words[1].alignment_status == ALIGNMENT_UNCERTAIN

    def test_repeated_words_preserved(self):
        class MockWord:
            def __init__(self, word, start, end):
                self.word = word
                self.start = start
                self.end = end
                self.probability = 0.9

        class MockSegment:
            def __init__(self):
                self.text = "cabut cabut cabut"
                self.start = 0.0
                self.end = 1.5
                self.avg_logprob = -0.1
                self.no_speech_prob = 0.0
                self.compression_ratio = 1.0
                self.words = [
                    MockWord("cabut", 0.0, 0.4),
                    MockWord("cabut", 0.5, 0.9),
                    MockWord("cabut", 1.0, 1.4),
                ]

        mock_model = MagicMock()
        mock_model.transcribe.return_value = (iter([MockSegment()]), None)

        transcriber = WhisperTranscriber(model_instance=mock_model)
        segments, _ = transcriber.transcribe(np.zeros(16000, dtype=np.float32))
        assert len(segments[0].words) == 3
        assert [w.word for w in segments[0].words] == ["cabut", "cabut", "cabut"]

    def test_cancellation_mid_generator_preserves_completed_segments(self):
        class MockSegment:
            def __init__(self, text, start, end):
                self.text = text
                self.start = start
                self.end = end
                self.avg_logprob = -0.2
                self.no_speech_prob = 0.0
                self.compression_ratio = 1.0
                self.words = []

        # 3 segments in generator
        gen_items = [
            MockSegment("segment 1", 0.0, 2.0),
            MockSegment("segment 2", 2.0, 4.0),
            MockSegment("segment 3", 4.0, 6.0),
        ]
        mock_model = MagicMock()
        mock_model.transcribe.return_value = (iter(gen_items), None)

        # Cancel after 1st segment
        calls = 0

        def should_cancel():
            nonlocal calls
            calls += 1
            return calls > 1

        transcriber = WhisperTranscriber(model_instance=mock_model)
        segments, canceled = transcriber.transcribe(
            np.zeros(16000 * 6, dtype=np.float32), cancel_check=should_cancel
        )

        assert canceled is True
        assert len(segments) == 1
        assert segments[0].text == "segment 1"


# ---------------------------------------------------------------------------
# 7. TestDetailedAnalyzer Orchestration and Recovery
# ---------------------------------------------------------------------------

class TestDetailedAnalyzer:
    def test_full_orchestration_across_priorities(self, tmp_dir, synthetic_wav_10s):
        # Create triage ledger with 4 intervals covering P1, P2A, P2B, P3
        ledger = MultiModalTriageLedger(duration_sec=10.0)
        # Interval 0: P1 (0.0-2.5s)
        rec0 = IntervalRecord(0, 0.0, 2.5)
        rec0.priority = P1_MULTIMODAL
        # Interval 1: P2A (2.5-5.0s)
        rec1 = IntervalRecord(1, 2.5, 5.0)
        rec1.priority = P2A_DIALOGUE
        # Interval 2: P2B (5.0-7.5s)
        rec2 = IntervalRecord(2, 5.0, 7.5)
        rec2.priority = P2B_SILENT_ACTION
        # Interval 3: P3 (7.5-10.0s)
        rec3 = IntervalRecord(3, 7.5, 10.0)
        rec3.priority = P3_AMBIENT
        ledger.intervals = [rec0, rec1, rec2, rec3]

        # Mock Whisper
        mock_whisper = MagicMock()
        mock_whisper.transcribe.return_value = (
            [SpeechSegment(0.0, 1.0, "halo warga", -0.2, 0.01, 1.1, [])],
            False,
        )

        # Mock YAMNet
        def mock_predict(x: np.ndarray) -> np.ndarray:
            res = np.zeros(521, dtype=np.float32)
            res[421] = 0.6  # Gunshot
            return res

        yamnet = YAMNetClassifier(predict_fn=mock_predict)

        analyzer = DetailedAnalyzer(
            job_dir=tmp_dir,
            vod_id="vod_test",
            job_id="job_test",
            whisper_transcriber=mock_whisper,
            yamnet_classifier=yamnet,
        )

        evidence = analyzer.run(ledger, synthetic_wav_10s)
        assert evidence.status == STATUS_COMPLETED
        assert len(evidence.intervals) == 4

        # Interval 0 (P1): speech + acoustic
        assert len(evidence.intervals[0].speech_segments) > 0
        assert len(evidence.intervals[0].acoustic_events) > 0

        # Interval 1 (P2A): speech + acoustic
        assert len(evidence.intervals[1].speech_segments) > 0

        # Interval 2 (P2B): acoustic only (Whisper not invoked)
        assert len(evidence.intervals[2].acoustic_events) > 0

        # Interval 3 (P3): gunshot detected -> promoted to P1!
        assert evidence.intervals[3].promoted is True
        assert evidence.intervals[3].promoted_to_priority == P1_MULTIMODAL

        # Checkpoint should be completed
        cp = DetailedCheckpoint.load(tmp_dir)
        assert cp.status == STATUS_COMPLETED
        assert cp.completed_units == [0, 1, 2, 3]

    def test_resume_skips_completed_intervals(self, tmp_dir, synthetic_wav_10s):
        ledger = MultiModalTriageLedger(duration_sec=10.0)
        rec0 = IntervalRecord(0, 0.0, 5.0)
        rec0.priority = P1_MULTIMODAL
        rec1 = IntervalRecord(1, 5.0, 10.0)
        rec1.priority = P1_MULTIMODAL
        ledger.intervals = [rec0, rec1]

        # Seed checkpoint with unit 0 completed
        cp = DetailedCheckpoint("job_res", "vod_res", total_units=2)
        cp.mark_unit_completed(0)
        cp.save(tmp_dir)

        # Seed existing evidence with unit 0
        ev = DetailedAnalysisEvidence("vod_res", "job_res", total_duration_sec=10.0)
        ev.intervals = [
            IntervalDetailedResult(0, 0.0, 5.0, P1_MULTIMODAL, speech_segments=[])
        ]
        ev.save(os.path.join(tmp_dir, "detailed_evidence.json"))

        transcribe_calls = 0
        mock_whisper = MagicMock()

        def mock_transcribe(*args, **kwargs):
            nonlocal transcribe_calls
            transcribe_calls += 1
            return [], False

        mock_whisper.transcribe = mock_transcribe

        analyzer = DetailedAnalyzer(
            job_dir=tmp_dir,
            vod_id="vod_res",
            job_id="job_res",
            whisper_transcriber=mock_whisper,
        )

        final_ev = analyzer.run(ledger, synthetic_wav_10s)
        assert final_ev.status == STATUS_COMPLETED
        assert len(final_ev.intervals) == 2
        # Transcribe should only have been called ONCE (for interval 1, since 0 was skipped)
        assert transcribe_calls == 1

    def test_cancellation_preserves_partial_results(self, tmp_dir, synthetic_wav_10s):
        ledger = MultiModalTriageLedger(duration_sec=10.0)
        rec0 = IntervalRecord(0, 0.0, 5.0)
        rec0.priority = P1_MULTIMODAL
        rec1 = IntervalRecord(1, 5.0, 10.0)
        rec1.priority = P1_MULTIMODAL
        ledger.intervals = [rec0, rec1]

        # Cancel on unit 1
        call_count = 0

        def should_cancel():
            nonlocal call_count
            call_count += 1
            return call_count > 1

        mock_whisper = MagicMock()
        mock_whisper.transcribe.return_value = ([], False)

        analyzer = DetailedAnalyzer(
            job_dir=tmp_dir,
            vod_id="vod_cancel",
            job_id="job_cancel",
            whisper_transcriber=mock_whisper,
        )

        with pytest.raises(AnalysisCanceledError):
            analyzer.run(ledger, synthetic_wav_10s, cancel_check=should_cancel)

        # Evidence should be persisted with status CANCELED and unit 0 preserved
        ev = DetailedAnalysisEvidence.load(os.path.join(tmp_dir, "detailed_evidence.json"))
        assert ev.status == STATUS_CANCELED
        assert len(ev.intervals) == 1
        assert ev.intervals[0].interval_index == 0

        cp = DetailedCheckpoint.load(tmp_dir)
        assert cp.status == STATUS_CANCELED
        assert cp.is_unit_done(0) is True


# ---------------------------------------------------------------------------
# 8. TestSlice3B1Compatibility
# ---------------------------------------------------------------------------

class TestSlice3B1Compatibility:
    def test_interval_priority_enums_match(self):
        assert P1 == P1_MULTIMODAL
        assert P2A == P2A_DIALOGUE
        assert P2B == P2B_SILENT_ACTION
        assert P3 == P3_AMBIENT


# ---------------------------------------------------------------------------
# 9. TestLiveInferenceAndPipelineIntegration
# ---------------------------------------------------------------------------

class TestLiveInferenceAndPipelineIntegration:
    def test_live_yamnet_tflite_loads_and_infers(self):
        from scripts.intelligence.yamnet_classifier import create_default_yamnet_classifier
        clf = create_default_yamnet_classifier()
        assert clf.predict_fn is not None
        assert clf.provenance.verified_at_utc is not None
        # Tone at 440 Hz (0.975s = 15600 samples)
        t = np.linspace(0, 0.975, 15600, endpoint=False, dtype=np.float32)
        audio = 0.8 * np.sin(2 * np.pi * 440 * t)
        frames = clf.classify_frames(audio)
        assert len(frames) >= 1
        top_idx = int(np.argmax(frames[0][2]))
        # 495 is Sine wave in AudioSet
        assert top_idx == 495

    def test_analysis_job_detailed_evidence_path(self, tmp_dir):
        from scripts.intelligence.analysis_job import (
            AnalysisJob,
            STATE_DETAILED_ANALYSIS,
            STATE_COMPLETED_EMPTY,
            load_checkpoint,
        )
        job = AnalysisJob(
            job_id="job_live",
            vod_id="vod_live",
            vod_path="dummy.mp4",
            job_dir=tmp_dir,
            total_chunks=1,
        )
        job.transition(STATE_DETAILED_ANALYSIS, "detailed analysis")
        assert job.checkpoint.status == STATE_DETAILED_ANALYSIS

        job.mark_completed("triage.json", candidate_count=0, detailed_evidence_path="detailed_evidence.json")
        assert job.checkpoint.status == STATE_COMPLETED_EMPTY
        assert job.checkpoint.detailed_evidence_path == "detailed_evidence.json"

        reloaded = load_checkpoint(tmp_dir)
        assert reloaded.detailed_evidence_path == "detailed_evidence.json"


# ---------------------------------------------------------------------------
# 10. TestBlock2SpeechRecoveryAndOfflineFailClosed
# ---------------------------------------------------------------------------

class TestBlock2SpeechRecoveryAndOfflineFailClosed:
    def test_p2b_selective_speech_recovery_triggers_on_energy_and_promotes(self, tmp_dir, synthetic_wav_10s):
        ledger = MultiModalTriageLedger(duration_sec=10.0)
        # Active noisy P2B interval (Silero missed speech, but RMS energy is elevated)
        rec_loud = IntervalRecord(0, 0.0, 5.0)
        rec_loud.priority = P2B_SILENT_ACTION
        rec_loud.mean_rms = 0.08
        rec_loud.peak_rms = 0.35

        # Truly quiet P2B interval (high motion only, zero vocal energy)
        rec_quiet = IntervalRecord(1, 5.0, 10.0)
        rec_quiet.priority = P2B_SILENT_ACTION
        rec_quiet.mean_rms = 0.0
        rec_quiet.peak_rms = 0.0
        ledger.intervals = [rec_loud, rec_quiet]

        mock_whisper = MagicMock()
        mock_whisper.transcribe.return_value = (
            [SpeechSegment(0.5, 2.2, "minggir dulu warga", -0.45, 0.12, 1.1, [])],
            False,
        )

        analyzer = DetailedAnalyzer(
            job_dir=tmp_dir,
            vod_id="vod_p2b",
            job_id="job_p2b",
            whisper_transcriber=mock_whisper,
            yamnet_classifier=None,
        )
        evidence = analyzer.run(ledger, synthetic_wav_10s)

        assert mock_whisper.transcribe.call_count == 1
        assert len(evidence.intervals[0].speech_segments) == 1
        assert evidence.intervals[0].speech_segments[0].text == "minggir dulu warga"
        assert evidence.intervals[0].promoted is True
        assert evidence.intervals[0].promoted_to_priority == P1_MULTIMODAL
        assert len(evidence.intervals[1].speech_segments) == 0
        assert evidence.intervals[1].promoted is False

    def test_whisper_filters_low_confidence_hallucinations(self):
        class MockSeg:
            def __init__(self, text, start, end, avg_lp, no_speech):
                self.text = text
                self.start = start
                self.end = end
                self.avg_logprob = avg_lp
                self.no_speech_prob = no_speech
                self.compression_ratio = 1.1
                self.words = []

        mock_model = MagicMock()
        mock_model.transcribe.return_value = (
            iter([
                MockSeg("   ", 0.0, 0.5, -0.2, 0.01),
                MockSeg("noise hallucination", 0.5, 1.5, -1.6, 0.90),
                MockSeg("aman pak polisi", 2.0, 4.0, -0.55, 0.25),
            ]),
            None,
        )
        transcriber = WhisperTranscriber(model_instance=mock_model)
        segs, canceled = transcriber.transcribe(np.zeros(16000 * 5, dtype=np.float32))
        assert canceled is False
        assert len(segs) == 1
        assert segs[0].text == "aman pak polisi"

    def test_whisper_missing_offline_model_raises_explicit_error(self, tmp_dir):
        missing_model = os.path.join(tmp_dir, "missing-whisper-model")
        with pytest.raises(RuntimeError, match="failed to load offline"):
            WhisperTranscriber(model_size_or_path=missing_model, local_files_only=True)

