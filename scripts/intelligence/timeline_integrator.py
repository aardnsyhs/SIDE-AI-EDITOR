"""
Temporal Timeline Integrator (Phase 4 Slice 4A - Unified Multi-Modal Scorer).

Normalizes and cross-references multimodal evidence from coarse triage,
detailed audio analysis, and visual scene probing onto a unified, continuous
temporal timeline without boundary loss or double-counting.
"""

from dataclasses import dataclass, field
import math
from typing import Dict, List, Optional, Tuple, Any


@dataclass
class UnifiedTimelineEvent:
    """A discrete multimodal signal or event placed on the continuous timeline."""
    event_type: str  # SPEECH, ACOUSTIC, VISUAL_SCENE, MOTION_BURST, STROBE
    start_sec: float
    end_sec: float
    confidence: float
    label: str
    details: Dict[str, Any] = field(default_factory=dict)
    source_modality: str = "UNKNOWN"

    @property
    def duration_sec(self) -> float:
        return max(0.0, self.end_sec - self.start_sec)


@dataclass
class IntegratedTimeline:
    """Normalized, continuous multimodal timeline representation for an entire VOD."""
    vod_id: str
    duration_sec: float
    events: List[UnifiedTimelineEvent] = field(default_factory=list)
    speech_segments: List[dict] = field(default_factory=list)
    acoustic_events: List[dict] = field(default_factory=list)
    visual_scene_intervals: List[dict] = field(default_factory=list)
    hud_ocr_events: List[dict] = field(default_factory=list)
    coarse_intervals: List[dict] = field(default_factory=list)
    missing_modalities: List[str] = field(default_factory=list)
    validation_warnings: List[str] = field(default_factory=list)

    def get_events_in_range(self, start_sec: float, end_sec: float) -> List[UnifiedTimelineEvent]:
        """Returns all events overlapping the [start_sec, end_sec] window."""
        return [
            ev for ev in self.events
            if max(start_sec, ev.start_sec) < min(end_sec, ev.end_sec)
        ]

    def get_speech_in_range(self, start_sec: float, end_sec: float) -> List[dict]:
        """Returns speech segments overlapping the window."""
        return [
            s for s in self.speech_segments
            if max(start_sec, s.get("start_sec", 0.0)) < min(end_sec, s.get("end_sec", 0.0))
        ]

    def get_acoustics_in_range(self, start_sec: float, end_sec: float) -> List[dict]:
        """Returns acoustic events overlapping the window."""
        return [
            a for a in self.acoustic_events
            if max(start_sec, a.get("start_sec", 0.0)) < min(end_sec, a.get("end_sec", 0.0))
        ]

    def get_hud_ocr_in_range(self, start_sec: float, end_sec: float) -> List[dict]:
        """Returns HUD OCR events intersecting the [start_sec, end_sec] window."""
        results = []
        for h in self.hud_ocr_events:
            hs = float(h.get("timestamp_sec", 0.0))
            he = max(hs + 0.01, float(h.get("end_sec", hs + 0.5)))
            if max(start_sec, hs) < min(end_sec, he):
                results.append(h)
        return results


class TimelineIntegrator:
    """
    Consumes raw evidence artifacts and produces an IntegratedTimeline.
    """

    def __init__(self, tolerance_seconds: float = 1.0):
        self.tolerance_seconds = tolerance_seconds

    def integrate(
        self,
        duration_sec: float,
        triage_ledger: Optional[dict] = None,
        detailed_evidence: Optional[dict] = None,
        visual_evidence: Optional[dict] = None,
        expected_vod_id: Optional[str] = None,
    ) -> IntegratedTimeline:
        """
        Builds a normalized, deduplicated integrated timeline.
        """
        warnings: List[str] = []
        missing_modalities: List[str] = []

        if duration_sec <= 0.0:
            warnings.append(f"Invalid non-positive VOD duration: {duration_sec}")
            duration_sec = 1.0

        # Determine authoritative VOD ID
        vod_id = expected_vod_id or ""
        for name, art in [("triage", triage_ledger), ("detailed", detailed_evidence), ("visual", visual_evidence)]:
            if art:
                art_vod = art.get("vod_id")
                if art_vod:
                    if vod_id and vod_id != art_vod:
                        warnings.append(f"VOD ID mismatch: expected '{vod_id}', but {name} reports '{art_vod}'")
                    elif not vod_id:
                        vod_id = art_vod

        # 1. Ingest Speech Segments (cross-boundary deduplication)
        speech_segments: List[dict] = []
        if detailed_evidence and detailed_evidence.get("intervals"):
            raw_segments = []
            for iv in detailed_evidence.get("intervals", []):
                for seg in iv.get("speech_segments", []):
                    raw_segments.append(seg)
            speech_segments = self._deduplicate_speech_segments(raw_segments, duration_sec, warnings)
        else:
            missing_modalities.append("DETAILED_SPEECH")

        # 2. Ingest Acoustic Events (merge consecutive occurrences across 10s intervals)
        acoustic_events: List[dict] = []
        if detailed_evidence and detailed_evidence.get("intervals"):
            raw_acoustics = []
            for iv in detailed_evidence.get("intervals", []):
                for ev in iv.get("acoustic_events", []):
                    raw_acoustics.append(ev)
            acoustic_events = self._merge_acoustic_events(raw_acoustics, duration_sec, warnings)
        else:
            missing_modalities.append("ACOUSTIC_EVENTS")

        # 3. Ingest Visual Scene Intervals
        visual_intervals: List[dict] = []
        if visual_evidence and visual_evidence.get("scene_intervals"):
            for s_iv in visual_evidence.get("scene_intervals", []):
                s_start = max(0.0, float(s_iv.get("start_sec", 0.0)))
                s_end = min(duration_sec, float(s_iv.get("end_sec", s_start + 1.0)))
                if s_end > s_start:
                    visual_intervals.append({
                        **s_iv,
                        "start_sec": s_start,
                        "end_sec": s_end,
                    })
        else:
            missing_modalities.append("VISUAL_SCENES")

        # 3B. Ingest HUD OCR Events (supporting visual evidence)
        hud_ocr_events: List[dict] = []
        if visual_evidence and isinstance(visual_evidence.get("hud_ocr_events"), list):
            for h_ev in visual_evidence.get("hud_ocr_events", []):
                h_ts = max(0.0, float(h_ev.get("timestamp_sec", 0.0)))
                h_end = min(duration_sec, max(h_ts + 0.1, float(h_ev.get("end_sec", h_ts + 1.0))))
                if h_ts < duration_sec and float(h_ev.get("confidence", 0.0)) >= 0.55:
                    hud_ocr_events.append({
                        **h_ev,
                        "timestamp_sec": h_ts,
                        "end_sec": h_end,
                    })

        # 4. Ingest Coarse Intervals
        coarse_intervals: List[dict] = []
        c_raw = []
        if triage_ledger:
            c_raw = triage_ledger.get("intervals") or triage_ledger.get("triage_intervals") or []
        if c_raw:
            for c_iv in c_raw:
                c_start = max(0.0, float(c_iv.get("start_sec", 0.0)))
                c_end = min(duration_sec, float(c_iv.get("end_sec", c_start + 1.0)))
                if c_end > c_start:
                    coarse_intervals.append({
                        **c_iv,
                        "start_sec": c_start,
                        "end_sec": c_end,
                    })
        else:
            missing_modalities.append("COARSE_TRIAGE")

        # 5. Build Unified Timeline Events
        unified_events: List[UnifiedTimelineEvent] = []

        # Acoustic events to timeline
        for a_ev in acoustic_events:
            display_name = a_ev.get("display_name", "Acoustic Event")
            unified_events.append(UnifiedTimelineEvent(
                event_type="ACOUSTIC",
                start_sec=a_ev["start_sec"],
                end_sec=a_ev["end_sec"],
                confidence=float(a_ev.get("confidence", 0.80)),
                label=display_name,
                details=a_ev,
                source_modality="AUDIO_YAMNET",
            ))

        # Speech segments to timeline
        for s_seg in speech_segments:
            text = s_seg.get("text", "").strip()
            if text:
                unified_events.append(UnifiedTimelineEvent(
                    event_type="SPEECH",
                    start_sec=s_seg["start_sec"],
                    end_sec=s_seg["end_sec"],
                    confidence=math.exp(float(s_seg.get("avg_logprob", -0.5))),
                    label=text[:60],
                    details=s_seg,
                    source_modality="AUDIO_WHISPER",
                ))

        # Visual scene intervals to timeline
        for v_iv in visual_intervals:
            scene_type = v_iv.get("scene_type", "UNKNOWN")
            unified_events.append(UnifiedTimelineEvent(
                event_type="VISUAL_SCENE",
                start_sec=v_iv["start_sec"],
                end_sec=v_iv["end_sec"],
                confidence=float(v_iv.get("confidence", 0.70)),
                label=scene_type,
                details=v_iv,
                source_modality="VISUAL_PROBING",
            ))

        # Coarse motion bursts to timeline
        for c_iv in coarse_intervals:
            peak_m = float(c_iv.get("peak_motion", 0.0))
            if peak_m >= 35.0:  # High visual motion burst threshold
                unified_events.append(UnifiedTimelineEvent(
                    event_type="MOTION_BURST",
                    start_sec=c_iv["start_sec"],
                    end_sec=c_iv["end_sec"],
                    confidence=min(1.0, peak_m / 80.0),
                    label=f"Motion Peak {peak_m:.1f}",
                    details={"peak_motion": peak_m, "mean_motion": c_iv.get("mean_motion", 0.0)},
                    source_modality="COARSE_MOTION",
                ))

        # HUD OCR events to timeline (strictly supporting evidence; not a cluster trigger)
        for h_ev in hud_ocr_events:
            unified_events.append(UnifiedTimelineEvent(
                event_type="HUD_OCR",
                start_sec=h_ev["timestamp_sec"],
                end_sec=h_ev["end_sec"],
                confidence=float(h_ev.get("confidence", 0.60)),
                label=f"{h_ev.get('event_type', 'HUD')}: {str(h_ev.get('text', ''))[:40]}",
                details=h_ev,
                source_modality="VISUAL_HUD_OCR",
            ))

        # Sort all timeline events chronologically
        unified_events.sort(key=lambda e: (e.start_sec, e.end_sec))

        return IntegratedTimeline(
            vod_id=vod_id,
            duration_sec=duration_sec,
            events=unified_events,
            speech_segments=speech_segments,
            acoustic_events=acoustic_events,
            visual_scene_intervals=visual_intervals,
            hud_ocr_events=hud_ocr_events,
            coarse_intervals=coarse_intervals,
            missing_modalities=missing_modalities,
            validation_warnings=warnings,
        )

    def _deduplicate_speech_segments(
        self,
        raw_segments: List[dict],
        duration_sec: float,
        warnings: List[str],
    ) -> List[dict]:
        """Sorts and deduplicates speech segments crossing interval bounds."""
        valid_segments = []
        for s in raw_segments:
            s_start = float(s.get("start_sec", 0.0))
            s_end = float(s.get("end_sec", s_start + 0.1))

            if s_start < 0.0:
                warnings.append(f"Clamped negative speech start {s_start}s to 0.0s")
                s_start = 0.0
            if s_end > duration_sec:
                s_end = duration_sec

            if s_end <= s_start:
                continue

            valid_segments.append({
                **s,
                "start_sec": s_start,
                "end_sec": s_end,
                "text": s.get("text", "").strip(),
            })

        # Sort by start_sec
        valid_segments.sort(key=lambda s: s["start_sec"])

        # Deduplicate overlapping segments with identical or subset text
        deduped = []
        for seg in valid_segments:
            if not deduped:
                deduped.append(seg)
                continue

            prev = deduped[-1]
            # Check overlap
            overlap = min(prev["end_sec"], seg["end_sec"]) - max(prev["start_sec"], seg["start_sec"])
            if overlap > 0.3:
                # If text is identical or one is substring of other, keep the longer/higher-coverage one
                if prev["text"] == seg["text"] or seg["text"] in prev["text"]:
                    prev["end_sec"] = max(prev["end_sec"], seg["end_sec"])
                    continue
                elif prev["text"] in seg["text"]:
                    deduped[-1] = seg
                    continue

            deduped.append(seg)

        return deduped

    def _merge_acoustic_events(
        self,
        raw_events: List[dict],
        duration_sec: float,
        warnings: List[str],
    ) -> List[dict]:
        """Merges consecutive occurrences of identical acoustic events across interval boundaries."""
        valid_events = []
        for a in raw_events:
            a_start = float(a.get("start_sec", 0.0))
            a_end = float(a.get("end_sec", a_start + 0.5))

            if a_start < 0.0:
                a_start = 0.0
            if a_end > duration_sec:
                a_end = duration_sec

            if a_end <= a_start:
                continue

            valid_events.append({
                **a,
                "start_sec": a_start,
                "end_sec": a_end,
            })

        valid_events.sort(key=lambda e: (e.get("display_name", ""), e["start_sec"]))

        merged = []
        for ev in valid_events:
            if not merged:
                merged.append(ev)
                continue

            prev = merged[-1]
            # If same event category/name and contiguous or gap < 1.5s, merge
            if prev.get("display_name") == ev.get("display_name") and ev["start_sec"] - prev["end_sec"] <= 1.5:
                prev["end_sec"] = max(prev["end_sec"], ev["end_sec"])
                prev["confidence"] = max(prev.get("confidence", 0.0), ev.get("confidence", 0.0))
            else:
                merged.append(ev)

        # Re-sort chronologically
        merged.sort(key=lambda e: e["start_sec"])
        return merged
