"""
Event Clustering & Context Windowing (Phase 4 Slice 4A - Unified Multi-Modal Scorer).

Identifies continuous multi-modal event clusters across adjacent intervals,
applies PRD context padding (3-5s pre-event, 2-4s post-event), enforces the 30-90s
duration bracket, and validates boundary integrity without fabricating missing data.
"""

from dataclasses import dataclass, field
import math
from typing import Dict, List, Optional, Tuple, Any

from scripts.intelligence.timeline_integrator import IntegratedTimeline, UnifiedTimelineEvent


# Target duration brackets from PRD Section 3.4
MIN_CANDIDATE_DURATION_S = 30.0
MAX_CANDIDATE_DURATION_S = 90.0
DEFAULT_PRE_CONTEXT_S = 4.0   # PRD 3 to 5 seconds pre-event context
DEFAULT_POST_CONTEXT_S = 3.0  # PRD 2 to 4 seconds post-event resolution
MAX_EVENT_GAP_S = 6.0         # Maximum gap to bridge related events within a scene


@dataclass
class EventCluster:
    """A cohesive temporal cluster of related multi-modal trigger events."""
    cluster_id: int
    core_start_sec: float
    core_end_sec: float
    events: List[UnifiedTimelineEvent] = field(default_factory=list)
    primary_event_type: str = "UNKNOWN"
    peak_intensity: float = 0.0

    @property
    def core_duration_sec(self) -> float:
        return max(0.0, self.core_end_sec - self.core_start_sec)


@dataclass
class CandidateWindow:
    """Candidate highlight window with distinct core and context boundaries."""
    cluster_id: int
    core_start_sec: float
    core_end_sec: float
    pre_context_sec: float          # Initial requested pre-event padding
    post_context_sec: float         # Initial requested post-event padding
    actual_pre_margin_sec: float    # Actual elapsed margin from window_start to core_start
    actual_post_margin_sec: float   # Actual elapsed margin from core_end to window_end
    window_start_sec: float
    window_end_sec: float
    window_duration_sec: float
    suggested_trim_in_sec: float
    suggested_trim_out_sec: float
    events: List[UnifiedTimelineEvent] = field(default_factory=list)
    limitations: List[str] = field(default_factory=list)
    is_context_complete: bool = True


class WindowClusterer:
    """
    Forms candidate highlight windows from an IntegratedTimeline.
    """

    def __init__(
        self,
        min_duration_s: float = MIN_CANDIDATE_DURATION_S,
        max_duration_s: float = MAX_CANDIDATE_DURATION_S,
        pre_context_s: float = DEFAULT_PRE_CONTEXT_S,
        post_context_s: float = DEFAULT_POST_CONTEXT_S,
        max_event_gap_s: float = MAX_EVENT_GAP_S,
    ):
        self.min_duration_s = min_duration_s
        self.max_duration_s = max_duration_s
        self.pre_context_s = pre_context_s
        self.post_context_s = post_context_s
        self.max_event_gap_s = max_event_gap_s

    def cluster_and_window(self, timeline: IntegratedTimeline) -> List[CandidateWindow]:
        """
        Clusters significant events and builds compliant candidate windows.
        """
        duration = timeline.duration_sec
        if duration <= 0.0:
            return []

        # 1. Extract significant trigger events
        trigger_events = self._filter_trigger_events(timeline.events)
        if not trigger_events:
            # If no high-signal trigger events, consider longest speech or visual interval if available
            trigger_events = self._fallback_events(timeline)
            if not trigger_events:
                return []

        # 2. Group trigger events into cohesive temporal clusters
        clusters = self._build_event_clusters(trigger_events)

        # 3. Expand clusters into 30-90s candidate windows with context padding
        windows = []
        for cluster in clusters:
            sub_windows = self._form_windows_for_cluster(cluster, duration, timeline)
            windows.extend(sub_windows)

        # 4. Resolve overlapping windows (non-maximum suppression / merging)
        resolved_windows = self._suppress_overlaps(windows)

        return resolved_windows

    def _filter_trigger_events(self, events: List[UnifiedTimelineEvent]) -> List[UnifiedTimelineEvent]:
        """Filters events that can trigger or anchor a candidate highlight."""
        significant = []
        for ev in events:
            # Acoustic triggers: siren, gunfire, explosion, scream, laughter, screeching tires
            if ev.event_type == "ACOUSTIC":
                lbl = ev.label.lower()
                if any(k in lbl for k in ("siren", "gun", "shot", "fire", "expl", "scream", "laugh", "screech", "skid", "crash")):
                    significant.append(ev)
            # Motion triggers: rapid action bursts
            elif ev.event_type == "MOTION_BURST":
                significant.append(ev)
            # Speech triggers: dialogue with good confidence
            elif ev.event_type == "SPEECH":
                if ev.duration_sec >= 1.5 and ev.confidence >= 0.40:
                    significant.append(ev)
            # Visual scene triggers: combat, pursuit, collision, confrontation
            elif ev.event_type == "VISUAL_SCENE":
                lbl = ev.label.upper()
                if lbl in ("COMBAT", "VEHICLE_PURSUIT", "COLLISION", "POLICE_ENCOUNTER", "CONFRONTATION"):
                    significant.append(ev)

        return significant

    def _fallback_events(self, timeline: IntegratedTimeline) -> List[UnifiedTimelineEvent]:
        """Fallback when no high-intensity triggers exist: use any valid speech or visual intervals."""
        fallback = []
        for ev in timeline.events:
            if ev.event_type in ("SPEECH", "VISUAL_SCENE", "ACOUSTIC"):
                fallback.append(ev)
        return fallback

    def _build_event_clusters(self, events: List[UnifiedTimelineEvent]) -> List[EventCluster]:
        """Merges adjacent events if gap is <= max_event_gap_s."""
        if not events:
            return []

        # Sort chronologically by start
        sorted_ev = sorted(events, key=lambda e: (e.start_sec, e.end_sec))
        clusters: List[EventCluster] = []

        curr_events = [sorted_ev[0]]
        curr_start = sorted_ev[0].start_sec
        curr_end = sorted_ev[0].end_sec

        for ev in sorted_ev[1:]:
            # If gap between previous end and current start <= max_event_gap_s, merge into cluster
            if ev.start_sec - curr_end <= self.max_event_gap_s:
                curr_events.append(ev)
                curr_end = max(curr_end, ev.end_sec)
            else:
                clusters.append(self._create_cluster(len(clusters) + 1, curr_start, curr_end, curr_events))
                curr_events = [ev]
                curr_start = ev.start_sec
                curr_end = ev.end_sec

        if curr_events:
            clusters.append(self._create_cluster(len(clusters) + 1, curr_start, curr_end, curr_events))

        return clusters

    def _create_cluster(self, c_id: int, start_sec: float, end_sec: float, events: List[UnifiedTimelineEvent]) -> EventCluster:
        # Determine dominant event type and peak intensity
        peak_intensity = max((e.confidence for e in events), default=0.5)
        type_counts: Dict[str, int] = {}
        for e in events:
            type_counts[e.event_type] = type_counts.get(e.event_type, 0) + 1
        primary_type = max(type_counts.items(), key=lambda kv: kv[1])[0] if type_counts else "UNKNOWN"

        return EventCluster(
            cluster_id=c_id,
            core_start_sec=start_sec,
            core_end_sec=end_sec,
            events=events,
            primary_event_type=primary_type,
            peak_intensity=peak_intensity,
        )

    def _form_windows_for_cluster(
        self,
        cluster: EventCluster,
        vod_duration: float,
        timeline: IntegratedTimeline,
    ) -> List[CandidateWindow]:
        """
        Expands an EventCluster into one or more candidate windows satisfying 30-90s duration.
        """
        core_s = cluster.core_start_sec
        core_e = cluster.core_end_sec
        core_dur = cluster.core_duration_sec

        # If core event exceeds maximum highlight duration (90s), split at internal quiet gaps
        if core_dur > self.max_duration_s:
            return self._split_long_cluster(cluster, vod_duration, timeline)

        # Single window case
        limitations = []
        is_context_complete = True

        # Calculate pre and post context padding
        target_pre = self.pre_context_s
        target_post = self.post_context_s

        # Candidate window start
        raw_win_start = core_s - target_pre
        if raw_win_start < 0.0:
            actual_pre = core_s
            win_start = 0.0
            limitations.append("INCOMPLETE_PRE_CONTEXT_VOD_START")
            is_context_complete = False
        else:
            actual_pre = target_pre
            win_start = raw_win_start

        # Candidate window end
        raw_win_end = core_e + target_post
        if raw_win_end > vod_duration:
            actual_post = max(0.0, vod_duration - core_e)
            win_end = vod_duration
            limitations.append("INCOMPLETE_POST_CONTEXT_VOD_END")
            is_context_complete = False
        else:
            actual_post = target_post
            win_end = raw_win_end

        current_duration = win_end - win_start

        # Enforce minimum duration (30.0s) if VOD is long enough
        if current_duration < self.min_duration_s:
            needed = self.min_duration_s - current_duration
            # Expand symmetrically where bounds permit
            expand_pre = min(win_start, needed / 2.0)
            win_start -= expand_pre
            needed -= expand_pre

            expand_post = min(vod_duration - win_end, needed)
            win_end += expand_post
            needed -= expand_post

            # If still needed and can expand pre further
            if needed > 0.0 and win_start > 0.0:
                extra_pre = min(win_start, needed)
                win_start -= extra_pre
                needed -= extra_pre

            current_duration = win_end - win_start
            if current_duration < self.min_duration_s:
                limitations.append(f"BELOW_MIN_DURATION_VOD_BOUNDED ({current_duration:.1f}s < 30s)")

        # Enforce maximum duration (90.0s)
        if current_duration > self.max_duration_s:
            excess = current_duration - self.max_duration_s
            # Trim from post context first, then pre
            trim_post = min(win_end - core_e, excess)
            win_end -= trim_post
            excess -= trim_post
            if excess > 0.0:
                trim_pre = min(core_s - win_start, excess)
                win_start += trim_pre
            current_duration = win_end - win_start

        # Suggested trim boundaries default to the active core event with comfortable margins
        sug_trim_in = max(win_start, core_s - 1.5)
        sug_trim_out = min(win_end, core_e + 1.5)
        if sug_trim_out <= sug_trim_in:
            sug_trim_in = win_start
            sug_trim_out = win_end

        # Gather all timeline events within this final candidate window
        window_events = timeline.get_events_in_range(win_start, win_end)

        actual_pre_margin = max(0.0, round(core_s - win_start, 3))
        actual_post_margin = max(0.0, round(win_end - core_e, 3))

        return [CandidateWindow(
            cluster_id=cluster.cluster_id,
            core_start_sec=round(core_s, 3),
            core_end_sec=round(core_e, 3),
            pre_context_sec=round(actual_pre, 3),
            post_context_sec=round(actual_post, 3),
            actual_pre_margin_sec=actual_pre_margin,
            actual_post_margin_sec=actual_post_margin,
            window_start_sec=round(win_start, 3),
            window_end_sec=round(win_end, 3),
            window_duration_sec=round(current_duration, 3),
            suggested_trim_in_sec=round(sug_trim_in, 3),
            suggested_trim_out_sec=round(sug_trim_out, 3),
            events=window_events,
            limitations=limitations,
            is_context_complete=is_context_complete,
        )]

    def _split_long_cluster(
        self,
        cluster: EventCluster,
        vod_duration: float,
        timeline: IntegratedTimeline,
    ) -> List[CandidateWindow]:
        """Splits an oversized event cluster (>90s) into sequential 30-90s sub-windows."""
        windows = []
        target_span = 60.0  # target sweet-spot 60s
        chunk_start = cluster.core_start_sec
        chunk_idx = 1

        while chunk_start < cluster.core_end_sec:
            chunk_end = min(cluster.core_end_sec, chunk_start + target_span)
            # Find sub-events
            sub_events = [e for e in cluster.events if max(chunk_start, e.start_sec) < min(chunk_end, e.end_sec)]
            sub_cluster = EventCluster(
                cluster_id=cluster.cluster_id * 100 + chunk_idx,
                core_start_sec=chunk_start,
                core_end_sec=chunk_end,
                events=sub_events,
                primary_event_type=cluster.primary_event_type,
                peak_intensity=cluster.peak_intensity,
            )
            sub_win = self._form_windows_for_cluster(sub_cluster, vod_duration, timeline)
            for w in sub_win:
                w.limitations.append(f"SPLIT_FROM_LONG_CLUSTER_PART_{chunk_idx}")
            windows.extend(sub_win)

            chunk_start = chunk_end
            chunk_idx += 1

        return windows

    def _suppress_overlaps(self, windows: List[CandidateWindow]) -> List[CandidateWindow]:
        """Suppresses heavily overlapping windows (>60% intersection over union)."""
        if len(windows) <= 1:
            return windows

        # Sort by start time
        sorted_win = sorted(windows, key=lambda w: w.window_start_sec)
        non_overlapping: List[CandidateWindow] = []

        for win in sorted_win:
            if not non_overlapping:
                non_overlapping.append(win)
                continue

            prev = non_overlapping[-1]
            # Calculate overlap duration
            overlap = min(prev.window_end_sec, win.window_end_sec) - max(prev.window_start_sec, win.window_start_sec)
            if overlap > 0.0:
                union = max(prev.window_end_sec, win.window_end_sec) - min(prev.window_start_sec, win.window_start_sec)
                iou = overlap / union if union > 0 else 0.0
                if iou > 0.60:
                    # Keep the one with more events or longer core duration
                    if len(win.events) > len(prev.events):
                        non_overlapping[-1] = win
                    continue

            non_overlapping.append(win)

        return non_overlapping
