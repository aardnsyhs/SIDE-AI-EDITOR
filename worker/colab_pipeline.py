#!/usr/bin/env python3
"""Colab Plane 1 v2 pipeline worker (extracted from SIDE-AI-EDITOR-Colab-v2.ipynb).

Runs sequentially on a Google Colab T4 GPU runtime without Drive mount:
1. Optionally installs pinned dependencies before importing transformers.
2. Extracts 16 kHz mono WAV and runs Whisper large-v3-turbo (30s chunking + normalization).
3. Unloads Whisper and loads Qwen2.5-VL-7B-Instruct 4-bit to analyze 5 frames + top 40% HUD crops.
4. Maps output to CandidateHighlight schema, writes whisper.json, qwen_raw.json, candidates.json,
   runs Cell 8 fail-closed validation, and writes .done.
"""

from __future__ import annotations

import argparse
import contextlib
import ctypes
import functools
import gc
import json
import math
import os
import pathlib
import re
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from PIL import Image

PROPER_NOUNS = ["Bastian", "Bonar", "Batavia", "Cecilia", "Grimm", "Capo", "Rex", "Djord"]
LOWER_TO_PROPER = {n.lower(): n for n in PROPER_NOUNS}
LAYAK_MIN_SCORE = 6.0
N_FRAMES = 5
FRAME_W, FRAME_H = 960, 540
# Resume stages for --resume-from-stage (Phase 1 durability). transcribe
# runs Whisper, analyze restores whisper.json and re-runs Qwen, validate
# restores whisper.json + qwen_raw.json and rebuilds candidates.
RESUME_STAGES = ("transcribe", "analyze", "validate")
# Exact key set a parsed Qwen object must carry (the same set the
# fail-closed asserts in run_pipeline enforce, plus "limitations" which
# the pipeline may append after the assert when it corrects layak_render).
QWEN_PARSED_KEYS = {
    "kategori_utama",
    "skor",
    "layak_render",
    "ringkasan_visual",
    "hud_verbatim",
    "hud_events",
    "proper_noun_corrections",
}
PINNED_PACKAGES = [
    "transformers==4.57.1",
    "accelerate==1.10.0",
    "bitsandbytes==0.48.0",
    "qwen-vl-utils==0.0.11",
    "opencv-python-headless==4.10.0.84",
]


HEARTBEAT_INTERVAL_SEC = 30.0
# One lock for every progress.json write (write_progress and the heartbeat
# refresh) so a heartbeat refresh can never clobber a newer stage write.
_PROGRESS_LOCK = threading.Lock()


def _utc_now_iso() -> str:
    """Current UTC time as a Z-suffixed ISO-8601 string (matches progress.json)."""
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


def write_progress(
    progress_path: Path | None, stage: str, percent: int, message: str, **extra
) -> None:
    if not progress_path:
        return
    now = _utc_now_iso()
    payload = {
        "stage": stage,
        "percent": percent,
        "message": message,
        "updated_at": now,
        **extra,
        # Fresh on every write: a live pipeline proves it is alive even
        # between stage changes (Qwen inference is quiet for ~9 minutes).
        "heartbeat_at": now,
    }
    with _PROGRESS_LOCK:
        tmp = progress_path.with_suffix(".json.tmp")
        tmp.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
        os.replace(tmp, progress_path)


class ProgressHeartbeat:
    """Daemon thread refreshing heartbeat_at in progress.json.

    A poller watching updated_at alone cannot tell a live-but-quiet
    pipeline (Qwen inference runs ~9 minutes without a write_progress
    call) from a dead one, so this thread rewrites progress.json with a
    fresh heartbeat_at every interval while a stage runs. It is a daemon
    thread (never blocks process exit), logs write failures instead of
    raising, and stops promptly on completion or error.
    """

    def __init__(self, progress_path: Path, interval_sec: float = HEARTBEAT_INTERVAL_SEC) -> None:
        self._progress_path = progress_path
        self._interval_sec = max(float(interval_sec), 0.01)
        self._stop_event = threading.Event()
        self._thread: threading.Thread | None = None

    def start(self) -> None:
        if self._thread is not None and self._thread.is_alive():
            return
        self._thread = threading.Thread(target=self._run, name="colab-heartbeat", daemon=True)
        self._thread.start()

    @property
    def is_running(self) -> bool:
        return self._thread is not None and self._thread.is_alive()

    def _run(self) -> None:
        while not self._stop_event.wait(self._interval_sec):
            try:
                self.refresh()
            except Exception as exc:  # heartbeat must never crash the pipeline
                print(f"[heartbeat] write failed: {exc}")

    def refresh(self) -> None:
        """Rewrite progress.json with a fresh heartbeat_at, keeping other fields.

        Tolerates a missing file (nothing written yet), malformed JSON, and
        an old payload without heartbeat_at: none of those raise.
        """
        with _PROGRESS_LOCK:
            try:
                current = json.loads(self._progress_path.read_text(encoding="utf-8"))
            except (OSError, json.JSONDecodeError):
                return
            if not isinstance(current, dict):
                return
            current["heartbeat_at"] = _utc_now_iso()
            tmp = self._progress_path.with_suffix(".json.tmp")
            tmp.write_text(json.dumps(current, ensure_ascii=False), encoding="utf-8")
            os.replace(tmp, self._progress_path)

    def stop(self) -> None:
        self._stop_event.set()
        thread, self._thread = self._thread, None
        if thread is not None and thread is not threading.current_thread():
            thread.join(timeout=self._interval_sec + 5.0)


def _record_drive_backup_in_progress(progress_path: Path | None, drive_backup: dict) -> None:
    """Merge the drive_backup map into the current progress.json without
    dropping other fields (provenance, heartbeat). The heartbeat refresh
    preserves it afterwards. Never raises: a backup record must never
    fail the pipeline."""
    if not progress_path:
        return
    with _PROGRESS_LOCK:
        try:
            current = json.loads(progress_path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            return
        if not isinstance(current, dict):
            return
        current["drive_backup"] = dict(drive_backup)
        tmp = progress_path.with_suffix(".json.tmp")
        tmp.write_text(json.dumps(current, ensure_ascii=False), encoding="utf-8")
        os.replace(tmp, progress_path)


# Phase 3: lazy Drive backup module. The runtime carries
# /content/drive_backup.py next to this pipeline; the repo carries
# worker/drive_backup.py. A missing module degrades to "backup
# unavailable" (logged once), never a crash.
_DRIVE_BACKUP_MODULE = None
_DRIVE_BACKUP_UNAVAILABLE_LOGGED = False


def _load_drive_backup_module():
    """Return the drive_backup module, or None when it cannot be imported."""
    global _DRIVE_BACKUP_MODULE, _DRIVE_BACKUP_UNAVAILABLE_LOGGED
    if _DRIVE_BACKUP_MODULE is not None:
        return _DRIVE_BACKUP_MODULE
    module = None
    try:
        import drive_backup as module
    except ImportError:
        module = None
    if module is None:
        if not _DRIVE_BACKUP_UNAVAILABLE_LOGGED:
            _DRIVE_BACKUP_UNAVAILABLE_LOGGED = True
            print("[drive_backup] module unavailable, Drive backup disabled.")
        return None
    _DRIVE_BACKUP_MODULE = module
    return module


def _progress_path_for(args: argparse.Namespace) -> Path:
    """Progress file for a parsed CLI invocation (same rule as run_pipeline)."""
    if getattr(args, "progress_file", None):
        return Path(args.progress_file)
    return Path(args.output_dir) / "progress.json"


def _with_heartbeat(fn):
    """Start the progress heartbeat around a pipeline run; stop it on exit.

    The finally stops the thread cleanly on both completion and error, so
    a later write_progress (for example main()'s error write) is the last
    word on the file. The thread is a daemon, so even a hard failure path
    that skipped the finally could never block process exit.
    """

    @functools.wraps(fn)
    def wrapper(args: argparse.Namespace):
        heartbeat = ProgressHeartbeat(_progress_path_for(args))
        heartbeat.start()
        try:
            return fn(args)
        finally:
            heartbeat.stop()

    return wrapper


def resolve_snapshot_commit(args: argparse.Namespace) -> str | None:
    """Snapshot SHA of the pushed worker, from --snapshot-commit or env.

    Returns None when neither is supplied: the run is then local-head only
    and must be labeled as such, never presented as a verified snapshot.
    """
    raw = (
        getattr(args, "snapshot_commit", None) or os.environ.get("SNAPSHOT_COMMIT") or ""
    ).strip()
    return raw or None


def resolve_commit_provenance(notebook_commit: str, snapshot_commit: str | None) -> dict:
    """Commit provenance fields for the output manifest.

    snapshot_commit is None and the label is "local-head" unless a snapshot
    SHA was supplied; the label is only "snapshot" when one is present.
    """
    snap = (snapshot_commit or "").strip() or None
    return {
        "notebook_commit": notebook_commit,
        "snapshot_commit": snap,
        "commit_provenance": "snapshot" if snap else "local-head",
    }


def install_dependencies() -> None:
    subprocess.run(
        [sys.executable, "-m", "pip", "install", "-q", *PINNED_PACKAGES],
        check=True,
    )


def clean_timed_words(indexed):
    ws = sorted(indexed, key=lambda p: (p[1]["start_sec"], p[1]["end_sec"], p[1]["word"]))
    out = []
    for p in ws:
        if out:
            pw = out[-1][1]
            w = p[1]
            if w["word"].strip().lower() == pw["word"].strip().lower():
                overlap = min(w["end_sec"], pw["end_sec"]) - max(w["start_sec"], pw["start_sec"])
                shorter = min(w["end_sec"] - w["start_sec"], pw["end_sec"] - pw["start_sec"])
                if shorter > 0 and overlap / shorter > 0.5:
                    continue
        out.append((p[0], dict(p[1])))
    for i, (_, w) in enumerate(out):
        if i > 0:
            w["start_sec"] = max(w["start_sec"], out[i - 1][1]["start_sec"] + 0.001)
        w["end_sec"] = max(w["end_sec"], w["start_sec"] + 0.01)
    return out


def build_speech_segments(seq):
    groups = []
    current = []
    for item in seq:
        if item["start_sec"] is not None and current:
            prev_timed = [w for w in current if w["start_sec"] is not None]
            group_end = max(w["end_sec"] for w in prev_timed)
            gap = item["start_sec"] - group_end
            span = item["end_sec"] - prev_timed[0]["start_sec"]
            if gap > 1.0 or (span > 30.0 and gap > 0) or (len(prev_timed) >= 60 and gap > 0):
                groups.append(current)
                current = []
        current.append(item)
    if current:
        groups.append(current)

    segments = []
    for group in groups:
        timed = [w for w in group if w["start_sec"] is not None]
        if not timed:
            continue
        segments.append(
            {
                "start_sec": timed[0]["start_sec"],
                "end_sec": max(w["end_sec"] for w in timed),
                "text": " ".join(w["word"] for w in group),
                "words": [
                    {"word": w["word"], "start_sec": w["start_sec"], "end_sec": w["end_sec"]}
                    for w in timed
                ],
            }
        )
    return segments


HOOK_MAX_WORDS = 10


def build_hook_prompt(transcript: str, visual_summary: str) -> str:
    return (
        "Buat SATU kalimat hook pembuka (1,5 detik pertama) untuk klip TikTok GTA V Roleplay ini.\n"
        "Aturan wajib:\n"
        "- Satu pertanyaan provokatif atau pernyataan ketegangan yang merangkum drama inti klip.\n"
        "- Maksimal 10 kata, dalam Bahasa Indonesia sesuai dialog klip.\n"
        "- Ambil HANYA dari transkrip & ringkasan visual di bawah; JANGAN menulis ulang transkrip atau mengarang fakta.\n"
        "- Balas HANYA teks hook-nya saja tanpa tanda kutip atau penjelasan lain.\n\n"
        f"Ringkasan visual: {visual_summary}\n"
        f"Transkrip: {transcript}\n"
    )


def normalize_hook_text(raw: str, max_words: int = HOOK_MAX_WORDS) -> str:
    if not isinstance(raw, str):
        return ""
    cleaned = re.sub(r"\s+", " ", raw.replace("\r", " ").replace("\n", " ")).strip()
    cleaned = cleaned.strip('"\'` ')
    if not cleaned:
        return ""
    words = cleaned.split(" ")
    if len(words) > max_words:
        cleaned = " ".join(words[:max_words])
    return cleaned


def draft_hook_text(
    transcript: str,
    visual_summary: str,
    generate_fn,
    frames=None,
) -> str:
    """Draft a short 1.5s hook_text via Qwen without touching transcript, timings, or scores."""
    prompt = build_hook_prompt(transcript, visual_summary)
    content = []
    if frames:
        content.append({"type": "image", "image": frames[0]})
    content.append({"type": "text", "text": prompt})
    messages = [
        {
            "role": "system",
            "content": [{"type": "text", "text": "Kamu adalah editor hook TikTok @side.ox. Jawab singkat dan tajam."}],
        },
        {"role": "user", "content": content},
    ]
    try:
        raw = generate_fn(messages, max_new_tokens=64)
        return normalize_hook_text(raw)
    except Exception:
        return ""


def extract_json(raw: str) -> dict:
    if not raw or not raw.strip():
        raise ValueError("Output Qwen kosong.")
    try:
        return json.loads(raw.strip())
    except json.JSONDecodeError:
        pass
    m = re.search(r"```(?:json)?\s*(\{.*?\})\s*```", raw, re.DOTALL)
    if m:
        return json.loads(m.group(1))
    start, end = raw.find("{"), raw.rfind("}")
    if start != -1 and end > start:
        return json.loads(raw[start : end + 1])
    raise ValueError(f"Tidak ada JSON valid di output Qwen. Raw: {raw[:300]!r}")


def _clean_json_text(raw: str) -> str:
    cleaned = re.sub(r",\s*([}\]])", r"\1", raw)
    cleaned = re.sub(r'([}\]"0-9]|true|false|null)\s*\n(\s*["{\[])', r'\1,\n\2', cleaned)
    return re.sub(r'([}\]"0-9]|true|false|null)[ \t]+(["{\[])', r'\1, \2', cleaned)


def repair_and_parse_qwen_json(raw_output: str, retry_fn=None) -> tuple[dict, str]:
    """Parse Qwen JSON output with regex repair and one optional regeneration retry."""
    try:
        return extract_json(raw_output), raw_output
    except (ValueError, json.JSONDecodeError) as first_err:
        cleaned_raw = _clean_json_text(raw_output)
        try:
            return extract_json(cleaned_raw), raw_output
        except (ValueError, json.JSONDecodeError) as clean_err:
            print(f"[qwen_json_repair] repair failed ({first_err} / {clean_err}); len={len(raw_output)} head={raw_output[:300]!r} tail={raw_output[-300:]!r}")
            if retry_fn is None:
                raise
            retried_raw = retry_fn(raw_output)
            try:
                return extract_json(_clean_json_text(retried_raw)), retried_raw
            except (ValueError, json.JSONDecodeError) as retry_err:
                print(f"[qwen_json_repair] retry failed ({retry_err}); retried_raw={retried_raw[:500]!r}")
                raise


def apply_proper_nouns(text: str) -> str:
    def repl(m):
        return LOWER_TO_PROPER.get(m.group(0).lower(), m.group(0))

    pattern = r"\b(" + "|".join(re.escape(n.lower()) for n in PROPER_NOUNS) + r")\b"
    return re.sub(pattern, repl, text, flags=re.IGNORECASE)


def validate_outputs(output_dir: Path, untimed_word_count: int) -> None:
    p = output_dir / "candidates.json"
    assert p.exists(), "candidates.json tidak ditemukan."
    data = json.loads(p.read_text(encoding="utf-8"))
    c = data["candidates"][0]

    checks = [
        ("satu kandidat", len(data["candidates"]) == 1),
        ("candidate_id ada", bool(c["candidate_id"])),
        (
            "scenario valid",
            c["scenario"]
            in {
                "VEHICLE_PURSUIT",
                "COMBAT_ACTION",
                "POLICE_ENCOUNTER",
                "CONFRONTATION",
                "COMEDIC_MOMENT",
                "CHARACTER_INTERACTION",
                "OTHER",
                "UNKNOWN",
            },
        ),
        ("ranking_score 0-1", 0.0 <= c["ranking_score"] <= 1.0),
        (
            "core di dalam window",
            c["window_start_sec"] <= c["core_start_sec"] < c["core_end_sec"] <= c["window_end_sec"],
        ),
        (
            "speech_segments dari Whisper",
            len(c["speech_segments"]) > 0
            and all("start_sec" in s and "end_sec" in s for s in c["speech_segments"]),
        ),
        (
            "timestamp monoton",
            all(
                c["speech_segments"][i]["start_sec"] < c["speech_segments"][i + 1]["start_sec"]
                for i in range(len(c["speech_segments"]) - 1)
            ),
        ),
        ("qwen_raw tersimpan", (output_dir / "qwen_raw.json").exists()),
        ("whisper tersimpan", (output_dir / "whisper.json").exists()),
    ]
    if c["window_duration_sec"] <= 90.0:
        checks.append(("window 15-90 detik (Gate 7)", 15.0 <= c["window_duration_sec"] <= 90.0))

    word_checks_ok = True
    for s in c["speech_segments"]:
        seg_words = s.get("words") or []
        for i, w in enumerate(seg_words):
            ok = (
                isinstance(w.get("word"), str)
                and w["word"].strip() != ""
                and isinstance(w.get("start_sec"), (int, float))
                and not isinstance(w.get("start_sec"), bool)
                and isinstance(w.get("end_sec"), (int, float))
                and not isinstance(w.get("end_sec"), bool)
                and math.isfinite(w["start_sec"])
                and math.isfinite(w["end_sec"])
                and w["start_sec"] <= w["end_sec"]
                and s["start_sec"] - 0.001 <= w["start_sec"]
                and w["end_sec"] <= s["end_sec"] + 0.001
                and (i == 0 or w["start_sec"] >= seg_words[i - 1]["start_sec"])
            )
            if not ok:
                word_checks_ok = False
    checks.append(("kata punya timestamp valid di dalam segmen", word_checks_ok))

    failed = [name for name, ok in checks if not ok]
    if failed:
        raise AssertionError(f"Self-check gagal: {failed} (untimed={untimed_word_count})")


def frame_outputs(img: Image.Image) -> tuple[Image.Image, Image.Image]:
    """Resize a full-res RGB frame to the Qwen input sizes (full frame + top-40% HUD crop)."""
    full = img.resize((FRAME_W, FRAME_H))
    hud = img.crop((0, 0, img.width, int(img.height * 0.40))).resize((FRAME_W, int(FRAME_H * 0.40)))
    return full, hud


def extract_frame_ffmpeg(video_path: Path, t: float, timeout_sec: int = 60) -> Image.Image | None:
    """Extract one frame with the ffmpeg CLI.

    Fallback when OpenCV cannot decode the video (e.g. AV1 VODs: the native
    av1 decoder bundled with opencv-python-headless fails on seek with
    "Missing Sequence Header"). The system ffmpeg decodes AV1 via dav1d.
    Returns None on any failure; the caller keeps the fail-closed assert.
    """
    from PIL import Image

    with tempfile.TemporaryDirectory(prefix="side-frame-") as tmp:
        out = Path(tmp) / "frame.png"
        cmd = ["ffmpeg", "-y", "-ss", f"{t:.3f}", "-i", str(video_path), "-frames:v", "1", str(out)]
        try:
            proc = subprocess.run(
                cmd,
                capture_output=True,
                text=True,
                timeout=timeout_sec,
                encoding="utf-8",
                errors="replace",
            )
        except subprocess.TimeoutExpired:
            print(f"[frames] ffmpeg timeout {timeout_sec}s pada t={t:.2f}s")
            return None
        if proc.returncode != 0 or not out.exists():
            err = (proc.stderr or "")[-500:]
            print(f"[frames] ffmpeg gagal pada t={t:.2f}s (exit {proc.returncode}): {err}")
            return None
        try:
            return Image.open(out).convert("RGB")
        except (OSError, ValueError) as exc:
            print(f"[frames] PNG hasil ffmpeg tidak bisa dibaca pada t={t:.2f}s: {exc}")
            return None


def fill_missing_frames(
    video_path: Path,
    frames: list[Image.Image],
    hud_crops: list[Image.Image],
    frame_times: list[float],
    target_times: list[float],
) -> tuple[list[Image.Image], list[Image.Image], list[float]]:
    """Fill timestamps OpenCV missed with ffmpeg-CLI frames, sorted by time."""
    have = {round(float(t), 2) for t in frame_times}
    missing = [t for t in target_times if round(float(t), 2) not in have]
    if not missing:
        return frames, hud_crops, frame_times
    print(
        f"[frames] cv2 hanya dapat {len(frames)}/{N_FRAMES} frame,"
        f" fallback ke ffmpeg untuk {len(missing)} frame..."
    )
    for t in missing:
        img = extract_frame_ffmpeg(video_path, t)
        if img is None:
            continue
        full, hud = frame_outputs(img)
        frames.append(full)
        hud_crops.append(hud)
        frame_times.append(round(float(t), 2))
    order = sorted(range(len(frame_times)), key=lambda k: frame_times[k])
    return (
        [frames[k] for k in order],
        [hud_crops[k] for k in order],
        [frame_times[k] for k in order],
    )


def _is_finite_number(value) -> bool:
    return (
        isinstance(value, (int, float))
        and not isinstance(value, bool)
        and math.isfinite(value)
    )


def validate_restored_whisper(data) -> bool:
    """Check a restored whisper.json: parse shape, required keys, and at
    least one timed segment. No job_id check: whisper.json carries no
    job_id, so identity binding is the runner manifest, not this file."""
    if not isinstance(data, dict):
        return False
    if not isinstance(data.get("model"), str) or not data["model"]:
        return False
    if not isinstance(data.get("language"), str) or not data["language"]:
        return False
    if not isinstance(data.get("text"), str) or not data["text"].strip():
        return False
    segments = data.get("segments")
    if not isinstance(segments, list) or not segments:
        return False
    for seg in segments:
        if not isinstance(seg, dict):
            return False
        if not _is_finite_number(seg.get("start_sec")) or not _is_finite_number(
            seg.get("end_sec")
        ):
            return False
        if not isinstance(seg.get("text"), str):
            return False
    return any(
        isinstance(seg, dict) and _is_finite_number(seg.get("start_sec"))
        for seg in segments
    )


def load_restored_whisper(output_dir: Path) -> dict | None:
    """Load and validate output_dir/whisper.json, or None (with a log
    line) when it is missing, unparseable, or fails validation. The
    caller falls back to the transcribe stage on None."""
    target = output_dir / "whisper.json"
    try:
        data = json.loads(target.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        print(f"[resume] whisper.json tidak bisa dibaca ({exc}), kembali ke transcribe.")
        return None
    if not validate_restored_whisper(data):
        print("[resume] whisper.json tidak valid (key/segmen tidak sesuai), kembali ke transcribe.")
        return None
    return data


def validate_restored_qwen(data) -> bool:
    """Check a restored qwen_raw.json: required keys, a parsed object
    with exactly the asserted key set (plus optional limitations), a
    valid kategori_utama, skor values in 0-10, and a boolean
    layak_render. No job_id check: qwen_raw.json carries no job_id."""
    if not isinstance(data, dict):
        return False
    if not isinstance(data.get("model"), str) or not data["model"]:
        return False
    if not isinstance(data.get("quantization"), str) or not data["quantization"]:
        return False
    if not isinstance(data.get("raw"), str) or not data["raw"].strip():
        return False
    parsed = data.get("parsed")
    if not isinstance(parsed, dict):
        return False
    if not QWEN_PARSED_KEYS.issubset(parsed.keys()):
        return False
    if not set(parsed.keys()).issubset(QWEN_PARSED_KEYS | {"limitations"}):
        return False
    if parsed["kategori_utama"] not in {"lucu", "seru", "romantis", "netral"}:
        return False
    skor = parsed["skor"]
    if not isinstance(skor, dict):
        return False
    for key, value in skor.items():
        if key not in {"lucu", "seru", "romantis"}:
            return False
        if not _is_finite_number(value) or not 0.0 <= float(value) <= 10.0:
            return False
    if not isinstance(parsed["layak_render"], bool):
        return False
    if not isinstance(parsed["ringkasan_visual"], str):
        return False
    if not isinstance(parsed["hud_verbatim"], list):
        return False
    if not isinstance(parsed["hud_events"], list):
        return False
    if not isinstance(parsed["proper_noun_corrections"], list):
        return False
    return True


def load_restored_qwen(output_dir: Path) -> dict | None:
    """Load and validate output_dir/qwen_raw.json, or None (with a log
    line) when it is missing, unparseable, or fails validation."""
    target = output_dir / "qwen_raw.json"
    try:
        data = json.loads(target.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        print(f"[resume] qwen_raw.json tidak bisa dibaca ({exc}), kembali ke analyze.")
        return None
    if not validate_restored_qwen(data):
        print("[resume] qwen_raw.json tidak valid (key/skor tidak sesuai), kembali ke analyze.")
        return None
    return data


def validate_restored_candidates(data, job_id: str) -> bool:
    """Check a restored candidates.json: job_id must match this job
    (candidates.json carries job_id) and at least one candidate."""
    if not isinstance(data, dict):
        return False
    if data.get("job_id") != job_id:
        return False
    candidates = data.get("candidates")
    return isinstance(candidates, list) and len(candidates) > 0


def validate_restored_done(data, job_id: str) -> bool:
    """Check a restored .done marker: job_id must match this job and
    candidates must be a finite number >= 0. Existence alone is not
    enough."""
    if not isinstance(data, dict):
        return False
    if data.get("job_id") != job_id:
        return False
    return _is_finite_number(data.get("candidates")) and data["candidates"] >= 0


def peak_memory_fields() -> dict:
    """Peak host RSS plus GPU memory, for progress.json before a model
    load. Never raises and never crashes the pipeline on a missing
    value: fields that cannot be read are simply absent. ru_maxrss is
    KiB on Linux and bytes on macOS; the platform decides the unit."""
    fields: dict = {}
    with contextlib.suppress(Exception):
        import resource

        rss = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
        # ru_maxrss is bytes on macOS and KiB on Linux (and other Unix).
        # The unit must come from the platform: a magnitude heuristic
        # misreads a Linux RSS above ~9.5 GiB as bytes (the 2026-12-07
        # incident peaked 11.6 GiB, ~12,165,120 KiB, which a >10M
        # threshold would report as ~12 MB instead of ~11,880 MB).
        if sys.platform == "darwin":
            fields["peak_host_rss_mb"] = round(rss / 1_000_000.0, 1)
        else:
            fields["peak_host_rss_mb"] = round(rss / 1024.0, 1)
    with contextlib.suppress(Exception):
        import torch

        if torch.cuda.is_available():
            fields["peak_gpu_allocated_mb"] = round(
                torch.cuda.memory_allocated() / 1_000_000.0, 1
            )
            fields["peak_gpu_reserved_mb"] = round(
                torch.cuda.memory_reserved() / 1_000_000.0, 1
            )
    return fields


def record_peak_memory(progress_path: Path | None, stage: str, percent: int, message: str) -> None:
    """Write a progress update carrying the current peak memory fields.
    Runs right before a model load, so the next failure can distinguish
    GPU OOM from host-RAM OOM."""
    write_progress(progress_path, stage, percent, message, **peak_memory_fields())


def _derive_video_duration_sec(video_path: Path) -> float | None:
    """Video duration via cv2, or None when it cannot be read. Used on
    validate resume when qwen_raw.json has no stored duration_sec."""
    try:
        import cv2

        cap = cv2.VideoCapture(str(video_path))
        fps = cap.get(cv2.CAP_PROP_FPS) or 30.0
        total_frames = int(cap.get(cv2.CAP_PROP_FRAME_COUNT))
        cap.release()
        duration = total_frames / fps if fps else 0.0
        return duration if duration > 0 else None
    except Exception:
        return None


@_with_heartbeat
def run_pipeline(args: argparse.Namespace) -> int:
    os.environ["USE_TF"] = "0"

    video_path = Path(args.video_path)
    output_dir = Path(args.output_dir)
    output_dir.mkdir(parents=True, exist_ok=True)
    progress_path = Path(args.progress_file) if args.progress_file else (output_dir / "progress.json")

    notebook_commit = (args.notebook_commit or os.environ.get("NOTEBOOK_COMMIT") or "").strip()
    assert notebook_commit, "NOTEBOOK_COMMIT kosong — sertakan --notebook-commit dengan hash commit worker."
    snapshot_commit = resolve_snapshot_commit(args)
    commit_provenance = resolve_commit_provenance(notebook_commit, snapshot_commit)
    assert video_path.exists(), f"Video tidak ditemukan: {video_path}"

    job_id = args.job_id or video_path.stem

    # Phase 3 Drive backup: off by default. After each artifact write,
    # maybe_backup_drive uploads it to Drive (resumable, verified) and
    # records the result in the drive_backup map, which rides in
    # progress.json so the runner can merge it into the manifest. A
    # backup failure is always non-fatal: the map carries the error and
    # the pipeline continues on Phase 1 local durability.
    drive_backup: dict = {}
    drive_folder_id = (
        (getattr(args, "drive_folder_id", None) or os.environ.get("DRIVE_FOLDER_ID") or "").strip()
        or None
    )

    def maybe_backup_drive(artifact_name: str, local_path: Path) -> None:
        if not getattr(args, "drive_backup", False):
            return
        if not drive_folder_id:
            drive_backup[artifact_name] = {
                "error": "No Drive folder configured.",
                "code": "DRIVE_NO_FOLDER",
            }
            print(f"[drive_backup] {artifact_name} skipped: no Drive folder configured.")
            _record_drive_backup_in_progress(progress_path, drive_backup)
            return
        module = _load_drive_backup_module()
        if module is None:
            drive_backup[artifact_name] = {
                "error": "Drive backup module unavailable.",
                "code": "DRIVE_UNAVAILABLE",
            }
            _record_drive_backup_in_progress(progress_path, drive_backup)
            return
        try:
            result = module.backup_artifact(
                getattr(args, "drive_token_file", "/content/.drive_access_token"),
                drive_folder_id,
                local_path,
                artifact_name,
            )
        except Exception as exc:  # backup never raises into the pipeline
            result = {"ok": False, "error": str(exc), "code": "DRIVE_BACKUP_FAILED"}
        if result.get("ok"):
            drive_backup[artifact_name] = {
                "file_id": result["file_id"],
                "verified": True,
                "uploaded_at": _utc_now_iso(),
            }
            print(f"[drive_backup] {artifact_name} uploaded to Drive.")
        else:
            drive_backup[artifact_name] = {
                "error": result.get("error", "unknown error"),
                "code": result.get("code", "DRIVE_BACKUP_FAILED"),
            }
            print(f"[drive_backup] {artifact_name} failed: {result.get('error')}")
        _record_drive_backup_in_progress(progress_path, drive_backup)

    if args.install_deps:
        write_progress(progress_path, "installing", 5, "Installing pinned Colab runtime dependencies...")
        install_dependencies()

    import cv2
    import torch
    from PIL import Image
    from qwen_vl_utils import process_vision_info
    from transformers import (
        AutoModelForSpeechSeq2Seq,
        AutoProcessor,
        BitsAndBytesConfig,
        Qwen2_5_VLForConditionalGeneration,
        pipeline,
    )

    assert torch.cuda.is_available(), "Butuh runtime GPU T4. Runtime tanpa GPU."

    # Phase 1 resume: restore whisper.json when resuming into analyze
    # or validate, and skip Whisper entirely. A missing or invalid
    # restored file falls back to the transcribe stage (full run).
    resume_stage = (getattr(args, "resume_from_stage", None) or "transcribe").strip().lower()
    if resume_stage not in RESUME_STAGES:
        raise ValueError(f"--resume-from-stage must be one of {', '.join(RESUME_STAGES)}, got {resume_stage!r}.")
    restored_whisper = None
    if resume_stage in ("analyze", "validate"):
        restored_whisper = load_restored_whisper(output_dir)
        if restored_whisper is None:
            print("[resume] whisper.json missing or invalid, falling back to transcribe.")
            resume_stage = "transcribe"
    hook_text = None
    if restored_whisper is not None:
        transkrip_penuh = restored_whisper["text"]
        speech_segments = restored_whisper["segments"]
        untimed_word_count = 0
        write_progress(progress_path, "transcribing", 15, "Restored whisper.json from checkpoint, skipping Whisper.")
    else:

        audio_wav = "/content/temp_16k.wav"
        write_progress(progress_path, "transcribing", 15, "Extracting 16kHz audio and running Whisper large-v3-turbo...")
        subprocess.run(
            ["ffmpeg", "-y", "-i", str(video_path), "-ar", "16000", "-ac", "1", "-f", "wav", audio_wav],
            check=True,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )

        model_id = "openai/whisper-large-v3-turbo"
        record_peak_memory(progress_path, "transcribing", 15, "Extracting 16kHz audio and running Whisper large-v3-turbo...")
        stt_model = AutoModelForSpeechSeq2Seq.from_pretrained(
            model_id,
            dtype=torch.float16,
            low_cpu_mem_usage=True,
            device_map="cuda",
        )
        stt_processor = AutoProcessor.from_pretrained(model_id)
        pipe = pipeline(
            "automatic-speech-recognition",
            model=stt_model,
            tokenizer=stt_processor.tokenizer,
            feature_extractor=stt_processor.feature_extractor,
            dtype=torch.float16,
        )
        result = pipe(
            audio_wav,
            return_timestamps="word",
            chunk_length_s=30,
            ignore_warning=True,
            generate_kwargs={"language": "indonesian", "task": "transcribe"},
        )

        word_items = []
        untimed_word_count = 0
        for chunk in result["chunks"]:
            text = (chunk["text"] or "").strip()
            if not text:
                continue
            ts = chunk["timestamp"]
            if ts is None or ts[0] is None or ts[1] is None:
                word_items.append({"word": text, "start_sec": None, "end_sec": None})
                untimed_word_count += 1
                continue
            word_items.append(
                {
                    "word": text,
                    "start_sec": round(float(ts[0]), 3),
                    "end_sec": round(float(ts[1]), 3),
                }
            )

        timed_indexed = [(i, w) for i, w in enumerate(word_items) if w["start_sec"] is not None]
        assert timed_indexed, "Whisper tidak menghasilkan kata ber-timestamp."
        timed_clean = clean_timed_words(timed_indexed)

        untimed = [(i, w) for i, w in enumerate(word_items) if w["start_sec"] is None]
        seq = []
        ui = 0
        for oi, w in timed_clean:
            while ui < len(untimed) and untimed[ui][0] < oi:
                seq.append(untimed[ui][1])
                ui += 1
            seq.append(w)
        seq.extend(w for _, w in untimed[ui:])

        speech_segments = build_speech_segments(seq)
        assert speech_segments, "Whisper tidak menghasilkan segmen."
        transkrip_penuh = result["text"].strip()

        (output_dir / "whisper.json").write_text(
            json.dumps(
                {
                    "model": model_id,
                    "language": "indonesian",
                    "text": transkrip_penuh,
                    "segments": speech_segments,
                },
                ensure_ascii=False,
                indent=2,
            ),
            encoding="utf-8",
        )
        maybe_backup_drive("whisper.json", output_dir / "whisper.json")

        del pipe, stt_model, stt_processor
        gc.collect()
        torch.cuda.empty_cache()
        try:
            ctypes.CDLL("libc.so.6").malloc_trim(0)
        except Exception:
            pass

    # Phase 1 resume: restore qwen_raw.json when resuming into
    # validate, and skip frame extraction and the Qwen load entirely.
    # The stored hook_text is reused, so validate needs no model.
    # Frame times and duration come from the stored fields when
    # present; otherwise duration is re-derived from the video and
    # frame times are evenly spaced targets. Any failure falls back
    # to the analyze stage (frames re-extracted, Qwen re-run).
    restored_qwen = None
    frame_times = []
    duration_sec = 0.0
    if resume_stage == "validate":
        restored_qwen = load_restored_qwen(output_dir)
        if restored_qwen is not None and "hook_text" not in restored_qwen:
            print("[resume] qwen_raw.json has no stored hook_text, falling back to analyze.")
            restored_qwen = None
        if restored_qwen is not None:
            qwen = restored_qwen["parsed"]
            raw_output = restored_qwen["raw"]
            hook_text = restored_qwen["hook_text"]
            max_score = max(float(v) for v in qwen["skor"].values())
            max_cat = max(qwen["skor"], key=lambda k: float(qwen["skor"][k]))
            stored_times = restored_qwen.get("frame_times_sec")
            stored_duration = restored_qwen.get("duration_sec")
            if (
                isinstance(stored_times, list)
                and len(stored_times) == N_FRAMES
                and all(_is_finite_number(t) for t in stored_times)
                and _is_finite_number(stored_duration)
                and stored_duration > 0
            ):
                frame_times = [round(float(t), 2) for t in stored_times]
                duration_sec = float(stored_duration)
            else:
                derived = _derive_video_duration_sec(video_path)
                if derived is None:
                    print("[resume] cannot re-derive video duration, falling back to analyze.")
                    restored_qwen = None
                else:
                    duration_sec = derived
                    frame_times = [round((i + 0.5) * derived / N_FRAMES, 2) for i in range(N_FRAMES)]
        if restored_qwen is not None:
            # A stale candidates.json / .done from another job must
            # never be mistaken for this job's output: drop any that
            # fail the job_id check before the validate stage rebuilds
            # them.
            for _stale_name, _validator in (("candidates.json", validate_restored_candidates), (".done", validate_restored_done)):
                _stale_path = output_dir / _stale_name
                if _stale_path.exists():
                    try:
                        _stale_data = json.loads(_stale_path.read_text(encoding="utf-8"))
                    except (OSError, json.JSONDecodeError):
                        _stale_data = None
                    if not _validator(_stale_data, job_id):
                        print(f"[resume] dropping stale {_stale_name} with a mismatched job_id.")
                        _stale_path.unlink()
    if restored_qwen is None:

        write_progress(progress_path, "analyzing", 55, "Extracting keyframes and running Qwen2.5-VL-7B-Instruct...")
        cap = cv2.VideoCapture(str(video_path))
        fps = cap.get(cv2.CAP_PROP_FPS) or 30.0
        total_frames = int(cap.get(cv2.CAP_PROP_FRAME_COUNT))
        duration_sec = total_frames / fps if fps else 0.0
        assert duration_sec > 0, "Tidak bisa membaca durasi video."

        target_times = [(i + 0.5) * duration_sec / N_FRAMES for i in range(N_FRAMES)]
        frames = []
        hud_crops = []
        frame_times = []
        for t in target_times:
            cap.set(cv2.CAP_PROP_POS_FRAMES, int(t * fps))
            ret, frame = cap.read()
            if not ret:
                continue
            rgb = cv2.cvtColor(frame, cv2.COLOR_BGR2RGB)
            full, hud = frame_outputs(Image.fromarray(rgb))
            frames.append(full)
            hud_crops.append(hud)
            frame_times.append(round(float(t), 2))
        cap.release()
        frames, hud_crops, frame_times = fill_missing_frames(
            video_path, frames, hud_crops, frame_times, target_times
        )
        assert len(frames) == N_FRAMES, f"Hanya dapat {len(frames)}/{N_FRAMES} frame."

        bnb_config = BitsAndBytesConfig(
            load_in_4bit=True,
            bnb_4bit_compute_dtype=torch.float16,
            bnb_4bit_use_double_quant=True,
        )
        record_peak_memory(progress_path, "analyzing", 55, "Extracting keyframes and running Qwen2.5-VL-7B-Instruct...")
        vlm_model = Qwen2_5_VLForConditionalGeneration.from_pretrained(
            "Qwen/Qwen2.5-VL-7B-Instruct",
            quantization_config=bnb_config,
            device_map="auto",
        )
        vlm_processor = AutoProcessor.from_pretrained("Qwen/Qwen2.5-VL-7B-Instruct")

        system_prompt = (
            "Kamu adalah editor TikTok/Shorts @side.ox, spesialis GTA V Roleplay FiveM Indonesia. "
            "Kamu jujur dan konservatif: jangan mengarang teks HUD, nama, angka uang, atau dialog yang tidak terlihat / terdengar jelas. "
            "Jika teks tidak terbaca, tulis 'tidak terbaca', jangan menebak. "
            "Jangan mengubah isi dialog — transkrip Whisper adalah sumber kebenaran."
        )
        frame_labels = ", ".join(f"t={t:.1f}s" for t in frame_times)
        user_prompt = f"""Analisis klip {duration_sec:.1f} detik ini. Ada {N_FRAMES} frame pada {frame_labels}, masing-masing dikirim sebagai full frame + crop HUD atas.

    Transkrip Whisper (sumber kebenaran, JANGAN diubah isinya):
    "{transkrip_penuh}"

    Tugas:
    1. Deskripsikan lokasi dan aksi karakter secara singkat (1-2 kalimat).
    2. Ekstrak teks HUD/chat yang TERLIHAT JELAS saja, verbatim, ke dalam list hud_verbatim. Jika tidak terbaca, tulis "tidak terbaca". Jangan menebak angka uang atau nama.
    3. Petakan bukti HUD ke kategori berikut HANYA jika ada bukti visualnya: HUD_KILL_FEED, HUD_MONEY_TRANSFER, HUD_POLICE_DISPATCH, HUD_CHAT_LOG. Jika tidak ada, list kosong.
    4. Usulkan koreksi proper noun HANYA dari allowlist ini: {PROPER_NOUNS}. Format: {{"asli": "bonar", "koreksi": "Bonar"}}. Jangan koreksi kata lain.
    5. Beri skor 0.0 sampai 10.0 untuk lucu, seru, dan romantis. 0 berarti tidak ada unsur itu sama sekali, 10 berarti sangat kuat.
    6. Tentukan kategori_utama dari skor tertinggi. Jika skor tertinggi di bawah {LAYAK_MIN_SCORE}, kategori_utama harus "netral".

    Balas HANYA dalam JSON valid dengan persis key berikut, tanpa teks lain di luar JSON:
    {{
      "kategori_utama": "<lucu | seru | romantis | netral>",
      "skor": {{"lucu": <float 0.0-10.0>, "seru": <float 0.0-10.0>, "romantis": <float 0.0-10.0>}},
      "layak_render": <true/false sesuai aturan skor di atas>,
      "ringkasan_visual": "<1-2 kalimat: lokasi dan aksi karakter>",
      "hud_verbatim": ["<teks HUD/chat yang terlihat jelas>"],
      "hud_events": ["<HUD_KILL_FEED jika ada bukti>"],
      "proper_noun_corrections": [{{"asli": "<kata asli>", "koreksi": "<nama dari allowlist>"}}]
    }}
    Catatan: yang di dalam <...> di atas adalah placeholder, BUKAN nilai yang harus kamu salin. Isi skor dan boolean dari analisismu sendiri, jangan salin contoh.
    """
        content = []
        for img, hud, t in zip(frames, hud_crops, frame_times):
            content.append({"type": "text", "text": f"Frame pada t={t:.1f}s — full frame:"})
            content.append({"type": "image", "image": img})
            content.append({"type": "text", "text": f"Frame pada t={t:.1f}s — crop HUD atas:"})
            content.append({"type": "image", "image": hud})
        content.append({"type": "text", "text": user_prompt})

        messages = [
            {"role": "system", "content": [{"type": "text", "text": system_prompt}]},
            {"role": "user", "content": content},
        ]
        def _generate_qwen(msgs, max_new_tokens=1200):
            t_in = vlm_processor.apply_chat_template(msgs, tokenize=False, add_generation_prompt=True)
            imgs, vids = process_vision_info(msgs)
            inp = vlm_processor(
                text=[t_in], images=imgs, videos=vids, padding=True, return_tensors="pt"
            ).to("cuda")
            gen_ids = vlm_model.generate(**inp, max_new_tokens=max_new_tokens, do_sample=False, repetition_penalty=1.15)
            out_ids = gen_ids[0, inp.input_ids.shape[1] :]
            return vlm_processor.decode(out_ids, skip_special_tokens=True).strip()

        raw_output = _generate_qwen(messages, max_new_tokens=1200)

        def _retry_qwen_json(bad_raw: str) -> str:
            retry_msgs = messages + [
                {"role": "assistant", "content": [{"type": "text", "text": bad_raw}]},
                {
                    "role": "user",
                    "content": [
                        {
                            "type": "text",
                            "text": "Outputmu bukan JSON valid (kurang koma antar field). Balas HANYA objek JSON valid tanpa teks lain.",
                        }
                    ],
                },
            ]
            t_in = vlm_processor.apply_chat_template(retry_msgs, tokenize=False, add_generation_prompt=True)
            imgs, vids = process_vision_info(retry_msgs)
            inp = vlm_processor(
                text=[t_in], images=imgs, videos=vids, padding=True, return_tensors="pt"
            ).to("cuda")
            gen_ids = vlm_model.generate(**inp, max_new_tokens=1200, do_sample=True, temperature=0.2, repetition_penalty=1.15)
            return vlm_processor.decode(gen_ids[0, inp.input_ids.shape[1] :], skip_special_tokens=True).strip()

        qwen, raw_output = repair_and_parse_qwen_json(raw_output, retry_fn=_retry_qwen_json)
        qwen["skor"] = {k: float(v) for k, v in qwen["skor"].items()}
        if isinstance(qwen["layak_render"], str):
            qwen["layak_render"] = qwen["layak_render"].strip().lower() in {"true", "1", "ya", "yes"}

        assert set(qwen.keys()) == {
            "kategori_utama",
            "skor",
            "layak_render",
            "ringkasan_visual",
            "hud_verbatim",
            "hud_events",
            "proper_noun_corrections",
        }
        assert qwen["kategori_utama"] in {"lucu", "seru", "romantis", "netral"}
        for k, v in qwen["skor"].items():
            assert k in {"lucu", "seru", "romantis"} and isinstance(v, (int, float)) and 0.0 <= float(v) <= 10.0
        for corr in qwen["proper_noun_corrections"]:
            assert corr["koreksi"] in PROPER_NOUNS
        for ev in qwen["hud_events"]:
            assert ev in {"HUD_KILL_FEED", "HUD_MONEY_TRANSFER", "HUD_POLICE_DISPATCH", "HUD_CHAT_LOG"}

        max_score = max(float(v) for v in qwen["skor"].values())
        max_cat = max(qwen["skor"], key=lambda k: float(qwen["skor"][k]))
        expected_layak = bool(max_score >= LAYAK_MIN_SCORE and qwen["kategori_utama"] != "netral")
        if bool(qwen["layak_render"]) != expected_layak:
            qwen["layak_render"] = expected_layak
            qwen.setdefault("limitations", []).append(
                "layak_render dikoreksi oleh aturan mesin karena tidak konsisten dengan skor."
            )
        if qwen["kategori_utama"] != "netral" and qwen["kategori_utama"] != max_cat and max_score >= LAYAK_MIN_SCORE:
            qwen.setdefault("limitations", []).append(
                f"kategori_utama bukan skor tertinggi (tertinggi: {max_cat})."
            )

        # Draft the hook here, while Qwen and the frames are still
        # loaded, and store it in qwen_raw.json so the validate stage
        # (and a validate resume) can reuse it without loading Qwen.
        hook_text = draft_hook_text(transkrip_penuh, qwen["ringkasan_visual"], _generate_qwen, frames=frames)

        (output_dir / "qwen_raw.json").write_text(
            json.dumps(
                {
                    "model": "Qwen/Qwen2.5-VL-7B-Instruct",
                    "quantization": "4-bit",
                    "raw": raw_output,
                    "parsed": qwen,
                    "hook_text": hook_text,
                    "frame_times_sec": frame_times,
                    "duration_sec": round(duration_sec, 3),
                },
                ensure_ascii=False,
                indent=2,
            ),
            encoding="utf-8",
        )
        maybe_backup_drive("qwen_raw.json", output_dir / "qwen_raw.json")

    write_progress(progress_path, "validating", 90, "Building candidate_highlights payload and running self-check...")
    scenario_map = {
        "lucu": "COMEDIC_MOMENT",
        "seru": "CONFRONTATION",
        "romantis": "CHARACTER_INTERACTION",
        "netral": "OTHER",
    }
    scenario = scenario_map[qwen["kategori_utama"]]
    if "HUD_KILL_FEED" in qwen["hud_events"]:
        scenario = "COMBAT_ACTION"
    elif "HUD_POLICE_DISPATCH" in qwen["hud_events"]:
        scenario = "POLICE_ENCOUNTER"

    hud_real = [t for t in qwen["hud_verbatim"] if t.strip().lower() != "tidak terbaca"]
    ranking_score = round(max_score / 10.0, 4)
    confidence = ranking_score

    core_start = speech_segments[0]["start_sec"]
    core_end = speech_segments[-1]["end_sec"]
    window_start, window_end = 0.0, round(duration_sec, 3)
    pre_context = min(3.0, core_start - window_start)
    post_context = min(2.0, window_end - core_end)

    speech_segments_clean = []
    for s in speech_segments:
        clean = {**s, "text_clean": apply_proper_nouns(s["text"])}
        if isinstance(s.get("words"), list):
            clean["words"] = [{**w, "word": apply_proper_nouns(w["word"])} for w in s["words"]]
        speech_segments_clean.append(clean)

    # Use the hook drafted in the analyze stage (or restored from
    # qwen_raw.json on a validate resume); draft one only when no
    # hook is available, which cannot happen on a validate resume
    # because a missing stored hook falls back to analyze.
    if hook_text is None:
        hook_text = draft_hook_text(transkrip_penuh, qwen["ringkasan_visual"], _generate_qwen, frames=frames)

    candidate = {
        "candidate_id": f"colab-{job_id}-001",
        "hook_text": hook_text,
        "scenario": scenario,
        "ranking_score": ranking_score,
        "confidence": confidence,
        "concordance": "CONCORDANT" if hud_real and speech_segments else "AUDIO_ONLY",
        "core_start_sec": round(core_start, 3),
        "core_end_sec": round(core_end, 3),
        "pre_context_sec": round(pre_context, 3),
        "post_context_sec": round(post_context, 3),
        "actual_pre_margin_sec": round(core_start - window_start, 3),
        "actual_post_margin_sec": round(window_end - core_end, 3),
        "window_start_sec": window_start,
        "window_end_sec": window_end,
        "window_duration_sec": round(window_end - window_start, 3),
        "suggested_trim_in_sec": round(core_start, 3),
        "suggested_trim_out_sec": round(core_end, 3),
        "suggested_crop_offset_x": 0.50,
        "trigger_reason": (
            f"Qwen kategori={qwen['kategori_utama']} skor_tertinggi={max_score:.1f}/10; "
            f"HUD={qwen['hud_events'] or 'tidak ada bukti HUD'}"
        ),
        "reasoning_tags": [
            f"qwen:{qwen['kategori_utama']}",
            f"hud:{','.join(qwen['hud_events']) or 'none'}",
        ],
        "limitations": qwen.get("limitations", [])
        + [
            "Slice-level candidate (satu kandidat per slice). Untuk VOD panjang, jalankan per subslice_180s lalu gabungkan di window_clusterer lokal.",
            "Skor Qwen adalah label model, bukan skor deterministik candidate_scorer.py. Wajib review manusia sebelum render.",
            "HUD dari VLM bersifat advisory; WinRT OCR lokal tetap jadi bukti pendukung jika tersedia.",
        ],
        "speech_summary": qwen["ringkasan_visual"],
        "speech_segments": speech_segments_clean,
        "acoustic_events": [],
        "visual_cues": [qwen["ringkasan_visual"]] + [f"HUD: {t}" for t in qwen["hud_verbatim"][:5]],
        "score_breakdown": {
            "audio_component": 0.0,
            "speech_component": ranking_score,
            "visual_component": round(0.5 if hud_real else 0.0, 4),
            "concordance_bonus": 0.0,
            "penalties": {},
            "raw_composite": ranking_score,
            "final_score": ranking_score,
        },
        "evidence_quality": {
            "audio_coverage_pct": 1.0,
            "speech_coverage_pct": round((core_end - core_start) / max(duration_sec, 0.001), 3),
            "visual_coverage_pct": 1.0,
            "peak_motion_intensity": 0.0,
            "concordance_level": "CONCORDANT" if hud_real and speech_segments else "AUDIO_ONLY",
            "missing_modalities": ["acoustic_yamnet", "motion_scenedetect"],
            "has_clipping_or_glitch": False,
        },
        "status": "PENDING",
        "notes": (
            f"Transkrip bersih (saran Qwen, bukan sumber kebenaran): {qwen.get('transkrip_bersih', '')}"
            if "transkrip_bersih" in qwen
            else ""
        ),
        "provenance": {
            "source": "colab-plane1-v2",
            "worker_commit": notebook_commit,
            # worker_commit is the required field (importer validates it);
            # notebook_commit is the same value under its explicit name.
            # snapshot_commit is only set when the operator supplied the
            # pushed snapshot SHA; otherwise provenance is local-head only.
            **commit_provenance,
            "job_id": job_id,
            "video": str(video_path),
            "whisper_model": "openai/whisper-large-v3-turbo",
            "vlm_model": "Qwen/Qwen2.5-VL-7B-Instruct",
            "vlm_quantization": "4-bit",
            "frame_times_sec": frame_times,
            "qwen_kategori": qwen["kategori_utama"],
            "qwen_skor": qwen["skor"],
            "qwen_layak_render": bool(qwen["layak_render"]),
            "hud_verbatim": qwen["hud_verbatim"],
            "hud_events": qwen["hud_events"],
        },
    }

    output = {
        "vod_id": job_id,
        "job_id": job_id,
        "source_video": str(video_path),
        "total_duration_sec": round(duration_sec, 3),
        "generated_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "generator_version": "colab-plane1-v2",
        "candidates": [candidate],
        "summary": {"total": 1, "layak_render": bool(qwen["layak_render"])},
    }
    (output_dir / "candidates.json").write_text(
        json.dumps(output, ensure_ascii=False, indent=2), encoding="utf-8"
    )
    maybe_backup_drive("candidates.json", output_dir / "candidates.json")
    validate_outputs(output_dir, untimed_word_count)
    pathlib.Path(output_dir / ".done").write_text(
        json.dumps(
            {
                "job_id": job_id,
                "candidates": 1,
                "layak_render": bool(qwen["layak_render"]),
            }
        ),
        encoding="utf-8",
    )
    maybe_backup_drive(".done", output_dir / ".done")
    write_progress(
        progress_path,
        "done",
        100,
        "Colab Plane 1 pipeline complete.",
        notebook_commit=notebook_commit,
        snapshot_commit=snapshot_commit,
        commit_provenance=commit_provenance["commit_provenance"],
    )
    maybe_backup_drive("progress.json", progress_path)
    return 0


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--video-path", required=True, help="Path to input video slice on runtime")
    ap.add_argument("--output-dir", default="/content/output", help="Output directory on runtime")
    ap.add_argument("--job-id", default=None, help="Job ID (defaults to video filename stem)")
    ap.add_argument("--notebook-commit", default=None, help="Git commit hash of worker script")
    ap.add_argument(
        "--snapshot-commit",
        default=None,
        help=(
            "SHA of the pushed worker snapshot (worker/colab_pipeline.py as "
            "executed). Also read from SNAPSHOT_COMMIT. When absent, provenance "
            "is recorded as local-head only, never as a verified snapshot."
        ),
    )
    ap.add_argument("--progress-file", default=None, help="Progress JSON file path")
    ap.add_argument(
        "--resume-from-stage",
        default="transcribe",
        choices=list(RESUME_STAGES),
        help="Resume from a verified stage artifact instead of a full run: "
        "transcribe runs Whisper, analyze restores whisper.json and re-runs Qwen, "
        "validate restores whisper.json and qwen_raw.json and rebuilds candidates.",
    )
    ap.add_argument("--install-deps", action="store_true", help="Install pinned pip deps before imports")
    ap.add_argument(
        "--drive-backup",
        action="store_true",
        help="Upload each stage artifact to Google Drive via the Drive API (Phase 3). "
        "Requires --drive-folder-id and a provisioned token at --drive-token-file. "
        "Off by default; a backup failure never fails the pipeline.",
    )
    ap.add_argument(
        "--drive-token-file",
        default="/content/.drive_access_token",
        help="Path to the provisioned short-lived Drive access token file.",
    )
    ap.add_argument(
        "--drive-folder-id",
        default=None,
        help="Drive folder id for stage artifact backups. Also read from DRIVE_FOLDER_ID.",
    )
    args = ap.parse_args()
    try:
        return run_pipeline(args)
    except Exception as exc:
        out = Path(args.output_dir)
        out.mkdir(parents=True, exist_ok=True)
        prog = Path(args.progress_file) if args.progress_file else (out / "progress.json")
        write_progress(prog, "error", 0, str(exc), error=str(exc))
        raise


if __name__ == "__main__":
    raise SystemExit(main())
