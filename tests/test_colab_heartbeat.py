"""Unit tests for the Colab pipeline heartbeat (M3) and snapshot provenance (m17).

M3: if the Colab pipeline process dies without writing stage `error`, the
desktop poller would run the full 60-min cap. A naive unchanged-updated_at
threshold is wrong because Qwen is quiet ~9 min during inference, so the
pipeline now stamps heartbeat_at on every write_progress call and a daemon
thread refreshes it at least every 60s while any stage runs.

m17: NOTEBOOK_COMMIT records local HEAD, not the pushed snapshot SHA. The
pipeline now also accepts --snapshot-commit / SNAPSHOT_COMMIT and records
both values plus a provenance label in the output manifest.
"""

from __future__ import annotations

import argparse
import json
import time
from datetime import UTC, datetime
from pathlib import Path

import pytest

from worker.colab_pipeline import (
    HEARTBEAT_INTERVAL_SEC,
    ProgressHeartbeat,
    _progress_path_for,
    _with_heartbeat,
    resolve_commit_provenance,
    resolve_snapshot_commit,
    write_progress,
)

REPO_ROOT = Path(__file__).resolve().parent.parent
NOTEBOOK_PATH = REPO_ROOT / "worker" / "SIDE-AI-EDITOR-Colab-v2.ipynb"


def _parse_iso(value: str) -> datetime:
    return datetime.strptime(value, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=UTC)


def _read_progress(path: Path) -> dict:
    return json.loads(path.read_text(encoding="utf-8"))


def _wait_until(predicate, timeout_sec: float = 3.0) -> bool:
    deadline = time.monotonic() + timeout_sec
    while time.monotonic() < deadline:
        if predicate():
            return True
        time.sleep(0.05)
    return predicate()


# ---------------------------------------------------------------------------
# M3: write_progress refreshes heartbeat_at
# ---------------------------------------------------------------------------


def test_write_progress_stamps_heartbeat_at(tmp_path: Path) -> None:
    progress = tmp_path / "progress.json"
    write_progress(progress, "transcribing", 15, "Running Whisper...")
    payload = _read_progress(progress)
    assert payload["stage"] == "transcribing"
    assert payload["percent"] == 15
    assert payload["updated_at"] == payload["heartbeat_at"]
    parsed = _parse_iso(payload["heartbeat_at"])
    assert abs((datetime.now(UTC) - parsed).total_seconds()) < 10


def test_write_progress_keeps_atomic_write(tmp_path: Path) -> None:
    progress = tmp_path / "progress.json"
    write_progress(progress, "done", 100, "Complete.")
    assert not progress.with_suffix(".json.tmp").exists()
    assert _read_progress(progress)["heartbeat_at"]


def test_write_progress_none_path_is_noop() -> None:
    write_progress(None, "done", 100, "No path, no crash.")


# ---------------------------------------------------------------------------
# M3: heartbeat thread updates heartbeat_at on schedule
# ---------------------------------------------------------------------------


def test_heartbeat_thread_updates_on_schedule(tmp_path: Path) -> None:
    progress = tmp_path / "progress.json"
    progress.write_text(
        json.dumps(
            {
                "stage": "analyzing",
                "percent": 55,
                "message": "Qwen inference (quiet for minutes)",
                "updated_at": "2020-01-01T00:00:00Z",
                "heartbeat_at": "2020-01-01T00:00:00Z",
            }
        ),
        encoding="utf-8",
    )
    heartbeat = ProgressHeartbeat(progress, interval_sec=0.05)
    heartbeat.start()
    try:
        assert heartbeat.is_running
        assert _wait_until(
            lambda: _read_progress(progress)["heartbeat_at"] != "2020-01-01T00:00:00Z"
        )
        parsed = _parse_iso(_read_progress(progress)["heartbeat_at"])
        assert abs((datetime.now(UTC) - parsed).total_seconds()) < 10
        # Stage fields survive the refresh untouched.
        assert _read_progress(progress)["stage"] == "analyzing"
        assert _read_progress(progress)["percent"] == 55
    finally:
        heartbeat.stop()


def test_heartbeat_interval_default_is_at_most_60s() -> None:
    assert 0 < HEARTBEAT_INTERVAL_SEC <= 60.0


def test_heartbeat_thread_survives_write_failure(tmp_path: Path, monkeypatch) -> None:
    progress = tmp_path / "progress.json"
    write_progress(progress, "transcribing", 15, "Running Whisper...")
    heartbeat = ProgressHeartbeat(progress, interval_sec=0.05)

    def _always_fail() -> None:
        raise RuntimeError("simulated disk failure")

    monkeypatch.setattr(heartbeat, "refresh", _always_fail)
    heartbeat.start()
    try:
        time.sleep(0.3)
        # The thread logged the failure instead of dying: still alive.
        assert heartbeat.is_running
    finally:
        heartbeat.stop()


def test_heartbeat_is_daemon_thread(tmp_path: Path) -> None:
    heartbeat = ProgressHeartbeat(tmp_path / "progress.json", interval_sec=0.05)
    heartbeat.start()
    try:
        assert heartbeat._thread is not None and heartbeat._thread.daemon
    finally:
        heartbeat.stop()


# ---------------------------------------------------------------------------
# M3: heartbeat stops after completion
# ---------------------------------------------------------------------------


def test_heartbeat_stops_after_completion(tmp_path: Path) -> None:
    progress = tmp_path / "progress.json"
    write_progress(progress, "analyzing", 55, "Running Qwen...")
    heartbeat = ProgressHeartbeat(progress, interval_sec=0.05)
    heartbeat.start()
    assert _wait_until(lambda: heartbeat.is_running)
    heartbeat.stop()
    assert not heartbeat.is_running
    last = _read_progress(progress)["heartbeat_at"]
    time.sleep(1.3)
    assert _read_progress(progress)["heartbeat_at"] == last


def test_heartbeat_decorator_stops_on_success_and_error(tmp_path: Path, monkeypatch) -> None:
    started: list[ProgressHeartbeat] = []
    stopped: list[ProgressHeartbeat] = []

    class _RecordingHeartbeat(ProgressHeartbeat):
        def start(self) -> None:
            started.append(self)

        def stop(self) -> None:
            stopped.append(self)

    monkeypatch.setattr("worker.colab_pipeline.ProgressHeartbeat", _RecordingHeartbeat)

    @_with_heartbeat
    def _ok(args: argparse.Namespace) -> int:
        return 0

    @_with_heartbeat
    def _boom(args: argparse.Namespace) -> int:
        raise RuntimeError("pipeline died")

    args = argparse.Namespace(output_dir=str(tmp_path), progress_file=None)
    assert _ok(args) == 0
    assert len(started) == 1 and len(stopped) == 1
    with pytest.raises(RuntimeError, match="pipeline died"):
        _boom(args)
    assert len(started) == 2 and len(stopped) == 2


def test_progress_path_for_prefers_explicit_file(tmp_path: Path) -> None:
    args = argparse.Namespace(output_dir="/content/output", progress_file="/tmp/p.json")
    assert _progress_path_for(args) == Path("/tmp/p.json")
    args = argparse.Namespace(output_dir="/content/output", progress_file=None)
    assert _progress_path_for(args) == Path("/content/output/progress.json")


# ---------------------------------------------------------------------------
# M3: malformed / old progress is tolerated by the writer
# ---------------------------------------------------------------------------


def test_refresh_tolerates_malformed_progress(tmp_path: Path) -> None:
    progress = tmp_path / "progress.json"
    progress.write_text("{not json", encoding="utf-8")
    ProgressHeartbeat(progress, interval_sec=0.05).refresh()
    assert progress.read_text(encoding="utf-8") == "{not json"


def test_refresh_tolerates_old_progress_without_heartbeat(tmp_path: Path) -> None:
    progress = tmp_path / "progress.json"
    progress.write_text(
        json.dumps(
            {
                "stage": "analyzing",
                "percent": 55,
                "message": "Old payload, no heartbeat_at",
                "updated_at": "2026-12-10T10:00:00Z",
            }
        ),
        encoding="utf-8",
    )
    ProgressHeartbeat(progress, interval_sec=0.05).refresh()
    payload = _read_progress(progress)
    assert payload["stage"] == "analyzing"
    assert payload["percent"] == 55
    assert payload["message"] == "Old payload, no heartbeat_at"
    assert payload["updated_at"] == "2026-12-10T10:00:00Z"
    _parse_iso(payload["heartbeat_at"])


def test_refresh_refuses_foreign_job_progress(tmp_path: Path, monkeypatch) -> None:
    """Reused runtime: heartbeat must not keep a previous job's
    error progress alive with a fresh heartbeat (live mxjwnkha)."""
    import worker.colab_pipeline as pipeline

    monkeypatch.setattr(pipeline, "_PROGRESS_JOB_ID", "job_current")
    progress = tmp_path / "progress.json"
    stale = {
        "stage": "error",
        "percent": 0,
        "error": "CUDA out of memory. 14.20 GiB allocated stale job",
        "heartbeat_at": "2026-12-12T00:00:00Z",
    }
    progress.write_text(json.dumps(stale), encoding="utf-8")
    ProgressHeartbeat(progress, interval_sec=0.05).refresh()
    assert _read_progress(progress) == stale


def test_refresh_tolerates_missing_progress_file(tmp_path: Path) -> None:
    ProgressHeartbeat(tmp_path / "progress.json", interval_sec=0.05).refresh()


def test_refresh_tolerates_non_object_progress(tmp_path: Path) -> None:
    progress = tmp_path / "progress.json"
    progress.write_text("[1, 2, 3]", encoding="utf-8")
    ProgressHeartbeat(progress, interval_sec=0.05).refresh()
    assert progress.read_text(encoding="utf-8") == "[1, 2, 3]"


# ---------------------------------------------------------------------------
# m17: --snapshot-commit / SNAPSHOT_COMMIT parsing and recorded fields
# ---------------------------------------------------------------------------


def test_resolve_snapshot_commit_from_arg() -> None:
    args = argparse.Namespace(snapshot_commit="  snapsha123  ")
    assert resolve_snapshot_commit(args) == "snapsha123"


def test_resolve_snapshot_commit_arg_beats_env(monkeypatch) -> None:
    monkeypatch.setenv("SNAPSHOT_COMMIT", "envsha")
    args = argparse.Namespace(snapshot_commit="argsha")
    assert resolve_snapshot_commit(args) == "argsha"


def test_resolve_snapshot_commit_from_env(monkeypatch) -> None:
    monkeypatch.setenv("SNAPSHOT_COMMIT", "envsha456")
    args = argparse.Namespace(snapshot_commit=None)
    assert resolve_snapshot_commit(args) == "envsha456"


def test_resolve_snapshot_commit_absent_is_none(monkeypatch) -> None:
    monkeypatch.delenv("SNAPSHOT_COMMIT", raising=False)
    args = argparse.Namespace(snapshot_commit=None)
    assert resolve_snapshot_commit(args) is None
    args = argparse.Namespace(snapshot_commit="   ")
    assert resolve_snapshot_commit(args) is None


def test_resolve_commit_provenance_snapshot() -> None:
    fields = resolve_commit_provenance("localsha", "snapsha")
    assert fields == {
        "notebook_commit": "localsha",
        "snapshot_commit": "snapsha",
        "commit_provenance": "snapshot",
    }


def test_resolve_commit_provenance_local_head() -> None:
    fields = resolve_commit_provenance("localsha", None)
    assert fields == {
        "notebook_commit": "localsha",
        "snapshot_commit": None,
        "commit_provenance": "local-head",
    }


def test_resolve_commit_provenance_blank_snapshot_is_local_head() -> None:
    fields = resolve_commit_provenance("localsha", "   ")
    assert fields["snapshot_commit"] is None
    assert fields["commit_provenance"] == "local-head"


# ---------------------------------------------------------------------------
# m17 + M3: notebook mirror (cells 1, 4, 7)
# ---------------------------------------------------------------------------


def _notebook_cells() -> list[str]:
    nb = json.loads(NOTEBOOK_PATH.read_text(encoding="utf-8"))
    return ["".join(cell["source"]) for cell in nb["cells"] if cell["cell_type"] == "code"]


def test_notebook_cell1_defines_snapshot_commit() -> None:
    cell1 = _notebook_cells()[0]
    assert 'SNAPSHOT_COMMIT = ""' in cell1
    assert "NOTEBOOK_COMMIT" in cell1
    assert "di-push" in cell1  # comment tells the operator to fill it after push


def test_notebook_cell7_records_both_commits() -> None:
    cell7 = _notebook_cells()[6]
    assert '"notebook_commit": NOTEBOOK_COMMIT' in cell7
    assert '"snapshot_commit": (SNAPSHOT_COMMIT or "").strip() or None' in cell7
    assert (
        '"commit_provenance": "snapshot" if (SNAPSHOT_COMMIT or "").strip() else "local-head"'
        in cell7
    )
    assert '"worker_commit": NOTEBOOK_COMMIT' in cell7


def test_notebook_cell4_frame_helpers_still_match_pipeline() -> None:
    """Cell 4 inlines the frame helpers from colab_pipeline.py; they must
    stay in sync. The heartbeat does not live in cell 4: the notebook
    never writes progress.json, so there is no heartbeat to mirror there."""
    cells = _notebook_cells()
    cell4 = cells[3]
    pipeline = (REPO_ROOT / "worker" / "colab_pipeline.py").read_text(encoding="utf-8")
    assert "_extract_frame_ffmpeg" in cell4 and "extract_frame_ffmpeg" in pipeline
    assert '"-frames:v", "1"' in cell4
    assert 'config["frame_width"]' in cell4
    assert "_run_with_oom_retry" in cell4
    assert "int(img.height * 0.40)" in cell4
    assert "assert len(frames) == N_FRAMES" in cell4
    assert "assert len(frames) == n_frames" in pipeline
    assert "progress.json" not in "".join(cells)
    assert "heartbeat" not in cell4.lower()
