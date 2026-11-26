"""
Offline GTA V RP HUD Optical Character Recognition (PRD Section 3.2).

Extracts structured HUD events (kill feed, money transfers, police dispatch
notices, chat logs) using selective frame sampling and configured HUD regions
of interest (config/hud_ocr.json). Uses Windows 11 WinRT OcrEngine offline by
default or a pluggable callable backend for deterministic testing.
"""

from dataclasses import dataclass
from difflib import SequenceMatcher
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
import threading
import time
from typing import Callable, Dict, List, Optional, Sequence, Tuple

import cv2
import numpy as np

from scripts.intelligence.visual_models import (
    HUD_EVENT_CHAT_LOG,
    HUD_EVENT_KILL_FEED,
    HUD_EVENT_MONEY_TRANSFER,
    HUD_EVENT_POLICE_DISPATCH,
    HudOcrEvent,
    PROVENANCE_OCR_OBSERVED,
    PROVENANCE_UNCERTAIN,
)

from scripts.runtime_safety import configure_logging, terminate_process_tree

BASE_DIR = Path(__file__).resolve().parent.parent.parent
logger = configure_logging("side.hud_ocr")
DEFAULT_HUD_OCR_CONFIG_PATH = BASE_DIR / "config" / "hud_ocr.json"

VALID_HUD_CATEGORIES = {
    HUD_EVENT_KILL_FEED,
    HUD_EVENT_MONEY_TRANSFER,
    HUD_EVENT_POLICE_DISPATCH,
    HUD_EVENT_CHAT_LOG,
}

_MONEY_RE = re.compile(r"(?:^|[\s+])(?:[+-]?\s*\$\s*\d[\d.,]*|(?:transfer|bank|cash|saldo|gaji|bayar|terima|kirim)\b[^a-zA-Z0-9]{0,4}\$?\d*)", re.IGNORECASE)
_DISPATCH_RE = re.compile(r"\b(?:dispatch|911|10-\d{1,2}|police|polisi|pd|ems|robbery|perampokan|panic|alert|backup|pursuit|mdt|siren|unit|code\s*\d)\b", re.IGNORECASE)
_KILL_RE = re.compile(r"(?:\b(?:killed|died|knocked|downed|headshot|shot|executed|meninggal|pingsan|tertembak|dibunuh)\b|->|=>|\[kill\])", re.IGNORECASE)
_CHAT_RE = re.compile(r"(?:@[a-zA-Z0-9_]{2,}|\[(?:id|ooc|radio|call|twt|ig|pm)[^\]]*\]|/(?:me|do|ooc|r)\b)", re.IGNORECASE)
_CLOCK_OR_COUNT_RE = re.compile(r"^(?:#\s*\d+|\d{1,2}/\d{1,2}/\d{2,4}(?:\s+\d{1,2}:\d{2})?|\d+\s+players?)$", re.IGNORECASE)


@dataclass(frozen=True)
class HudRoi:
    """Normalized region of interest inside source frame [0.0, 1.0]."""
    name: str
    category: str
    x: float
    y: float
    width: float
    height: float

    def to_pixel_bounds(self, frame_w: int, frame_h: int) -> Tuple[int, int, int, int]:
        x1 = max(0, min(frame_w - 1, int(round(self.x * frame_w))))
        y1 = max(0, min(frame_h - 1, int(round(self.y * frame_h))))
        x2 = max(x1 + 1, min(frame_w, int(round((self.x + self.width) * frame_w))))
        y2 = max(y1 + 1, min(frame_h, int(round((self.y + self.height) * frame_h))))
        return x1, y1, x2, y2


def load_hud_ocr_config(config_path: Optional[str] = None) -> dict:
    """Load HUD OCR ROI and threshold config with safe defaults."""
    target = Path(config_path) if config_path else DEFAULT_HUD_OCR_CONFIG_PATH
    if target.is_file():
        with open(target, "r", encoding="utf-8") as fh:
            raw = json.load(fh)
    else:
        raw = {
            "version": 1,
            "sample_interval_sec": 2.0,
            "min_confidence": 0.55,
            "dedup_window_sec": 8.0,
            "dedup_similarity_threshold": 0.80,
            "max_candidate_support_bonus": 0.06,
            "rois": [
                {"name": "kill_feed", "category": HUD_EVENT_KILL_FEED, "x": 0.60, "y": 0.02, "width": 0.39, "height": 0.24},
                {"name": "money_transfer", "category": HUD_EVENT_MONEY_TRANSFER, "x": 0.72, "y": 0.04, "width": 0.27, "height": 0.28},
                {"name": "police_dispatch", "category": HUD_EVENT_POLICE_DISPATCH, "x": 0.02, "y": 0.02, "width": 0.96, "height": 0.34},
                {"name": "chat_logs_left", "category": HUD_EVENT_CHAT_LOG, "x": 0.01, "y": 0.16, "width": 0.45, "height": 0.56},
                {"name": "chat_logs_right", "category": HUD_EVENT_CHAT_LOG, "x": 0.74, "y": 0.20, "width": 0.26, "height": 0.52},
            ],
        }
    return validate_hud_ocr_config(raw)


def validate_hud_ocr_config(cfg: dict) -> dict:
    """Validate normalized ROI geometry and numeric thresholds."""
    if not isinstance(cfg, dict):
        raise ValueError("HUD OCR config must be a dict")
    rois_out: List[HudRoi] = []
    for idx, item in enumerate(cfg.get("rois", [])):
        name = str(item.get("name") or f"roi_{idx}")
        cat = str(item.get("category") or HUD_EVENT_CHAT_LOG)
        if cat not in VALID_HUD_CATEGORIES:
            raise ValueError(f"Unsupported HUD OCR category {cat!r} for ROI {name!r}")
        x = float(item.get("x", 0.0))
        y = float(item.get("y", 0.0))
        w = float(item.get("width", 0.0))
        h = float(item.get("height", 0.0))
        if not (0.0 <= x < 1.0 and 0.0 <= y < 1.0 and 0.0 < w <= 1.0 and 0.0 < h <= 1.0):
            raise ValueError(f"Invalid normalized bounds for ROI {name!r}")
        rois_out.append(HudRoi(name=name, category=cat, x=x, y=y, width=w, height=h))

    return {
        "sample_interval_sec": max(0.5, float(cfg.get("sample_interval_sec", 2.0))),
        "min_confidence": max(0.0, min(1.0, float(cfg.get("min_confidence", 0.55)))),
        "dedup_window_sec": max(0.0, float(cfg.get("dedup_window_sec", 8.0))),
        "dedup_similarity_threshold": max(0.5, min(1.0, float(cfg.get("dedup_similarity_threshold", 0.80)))),
        "max_candidate_support_bonus": max(0.0, min(0.15, float(cfg.get("max_candidate_support_bonus", 0.06)))),
        "rois": rois_out,
    }


def classify_hud_line(text: str, default_category: str) -> Tuple[str, float]:
    """
    Classify an OCR line into a GTA V RP HUD event category and estimate
    structural text reliability confidence in [0.0, 1.0].
    """
    cleaned = re.sub(r"\s+", " ", (text or "")).strip()
    if len(cleaned) < 2:
        return default_category, 0.0

    alnum_chars = sum(1 for ch in cleaned if ch.isalnum())
    if alnum_chars < 2:
        return default_category, 0.10

    non_space = sum(1 for ch in cleaned if not ch.isspace())
    alnum_ratio = alnum_chars / max(1, non_space)

    # Pattern checks identify genuine HUD signals vs ambient status text
    if _CLOCK_OR_COUNT_RE.match(cleaned):
        return HUD_EVENT_CHAT_LOG, 0.30

    money_hit = bool(_MONEY_RE.search(cleaned))
    dispatch_hit = bool(_DISPATCH_RE.search(cleaned))
    kill_hit = bool(_KILL_RE.search(cleaned))
    chat_hit = bool(_CHAT_RE.search(cleaned))

    # Action/notification HUD categories require lexical or pattern match so
    # incidental server labels in those screen corners never spoof kill/dispatch alerts.
    category = HUD_EVENT_CHAT_LOG
    pattern_bonus = 0.0

    if dispatch_hit:
        category = HUD_EVENT_POLICE_DISPATCH
        pattern_bonus = 0.25
    elif kill_hit:
        category = HUD_EVENT_KILL_FEED
        pattern_bonus = 0.25
    elif money_hit:
        category = HUD_EVENT_MONEY_TRANSFER
        pattern_bonus = 0.25
    elif chat_hit:
        category = HUD_EVENT_CHAT_LOG
        pattern_bonus = 0.20

    # Baseline confidence from character cleanliness and coherent token length
    length_score = min(0.30, len(cleaned) * 0.025)
    base_score = 0.35 + (0.30 * alnum_ratio) + length_score + pattern_bonus
    # Penalize gibberish with heavy symbol noise when no HUD pattern matched
    if alnum_ratio < 0.45 and pattern_bonus == 0.0:
        base_score -= 0.25

    confidence = max(0.0, min(0.99, round(base_score, 4)))
    return category, confidence


def _normalize_for_dedup(text: str) -> str:
    return re.sub(r"[^a-z0-9$]+", " ", (text or "").lower()).strip()


def deduplicate_hud_events(
    events: List[HudOcrEvent],
    dedup_window_sec: float = 8.0,
    similarity_threshold: float = 0.80,
) -> List[HudOcrEvent]:
    """
    Merge duplicate or near-identical OCR detections recurring across adjacent
    sampled timestamps within dedup_window_sec.
    """
    if not events:
        return []

    sorted_events = sorted(events, key=lambda e: (e.timestamp_sec, e.end_sec, e.event_type))
    merged: List[HudOcrEvent] = []

    for ev in sorted_events:
        norm_cur = _normalize_for_dedup(ev.text)
        matched_idx = None
        for idx in range(len(merged) - 1, -1, -1):
            prev = merged[idx]
            if ev.timestamp_sec - prev.end_sec > dedup_window_sec:
                break
            if prev.event_type != ev.event_type:
                continue
            norm_prev = _normalize_for_dedup(prev.text)
            if not norm_cur or not norm_prev:
                continue
            if norm_cur == norm_prev:
                ratio = 1.0
            else:
                ratio = SequenceMatcher(None, norm_prev, norm_cur).ratio()
            if ratio >= similarity_threshold:
                matched_idx = idx
                break

        if matched_idx is not None:
            prev = merged[matched_idx]
            best_text = prev.text if len(prev.text) >= len(ev.text) else ev.text
            merged[matched_idx] = HudOcrEvent(
                event_type=prev.event_type,
                text=best_text,
                timestamp_sec=prev.timestamp_sec,
                end_sec=max(prev.end_sec, ev.end_sec),
                confidence=max(prev.confidence, ev.confidence),
                roi_name=prev.roi_name,
                provenance=prev.provenance,
                ocr_engine=prev.ocr_engine,
            )
        else:
            merged.append(ev)

    return merged


_WINRT_WORKER_PS = r'''
$ErrorActionPreference = "Stop"
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$null = [Windows.Storage.StorageFile, Windows.Storage, ContentType=WindowsRuntime]
$null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics.Imaging, ContentType=WindowsRuntime]
$null = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType=WindowsRuntime]

$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and
    $_.GetParameters().Count -eq 1 -and
    $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
})[0]

function AwaitOp($op, $resType) {
    $netTask = $asTaskGeneric.MakeGenericMethod($resType).Invoke($null, @($op))
    $netTask.Wait(-1) | Out-Null
    return $netTask.Result
}

$engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
if ($null -eq $engine) {
    Write-Output '{"ready": false, "error": "WinRT OcrEngine unavailable"}'
    [Console]::Out.Flush()
    exit 1
}
Write-Output ('{"ready": true, "lang": "' + $engine.RecognizerLanguage.LanguageTag + '"}')
[Console]::Out.Flush()

while ($true) {
    $line = [Console]::In.ReadLine()
    if ($null -eq $line) { break }
    $path = $line.Trim()
    if ($path -eq "__EXIT__") { break }
    if (-not $path) { continue }
    try {
        $file = AwaitOp ([Windows.Storage.StorageFile]::GetFileFromPathAsync($path)) ([Windows.Storage.StorageFile])
        $stream = AwaitOp ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
        try {
            $decoder = AwaitOp ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
            $bitmap = AwaitOp ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
            $res = AwaitOp ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
            $linesOut = @()
            foreach ($ln in $res.Lines) {
                $t = ($ln.Text -as [string]).Trim()
                if ($t) { $linesOut += $t }
            }
            $payload = @{ ok = $true; lines = $linesOut } | ConvertTo-Json -Compress
            Write-Output $payload
        } finally {
            $stream.Dispose()
        }
    } catch {
        $errObj = @{ ok = $false; lines = @(); error = $_.Exception.Message } | ConvertTo-Json -Compress
        Write-Output $errObj
    }
    [Console]::Out.Flush()
}
'''


class WinRTOcrSession:
    """
    Persistent offline Windows 11 WinRT OCR session running in 1 bounded subprocess.
    Never downloads models or accesses network endpoints.
    """

    def __init__(self):
        self._proc: Optional[subprocess.Popen] = None
        self._tmpdir: Optional[tempfile.TemporaryDirectory] = None
        self._ps_path: Optional[str] = None
        self._crop_counter = 0
        self.available = False
        self.engine_name = "windows_winrt_ocr"

    def __enter__(self) -> "WinRTOcrSession":
        self.start()
        return self

    def __exit__(self, exc_type, exc_val, exc_tb) -> None:
        self.close()

    def start(self) -> bool:
        if self._proc is not None:
            return self.available
        self._tmpdir = tempfile.TemporaryDirectory(prefix="side_winrt_ocr_")
        self._ps_path = os.path.join(self._tmpdir.name, "winrt_ocr_worker.ps1")
        with open(self._ps_path, "w", encoding="utf-8") as fh:
            fh.write(_WINRT_WORKER_PS)

        try:
            self._proc = subprocess.Popen(
                ["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", self._ps_path],
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                bufsize=1,
            )
            ready_line = self._proc.stdout.readline()
            if ready_line:
                info = json.loads(ready_line.strip())
                self.available = bool(info.get("ready", False))
        except Exception:
            self.available = False
            self.close()
        return self.available

    def recognize_crop(self, crop_rgb: np.ndarray, roi: Optional[HudRoi] = None) -> List[Tuple[str, Optional[float]]]:
        """Run offline WinRT OCR on a single RGB crop array."""
        if not self.available or self._proc is None or self._proc.stdin is None or self._tmpdir is None:
            return []
        if crop_rgb is None or crop_rgb.size == 0:
            return []

        # Upscale small HUD crops so WinRT reads small chat/money text reliably
        h, w = crop_rgb.shape[:2]
        img = crop_rgb
        if h < 180 or w < 320:
            img = cv2.resize(crop_rgb, (w * 2, h * 2), interpolation=cv2.INTER_CUBIC)

        self._crop_counter += 1
        img_path = os.path.join(self._tmpdir.name, f"crop_{self._crop_counter % 8}.png")
        # Convert RGB -> BGR for cv2.imwrite
        cv2.imwrite(img_path, cv2.cvtColor(img, cv2.COLOR_RGB2BGR))

        try:
            self._proc.stdin.write(img_path + "\n")
            self._proc.stdin.flush()
            resp_line = self._proc.stdout.readline()
            if not resp_line:
                return []
            payload = json.loads(resp_line.strip())
            if not payload.get("ok"):
                return []
            return [(str(t), None) for t in payload.get("lines", []) if str(t).strip()]
        except Exception as exc:
            logger.warning("WinRT HUD OCR subprocess query failed: %s", exc)
            return []

    def close(self) -> None:
        if self._proc is not None:
            try:
                if self._proc.stdin:
                    self._proc.stdin.write("__EXIT__\n")
                    self._proc.stdin.flush()
                    self._proc.stdin.close()
            except OSError as exc:
                logger.debug("HUD OCR helper stdin close warning: %s", exc)
            try:
                self._proc.wait(timeout=3)
            except (OSError, subprocess.TimeoutExpired):
                terminate_process_tree(self._proc, logger=logger)
            self._proc = None
        if self._tmpdir is not None:
            try:
                self._tmpdir.cleanup()
            except OSError as exc:
                logger.debug("HUD OCR temp cleanup warning: %s", exc)
            self._tmpdir = None
        self.available = False


class HudOcrAnalyzer:
    """
    Selective, confidence-filtered, deduplicated HUD OCR analyzer.

    Accepts a custom ocr_fn(crop_rgb, roi) -> List[(text, optional_confidence)]
    for deterministic unit tests, or defaults to offline WinRT OCR on Windows.
    """

    def __init__(
        self,
        config_path: Optional[str] = None,
        config: Optional[dict] = None,
        ocr_fn: Optional[Callable[[np.ndarray, HudRoi], Sequence[Tuple[str, Optional[float]]]]] = None,
    ):
        self.config = validate_hud_ocr_config(config) if config is not None else load_hud_ocr_config(config_path)
        self.ocr_fn = ocr_fn
        self.engine_name = "custom_ocr" if ocr_fn is not None else "windows_winrt_ocr"

    def select_sample_timestamps(
        self,
        duration_sec: float,
        trigger_timestamps: Optional[Sequence[float]] = None,
    ) -> List[float]:
        """Select sparse timestamps rather than scanning every frame."""
        if duration_sec <= 0.0:
            return []
        step = self.config["sample_interval_sec"]
        pts = set()
        t = 0.5 if duration_sec >= 1.0 else 0.0
        while t < duration_sec:
            pts.add(round(t, 3))
            t += step
        if trigger_timestamps:
            for ts in trigger_timestamps:
                if 0.0 <= ts < duration_sec:
                    rounded = round(float(ts), 3)
                    if all(abs(rounded - existing) >= 0.45 for existing in pts):
                        pts.add(rounded)
        return sorted(pts)

    def analyze_frame(
        self,
        frame_rgb: np.ndarray,
        timestamp_sec: float,
        backend_fn: Callable[[np.ndarray, HudRoi], Sequence[Tuple[str, Optional[float]]]],
        last_roi_frames: Optional[Dict[str, Tuple[np.ndarray, List[HudOcrEvent]]]] = None,
    ) -> List[HudOcrEvent]:
        """Run OCR over configured HUD ROIs on one RGB frame."""
        if frame_rgb is None or frame_rgb.ndim < 2 or frame_rgb.size == 0:
            return []

        h, w = frame_rgb.shape[:2]
        if h < 120 or w < 160:
            return []

        sample_interval = self.config["sample_interval_sec"]
        min_conf = self.config["min_confidence"]
        frame_events: List[HudOcrEvent] = []

        for roi in self.config["rois"]:
            x1, y1, x2, y2 = roi.to_pixel_bounds(w, h)
            crop = frame_rgb[y1:y2, x1:x2]
            if crop.size == 0:
                continue

            # Skip redundant OCR when ROI pixels are visually unchanged since previous sample
            if last_roi_frames is not None and roi.name in last_roi_frames:
                prev_crop, prev_events = last_roi_frames[roi.name]
                if prev_crop.shape == crop.shape:
                    diff = float(np.mean(np.abs(crop.astype(np.int16) - prev_crop.astype(np.int16))))
                    if diff < 1.5:
                        for pe in prev_events:
                            frame_events.append(HudOcrEvent(
                                event_type=pe.event_type,
                                text=pe.text,
                                timestamp_sec=timestamp_sec,
                                end_sec=timestamp_sec + sample_interval,
                                confidence=pe.confidence,
                                roi_name=pe.roi_name,
                                provenance=pe.provenance,
                                ocr_engine=pe.ocr_engine,
                            ))
                        continue

            raw_items = backend_fn(crop, roi) or []
            roi_events: List[HudOcrEvent] = []
            for item in raw_items:
                if isinstance(item, tuple):
                    raw_text, raw_conf = item[0], (float(item[1]) if len(item) > 1 and item[1] is not None else None)
                else:
                    raw_text, raw_conf = str(item), None

                category, struct_conf = classify_hud_line(raw_text, roi.category)
                confidence = struct_conf if raw_conf is None else round(max(0.0, min(1.0, (struct_conf * 0.5) + (raw_conf * 0.5))), 4)
                if raw_conf is not None and raw_conf < min_conf:
                    continue
                if confidence < min_conf:
                    continue

                cleaned_text = re.sub(r"\s+", " ", raw_text).strip()
                roi_events.append(HudOcrEvent(
                    event_type=category,
                    text=cleaned_text,
                    timestamp_sec=timestamp_sec,
                    end_sec=timestamp_sec + sample_interval,
                    confidence=confidence,
                    roi_name=roi.name,
                    provenance=PROVENANCE_OCR_OBSERVED,
                    ocr_engine=self.engine_name,
                ))

            if last_roi_frames is not None:
                last_roi_frames[roi.name] = (crop.copy(), roi_events)
            frame_events.extend(roi_events)

        return frame_events

    def scan_video(
        self,
        vod_path: str,
        duration_sec: float,
        trigger_timestamps: Optional[Sequence[float]] = None,
        cancel_check: Optional[Callable[[], bool]] = None,
    ) -> List[HudOcrEvent]:
        """Selectively sample video frames at native resolution and extract HUD OCR events."""
        if not os.path.isfile(vod_path) or duration_sec <= 0.0:
            return []

        timestamps = self.select_sample_timestamps(duration_sec, trigger_timestamps=trigger_timestamps)
        if not timestamps:
            return []

        cap = cv2.VideoCapture(vod_path)
        if not cap.isOpened():
            return []

        raw_events: List[HudOcrEvent] = []
        last_roi_frames: Dict[str, Tuple[np.ndarray, List[HudOcrEvent]]] = {}

        session: Optional[WinRTOcrSession] = None
        try:
            fps = float(cap.get(cv2.CAP_PROP_FPS) or 30.0)
            frame_w = int(cap.get(cv2.CAP_PROP_FRAME_WIDTH) or 0)
            frame_h = int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT) or 0)
            if frame_w < 160 or frame_h < 120:
                return []

            if self.ocr_fn is not None:
                backend = self.ocr_fn
            else:
                session = WinRTOcrSession()
                if not session.start():
                    return []
                backend = session.recognize_crop

            for ts in timestamps:
                if cancel_check and cancel_check():
                    break
                frame_num = max(0, int(round(ts * fps)))
                cap.set(cv2.CAP_PROP_POS_FRAMES, frame_num)
                ok, frame_bgr = cap.read()
                if not ok or frame_bgr is None:
                    continue
                frame_rgb = cv2.cvtColor(frame_bgr, cv2.COLOR_BGR2RGB)
                ev_list = self.analyze_frame(
                    frame_rgb=frame_rgb,
                    timestamp_sec=ts,
                    backend_fn=backend,
                    last_roi_frames=last_roi_frames,
                )
                raw_events.extend(ev_list)
        finally:
            cap.release()
            if session is not None:
                session.close()

        return deduplicate_hud_events(
            raw_events,
            dedup_window_sec=self.config["dedup_window_sec"],
            similarity_threshold=self.config["dedup_similarity_threshold"],
        )
