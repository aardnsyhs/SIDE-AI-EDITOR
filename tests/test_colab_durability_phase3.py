"""Unit tests for the Colab durability layer, Phase 3 (Drive API backup).

Covers: resumable upload happy path, 308 resume, 5xx backoff retry on
the same session URI, 4xx new-session restart, 401 auth error, verify
mismatch, token file missing/empty, local file missing, backup never
raising, disabled no-op, and pipeline integration (the drive_backup map
reaches progress.json and survives a heartbeat refresh). All Drive
traffic is mocked (no network, no Google account); model loads are
faked (no real Whisper/Qwen downloads, no GPU).
"""

from __future__ import annotations

import argparse
import hashlib
import json
import sys
import types
import urllib.error
from pathlib import Path
from types import SimpleNamespace

import pytest

import worker.colab_pipeline as pipeline_mod
from worker.colab_pipeline import (
    ProgressHeartbeat,
    _load_drive_backup_module,
    _record_drive_backup_in_progress,
    run_pipeline,
)
from worker.drive_backup import backup_artifact, read_access_token

REPO_ROOT = Path(__file__).resolve().parent.parent
JOB_ID = "job_test_3"
TOKEN_TEXT = "test-token-abc"
FOLDER_ID = "folder-1"
FILE_ID = "file-123"


# ---------------------------------------------------------------------------
# Fake Drive server (mocked urlopen)
# ---------------------------------------------------------------------------


class FakeResponse:
    """Minimal urllib response: .status, .headers/.getheader, .read()."""

    def __init__(self, status: int, headers=None, body: bytes | str = b"") -> None:
        self.status = status
        self.headers = dict(headers or {})
        self._body = body if isinstance(body, bytes) else body.encode("utf-8")

    def read(self) -> bytes:
        return self._body

    def getheader(self, name: str):
        return self.headers.get(name)


def _range_from_header(value: str | None) -> tuple[int, int, int] | None:
    if not value:
        return None
    text = value.strip()
    if not text.startswith("bytes "):
        return None
    try:
        span, total = text[len("bytes ") :].split("/", 1)
        if span == "*":
            return None
        start, end = span.split("-", 1)
        return int(start), int(end), int(total)
    except ValueError:
        return None


class FakeDrive:
    """Scripted Drive server.

    behavior: "ok" (normal resumable upload), "resume308" (the first
    chunk PUT reports only the first half received, so the client
    resumes mid-chunk), "fail5xx_once" (the first chunk PUT raises a
    500, then behaves normally), "fail4xx" (every chunk PUT returns
    403), "auth401" (the first chunk PUT raises a 401), "verify_mismatch"
    (upload succeeds but files.get reports the wrong size).
    """

    def __init__(self, behavior: str = "ok") -> None:
        self.behavior = behavior
        self.calls: list[dict] = []
        self.sessions_started = 0
        self.received = bytearray()
        self.received_up_to = 0
        self.chunk_puts = 0
        self.failed_5xx = False

    def __call__(self, request, timeout=None):
        method = request.get_method()
        url = request.full_url
        data = request.data or b""
        self.calls.append({"method": method, "url": url, "bytes": len(data)})
        if method == "POST" and "uploadType=resumable" in url:
            self.sessions_started += 1
            return FakeResponse(
                200,
                {"Location": f"https://upload.example/session-{self.sessions_started}"},
                b"{}",
            )
        if method == "PUT" and url.startswith("https://upload.example/session-"):
            return self._put_chunk(request, data)
        if method == "GET" and "/drive/v3/files/" in url:
            return self._verify()
        raise AssertionError(f"unexpected Drive call: {method} {url}")

    def _put_chunk(self, request, data: bytes):
        range_value = request.get_header("Content-range") or request.get_header("Content-Range")
        span = _range_from_header(range_value)
        if span is None:
            # Status query (bytes */total): report what arrived so far.
            if self.received_up_to == 0:
                return FakeResponse(308, {}, b"")
            return FakeResponse(308, {"Range": f"bytes=0-{self.received_up_to - 1}"}, b"")
        start, end, total = span
        self.chunk_puts += 1
        if self.behavior == "fail5xx_once" and not self.failed_5xx:
            self.failed_5xx = True
            raise urllib.error.HTTPError(request.full_url, 500, "Internal Error", {}, None)
        if self.behavior == "fail4xx":
            return FakeResponse(403, {}, b"{}")
        if self.behavior == "auth401":
            raise urllib.error.HTTPError(request.full_url, 401, "Unauthorized", {}, None)
        if self.behavior == "resume308" and self.chunk_puts == 1:
            # Only the first half of the first chunk arrived.
            half = (end - start + 1) // 2
            self._record(start, data[:half])
            return FakeResponse(308, {"Range": f"bytes=0-{start + half - 1}"}, b"")
        self._record(start, data)
        if end == total - 1:
            return FakeResponse(200, {}, json.dumps({"id": FILE_ID}).encode("utf-8"))
        return FakeResponse(308, {"Range": f"bytes=0-{end}"}, b"")

    def _record(self, start: int, data: bytes) -> None:
        needed = start + len(data)
        if len(self.received) < needed:
            self.received.extend(b"\x00" * (needed - len(self.received)))
        self.received[start : start + len(data)] = data
        self.received_up_to = max(self.received_up_to, start + len(data))

    def _verify(self):
        size = len(self.received)
        if self.behavior == "verify_mismatch":
            size += 1
        body = {
            "id": FILE_ID,
            "name": "whisper.json",
            "size": str(size),
            "md5Checksum": hashlib.md5(bytes(self.received)).hexdigest(),
        }
        return FakeResponse(200, {}, json.dumps(body).encode("utf-8"))


def _write_artifact(tmp_path: Path, size: int = 100) -> Path:
    target = tmp_path / "whisper.json"
    target.write_bytes(b"x" * size)
    return target


def _write_token(tmp_path: Path, text: str = TOKEN_TEXT) -> Path:
    token_file = tmp_path / ".drive_access_token"
    token_file.write_text(text, encoding="utf-8")
    return token_file


# ---------------------------------------------------------------------------
# read_access_token
# ---------------------------------------------------------------------------


def test_read_access_token_strips_and_validates(tmp_path: Path) -> None:
    token_file = _write_token(tmp_path, "  tok-1\n")
    assert read_access_token(token_file) == "tok-1"
    with pytest.raises(ValueError):
        read_access_token(tmp_path / "missing-token")
    empty = tmp_path / "empty-token"
    empty.write_text("  \n", encoding="utf-8")
    with pytest.raises(ValueError):
        read_access_token(empty)


# ---------------------------------------------------------------------------
# backup_artifact with a mocked Drive server
# ---------------------------------------------------------------------------


def test_backup_happy_path(tmp_path: Path) -> None:
    local = _write_artifact(tmp_path, size=100)
    fake = FakeDrive("ok")
    result = backup_artifact(
        _write_token(tmp_path), FOLDER_ID, local, "whisper.json", urlopen_fn=fake
    )
    assert result == {
        "ok": True,
        "file_id": FILE_ID,
        "bytes": 100,
        "md5": hashlib.md5(b"x" * 100).hexdigest(),
    }
    assert fake.sessions_started == 1
    assert fake.received == b"x" * 100
    session_post = fake.calls[0]
    assert session_post["method"] == "POST"
    assert "uploadType=resumable" in session_post["url"]


def test_backup_resume_308_mid_chunk(tmp_path: Path) -> None:
    # 2.5 MiB file: 3 chunks. The first chunk PUT reports only its first
    # half received, so the client resumes from the middle of the chunk.
    local = _write_artifact(tmp_path, size=2 * 1024 * 1024 + 512 * 1024)
    fake = FakeDrive("resume308")
    result = backup_artifact(
        _write_token(tmp_path), FOLDER_ID, local, "whisper.json", urlopen_fn=fake
    )
    assert result["ok"] is True
    assert result["file_id"] == FILE_ID
    assert bytes(fake.received) == b"x" * (2 * 1024 * 1024 + 512 * 1024)
    assert fake.sessions_started == 1, "308 resume stays on the same session"


def test_backup_5xx_retries_same_session(tmp_path: Path) -> None:
    local = _write_artifact(tmp_path, size=100)
    fake = FakeDrive("fail5xx_once")
    sleeps: list[float] = []
    result = backup_artifact(
        _write_token(tmp_path),
        FOLDER_ID,
        local,
        "whisper.json",
        urlopen_fn=fake,
        sleep_fn=sleeps.append,
    )
    assert result["ok"] is True
    assert fake.sessions_started == 1, "5xx retries on the SAME session URI"
    assert sleeps, "backoff sleep ran before the retry"
    assert bytes(fake.received) == b"x" * 100


def test_backup_4xx_restarts_with_new_session(tmp_path: Path) -> None:
    local = _write_artifact(tmp_path, size=100)
    fake = FakeDrive("fail4xx")
    result = backup_artifact(
        _write_token(tmp_path), FOLDER_ID, local, "whisper.json", urlopen_fn=fake
    )
    assert result["ok"] is False
    assert result["code"] == "DRIVE_UPLOAD_4XX"
    # Initial session + 2 restarts, then the budget is spent.
    assert fake.sessions_started == 3


def test_backup_401_auth_error_immediate(tmp_path: Path) -> None:
    local = _write_artifact(tmp_path, size=100)
    fake = FakeDrive("auth401")
    result = backup_artifact(
        _write_token(tmp_path), FOLDER_ID, local, "whisper.json", urlopen_fn=fake
    )
    assert result == {
        "ok": False,
        "error": "Drive access token rejected (401).",
        "code": "DRIVE_AUTH",
    }
    assert fake.sessions_started == 1
    assert fake.chunk_puts == 1, "401 returns immediately, no retry"


def test_backup_verify_mismatch(tmp_path: Path) -> None:
    local = _write_artifact(tmp_path, size=100)
    fake = FakeDrive("verify_mismatch")
    result = backup_artifact(
        _write_token(tmp_path), FOLDER_ID, local, "whisper.json", urlopen_fn=fake
    )
    assert result["ok"] is False
    assert result["code"] == "DRIVE_VERIFY_MISMATCH"


def test_backup_token_file_missing_or_empty(tmp_path: Path) -> None:
    local = _write_artifact(tmp_path, size=100)
    fake = FakeDrive("ok")
    missing = backup_artifact(
        tmp_path / "no-token", FOLDER_ID, local, "whisper.json", urlopen_fn=fake
    )
    assert missing == {
        "ok": False,
        "error": "Drive access token file is missing or unreadable.",
        "code": "DRIVE_TOKEN",
    }
    empty_token = tmp_path / "empty-token"
    empty_token.write_text("  \n", encoding="utf-8")
    empty = backup_artifact(empty_token, FOLDER_ID, local, "whisper.json", urlopen_fn=fake)
    assert empty["code"] == "DRIVE_TOKEN"
    assert fake.sessions_started == 0, "no Drive call without a token"


def test_backup_local_file_missing(tmp_path: Path) -> None:
    fake = FakeDrive("ok")
    result = backup_artifact(
        _write_token(tmp_path),
        FOLDER_ID,
        tmp_path / "nope.json",
        "whisper.json",
        urlopen_fn=fake,
    )
    assert result["ok"] is False
    assert result["code"] == "DRIVE_LOCAL_READ"
    assert fake.sessions_started == 0


def test_backup_never_raises(tmp_path: Path) -> None:
    local = _write_artifact(tmp_path, size=100)

    def _boom(request, timeout=None):
        raise RuntimeError("boom")

    result = backup_artifact(
        _write_token(tmp_path),
        FOLDER_ID,
        local,
        "whisper.json",
        urlopen_fn=_boom,
        sleep_fn=lambda _s: None,
    )
    assert result["ok"] is False
    assert result["code"] == "DRIVE_UPLOAD_FAILED"


def test_backup_without_folder_id_still_uploads(tmp_path: Path) -> None:
    # The folder is optional at this layer (the pipeline requires one);
    # the session metadata simply carries no parents entry.
    local = _write_artifact(tmp_path, size=100)
    fake = FakeDrive("ok")
    result = backup_artifact(_write_token(tmp_path), None, local, "whisper.json", urlopen_fn=fake)
    assert result["ok"] is True


# ---------------------------------------------------------------------------
# Pipeline integration: drive_backup map reaches progress.json
# ---------------------------------------------------------------------------

WHISPER_FIXTURE = {
    "model": "openai/whisper-large-v3-turbo",
    "language": "indonesian",
    "text": "halo dunia",
    "segments": [
        {
            "start_sec": 0.0,
            "end_sec": 1.0,
            "text": "halo dunia",
            "words": [
                {"word": "halo", "start_sec": 0.0, "end_sec": 0.5},
                {"word": "dunia", "start_sec": 0.5, "end_sec": 1.0},
            ],
        }
    ],
}

QWEN_PARSED = {
    "kategori_utama": "seru",
    "skor": {"lucu": 1.0, "seru": 8.0, "romantis": 0.0},
    "layak_render": True,
    "ringkasan_visual": "Aksi kejar-kejaran malam",
    "hud_verbatim": ["$500"],
    "hud_events": ["HUD_MONEY_TRANSFER"],
    "proper_noun_corrections": [],
}

HOOK_TEXT = "Siapa yang berani menantang Wandau?"


@pytest.fixture
def minimal_model_fakes(monkeypatch):
    """Fake just the heavy imports run_pipeline needs before the validate
    stage. The validate resume path loads no model and extracts no
    frames, so dummy modules suffice."""
    fake_torch = types.ModuleType("torch")
    fake_torch.float16 = "float16"
    fake_torch.cuda = SimpleNamespace(is_available=lambda: True, empty_cache=lambda: None)
    monkeypatch.setitem(sys.modules, "torch", fake_torch)
    transformers = types.ModuleType("transformers")
    for name in (
        "AutoModelForSpeechSeq2Seq",
        "AutoProcessor",
        "BitsAndBytesConfig",        "Qwen2_5_VLForConditionalGeneration",
        "Qwen3VLForConditionalGeneration",
    ):
        setattr(transformers, name, object)
    transformers.pipeline = lambda *args, **kwargs: None
    monkeypatch.setitem(sys.modules, "transformers", transformers)
    monkeypatch.setitem(sys.modules, "huggingface_hub", types.ModuleType("huggingface_hub"))
    cv2 = types.ModuleType("cv2")
    cv2.VideoCapture = lambda path: SimpleNamespace(release=lambda: None)
    monkeypatch.setitem(sys.modules, "cv2", cv2)
    qwen_vl_utils = types.ModuleType("qwen_vl_utils")
    qwen_vl_utils.process_vision_info = lambda msgs, image_patch_size=None: ([], [])
    monkeypatch.setitem(sys.modules, "qwen_vl_utils", qwen_vl_utils)
    return None


def _make_drive_args(tmp_path: Path, enabled: bool = True) -> argparse.Namespace:
    video = tmp_path / "slice.mp4"
    video.write_bytes(b"mp4")
    return argparse.Namespace(
        video_path=str(video),
        output_dir=str(tmp_path / "output"),
        job_id=JOB_ID,
        notebook_commit="testsha",
        snapshot_commit=None,
        progress_file=None,
        install_deps=False,
        resume_from_stage="validate",
        drive_backup=enabled,
        drive_token_file=str(_write_token(tmp_path)),
        drive_folder_id=FOLDER_ID,
    )


def _write_restored(tmp_path: Path) -> None:
    out = tmp_path / "output"
    out.mkdir(parents=True, exist_ok=True)
    (out / "whisper.json").write_text(json.dumps(WHISPER_FIXTURE), encoding="utf-8")
    (out / "qwen_raw.json").write_text(
        json.dumps(
            {
                "model": "Qwen/Qwen2.5-VL-7B-Instruct",
                "quantization": "4-bit",
                "raw": json.dumps(QWEN_PARSED),
                "parsed": QWEN_PARSED,
                "hook_text": HOOK_TEXT,
                "frame_times_sec": [3.0, 9.0, 15.0, 21.0, 27.0],
                "duration_sec": 30.0,
            }
        ),
        encoding="utf-8",
    )


def test_pipeline_drive_backup_map_reaches_progress(
    tmp_path: Path, minimal_model_fakes, monkeypatch
) -> None:
    calls: list[dict] = []

    def _fake_backup(token_file, folder_id, local_path, drive_name, **_kw):
        calls.append(
            {
                "token_file": str(token_file),
                "folder_id": folder_id,
                "local_path": str(local_path),
                "drive_name": drive_name,
            }
        )
        assert Path(token_file).read_text(encoding="utf-8").strip() == TOKEN_TEXT
        data = Path(local_path).read_bytes()
        return {
            "ok": True,
            "file_id": f"drive-{drive_name}",
            "bytes": len(data),
            "md5": hashlib.md5(data).hexdigest(),
        }

    fake_module = SimpleNamespace(backup_artifact=_fake_backup)
    monkeypatch.setitem(sys.modules, "drive_backup", fake_module)
    monkeypatch.setattr(pipeline_mod, "_DRIVE_BACKUP_MODULE", None)
    _write_restored(tmp_path)
    args = _make_drive_args(tmp_path, enabled=True)
    assert run_pipeline(args) == 0
    progress = json.loads((tmp_path / "output" / "progress.json").read_text(encoding="utf-8"))
    assert progress["stage"] == "done"
    drive_map = progress.get("drive_backup")
    assert isinstance(drive_map, dict)
    # Validate resume rewrites candidates.json, .done, and progress.json.
    assert drive_map["candidates.json"] == {
        "file_id": "drive-candidates.json",
        "verified": True,
        "uploaded_at": drive_map["candidates.json"]["uploaded_at"],
    }
    assert drive_map[".done"]["file_id"] == "drive-.done"
    assert drive_map["progress.json"]["file_id"] == "drive-progress.json"
    assert drive_map[".done"]["verified"] is True
    assert {c["drive_name"] for c in calls} == {"candidates.json", ".done", "progress.json"}
    assert all(c["folder_id"] == FOLDER_ID for c in calls)
    # Provenance survives the drive_backup merge into progress.json.
    assert progress["notebook_commit"] == "testsha"
    assert progress["commit_provenance"] == "local-head"
    # A heartbeat refresh preserves the drive_backup map.
    heartbeat = ProgressHeartbeat(tmp_path / "output" / "progress.json", interval_sec=60.0)
    heartbeat.refresh()
    refreshed = json.loads((tmp_path / "output" / "progress.json").read_text(encoding="utf-8"))
    assert refreshed["drive_backup"] == drive_map


def test_pipeline_drive_backup_disabled_is_noop(
    tmp_path: Path, minimal_model_fakes, monkeypatch
) -> None:
    def _must_not_run(*args, **kwargs):
        raise AssertionError("backup must not run when disabled")

    monkeypatch.setitem(sys.modules, "drive_backup", SimpleNamespace(backup_artifact=_must_not_run))
    monkeypatch.setattr(pipeline_mod, "_DRIVE_BACKUP_MODULE", None)
    _write_restored(tmp_path)
    args = _make_drive_args(tmp_path, enabled=False)
    assert run_pipeline(args) == 0
    progress = json.loads((tmp_path / "output" / "progress.json").read_text(encoding="utf-8"))
    assert "drive_backup" not in progress


def test_pipeline_drive_backup_failure_is_nonfatal(
    tmp_path: Path, minimal_model_fakes, monkeypatch
) -> None:
    def _failing_backup(*args, **kwargs):
        return {
            "ok": False,
            "error": "Drive upload rejected with HTTP 403.",
            "code": "DRIVE_UPLOAD_4XX",
        }

    monkeypatch.setitem(
        sys.modules, "drive_backup", SimpleNamespace(backup_artifact=_failing_backup)
    )
    monkeypatch.setattr(pipeline_mod, "_DRIVE_BACKUP_MODULE", None)
    _write_restored(tmp_path)
    args = _make_drive_args(tmp_path, enabled=True)
    assert run_pipeline(args) == 0
    progress = json.loads((tmp_path / "output" / "progress.json").read_text(encoding="utf-8"))
    assert progress["stage"] == "done"
    assert progress["drive_backup"]["candidates.json"] == {
        "error": "Drive upload rejected with HTTP 403.",
        "code": "DRIVE_UPLOAD_4XX",
    }


def test_pipeline_drive_backup_missing_module_degrades(
    tmp_path: Path, minimal_model_fakes, monkeypatch
) -> None:
    monkeypatch.delitem(sys.modules, "drive_backup", raising=False)
    monkeypatch.setattr(pipeline_mod, "_DRIVE_BACKUP_MODULE", None)
    monkeypatch.setattr(pipeline_mod, "_DRIVE_BACKUP_UNAVAILABLE_LOGGED", False)
    _write_restored(tmp_path)
    args = _make_drive_args(tmp_path, enabled=True)
    assert run_pipeline(args) == 0
    progress = json.loads((tmp_path / "output" / "progress.json").read_text(encoding="utf-8"))
    assert progress["drive_backup"]["candidates.json"]["code"] == "DRIVE_UNAVAILABLE"


def test_record_drive_backup_in_progress_preserves_fields(tmp_path: Path) -> None:
    progress_path = tmp_path / "progress.json"
    progress_path.write_text(
        json.dumps(
            {
                "stage": "done",
                "percent": 100,
                "message": "done",
                "notebook_commit": "testsha",
                "heartbeat_at": "2026-12-11T00:00:00Z",
            }
        ),
        encoding="utf-8",
    )
    _record_drive_backup_in_progress(
        progress_path, {"whisper.json": {"file_id": "f1", "verified": True}}
    )
    data = json.loads(progress_path.read_text(encoding="utf-8"))
    assert data["notebook_commit"] == "testsha"
    assert data["heartbeat_at"] == "2026-12-11T00:00:00Z"
    assert data["drive_backup"] == {"whisper.json": {"file_id": "f1", "verified": True}}


def test_load_drive_backup_module_missing_returns_none(monkeypatch) -> None:
    monkeypatch.delitem(sys.modules, "drive_backup", raising=False)
    monkeypatch.setattr(pipeline_mod, "_DRIVE_BACKUP_MODULE", None)
    monkeypatch.setattr(pipeline_mod, "_DRIVE_BACKUP_UNAVAILABLE_LOGGED", False)
    assert _load_drive_backup_module() is None
    # Logged once: the second call still returns None without raising.
    assert _load_drive_backup_module() is None


def test_drive_args_parse() -> None:
    import worker.colab_pipeline as mod

    assert mod.__file__ is not None
    src = Path(mod.__file__).read_text(encoding="utf-8")
    assert '"--drive-backup"' in src
    assert '"--drive-token-file"' in src
    assert '"--drive-folder-id"' in src
    assert "PINNED_PACKAGES" in src
