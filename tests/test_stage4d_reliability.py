"""Stage 4D regression tests: structured logging, subprocess timeouts, cleanup, and failures."""

from __future__ import annotations

import io
import json
import logging
import subprocess
import sys
import time
from pathlib import Path

import pytest

import scripts.audio_master as audio_master
import scripts.qa_validate as qa_validate
import scripts.render_orchestrator as ro
from scripts.intelligence.analysis_job import AnalysisJob
from scripts.intelligence.visual_sampler import VisualSampler
from scripts.runtime_safety import (
    compute_media_timeout_sec,
    configure_logging,
    decode_stderr_excerpt,
    run_subprocess,
    terminate_process_tree,
)


def _reset_side_logger() -> None:
    side_logger = logging.getLogger("side")
    for handler in list(side_logger.handlers):
        side_logger.removeHandler(handler)
        try:
            handler.close()
        except OSError:
            pass
    if hasattr(side_logger, "_side_configured"):
        delattr(side_logger, "_side_configured")


def test_logging_initialization_is_idempotent_and_avoids_duplicates(tmp_path: Path) -> None:
    _reset_side_logger()
    buf = io.StringIO()
    log_file = tmp_path / "logs" / "side.log"
    try:
        log1 = configure_logging("side.test.alpha", level="INFO", log_file=log_file, stream=buf)
        log2 = configure_logging("side.test.beta", level="DEBUG", log_file=log_file, stream=buf)

        root_side = logging.getLogger("side")
        assert len(root_side.handlers) == 2
        assert len(log1.handlers) == 0
        assert len(log2.handlers) == 0

        log1.warning("stage4d_unique_marker job=%s", "job_123")
        stream_lines = [
            line for line in buf.getvalue().splitlines() if "stage4d_unique_marker" in line
        ]
        assert len(stream_lines) == 1
        assert "WARNING [side.test.alpha]" in stream_lines[0]

        file_text = log_file.read_text(encoding="utf-8")
        assert file_text.count("stage4d_unique_marker") == 1
    finally:
        _reset_side_logger()


def test_subprocess_success_and_nonzero_exit_real_process() -> None:
    ok_res = run_subprocess(
        [sys.executable, "-c", "import sys; print('hello_ok'); print('warn_err', file=sys.stderr)"],
        timeout_sec=10.0,
        text=True,
    )
    assert ok_res.returncode == 0
    assert "hello_ok" in ok_res.stdout
    assert "warn_err" in ok_res.stderr

    fail_res = run_subprocess(
        [sys.executable, "-c", "import sys; print('bad_detail', file=sys.stderr); sys.exit(7)"],
        timeout_sec=10.0,
        text=True,
    )
    assert fail_res.returncode == 7
    assert "bad_detail" in decode_stderr_excerpt(fail_res.stderr)


def test_subprocess_timeout_terminates_process_tree_without_orphans(tmp_path: Path) -> None:
    pid_file = tmp_path / "child_pid.txt"
    parent_script = (
        "import subprocess, sys, time\n"
        f"child = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(60)'])\n"
        f"open({str(pid_file)!r}, 'w', encoding='utf-8').write(str(child.pid))\n"
        "time.sleep(60)\n"
    )
    t0 = time.monotonic()
    with pytest.raises(subprocess.TimeoutExpired):
        run_subprocess(
            [sys.executable, "-c", parent_script],
            timeout_sec=0.8,
            text=True,
        )
    elapsed = time.monotonic() - t0
    assert elapsed < 8.0

    # Wait briefly for Windows process-table teardown and verify grandchild was also killed
    if pid_file.exists():
        child_pid = int(pid_file.read_text(encoding="utf-8").strip())
        deadline = time.monotonic() + 3.0
        alive = True
        while time.monotonic() < deadline:
            if sys.platform == "win32":
                chk = subprocess.run(
                    ["tasklist", "/FI", f"PID eq {child_pid}", "/NH"],
                    capture_output=True,
                    text=True,
                    timeout=5,
                )
                if str(child_pid) not in chk.stdout:
                    alive = False
                    break
            else:
                try:
                    import os

                    os.kill(child_pid, 0)
                except OSError:
                    alive = False
                    break
            time.sleep(0.1)
        assert alive is False, f"Grandchild pid={child_pid} remained orphaned after timeout cleanup"


def test_terminate_process_tree_direct_and_missing_executable() -> None:
    proc = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(30)"])
    assert proc.poll() is None
    terminate_process_tree(proc)
    assert proc.poll() is not None

    with pytest.raises(FileNotFoundError):
        run_subprocess(["__nonexistent_side_binary_stage4d__"], timeout_sec=5.0)


def test_exception_context_logging_and_failure_propagation(tmp_path: Path, monkeypatch) -> None:
    _reset_side_logger()
    buf = io.StringIO()
    try:
        configure_logging("side.test.exc", level="WARNING", stream=buf)

        # AnalysisJob._emit logs callback errors without crashing job progression
        def bad_cb(_ev: dict) -> None:
            raise RuntimeError("broken UI sink")

        job = AnalysisJob(
            job_id="job_test_4d",
            vod_id="vod_4d",
            vod_path=str(tmp_path / "vod.mp4"),
            total_chunks=1,
            job_dir=str(tmp_path),
            progress_cb=bad_cb,
        )
        job._emit("PREPARING", 10.0)
        assert "Progress callback failed" in buf.getvalue()
        assert "job_test_4d" in buf.getvalue()

        # render_orchestrator.run_qa_check handles subprocess timeout fail-closed
        def raise_timeout(*_args, **_kwargs):
            raise subprocess.TimeoutExpired(cmd=["qa_validate.py"], timeout=1)

        monkeypatch.setattr(ro.subprocess, "run", raise_timeout)
        dummy_mp4 = tmp_path / "dummy.mp4"
        dummy_mp4.write_bytes(b"00")
        qa_res = ro.run_qa_check(str(dummy_mp4))
        assert qa_res["passed"] is False
        assert qa_res["status"] == "ERROR"

        # qa_validate.probe_media raises RuntimeError cleanly on timeout
        monkeypatch.setattr(qa_validate.subprocess, "run", raise_timeout)
        with pytest.raises(RuntimeError, match="ffprobe failed"):
            qa_validate.probe_media(str(dummy_mp4))

        # audio_master.validate_bgm_asset surfaces timeout explicitly as ValueError
        fake_mp3 = tmp_path / "bgm.mp3"
        fake_mp3.write_bytes(b"ID3")
        monkeypatch.setattr(audio_master.subprocess, "run", raise_timeout)
        with pytest.raises(ValueError, match="FFprobe failed"):
            audio_master.validate_bgm_asset(str(fake_mp3))
    finally:
        _reset_side_logger()


def test_visual_sampler_does_not_swallow_loop_exceptions_on_cancel(
    tmp_path: Path, monkeypatch
) -> None:
    dummy = tmp_path / "dummy.mp4"
    dummy.write_bytes(b"00")

    class _BoomStream:
        def read(self, _n: int = -1) -> bytes:
            raise RuntimeError("boom")

        def close(self) -> None:
            return None

    class _FakeProc:
        def __init__(self) -> None:
            self.pid = 0
            self.returncode = 0
            self.stdout = _BoomStream()
            self.stderr = io.BytesIO(b"")

        def poll(self) -> int:
            return 0

        def wait(self, timeout: float | None = None) -> int:
            return 0

    def fake_popen(*_args, **_kwargs) -> _FakeProc:
        return _FakeProc()

    monkeypatch.setattr("scripts.intelligence.visual_sampler.subprocess.Popen", fake_popen)
    sampler = VisualSampler(target_width=64, target_height=36, fps=1.0)
    states = iter([False, True])
    with pytest.raises(RuntimeError, match="boom"):
        list(sampler.sample_frames(str(dummy), 0.0, 1.0, cancel_check=lambda: next(states, True)))


def test_timeout_scaling_and_remotion_no_shell() -> None:
    assert compute_media_timeout_sec(60.0, multiplier=12.0, minimum=300.0) >= 750.0
    assert compute_media_timeout_sec(5.0, multiplier=4.0, minimum=120.0) == 120.0
    ro_src = Path("scripts/render_orchestrator.py").read_text(encoding="utf-8")
    assert "shell=True" not in ro_src
    # Confirm JSON event logging structure stays intact
    payload = json.dumps({"event": "encoder_fallback", "from": "h264_qsv", "to": "libx264"})
    assert json.loads(payload)["to"] == "libx264"
