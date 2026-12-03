"""
Phase 4B Automated Test Suite
Tests: analysis_job and analysis_worker lifecycle additions for Phase 4B:
  - STATE_HIGHLIGHT_SCORING state definition and persistence
  - candidate_highlights_path serialization and deserialization in AnalysisCheckpoint
  - AnalysisJob.mark_paused() state transition and checkpoint update
  - AnalysisJob.mark_completed() with candidate_highlights_path
  - analysis_worker stdin command listener handling (cancel, pause, resume)
  - handle_flow_control function for pause and cancel handling
"""

import io
import json
import os
import sys
import threading
from pathlib import Path

import pytest

_REPO_ROOT = Path(__file__).resolve().parent.parent.parent
if str(_REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(_REPO_ROOT))

from scripts.intelligence.analysis_job import (
    AnalysisCheckpoint,
    AnalysisJob,
    cleanup_job_scratch,
    load_checkpoint,
    STATE_HIGHLIGHT_SCORING,
    STATE_PAUSED,
    STATE_COMPLETED,
    STATE_COMPLETED_EMPTY,
    STATE_PARTIAL,
    STATE_CANCELED,
)
from scripts.intelligence.analysis_worker import (
    _listen_for_commands,
    handle_flow_control,
    run,
    validate_candidate_ledger,
)


class TestPhase4BJobLifecycle:
    def test_state_highlight_scoring_constant(self):
        assert STATE_HIGHLIGHT_SCORING == "HIGHLIGHT_SCORING"

    def test_checkpoint_candidate_highlights_path_roundtrip(self):
        chk = AnalysisCheckpoint(
            job_id="job_p4b_001",
            vod_id="vod_p4b_001",
            vod_path="/tmp/test.mp4",
            total_chunks=3,
            status=STATE_HIGHLIGHT_SCORING,
            candidate_highlights_path="/path/to/candidate_highlights.json",
        )
        d = chk.to_dict()
        assert d["status"] == "HIGHLIGHT_SCORING"
        assert d["candidate_highlights_path"] == "/path/to/candidate_highlights.json"

        restored = AnalysisCheckpoint.from_dict(d)
        assert restored.status == STATE_HIGHLIGHT_SCORING
        assert restored.candidate_highlights_path == "/path/to/candidate_highlights.json"

    def test_checkpoint_defaults_candidate_highlights_path_to_none(self):
        # Backward compatibility with older checkpoints missing the field
        d = {
            "job_id": "job_legacy",
            "vod_id": "vod_legacy",
            "vod_path": "/tmp/legacy.mp4",
            "total_chunks": 1,
            "status": "COMPLETED",
        }
        restored = AnalysisCheckpoint.from_dict(d)
        assert restored.candidate_highlights_path is None

    def test_mark_paused_updates_state_and_checkpoint(self, tmp_path):
        job_dir = str(tmp_path / "job_pause_test")
        os.makedirs(job_dir, exist_ok=True)
        job = AnalysisJob(
            job_id="job_pause_test",
            vod_id="vod_001",
            vod_path="/tmp/fake.mp4",
            job_dir=job_dir,
            total_chunks=3,
        )
        assert job.checkpoint.status == "QUEUED"

        job.mark_paused()
        assert job.checkpoint.status == STATE_PAUSED

        # Check persisted checkpoint
        chk_file = Path(job_dir) / "checkpoint.json"
        assert chk_file.exists()
        chk_data = json.loads(chk_file.read_text(encoding="utf-8"))
        assert chk_data["status"] == STATE_PAUSED

    def test_mark_completed_persists_candidate_highlights_path(self, tmp_path):
        job_dir = str(tmp_path / "job_complete_test")
        os.makedirs(job_dir, exist_ok=True)
        job = AnalysisJob(
            job_id="job_complete_test",
            vod_id="vod_002",
            vod_path="/tmp/fake.mp4",
            job_dir=job_dir,
            total_chunks=5,
        )
        cand_path = str(tmp_path / "candidate_highlights.json")
        job.mark_completed(
            triage_ledger_path="/tmp/triage.json",
            candidate_count=1,
            candidate_highlights_path=cand_path,
        )
        assert job.checkpoint.status == STATE_COMPLETED
        assert job.checkpoint.candidate_highlights_path == cand_path

        chk_file = Path(job_dir) / "checkpoint.json"
        chk_data = json.loads(chk_file.read_text(encoding="utf-8"))
        assert chk_data["status"] == STATE_COMPLETED
        assert chk_data["candidate_highlights_path"] == cand_path

    def test_mark_completed_records_permitted_empty_results(self, tmp_path):
        job = AnalysisJob("job_empty", "vod_empty", "/tmp/fake.mp4", str(tmp_path), 1)
        job.mark_completed(triage_ledger_path="triage.json", candidate_count=0, candidate_highlights_path="candidates.json")
        assert job.checkpoint.status == STATE_COMPLETED_EMPTY
        assert job.checkpoint.candidate_count == 0

    def test_mark_partial_persists_reason_and_is_terminal(self, tmp_path):
        job_dir = str(tmp_path / "job_partial")
        os.makedirs(job_dir, exist_ok=True)
        job = AnalysisJob("job_partial", "vod_partial", "/tmp/fake.mp4", job_dir, 1)
        job.mark_partial("scoring failed", triage_ledger_path="triage.json")
        assert job.checkpoint.status == STATE_PARTIAL
        assert job.checkpoint.error_message == "scoring failed"
        assert load_checkpoint(job_dir).status == STATE_PARTIAL
        assert AnalysisJob.resume(job_dir) is None


def test_validate_candidate_ledger_accepts_valid_and_explicit_empty_results(tmp_path):
    path = tmp_path / "candidate_highlights.json"
    ledger = {
        "job_id": "job_valid",
        "vod_id": "vod_valid",
        "total_duration_sec": 60.0,
        "candidates": [{
            "candidate_id": "cand_1",
            "window_start_sec": 4.0,
            "window_end_sec": 18.0,
            "ranking_score": 0.7,
            "confidence": 0.8,
        }],
        "summary": {"total_candidates": 1},
    }
    path.write_text(json.dumps(ledger), encoding="utf-8")
    assert validate_candidate_ledger(str(path), job_id="job_valid", vod_id="vod_valid", duration_sec=60.0) == 1

    ledger["candidates"] = []
    ledger["summary"]["total_candidates"] = 0
    path.write_text(json.dumps(ledger), encoding="utf-8")
    assert validate_candidate_ledger(str(path), job_id="job_valid", vod_id="vod_valid", duration_sec=60.0) == 0


@pytest.mark.parametrize("mutation", [
    lambda data: data.update(job_id="job_other"),
    lambda data: data.update(vod_id="vod_other"),
    lambda data: data["summary"].update(total_candidates=2),
    lambda data: data["candidates"].append(dict(data["candidates"][0])),
    lambda data: data["candidates"][0].update(window_end_sec=61.0),
    lambda data: data["candidates"][0].update(confidence=float("nan")),
    lambda data: data["candidates"][0].update(ranking_score=1.1),
])
def test_validate_candidate_ledger_rejects_malformed_results(tmp_path, mutation):
    path = tmp_path / "candidate_highlights.json"
    ledger = {
        "job_id": "job_valid",
        "vod_id": "vod_valid",
        "total_duration_sec": 60.0,
        "candidates": [{
            "candidate_id": "cand_1",
            "window_start_sec": 4.0,
            "window_end_sec": 18.0,
            "ranking_score": 0.7,
            "confidence": 0.8,
        }],
        "summary": {"total_candidates": 1},
    }
    mutation(ledger)
    path.write_text(json.dumps(ledger), encoding="utf-8")
    with pytest.raises(ValueError):
        validate_candidate_ledger(str(path), job_id="job_valid", vod_id="vod_valid", duration_sec=60.0)
    with pytest.raises(ValueError, match="duration must be finite"):
        validate_candidate_ledger(str(path), job_id="job_valid", vod_id="vod_valid", duration_sec=float("nan"))

    def test_completed_job_cleanup_preserves_results_and_user_state(self, tmp_path):
        job_dir = tmp_path / "job_complete_preserve"
        job_dir.mkdir()
        preserved = (
            "checkpoint.json",
            "triage_ledger.json",
            "candidate_highlights.json",
            "worker_args.json",
            "review_state.json",
            "render_handoff.json",
        )
        for name in (*preserved, "audio_16k.wav", "partial.tmp"):
            (job_dir / name).write_text("data", encoding="utf-8")

        cleanup_job_scratch(str(job_dir), keep_checkpoint=True)

        assert all((job_dir / name).exists() for name in preserved)
        assert not (job_dir / "audio_16k.wav").exists()
        assert not (job_dir / "partial.tmp").exists()


class TestPhase4BWorkerCommandHandling:
    def test_listen_for_commands_pause_and_resume(self):
        cancel_event = threading.Event()
        pause_event = threading.Event()

        fake_stdin = io.StringIO(
            json.dumps({"command": "pause"}) + "\n" +
            json.dumps({"command": "resume"}) + "\n" +
            json.dumps({"command": "cancel"}) + "\n"
        )

        # Run listener in thread with fake stdin
        t = threading.Thread(
            target=_listen_for_commands,
            args=(cancel_event, pause_event, fake_stdin),
            daemon=True,
        )
        t.start()
        t.join(timeout=2.0)

        assert cancel_event.is_set()

    def test_handle_flow_control_cancellation(self, tmp_path):
        job_dir = str(tmp_path / "job_cancel_flow")
        os.makedirs(job_dir, exist_ok=True)
        job = AnalysisJob(
            job_id="job_cancel_flow",
            vod_id="vod_flow",
            vod_path="/tmp/fake.mp4",
            job_dir=job_dir,
            total_chunks=2,
        )
        cancel_event = threading.Event()
        pause_event = threading.Event()
        cancel_event.set()

        can_continue = handle_flow_control(cancel_event, pause_event, job)
        assert can_continue is False
        assert job.checkpoint.status == STATE_CANCELED

    def test_handle_flow_control_pause(self, tmp_path):
        job_dir = str(tmp_path / "job_pause_flow")
        os.makedirs(job_dir, exist_ok=True)
        job = AnalysisJob(
            job_id="job_pause_flow",
            vod_id="vod_flow",
            vod_path="/tmp/fake.mp4",
            job_dir=job_dir,
            total_chunks=2,
        )
        cancel_event = threading.Event()
        pause_event = threading.Event()
        pause_event.set()

        can_continue = handle_flow_control(cancel_event, pause_event, job)
        assert can_continue is False
        assert job.checkpoint.status == STATE_PAUSED

    def test_handle_flow_control_normal(self, tmp_path):
        job_dir = str(tmp_path / "job_normal_flow")
        os.makedirs(job_dir, exist_ok=True)
        job = AnalysisJob(
            job_id="job_normal_flow",
            vod_id="vod_flow",
            vod_path="/tmp/fake.mp4",
            job_dir=job_dir,
            total_chunks=2,
        )
        cancel_event = threading.Event()
        pause_event = threading.Event()

        can_continue = handle_flow_control(cancel_event, pause_event, job)
        assert can_continue is True
        assert job.checkpoint.status == "QUEUED"

    def test_run_rejects_resuming_canceled_checkpoint(self, tmp_path, capsys):
        job_id = "job_term_cancel"
        cache_root = str(tmp_path / "cache")
        job_dir = Path(cache_root) / job_id
        job_dir.mkdir(parents=True, exist_ok=True)
        chk_file = job_dir / "checkpoint.json"
        chk_file.write_text(
            json.dumps({
                "job_id": job_id,
                "vod_id": "vod_001",
                "vod_path": "/fake/vod.mp4",
                "status": "CANCELED",
                "total_chunks": 1,
            }),
            encoding="utf-8",
        )

        args = {
            "job_id": job_id,
            "vod_id": "vod_001",
            "vod_path": "/fake/vod.mp4",
            "duration_sec": 60.0,
            "has_audio": True,
            "has_video": True,
            "cache_root": cache_root,
            "model_dir": str(tmp_path / "models"),
        }

        run(args)

        captured = capsys.readouterr()
        lines = [json.loads(line) for line in captured.out.strip().split("\n") if line.strip()]
        assert len(lines) == 1
        assert lines[0]["event"] == "error"
        assert "Cannot resume job in terminal state: CANCELED" in lines[0]["data"]["message"]

    def test_run_rejects_resuming_completed_checkpoint(self, tmp_path, capsys):
        job_id = "job_term_completed"
        cache_root = str(tmp_path / "cache")
        job_dir = Path(cache_root) / job_id
        job_dir.mkdir(parents=True, exist_ok=True)
        chk_file = job_dir / "checkpoint.json"
        chk_file.write_text(
            json.dumps({
                "job_id": job_id,
                "vod_id": "vod_002",
                "vod_path": "/fake/vod.mp4",
                "status": "COMPLETED",
                "total_chunks": 1,
            }),
            encoding="utf-8",
        )

        args = {
            "job_id": job_id,
            "vod_id": "vod_002",
            "vod_path": "/fake/vod.mp4",
            "duration_sec": 60.0,
            "has_audio": True,
            "has_video": True,
            "cache_root": cache_root,
            "model_dir": str(tmp_path / "models"),
        }

        run(args)

        captured = capsys.readouterr()
        lines = [json.loads(line) for line in captured.out.strip().split("\n") if line.strip()]
        assert len(lines) == 1
        assert lines[0]["event"] == "error"
        assert "Cannot resume job in terminal state: COMPLETED" in lines[0]["data"]["message"]

    def test_run_fails_loudly_when_offline_whisper_unavailable(self, tmp_path, capsys, monkeypatch):
        from scripts.intelligence.coarse_analyzer import MultiModalTriageLedger

        job_id = "job_whisper_fail"
        cache_root = str(tmp_path / "cache")
        vod_path = tmp_path / "vod.mp4"
        vod_path.write_bytes(b"fake")
        job_dir = Path(cache_root) / job_id
        job_dir.mkdir(parents=True, exist_ok=True)
        wav_path = job_dir / "audio_16k.wav"
        wav_path.write_bytes(b"RIFF")

        real_exists = os.path.exists
        monkeypatch.setattr(
            "scripts.intelligence.analysis_worker.os.path.exists",
            lambda p: True if str(p).endswith("audio_16k.wav") else real_exists(p),
        )
        monkeypatch.setattr(
            "scripts.intelligence.analysis_worker.run_coarse_analysis",
            lambda **kwargs: MultiModalTriageLedger(duration_sec=10.0),
        )
        monkeypatch.setattr(
            "scripts.intelligence.analysis_worker._listen_for_commands",
            lambda *a, **k: None,
        )

        class BrokenWhisper:
            def __init__(self, *args, **kwargs):
                raise RuntimeError("offline cache missing")

        monkeypatch.setattr(
            "scripts.intelligence.whisper_transcriber.WhisperTranscriber",
            BrokenWhisper,
        )

        args = {
            "job_id": job_id,
            "vod_id": "vod_fail",
            "vod_path": str(vod_path),
            "duration_sec": 10.0,
            "has_audio": True,
            "has_video": False,
            "cache_root": cache_root,
            "model_dir": str(tmp_path / "models"),
        }
        run(args)

        captured = capsys.readouterr()
        lines = [json.loads(line) for line in captured.out.strip().split("\n") if line.strip()]
        errors = [m for m in lines if m.get("event") == "error"]
        assert len(errors) == 1
        assert "offline cache missing" in errors[0]["data"]["message"]
        chk = json.loads((job_dir / "checkpoint.json").read_text(encoding="utf-8"))
        assert chk["status"] == "FAILED"

    @pytest.mark.parametrize(
        ("scoring_fails", "expected_status", "expected_event"),
        [(True, STATE_PARTIAL, "partial"), (False, STATE_COMPLETED_EMPTY, "complete")],
    )
    def test_run_reports_candidate_failure_or_explicit_empty_success(
        self, tmp_path, capsys, monkeypatch, scoring_fails, expected_status, expected_event
    ):
        from types import SimpleNamespace
        from scripts.intelligence import analysis_worker, candidate_scorer, coarse_analyzer, timeline_integrator, visual_prober, window_clusterer

        job_id = f"job_result_{expected_status.lower()}"
        vod_id = "vod_result"
        cache_root = tmp_path / "cache"
        vod_path = tmp_path / "vod.mp4"
        vod_path.write_bytes(b"video")
        job_dir = cache_root / job_id

        class FakeVisualProber:
            def __init__(self, *args, **kwargs):
                pass

            def run(self, *args, **kwargs):
                return SimpleNamespace(to_dict=lambda: {})

        class FakeTimelineIntegrator:
            def __init__(self, *args, **kwargs):
                pass

            def integrate(self, **kwargs):
                return SimpleNamespace(vod_id=vod_id, duration_sec=10.0, missing_modalities=[])

        class FakeWindowClusterer:
            def cluster_and_window(self, timeline):
                return []

        class FailingCandidateScorer:
            def score_and_rank(self, *args, **kwargs):
                raise RuntimeError("candidate scorer unavailable")

        monkeypatch.setattr(analysis_worker, "run_coarse_analysis", lambda **kwargs: coarse_analyzer.MultiModalTriageLedger(duration_sec=10.0))
        monkeypatch.setattr(analysis_worker, "_listen_for_commands", lambda *args, **kwargs: None)
        monkeypatch.setattr(visual_prober, "VisualProber", FakeVisualProber)
        monkeypatch.setattr(timeline_integrator, "TimelineIntegrator", FakeTimelineIntegrator)
        monkeypatch.setattr(window_clusterer, "WindowClusterer", FakeWindowClusterer)
        if scoring_fails:
            monkeypatch.setattr(candidate_scorer, "CandidateScorer", FailingCandidateScorer)

        run({
            "job_id": job_id,
            "vod_id": vod_id,
            "vod_path": str(vod_path),
            "duration_sec": 10.0,
            "has_audio": False,
            "has_video": True,
            "cache_root": str(cache_root),
            "model_dir": str(tmp_path / "models"),
        })

        events = [json.loads(line) for line in capsys.readouterr().out.splitlines() if line.strip()]
        final_events = [event for event in events if event["event"] in {"complete", "partial"}]
        assert len(final_events) == 1
        assert final_events[0]["event"] == expected_event
        checkpoint = json.loads((job_dir / "checkpoint.json").read_text(encoding="utf-8"))
        assert checkpoint["status"] == expected_status
        if scoring_fails:
            assert "candidate scorer unavailable" in checkpoint["error_message"]
            assert not (job_dir / "candidate_highlights.json").exists()
        else:
            assert checkpoint["candidate_count"] == 0
            candidate_ledger = json.loads((job_dir / "candidate_highlights.json").read_text(encoding="utf-8"))
            assert candidate_ledger["job_id"] == job_id
            assert candidate_ledger["candidates"] == []

