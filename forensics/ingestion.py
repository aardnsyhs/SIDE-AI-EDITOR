"""Read-only, metadata-only ingestion and versioned provenance validation.

No raster export, explicit frame decoding/selection, rendering, or independent counting.
ffprobe may internally inspect/decode packets for stream discovery.
See README.md for the evidence model and exact-time conventions.
"""

from __future__ import annotations

import argparse
import copy
import hashlib
import json
import math
import os
import re
import shutil
import stat
import subprocess
import sys
from datetime import datetime, timezone
from fractions import Fraction
from pathlib import Path
from typing import Any

SCHEMA_VERSION = "1.0.0"
UNCONFIRMED = "UNCONFIRMED — SOURCE FRAME CORRESPONDENCE NOT ESTABLISHED"
METADATA_REPORTED = "METADATA_REPORTED"
FRAME_INDEX_CONVENTION = "ZERO_BASED_DECODED_PRESENTATION_INDEX"
SOURCE_EXTENSIONS = {".mp4", ".webm", ".wav"}
FORMAT_WHITELIST = "mov,matroska,webm,wav"
FORMAT_ALIASES = {"mov", "mp4", "m4a", "3gp", "3g2", "mj2", "matroska", "webm", "wav"}
PROBE_FLAGS = (
    "-v",
    "error",
    "-protocol_whitelist",
    "file",
    "-format_whitelist",
    FORMAT_WHITELIST,
    "-show_format",
    "-show_streams",
    "-of",
    "json",
)
ROLES = {
    "source",
    "extracted_frame",
    "intermediate",
    "render_input",
    "final_output",
    "other",
}
STREAM_INTS = ("index", "width", "height", "start_pts", "duration_ts", "channels")
STREAM_STRINGS = (
    "codec_type",
    "codec_name",
    "codec_long_name",
    "pix_fmt",
    "sample_aspect_ratio",
    "display_aspect_ratio",
    "r_frame_rate",
    "avg_frame_rate",
    "time_base",
    "start_time",
    "duration",
    "nb_frames",
    "nb_read_frames",
    "nb_read_packets",
    "sample_fmt",
    "sample_rate",
    "channel_layout",
    "color_range",
    "color_space",
    "color_primaries",
    "color_transfer",
)
FORMAT_INTS = ("nb_streams", "nb_programs", "probe_score")
FORMAT_STRINGS = (
    "filename",
    "format_name",
    "format_long_name",
    "start_time",
    "duration",
    "size",
    "bit_rate",
)
COORDINATES = (
    "source_asset_id",
    "source_asset_sha256",
    "source_stream_index",
    "source_frame_index",
    "source_frame_index_convention",
    "source_pts",
    "source_time_base",
    "source_timestamp",
    "extracted_asset_id",
    "extracted_asset_sha256",
    "extraction_stage_id",
    "extraction_identity",
    "render_input_asset_id",
    "render_input_asset_sha256",
    "render_input_stream_index",
    "render_input_frame_index",
    "render_input_frame_index_convention",
    "render_input_pts",
    "render_input_time_base",
    "render_input_timestamp",
    "output_asset_id",
    "output_asset_sha256",
    "output_stream_index",
    "output_frame_index",
    "output_frame_index_convention",
    "output_pts",
    "output_time_base",
    "output_timestamp",
)


class IngestionError(ValueError):
    """Invalid input or unavailable evidence; never replaced with guessed metadata."""


class FileChangedError(IngestionError):
    """An input or tool changed during the evidence collection window."""


class ProbeError(IngestionError):
    """ffprobe failed, timed out, or returned invalid metadata."""


class ProvenanceValidationError(IngestionError):
    """The schema or cross-record provenance invariants failed."""


def parse_time_base(value: str) -> Fraction:
    """Parse a strictly positive integer/integer time base, without floats."""
    if not isinstance(value, str) or not re.fullmatch(r"[0-9]+/[0-9]+", value):
        raise IngestionError(
            "time_base must be a positive numerator/denominator string"
        )
    try:
        numerator, denominator = map(int, value.split("/"))
    except ValueError as exc:
        raise IngestionError(
            "time_base integers exceed the supported input size"
        ) from exc
    if numerator <= 0 or denominator <= 0:
        raise IngestionError(
            "time_base numerator and denominator must both be positive"
        )
    return Fraction(numerator, denominator)


def parse_seconds(value: str) -> Fraction:
    """Signed integer, decimal, or rational seconds; no exponents or clock syntax."""
    if not isinstance(value, str) or not re.fullmatch(
        r"[+-]?[0-9]+(?:\.[0-9]+|/[0-9]+)?", value
    ):
        raise IngestionError("seconds must be an integer, decimal, or rational string")
    try:
        return Fraction(value)
    except (ValueError, ZeroDivisionError) as exc:
        raise IngestionError("seconds denominator must be positive") from exc


def _rational(value: Fraction) -> str:
    return f"{value.numerator}/{value.denominator}"


def pts_to_timestamp(native_pts: int, time_base: str) -> str:
    """Return the exact native PTS timestamp as reduced rational seconds."""
    if type(native_pts) is not int:
        raise IngestionError("native_pts must be an integer (not a float or bool)")
    return _rational(native_pts * parse_time_base(time_base))


def _require_native_int(value: Any, name: str, *, minimum: int | None = None) -> None:
    """Strict native integer (F5): type() is exact, so bool (an int subclass)
    and mathematically integral floats like 0.0 are rejected. JSON Schema Draft
    2020-12 deliberately treats zero-fraction numbers as integers, so schema
    validation alone cannot enforce this distinction."""
    if type(value) is not int:
        raise IngestionError(f"{name} must be an integer (not a float or bool)")
    if minimum is not None and value < minimum:
        raise IngestionError(f"{name} must be at least {minimum}")


def _frame_rate(value: str | None) -> str | None:
    return None if value in (None, "0/0") else _rational(parse_time_base(value))


def _local_file(value: str | os.PathLike[str]) -> Path:
    raw = os.fspath(value)
    if not isinstance(raw, str) or not raw or "\x00" in raw or raw.startswith("-"):
        raise IngestionError("input must be a local filename, not an option")
    if raw.startswith(("//", "\\\\")):
        raise IngestionError("network/UNC paths are not permitted")
    if re.match(r"^[A-Za-z][A-Za-z0-9+.-]*:", raw) and not re.match(
        r"^[A-Za-z]:[\\/]", raw
    ):
        raise IngestionError("URLs and protocol inputs are not permitted")
    try:
        path = Path(raw).resolve(strict=True)
        if not stat.S_ISREG(path.stat().st_mode):
            raise IngestionError(f"not a regular file: {path}")
        return path
    except (OSError, RuntimeError) as exc:
        raise IngestionError(f"cannot resolve local file {raw!r}: {exc}") from exc


def _snapshot(path: Path) -> tuple[int, ...]:
    info = path.stat()
    if not stat.S_ISREG(info.st_mode):
        raise FileChangedError(f"no longer a regular file: {path}")
    return _stat_key(info)


def _stat_key(info: os.stat_result) -> tuple[int, ...]:
    return (
        info.st_dev,
        info.st_ino,
        info.st_size,
        info.st_mtime_ns,
        info.st_ctime_ns,
        stat.S_IFMT(info.st_mode),
    )


def _assert_unchanged(path: Path, baseline: tuple[int, ...]) -> None:
    try:
        if _snapshot(path) == baseline:
            return
    except OSError:
        pass
    raise FileChangedError(f"file changed during hashing/probing: {path}")


def _hash_file(path: Path, baseline: tuple[int, ...]) -> str:
    digest = hashlib.sha256()
    try:
        with path.open("rb") as source:
            descriptor_baseline = _stat_key(os.fstat(source.fileno()))
            # Windows stat/fstat can disagree on ctime semantics. Compare ctime
            # within each API, while comparing identity/size/mtime across APIs.
            if (
                descriptor_baseline[:4] != baseline[:4]
                or descriptor_baseline[5] != baseline[5]
            ):
                raise FileChangedError(f"file changed before hashing: {path}")
            while chunk := source.read(1024 * 1024):
                digest.update(chunk)
            if _stat_key(os.fstat(source.fileno())) != descriptor_baseline:
                raise FileChangedError(f"file changed while hashing: {path}")
    except OSError as exc:
        raise IngestionError(f"cannot hash {path}: {exc}") from exc
    _assert_unchanged(path, baseline)
    return digest.hexdigest()


def _expected_hash(expected: str | None, actual: str) -> None:
    if expected is None:
        return
    if not isinstance(expected, str) or not re.fullmatch(r"[0-9a-fA-F]{64}", expected):
        raise IngestionError(
            "expected_sha256 must contain exactly 64 hexadecimal characters"
        )
    if actual != expected.lower():
        raise IngestionError(
            f"SHA256 mismatch: expected {expected.lower()}, obtained {actual}"
        )


def sha256_file(
    path: str | os.PathLike[str], *, expected_sha256: str | None = None
) -> str:
    """Stream the complete file read-only, checking identity/stat stability."""
    resolved = _local_file(path)
    baseline = _snapshot(resolved)
    actual = _hash_file(resolved, baseline)
    _expected_hash(expected_sha256, actual)
    return actual


def _run(argv: list[str], timeout: float) -> str:
    try:
        result = subprocess.run(
            argv,
            shell=False,
            capture_output=True,
            timeout=timeout,
            stdin=subprocess.DEVNULL,
            check=False,
        )
    except subprocess.TimeoutExpired as exc:
        raise ProbeError(f"ffprobe timed out after {timeout} seconds") from exc
    except OSError as exc:
        raise ProbeError(f"cannot execute ffprobe: {exc}") from exc
    if result.returncode:
        error = result.stderr.decode("utf-8", errors="replace")
        raise ProbeError(f"ffprobe exited {result.returncode}: {error}")
    try:
        # text=True would translate CRLF, destroying the original stdout string.
        return result.stdout.decode("utf-8", errors="strict")
    except UnicodeDecodeError as exc:
        raise ProbeError("ffprobe stdout is not UTF-8") from exc


def _json_object(text: str) -> dict[str, Any]:
    def pairs(items: list[tuple[str, Any]]) -> dict[str, Any]:
        result: dict[str, Any] = {}
        for key, value in items:
            if key in result:
                raise ValueError(f"duplicate JSON key: {key}")
            result[key] = value
        return result

    def bad_constant(value: str) -> None:
        raise ValueError(f"non-finite JSON number: {value}")

    try:
        result = json.loads(text, object_pairs_hook=pairs, parse_constant=bad_constant)
    except (ValueError, RecursionError) as exc:
        raise ProbeError(f"invalid ffprobe JSON: {exc}") from exc
    if not isinstance(result, dict):
        raise ProbeError("ffprobe JSON must be an object")
    try:
        _ensure_json(result)
    except ProvenanceValidationError as exc:
        raise ProbeError(f"invalid ffprobe JSON: {exc}") from exc
    return result


def _fields(
    record: dict[str, Any], integers: tuple[str, ...], strings: tuple[str, ...]
) -> dict[str, Any]:
    result = {}
    for key in integers + strings:
        value = record.get(key)
        expected = int if key in integers else str
        if value is not None and type(value) is not expected:
            raise ProbeError(
                f"ffprobe field {key} must be {expected.__name__} or missing/null"
            )
        if (
            expected is int
            and value is not None
            and key not in ("start_pts", "duration_ts")
            and value < 0
        ):
            raise ProbeError(f"ffprobe field {key} must be nonnegative")
        result[key] = value
    return result


def normalize_metadata(metadata: dict[str, Any]) -> dict[str, Any]:
    """Keep original strings and native integer fields; absent values become None."""
    if not isinstance(metadata, dict) or "error" in metadata:
        raise ProbeError("ffprobe returned an error or non-object metadata")
    if "format" not in metadata and "streams" not in metadata:
        raise ProbeError("ffprobe returned neither format nor streams metadata")
    container, streams = metadata.get("format", {}), metadata.get("streams", [])
    if not isinstance(container, dict) or not isinstance(streams, list):
        raise ProbeError(
            "ffprobe format must be an object and streams must be an array"
        )
    normalized_streams = []
    indices = set()
    for stream in streams:
        if not isinstance(stream, dict):
            raise ProbeError("ffprobe stream must be an object")
        item = _fields(stream, STREAM_INTS, STREAM_STRINGS)
        index = item["index"]
        if index is not None:
            if index < 0 or index in indices:
                raise ProbeError(
                    "ffprobe stream indices must be nonnegative and unique"
                )
            indices.add(index)
        try:
            item["time_base_exact"] = (
                None
                if item["time_base"] is None
                else _rational(parse_time_base(item["time_base"]))
            )
            for field in ("r_frame_rate", "avg_frame_rate"):
                item[field + "_exact"] = _frame_rate(item[field])
        except IngestionError as exc:
            raise ProbeError(f"invalid ffprobe rational: {exc}") from exc
        item["status"] = METADATA_REPORTED
        normalized_streams.append(item)
    return {
        "container": _fields(container, FORMAT_INTS, FORMAT_STRINGS),
        "streams": normalized_streams,
        "status": METADATA_REPORTED,
        "count_method": "NOT_INDEPENDENTLY_COUNTED",
    }


def _ensure_json(value: Any) -> None:
    if value is None or type(value) in (str, int, bool):
        return
    if type(value) is float and math.isfinite(value):
        return
    if type(value) is list:
        for item in value:
            _ensure_json(item)
        return
    if type(value) is dict and all(type(key) is str for key in value):
        for item in value.values():
            _ensure_json(item)
        return
    raise ProvenanceValidationError(
        "records must contain only finite JSON values and string keys"
    )


def canonical_record_sha256(record: dict[str, Any]) -> str:
    """Hash canonical UTF-8 JSON excluding only the top-level record_sha256 field."""
    payload = {key: value for key, value in record.items() if key != "record_sha256"}
    _ensure_json(payload)
    try:
        raw = json.dumps(
            payload,
            sort_keys=True,
            separators=(",", ":"),
            ensure_ascii=False,
            allow_nan=False,
        ).encode("utf-8")
    except (ValueError, UnicodeError) as exc:
        raise ProvenanceValidationError(
            f"record cannot be canonicalized: {exc}"
        ) from exc
    return hashlib.sha256(raw).hexdigest()


def _seal(record: dict[str, Any]) -> dict[str, Any]:
    record["record_sha256"] = canonical_record_sha256(record)
    return record


def interval_spec(interval: dict[str, Any]) -> dict[str, Any]:
    """Copy the immutable declared count scope, without counts or evidence backrefs.

    Requested boundaries remain requested; no selected end/duration is invented.
    Changing reason/status/backrefs does not change this scope. Asset identity,
    requested boundaries and the exact selected native anchor do change it.
    """
    return copy.deepcopy(
        {
            "id": interval["id"],
            "asset_id": interval["asset_id"],
            "asset_sha256": interval["asset_sha256"],
            "requested": interval["requested"],
            "selected": {
                key: interval["selected"][key]
                for key in (
                    "stream_index",
                    "native_pts",
                    "time_base",
                    "timestamp",
                    "method",
                )
            },
        }
    )


def _check_probe_format(normalized: dict[str, Any]) -> None:
    name = normalized["container"]["format_name"]
    if name is not None and not set(name.split(",")) <= FORMAT_ALIASES:
        raise ProbeError(f"unsupported reported container format: {name!r}")


def ingest_media(
    input_path: str | os.PathLike[str],
    *,
    ffprobe: str | os.PathLike[str] = "ffprobe",
    expected_sha256: str | None = None,
    timeout: float = 30,
    asset_id: str = "asset-1",
    roles: tuple[str, ...] = ("source",),
) -> dict[str, Any]:
    """Return {asset, metadata_record, tool}; hash+probe with one stat-stability window.

    Trusted local .mp4/.webm/.wav foundation, not an adversarial-media sandbox.
    Protocol/demuxer whitelists do not isolate OS file access or network shares.
    """
    if (
        isinstance(timeout, bool)
        or not isinstance(timeout, (int, float))
        or not math.isfinite(timeout)
        or timeout <= 0
    ):
        raise IngestionError("timeout must be finite and positive")
    if not roles or len(set(roles)) != len(roles) or not set(roles) <= ROLES:
        raise IngestionError("invalid or duplicate asset roles")
    path = _local_file(input_path)
    if path.suffix.lower() not in SOURCE_EXTENSIONS:
        raise IngestionError(
            "unsupported source extension; expected .mp4, .webm or .wav"
        )
    baseline = _snapshot(path)
    tool_path = None
    tool_baseline = None
    try:
        digest = _hash_file(path, baseline)
        _expected_hash(expected_sha256, digest)
        executable = shutil.which(os.fspath(ffprobe))
        if executable is None:
            raise ProbeError(f"ffprobe executable not found: {ffprobe}")
        tool_path = _local_file(executable)
        tool_baseline = _snapshot(tool_path)
        tool_digest = _hash_file(tool_path, tool_baseline)
        version_stdout = _run([str(tool_path), "-version"], timeout)
        if not version_stdout.strip():
            raise ProbeError("ffprobe returned an empty version")
        tool_id = "ffprobe-" + tool_digest
        tool = {
            "id": tool_id,
            "name": "ffprobe",
            "path": str(tool_path),
            "sha256": tool_digest,
            "version": version_stdout.splitlines()[0],
            "version_stdout": version_stdout,
            "status": "VERIFIED",
            "reason": "Executable bytes hashed; version is the executable's own report.",
        }
        command = [str(tool_path), *PROBE_FLAGS, str(path)]
        stdout = _run(command, timeout)
        metadata = _json_object(stdout)
        normalized = normalize_metadata(metadata)
        _check_probe_format(normalized)
        asset = {
            "id": asset_id,
            "roles": list(roles),
            "path": str(path),
            "availability": "LOCAL",
            "sha256": digest,
            "hash_status": "VERIFIED",
            "reason": "Full-file SHA256; stable before/after hash and probe statistics.",
            "size_bytes": baseline[2],
            "parent_ids": [],
        }
        record = _seal(
            {
                "id": asset_id + ":metadata",
                "kind": "ffprobe",
                "asset_id": asset_id,
                "asset_sha256": digest,
                "tool_id": tool_id,
                "tool_sha256": tool_digest,
                "command": command,
                "stdout_json": stdout,
                "parsed_metadata": metadata,
                "normalized": normalized,
                "status": METADATA_REPORTED,
                "reason": "ffprobe-reported metadata, not independently counted or frame-matched.",
            }
        )
        return {"asset": asset, "metadata_record": record, "tool": tool}
    finally:
        _assert_unchanged(path, baseline)
        if tool_path is not None and tool_baseline is not None:
            _assert_unchanged(tool_path, tool_baseline)


def make_unknown_asset(
    asset_id: str,
    *,
    roles: tuple[str, ...] = ("other",),
    availability: str = "HISTORICAL",
    path: str | None = None,
    parent_ids: tuple[str, ...] = (),
    reason: str,
) -> dict[str, Any]:
    """Describe unavailable/external evidence without inventing a hash or command."""
    return {
        "id": asset_id,
        "roles": list(roles),
        "path": path,
        "availability": availability,
        "sha256": None,
        "hash_status": "UNKNOWN",
        "reason": reason,
        "size_bytes": None,
        "parent_ids": list(parent_ids),
    }


def make_pts_evidence(
    record_id: str,
    asset_id: str,
    *,
    asset_sha256: str | None,
    stream_index: int,
    native_pts: int,
    time_base: str,
    raw_measurements: dict[str, Any],
    reason: str,
    tool_id: str | None = None,
    tool_sha256: str | None = None,
) -> dict[str, Any]:
    """Record supplied PTS evidence and declared asset/tool byte identities."""
    _require_native_int(stream_index, "stream_index", minimum=0)
    _require_native_int(native_pts, "native_pts")
    return _seal(
        {
            "id": record_id,
            "kind": "selected_pts",
            "asset_id": asset_id,
            "asset_sha256": asset_sha256,
            "tool_id": tool_id,
            "tool_sha256": tool_sha256,
            "stream_index": stream_index,
            "native_pts": native_pts,
            "time_base": time_base,
            "timestamp": pts_to_timestamp(native_pts, time_base),
            "raw_measurements": copy.deepcopy(raw_measurements),
            "status": METADATA_REPORTED,
            "reason": reason,
        }
    )


def make_frame_count_evidence(
    record_id: str,
    asset_id: str,
    *,
    asset_sha256: str | None,
    interval: dict[str, Any],
    stream_index: int,
    frame_count: int,
    counting_method: str,
    status: str,
    raw_measurements: dict[str, Any],
    reason: str,
    tool_id: str | None = None,
    tool_sha256: str | None = None,
) -> dict[str, Any]:
    """Bind a supplied count to declared bytes and interval scope; execute nothing."""
    _require_native_int(stream_index, "stream_index", minimum=0)
    _require_native_int(frame_count, "frame_count", minimum=0)
    scope = interval_spec(interval)
    return _seal(
        {
            "id": record_id,
            "kind": "frame_count",
            "asset_id": asset_id,
            "asset_sha256": asset_sha256,
            "interval_id": interval["id"],
            "interval_spec": scope,
            "interval_spec_sha256": canonical_record_sha256(scope),
            "tool_id": tool_id,
            "tool_sha256": tool_sha256,
            "stream_index": stream_index,
            "frame_count": frame_count,
            "counting_method": counting_method,
            "status": status,
            "raw_measurements": copy.deepcopy(raw_measurements),
            "reason": reason,
        }
    )


def make_interval(
    interval_id: str,
    asset_id: str,
    *,
    asset_sha256: str | None,
    requested_start: str | None = None,
    requested_duration: str | None = None,
    stream_index: int | None = None,
    native_pts: int | None = None,
    time_base: str | None = None,
    evidence_refs: tuple[str, ...] = (),
    frame_count: int | None = None,
    count_status: str = "UNKNOWN",
    counting_method: str | None = None,
    count_evidence_refs: tuple[str, ...] = (),
    source_mapping_status: str = UNCONFIRMED,
) -> dict[str, Any]:
    """Separate requested seek, evidenced native anchor and supplied count claims."""
    if requested_start is not None:
        parse_seconds(requested_start)
    if requested_duration is not None and parse_seconds(requested_duration) <= 0:
        raise IngestionError("requested duration must be positive")
    if stream_index is not None:
        _require_native_int(stream_index, "stream_index", minimum=0)
    if native_pts is not None:
        _require_native_int(native_pts, "native_pts")
    if frame_count is not None:
        _require_native_int(frame_count, "frame_count", minimum=0)
    selected = any(value is not None for value in (stream_index, native_pts, time_base))
    if selected and (
        stream_index is None
        or native_pts is None
        or time_base is None
        or not evidence_refs
    ):
        raise IngestionError(
            "selection requires stream_index, native_pts, time_base and evidence_refs"
        )
    return _seal(
        {
            "id": interval_id,
            "asset_id": asset_id,
            "asset_sha256": asset_sha256,
            "requested": {
                "seek_timestamp": requested_start,
                "duration": requested_duration,
            },
            "selected": {
                "stream_index": stream_index,
                "native_pts": native_pts,
                "time_base": time_base,
                "timestamp": pts_to_timestamp(native_pts, time_base)
                if selected
                else None,
                "method": "NATIVE_PTS" if selected else "UNSELECTED",
                "evidence_refs": list(evidence_refs),
                "frame_count": frame_count,
                "count_status": count_status,
                "counting_method": counting_method,
                "count_evidence_refs": list(count_evidence_refs),
            },
            "source_mapping_status": source_mapping_status,
            "status": METADATA_REPORTED if selected else "REQUESTED",
        }
    )


def make_frame_mapping(
    mapping_id: str,
    *,
    source_asset_id: str | None = None,
    source_asset_sha256: str | None,
    source_stream_index: int | None = None,
    source_frame_index: int | None = None,
    source_frame_index_convention: str | None = None,
    source_pts: int | None = None,
    source_time_base: str | None = None,
    extracted_asset_id: str | None = None,
    extracted_asset_sha256: str | None,
    extraction_stage_id: str | None = None,
    extraction_identity: str | None = None,
    render_input_asset_id: str | None = None,
    render_input_asset_sha256: str | None,
    render_input_stream_index: int | None = None,
    render_input_frame_index: int | None = None,
    render_input_frame_index_convention: str | None = None,
    render_input_pts: int | None = None,
    render_input_time_base: str | None = None,
    output_asset_id: str | None = None,
    output_asset_sha256: str | None,
    output_stream_index: int | None = None,
    output_frame_index: int | None = None,
    output_frame_index_convention: str | None = None,
    output_pts: int | None = None,
    output_time_base: str | None = None,
    interval_id: str | None = None,
    evidence_refs: tuple[str, ...] = (),
    status: str = UNCONFIRMED,
    reason: str = "Metadata and byte hashes do not establish source-frame correspondence.",
) -> dict[str, Any]:
    """Describe independent coordinates, defaulting to explicitly unknown correspondence."""
    for name, value, minimum in (
        ("source_stream_index", source_stream_index, 0),
        ("source_frame_index", source_frame_index, 0),
        ("source_pts", source_pts, None),
        ("render_input_stream_index", render_input_stream_index, 0),
        ("render_input_frame_index", render_input_frame_index, 0),
        ("render_input_pts", render_input_pts, None),
        ("output_stream_index", output_stream_index, 0),
        ("output_frame_index", output_frame_index, 0),
        ("output_pts", output_pts, None),
    ):
        if value is not None:
            _require_native_int(value, name, minimum=minimum)
    timestamps = {}
    for endpoint, pts, base in (
        ("source", source_pts, source_time_base),
        ("render_input", render_input_pts, render_input_time_base),
        ("output", output_pts, output_time_base),
    ):
        if (pts is None) != (base is None):
            raise IngestionError(
                f"{endpoint}_pts and {endpoint}_time_base must be supplied together"
            )
        timestamps[endpoint] = None if pts is None else pts_to_timestamp(pts, base)
    return _seal(
        {
            "id": mapping_id,
            "source_asset_id": source_asset_id,
            "source_asset_sha256": source_asset_sha256,
            "source_stream_index": source_stream_index,
            "source_frame_index": source_frame_index,
            "source_frame_index_convention": source_frame_index_convention,
            "source_pts": source_pts,
            "source_time_base": source_time_base,
            "source_timestamp": timestamps["source"],
            "extracted_asset_id": extracted_asset_id,
            "extracted_asset_sha256": extracted_asset_sha256,
            "extraction_stage_id": extraction_stage_id,
            "extraction_identity": extraction_identity,
            "render_input_asset_id": render_input_asset_id,
            "render_input_asset_sha256": render_input_asset_sha256,
            "render_input_stream_index": render_input_stream_index,
            "render_input_frame_index": render_input_frame_index,
            "render_input_frame_index_convention": render_input_frame_index_convention,
            "render_input_pts": render_input_pts,
            "render_input_time_base": render_input_time_base,
            "render_input_timestamp": timestamps["render_input"],
            "output_asset_id": output_asset_id,
            "output_asset_sha256": output_asset_sha256,
            "output_stream_index": output_stream_index,
            "output_frame_index": output_frame_index,
            "output_frame_index_convention": output_frame_index_convention,
            "output_pts": output_pts,
            "output_time_base": output_time_base,
            "output_timestamp": timestamps["output"],
            "interval_id": interval_id,
            "evidence_refs": list(evidence_refs),
            "status": status,
            "reason": reason,
        }
    )


def make_correspondence_evidence(
    record_id: str,
    mapping: dict[str, Any],
    *,
    method: str,
    raw_measurements: dict[str, Any],
    reason: str,
) -> dict[str, Any]:
    """Attach supplied proof to explicit coordinates, not merely counts/file hashes.

    The caller is responsible for the truth and adequacy of the supplied evidence.
    Validation checks its structure, integrity and links, not the external assertion.
    """
    return _seal(
        {
            "id": record_id,
            "kind": "frame_correspondence",
            **{key: mapping[key] for key in COORDINATES},
            "interval_id": mapping.get("interval_id"),
            "method": method,
            "raw_measurements": copy.deepcopy(raw_measurements),
            "status": METADATA_REPORTED,
            "reason": reason,
        }
    )


def make_stage(
    stage_id: str,
    *,
    kind: str,
    inputs: list[dict[str, Any]],
    outputs: list[dict[str, Any]],
    reason: str,
    tool_ids: tuple[str, ...] = (),
    config_ids: tuple[str, ...] = (),
    interval_ids: tuple[str, ...] = (),
    command: list[str] | None = None,
    transform: dict[str, Any] | None = None,
    status: str = "UNKNOWN",
) -> dict[str, Any]:
    def link(asset: dict[str, Any]) -> dict[str, Any]:
        return {
            "asset_id": asset["id"],
            "roles": list(asset["roles"]),
            "sha256": asset["sha256"],
        }

    return {
        "id": stage_id,
        "kind": kind,
        "inputs": [link(item) for item in inputs],
        "outputs": [link(item) for item in outputs],
        "tool_ids": list(tool_ids),
        "config_ids": list(config_ids),
        "interval_ids": list(interval_ids),
        "command": copy.deepcopy(command),
        "transform": copy.deepcopy(transform),
        "status": status,
        "reason": reason,
    }


def build_manifest(
    *,
    manifest_id: str,
    assets: list[dict[str, Any]],
    metadata_records: list[dict[str, Any]] | None = None,
    intervals: list[dict[str, Any]] | None = None,
    stages: list[dict[str, Any]] | None = None,
    frame_mappings: list[dict[str, Any]] | None = None,
    tools: list[dict[str, Any]] | None = None,
    configs: list[dict[str, Any]] | None = None,
    uncertainties: list[dict[str, Any]] | None = None,
    created_utc: str | None = None,
) -> dict[str, Any]:
    """Assemble supplied graph records without inventing relationships or resealing them."""
    manifest = copy.deepcopy(
        {
            "schema_version": SCHEMA_VERSION,
            "id": manifest_id,
            "created_utc": created_utc
            or datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
            "assets": assets,
            "metadata_records": metadata_records or [],
            "intervals": intervals or [],
            "stages": stages or [],
            "frame_mappings": frame_mappings or [],
            "tools": tools or [],
            "configs": configs or [],
            "uncertainties": uncertainties or [],
        }
    )
    validate_manifest(manifest)
    return manifest


def load_schema() -> dict[str, Any]:
    with (
        Path(__file__)
        .with_name("provenance.schema.json")
        .open(encoding="utf-8") as source
    ):
        return json.load(source)


def _local_refs_only(value: Any) -> None:
    if isinstance(value, dict):
        for key, item in value.items():
            if key in ("$ref", "$dynamicRef") and (
                not isinstance(item, str) or not item.startswith("#")
            ):
                raise ProvenanceValidationError(
                    "external schema references are forbidden"
                )
            _local_refs_only(item)
    elif isinstance(value, list):
        for item in value:
            _local_refs_only(item)


def _utc_datetime(value: Any) -> bool:
    # jsonschema's optional RFC3339 dependency is not needed for our UTC format.
    if not isinstance(value, str):
        return True
    if not re.fullmatch(
        r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]+)?Z", value
    ):
        return False
    try:
        datetime.fromisoformat(value[:-1] + "+00:00")
    except ValueError:
        return False
    return True


def _same_json(left: Any, right: Any) -> bool:
    # Python equality treats True == 1 == 1.0; audit metadata must retain types.
    return json.dumps(
        left, sort_keys=True, ensure_ascii=False, allow_nan=False
    ) == json.dumps(right, sort_keys=True, ensure_ascii=False, allow_nan=False)


def validate_manifest(
    manifest: dict[str, Any], *, schema: dict[str, Any] | None = None
) -> None:
    """Validate Draft 2020-12 + formats, digests, types and graph/evidence consistency.

    Registry() is intentionally empty: validation must never retrieve remote schemas.
    """
    try:
        from jsonschema import Draft202012Validator, FormatChecker
        from jsonschema.exceptions import SchemaError, ValidationError
        from referencing import Registry
        from referencing.exceptions import Unresolvable
    except ImportError as exc:
        raise ProvenanceValidationError(
            "jsonschema (with referencing) is required for validation"
        ) from exc
    schema = load_schema() if schema is None else schema
    _ensure_json(manifest)
    _local_refs_only(schema)
    try:
        Draft202012Validator.check_schema(schema)
        checker = FormatChecker()
        checker.checks("date-time")(_utc_datetime)
        Draft202012Validator(
            schema, registry=Registry(), format_checker=checker
        ).validate(manifest)
    except (SchemaError, ValidationError, Unresolvable) as exc:
        raise ProvenanceValidationError(f"schema validation failed: {exc}") from exc
    try:
        _validate_graph(manifest)
    except IngestionError as exc:
        if isinstance(exc, ProvenanceValidationError):
            raise
        raise ProvenanceValidationError(str(exc)) from exc


def _require(condition: bool, message: str) -> None:
    if not condition:
        raise ProvenanceValidationError(message)


def _validate_strict_integers(manifest: dict[str, Any]) -> None:
    """F5 graph-pass defense: reject float/bool values in integer-constrained
    fields of manifests that were never built by the makers (for example JSON
    loaded from disk). Python's json parser preserves the int/float/bool type
    distinction on parsed values, and type() is exact, so bool (an int
    subclass) is rejected here just as it is by the makers."""
    for asset in manifest["assets"]:
        _require(
            asset["size_bytes"] is None
            or (type(asset["size_bytes"]) is int and asset["size_bytes"] >= 0),
            f"asset size_bytes must be a nonnegative integer: {asset['id']}",
        )
    for record in manifest["metadata_records"]:
        if record["kind"] in ("selected_pts", "frame_count"):
            _require(
                type(record["stream_index"]) is int and record["stream_index"] >= 0,
                f"stream index must be a nonnegative integer: {record['id']}",
            )
            field = "native_pts" if record["kind"] == "selected_pts" else "frame_count"
            _require(
                type(record[field]) is int and record[field] >= 0,
                f"{field} must be a nonnegative integer: {record['id']}",
            )
    for interval in manifest["intervals"]:
        for field, minimum in (
            ("stream_index", 0),
            ("native_pts", None),
            ("frame_count", 0),
        ):
            value = interval["selected"][field]
            _require(
                value is None or type(value) is int,
                f"selected {field} must be an integer (not a float or bool): "
                f"{interval['id']}",
            )
            _require(
                minimum is None or value is None or value >= minimum,
                f"selected {field} must be nonnegative: {interval['id']}",
            )
    for mapping in manifest["frame_mappings"]:
        for endpoint in ("source", "render_input", "output"):
            for suffix, minimum in (
                ("_stream_index", 0),
                ("_frame_index", 0),
                ("_pts", None),
            ):
                value = mapping[endpoint + suffix]
                _require(
                    value is None or type(value) is int,
                    f"{endpoint}{suffix} must be an integer (not a float or bool): "
                    f"{mapping['id']}",
                )
                _require(
                    minimum is None or value is None or value >= minimum,
                    f"{endpoint}{suffix} must be nonnegative: {mapping['id']}",
                )


def reconcile_output_endpoints(manifest: dict[str, Any]) -> dict[str, Any]:
    """F4: classify mappings per canonical output endpoint; fail closed on
    contradictions.

    Endpoint identity is (output_asset_id, output_stream_index). Frame identity
    requires a validated output_frame_index with its explicit convention
    (today a single convention, so no cross-convention normalization is
    performed; a future convention without a documented exact conversion must
    stay outside identity comparison). Equal rational presentation timestamps
    never merge or split frames: distinct decoded presentation frames may
    legitimately share a PTS. Missing evidence stays incomplete and
    timestamp-only evidence stays ambiguous; neither is a contradiction, and
    reconciliation never promotes UNCONFIRMED mappings. Must run after
    _validate_strict_integers so bools cannot enter the comparison keys.
    """
    report: dict[str, Any] = {
        "ambiguous": [],
        "incomplete": [],
        "identified": {},
        "contradictions": [],
    }
    groups: dict[tuple[str, int], list[dict[str, Any]]] = {}
    for mapping in manifest["frame_mappings"]:
        asset_id, stream_index = (
            mapping["output_asset_id"],
            mapping["output_stream_index"],
        )
        if asset_id is None or stream_index is None:
            report["incomplete"].append(mapping["id"])
            continue
        groups.setdefault((asset_id, stream_index), []).append(mapping)
    for (asset_id, stream_index), group in groups.items():
        identified: dict[tuple[int, str], list[dict[str, Any]]] = {}

        def timestamp_of(record: dict[str, Any]) -> Fraction | None:
            if record["output_pts"] is None:
                return None
            return record["output_pts"] * parse_time_base(record["output_time_base"])

        for mapping in group:
            frame, convention = (
                mapping["output_frame_index"],
                mapping["output_frame_index_convention"],
            )
            if frame is None:
                # Timestamps alone never identify a frame; duplicate-PTS media is real.
                kind = "ambiguous" if mapping["output_pts"] is not None else "incomplete"
                report[kind].append(mapping["id"])
                continue
            timestamp = timestamp_of(mapping)
            for other in identified.get((frame, convention), []):
                other_timestamp = timestamp_of(other)
                if (
                    timestamp is not None
                    and other_timestamp is not None
                    and timestamp != other_timestamp
                ):
                    report["contradictions"].append(
                        {
                            "endpoint": {
                                "output_asset_id": asset_id,
                                "output_stream_index": stream_index,
                            },
                            "output_frame_index": frame,
                            "frame_index_convention": convention,
                            "conflicting_mappings": [other["id"], mapping["id"]],
                            "presentation_timestamps": [
                                _rational(other_timestamp),
                                _rational(timestamp),
                            ],
                        }
                    )
            identified.setdefault((frame, convention), []).append(mapping)
        for (frame, convention), members in sorted(identified.items()):
            key = f"{asset_id}#{stream_index}#{frame}@{convention}"
            report["identified"][key] = [member["id"] for member in members]
    if report["contradictions"]:
        details = "; ".join(
            f"output frame {item['output_frame_index']} of asset "
            f"{item['endpoint']['output_asset_id']!r} stream "
            f"{item['endpoint']['output_stream_index']} claims conflicting "
            f"presentation timestamps {item['presentation_timestamps'][0]} and "
            f"{item['presentation_timestamps'][1]} (mappings "
            f"{item['conflicting_mappings'][0]!r}, {item['conflicting_mappings'][1]!r})"
            for item in report["contradictions"]
        )
        conflicted = {
            mapping_id
            for item in report["contradictions"]
            for mapping_id in item["conflicting_mappings"]
        }
        invalidated = sorted(
            mapping["id"]
            for mapping in manifest["frame_mappings"]
            if mapping["id"] in conflicted and mapping["status"] == "ESTABLISHED"
        )
        dependent = sorted(
            interval["id"]
            for interval in manifest["intervals"]
            if interval["source_mapping_status"] == "ESTABLISHED"
            and any(
                mapping["id"] in conflicted and mapping.get("interval_id") == interval["id"]
                for mapping in manifest["frame_mappings"]
            )
        )
        message = (
            "contradictory output frame coordinates; the conflicting ESTABLISHED "
            f"claims are invalidated: {details}"
        )
        if invalidated:
            message += f"; invalidated ESTABLISHED mappings: {invalidated}"
        if dependent:
            message += f"; dependent intervals: {dependent}"
        raise ProvenanceValidationError(message)
    return report


def _validate_graph(manifest: dict[str, Any]) -> None:
    groups = (
        "assets",
        "metadata_records",
        "intervals",
        "stages",
        "frame_mappings",
        "tools",
        "configs",
        "uncertainties",
    )
    all_ids = [manifest["id"]] + [
        item["id"] for group in groups for item in manifest[group]
    ]
    _require(len(set(all_ids)) == len(all_ids), "IDs must be globally unique")
    assets = {item["id"]: item for item in manifest["assets"]}
    tools = {item["id"]: item for item in manifest["tools"]}
    configs = {item["id"]: item for item in manifest["configs"]}
    records = {item["id"]: item for item in manifest["metadata_records"]}
    stages = {item["id"]: item for item in manifest["stages"]}
    intervals = {item["id"]: item for item in manifest["intervals"]}
    parents = {key: set(item["parent_ids"]) for key, item in assets.items()}
    for key, links in parents.items():
        _require(
            links <= assets.keys() and key not in links,
            "missing parent or self-parent link",
        )
    # Iterative topological traversal avoids recursion limits on long, valid asset graphs.
    remaining = {key: len(links) for key, links in parents.items()}
    children: dict[str, list[str]] = {key: [] for key in assets}
    for child, links in parents.items():
        for parent in links:
            children[parent].append(child)
    ready = [key for key, count in remaining.items() if count == 0]
    visited = 0
    while ready:
        key = ready.pop()
        visited += 1
        for child in children[key]:
            remaining[child] -= 1
            if remaining[child] == 0:
                ready.append(child)
    _require(visited == len(assets), "asset graph contains a cycle")
    # F5 must reject bool/float integer fields before F4 groups mappings by
    # those fields (True == 1 would otherwise collide with the integer 1).
    _validate_strict_integers(manifest)

    for stage in stages.values():
        input_ids = [item["asset_id"] for item in stage["inputs"]]
        output_ids = [item["asset_id"] for item in stage["outputs"]]
        _require(
            len(set(input_ids)) == len(input_ids)
            and len(set(output_ids)) == len(output_ids),
            "duplicate stage input/output",
        )
        _require(not set(input_ids) & set(output_ids), "stage self-link")
        for link in stage["inputs"] + stage["outputs"]:
            asset = assets.get(link["asset_id"])
            _require(asset is not None, "stage references missing asset")
            _require(
                link["sha256"] == asset["sha256"],
                "stage hash does not match asset hash",
            )
            _require(
                set(link["roles"]) == set(asset["roles"]),
                "stage roles do not match asset roles",
            )
        for output in output_ids:
            _require(
                set(input_ids) <= parents[output],
                "stage inputs must be parents of each output",
            )
        _require(
            set(stage["tool_ids"]) <= tools.keys(), "stage references missing tool"
        )
        _require(
            set(stage["config_ids"]) <= configs.keys(),
            "stage references missing config",
        )
        for ref in stage["interval_ids"]:
            _require(ref in intervals, "stage references missing interval")
            _require(
                intervals[ref]["asset_id"] in input_ids,
                "stage interval asset must be a stage input",
            )
        if stage["kind"] == "extraction":
            _require(
                all("extracted_frame" in assets[key]["roles"] for key in output_ids),
                "extraction output requires extracted_frame role",
            )
        if stage["kind"] == "render":
            _require(
                all("render_input" in assets[key]["roles"] for key in input_ids),
                "render input requires render_input role",
            )
            _require(
                all("final_output" in assets[key]["roles"] for key in output_ids),
                "render output requires final_output role",
            )

    for group in ("metadata_records", "intervals", "frame_mappings"):
        for record in manifest[group]:
            _require(
                record["record_sha256"] == canonical_record_sha256(record),
                f"record digest mismatch: {record['id']}",
            )
    for record in records.values():
        if record["kind"] == "frame_correspondence":
            _validate_coordinates(record, assets, stages, parents, records, intervals)
            _require(
                all(
                    record[key] is not None
                    for key in COORDINATES
                    if not key.endswith("_asset_sha256")
                ),
                "correspondence evidence requires complete independent coordinates",
            )
            continue
        _require(record["asset_id"] in assets, "metadata references missing asset")
        _require(
            record["asset_sha256"] == assets[record["asset_id"]]["sha256"],
            "metadata asset SHA256 snapshot mismatch",
        )
        _require(
            record["tool_id"] is None or record["tool_id"] in tools,
            "metadata references missing tool",
        )
        expected_tool_hash = (
            None if record["tool_id"] is None else tools[record["tool_id"]]["sha256"]
        )
        _require(
            record["tool_sha256"] == expected_tool_hash,
            "metadata tool SHA256 snapshot mismatch",
        )
        if record["kind"] == "ffprobe":
            parsed = _json_object(record["stdout_json"])
            _require(
                _same_json(parsed, record["parsed_metadata"]),
                "original stdout and parsed metadata differ",
            )
            _require(
                _same_json(normalize_metadata(parsed), record["normalized"]),
                "normalized metadata differs from stdout",
            )
            if record["command"] is not None:
                _require(
                    record["tool_id"] is not None, "recorded command requires a tool"
                )
                tool_path = tools[record["tool_id"]]["path"]
                asset_path = assets[record["asset_id"]]["path"]
                _require(
                    tool_path is not None and record["command"][0] == tool_path,
                    "probe command/tool path mismatch",
                )
                _require(
                    asset_path is not None and record["command"][-1] == asset_path,
                    "probe command/input path mismatch",
                )
        elif record["kind"] == "frame_count":
            interval = intervals.get(record["interval_id"])
            _require(interval is not None, "frame count references missing interval")
            _require(
                record["interval_spec_sha256"]
                == canonical_record_sha256(record["interval_spec"]),
                "frame count interval spec digest mismatch",
            )
            _require(
                _same_json(record["interval_spec"], interval_spec(interval)),
                "frame count interval scope mismatch",
            )
            _require(
                type(record["frame_count"]) is int and record["frame_count"] >= 0,
                "frame count must be a nonnegative integer",
            )
            _require(
                interval["asset_id"] == record["asset_id"]
                and interval["selected"]["method"] == "NATIVE_PTS"
                and interval["selected"]["stream_index"] == record["stream_index"],
                "frame count evidence must match the selected interval asset and stream",
            )
            _check_stream(
                record["asset_id"],
                record["stream_index"],
                interval["selected"]["time_base"],
                records,
            )
        else:
            _require(
                pts_to_timestamp(record["native_pts"], record["time_base"])
                == record["timestamp"],
                "selected PTS timestamp mismatch",
            )
            _check_stream(
                record["asset_id"], record["stream_index"], record["time_base"], records
            )

    for interval in manifest["intervals"]:
        _require(interval["asset_id"] in assets, "interval references missing asset")
        _require(
            interval["asset_sha256"] == assets[interval["asset_id"]]["sha256"],
            "interval asset SHA256 snapshot mismatch",
        )
        requested, selected = interval["requested"], interval["selected"]
        if requested["seek_timestamp"] is not None:
            parse_seconds(requested["seek_timestamp"])
        if requested["duration"] is not None:
            _require(
                parse_seconds(requested["duration"]) > 0,
                "requested duration must be positive",
            )
        if selected["count_status"] != "UNKNOWN":
            _require(
                selected["method"] == "NATIVE_PTS", "count requires a selected interval"
            )
            _require(
                type(selected["frame_count"]) is int and selected["frame_count"] >= 0,
                "selected frame count must be a nonnegative integer",
            )
            for ref in selected["count_evidence_refs"]:
                evidence = records.get(ref)
                _require(
                    evidence is not None and evidence["kind"] == "frame_count",
                    "count requires typed frame_count evidence",
                )
                _require(
                    evidence["interval_id"] == interval["id"]
                    and evidence["asset_id"] == interval["asset_id"]
                    and evidence["stream_index"] == selected["stream_index"]
                    and evidence["frame_count"] == selected["frame_count"]
                    and evidence["status"] == selected["count_status"]
                    and evidence["counting_method"] == selected["counting_method"],
                    "interval frame count evidence mismatch",
                )
        if selected["method"] == "NATIVE_PTS":
            _require(
                interval["status"] == METADATA_REPORTED,
                "selected interval status mismatch",
            )
            _require(
                pts_to_timestamp(selected["native_pts"], selected["time_base"])
                == selected["timestamp"],
                "interval PTS timestamp mismatch",
            )
            for ref in selected["evidence_refs"]:
                evidence = records.get(ref)
                _require(
                    evidence is not None and evidence["kind"] == "selected_pts",
                    "selection requires selected_pts evidence",
                )
                _require(
                    evidence["asset_id"] == interval["asset_id"]
                    and all(
                        evidence[key] == selected[key]
                        for key in (
                            "stream_index",
                            "native_pts",
                            "time_base",
                            "timestamp",
                        )
                    ),
                    "selected PTS evidence does not match interval",
                )
        else:
            _require(
                interval["status"] == "REQUESTED", "unselected interval status mismatch"
            )
    for mapping in manifest["frame_mappings"]:
        _validate_coordinates(mapping, assets, stages, parents, records, intervals)
        for ref in mapping["evidence_refs"]:
            _require(ref in records, "mapping references missing evidence")
        proof = [
            records[ref]
            for ref in mapping["evidence_refs"]
            if records[ref]["kind"] == "frame_correspondence"
        ]
        _require(
            all(
                all(record[key] == mapping[key] for key in COORDINATES)
                and record.get("interval_id") == mapping.get("interval_id")
                for record in proof
            ),
            "frame correspondence evidence conflicts with mapping",
        )
        if mapping["status"] == "ESTABLISHED":
            _require(
                all(mapping[key] is not None for key in COORDINATES),
                "ESTABLISHED requires complete independent coordinates",
            )
            _require(
                bool(proof),
                "counts, metadata or hashes alone cannot establish frame correspondence",
            )
            for field in (
                "source_asset_id",
                "extracted_asset_id",
                "render_input_asset_id",
                "output_asset_id",
            ):
                asset = assets[mapping[field]]
                _require(
                    asset["sha256"] is not None and asset["hash_status"] == "VERIFIED",
                    "ESTABLISHED requires known VERIFIED hashes for all mapped assets",
                )
    # F4: cross-mapping reconciliation for shared canonical output endpoints.
    reconcile_output_endpoints(manifest)
    for interval in intervals.values():
        if interval["source_mapping_status"] == "ESTABLISHED":
            _require(
                any(
                    mapping.get("interval_id") == interval["id"]
                    and mapping["status"] == "ESTABLISHED"
                    for mapping in manifest["frame_mappings"]
                ),
                "interval ESTABLISHED source mapping requires a linked ESTABLISHED frame mapping",
            )
    for uncertainty in manifest["uncertainties"]:
        _require(
            set(uncertainty["subject_ids"]) <= set(all_ids),
            "uncertainty references missing subject",
        )


def _check_stream(
    asset_id: str, index: int, time_base: str | None, records: dict[str, Any]
) -> None:
    _require(
        type(index) is int and index >= 0, "stream index must be a nonnegative integer"
    )
    for record in records.values():
        if record["kind"] == "ffprobe" and record["asset_id"] == asset_id:
            streams = record["normalized"]["streams"]
            known = [stream for stream in streams if stream["index"] is not None]
            if known:
                found = [stream for stream in known if stream["index"] == index]
                _require(
                    bool(found), "selected stream index is absent from stream metadata"
                )
                if time_base is not None and found[0]["time_base"] is not None:
                    _require(
                        parse_time_base(found[0]["time_base"])
                        == parse_time_base(time_base),
                        "selection time base conflicts with stream metadata",
                    )


def _validate_coordinates(
    record: dict[str, Any],
    assets: dict[str, Any],
    stages: dict[str, Any],
    parents: dict[str, set[str]],
    records: dict[str, Any],
    intervals: dict[str, Any],
) -> None:
    for field, role in (
        ("source_asset_id", "source"),
        ("extracted_asset_id", "extracted_frame"),
        ("render_input_asset_id", "render_input"),
        ("output_asset_id", "final_output"),
    ):
        key = record[field]
        if key is not None:
            _require(
                key in assets and role in assets[key]["roles"],
                f"{field} requires existing {role} asset",
            )
        expected_hash = None if key is None else assets[key]["sha256"]
        _require(
            record[field[:-3] + "_sha256"] == expected_hash,
            f"{field} SHA256 snapshot mismatch",
        )
    for endpoint in ("source", "render_input", "output"):
        asset_id = record[endpoint + "_asset_id"]
        index, frame = (
            record[endpoint + suffix] for suffix in ("_stream_index", "_frame_index")
        )
        convention = record[endpoint + "_frame_index_convention"]
        pts, base, timestamp = (
            record[endpoint + suffix] for suffix in ("_pts", "_time_base", "_timestamp")
        )
        for value in (index, frame):
            _require(
                value is None or (type(value) is int and value >= 0),
                f"{endpoint} stream/frame index must be an integer or null",
            )
        _require(
            (frame is None and convention is None)
            or (frame is not None and convention == FRAME_INDEX_CONVENTION),
            f"{endpoint} frame index requires an explicit decoded presentation convention",
        )
        if any(
            value is not None
            for value in (index, frame, convention, pts, base, timestamp)
        ):
            _require(
                asset_id is not None, f"{endpoint} coordinates require their own asset"
            )
        _require(
            (pts is None) == (base is None), f"incomplete {endpoint} PTS/time base"
        )
        expected = None if pts is None else pts_to_timestamp(pts, base)
        _require(timestamp == expected, f"{endpoint} PTS timestamp mismatch")
        if index is not None:
            _check_stream(asset_id, index, base, records)
    source = record["source_asset_id"]
    interval_id = record.get("interval_id")
    if interval_id is not None:
        interval = intervals.get(interval_id)
        _require(interval is not None, "mapping references missing interval")
        _require(
            interval["asset_id"] == source,
            "mapping interval asset must match source asset",
        )
        selected = interval["selected"]
        if selected["method"] == "NATIVE_PTS":
            _require(
                record["source_stream_index"] is None
                or record["source_stream_index"] == selected["stream_index"],
                "mapping source stream conflicts with selected interval",
            )
            if record["source_pts"] is not None:
                _require(
                    record["source_pts"] == selected["native_pts"]
                    and parse_time_base(record["source_time_base"])
                    == parse_time_base(selected["time_base"]),
                    "mapping source PTS/time base conflicts with selected interval anchor",
                )
    extraction = record["extraction_stage_id"]
    if extraction is not None:
        stage = stages.get(extraction)
        _require(
            stage is not None and stage["kind"] == "extraction",
            "invalid extraction stage reference",
        )
        _require(
            source in [link["asset_id"] for link in stage["inputs"]]
            and record["extracted_asset_id"]
            in [link["asset_id"] for link in stage["outputs"]],
            "extraction stage does not link the mapped source and extracted asset",
        )
        if interval_id is not None:
            _require(
                interval_id in stage["interval_ids"],
                "extraction stage must reference the mapping interval",
            )
            _require(
                intervals[interval_id]["selected"]["method"] == "NATIVE_PTS",
                "extraction interval linkage requires a selected native PTS anchor",
            )
    if record["extraction_identity"] is not None:
        _require(
            extraction is not None and record["extracted_asset_id"] is not None,
            "extraction identity requires extraction stage and extracted asset",
        )
    extracted, render_input, output = (
        record[key]
        for key in ("extracted_asset_id", "render_input_asset_id", "output_asset_id")
    )
    for ancestor, descendant, label in (
        (source, extracted, "source/extracted"),
        (extracted, render_input, "extracted/render input"),
        (source, output, "source/output"),
    ):
        if ancestor is not None and descendant is not None:
            pending, ancestors = [descendant], set()
            while pending:
                key = pending.pop()
                if key not in ancestors:
                    ancestors.add(key)
                    pending.extend(parents[key])
            _require(ancestor in ancestors, f"mapping lineage mismatch: {label}")
    if render_input is not None and output is not None:
        _require(
            any(
                stage["kind"] == "render"
                and render_input in [link["asset_id"] for link in stage["inputs"]]
                and output in [link["asset_id"] for link in stage["outputs"]]
                for stage in stages.values()
            ),
            "mapped output is not linked to its render input",
        )
    if source is not None and output is not None:
        _require(
            source != output, "source and output mapping assets must be independent"
        )


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("inputs", metavar="INPUT", nargs="+")
    parser.add_argument(
        "--ffprobe", default="ffprobe", help="trusted local executable or PATH name"
    )
    parser.add_argument(
        "--output",
        default="-",
        metavar="JSON",
        help="NEW file only; '-' means stdout (default)",
    )
    parser.add_argument(
        "--expected-sha256", action="append", default=[], metavar="INPUT=SHA256"
    )
    parser.add_argument(
        "--requested-start",
        help="signed rational/decimal seconds; not a frame selection",
    )
    parser.add_argument(
        "--requested-duration",
        help="positive rational/decimal seconds; not a frame selection",
    )
    parser.add_argument("--timeout", type=float, default=30)
    args = parser.parse_args(argv)
    try:
        paths = [_local_file(path) for path in args.inputs]
        if len(set(paths)) != len(paths):
            raise IngestionError("duplicate resolved inputs are not permitted")
        expected = {}
        for entry in args.expected_sha256:
            if "=" not in entry:
                raise IngestionError("--expected-sha256 requires INPUT=SHA256")
            raw_path, digest = entry.rsplit("=", 1)
            path = _local_file(raw_path)
            if path not in paths or path in expected:
                raise IngestionError(
                    "expected hashes must name distinct supplied inputs"
                )
            _expected_hash(digest, digest.lower())
            expected[path] = digest
        if args.output != "-":
            target = Path(args.output).resolve()
            if target in paths or target.exists():
                raise IngestionError(
                    "output must be a new file, never an input or existing file"
                )
        assets, records, intervals, mappings, tools = [], [], [], [], {}
        for index, path in enumerate(paths, 1):
            asset_id = f"asset-{index}"
            result = ingest_media(
                path,
                ffprobe=args.ffprobe,
                expected_sha256=expected.get(path),
                timeout=args.timeout,
                asset_id=asset_id,
            )
            assets.append(result["asset"])
            records.append(result["metadata_record"])
            tool = result["tool"]
            tools[tool["id"]] = tool
            mappings.append(
                make_frame_mapping(
                    f"mapping-{index}",
                    source_asset_id=asset_id,
                    source_asset_sha256=result["asset"]["sha256"],
                    extracted_asset_sha256=None,
                    render_input_asset_sha256=None,
                    output_asset_sha256=None,
                    interval_id=f"interval-{index}"
                    if args.requested_start is not None
                    or args.requested_duration is not None
                    else None,
                )
            )
            if args.requested_start is not None or args.requested_duration is not None:
                intervals.append(
                    make_interval(
                        f"interval-{index}",
                        asset_id,
                        asset_sha256=result["asset"]["sha256"],
                        requested_start=args.requested_start,
                        requested_duration=args.requested_duration,
                    )
                )
        manifest = build_manifest(
            manifest_id="ingestion",
            assets=assets,
            metadata_records=records,
            intervals=intervals,
            frame_mappings=mappings,
            tools=list(tools.values()),
        )
        payload = (
            json.dumps(manifest, indent=2, ensure_ascii=False, allow_nan=False) + "\n"
        )
        if args.output == "-":
            sys.stdout.write(payload)
        else:
            # x mode is the final authority, including symlinks/races after preflight.
            with open(args.output, "x", encoding="utf-8", newline="\n") as output:
                output.write(payload)
        return 0
    except (IngestionError, OSError, UnicodeError) as exc:
        print(f"forensics: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
