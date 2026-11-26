"""Shared structured logging and bounded subprocess execution helpers for SIDE."""

from __future__ import annotations

import inspect
import logging
import os
import subprocess
import sys
from collections.abc import Callable, Sequence
from logging.handlers import RotatingFileHandler
from pathlib import Path
from typing import Any

# Operation-specific default timeouts (seconds)
FFPROBE_TIMEOUT_SEC = 30.0
QSV_PROBE_TIMEOUT_SEC = 10.0
QA_CHECK_TIMEOUT_SEC = 120.0
AUDIO_MEASURE_TIMEOUT_SEC = 45.0
FFMPEG_FRAME_EXTRACT_TIMEOUT_SEC = 45.0
DEFAULT_SUBPROCESS_TIMEOUT_SEC = 120.0
TREE_KILL_WAIT_SEC = 3.0

_VALID_LEVELS = {"DEBUG", "INFO", "WARNING", "ERROR", "CRITICAL"}
_ORIGINAL_SUBPROCESS_RUN = subprocess.run


def _resolve_log_level(level: str | int | None = None) -> int:
    if isinstance(level, int):
        return level
    candidate = str(level if level is not None else os.environ.get("SIDE_LOG_LEVEL", "INFO"))
    upper = candidate.strip().upper()
    if upper in _VALID_LEVELS:
        return int(getattr(logging, upper))
    return logging.INFO


def configure_logging(
    name: str = "side",
    *,
    level: str | int | None = None,
    log_file: str | Path | None = None,
    stream: Any = None,
) -> logging.Logger:
    """Configure the top-level `side` logger idempotently and return the named logger.

    Attaches handlers only once on the `side` parent logger so repeated calls across
    modules never duplicate log records. Keeps stdout clean for JSON event streams by
    defaulting stream output to sys.stderr.
    """
    resolved_level = _resolve_log_level(level)
    root_side = logging.getLogger("side")
    root_side.setLevel(resolved_level)
    root_side.propagate = False

    if not getattr(root_side, "_side_configured", False):
        formatter = logging.Formatter(
            fmt="%(asctime)s %(levelname)s [%(name)s] %(message)s",
            datefmt="%Y-%m-%dT%H:%M:%S",
        )
        stream_handler = logging.StreamHandler(sys.stderr if stream is None else stream)
        stream_handler.setFormatter(formatter)
        root_side.addHandler(stream_handler)

        target_file = log_file if log_file is not None else os.environ.get("SIDE_LOG_FILE")
        if target_file:
            log_path = Path(target_file)
            log_path.parent.mkdir(parents=True, exist_ok=True)
            file_handler = RotatingFileHandler(
                log_path,
                maxBytes=2_000_000,
                backupCount=3,
                encoding="utf-8",
            )
            file_handler.setFormatter(formatter)
            root_side.addHandler(file_handler)

        root_side._side_configured = True  # type: ignore[attr-defined]

    target = logging.getLogger(name)
    target.setLevel(resolved_level)
    return target


def get_logger(name: str = "side") -> logging.Logger:
    """Return a logger under the configured `side` hierarchy."""
    if not getattr(logging.getLogger("side"), "_side_configured", False):
        return configure_logging(name)
    return logging.getLogger(name)


def compute_media_timeout_sec(
    duration_sec: float,
    *,
    multiplier: float,
    minimum: float,
    overhead: float = 30.0,
) -> float:
    """Compute a bounded operation timeout scaled to media duration."""
    safe_dur = max(0.0, float(duration_sec))
    return round(max(float(minimum), safe_dur * float(multiplier) + float(overhead)), 2)


def summarize_cmd(cmd: Sequence[str], max_args: int = 8) -> str:
    """Return a concise redacted command summary suitable for logs."""
    parts = [str(part) for part in cmd]
    if len(parts) <= max_args:
        return " ".join(parts)
    return f"{' '.join(parts[:max_args])} ... (+{len(parts) - max_args} args)"


def decode_stderr_excerpt(stderr: bytes | str | None, max_chars: int = 400) -> str:
    """Decode bounded trailing stderr text without raising on invalid encodings."""
    if stderr is None:
        return ""
    if isinstance(stderr, bytes):
        text = stderr.decode("utf-8", errors="replace")
    else:
        text = str(stderr)
    cleaned = text.strip()
    if len(cleaned) <= max_chars:
        return cleaned
    return f"...{cleaned[-max_chars:]}"


def terminate_process_tree(
    proc: subprocess.Popen[Any],
    *,
    logger: logging.Logger | None = None,
) -> None:
    """Terminate a child process and its descendants cleanly without raising."""
    log = logger or get_logger("side.subprocess")
    if proc.poll() is not None:
        return

    if sys.platform == "win32" and proc.pid:
        try:
            _ORIGINAL_SUBPROCESS_RUN(
                ["taskkill", "/PID", str(proc.pid), "/T", "/F"],
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                timeout=5,
                check=False,
            )
        except OSError as exc:
            log.debug("taskkill failed for pid=%s: %s", proc.pid, exc)
        except subprocess.TimeoutExpired:
            log.warning("taskkill timed out for pid=%s; falling back to proc.kill()", proc.pid)

    if proc.poll() is None:
        try:
            proc.kill()
        except OSError as exc:
            log.debug("proc.kill failed for pid=%s: %s", proc.pid, exc)

    try:
        proc.wait(timeout=TREE_KILL_WAIT_SEC)
    except (OSError, subprocess.TimeoutExpired) as exc:
        log.warning("Child pid=%s did not finish exiting after kill: %s", proc.pid, exc)


def _call_custom_runner(
    runner: Callable[..., Any],
    cmd: Sequence[str],
    *,
    cwd: str | Path | None,
    text: bool,
    timeout_sec: float,
) -> Any:
    """Call an injected or monkeypatched runner while respecting its accepted kwargs."""
    sig = inspect.signature(runner)
    accepts_var_kw = any(p.kind == inspect.Parameter.VAR_KEYWORD for p in sig.parameters.values())
    kwargs: dict[str, Any] = {}
    if text:
        if accepts_var_kw or "text" in sig.parameters:
            kwargs["text"] = True
        if accepts_var_kw or "stdout" in sig.parameters:
            kwargs["stdout"] = subprocess.PIPE
        if accepts_var_kw or "stderr" in sig.parameters:
            kwargs["stderr"] = subprocess.PIPE
    else:
        if accepts_var_kw or "stdout" in sig.parameters:
            kwargs["stdout"] = subprocess.PIPE
        if accepts_var_kw or "stderr" in sig.parameters:
            kwargs["stderr"] = subprocess.PIPE

    if cwd is not None and (accepts_var_kw or "cwd" in sig.parameters):
        kwargs["cwd"] = str(cwd)
    if accepts_var_kw or "timeout" in sig.parameters:
        kwargs["timeout"] = timeout_sec

    return runner(list(cmd), **kwargs)


def run_subprocess(
    cmd: Sequence[str],
    *,
    timeout_sec: float = DEFAULT_SUBPROCESS_TIMEOUT_SEC,
    cwd: str | Path | None = None,
    text: bool = False,
    stdin_devnull: bool = True,
    runner: Callable[..., Any] | None = None,
    logger: logging.Logger | None = None,
    context: str = "",
) -> Any:
    """Run a subprocess with an explicit timeout and tree cleanup on timeout/failure.

    If `runner` is a non-default monkeypatched function (e.g. from unit tests), invokes
    it safely without breaking narrower fake signatures while forwarding supported args.
    """
    if timeout_sec <= 0:
        raise ValueError(f"timeout_sec must be positive (got {timeout_sec})")

    log = logger or get_logger("side.subprocess")
    label = context or (str(cmd[0]) if cmd else "subprocess")

    if runner is not None and runner is not _ORIGINAL_SUBPROCESS_RUN:
        try:
            return _call_custom_runner(
                runner,
                cmd,
                cwd=cwd,
                text=text,
                timeout_sec=timeout_sec,
            )
        except subprocess.TimeoutExpired:
            log.error(
                "Subprocess '%s' timed out after %.1fs: %s",
                label,
                timeout_sec,
                summarize_cmd(cmd),
            )
            raise
        except OSError as exc:
            log.error(
                "Failed to launch '%s': %s (%s)",
                label,
                exc,
                summarize_cmd(cmd),
            )
            raise

    stdin_arg = subprocess.DEVNULL if stdin_devnull else None
    try:
        if text:
            proc: subprocess.Popen[Any] = subprocess.Popen(
                list(cmd),
                cwd=str(cwd) if cwd is not None else None,
                stdin=stdin_arg,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                encoding="utf-8",
                errors="replace",
                shell=False,
            )
        else:
            proc = subprocess.Popen(
                list(cmd),
                cwd=str(cwd) if cwd is not None else None,
                stdin=stdin_arg,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                shell=False,
            )
    except OSError as exc:
        log.error("Failed to launch '%s': %s (%s)", label, exc, summarize_cmd(cmd))
        raise

    try:
        stdout_data, stderr_data = proc.communicate(timeout=timeout_sec)
    except subprocess.TimeoutExpired as exc:
        log.error(
            "Subprocess '%s' (pid=%s) timed out after %.1fs; terminating tree: %s",
            label,
            proc.pid,
            timeout_sec,
            summarize_cmd(cmd),
        )
        terminate_process_tree(proc, logger=log)
        try:
            rem_out, rem_err = proc.communicate(timeout=TREE_KILL_WAIT_SEC)
        except (OSError, subprocess.TimeoutExpired):
            rem_out, rem_err = exc.stdout, exc.stderr
        raise subprocess.TimeoutExpired(
            cmd=list(cmd),
            timeout=timeout_sec,
            output=rem_out,
            stderr=rem_err,
        ) from exc

    return subprocess.CompletedProcess(
        args=list(cmd),
        returncode=int(proc.returncode if proc.returncode is not None else -1),
        stdout=stdout_data,
        stderr=stderr_data,
    )
