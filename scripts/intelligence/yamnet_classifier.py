"""
YAMNet acoustic event classification adapter.

Consumes 16 kHz mono PCM audio and emits structured AcousticEvent records.
Enforces model provenance verification before artifact loading.
"""

import os
from typing import Callable, List, Optional, Tuple

import numpy as np

from scripts.intelligence.audio_models import AcousticEvent
from scripts.intelligence.data_models import (
    ArtifactVerificationError,
    ModelProvenance,
    is_placeholder_sha256,
)
from scripts.intelligence.yamnet_classes import YAMNetClassMap

# YAMNet input audio specifications (15600 samples = 0.975s for official Google TFLite)
YAMNet_SAMPLE_RATE = 16000
YAMNet_WINDOW_SAMPLES = 15600
YAMNet_WINDOW_S = YAMNet_WINDOW_SAMPLES / YAMNet_SAMPLE_RATE  # 0.975s
YAMNet_HOP_SAMPLES = 7800
YAMNet_HOP_S = YAMNet_HOP_SAMPLES / YAMNet_SAMPLE_RATE        # 0.4875s (50% overlap)

# Official Google MediaPipe YAMNet TFLite artifact provenance
OFFICIAL_YAMNET_TFLITE_URL = (
    "https://storage.googleapis.com/mediapipe-models/audio_classifier/yamnet/float32/1/yamnet.tflite"
)
OFFICIAL_YAMNET_TFLITE_SHA256 = (
    "4d8b4a53282dc83ef04e3e7dbc4fbc98082e34e44ed798e16c3a0cdd4c584faf"
)

# Empirical candidate score thresholds
DEFAULT_THRESHOLDS = {
    "combat": 0.35,
    "emergency": 0.40,
    "vehicle": 0.35,
    "social": 0.35,
}


class YAMNetClassifier:
    """
    Acoustic classification adapter for Google AudioSet YAMNet.

    Validates model artifact integrity prior to loading. Supports pluggable
    prediction backends (TensorFlow SavedModel, Keras, TFLite, or mock).
    """

    def __init__(
        self,
        provenance: Optional[ModelProvenance] = None,
        class_map: Optional[YAMNetClassMap] = None,
        predict_fn: Optional[Callable[[np.ndarray], np.ndarray]] = None,
        thresholds: Optional[dict] = None,
    ):
        self.provenance = provenance
        self.class_map = class_map or YAMNetClassMap()
        self.predict_fn = predict_fn
        self.thresholds = dict(DEFAULT_THRESHOLDS)
        if thresholds:
            self.thresholds.update(thresholds)

        # Model instance handle
        self._model = None

        # If a live model provenance is supplied without a custom predict_fn, verify and load
        if self.provenance is not None and self.predict_fn is None:
            self._verify_and_load()

    def _verify_and_load(self) -> None:
        """Verify artifact integrity and load model weights."""
        if not self.provenance:
            return

        if is_placeholder_sha256(self.provenance.sha256_expected):
            raise ArtifactVerificationError(
                f"Refusing to load YAMNet: expected SHA-256 is placeholder "
                f"({self.provenance.sha256_expected!r})."
            )

        if not os.path.isfile(self.provenance.artifact_path):
            raise FileNotFoundError(
                f"YAMNet artifact not found: {self.provenance.artifact_path}"
            )

        # Verify cryptographic hash (fail-closed)
        self.provenance.verify()

        # Load weights using the appropriate backend
        self._load_backend()

    def _load_backend(self) -> None:
        """Initialize the TensorFlow or TFLite backend."""
        path = self.provenance.artifact_path
        if path.endswith(".tflite"):
            try:
                import tensorflow as tf
                interpreter = tf.lite.Interpreter(model_path=path)
                interpreter.allocate_tensors()
                input_details = interpreter.get_input_details()
                output_details = interpreter.get_output_details()

                def _tflite_predict(waveform: np.ndarray) -> np.ndarray:
                    if waveform.ndim > 1:
                        waveform = waveform.flatten()
                    if len(waveform) < YAMNet_WINDOW_SAMPLES:
                        padded = np.zeros(YAMNet_WINDOW_SAMPLES, dtype=np.float32)
                        padded[:len(waveform)] = waveform
                        waveform = padded
                    elif len(waveform) > YAMNet_WINDOW_SAMPLES:
                        waveform = waveform[:YAMNet_WINDOW_SAMPLES]
                    waveform = np.ascontiguousarray(waveform, dtype=np.float32)
                    interpreter.set_tensor(input_details[0]["index"], waveform)
                    interpreter.invoke()
                    return interpreter.get_tensor(output_details[0]["index"])

                self.predict_fn = _tflite_predict
            except ImportError:
                raise RuntimeError("TensorFlow is required to execute .tflite YAMNet model")
        else:
            # Fallback to TensorFlow Keras or SavedModel
            try:
                import tensorflow as tf
                self._model = tf.saved_model.load(path)
                self.predict_fn = lambda w: self._model(w)[0].numpy()
            except Exception as exc:
                raise RuntimeError(f"Failed to load YAMNet model: {exc}") from exc

    def classify_frames(
        self, audio: np.ndarray, start_offset_sec: float = 0.0
    ) -> List[Tuple[float, float, np.ndarray]]:
        """Slice audio into 0.96s windows (0.48s hop) and emit frame scores.

        Returns list of (frame_start_sec, frame_end_sec, scores_vector).
        """
        if self.predict_fn is None:
            raise RuntimeError("YAMNetClassifier has no predict_fn or verified model loaded.")

        if audio.ndim > 1:
            audio = audio.flatten()

        total_samples = len(audio)
        if total_samples < YAMNet_WINDOW_SAMPLES:
            # Zero-pad short interval to reach minimum window size
            padded = np.zeros(YAMNet_WINDOW_SAMPLES, dtype=np.float32)
            padded[:total_samples] = audio
            scores = self.predict_fn(padded)
            # Normalize shape if model returns (1, num_classes) or (num_classes,)
            if scores.ndim > 1:
                scores = scores[0]
            return [(start_offset_sec, start_offset_sec + YAMNet_WINDOW_S, scores)]

        frames: List[Tuple[float, float, np.ndarray]] = []
        hop = YAMNet_HOP_SAMPLES
        win = YAMNet_WINDOW_SAMPLES

        pos = 0
        while pos + win <= total_samples:
            window_audio = audio[pos : pos + win].astype(np.float32)
            f_start = start_offset_sec + (pos / YAMNet_SAMPLE_RATE)
            f_end = f_start + YAMNet_WINDOW_S

            scores = self.predict_fn(window_audio)
            if scores.ndim > 1:
                scores = scores[0]

            frames.append((f_start, f_end, scores))
            pos += hop

        # Handle final partial window if remaining audio >= 0.24s (quarter window)
        if pos < total_samples and (total_samples - pos) >= int(0.24 * YAMNet_SAMPLE_RATE):
            remaining = audio[pos:].astype(np.float32)
            padded = np.zeros(win, dtype=np.float32)
            padded[: len(remaining)] = remaining
            f_start = start_offset_sec + (pos / YAMNet_SAMPLE_RATE)
            f_end = start_offset_sec + (total_samples / YAMNet_SAMPLE_RATE)

            scores = self.predict_fn(padded)
            if scores.ndim > 1:
                scores = scores[0]
            frames.append((f_start, f_end, scores))

        return frames

    def classify_audio(
        self, audio: np.ndarray, start_offset_sec: float = 0.0
    ) -> List[AcousticEvent]:
        """Classify audio and return temporally aggregated acoustic events."""
        frames = self.classify_frames(audio, start_offset_sec=start_offset_sec)
        if not frames:
            return []

        combat_indices = self.class_map.get_combat_indices()
        emergency_indices = self.class_map.get_emergency_indices()
        vehicle_indices = self.class_map.get_vehicle_indices()
        social_indices = self.class_map.get_social_indices()
        music_indices = self.class_map.get_music_indices()

        # Track active candidate observations per class: class_index -> list of (f_start, f_end, score, music_score)
        raw_detections: Dict[int, List[Tuple[float, float, float, float]]] = {}

        for f_start, f_end, scores in frames:
            # Check maximum music score in this frame
            max_music = max((float(scores[i]) for i in music_indices if i < len(scores)), default=0.0)

            # Evaluate candidate target classes
            for idx, score_val in enumerate(scores):
                score = float(score_val)
                thresh = 1.0  # default unreachable
                if idx in combat_indices:
                    thresh = self.thresholds["combat"]
                elif idx in emergency_indices:
                    thresh = self.thresholds["emergency"]
                elif idx in vehicle_indices:
                    thresh = self.thresholds["vehicle"]
                elif idx in social_indices:
                    thresh = self.thresholds["social"]

                if score >= thresh:
                    if idx not in raw_detections:
                        raw_detections[idx] = []
                    raw_detections[idx].append((f_start, f_end, score, max_music))

        # Temporal aggregation: merge consecutive frames within 0.96s gap
        events: List[AcousticEvent] = []
        for class_idx, detections in raw_detections.items():
            cls_info = self.class_map.get_by_index(class_idx)
            if not cls_info:
                continue

            # Group detections into contiguous clusters
            clusters: List[List[Tuple[float, float, float, float]]] = []
            for det in detections:
                if not clusters:
                    clusters.append([det])
                else:
                    last_end = clusters[-1][-1][1]
                    # If this detection starts before or within 0.96s of last end, merge
                    if det[0] <= last_end + 0.96:
                        clusters[-1].append(det)
                    else:
                        clusters.append([det])

            # Convert each cluster to an AcousticEvent
            for cluster in clusters:
                c_start = cluster[0][0]
                c_end = cluster[-1][1]
                scores_list = [d[2] for d in cluster]
                peak_score = max(scores_list)
                mean_score = sum(scores_list) / len(scores_list)
                max_frame_music = max((d[3] for d in cluster), default=0.0)

                # Review required if loud music is present and event peak is near threshold
                review = bool(max_frame_music >= 0.60 and peak_score < 0.50)

                events.append(
                    AcousticEvent(
                        class_index=class_idx,
                        mid=cls_info.mid,
                        display_name=cls_info.display_name,
                        start_sec=round(c_start, 3),
                        end_sec=round(c_end, 3),
                        peak_score=round(peak_score, 4),
                        mean_score=round(mean_score, 4),
                        frame_count=len(cluster),
                        review_required=review,
                    )
                )

        # Sort events chronologically
        events.sort(key=lambda e: (e.start_sec, e.end_sec))
        return events


def create_default_yamnet_classifier(cache_dir: Optional[str] = None) -> YAMNetClassifier:
    """Create YAMNetClassifier loading verified official Google MediaPipe artifact."""
    if cache_dir is None:
        repo_root = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
        cache_dir = os.path.join(repo_root, ".side-cache", "models", "yamnet")

    artifact_path = os.path.join(cache_dir, "yamnet.tflite")
    prov = ModelProvenance(
        name="yamnet_tflite",
        artifact_path=artifact_path,
        sha256_expected=OFFICIAL_YAMNET_TFLITE_SHA256,
        source_url=OFFICIAL_YAMNET_TFLITE_URL,
        license="Apache-2.0",
        runtime="tensorflow-lite",
    )
    return YAMNetClassifier(provenance=prov)

