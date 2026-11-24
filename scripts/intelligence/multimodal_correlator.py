"""
Audio-Visual Evidence Correlator (Slice 3B.3 - Visual Scene Probing).

Correlates visual scene intervals with Slice 3B.2 detailed audio evidence
(Faster-Whisper speech transcripts + YAMNet acoustic events). Enforces timestamp
preservation and explicit concordance classification (CONCORDANT, VISUAL_ONLY,
AUDIO_ONLY, DISCORDANT).
"""

from typing import List, Optional

from scripts.intelligence.audio_models import DetailedAnalysisEvidence
from scripts.intelligence.visual_models import (
    CONCORDANCE_AUDIO_ONLY,
    CONCORDANCE_CONCORDANT,
    CONCORDANCE_DISCORDANT,
    CONCORDANCE_VISUAL_ONLY,
    CorrelatedMoment,
    SCENE_AMBIENT_TRANSITION,
    SCENE_COLLISION,
    SCENE_COMBAT,
    SCENE_CONFRONTATION,
    SCENE_GROUP_INTERACTION,
    SCENE_POLICE_ENCOUNTER,
    SCENE_UNCERTAIN,
    SCENE_VEHICLE_PURSUIT,
    VisualSceneInterval,
)


class MultiModalCorrelator:
    """
    Correlates visual scene evidence with audio evidence over timeline intervals.
    """

    def correlate(
        self,
        scene_intervals: List[VisualSceneInterval],
        audio_evidence: Optional[DetailedAnalysisEvidence],
    ) -> List[CorrelatedMoment]:
        """
        Cross-reference visual scene intervals with detailed audio evidence.
        """
        moments: List[CorrelatedMoment] = []

        if not scene_intervals:
            return moments

        for idx, v_int in enumerate(scene_intervals):
            start = v_int.start_sec
            end = v_int.end_sec

            # Gather overlapping audio evidence
            matched_speech_texts = []
            matched_events = []

            if audio_evidence and audio_evidence.intervals:
                for a_int in audio_evidence.intervals:
                    # Check overlap between [start, end] and [a_int.start_sec, a_int.end_sec]
                    if max(start, a_int.start_sec) < min(end, a_int.end_sec):
                        # Extract speech
                        for seg in a_int.speech_segments:
                            if max(start, seg.start_sec) < min(end, seg.end_sec):
                                if seg.text.strip():
                                    matched_speech_texts.append(seg.text.strip())
                        # Extract acoustic events
                        for ev in a_int.acoustic_events:
                            if max(start, ev.start_sec) < min(end, ev.end_sec):
                                matched_events.append(ev.display_name)

            speech_summary = " ".join(matched_speech_texts)
            acoustic_event_names = list(dict.fromkeys(matched_events))  # deduplicate preserving order

            # Evaluate concordance & determine primary scenario
            moment = self._correlate_single_interval(
                moment_idx=idx,
                start_sec=start,
                end_sec=end,
                v_interval=v_int,
                speech_summary=speech_summary,
                acoustic_events=acoustic_event_names,
            )
            moments.append(moment)

        return moments

    def _correlate_single_interval(
        self,
        moment_idx: int,
        start_sec: float,
        end_sec: float,
        v_interval: VisualSceneInterval,
        speech_summary: str,
        acoustic_events: List[str],
    ) -> CorrelatedMoment:
        """Correlate evidence for a single time window."""
        v_scene = v_interval.scene_type
        v_conf = v_interval.confidence

        has_combat_sound = any("gunshot" in ev.lower() or "explosion" in ev.lower() for ev in acoustic_events)
        has_siren_sound = any("siren" in ev.lower() or "police" in ev.lower() for ev in acoustic_events)
        has_vehicle_sound = any("skid" in ev.lower() or "tire" in ev.lower() or "crash" in ev.lower() for ev in acoustic_events)
        has_rich_dialogue = len(speech_summary.split()) >= 4

        primary_scenario = v_scene
        confidence = v_conf
        concordance = CONCORDANCE_VISUAL_ONLY
        reasoning_parts = []

        if v_scene == SCENE_POLICE_ENCOUNTER:
            if has_siren_sound:
                concordance = CONCORDANCE_CONCORDANT
                confidence = min(0.98, v_conf + 0.15)
                reasoning_parts.append("Visual police presence validated by siren acoustics")
            else:
                concordance = CONCORDANCE_VISUAL_ONLY
                reasoning_parts.append("Visual police presence observed without detected siren audio")

        elif v_scene == SCENE_COMBAT:
            if has_combat_sound:
                concordance = CONCORDANCE_CONCORDANT
                confidence = min(0.98, v_conf + 0.15)
                reasoning_parts.append("Visual combat confirmed by gunfire/explosion acoustics")
            else:
                concordance = CONCORDANCE_VISUAL_ONLY
                reasoning_parts.append("Visual combat observed without detected gunfire audio")

        elif v_scene in (SCENE_CONFRONTATION, SCENE_GROUP_INTERACTION):
            if has_rich_dialogue:
                concordance = CONCORDANCE_CONCORDANT
                confidence = min(0.95, v_conf + 0.12)
                reasoning_parts.append("Character gathering coincides with spoken dialogue")
            else:
                concordance = CONCORDANCE_VISUAL_ONLY
                reasoning_parts.append("Character gathering observed with low spoken dialogue")

        elif v_scene in (SCENE_VEHICLE_PURSUIT, SCENE_COLLISION):
            if has_vehicle_sound or has_siren_sound:
                concordance = CONCORDANCE_CONCORDANT
                confidence = min(0.95, v_conf + 0.12)
                reasoning_parts.append("Vehicle pursuit/collision matched with vehicle/siren audio")
            else:
                concordance = CONCORDANCE_VISUAL_ONLY
                reasoning_parts.append("Vehicle pursuit/collision observed with ambient vehicle audio")

        elif v_scene in (SCENE_AMBIENT_TRANSITION, SCENE_UNCERTAIN):
            # Check if audio caught major action off-screen
            if has_combat_sound:
                primary_scenario = SCENE_COMBAT
                concordance = CONCORDANCE_AUDIO_ONLY
                confidence = 0.85
                reasoning_parts.append("Off-screen combat acoustics detected during calm/ambiguous visuals")
            elif has_siren_sound:
                primary_scenario = SCENE_POLICE_ENCOUNTER
                concordance = CONCORDANCE_AUDIO_ONLY
                confidence = 0.82
                reasoning_parts.append("Off-screen siren acoustics detected during calm visuals")
            elif has_rich_dialogue:
                primary_scenario = SCENE_CONFRONTATION
                concordance = CONCORDANCE_AUDIO_ONLY
                confidence = 0.70
                reasoning_parts.append("Active dialogue detected without distinct visual action")
            else:
                concordance = CONCORDANCE_CONCORDANT
                confidence = v_conf
                reasoning_parts.append("Calm/ambient visuals and audio in agreement")

        reasoning = "; ".join(reasoning_parts) if reasoning_parts else "Multimodal evaluation complete"

        return CorrelatedMoment(
            moment_index=moment_idx,
            start_sec=start_sec,
            end_sec=end_sec,
            primary_scenario=primary_scenario,
            confidence=round(confidence, 3),
            concordance=concordance,
            visual_scene_type=v_scene,
            speech_summary=speech_summary,
            acoustic_events=acoustic_events,
            reasoning=reasoning,
        )
