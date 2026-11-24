"""
Reproducible Audio Analysis Benchmarking Suite (Slice 3B.2).

Measures native process RSS, cold load vs warm inference, and actual throughput
for Faster-Whisper and YAMNet on the local hardware baseline.
"""

import json
import os
import sys
import threading
import time
from typing import Dict, List, Optional

# Allow repository root imports when running as standalone script
_REPO_ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
if _REPO_ROOT not in sys.path:
    sys.path.insert(0, _REPO_ROOT)

import numpy as np
import psutil

# Target sample rate
SAMPLE_RATE = 16000


class MemoryMonitor:
    """Samples native process RSS at high frequency in a background thread."""

    def __init__(self, interval_s: float = 0.05):
        self.interval_s = interval_s
        self.process = psutil.Process()
        self.peak_rss_bytes = 0
        self._stop_event = threading.Event()
        self._thread: Optional[threading.Thread] = None

    def start(self) -> None:
        self.peak_rss_bytes = self.process.memory_info().rss
        self._stop_event.clear()
        self._thread = threading.Thread(target=self._monitor_loop, daemon=True)
        self._thread.start()

    def _monitor_loop(self) -> None:
        while not self._stop_event.is_set():
            try:
                rss = self.process.memory_info().rss
                # Include child processes if any
                for child in self.process.children(recursive=True):
                    try:
                        rss += child.memory_info().rss
                    except (psutil.NoSuchProcess, psutil.AccessDenied):
                        pass
                if rss > self.peak_rss_bytes:
                    self.peak_rss_bytes = rss
            except (psutil.NoSuchProcess, psutil.AccessDenied):
                break
            time.sleep(self.interval_s)

    def stop(self) -> float:
        self._stop_event.set()
        if self._thread:
            self._thread.join(timeout=1.0)
        return self.peak_rss_bytes / (1024 * 1024)  # return in MB


def generate_synthetic_audio(duration_s: float = 10.0) -> np.ndarray:
    """Generate synthetic speech-like multi-tone audio at 16 kHz."""
    t = np.linspace(0, duration_s, int(duration_s * SAMPLE_RATE), endpoint=False)
    # Multi-frequency composite tone simulating vocal formants
    audio = (
        0.4 * np.sin(2 * np.pi * 220 * t)
        + 0.3 * np.sin(2 * np.pi * 440 * t)
        + 0.2 * np.sin(2 * np.pi * 880 * t)
    ).astype(np.float32)
    return audio


def benchmark_whisper(
    model_size: str = "base",
    audio: Optional[np.ndarray] = None,
    warmup_runs: int = 1,
    measured_runs: int = 3,
) -> Dict[str, object]:
    """Benchmark Faster-Whisper cold initialization and warm inference throughput."""
    if audio is None:
        audio = generate_synthetic_audio(10.0)

    audio_duration_s = len(audio) / SAMPLE_RATE
    monitor = MemoryMonitor()

    # 1. Cold Load Measurement
    monitor.start()
    t0 = time.perf_counter()
    from faster_whisper import WhisperModel

    model = WhisperModel(
        model_size, device="cpu", compute_type="int8", cpu_threads=4
    )
    cold_load_s = time.perf_counter() - t0
    cold_peak_mb = monitor.stop()

    # 2. Warmup (fully consume generator)
    for _ in range(warmup_runs):
        segments, _ = model.transcribe(audio, language="id")
        _ = list(segments)

    # 3. Measured Warm Inference Runs
    warm_times: List[float] = []
    monitor.start()

    for _ in range(measured_runs):
        t_start = time.perf_counter()
        segments, _ = model.transcribe(
            audio,
            language="id",
            word_timestamps=True,
            condition_on_previous_text=False,
        )
        # FULLY CONSUME the generator
        _ = list(segments)
        t_elapsed = time.perf_counter() - t_start
        warm_times.append(t_elapsed)

    warm_peak_mb = monitor.stop()
    avg_warm_s = sum(warm_times) / len(warm_times)
    rtf = audio_duration_s / avg_warm_s if avg_warm_s > 0 else 0.0

    return {
        "model": f"faster-whisper-{model_size}-int8",
        "audio_duration_sec": audio_duration_s,
        "cold_load_sec": round(cold_load_s, 3),
        "cold_peak_rss_mb": round(cold_peak_mb, 2),
        "warm_inference_sec_avg": round(avg_warm_s, 3),
        "warm_peak_rss_mb": round(warm_peak_mb, 2),
        "real_time_factor": round(rtf, 2),
        "measured_runs": measured_runs,
    }


def benchmark_yamnet_real(
    audio: Optional[np.ndarray] = None,
    measured_runs: int = 3,
) -> Dict[str, object]:
    """Benchmark official Google YAMNet TFLite real inference throughput."""
    if audio is None:
        audio = generate_synthetic_audio(60.0)  # 60s

    audio_duration_s = len(audio) / SAMPLE_RATE
    from scripts.intelligence.yamnet_classifier import create_default_yamnet_classifier

    monitor = MemoryMonitor()
    monitor.start()
    t0 = time.perf_counter()
    classifier = create_default_yamnet_classifier()
    cold_load_s = time.perf_counter() - t0
    cold_peak_mb = monitor.stop()

    # Warmup
    _ = classifier.classify_audio(audio[: int(3.0 * SAMPLE_RATE)])

    # Measured runs
    run_times = []
    monitor.start()
    for _ in range(measured_runs):
        t_start = time.perf_counter()
        events = classifier.classify_audio(audio)
        run_times.append(time.perf_counter() - t_start)
    warm_peak_mb = monitor.stop()

    avg_s = sum(run_times) / len(run_times)
    rtf = audio_duration_s / avg_s if avg_s > 0 else 0.0

    return {
        "component": "yamnet_tflite_real_inference",
        "audio_duration_sec": audio_duration_s,
        "cold_load_sec": round(cold_load_s, 3),
        "cold_peak_rss_mb": round(cold_peak_mb, 2),
        "warm_inference_sec_avg": round(avg_s, 4),
        "warm_peak_rss_mb": round(warm_peak_mb, 2),
        "real_time_factor": round(rtf, 2),
        "events_detected": len(events),
        "measured_runs": measured_runs,
    }


if __name__ == "__main__":
    results = {}
    print("Benchmarking real YAMNet TFLite inference...")
    results["yamnet"] = benchmark_yamnet_real()
    print(f"YAMNet RTF: {results['yamnet']['real_time_factor']}x (Cold: {results['yamnet']['cold_load_sec']}s, RSS: {results['yamnet']['warm_peak_rss_mb']} MB)")

    print("\nBenchmarking Faster-Whisper base INT8 inference...")
    # Benchmark on 10s audio
    results["whisper"] = benchmark_whisper(model_size="base")
    print(f"Whisper RTF: {results['whisper']['real_time_factor']}x (Cold: {results['whisper']['cold_load_sec']}s, RSS: {results['whisper']['warm_peak_rss_mb']} MB)")

    print("\nBenchmark Summary:")
    print(json.dumps(results, indent=2))
