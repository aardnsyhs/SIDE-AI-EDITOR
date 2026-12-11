#!/usr/bin/env python3
"""Drive API backup for Colab Plane 1 stage artifacts (Phase 3 durability).

Runs on the Colab runtime: after each stage artifact is written, the
pipeline uploads it to Google Drive with a resumable upload and verifies
the result (200/201 plus file id plus a confirming files.get). This is
the secondary durable store: it closes the up-to-30s poll window of the
primary local download, because the upload happens on the runtime the
moment the artifact exists, not when the runner next polls.

Auth: the runner provisions a short-lived (1h) drive.file-scoped access
token to /content/.drive_access_token at launch. The refresh token never
leaves the local machine. If the token expires mid-run, backup degrades
non-fatally (logged) while Phase 1 local durability continues.

Every failure returns a structured {"ok": False, "error", "code"} dict
and never raises into the pipeline. Retry policy (spec R-1, per the
upload guide; live resolution is deferred): 5xx and network errors retry
on the SAME session URI with exponential backoff (max 3 attempts,
re-query upload status first); 4xx including 403 abandons the session
URI and restarts with a NEW session URI (max 2 restarts); 401 returns an
auth error immediately. The token value is never logged.
"""

from __future__ import annotations

import hashlib
import json
import time
import urllib.error
import urllib.request
from pathlib import Path

DRIVE_UPLOAD_URL = "https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable"
DRIVE_FILES_URL = "https://www.googleapis.com/drive/v3/files"

# 1 MiB chunks: a multiple of 256 KiB, as the resumable upload protocol requires.
CHUNK_SIZE = 1024 * 1024
HTTP_TIMEOUT_SEC = 60
MAX_CHUNK_ATTEMPTS = 3
MAX_SESSION_RESTARTS = 2
BACKOFF_BASE_SEC = 1.0


def _http_status_of(exc: BaseException) -> int | None:
    code = getattr(exc, "code", None)
    return code if isinstance(code, int) else None


def _response_status(resp) -> int:
    status = getattr(resp, "status", None)
    if isinstance(status, int):
        return status
    code = getattr(resp, "code", None)
    if isinstance(code, int):
        return code
    return 200


def _response_header(resp, name: str) -> str | None:
    headers = getattr(resp, "headers", None)
    if headers is not None and hasattr(headers, "get"):
        value = headers.get(name)
        if value is not None:
            return str(value)
    getheader = getattr(resp, "getheader", None)
    if callable(getheader):
        try:
            value = getheader(name)
        except Exception:
            return None
        return str(value) if value is not None else None
    return None


def _read_response_json(resp) -> dict:
    try:
        raw = resp.read()
    except Exception:
        return {}
    if isinstance(raw, bytes):
        raw = raw.decode("utf-8", errors="replace")
    if not raw:
        return {}
    try:
        parsed = json.loads(raw)
    except json.JSONDecodeError:
        return {}
    return parsed if isinstance(parsed, dict) else {}


class _HttpClient:
    """Thin wrapper over urllib (or an injected urlopen) with one call shape.

    urlopen_fn must accept (request, timeout) and return a response with
    .status, .headers/.getheader, and .read(). urllib.request.urlopen
    satisfies that; tests inject a fake.
    """

    def __init__(self, urlopen_fn=None, timeout_sec: int = HTTP_TIMEOUT_SEC) -> None:
        self._urlopen = urlopen_fn or urllib.request.urlopen
        self._timeout = timeout_sec

    def request(
        self, method: str, url: str, headers: dict | None = None, data: bytes | None = None
    ):
        req = urllib.request.Request(url, data=data, method=method)
        for key, value in (headers or {}).items():
            req.add_header(key, value)
        return self._urlopen(req, timeout=self._timeout)


def read_access_token(token_file: str | Path) -> str:
    """Read the provisioned access token, stripped. Raises ValueError
    when the file is missing or empty. The value is never logged."""
    try:
        raw = Path(token_file).read_text(encoding="utf-8")
    except OSError as exc:
        raise ValueError("Drive access token file is missing or unreadable.") from exc
    token = raw.strip()
    if not token:
        raise ValueError("Drive access token file is empty.")
    return token


def _start_session(
    client: _HttpClient, token: str, folder_id: str | None, drive_name: str, total_bytes: int
) -> str:
    metadata: dict = {"name": drive_name}
    if folder_id:
        metadata["parents"] = [folder_id]
    headers = {
        "Authorization": f"Bearer {token}",
        "Content-Type": "application/json; charset=UTF-8",
        "X-Upload-Content-Type": "application/octet-stream",
        "X-Upload-Content-Length": str(total_bytes),
    }
    resp = client.request("POST", DRIVE_UPLOAD_URL, headers, json.dumps(metadata).encode("utf-8"))
    status = _response_status(resp)
    if status not in (200, 201):
        raise _DriveHttpError(status, f"Resumable session start failed with HTTP {status}.")
    location = _response_header(resp, "Location")
    if not location:
        raise _DriveHttpError(status, "Resumable session start returned no Location header.")
    return location


class _DriveHttpError(Exception):
    def __init__(self, status: int, message: str) -> None:
        super().__init__(message)
        self.code = status
        self.status = status


def _parse_range_end(range_header: str | None) -> int | None:
    """Parse a Range header like 'bytes=0-1048575' into the next byte offset."""
    if not range_header:
        return None
    text = range_header.strip()
    if not text.startswith("bytes="):
        return None
    try:
        _start, end = text[len("bytes=") :].split("-", 1)
        return int(end) + 1
    except (ValueError, IndexError):
        return None


def _query_upload_status(
    client: _HttpClient, token: str, session_uri: str, total_bytes: int
) -> int:
    """Ask the session how many bytes it has. Returns the next byte offset
    (0 when nothing was received yet)."""
    headers = {
        "Authorization": f"Bearer {token}",
        "Content-Length": "0",
        "Content-Range": f"bytes */{total_bytes}",
    }
    try:
        resp = client.request("PUT", session_uri, headers, b"")
    except Exception as exc:
        status = _http_status_of(exc)
        if status == 404:
            return 0
        raise
    status = _response_status(resp)
    if status in (200, 201):
        # The upload already completed (the final chunk landed before the
        # query). The caller treats total_bytes as uploaded.
        return total_bytes
    if status == 308:
        nxt = _parse_range_end(_response_header(resp, "Range"))
        return nxt if nxt is not None else 0
    raise _DriveHttpError(status, f"Upload status query failed with HTTP {status}.")


def _query_upload_status_safe(
    client: _HttpClient, token: str, session_uri: str, total_bytes: int, offset: int
) -> int:
    """Best-effort status re-query: returns the server's next byte offset,
    or the current offset when the query itself fails (the retry then
    re-sends the same chunk instead of spending the retry budget)."""
    try:
        return _query_upload_status(client, token, session_uri, total_bytes)
    except Exception:
        return offset


def _upload_chunks(
    client: _HttpClient,
    token: str,
    session_uri: str,
    data: bytes,
    total_bytes: int,
    sleep_fn,
) -> dict:
    """Upload all chunks on one session URI, retrying 5xx/network errors
    on the same URI (max 3 attempts per chunk, status re-queried first).
    Returns {"ok": True, "file": {...}} on 200/201, or {"ok": False,
    "error", "code"} when the session must be abandoned (4xx) or the
    retry budget is spent."""
    offset = 0
    while offset < total_bytes:
        end = min(offset + CHUNK_SIZE, total_bytes)
        chunk = data[offset:end]
        attempt = 0
        while True:
            attempt += 1
            headers = {
                "Authorization": f"Bearer {token}",
                "Content-Length": str(len(chunk)),
                "Content-Range": f"bytes {offset}-{end - 1}/{total_bytes}",
            }
            try:
                resp = client.request("PUT", session_uri, headers, chunk)
                status = _response_status(resp)
            except Exception as exc:
                status = _http_status_of(exc)
                if status == 401:
                    return {
                        "ok": False,
                        "error": "Drive access token rejected (401).",
                        "code": "DRIVE_AUTH",
                    }
                if status is not None and 400 <= status < 500:
                    return {
                        "ok": False,
                        "error": f"Drive upload rejected with HTTP {status}; abandoning this session.",
                        "code": "DRIVE_UPLOAD_4XX",
                    }
                # 5xx or a network error: retry on the same session URI.
                if attempt >= MAX_CHUNK_ATTEMPTS:
                    return {
                        "ok": False,
                        "error": f"Drive upload failed after {MAX_CHUNK_ATTEMPTS} attempts: {exc}",
                        "code": "DRIVE_UPLOAD_FAILED",
                    }
                offset = _query_upload_status_safe(client, token, session_uri, total_bytes, offset)
                sleep_fn(BACKOFF_BASE_SEC * (2 ** (attempt - 1)))
                end = min(offset + CHUNK_SIZE, total_bytes)
                chunk = data[offset:end]
                continue
            if status in (200, 201):
                return {"ok": True, "file": _read_response_json(resp)}
            if status == 308:
                nxt = _parse_range_end(_response_header(resp, "Range"))
                offset = nxt if nxt is not None else end
                break
            if status == 401:
                return {
                    "ok": False,
                    "error": "Drive access token rejected (401).",
                    "code": "DRIVE_AUTH",
                }
            if 400 <= status < 500:
                return {
                    "ok": False,
                    "error": f"Drive upload rejected with HTTP {status}; abandoning this session.",
                    "code": "DRIVE_UPLOAD_4XX",
                }
            # 5xx: retry on the same session URI.
            if attempt >= MAX_CHUNK_ATTEMPTS:
                return {
                    "ok": False,
                    "error": f"Drive upload failed with HTTP {status} after {MAX_CHUNK_ATTEMPTS} attempts.",
                    "code": "DRIVE_UPLOAD_FAILED",
                }
            offset = _query_upload_status_safe(client, token, session_uri, total_bytes, offset)
            sleep_fn(BACKOFF_BASE_SEC * (2 ** (attempt - 1)))
            end = min(offset + CHUNK_SIZE, total_bytes)
            chunk = data[offset:end]
    return {
        "ok": False,
        "error": "Upload ended without a final response.",
        "code": "DRIVE_UPLOAD_FAILED",
    }


def _verify_file(
    client: _HttpClient, token: str, file_id: str, expected_bytes: int, expected_md5: str
) -> dict:
    """Confirm the uploaded file with files.get: id and size must match,
    and md5Checksum must match when Drive reports one."""
    url = f"{DRIVE_FILES_URL}/{file_id}?fields=id,name,size,md5Checksum"
    headers = {"Authorization": f"Bearer {token}"}
    try:
        resp = client.request("GET", url, headers, None)
    except Exception as exc:
        status = _http_status_of(exc)
        if status == 401:
            return {
                "ok": False,
                "error": "Drive access token rejected (401).",
                "code": "DRIVE_AUTH",
            }
        return {"ok": False, "error": f"Drive verify failed: {exc}", "code": "DRIVE_VERIFY_FAILED"}
    status = _response_status(resp)
    if status == 401:
        return {"ok": False, "error": "Drive access token rejected (401).", "code": "DRIVE_AUTH"}
    if status == 404:
        return {
            "ok": False,
            "error": "Drive file not found after upload.",
            "code": "DRIVE_NOT_FOUND",
        }
    if status != 200:
        return {
            "ok": False,
            "error": f"Drive verify failed with HTTP {status}.",
            "code": "DRIVE_VERIFY_FAILED",
        }
    meta = _read_response_json(resp)
    if meta.get("id") != file_id:
        return {
            "ok": False,
            "error": "Drive verify: file id does not match.",
            "code": "DRIVE_VERIFY_MISMATCH",
        }
    try:
        size = int(meta.get("size"))
    except (TypeError, ValueError):
        size = None
    if size != expected_bytes:
        return {
            "ok": False,
            "error": f"Drive verify: size mismatch (expected {expected_bytes}, got {meta.get('size')}).",
            "code": "DRIVE_VERIFY_MISMATCH",
        }
    reported_md5 = meta.get("md5Checksum")
    if reported_md5 and reported_md5 != expected_md5:
        return {
            "ok": False,
            "error": "Drive verify: md5Checksum mismatch.",
            "code": "DRIVE_VERIFY_MISMATCH",
        }
    return {"ok": True, "file_id": file_id, "bytes": expected_bytes, "md5": expected_md5}


def backup_artifact(
    token_file: str | Path,
    folder_id: str | None,
    local_path: str | Path,
    drive_name: str,
    urlopen_fn=None,
    sleep_fn=None,
    now_fn=None,
) -> dict:
    """Upload one local artifact to Drive and verify it.

    Returns {"ok": True, "file_id", "bytes", "md5"} or
    {"ok": False, "error", "code"}. Never raises: every failure path,
    including a missing token file or local file, returns the structured
    dict. now_fn is accepted for test injection and is currently unused
    (uploaded_at is stamped by the pipeline caller).
    """
    _sleep = sleep_fn or time.sleep
    try:
        token = read_access_token(token_file)
    except ValueError as exc:
        return {"ok": False, "error": str(exc), "code": "DRIVE_TOKEN"}
    try:
        data = Path(local_path).read_bytes()
    except OSError as exc:
        return {
            "ok": False,
            "error": f"Cannot read local artifact: {exc}",
            "code": "DRIVE_LOCAL_READ",
        }
    total_bytes = len(data)
    expected_md5 = hashlib.md5(data).hexdigest()
    client = _HttpClient(urlopen_fn)

    restarts = 0
    while True:
        try:
            session_uri = _start_session(client, token, folder_id, drive_name, total_bytes)
        except Exception as exc:
            status = _http_status_of(exc)
            if status == 401:
                return {
                    "ok": False,
                    "error": "Drive access token rejected (401).",
                    "code": "DRIVE_AUTH",
                }
            if status is not None and 400 <= status < 500:
                return {
                    "ok": False,
                    "error": f"Drive session start rejected with HTTP {status}.",
                    "code": "DRIVE_UPLOAD_4XX",
                }
            if restarts >= MAX_SESSION_RESTARTS:
                return {
                    "ok": False,
                    "error": f"Drive session start failed: {exc}",
                    "code": "DRIVE_UPLOAD_FAILED",
                }
            restarts += 1
            _sleep(BACKOFF_BASE_SEC * (2 ** (restarts - 1)))
            continue
        result = _upload_chunks(client, token, session_uri, data, total_bytes, _sleep)
        if not result["ok"]:
            if result["code"] == "DRIVE_UPLOAD_4XX" and restarts < MAX_SESSION_RESTARTS:
                restarts += 1
                continue
            return result
        uploaded = result["file"] or {}
        file_id = uploaded.get("id")
        if not file_id:
            return {
                "ok": False,
                "error": "Drive upload finished without a file id.",
                "code": "DRIVE_VERIFY_FAILED",
            }
        return _verify_file(client, token, file_id, total_bytes, expected_md5)
