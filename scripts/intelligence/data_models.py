"""
Slice 3B.2 data models: model provenance, artifact verification, and
independent checkpoint persistence for detailed audio & semantic analysis.

Design rules (Slice 3B.2 authorization):
  - SHA-256 is verified BEFORE any model artifact is loaded; verification
    failure is always fatal (fail closed).
  - Placeholder hashes (all-zero, all-f, short, non-hex, or literal
    "PLACEHOLDER" strings) are rejected as expected values. A placeholder
    can never pass as accepted model verification.
  - Confidence or highlight scores are never fabricated here. Evidence
    records carry only model-reported values; absent evidence stays None.
  - Checkpoints are JSON, atomically persisted (.tmp + os.replace), and
    independent of the Slice 3B.1 coarse-analysis checkpoint.
"""

import hashlib
import json
import os
import re
import time
from dataclasses import asdict, dataclass, field
from typing import Dict, List, Optional


# ---------------------------------------------------------------------------
# Status vocabulary (incomplete and canceled are distinct from completed)
# ---------------------------------------------------------------------------

STATUS_NOT_STARTED = "NOT_STARTED"
STATUS_COMPLETED = "COMPLETED"
STATUS_PARTIAL = "PARTIAL"          # started, some units done, none canceled
STATUS_FAILED = "FAILED"
STATUS_CANCELED = "CANCELED"

PROCESSING_STATES = {
    STATUS_NOT_STARTED,
    STATUS_COMPLETED,
    STATUS_PARTIAL,
    STATUS_FAILED,
    STATUS_CANCELED,
}


def now_iso_utc() -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


# ---------------------------------------------------------------------------
# Artifact verification
# ---------------------------------------------------------------------------

class ArtifactVerificationError(RuntimeError):
    """Model artifact missing, unverifiable, or hash mismatch. Fail closed."""


_SHA256_RE = re.compile(r"^[0-9a-f]{64}$")


def is_placeholder_sha256(value: str) -> bool:
    """True when the value cannot be a real artifact digest.

    Rejects non-strings, wrong length, non-hex, all-zero, all-f, and the
    literal words PLACEHOLDER or CHANGEME.
    """
    if not isinstance(value, str):
        return True
    candidate = value.strip().lower()
    if not _SHA256_RE.match(candidate):
        return True
    if candidate == "0" * 64 or candidate == "f" * 64:
        return True
    if "placeholder" in candidate or "changeme" in candidate:
        return True
    return False


def sha256_file(path: str, chunk_size: int = 1024 * 1024) -> str:
    """Streaming SHA-256 of a file; OSError propagates to the caller."""
    digest = hashlib.sha256()
    with open(path, "rb") as fh:
        while True:
            chunk = fh.read(chunk_size)
            if not chunk:
                break
            digest.update(chunk)
    return digest.hexdigest()


@dataclass
class ModelProvenance:
    """
    Declares and verifies one model artifact.

    Expected values must be captured from a reproducible trusted source at
    provision time (see the module docstring of the consuming runtime).
    verify() re-derives the actual digest from the file bytes on every load.
    """

    name: str
    artifact_path: str
    sha256_expected: str
    source_url: str
    license: str
    runtime: str                     # e.g. "tensorflow-cpu", "ctranslate2"
    runtime_version: Optional[str] = None
    revision: Optional[str] = None   # pinned upstream revision/tag, if any
    verified_at_utc: Optional[str] = None
    extra: Dict[str, object] = field(default_factory=dict)

    def to_dict(self) -> dict:
        return asdict(self)

    @classmethod
    def from_dict(cls, d: dict) -> "ModelProvenance":
        return cls(
            name=d["name"],
            artifact_path=d["artifact_path"],
            sha256_expected=d["sha256_expected"],
            source_url=d["source_url"],
            license=d["license"],
            runtime=d["runtime"],
            runtime_version=d.get("runtime_version"),
            revision=d.get("revision"),
            verified_at_utc=d.get("verified_at_utc"),
            extra=dict(d.get("extra", {})),
        )

    def verify(self) -> str:
        """Verify the artifact bytes against the expected digest. Fail closed.

        Returns the actual digest. Raises ArtifactVerificationError when the
        expected value is a placeholder, the file is missing, or the digest
        differs. The caller may only load the artifact after this returns.
        """
        if is_placeholder_sha256(self.sha256_expected):
            raise ArtifactVerificationError(
                f"Refusing to verify {self.name}: expected SHA-256 is a "
                f"placeholder ({self.sha256_expected!r}). Capture the real "
                "digest from a reproducible trusted source first."
            )
        if not os.path.isfile(self.artifact_path):
            raise ArtifactVerificationError(
                f"Model artifact not found: {self.artifact_path}"
            )
        actual = sha256_file(self.artifact_path)
        if actual != self.sha256_expected.lower():
            raise ArtifactVerificationError(
                f"Model artifact SHA-256 mismatch for {self.name}.\n"
                f"  Expected: {self.sha256_expected.lower()}\n"
                f"  Actual:   {actual}\n"
                f"  Source:   {self.source_url}"
            )
        self.verified_at_utc = now_iso_utc()
        return actual


# ---------------------------------------------------------------------------
# Independent Slice 3B.2 checkpoint
# ---------------------------------------------------------------------------

class DetailedCheckpoint:
    """
    Independent checkpoint for detailed analysis (Slice 3B.2).

    Tracks per-unit state for any iterable processing unit (typically ledger
    interval indices) plus the aggregate status. Persistence is atomic and
    layout-compatible with the Slice 3B.1 conventions (JSON, .tmp rename).

    Resume contract: a unit listed in completed_units was fully persisted
    before the checkpoint write, so resume skips it without duplicating
    results. canceled_at records the unit index where cancellation was
    requested so partial results stay distinguishable from completed ones.
    """

    FILENAME = "detailed_checkpoint.json"

    def __init__(
        self,
        job_id: str,
        vod_id: str,
        total_units: int,
        unit_kind: str = "ledger_interval",
    ):
        self.job_id = job_id
        self.vod_id = vod_id
        self.unit_kind = unit_kind
        self.total_units = total_units
        self.status = STATUS_NOT_STARTED
        self.completed_units: List[int] = []
        self.failed_units: Dict[str, str] = {}      # unit key -> error message
        self.canceled_at_unit: Optional[int] = None
        self.created_utc = now_iso_utc()
        self.updated_utc = self.created_utc

    # ---- unit bookkeeping --------------------------------------------------

    def mark_unit_completed(self, unit_index: int) -> None:
        if unit_index not in self.completed_units:
            self.completed_units.append(unit_index)
        self.failed_units.pop(str(unit_index), None)
        self._refresh_status()

    def mark_unit_failed(self, unit_index: int, message: str) -> None:
        self.failed_units[str(unit_index)] = str(message)
        self._refresh_status()

    def mark_canceled(self, at_unit: Optional[int]) -> None:
        self.canceled_at_unit = at_unit
        self.status = STATUS_CANCELED

    def _refresh_status(self) -> None:
        if self.canceled_at_unit is not None:
            self.status = STATUS_CANCELED
        elif self.failed_units:
            self.status = STATUS_FAILED
        elif len(self.completed_units) >= self.total_units and self.total_units > 0:
            self.status = STATUS_COMPLETED
        elif self.completed_units:
            self.status = STATUS_PARTIAL
        else:
            self.status = STATUS_NOT_STARTED

    def is_unit_done(self, unit_index: int) -> bool:
        return unit_index in self.completed_units

    @property
    def is_canceled(self) -> bool:
        return self.canceled_at_unit is not None

    # ---- persistence -------------------------------------------------------

    def to_dict(self) -> dict:
        return {
            "schema_kind": "detailed_checkpoint",
            "job_id": self.job_id,
            "vod_id": self.vod_id,
            "unit_kind": self.unit_kind,
            "total_units": self.total_units,
            "status": self.status,
            "completed_units": sorted(self.completed_units),
            "failed_units": dict(self.failed_units),
            "canceled_at_unit": self.canceled_at_unit,
            "created_utc": self.created_utc,
            "updated_utc": self.updated_utc,
        }

    @classmethod
    def from_dict(cls, d: dict) -> "DetailedCheckpoint":
        if d.get("schema_kind") != "detailed_checkpoint":
            raise ValueError("not a detailed_checkpoint document")
        cp = cls(
            job_id=d["job_id"],
            vod_id=d["vod_id"],
            total_units=int(d["total_units"]),
            unit_kind=d.get("unit_kind", "ledger_interval"),
        )
        cp.created_utc = d.get("created_utc", cp.created_utc)
        cp.updated_utc = d.get("updated_utc", cp.updated_utc)
        cp.status = d.get("status", STATUS_NOT_STARTED)
        cp.completed_units = [int(i) for i in d.get("completed_units", [])]
        cp.failed_units = {str(k): str(v) for k, v in d.get("failed_units", {}).items()}
        canceled_at = d.get("canceled_at_unit")
        cp.canceled_at_unit = int(canceled_at) if canceled_at is not None else None
        return cp

    def save(self, directory: str) -> str:
        """Atomic JSON write to <directory>/detailed_checkpoint.json."""
        self.updated_utc = now_iso_utc()
        self._refresh_status()
        os.makedirs(directory, exist_ok=True)
        path = os.path.join(directory, self.FILENAME)
        tmp = path + ".tmp"
        with open(tmp, "w", encoding="utf-8") as fh:
            json.dump(self.to_dict(), fh, indent=2)
        os.replace(tmp, path)
        return path

    @classmethod
    def load(cls, directory: str) -> Optional["DetailedCheckpoint"]:
        path = os.path.join(directory, cls.FILENAME)
        if not os.path.isfile(path):
            return None
        try:
            with open(path, encoding="utf-8") as fh:
                return cls.from_dict(json.load(fh))
        except (json.JSONDecodeError, KeyError, TypeError, ValueError):
            return None
