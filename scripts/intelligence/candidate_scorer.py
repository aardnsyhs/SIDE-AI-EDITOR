"""
Candidate Highlight Scorer & Classifier (Phase 4 Slice 4A - Unified Multi-Modal Scorer).

Performs scenario classification, evidence-backed heuristic ranking,
independent classification confidence evaluation, and false-positive suppression
across multi-modal candidate windows.
"""

from dataclasses import dataclass, field
import math
from typing import Dict, List, Optional, Tuple, Any

from scripts.intelligence.candidate_models import (
    CandidateHighlight,
    EvidenceQualityMetrics,
    HighlightProposalLedger,
    ScoreBreakdown,
    CONCORDANCE_AUDIO_ONLY,
    CONCORDANCE_CONCORDANT,
    CONCORDANCE_DISCORDANT,
    CONCORDANCE_TRIPLE_CONCORDANT,
    CONCORDANCE_VISUAL_ONLY,
    REVIEW_PENDING,
    SCENARIO_CHARACTER_INTERACTION,
    SCENARIO_COMBAT_ACTION,
    SCENARIO_COMEDIC_MOMENT,
    SCENARIO_CONFRONTATION,
    SCENARIO_OTHER,
    SCENARIO_POLICE_ENCOUNTER,
    SCENARIO_UNKNOWN,
    SCENARIO_VEHICLE_PURSUIT,
    now_iso_utc,
)
from scripts.intelligence.timeline_integrator import IntegratedTimeline, UnifiedTimelineEvent
from scripts.intelligence.window_clusterer import CandidateWindow


# Configured heuristic weights (documented as non-calibrated baseline)
WEIGHT_SPEECH = 0.35
WEIGHT_AUDIO = 0.35
WEIGHT_MOTION = 0.30

# Concordance bonuses
BONUS_TRIPLE_CONCORDANT = 0.12
BONUS_CONCORDANT = 0.06

# False-positive penalties
PENALTY_CONTINUOUS_MOTION = 0.35
PENALTY_ISOLATED_NOISE = 0.20
PENALTY_DEAD_AIR = 0.25
PENALTY_BOUNDARY_TRUNCATION = 0.10


class CandidateScorer:
    """
    Evaluates candidate highlight windows and assigns scenarios, ranking scores,
    classification confidence, and explainability tags.
    """

    def __init__(
        self,
        weight_speech: float = WEIGHT_SPEECH,
        weight_audio: float = WEIGHT_AUDIO,
        weight_motion: float = WEIGHT_MOTION,
    ):
        self.w_speech = weight_speech
        self.w_audio = weight_audio
        self.w_motion = weight_motion

    def score_and_rank(
        self,
        windows: List[CandidateWindow],
        timeline: IntegratedTimeline,
    ) -> HighlightProposalLedger:
        """
        Scores, classifies, and ranks a list of CandidateWindow objects.
        """
        candidates: List[CandidateHighlight] = []

        for idx, win in enumerate(windows, start=1):
            cand = self._score_single_window(idx, win, timeline)
            candidates.append(cand)

        # Sort candidates descending by heuristic ranking score
        candidates.sort(key=lambda c: (c.ranking_score, c.confidence), reverse=True)

        # Re-assign sequential candidate IDs based on rank
        for rank, c in enumerate(candidates, start=1):
            prefix = c.scenario.lower().replace("_", "-")
            c.candidate_id = f"cand_{prefix}_{rank:02d}"

        # Build ledger summary
        scen_counts: Dict[str, int] = {}
        for c in candidates:
            scen_counts[c.scenario] = scen_counts.get(c.scenario, 0) + 1

        summary = {
            "total_candidates": len(candidates),
            "scenario_distribution": scen_counts,
            "average_duration_sec": round(
                sum(c.window_duration_sec for c in candidates) / len(candidates), 2
            ) if candidates else 0.0,
            "highest_ranking_score": round(candidates[0].ranking_score, 4) if candidates else 0.0,
            "missing_modalities": timeline.missing_modalities,
        }

        return HighlightProposalLedger(
            vod_id=timeline.vod_id,
            job_id=f"job_{timeline.vod_id}_highlight_scorer",
            total_duration_sec=timeline.duration_sec,
            candidates=candidates,
            summary=summary,
        )

    def _score_single_window(
        self,
        index: int,
        win: CandidateWindow,
        timeline: IntegratedTimeline,
    ) -> CandidateHighlight:
        """Evaluates evidence, scenario, and score for a single candidate window."""
        w_start = win.window_start_sec
        w_end = win.window_end_sec
        w_dur = win.window_duration_sec

        # Extract modal evidence within this window
        win_speech = timeline.get_speech_in_range(w_start, w_end)
        win_acoustics = timeline.get_acoustics_in_range(w_start, w_end)
        win_hud_ocr = [
            h for h in timeline.get_hud_ocr_in_range(w_start, w_end)
            if float(h.get("confidence", 0.0)) >= 0.55 and h.get("provenance") != "UNCERTAIN"
        ]
        win_events = win.events

        # 1. Modality Signal Strengths (0.0 to 1.0 scale)
        speech_score, speech_summary, speech_tags = self._compute_speech_feature(win_speech, w_dur)
        audio_score, audio_tags = self._compute_audio_feature(win_acoustics, w_dur)
        motion_score, visual_tags = self._compute_visual_feature(win_events, w_dur)

        # 2. Concordance Determination
        has_speech = len(win_speech) > 0 and speech_score >= 0.10
        has_audio = len(win_acoustics) > 0 and audio_score >= 0.15
        has_motion = motion_score >= 0.20

        active_modality_count = sum([has_speech, has_audio, has_motion])

        # HUD OCR acts strictly as supporting evidence (never independent or global boost)
        hud_support_bonus = 0.0
        if win_hud_ocr and active_modality_count >= 1:
            hud_types = {str(h.get("event_type", "")).upper() for h in win_hud_ocr}
            for ht in sorted(hud_types):
                if ht:
                    visual_tags.append(f"hud_ocr:{ht.lower()}")
            high_signal_hud = hud_types.intersection({
                "HUD_KILL_FEED",
                "HUD_POLICE_DISPATCH",
                "HUD_MONEY_TRANSFER",
            })
            if high_signal_hud:
                hud_support_bonus = min(0.06, 0.03 * len(high_signal_hud))

        if active_modality_count == 3:
            concordance = CONCORDANCE_TRIPLE_CONCORDANT
            concordance_bonus = BONUS_TRIPLE_CONCORDANT
        elif active_modality_count == 2:
            concordance = CONCORDANCE_CONCORDANT
            concordance_bonus = BONUS_CONCORDANT
        elif has_speech or has_audio:
            concordance = CONCORDANCE_AUDIO_ONLY
            concordance_bonus = 0.0
        elif has_motion:
            concordance = CONCORDANCE_VISUAL_ONLY
            concordance_bonus = 0.0
        else:
            concordance = CONCORDANCE_DISCORDANT
            concordance_bonus = 0.0

        # 3. Scenario Classification & Confidence
        scenario, confidence, scenario_tags, trigger_reason = self._classify_scenario(
            win_acoustics, win_speech, win_events, motion_score, concordance
        )

        # 4. False-Positive Detection & Penalties
        penalties: Dict[str, float] = {}
        limitations = list(win.limitations)

        # Penalty A: Continuous motion without speech/acoustics (highway driving)
        if motion_score > 0.60 and not has_speech and not has_audio:
            penalties["continuous_highway_motion"] = PENALTY_CONTINUOUS_MOTION
            limitations.append("PENALTY_CONTINUOUS_DRIVING_WITHOUT_EVENT")

        # Penalty B: Isolated noise burst without corroboration
        if audio_score > 0.50 and not has_speech and not has_motion:
            penalties["isolated_unverified_noise"] = PENALTY_ISOLATED_NOISE
            limitations.append("PENALTY_ISOLATED_NOISE_BURST")

        # Penalty C: Excessive internal dead air (>8.0s silence in middle of dialogue)
        if has_speech and self._has_internal_dead_air(win_speech, w_start, w_end):
            penalties["excessive_dead_air"] = PENALTY_DEAD_AIR
            limitations.append("PENALTY_INTERNAL_DEAD_AIR_GAP")

        # Penalty D: Boundary truncation (incomplete context padding)
        if not win.is_context_complete:
            penalties["boundary_truncation"] = PENALTY_BOUNDARY_TRUNCATION
            limitations.append("PENALTY_INCOMPLETE_CONTEXT_PADDING")

        # 5. Composite Ranking Score
        total_penalties = sum(penalties.values())
        raw_composite = (
            (self.w_speech * speech_score) +
            (self.w_audio * audio_score) +
            (self.w_motion * motion_score) +
            concordance_bonus +
            hud_support_bonus
        )
        final_ranking_score = max(0.0, min(1.0, raw_composite - total_penalties))

        score_breakdown = ScoreBreakdown(
            audio_component=self.w_audio * audio_score,
            speech_component=self.w_speech * speech_score,
            visual_component=self.w_motion * motion_score,
            concordance_bonus=concordance_bonus,
            penalties=penalties,
            raw_composite=raw_composite,
            final_score=final_ranking_score,
        )

        # 6. Evidence Quality Metrics
        audio_cov = min(1.0, sum((a.get("end_sec", 0.0) - a.get("start_sec", 0.0)) for a in win_acoustics) / w_dur) if w_dur > 0 else 0.0
        speech_cov = min(1.0, sum((s.get("end_sec", 0.0) - s.get("start_sec", 0.0)) for s in win_speech) / w_dur) if w_dur > 0 else 0.0
        visual_cov = self._compute_temporal_visual_coverage(timeline, w_start, w_end)
        missing_mods = [m for m in timeline.missing_modalities]

        evidence_quality = EvidenceQualityMetrics(
            audio_coverage_pct=audio_cov,
            speech_coverage_pct=speech_cov,
            visual_coverage_pct=visual_cov,
            peak_motion_intensity=min(1.0, motion_score),
            concordance_level=concordance,
            missing_modalities=missing_mods,
        )

        # All tags combined
        all_tags = list(dict.fromkeys(scenario_tags + speech_tags + audio_tags + visual_tags))

        # Suggested framing / crop based on scenario
        suggested_crop_x = 0.50
        if scenario == SCENARIO_VEHICLE_PURSUIT:
            suggested_crop_x = 0.60  # slight forward bias for driving
        elif scenario == SCENARIO_POLICE_ENCOUNTER:
            suggested_crop_x = 0.55

        cid = f"cand_{scenario.lower()}_{index:02d}"

        return CandidateHighlight(
            candidate_id=cid,
            scenario=scenario,
            ranking_score=final_ranking_score,
            confidence=confidence,
            concordance=concordance,
            core_start_sec=win.core_start_sec,
            core_end_sec=win.core_end_sec,
            pre_context_sec=win.pre_context_sec,
            post_context_sec=win.post_context_sec,
            actual_pre_margin_sec=win.actual_pre_margin_sec,
            actual_post_margin_sec=win.actual_post_margin_sec,
            window_start_sec=win.window_start_sec,
            window_end_sec=win.window_end_sec,
            window_duration_sec=win.window_duration_sec,
            suggested_trim_in_sec=win.suggested_trim_in_sec,
            suggested_trim_out_sec=win.suggested_trim_out_sec,
            suggested_crop_offset_x=suggested_crop_x,
            trigger_reason=trigger_reason,
            reasoning_tags=all_tags,
            limitations=limitations,
            speech_summary=speech_summary,
            speech_segments=win_speech,
            acoustic_events=win_acoustics,
            visual_cues=visual_tags,
            score_breakdown=score_breakdown,
            evidence_quality=evidence_quality,
            status=REVIEW_PENDING,
            provenance={
                "vod_id": timeline.vod_id,
                "generator": "CandidateScorer",
                "version": "1.0.0",
                "scored_at": now_iso_utc(),
            },
        )

    def _compute_speech_feature(self, speech_segments: List[dict], duration: float) -> Tuple[float, str, List[str]]:
        """Computes speech density, word counts, and extracts speech summary."""
        if not speech_segments or duration <= 0:
            return 0.0, "", []

        total_words = 0
        total_speech_dur = 0.0
        texts = []
        tags = []

        for seg in speech_segments:
            t = seg.get("text", "").strip()
            if t:
                texts.append(t)
                words = seg.get("words", [])
                word_count = len(words) if words else len(t.split())
                total_words += word_count
                s_dur = seg.get("end_sec", 0.0) - seg.get("start_sec", 0.0)
                total_speech_dur += max(0.0, s_dur)

        speech_summary = " ".join(texts)
        density = min(1.0, total_speech_dur / duration)

        # Score scales with dialogue density and word count
        score = min(1.0, (density * 0.6) + min(0.4, total_words / 40.0))

        if total_words >= 15:
            tags.append("rich_dialogue")
        if len(speech_segments) >= 3:
            tags.append("active_turn_taking")

        return score, speech_summary, tags

    def _compute_audio_feature(self, acoustic_events: List[dict], duration: float) -> Tuple[float, List[str]]:
        """Evaluates significance and frequency of YAMNet acoustic events."""
        if not acoustic_events:
            return 0.0, []

        score = 0.0
        tags = []

        high_impact_categories = {"combat", "emergency"}
        medium_impact_categories = {"vehicle", "reaction"}

        for ev in acoustic_events:
            cat = ev.get("category", "").lower()
            name = ev.get("display_name", "").lower()
            conf = float(ev.get("confidence", 0.8))

            if cat in high_impact_categories or any(k in name for k in ("siren", "gun", "shot", "expl")):
                score = max(score, conf * 0.95)
                tags.append(f"impact_acoustic:{name}")
            elif cat in medium_impact_categories or any(k in name for k in ("screech", "skid", "laugh", "scream")):
                score = max(score, conf * 0.80)
                tags.append(f"action_acoustic:{name}")
            else:
                score = max(score, conf * 0.40)

        # Scale by frequency of distinct events
        distinct_events = len(set(ev.get("display_name", "") for ev in acoustic_events))
        score = min(1.0, score + min(0.20, distinct_events * 0.05))

        return score, tags

    def _compute_visual_feature(self, events: List[UnifiedTimelineEvent], duration: float) -> Tuple[float, List[str]]:
        """Evaluates visual motion, scene cuts, and strobe indications."""
        motion_events = [e for e in events if e.event_type == "MOTION_BURST"]
        scene_events = [e for e in events if e.event_type == "VISUAL_SCENE"]

        tags = []
        motion_score = 0.0

        if motion_events:
            peak_conf = max(e.confidence for e in motion_events)
            motion_score = peak_conf
            tags.append("high_visual_motion")

        for s in scene_events:
            lbl = s.label.upper()
            if lbl in ("COMBAT", "VEHICLE_PURSUIT", "COLLISION"):
                motion_score = max(motion_score, s.confidence * 0.90)
                tags.append(f"scene_cue:{lbl.lower()}")

        return min(1.0, motion_score), tags

    def _compute_temporal_visual_coverage(
        self,
        timeline: IntegratedTimeline,
        window_start: float,
        window_end: float,
    ) -> float:
        """
        Calculates non-overlapping temporal coverage of visual scene intervals
        over the candidate window [window_start, window_end].
        Returns a float in [0.0, 1.0].
        """
        w_dur = window_end - window_start
        if w_dur <= 0.0 or "VISUAL_SCENES" in timeline.missing_modalities:
            return 0.0

        intervals = []
        for v in timeline.visual_scene_intervals:
            s_start = max(window_start, float(v.get("start_sec", 0.0)))
            s_end = min(window_end, float(v.get("end_sec", 0.0)))
            if s_end > s_start:
                intervals.append((s_start, s_end))

        if not intervals:
            for ev in timeline.events:
                if ev.event_type == "VISUAL_SCENE":
                    s_start = max(window_start, ev.start_sec)
                    s_end = min(window_end, ev.end_sec)
                    if s_end > s_start:
                        intervals.append((s_start, s_end))

        if not intervals:
            return 0.0

        intervals.sort(key=lambda iv: iv[0])
        merged = [intervals[0]]
        for cur_start, cur_end in intervals[1:]:
            prev_start, prev_end = merged[-1]
            if cur_start <= prev_end:
                merged[-1] = (prev_start, max(prev_end, cur_end))
            else:
                merged.append((cur_start, cur_end))

        total_covered = sum((end - start) for start, end in merged)
        return round(max(0.0, min(1.0, total_covered / w_dur)), 3)

    def _classify_scenario(
        self,
        acoustics: List[dict],
        speech: List[dict],
        events: List[UnifiedTimelineEvent],
        motion_score: float,
        concordance: str,
    ) -> Tuple[str, float, List[str], str]:
        """Determines scenario, classification confidence, tags, and plain reason."""
        tags = []
        acoustics_lower = [a.get("display_name", "").lower() for a in acoustics]
        speech_text = " ".join(s.get("text", "").lower() for s in speech)

        has_siren = any("siren" in a or "police" in a for a in acoustics_lower)
        has_gunfire = any("gun" in a or "shot" in a or "expl" in a for a in acoustics_lower)
        has_skid = any("skid" in a or "screech" in a or "tire" in a or "crash" in a for a in acoustics_lower)
        has_laughter = any("laugh" in a for a in acoustics_lower)

        # 1. Combat Action
        if has_gunfire:
            confidence = 0.92 if motion_score >= 0.3 else 0.80
            tags.append("scenario:combat")
            return SCENARIO_COMBAT_ACTION, confidence, tags, "Gunfire / explosion acoustics detected"

        # 2. Vehicle Pursuit
        if (has_siren and (motion_score >= 0.35 or has_skid)) or (has_skid and motion_score >= 0.45):
            confidence = 0.90 if concordance in (CONCORDANCE_TRIPLE_CONCORDANT, CONCORDANCE_CONCORDANT) else 0.75
            tags.append("scenario:vehicle_pursuit")
            return SCENARIO_VEHICLE_PURSUIT, confidence, tags, "Vehicle pursuit indicated by siren/skid audio and motion"

        # 3. Police Encounter
        if has_siren or "polisi" in speech_text or "police" in speech_text or "pull over" in speech_text:
            confidence = 0.85
            tags.append("scenario:police_encounter")
            return SCENARIO_POLICE_ENCOUNTER, confidence, tags, "Police presence identified via siren acoustics or dialogue"

        # 4. Comedic Moment
        if has_laughter or "wkwk" in speech_text or "ketawa" in speech_text:
            confidence = 0.82
            tags.append("scenario:comedic_moment")
            return SCENARIO_COMEDIC_MOMENT, confidence, tags, "Laughter and comedic reaction detected"

        # 5. Confrontation
        if len(speech) >= 2 and any(k in speech_text for k in ("turun", "senjata", "diam", "hands up", "stop")):
            confidence = 0.80
            tags.append("scenario:confrontation")
            return SCENARIO_CONFRONTATION, confidence, tags, "Heated confrontation dialogue and turn-taking"

        # 6. Character Interaction
        if len(speech) >= 3 and len(speech_text.split()) >= 15:
            confidence = 0.72
            tags.append("scenario:character_interaction")
            return SCENARIO_CHARACTER_INTERACTION, confidence, tags, "Extended dialogue interaction between characters"

        # Fallback
        if motion_score >= 0.40:
            return SCENARIO_OTHER, 0.50, ["scenario:action_other"], "Active visual motion without specific RP cue"

        return SCENARIO_UNKNOWN, 0.40, ["scenario:unknown"], "General ambient moment with low trigger intensity"

    def _has_internal_dead_air(self, speech_segments: List[dict], start_sec: float, end_sec: float) -> bool:
        """True if there is an internal gap of > 8.0s between consecutive speech segments."""
        if len(speech_segments) < 2:
            return False

        sorted_s = sorted(speech_segments, key=lambda s: s.get("start_sec", 0.0))
        for i in range(len(sorted_s) - 1):
            gap = sorted_s[i + 1].get("start_sec", 0.0) - sorted_s[i].get("end_sec", 0.0)
            if gap > 8.0:
                return True

        return False

