"""
Visual Frame Sampler (Slice 3B.3 - Visual Scene Probing).

Efficient, low-resolution frame sampling via FFmpeg subprocess with
deadlock protection, bounded memory, and scene transition (cut) detection.
"""

import math
import os
import subprocess
import threading
from typing import Callable, Generator, Optional, Tuple

import numpy as np

from scripts.runtime_safety import configure_logging, terminate_process_tree

logger = configure_logging("side.visual_sampler")

# Cut detection threshold on 0-255 mean pixel difference scale
CUT_DELTA_THRESHOLD = 38.0
# Static frame threshold: frames with delta < 1.8 are near-identical
STATIC_FRAME_DELTA_THRESHOLD = 1.8


class VisualSampler:
    """
    Samples timestamped video frames at bounded resolution and rate.
    """

    def __init__(
        self,
        target_width: int = 640,
        target_height: int = 360,
        fps: float = 1.0,
    ):
        self.target_width = target_width
        self.target_height = target_height
        self.fps = fps
        self.frame_bytes = target_width * target_height * 3

    def sample_frames(
        self,
        vod_path: str,
        start_sec: float = 0.0,
        duration_sec: Optional[float] = None,
        cancel_check: Optional[Callable[[], bool]] = None,
    ) -> Generator[Tuple[float, int, np.ndarray, bool, float, bool], None, None]:
        """
        Stream sampled frames as (timestamp_sec, frame_index, rgb_array, is_cut, motion_delta, is_static).
        
        Yields:
            timestamp_sec: Exact timeline timestamp in seconds.
            frame_index: Sequential frame counter from 0.
            rgb_array: uint8 array of shape (height, width, 3).
            is_cut: True if a hard scene transition / camera cut is detected.
            motion_delta: Frame-to-frame pixel difference magnitude (0-255).
            is_static: True if the frame is near-identical to the previous frame.
        """
        if not os.path.isfile(vod_path):
            raise FileNotFoundError(f"VOD file not found: {vod_path}")

        cmd = ["ffmpeg", "-nostdin", "-y"]
        if start_sec > 0.0:
            cmd.extend(["-ss", f"{start_sec:.3f}"])
        cmd.extend(["-i", vod_path])
        if duration_sec is not None and duration_sec > 0.0:
            cmd.extend(["-t", f"{duration_sec:.3f}"])
        cmd.extend([
            "-vf", f"fps={self.fps},scale={self.target_width}:{self.target_height}",
            "-f", "rawvideo",
            "-pix_fmt", "rgb24",
            "-an",
            "pipe:1",
        ])

        try:
            proc = subprocess.Popen(
                cmd,
                stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                bufsize=self.frame_bytes * 4,
            )
        except FileNotFoundError:
            raise RuntimeError("FFmpeg executable not found on system PATH")

        stderr_chunks = []

        def _drain_stderr():
            try:
                while True:
                    chunk = proc.stderr.read(4096)
                    if not chunk:
                        break
                    stderr_chunks.append(chunk)
            except OSError as exc:
                logger.debug("FFmpeg sampler stderr drain ended: %s", exc)

        t_err = threading.Thread(target=_drain_stderr, daemon=True)
        t_err.start()

        prev_frame = None
        frame_idx = 0
        step_sec = 1.0 / self.fps

        try:
            while True:
                if cancel_check and cancel_check():
                    proc.kill()
                    break

                raw_parts = []
                bytes_read = 0
                while bytes_read < self.frame_bytes:
                    chunk = proc.stdout.read(self.frame_bytes - bytes_read)
                    if not chunk:
                        break
                    raw_parts.append(chunk)
                    bytes_read += len(chunk)

                if bytes_read == 0:
                    break

                if bytes_read < self.frame_bytes:
                    # Incomplete frame at end-of-stream: discard
                    break

                raw = b"".join(raw_parts)
                frame = np.frombuffer(raw, dtype=np.uint8).reshape(
                    (self.target_height, self.target_width, 3)
                )

                timestamp_sec = round(start_sec + (frame_idx * step_sec), 3)

                motion_delta = 0.0
                is_cut = False
                is_static = False

                if prev_frame is not None:
                    # Calculate mean absolute delta on grayscale
                    prev_gray = np.mean(prev_frame, axis=2).astype(np.int16)
                    curr_gray = np.mean(frame, axis=2).astype(np.int16)
                    motion_delta = float(np.mean(np.abs(curr_gray - prev_gray)))

                    if motion_delta >= CUT_DELTA_THRESHOLD:
                        is_cut = True
                    elif motion_delta <= STATIC_FRAME_DELTA_THRESHOLD:
                        is_static = True

                yield (timestamp_sec, frame_idx, frame, is_cut, motion_delta, is_static)

                prev_frame = frame
                frame_idx += 1

        finally:
            try:
                if proc.stdout:
                    proc.stdout.close()
            except OSError as exc:
                logger.debug("Error closing sampler stdout pipe: %s", exc)
            try:
                ret = proc.wait(timeout=5)
            except (OSError, subprocess.TimeoutExpired):
                terminate_process_tree(proc, logger=logger)
                ret = proc.returncode if proc.returncode is not None else -1
            t_err.join(timeout=1.0)

        if cancel_check and cancel_check():
            return

        if ret is not None and ret != 0:
            err_text = b"".join(stderr_chunks).decode("utf-8", errors="replace").strip()
            if frame_idx == 0:
                raise RuntimeError(f"FFmpeg frame sampling failed (code {ret}): {err_text}")
