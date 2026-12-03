"""
Analysis Job State Machine and Checkpoint System for SIDE AI Video Editor.
Phase 3B Slice 3B.1.

Manages the lifecycle of a VOD analysis job:
  - Stable job identifiers and artifact naming.
  - Atomic chunk-level checkpoint persistence.
  - Safe pause, resume, cancel, and failure transitions.
  - Temporary file cleanup on cancellation or failure.
  - Worker process spawn and heartbeat tracking.

The state machine follows the design in docs/phase-3b-design/state-machine.md.
"""

import json
import os
import sys
import threading
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Callable, Optional

from scripts.runtime_safety import configure_logging

logger = configure_logging("side.analysis_job")

# ---------------------------------------------------------------------------
# State constants
# ---------------------------------------------------------------------------

STATE_UNANALYZED = "UNANALYZED"
STATE_QUEUED = "QUEUED"
STATE_PREPARING = "PREPARING"
STATE_COARSE_ANALYSIS = "COARSE_MULTI_MODAL_ANALYSIS"
STATE_TRIAGE = "MULTI_MODAL_TRIAGE"
STATE_DETAILED_ANALYSIS = "DETAILED_ANALYSIS"
STATE_VISUAL_PROBING = "VISUAL_SCENE_PROBING"
STATE_HIGHLIGHT_SCORING = "HIGHLIGHT_SCORING"
STATE_COMPLETED = "COMPLETED"
STATE_COMPLETED_EMPTY = "COMPLETED_EMPTY"
STATE_PARTIAL = "PARTIAL"
STATE_PAUSED = "PAUSED"
STATE_FAILED = "FAILED"
STATE_CANCELED = "CANCELED"

TERMINAL_STATES = {STATE_COMPLETED, STATE_COMPLETED_EMPTY, STATE_PARTIAL, STATE_FAILED, STATE_CANCELED}


# ---------------------------------------------------------------------------
# Checkpoint data model
# ---------------------------------------------------------------------------

@dataclass
class AnalysisCheckpoint:
    job_id: str
    vod_id: str
    vod_path: str
    total_chunks: int
    chunk_duration_sec: int = 600
    status: str = STATE_QUEUED
    completed_chunk_indices: list = field(default_factory=list)
    error_message: Optional[str] = None
    candidate_count: int | None = None
    created_at: str = ""
    updated_at: str = ""

    # Paths to emitted artifacts (set as analysis progresses)
    wav_path: Optional[str] = None
    triage_ledger_path: Optional[str] = None
    detailed_evidence_path: Optional[str] = None
    visual_evidence_path: Optional[str] = None
    candidate_highlights_path: Optional[str] = None

    def to_dict(self) -> dict:
        return {
            "job_id": self.job_id,
            "vod_id": self.vod_id,
            "vod_path": self.vod_path,
            "total_chunks": self.total_chunks,
            "chunk_duration_sec": self.chunk_duration_sec,
            "status": self.status,
            "completed_chunk_indices": list(self.completed_chunk_indices),
            "error_message": self.error_message,
            "candidate_count": self.candidate_count,
            "created_at": self.created_at,
            "updated_at": self.updated_at,
            "wav_path": self.wav_path,
            "triage_ledger_path": self.triage_ledger_path,
            "detailed_evidence_path": self.detailed_evidence_path,
            "visual_evidence_path": self.visual_evidence_path,
            "candidate_highlights_path": self.candidate_highlights_path,
        }

    @classmethod
    def from_dict(cls, d: dict) -> "AnalysisCheckpoint":
        return cls(
            job_id=d["job_id"],
            vod_id=d["vod_id"],
            vod_path=d["vod_path"],
            total_chunks=d["total_chunks"],
            chunk_duration_sec=d.get("chunk_duration_sec", 600),
            status=d.get("status", STATE_QUEUED),
            completed_chunk_indices=d.get("completed_chunk_indices", []),
            error_message=d.get("error_message"),
            candidate_count=d.get("candidate_count"),
            created_at=d.get("created_at", ""),
            updated_at=d.get("updated_at", ""),
            wav_path=d.get("wav_path"),
            triage_ledger_path=d.get("triage_ledger_path"),
            detailed_evidence_path=d.get("detailed_evidence_path"),
            visual_evidence_path=d.get("visual_evidence_path"),
            candidate_highlights_path=d.get("candidate_highlights_path"),
        )


# ---------------------------------------------------------------------------
# Checkpoint persistence
# ---------------------------------------------------------------------------

def _now_iso() -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


def save_checkpoint(checkpoint: AnalysisCheckpoint, job_dir: str) -> None:
    """Atomically write checkpoint.json inside job_dir."""
    checkpoint.updated_at = _now_iso()
    path = os.path.join(job_dir, "checkpoint.json")
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(checkpoint.to_dict(), f, indent=2)
    os.replace(tmp, path)


def load_checkpoint(job_dir: str) -> Optional[AnalysisCheckpoint]:
    """Load checkpoint.json from job_dir; return None if absent or corrupt."""
    path = os.path.join(job_dir, "checkpoint.json")
    if not os.path.exists(path):
        return None
    try:
        with open(path, encoding="utf-8") as f:
            return AnalysisCheckpoint.from_dict(json.load(f))
    except (json.JSONDecodeError, KeyError, TypeError):
        return None


# ---------------------------------------------------------------------------
# Scratch file cleanup
# ---------------------------------------------------------------------------

_TEMP_EXTENSIONS = (".tmp", ".extracting")
_TEMP_NAMES = {"audio_16k.wav"}  # removed after stage 3 completes


def cleanup_job_scratch(job_dir: str, *, keep_checkpoint: bool = True) -> None:
    """
    Remove temporary scratch files from job_dir.

    keep_checkpoint=True: preserve checkpoint.json and triage_ledger.json.
    keep_checkpoint=False: remove everything (called on full cancellation).
    """
    if not os.path.isdir(job_dir):
        return

    preserve = set()
    if keep_checkpoint:
        preserve.update({
            "checkpoint.json",
            "triage_ledger.json",
            "detailed_evidence.json",
            "detailed_checkpoint.json",
            "visual_evidence.json",
            "visual_checkpoint.json",
            "candidate_highlights.json",
            "worker_args.json",
            "review_state.json",
            "render_handoff.json",
        })

    for name in os.listdir(job_dir):
        if name in preserve:
            continue
        fp = os.path.join(job_dir, name)
        if not os.path.isfile(fp):
            continue
        if not keep_checkpoint:
            _safe_unlink(fp)
        elif any(name.endswith(ext) for ext in _TEMP_EXTENSIONS) or name in _TEMP_NAMES:
            _safe_unlink(fp)

    # On full cancel, also remove the now-empty directory
    if not keep_checkpoint:
        try:
            os.rmdir(job_dir)
        except OSError:
            pass


def _safe_unlink(path: str) -> None:
    try:
        os.unlink(path)
    except OSError as exc:
        logger.warning("Checkpoint cleanup could not remove %s: %s", path, exc)


# ---------------------------------------------------------------------------
# Progress event helpers
# ---------------------------------------------------------------------------

@dataclass
class ProgressEvent:
    job_id: str
    stage: str
    percent: float          # 0.0 to 100.0
    message: str = ""
    eta_seconds: Optional[float] = None

    def to_dict(self) -> dict:
        return {
            "job_id": self.job_id,
            "stage": self.stage,
            "percent": round(self.percent, 1),
            "message": self.message,
            "eta_seconds": self.eta_seconds,
        }


# ---------------------------------------------------------------------------
# Job state machine
# ---------------------------------------------------------------------------

class AnalysisJob:
    """
    Manages the state machine lifecycle for a single VOD analysis job.

    Thread-safe state transitions with an internal lock.
    Calls progress_cb(ProgressEvent) on each state change and significant
    progress update.
    """

    def __init__(
        self,
        job_id: str,
        vod_id: str,
        vod_path: str,
        job_dir: str,
        total_chunks: int,
        progress_cb: Optional[Callable] = None,
    ):
        self.job_id = job_id
        self.vod_id = vod_id
        self.vod_path = vod_path
        self.job_dir = job_dir
        self._lock = threading.Lock()
        self._cancel_event = threading.Event()
        self._progress_cb = progress_cb

        self.checkpoint = AnalysisCheckpoint(
            job_id=job_id,
            vod_id=vod_id,
            vod_path=vod_path,
            total_chunks=total_chunks,
            created_at=_now_iso(),
        )

    @classmethod
    def resume(
        cls,
        job_dir: str,
        progress_cb: Optional[Callable] = None,
    ) -> Optional["AnalysisJob"]:
        """
        Load an existing job from checkpoint.json.
        Returns None if the checkpoint is missing or corrupt.
        """
        cp = load_checkpoint(job_dir)
        if cp is None:
            return None
        if cp.status in TERMINAL_STATES:
            return None  # job is done; nothing to resume

        job = cls.__new__(cls)
        job.job_id = cp.job_id
        job.vod_id = cp.vod_id
        job.vod_path = cp.vod_path
        job.job_dir = job_dir
        job._lock = threading.Lock()
        job._cancel_event = threading.Event()
        job._progress_cb = progress_cb
        job.checkpoint = cp
        return job

    # ---- State transitions -------------------------------------------------

    def transition(self, new_state: str, message: str = "") -> None:
        with self._lock:
            if self.checkpoint.status in TERMINAL_STATES:
                return  # already done
            self.checkpoint.status = new_state
            save_checkpoint(self.checkpoint, self.job_dir)
        self._emit(new_state, 0.0, message)

    def mark_chunk_done(self, chunk_index: int, percent_total: float) -> None:
        with self._lock:
            if chunk_index not in self.checkpoint.completed_chunk_indices:
                self.checkpoint.completed_chunk_indices.append(chunk_index)
            save_checkpoint(self.checkpoint, self.job_dir)
        self._emit(self.checkpoint.status, percent_total, f"Chunk {chunk_index} complete")

    def mark_failed(self, reason: str) -> None:
        with self._lock:
            self.checkpoint.status = STATE_FAILED
            self.checkpoint.error_message = reason
            save_checkpoint(self.checkpoint, self.job_dir)
        self._emit(STATE_FAILED, 0.0, reason)
        cleanup_job_scratch(self.job_dir, keep_checkpoint=True)

    def mark_canceled(self) -> None:
        self._cancel_event.set()
        with self._lock:
            self.checkpoint.status = STATE_CANCELED
            save_checkpoint(self.checkpoint, self.job_dir)
        self._emit(STATE_CANCELED, 0.0, "Canceled by user")
        cleanup_job_scratch(self.job_dir, keep_checkpoint=False)

    def mark_paused(self) -> None:
        with self._lock:
            self.checkpoint.status = STATE_PAUSED
            save_checkpoint(self.checkpoint, self.job_dir)
        self._emit(STATE_PAUSED, 0.0, "Analysis paused by user")

    def mark_completed(
        self,
        triage_ledger_path: str,
        candidate_count: int,
        detailed_evidence_path: str | None = None,
        visual_evidence_path: str | None = None,
        candidate_highlights_path: str | None = None,
    ) -> None:
        if type(candidate_count) is not int or candidate_count < 0:
            raise ValueError("candidate_count must be a non-negative integer")
        with self._lock:
            self.checkpoint.status = STATE_COMPLETED_EMPTY if candidate_count == 0 else STATE_COMPLETED
            self.checkpoint.candidate_count = candidate_count
            self.checkpoint.error_message = None
            self.checkpoint.triage_ledger_path = triage_ledger_path
            if detailed_evidence_path:
                self.checkpoint.detailed_evidence_path = detailed_evidence_path
            if visual_evidence_path:
                self.checkpoint.visual_evidence_path = visual_evidence_path
            if candidate_highlights_path:
                self.checkpoint.candidate_highlights_path = candidate_highlights_path
            save_checkpoint(self.checkpoint, self.job_dir)
        message = "Analysis complete; no candidates found" if candidate_count == 0 else "Analysis complete"
        self._emit(self.checkpoint.status, 100.0, message)
        # Remove the large WAV scratch file; keep the small ledger and evidence JSON.
        cleanup_job_scratch(self.job_dir, keep_checkpoint=True)

    def mark_partial(
        self,
        reason: str,
        triage_ledger_path: str | None = None,
        detailed_evidence_path: str | None = None,
        visual_evidence_path: str | None = None,
        candidate_highlights_path: str | None = None,
    ) -> None:
        if not isinstance(reason, str) or not reason.strip():
            raise ValueError("partial result reason is required")
        with self._lock:
            self.checkpoint.status = STATE_PARTIAL
            self.checkpoint.error_message = reason
            if triage_ledger_path:
                self.checkpoint.triage_ledger_path = triage_ledger_path
            if detailed_evidence_path:
                self.checkpoint.detailed_evidence_path = detailed_evidence_path
            if visual_evidence_path:
                self.checkpoint.visual_evidence_path = visual_evidence_path
            if candidate_highlights_path:
                self.checkpoint.candidate_highlights_path = candidate_highlights_path
            save_checkpoint(self.checkpoint, self.job_dir)
        self._emit(STATE_PARTIAL, 99.0, reason)
        cleanup_job_scratch(self.job_dir, keep_checkpoint=True)

    # ---- Cancellation -----------------------------------------------------

    @property
    def cancel_event(self) -> threading.Event:
        return self._cancel_event

    @property
    def is_canceled(self) -> bool:
        return self._cancel_event.is_set()

    # ---- Helpers ----------------------------------------------------------

    def set_wav_path(self, wav_path: str) -> None:
        with self._lock:
            self.checkpoint.wav_path = wav_path
            save_checkpoint(self.checkpoint, self.job_dir)

    def _emit(self, stage: str, percent: float, message: str = "") -> None:
        if self._progress_cb:
            try:
                self._progress_cb(ProgressEvent(
                    job_id=self.job_id,
                    stage=stage,
                    percent=percent,
                    message=message,
                ).to_dict())
            except Exception as exc:
                logger.warning("Progress callback failed for job=%s stage=%s: %s", self.job_id, stage, exc)


# ---------------------------------------------------------------------------
# Job ID and directory helpers
# ---------------------------------------------------------------------------

def make_job_id(vod_id: str) -> str:
    """Generate a stable, unique job ID for a given VOD."""
    import hashlib
    ts = str(int(time.time() * 1000))
    slug = hashlib.md5(f"{vod_id}:{ts}".encode()).hexdigest()[:8]
    return f"job_{vod_id}_{slug}"


def get_or_create_job_dir(cache_root: str, job_id: str) -> str:
    """Return the job directory path, creating it if necessary."""
    d = os.path.join(cache_root, job_id)
    os.makedirs(d, exist_ok=True)
    return d
