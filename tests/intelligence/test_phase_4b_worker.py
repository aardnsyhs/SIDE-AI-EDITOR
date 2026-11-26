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
    STATE_HIGHLIGHT_SCORING,
    STATE_PAUSED,
    STATE_COMPLETED,
    STATE_CANCELED,
)
from scripts.intelligence.analysis_worker import (
    _listen_for_commands,
    handle_flow_control,
    run,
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
            candidate_highlights_path=cand_path,
        )
        assert job.checkpoint.status == STATE_COMPLETED
        assert job.checkpoint.candidate_highlights_path == cand_path

        chk_file = Path(job_dir) / "checkpoint.json"
        chk_data = json.loads(chk_file.read_text(encoding="utf-8"))
        assert chk_data["status"] == STATE_COMPLETED
        assert chk_data["candidate_highlights_path"] == cand_path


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

