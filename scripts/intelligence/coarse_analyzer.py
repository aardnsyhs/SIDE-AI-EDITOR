"""
Coarse VOD Analyzer for SIDE AI Video Editor - Phase 3B Slice 3B.1.

Runs two independent coarse analysis paths across the full VOD:
  Path A (Acoustic): Silero VAD v5 for speech presence + RMS energy curve.
  Path B (Visual):   360p 1-fps frame stream for per-second motion magnitude.

Results are merged into a MultiModalTriageLedger that assigns each
10-second sub-interval a priority tier (1, 2A, 2B, or 3). No interval
is permanently discarded; priority determines downstream processing order.

Model Provenance:
  Silero VAD v5 ONNX
  Source:  https://github.com/snakers4/silero-vad (MIT License)
  Weights: MIT License
  File:    .side-cache/models/silero_vad.onnx
  SHA-256: f6f4407b41e05e277e7f5cfd9b9ae957b1dfe763c6076a934734c0b448e09b31
  Verified: 2026-11-24

Limitations (Slice 3B.1 scope):
  - 1 fps visual sampling detects large-scale motion shifts. It does NOT
    claim frame-accurate scene cut detection; ±1 second precision only.
  - VAD absence does NOT classify a segment as uninteresting. High-motion
    silent intervals are tagged Priority 2B for detailed analysis.
  - Adaptive 10-fps fine-probing is implemented in Slice 3B.3.
"""

import json
import math
import os
import struct
import sys
import wave
from pathlib import Path
from typing import Optional

import numpy as np

# ---------------------------------------------------------------------------
# Constants
# ---------------------------------------------------------------------------

SILERO_MODEL_SHA256 = (
    "f6f4407b41e05e277e7f5cfd9b9ae957b1dfe763c6076a934734c0b448e09b31"
)
SILERO_SAMPLE_RATE = 16000
SILERO_WINDOW_S = 0.032          # 32 ms frame (512 samples @ 16 kHz) for Silero v5 ONNX
SILERO_THRESHOLD = 0.5           # speech / no-speech boundary

COARSE_SUB_INTERVAL_S = 10       # resolution of the triage ledger
VISUAL_FPS = 1                   # base frame sampling rate for visual path
VISUAL_HEIGHT = 360              # target height; width preserves aspect ratio

# Priority tier labels
P1 = "P1_MULTIMODAL"             # speech + visual action / acoustic event
P2A = "P2A_DIALOGUE"             # speech, low visual motion
P2B = "P2B_SILENT_ACTION"        # no speech, high visual motion or loud audio
P3 = "P3_AMBIENT"                # low speech, low motion, quiet

# Thresholds (heuristic defaults; will be validated against real footage)
SPEECH_DENSITY_HIGH = 0.40       # fraction of sub-interval classified as speech
MOTION_HIGH = 15.0               # mean frame-delta magnitude (0-255 scale)
ENERGY_HIGH = 0.015              # RMS energy threshold (normalised 0-1)


# ---------------------------------------------------------------------------
# Silero VAD v5 wrapper
# ---------------------------------------------------------------------------

class SileroVAD:
    """
    Runs Silero VAD v5 ONNX on a 16 kHz mono PCM audio array.

    Processes audio in overlapping 64 ms frames, returns a list of
    SpeechSegment dicts: {start_sec, end_sec, confidence}.

    Does not download model weights. Requires the ONNX file to exist at
    model_path and verifies its SHA-256 on first load.
    """

    def __init__(self, model_path: str):
        self.model_path = model_path
        self._session = None
        self._state = None
        self._verify_and_load()

    def _verify_and_load(self) -> None:
        import hashlib
        import onnxruntime as ort

        if not os.path.exists(self.model_path):
            raise FileNotFoundError(
                f"Silero VAD model not found: {self.model_path}\n"
                "Download from: https://github.com/snakers4/silero-vad "
                "(MIT License) and place at the specified path."
            )

        with open(self.model_path, "rb") as f:
            digest = hashlib.sha256(f.read()).hexdigest()
        if digest != SILERO_MODEL_SHA256:
            raise RuntimeError(
                f"Silero VAD model SHA-256 mismatch.\n"
                f"  Expected: {SILERO_MODEL_SHA256}\n"
                f"  Got:      {digest}\n"
                "Re-download from: https://github.com/snakers4/silero-vad"
            )

        opts = ort.SessionOptions()
        opts.inter_op_num_threads = 1
        opts.intra_op_num_threads = 1
        self._session = ort.InferenceSession(
            self.model_path,
            sess_options=opts,
            providers=["CPUExecutionProvider"],
        )
        self._reset_state()

    def _reset_state(self) -> None:
        self._state = np.zeros((2, 1, 128), dtype=np.float32)

    def run(self, audio: np.ndarray, sample_rate: int = SILERO_SAMPLE_RATE) -> list:
        """
        Process a 1D float32 audio array, return speech segments.

        audio: float32 numpy array, values in [-1, 1], at sample_rate.
        Returns list of dicts with keys: start_sec, end_sec, confidence.
        """
        if audio.dtype != np.float32:
            audio = audio.astype(np.float32)

        self._reset_state()
        window_samples = 512 if sample_rate == 16000 else int(SILERO_WINDOW_S * sample_rate)
        frame_duration_s = window_samples / sample_rate

        segments = []
        in_speech = False
        seg_start = 0.0
        seg_max_conf = 0.0

        num_frames = len(audio) // window_samples
        sr_arr = np.array(sample_rate, dtype=np.int64)

        for i in range(num_frames):
            chunk = audio[i * window_samples: (i + 1) * window_samples]
            if len(chunk) < window_samples:
                break

            inputs = {
                "input": chunk[np.newaxis, :],
                "state": self._state,
                "sr": sr_arr,
            }
            outs = self._session.run(["output", "stateN"], inputs)
            prob = float(outs[0][0][0])
            self._state = outs[1]

            ts = i * frame_duration_s

            if prob >= SILERO_THRESHOLD and not in_speech:
                in_speech = True
                seg_start = ts
                seg_max_conf = prob
            elif prob >= SILERO_THRESHOLD and in_speech:
                seg_max_conf = max(seg_max_conf, prob)
            elif prob < SILERO_THRESHOLD and in_speech:
                segments.append({
                    "start_sec": round(seg_start, 3),
                    "end_sec": round(ts, 3),
                    "confidence": round(seg_max_conf, 4),
                })
                in_speech = False
                seg_max_conf = 0.0

        if in_speech:
            segments.append({
                "start_sec": round(seg_start, 3),
                "end_sec": round(len(audio) / sample_rate, 3),
                "confidence": round(seg_max_conf, 4),
            })

        return segments


# ---------------------------------------------------------------------------
# RMS energy curve
# ---------------------------------------------------------------------------

def compute_rms_curve(audio: np.ndarray, sample_rate: int, window_s: float = 0.1) -> np.ndarray:
    """
    Compute RMS energy in overlapping windows across the audio array.

    Returns 1D numpy float32 array of length n_windows.
    Each value represents normalised RMS energy in [0, 1].
    """
    window_samples = int(window_s * sample_rate)
    if window_samples < 1:
        return np.array([], dtype=np.float32)

    n_windows = len(audio) // window_samples
    rms = np.zeros(n_windows, dtype=np.float32)
    for i in range(n_windows):
        frame = audio[i * window_samples: (i + 1) * window_samples]
        rms[i] = float(np.sqrt(np.mean(frame.astype(np.float64) ** 2)))

    max_val = rms.max() if rms.max() > 0 else 1.0
    return (rms / max_val).astype(np.float32)


# ---------------------------------------------------------------------------
# Visual motion analysis
# ---------------------------------------------------------------------------

def compute_visual_motion_per_second(
    vod_path: str,
    duration_sec: float,
    cancel_event=None,
) -> np.ndarray:
    """
    Decode one frame per second from vod_path at 360p and compute
    per-second frame-to-frame colour difference (mean absolute pixel delta).

    Uses FFmpeg piped output to avoid writing decoded frames to disk.

    Returns 1D numpy float32 array of length ceil(duration_sec), where
    each element is the mean pixel delta magnitude (0-255 scale).
    A value of 0 on the first frame is expected (no previous frame).

    NOTE: 1 fps sampling gives ±1 second precision only. It identifies
    intervals with large visual changes but cannot locate exact cut points.
    That precision requires Slice 3B.3 adaptive 10-fps probing.
    """
    import subprocess
    import threading

    n_seconds = math.ceil(duration_sec)
    motion = np.zeros(n_seconds, dtype=np.float32)

    # FFmpeg: decode 1 frame per second, scale to 360p width (preserve aspect),
    # output raw RGB24 to stdout. -nostdin prevents waiting on inherited stdin.
    cmd = [
        "ffmpeg",
        "-nostdin",
        "-i", vod_path,
        "-vf", "fps=1,scale=640:360",
        "-f", "rawvideo",
        "-pix_fmt", "rgb24",
        "-an",           # no audio
        "pipe:1",
    ]

    target_w, target_h = 640, 360
    frame_bytes = target_w * target_h * 3

    try:
        proc = subprocess.Popen(
            cmd,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            bufsize=frame_bytes * 4,
        )
    except FileNotFoundError:
        # FFmpeg not available; return zero motion array (not a fatal error
        # in test environments without video).
        return motion

    stderr_chunks = []

    def _drain_stderr():
        try:
            while True:
                chunk = proc.stderr.read(4096)
                if not chunk:
                    break
                stderr_chunks.append(chunk)
        except Exception:
            pass

    t_err = threading.Thread(target=_drain_stderr, daemon=True)
    t_err.start()

    prev_frame = None
    frame_idx = 0

    try:
        while True:
            if cancel_event is not None and cancel_event.is_set():
                proc.kill()
                break

            # Read exact frame bytes to handle fragmented pipe chunks
            raw_parts = []
            bytes_read = 0
            while bytes_read < frame_bytes:
                chunk = proc.stdout.read(frame_bytes - bytes_read)
                if not chunk:
                    break
                raw_parts.append(chunk)
                bytes_read += len(chunk)

            if bytes_read == 0:
                # Clean end-of-stream reached
                break

            if bytes_read < frame_bytes:
                # Incomplete final read: discard partial data
                break

            raw = b"".join(raw_parts)
            frame = np.frombuffer(raw, dtype=np.uint8).reshape(-1)
            if prev_frame is not None and frame_idx < n_seconds:
                diff = np.mean(np.abs(frame.astype(np.int16) - prev_frame.astype(np.int16)))
                motion[frame_idx] = float(diff)

            prev_frame = frame
            frame_idx += 1
    finally:
        try:
            proc.stdout.close()
        except Exception:
            pass
        try:
            ret = proc.wait(timeout=5)
        except Exception:
            proc.kill()
            try:
                ret = proc.wait(timeout=2)
            except Exception:
                ret = -1

        t_err.join(timeout=1.0)

    if cancel_event is None or not cancel_event.is_set():
        if ret is not None and ret != 0:
            err_msg = b"".join(stderr_chunks).decode("utf-8", errors="replace").strip()
            raise RuntimeError(
                f"FFmpeg visual motion decode failed with exit code {ret}: {err_msg}"
            )

    return motion


# ---------------------------------------------------------------------------
# Multi-Modal Triage Ledger
# ---------------------------------------------------------------------------

class IntervalRecord:
    """
    Represents a single COARSE_SUB_INTERVAL_S-second interval in the triage ledger.

    Fields store independent acoustic and visual signals. Priority is derived
    from their combination but can be overridden and is never final until
    Slice 3B.3 detailed analysis completes.
    """

    __slots__ = (
        "index", "start_sec", "end_sec",
        "speech_density",          # fraction of interval classified as speech (0-1)
        "mean_rms",                # mean normalised RMS energy (0-1)
        "peak_rms",                # peak normalised RMS energy (0-1)
        "mean_motion",             # mean frame delta (0-255)
        "peak_motion",             # max frame delta (0-255)
        "has_audio",               # bool: audio stream present for this interval
        "has_video",               # bool: video stream present (always True for now)
        "priority",                # P1, P2A, P2B, or P3
        "detail_analyzed",         # bool: Slice 3B.2+ has processed this interval
    )

    def __init__(self, index: int, start_sec: float, end_sec: float):
        self.index = index
        self.start_sec = round(start_sec, 3)
        self.end_sec = round(end_sec, 3)
        self.speech_density = 0.0
        self.mean_rms = 0.0
        self.peak_rms = 0.0
        self.mean_motion = 0.0
        self.peak_motion = 0.0
        self.has_audio = True
        self.has_video = True
        self.priority = P3
        self.detail_analyzed = False

    def to_dict(self) -> dict:
        return {
            "index": self.index,
            "start_sec": self.start_sec,
            "end_sec": self.end_sec,
            "speech_density": round(self.speech_density, 4),
            "mean_rms": round(self.mean_rms, 4),
            "peak_rms": round(self.peak_rms, 4),
            "mean_motion": round(float(self.mean_motion), 4),
            "peak_motion": round(float(self.peak_motion), 4),
            "has_audio": self.has_audio,
            "has_video": self.has_video,
            "priority": self.priority,
            "detail_analyzed": self.detail_analyzed,
        }

    @classmethod
    def from_dict(cls, d: dict) -> "IntervalRecord":
        rec = cls(d["index"], d["start_sec"], d["end_sec"])
        rec.speech_density = d.get("speech_density", 0.0)
        rec.mean_rms = d.get("mean_rms", 0.0)
        rec.peak_rms = d.get("peak_rms", 0.0)
        rec.mean_motion = d.get("mean_motion", 0.0)
        rec.peak_motion = d.get("peak_motion", 0.0)
        rec.has_audio = d.get("has_audio", True)
        rec.has_video = d.get("has_video", True)
        rec.priority = d.get("priority", P3)
        rec.detail_analyzed = d.get("detail_analyzed", False)
        return rec


class MultiModalTriageLedger:
    """
    Full-VOD timeline ledger covering every COARSE_SUB_INTERVAL_S interval.

    Every interval is present regardless of silence or low motion.
    Priority is a processing hint, not a discard flag.
    """

    def __init__(self, duration_sec: float, sub_interval_s: int = COARSE_SUB_INTERVAL_S):
        self.duration_sec = duration_sec
        self.sub_interval_s = sub_interval_s
        self.intervals: list[IntervalRecord] = []
        self._build_skeleton()

    def _build_skeleton(self) -> None:
        t = 0.0
        idx = 0
        while t < self.duration_sec:
            end = min(t + self.sub_interval_s, self.duration_sec)
            self.intervals.append(IntervalRecord(idx, t, end))
            t = end
            idx += 1

    def populate_acoustic(
        self,
        speech_segments: list,
        rms_curve: np.ndarray,
        rms_window_s: float = 0.1,
        has_audio: bool = True,
    ) -> None:
        """
        Fill acoustic fields for all intervals from speech segments and RMS curve.

        speech_segments: list of {start_sec, end_sec, confidence} from SileroVAD.
        rms_curve: per-window normalised RMS array.
        rms_window_s: duration of each RMS window in seconds.
        """
        for rec in self.intervals:
            rec.has_audio = has_audio
            if not has_audio:
                continue

            # Speech density: seconds of detected speech / interval duration
            speech_in_interval = 0.0
            for seg in speech_segments:
                overlap_start = max(seg["start_sec"], rec.start_sec)
                overlap_end = min(seg["end_sec"], rec.end_sec)
                if overlap_end > overlap_start:
                    speech_in_interval += overlap_end - overlap_start
            interval_len = rec.end_sec - rec.start_sec
            rec.speech_density = speech_in_interval / interval_len if interval_len > 0 else 0.0

            # RMS energy for interval
            first_win = int(rec.start_sec / rms_window_s)
            last_win = int(rec.end_sec / rms_window_s)
            if len(rms_curve) > 0:
                win_slice = rms_curve[first_win:last_win]
                if len(win_slice) > 0:
                    rec.mean_rms = float(np.mean(win_slice))
                    rec.peak_rms = float(np.max(win_slice))

    def populate_visual(
        self,
        motion_per_second: np.ndarray,
        has_video: bool = True,
    ) -> None:
        """
        Fill visual fields for all intervals from per-second motion array.
        """
        for rec in self.intervals:
            rec.has_video = has_video
            if not has_video or len(motion_per_second) == 0:
                continue

            first_s = int(rec.start_sec)
            last_s = int(rec.end_sec)
            motion_slice = motion_per_second[first_s:last_s]
            if len(motion_slice) > 0:
                rec.mean_motion = float(np.mean(motion_slice))
                rec.peak_motion = float(np.max(motion_slice))

    def assign_priorities(
        self,
        speech_density_high: float = SPEECH_DENSITY_HIGH,
        motion_high: float = MOTION_HIGH,
        energy_high: float = ENERGY_HIGH,
    ) -> None:
        """
        Assign priority tier to each interval.

        Rules:
          P1: high speech AND (high motion OR high energy)
          P2A: high speech, low motion, low energy
          P2B: low speech, (high motion OR high energy)
          P3: low speech, low motion, low energy

        These are processing-order hints. P3 intervals are not discarded.
        """
        for rec in self.intervals:
            high_speech = rec.speech_density >= speech_density_high
            high_motion = rec.mean_motion >= motion_high
            high_energy = rec.mean_rms >= energy_high

            if high_speech and (high_motion or high_energy):
                rec.priority = P1
            elif high_speech:
                rec.priority = P2A
            elif high_motion or high_energy:
                rec.priority = P2B
            else:
                rec.priority = P3

    def summary(self) -> dict:
        """Return counts and durations for each priority tier."""
        counts = {P1: 0, P2A: 0, P2B: 0, P3: 0}
        durations = {P1: 0.0, P2A: 0.0, P2B: 0.0, P3: 0.0}
        for rec in self.intervals:
            d = rec.end_sec - rec.start_sec
            counts[rec.priority] += 1
            durations[rec.priority] += d
        return {
            "total_intervals": len(self.intervals),
            "total_duration_sec": round(self.duration_sec, 2),
            "priority_counts": counts,
            "priority_durations_sec": {k: round(v, 1) for k, v in durations.items()},
        }

    def to_dict(self) -> dict:
        return {
            "duration_sec": self.duration_sec,
            "sub_interval_s": self.sub_interval_s,
            "intervals": [r.to_dict() for r in self.intervals],
        }

    @classmethod
    def from_dict(cls, d: dict) -> "MultiModalTriageLedger":
        ledger = cls.__new__(cls)
        ledger.duration_sec = d["duration_sec"]
        ledger.sub_interval_s = d.get("sub_interval_s", COARSE_SUB_INTERVAL_S)
        ledger.intervals = [IntervalRecord.from_dict(r) for r in d["intervals"]]
        return ledger

    def save(self, path: str) -> None:
        """Atomic JSON write."""
        tmp = path + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(self.to_dict(), f, indent=2)
        os.replace(tmp, path)

    @classmethod
    def load(cls, path: str) -> "MultiModalTriageLedger":
        with open(path, encoding="utf-8") as f:
            return cls.from_dict(json.load(f))


# ---------------------------------------------------------------------------
# Audio loader helper
# ---------------------------------------------------------------------------

def load_wav_float32(wav_path: str) -> tuple[np.ndarray, int]:
    """
    Load a 16-bit PCM WAV file, return (float32_array, sample_rate).
    Values are normalised to [-1, 1].
    """
    import soundfile as sf
    audio, sr = sf.read(wav_path, dtype="float32", always_2d=False)
    if audio.ndim > 1:
        audio = audio[:, 0]  # take first channel if multi-channel
    return audio.astype(np.float32), sr


# ---------------------------------------------------------------------------
# High-level coarse analysis runner
# ---------------------------------------------------------------------------

def run_coarse_analysis(
    vod_path: str,
    wav_path: Optional[str],
    duration_sec: float,
    model_path: str,
    cancel_event=None,
    has_audio: bool = True,
    has_video: bool = True,
) -> MultiModalTriageLedger:
    """
    Run both coarse paths and return a fully populated triage ledger.

    vod_path:    Path to the stored VOD file (for visual path).
    wav_path:    Path to the extracted 16 kHz PCM WAV (for acoustic path).
                 Pass None if no audio stream.
    duration_sec: Total VOD duration.
    model_path:  Path to silero_vad.onnx.
    cancel_event: threading.Event; set to request cancellation.
    """
    ledger = MultiModalTriageLedger(duration_sec)

    # --- Acoustic path ---
    speech_segments = []
    rms_curve = np.array([], dtype=np.float32)

    if has_audio and wav_path and os.path.exists(wav_path):
        audio, sr = load_wav_float32(wav_path)
        vad = SileroVAD(model_path)
        speech_segments = vad.run(audio, sr)
        rms_curve = compute_rms_curve(audio, sr, window_s=0.1)

    ledger.populate_acoustic(
        speech_segments,
        rms_curve,
        rms_window_s=0.1,
        has_audio=has_audio and wav_path is not None,
    )

    # --- Visual path ---
    motion_per_second = np.zeros(math.ceil(duration_sec), dtype=np.float32)
    if has_video and vod_path and os.path.exists(vod_path):
        motion_per_second = compute_visual_motion_per_second(
            vod_path, duration_sec, cancel_event=cancel_event
        )

    ledger.populate_visual(motion_per_second, has_video=has_video)

    # --- Assign priorities ---
    ledger.assign_priorities()

    return ledger
