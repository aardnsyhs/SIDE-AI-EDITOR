"""
SIDE Editing Intelligence: Curation Engine Test Suite (Phase 2A)
Verifies external candidate scoring, evidence provenance, acquisition gates,
shortlist selection constraints, backward compatibility, and library integrity.
"""

import math
import json
import unittest
from pathlib import Path
from scripts.intelligence.models import (
    ReferenceItem,
    EvaluationScores,
    CurationEvaluation,
    AcquisitionGates,
)
from scripts.intelligence.curation_engine import (
    CurationScorer,
    AcquisitionGateEvaluator,
    ShortlistSelector,
)


class TestCurationEngine(unittest.TestCase):

    def setUp(self):
        self.scorer = CurationScorer()
        self.gate_evaluator = AcquisitionGateEvaluator()
        self.selector = ShortlistSelector(max_shortlist=5, target_min=3, max_per_creator=2)
        self.repo_root = Path(__file__).resolve().parent.parent.parent

    # 1. Internal references never enter external scoring
    def test_internal_references_never_enter_external_scoring(self):
        internal_item = ReferenceItem(
            reference_id="INT-TAPE-021",
            collection_type="internal",
            title="SIDE GTA V RP Episode 21",
            original_url="local://tape021.mp4",
            canonical_url="local://tape021.mp4",
            platform="local",
            creator_name="@side.ox",
            discovery_query="",
            discovery_timestamp="2026-11-22T00:00:00Z",
            metadata_source="local_file",
            accessibility_status="LOCALLY_AVAILABLE",
            analysis_state="ANALYZED",
        )
        with self.assertRaises(ValueError) as ctx:
            self.scorer.evaluate_candidate(internal_item)
        self.assertIn("must not enter external candidate scoring", str(ctx.exception))

    # 2. Discovery query never influences candidate relevance
    def test_discovery_query_never_influences_relevance(self):
        # Candidate title is completely non-RP, but discovery query contains RP keywords
        candidate = ReferenceItem(
            reference_id="EXT-YO-TEST01",
            collection_type="external",
            title="Delicious Cooking Recipe for Italian Pasta",
            original_url="https://www.youtube.com/watch?v=recipe01",
            canonical_url="https://www.youtube.com/watch?v=recipe01",
            platform="youtube",
            creator_name="Chef Mario",
            discovery_query="GTA 5 RP Indonesian roleplay edits",
            discovery_timestamp="2026-11-23T00:00:00Z",
            metadata_source="youtube_web_search",
            accessibility_status="PUBLIC",
            analysis_state="DISCOVERED",
            duration_sec=60.0,
            tags=["cooking", "pasta", "recipe"],
        )
        evaluation = self.scorer.evaluate_candidate(candidate)
        rel_dim = evaluation.scoring_dimensions["rel"]
        self.assertIsNone(rel_dim["raw_score"])
        self.assertEqual(rel_dim["epistemic_state"], "UNKNOWN")
        self.assertEqual(evaluation.status, "INSUFFICIENT_EVIDENCE")
        self.assertIsNone(evaluation.curation_priority_score)

    # 3. Candidate-owned metadata determines relevance
    def test_candidate_owned_metadata_determines_relevance(self):
        candidate = ReferenceItem(
            reference_id="EXT-YO-TEST02",
            collection_type="external",
            title="GTA 5 RP Indo Begal Gagal Total Kocak",
            original_url="https://www.youtube.com/watch?v=begal02",
            canonical_url="https://www.youtube.com/watch?v=begal02",
            platform="youtube",
            creator_name="IndoGamer",
            discovery_query="arbitrary query string",
            discovery_timestamp="2026-11-23T00:00:00Z",
            metadata_source="youtube_web_search",
            accessibility_status="PUBLIC",
            analysis_state="METADATA_VERIFIED",
            duration_sec=75.0,
            tags=["gtarp", "indopride", "fivem"],
        )
        evaluation = self.scorer.evaluate_candidate(candidate)
        rel_dim = evaluation.scoring_dimensions["rel"]
        self.assertGreaterEqual(rel_dim["raw_score"], 9.0)
        self.assertEqual(rel_dim["epistemic_state"], "METADATA_INFERRED")

    # 4. Missing metadata produces null/UNKNOWN
    def test_missing_metadata_produces_null_and_unknown(self):
        candidate = ReferenceItem(
            reference_id="EXT-YO-TEST03",
            collection_type="external",
            title="",
            original_url="https://www.youtube.com/watch?v=empty03",
            canonical_url="https://www.youtube.com/watch?v=empty03",
            platform="youtube",
            creator_name="Unknown Creator",
            discovery_query="test",
            discovery_timestamp="2026-11-23T00:00:00Z",
            metadata_source="raw_url",
            accessibility_status="PUBLIC",
            analysis_state="DISCOVERED",
            duration_sec=None,
            tags=[],
        )
        evaluation = self.scorer.evaluate_candidate(candidate)
        for key in ["rel", "learn", "cost", "div"]:
            dim = evaluation.scoring_dimensions[key]
            self.assertIsNone(dim["raw_score"], f"Dimension {key} must be null")
            self.assertEqual(dim["epistemic_state"], "UNKNOWN", f"Dimension {key} state must be UNKNOWN")
        self.assertEqual(evaluation.status, "INSUFFICIENT_EVIDENCE")
        self.assertEqual(evaluation.evidence_coverage, 0.0)

    # 5. Official server verification requires attributable evidence
    def test_official_server_verification_rubric(self):
        # Regular RP mention
        cand_regular = ReferenceItem(
            reference_id="EXT-YO-REG01",
            collection_type="external",
            title="NoPixel Best Moments Compilation",
            original_url="https://www.youtube.com/watch?v=nopixel01",
            canonical_url="https://www.youtube.com/watch?v=nopixel01",
            platform="youtube",
            creator_name="RandomClipper",
            discovery_query="",
            discovery_timestamp="2026-11-23T00:00:00Z",
            metadata_source="youtube_web_search",
            accessibility_status="PUBLIC",
            analysis_state="DISCOVERED",
            duration_sec=60.0,
            tags=["nopixel", "gta rp"],
        )
        eval_regular = self.scorer.evaluate_candidate(cand_regular)
        self.assertEqual(eval_regular.scoring_dimensions["rel"]["raw_score"], 9.0)

        # Unverified official server title claim without metadata proof must NOT receive 10.0
        cand_unverified_claim = ReferenceItem(
            reference_id="EXT-YO-UNVER01",
            collection_type="external",
            title="NoPixel Official Server Trailer Update",
            original_url="https://www.youtube.com/watch?v=nopixel_unver",
            canonical_url="https://www.youtube.com/watch?v=nopixel_unver",
            platform="youtube",
            creator_name="RandomUploader",
            discovery_query="",
            discovery_timestamp="2026-11-23T00:00:00Z",
            metadata_source="youtube_web_search",
            accessibility_status="PUBLIC",
            analysis_state="DISCOVERED",
            duration_sec=120.0,
            tags=["server", "nopixel", "gta rp"],
        )
        eval_unverified = self.scorer.evaluate_candidate(cand_unverified_claim)
        self.assertEqual(eval_unverified.scoring_dimensions["rel"]["raw_score"], 9.0)

        # Verified official server channel metadata receives 10.0
        cand_official = ReferenceItem(
            reference_id="EXT-YO-OFF01",
            collection_type="external",
            title="NoPixel Official Server Trailer Update",
            original_url="https://www.youtube.com/watch?v=nopixel_official",
            canonical_url="https://www.youtube.com/watch?v=nopixel_official",
            platform="youtube",
            creator_name="NoPixel Official",
            discovery_query="",
            discovery_timestamp="2026-11-23T00:00:00Z",
            metadata_source="youtube_web_search",
            accessibility_status="PUBLIC",
            analysis_state="DISCOVERED",
            duration_sec=120.0,
            tags=["server", "nopixel", "gta rp"],
            channel_metadata={
                "verified_official_server": True,
                "verification_state": "VERIFIED",
                "verification_source": "platform_api_adapter",
            },
        )
        eval_official = self.scorer.evaluate_candidate(
            cand_official, trusted_channel_verification=cand_official.channel_metadata
        )
        self.assertEqual(eval_official.scoring_dimensions["rel"]["raw_score"], 10.0)

    # 6. All duration boundary values
    def test_duration_boundary_values(self):
        test_cases = [
            (10.0, 10.0),   # Under 15s clip: not penalized
            (45.0, 10.0),   # Short clip
            (90.0, 10.0),   # Exactly 90s boundary
            (90.1, 8.0),    # Just above 90s boundary
            (180.0, 8.0),   # Exactly 180s boundary
            (180.1, 5.0),   # Just above 180s boundary
            (600.0, 5.0),   # Exactly 600s boundary
            (600.1, 2.0),   # Just above 600s (long VOD)
            (1200.0, 2.0),  # Long VOD
        ]
        for dur, expected_cost in test_cases:
            item = ReferenceItem(
                reference_id=f"EXT-DUR-{int(dur)}",
                collection_type="external",
                title="GTA RP Short Clip",
                original_url=f"https://www.youtube.com/watch?v=dur_{int(dur)}",
                canonical_url=f"https://www.youtube.com/watch?v=dur_{int(dur)}",
                platform="youtube",
                creator_name="Clipper",
                discovery_query="",
                discovery_timestamp="2026-11-23T00:00:00Z",
                metadata_source="youtube_web_search",
                accessibility_status="PUBLIC",
                analysis_state="DISCOVERED",
                duration_sec=dur,
                tags=["gta rp"],
            )
            res = self.scorer.evaluate_candidate(item)
            cost_score = res.scoring_dimensions["cost"]["raw_score"]
            self.assertEqual(cost_score, expected_cost, f"Failed on duration {dur}")

    # 7. Zero, negative, NaN, infinite, malformed, and contradictory durations
    def test_invalid_durations_produce_null_unknown(self):
        invalid_durations = [
            0.0,
            -1.0,
            -90.0,
            float("nan"),
            float("inf"),
            float("-inf"),
            "unparseable",
            True,
            False,
            None,
        ]
        for inv_dur in invalid_durations:
            item = ReferenceItem(
                reference_id="EXT-INV-DUR",
                collection_type="external",
                title="GTA RP Invalid Duration Test",
                original_url="https://www.youtube.com/watch?v=inv_dur",
                canonical_url="https://www.youtube.com/watch?v=inv_dur",
                platform="youtube",
                creator_name="Clipper",
                discovery_query="",
                discovery_timestamp="2026-11-23T00:00:00Z",
                metadata_source="youtube_web_search",
                accessibility_status="PUBLIC",
                analysis_state="DISCOVERED",
                duration_sec=inv_dur if not isinstance(inv_dur, str) else None,
                tags=["gta rp"],
            )
            res = self.scorer.evaluate_candidate(item)
            cost_dim = res.scoring_dimensions["cost"]
            self.assertIsNone(cost_dim["raw_score"], f"Expected None for duration {inv_dur}")
            self.assertEqual(cost_dim["epistemic_state"], "UNKNOWN")

    # 8. Dynamic weight normalization
    def test_dynamic_weight_normalization_provisional(self):
        # Cold start (catalog empty -> div is None), duration missing (cost is None)
        # Only rel (0.40) and learn (0.30) available -> sum = 0.70
        candidate = ReferenceItem(
            reference_id="EXT-NORM-01",
            collection_type="external",
            title="GTA 5 RP Cinematic Montage Edit",
            original_url="https://www.youtube.com/watch?v=norm01",
            canonical_url="https://www.youtube.com/watch?v=norm01",
            platform="youtube",
            creator_name="Editor One",
            discovery_query="",
            discovery_timestamp="2026-11-23T00:00:00Z",
            metadata_source="youtube_web_search",
            accessibility_status="PUBLIC",
            analysis_state="DISCOVERED",
            duration_sec=None,
            tags=["gta rp", "fivem"],
        )
        evaluation = self.scorer.evaluate_candidate(candidate, active_library_items=[])
        self.assertEqual(evaluation.status, "PROVISIONAL")
        self.assertEqual(evaluation.tier, 2)
        self.assertEqual(evaluation.evidence_coverage, 0.70)

        # Check normalized weights: rel=0.40/0.70 approx 0.5714, learn=0.30/0.70 approx 0.4286
        norm_rel = evaluation.scoring_dimensions["rel"]["normalized_weight"]
        norm_learn = evaluation.scoring_dimensions["learn"]["normalized_weight"]
        self.assertAlmostEqual(norm_rel, 0.5714, places=3)
        self.assertAlmostEqual(norm_learn, 0.4286, places=3)
        self.assertAlmostEqual(norm_rel + norm_learn, 1.0000, places=3)

    # 9. Evidence coverage calculations
    def test_evidence_coverage_calculations(self):
        # rel (0.40) + learn (0.30) + cost (0.15) = 0.85 when div is null
        candidate = ReferenceItem(
            reference_id="EXT-COV-01",
            collection_type="external",
            title="GTA RP Fast Cut Montage",
            original_url="https://www.youtube.com/watch?v=cov01",
            canonical_url="https://www.youtube.com/watch?v=cov01",
            platform="youtube",
            creator_name="Editor Two",
            discovery_query="",
            discovery_timestamp="2026-11-23T00:00:00Z",
            metadata_source="youtube_web_search",
            accessibility_status="PUBLIC",
            analysis_state="DISCOVERED",
            duration_sec=45.0,
            tags=["gta rp"],
        )
        evaluation = self.scorer.evaluate_candidate(candidate, active_library_items=[])
        self.assertEqual(evaluation.evidence_coverage, 0.85)

    # 10. All three ranking statuses
    def test_all_three_ranking_statuses(self):
        # 1. FULL_COVERAGE (all 4 dimensions present)
        active_items = [{"creator_name": "Other", "tags": ["baseline_tag"]}]
        full_cand = ReferenceItem(
            reference_id="EXT-FULL",
            collection_type="external",
            title="GTA 5 RP Cinematic Montage Edit",
            original_url="https://www.youtube.com/watch?v=full",
            canonical_url="https://www.youtube.com/watch?v=full",
            platform="youtube",
            creator_name="Editor Full",
            discovery_query="",
            discovery_timestamp="2026-11-23T00:00:00Z",
            metadata_source="youtube_web_search",
            accessibility_status="PUBLIC",
            analysis_state="DISCOVERED",
            duration_sec=60.0,
            tags=["gta rp", "montage", "new_technique_tag"],
        )
        res_full = self.scorer.evaluate_candidate(full_cand, active_library_items=active_items)
        self.assertEqual(res_full.status, "FULL_COVERAGE")
        self.assertTrue(res_full.is_complete)
        self.assertEqual(res_full.tier, 1)
        self.assertEqual(res_full.evidence_coverage, 1.00)

        # 2. PROVISIONAL (0.50 <= C_ev < 1.00)
        prov_cand = ReferenceItem(
            reference_id="EXT-PROV",
            collection_type="external",
            title="GTA 5 RP Cinematic",
            original_url="https://www.youtube.com/watch?v=prov",
            canonical_url="https://www.youtube.com/watch?v=prov",
            platform="youtube",
            creator_name="Editor Prov",
            discovery_query="",
            discovery_timestamp="2026-11-23T00:00:00Z",
            metadata_source="youtube_web_search",
            accessibility_status="PUBLIC",
            analysis_state="DISCOVERED",
            duration_sec=None,  # cost is missing
            tags=["gta rp"],
        )
        res_prov = self.scorer.evaluate_candidate(prov_cand, active_library_items=[])
        self.assertEqual(res_prov.status, "PROVISIONAL")
        self.assertFalse(res_prov.is_complete)
        self.assertEqual(res_prov.tier, 2)
        self.assertGreaterEqual(res_prov.evidence_coverage, 0.50)
        self.assertLess(res_prov.evidence_coverage, 1.00)

        # 3. INSUFFICIENT_EVIDENCE (rel < 6.0 or C_ev < 0.50)
        insuf_cand = ReferenceItem(
            reference_id="EXT-INSUF",
            collection_type="external",
            title="Random GTA Gameplay",
            original_url="https://www.youtube.com/watch?v=insuf",
            canonical_url="https://www.youtube.com/watch?v=insuf",
            platform="youtube",
            creator_name="Editor Insuf",
            discovery_query="",
            discovery_timestamp="2026-11-23T00:00:00Z",
            metadata_source="youtube_web_search",
            accessibility_status="PUBLIC",
            analysis_state="DISCOVERED",
            duration_sec=40.0,
            tags=["gaming"],
        )
        res_insuf = self.scorer.evaluate_candidate(insuf_cand, active_library_items=[])
        self.assertEqual(res_insuf.status, "INSUFFICIENT_EVIDENCE")
        self.assertIsNone(res_insuf.tier)
        self.assertIsNone(res_insuf.curation_priority_score)

    # 11. Creator maximum of two
    def test_creator_maximum_of_two_in_shortlist(self):
        candidates = []
        for i in range(5):
            cand = ReferenceItem(
                reference_id=f"EXT-SAME-CREATOR-{i}",
                collection_type="external",
                title=f"GTA 5 RP Cinematic Montage Episode {i}",
                original_url=f"https://www.youtube.com/watch?v=same_{i}",
                canonical_url=f"https://www.youtube.com/watch?v=same_{i}",
                platform="youtube",
                creator_name="ProlificCreator",
                discovery_query="",
                discovery_timestamp="2026-11-23T00:00:00Z",
                metadata_source="youtube_web_search",
                accessibility_status="PUBLIC",
                analysis_state="DISCOVERED",
                duration_sec=60.0,
                tags=["gta rp", "montage"],
            )
            cand.curation_evaluation = self.scorer.evaluate_candidate(
                cand, active_library_items=[{"creator_name": "Other", "tags": ["seed"]}]
            )
            candidates.append(cand)

        result = self.selector.select_shortlist(candidates)
        selected = result["selected_candidates"]
        self.assertEqual(len(selected), 2, "Creator must have at most 2 selected references")
        for s in selected:
            self.assertEqual(s["creator_name"], "ProlificCreator")

        excluded = result["excluded_candidates"]
        quota_exceeded = [e for e in excluded if "Creator quota exceeded" in e["reason"]]
        self.assertEqual(len(quota_exceeded), 3)

    # 12. Query-family diversity when feasible
    def test_query_family_diversity(self):
        candidates = []
        for i, q_fam in enumerate(["id_highlights", "id_highlights", "en_cinematics", "police_pursuit"]):
            cand = ReferenceItem(
                reference_id=f"EXT-FAM-{i}",
                collection_type="external",
                title=f"GTA 5 RP Cinematic Video {i}",
                original_url=f"https://www.youtube.com/watch?v=fam_{i}",
                canonical_url=f"https://www.youtube.com/watch?v=fam_{i}",
                platform="youtube",
                creator_name=f"Creator_{i}",
                discovery_query="",
                discovery_timestamp="2026-11-23T00:00:00Z",
                metadata_source="youtube_web_search",
                accessibility_status="PUBLIC",
                analysis_state="DISCOVERED",
                duration_sec=60.0,
                tags=["gta rp", "montage"],
                query_family=q_fam,
            )
            cand.curation_evaluation = self.scorer.evaluate_candidate(
                cand, active_library_items=[{"creator_name": "Seed", "tags": ["seed"]}]
            )
            candidates.append(cand)

        result = self.selector.select_shortlist(candidates)
        self.assertGreaterEqual(result["summary"]["distinct_query_families_count"], 2)

    # 13. Duplicate and canonical URL handling
    def test_duplicate_and_canonical_url_handling(self):
        c1 = ReferenceItem(
            reference_id="EXT-DUP-01",
            collection_type="external",
            title="GTA 5 RP Cinematic 1",
            original_url="https://www.youtube.com/watch?v=dup_video_123",
            canonical_url="https://www.youtube.com/watch?v=dup_video_123",
            platform="youtube",
            creator_name="Creator Alpha",
            discovery_query="",
            discovery_timestamp="2026-11-23T00:00:00Z",
            metadata_source="youtube_web_search",
            accessibility_status="PUBLIC",
            analysis_state="DISCOVERED",
            duration_sec=40.0,
            tags=["gta rp"],
        )
        c2 = ReferenceItem(
            reference_id="EXT-DUP-02",
            collection_type="external",
            title="GTA 5 RP Cinematic Duplicate",
            original_url="https://youtu.be/dup_video_123?feature=share",
            canonical_url="https://www.youtube.com/watch?v=dup_video_123",  # Identical canonical URL
            platform="youtube",
            creator_name="Creator Alpha",
            discovery_query="",
            discovery_timestamp="2026-11-23T00:00:00Z",
            metadata_source="youtube_web_search",
            accessibility_status="PUBLIC",
            analysis_state="DISCOVERED",
            duration_sec=40.0,
            tags=["gta rp"],
        )
        active = [{"creator_name": "Seed", "tags": ["seed"]}]
        c1.curation_evaluation = self.scorer.evaluate_candidate(c1, active)
        c2.curation_evaluation = self.scorer.evaluate_candidate(c2, active)

        result = self.selector.select_shortlist([c1, c2])
        self.assertEqual(len(result["selected_candidates"]), 1)
        self.assertIn("Duplicate canonical URL", result["excluded_candidates"][0]["reason"])

    # 14. Shortlist maximum of five
    def test_shortlist_maximum_of_five(self):
        candidates = []
        for i in range(8):
            cand = ReferenceItem(
                reference_id=f"EXT-CAP-{i}",
                collection_type="external",
                title=f"GTA 5 RP Cinematic Edit {i}",
                original_url=f"https://www.youtube.com/watch?v=cap_{i}",
                canonical_url=f"https://www.youtube.com/watch?v=cap_{i}",
                platform="youtube",
                creator_name=f"DistinctCreator_{i}",
                discovery_query="",
                discovery_timestamp="2026-11-23T00:00:00Z",
                metadata_source="youtube_web_search",
                accessibility_status="PUBLIC",
                analysis_state="DISCOVERED",
                duration_sec=50.0,
                tags=["gta rp", "montage"],
            )
            cand.curation_evaluation = self.scorer.evaluate_candidate(
                cand, active_library_items=[{"creator_name": "Seed", "tags": ["seed"]}]
            )
            candidates.append(cand)

        result = self.selector.select_shortlist(candidates)
        self.assertEqual(len(result["selected_candidates"]), 5)
        self.assertEqual(result["summary"]["shortlist_count"], 5)

    # 15. Empty or insufficient candidate pools
    def test_empty_or_insufficient_candidate_pools(self):
        # Empty pool
        res_empty = self.selector.select_shortlist([])
        self.assertEqual(len(res_empty["selected_candidates"]), 0)

        # Only 2 candidates qualify (never forces 3-5 target if insufficient)
        cand1 = ReferenceItem(
            reference_id="EXT-QUAL-1",
            collection_type="external",
            title="GTA 5 RP Episode 1",
            original_url="https://www.youtube.com/watch?v=q1",
            canonical_url="https://www.youtube.com/watch?v=q1",
            platform="youtube",
            creator_name="Creator 1",
            discovery_query="",
            discovery_timestamp="2026-11-23T00:00:00Z",
            metadata_source="youtube_web_search",
            accessibility_status="PUBLIC",
            analysis_state="DISCOVERED",
            duration_sec=60.0,
            tags=["gta rp"],
        )
        cand2 = ReferenceItem(
            reference_id="EXT-QUAL-2",
            collection_type="external",
            title="GTA 5 RP Episode 2",
            original_url="https://www.youtube.com/watch?v=q2",
            canonical_url="https://www.youtube.com/watch?v=q2",
            platform="youtube",
            creator_name="Creator 2",
            discovery_query="",
            discovery_timestamp="2026-11-23T00:00:00Z",
            metadata_source="youtube_web_search",
            accessibility_status="PUBLIC",
            analysis_state="DISCOVERED",
            duration_sec=60.0,
            tags=["gta rp"],
        )
        active = [{"creator_name": "Seed", "tags": ["seed"]}]
        cand1.curation_evaluation = self.scorer.evaluate_candidate(cand1, active)
        cand2.curation_evaluation = self.scorer.evaluate_candidate(cand2, active)

        res_two = self.selector.select_shortlist([cand1, cand2])
        self.assertEqual(len(res_two["selected_candidates"]), 2)

    # 16. Independent acquisition gates
    def test_independent_acquisition_gates(self):
        cand = ReferenceItem(
            reference_id="EXT-GATE-01",
            collection_type="external",
            title="GTA 5 RP Video",
            original_url="https://www.youtube.com/watch?v=gate01",
            canonical_url="https://www.youtube.com/watch?v=gate01",
            platform="youtube",
            creator_name="Creator Gate",
            discovery_query="",
            discovery_timestamp="2026-11-23T00:00:00Z",
            metadata_source="youtube_web_search",
            accessibility_status="PUBLIC",
            analysis_state="DISCOVERED",
            duration_sec=60.0,
            tags=["gta rp"],
        )
        gates = self.gate_evaluator.evaluate_gates(cand, license_hint="CC-BY", platform_api_authorized=False)
        self.assertEqual(gates.technical_access_status, "PAGE_ONLY")
        self.assertEqual(gates.rights_and_permission_status, "ELIGIBLE")
        self.assertEqual(gates.platform_terms_compliance_status, "RESTRICTED")
        self.assertFalse(gates.overall_acquisition_authorized)

        # Untrusted stream_endpoint_verified=True boolean is rejected without attributable evidence
        gates_untrusted = self.gate_evaluator.evaluate_gates(
            cand, license_hint="CC-BY", platform_api_authorized=True, stream_endpoint_verified=True
        )
        self.assertEqual(gates_untrusted.technical_access_status, "PAGE_ONLY")
        self.assertFalse(gates_untrusted.overall_acquisition_authorized)

        # When stream endpoint is explicitly verified with trusted transport evidence
        transport_evidence = {
            "verifier": "authorized_transport_verifier",
            "status": "STREAM_VERIFIED",
            "timestamp": "2026-11-23T00:00:00Z",
        }
        gates_stream = self.gate_evaluator.evaluate_gates(
            cand, license_hint="CC-BY", platform_api_authorized=True, transport_verification=transport_evidence
        )
        self.assertEqual(gates_stream.technical_access_status, "STREAM_VERIFIED")
        self.assertEqual(gates_stream.rights_and_permission_status, "ELIGIBLE")
        self.assertEqual(gates_stream.platform_terms_compliance_status, "ELIGIBLE")
        self.assertTrue(gates_stream.overall_acquisition_authorized)

    # 17. Any UNKNOWN or RESTRICTED acquisition gate blocks eligibility
    def test_any_unknown_or_restricted_gate_blocks_acquisition(self):
        cand = ReferenceItem(
            reference_id="EXT-GATE-02",
            collection_type="external",
            title="GTA 5 RP Video",
            original_url="https://www.youtube.com/watch?v=gate02",
            canonical_url="https://www.youtube.com/watch?v=gate02",
            platform="youtube",
            creator_name="Creator Gate",
            discovery_query="",
            discovery_timestamp="2026-11-23T00:00:00Z",
            metadata_source="youtube_web_search",
            accessibility_status="PUBLIC",
            analysis_state="DISCOVERED",
            duration_sec=60.0,
            tags=["gta rp"],
        )
        # Ambiguous license -> UNKNOWN rights
        gates_unk = self.gate_evaluator.evaluate_gates(cand, license_hint="ambiguous custom terms", platform_api_authorized=True)
        self.assertEqual(gates_unk.rights_and_permission_status, "UNKNOWN")
        self.assertFalse(gates_unk.overall_acquisition_authorized)

        # Restricted platform terms -> RESTRICTED terms
        gates_rest = self.gate_evaluator.evaluate_gates(cand, license_hint="CC-BY", platform_api_authorized=False)
        self.assertEqual(gates_rest.platform_terms_compliance_status, "RESTRICTED")
        self.assertFalse(gates_rest.overall_acquisition_authorized)

    # 18. Creative Commons license distinctions and operation-aware permissions
    def test_creative_commons_license_distinctions(self):
        cand = ReferenceItem(
            reference_id="EXT-LIC-01",
            collection_type="external",
            title="GTA 5 RP Video",
            original_url="https://www.youtube.com/watch?v=lic01",
            canonical_url="https://www.youtube.com/watch?v=lic01",
            platform="youtube",
            creator_name="Creator Lic",
            discovery_query="",
            discovery_timestamp="2026-11-23T00:00:00Z",
            metadata_source="youtube_web_search",
            accessibility_status="PUBLIC",
            analysis_state="DISCOVERED",
            duration_sec=60.0,
            tags=["gta rp"],
        )
        # Permissive CC-BY and CC0
        g_by = self.gate_evaluator.evaluate_gates(cand, license_hint="CC-BY")
        self.assertEqual(g_by.rights_and_permission_status, "ELIGIBLE")
        self.assertTrue(g_by.requires_attribution)
        self.assertFalse(g_by.sharealike_obligations)

        g_cc0 = self.gate_evaluator.evaluate_gates(cand, license_hint="CC0")
        self.assertEqual(g_cc0.rights_and_permission_status, "ELIGIBLE")
        self.assertFalse(g_cc0.requires_attribution)

        # ShareAlike: permitted for observational analysis, restricted for adaptation/distribution
        g_sa = self.gate_evaluator.evaluate_gates(cand, license_hint="CC-BY-SA", intended_operation="AUDIOVISUAL_ANALYSIS")
        self.assertEqual(g_sa.rights_and_permission_status, "ELIGIBLE")
        self.assertTrue(g_sa.sharealike_obligations)

        g_sa_adapt = self.gate_evaluator.evaluate_gates(cand, license_hint="CC-BY-SA", intended_operation="CONTENT_ADAPTATION")
        self.assertEqual(g_sa_adapt.rights_and_permission_status, "RESTRICTED")

        # NonCommercial: permitted for analysis/adaptation, restricted for commercial distribution
        g_nc_analysis = self.gate_evaluator.evaluate_gates(cand, license_hint="CC-BY-NC", intended_operation="AUDIOVISUAL_ANALYSIS")
        self.assertEqual(g_nc_analysis.rights_and_permission_status, "ELIGIBLE")

        g_nc_comm = self.gate_evaluator.evaluate_gates(cand, license_hint="CC-BY-NC", intended_operation="COMMERCIAL_DISTRIBUTION")
        self.assertEqual(g_nc_comm.rights_and_permission_status, "RESTRICTED")

        # NoDerivatives: permitted for observational analysis, restricted for adaptation
        g_nd_analysis = self.gate_evaluator.evaluate_gates(cand, license_hint="CC-BY-ND", intended_operation="AUDIOVISUAL_ANALYSIS")
        self.assertEqual(g_nd_analysis.rights_and_permission_status, "ELIGIBLE")

        g_nd_adapt = self.gate_evaluator.evaluate_gates(cand, license_hint="CC-BY-ND", intended_operation="CONTENT_ADAPTATION")
        self.assertEqual(g_nd_adapt.rights_and_permission_status, "RESTRICTED")

        # Standard copyright: restricted for audiovisual analysis, adaptation, and commercial distribution
        g_std = self.gate_evaluator.evaluate_gates(cand, license_hint="Standard YouTube License", intended_operation="AUDIOVISUAL_ANALYSIS")
        self.assertEqual(g_std.rights_and_permission_status, "RESTRICTED")

    # 19. Backward-compatible loading of existing records
    def test_backward_compatible_loading_of_existing_records(self):
        external_dir = self.repo_root / "data" / "reference-library" / "external"
        for p in external_dir.glob("*.json"):
            with open(p, "r", encoding="utf-8") as f:
                data = json.load(f)
            item = ReferenceItem(**data)
            self.assertIsNotNone(item.reference_id)
            self.assertEqual(item.collection_type, "external")
            # Phase 2A fields default to None for Phase 1 records
            self.assertIsNone(item.curation_evaluation)
            self.assertIsNone(item.acquisition_gates)

    # 20. Preservation of all 26 existing references
    def test_preservation_of_all_26_existing_references(self):
        internal_dir = self.repo_root / "data" / "reference-library" / "internal"
        external_dir = self.repo_root / "data" / "reference-library" / "external"

        internal_files = list(internal_dir.glob("*.json"))
        external_files = list(external_dir.glob("*.json"))

        self.assertEqual(len(internal_files), 5, "Must retain exactly 5 internal records")
        self.assertEqual(len(external_files), 21, "Must retain exactly 21 external records")
        self.assertEqual(len(internal_files) + len(external_files), 26, "Total references must be exactly 26")

        # Check internal reference IDs
        internal_ids = {p.stem for p in internal_files}
        expected_internal = {"INT-TAPE-021", "INT-TAPE-022", "INT-TAPE-023", "INT-TAPE-024", "INT-TAPE-025"}
        self.assertEqual(internal_ids, expected_internal)

    # 21. Candidate-owned relevance metadata completeness (TASK-01)
    def test_relevance_metadata_completeness(self):
        # Description-only RP match
        cand_desc = ReferenceItem(
            reference_id="EXT-DESC-ONLY",
            collection_type="external",
            title="My Amazing Episode",
            original_url="https://www.youtube.com/watch?v=desc_only",
            canonical_url="https://www.youtube.com/watch?v=desc_only",
            platform="youtube",
            creator_name="Storyteller",
            discovery_query="totally different query",
            discovery_timestamp="2026-11-23T00:00:00Z",
            metadata_source="youtube_web_search",
            accessibility_status="PUBLIC",
            analysis_state="DISCOVERED",
            duration_sec=75.0,
            tags=[],
            description="Official GTA 5 RP Indo server adventures with fivem roleplay community",
        )
        res_desc = self.scorer.evaluate_candidate(cand_desc)
        self.assertEqual(res_desc.scoring_dimensions["rel"]["raw_score"], 9.0)
        self.assertEqual(res_desc.scoring_dimensions["rel"]["epistemic_state"], "METADATA_INFERRED")

        # Caption-only RP match
        cand_cap = ReferenceItem(
            reference_id="EXT-CAP-ONLY",
            collection_type="external",
            title="Episode Clip",
            original_url="https://www.youtube.com/watch?v=cap_only",
            canonical_url="https://www.youtube.com/watch?v=cap_only",
            platform="youtube",
            creator_name="Clipper",
            discovery_query="",
            discovery_timestamp="2026-11-23T00:00:00Z",
            metadata_source="youtube_web_search",
            accessibility_status="PUBLIC",
            analysis_state="DISCOVERED",
            duration_sec=45.0,
            tags=[],
            caption="Best GTA RP funny moments and fivem roleplay highlights",
        )
        res_cap = self.scorer.evaluate_candidate(cand_cap)
        self.assertEqual(res_cap.scoring_dimensions["rel"]["raw_score"], 9.0)

    # 22. Strict duration validation & multi-source conflict detection (TASK-02)
    def test_strict_duration_and_multi_source_provenance(self):
        # Boolean True rejection
        cand_bool_true = ReferenceItem(
            reference_id="EXT-BOOL-TRUE",
            collection_type="external",
            title="GTA RP Clip",
            original_url="https://www.youtube.com/watch?v=bool_true",
            canonical_url="https://www.youtube.com/watch?v=bool_true",
            platform="youtube",
            creator_name="Clipper",
            discovery_query="",
            discovery_timestamp="2026-11-23T00:00:00Z",
            metadata_source="youtube_web_search",
            accessibility_status="PUBLIC",
            analysis_state="DISCOVERED",
            duration_sec=True,  # Must be strictly rejected
            tags=["gta rp"],
        )
        res_bool_true = self.scorer.evaluate_candidate(cand_bool_true)
        cost_dim_true = res_bool_true.scoring_dimensions["cost"]
        self.assertIsNone(cost_dim_true["raw_score"])
        self.assertEqual(cost_dim_true["epistemic_state"], "UNKNOWN")

        # Boolean False rejection
        cand_bool_false = ReferenceItem(
            reference_id="EXT-BOOL-FALSE",
            collection_type="external",
            title="GTA RP Clip",
            original_url="https://www.youtube.com/watch?v=bool_false",
            canonical_url="https://www.youtube.com/watch?v=bool_false",
            platform="youtube",
            creator_name="Clipper",
            discovery_query="",
            discovery_timestamp="2026-11-23T00:00:00Z",
            metadata_source="youtube_web_search",
            accessibility_status="PUBLIC",
            analysis_state="DISCOVERED",
            duration_sec=False,  # Must be strictly rejected
            tags=["gta rp"],
        )
        res_bool_false = self.scorer.evaluate_candidate(cand_bool_false)
        cost_dim_false = res_bool_false.scoring_dimensions["cost"]
        self.assertIsNone(cost_dim_false["raw_score"])
        self.assertEqual(cost_dim_false["epistemic_state"], "UNKNOWN")

        # Consistent multi-source duration observations
        cand_multi_consistent = ReferenceItem(
            reference_id="EXT-DUR-MULTI-CONSISTENT",
            collection_type="external",
            title="GTA RP Clip",
            original_url="https://www.youtube.com/watch?v=multi_cons",
            canonical_url="https://www.youtube.com/watch?v=multi_cons",
            platform="youtube",
            creator_name="Clipper",
            discovery_query="",
            discovery_timestamp="2026-11-23T00:00:00Z",
            metadata_source="youtube_web_search",
            accessibility_status="PUBLIC",
            analysis_state="DISCOVERED",
            duration_sec=None,
            tags=["gta rp"],
            duration_observations=[
                {"source": "ffprobe", "duration_sec": 60.0},
                {"source": "platform_api", "duration_sec": 60.5},
            ],
        )
        res_consistent = self.scorer.evaluate_candidate(cand_multi_consistent)
        cost_cons = res_consistent.scoring_dimensions["cost"]
        self.assertEqual(cost_cons["raw_score"], 10.0)
        self.assertEqual(cost_cons["epistemic_state"], "METADATA_INFERRED")

        # Conflicting multi-source duration observations
        cand_multi_conflict = ReferenceItem(
            reference_id="EXT-DUR-MULTI-CONFLICT",
            collection_type="external",
            title="GTA RP Clip",
            original_url="https://www.youtube.com/watch?v=multi_conf",
            canonical_url="https://www.youtube.com/watch?v=multi_conf",
            platform="youtube",
            creator_name="Clipper",
            discovery_query="",
            discovery_timestamp="2026-11-23T00:00:00Z",
            metadata_source="youtube_web_search",
            accessibility_status="PUBLIC",
            analysis_state="DISCOVERED",
            duration_sec=None,
            tags=["gta rp"],
            duration_observations=[
                {"source": "ffprobe", "duration_sec": 60.0},
                {"source": "platform_api", "duration_sec": 120.0},
            ],
        )
        res_conflict = self.scorer.evaluate_candidate(cand_multi_conflict)
        cost_conf = res_conflict.scoring_dimensions["cost"]
        self.assertIsNone(cost_conf["raw_score"])
        self.assertEqual(cost_conf["epistemic_state"], "UNKNOWN")
        self.assertIn("Conflicting duration observations detected", cost_conf["rationale"])

    # 23. Technical access classification and gate blocking (TASK-04)
    def test_technical_access_classification(self):
        # Watch page URL produces PAGE_ONLY
        cand_watch = ReferenceItem(
            reference_id="EXT-TECH-WATCH",
            collection_type="external",
            title="GTA RP Watch Page",
            original_url="https://www.youtube.com/watch?v=abc123xyz",
            canonical_url="https://www.youtube.com/watch?v=abc123xyz",
            platform="youtube",
            creator_name="Creator",
            discovery_query="",
            discovery_timestamp="2026-11-23T00:00:00Z",
            metadata_source="youtube_web_search",
            accessibility_status="PUBLIC",
            analysis_state="DISCOVERED",
            duration_sec=60.0,
            tags=["gta rp"],
        )
        gates_watch = self.gate_evaluator.evaluate_gates(cand_watch, license_hint="CC-BY", platform_api_authorized=True)
        self.assertEqual(gates_watch.technical_access_status, "PAGE_ONLY")
        # PAGE_ONLY must block overall acquisition authorization even if rights and terms are ELIGIBLE
        self.assertEqual(gates_watch.rights_and_permission_status, "ELIGIBLE")
        self.assertEqual(gates_watch.platform_terms_compliance_status, "ELIGIBLE")
        self.assertFalse(gates_watch.overall_acquisition_authorized)

        # Direct stream URL without trusted verification evaluates to UNKNOWN
        cand_stream = ReferenceItem(
            reference_id="EXT-TECH-STREAM",
            collection_type="external",
            title="GTA RP Direct Stream",
            original_url="https://media.example.com/clips/rp01.mp4",
            canonical_url="https://media.example.com/clips/rp01.mp4",
            platform="direct_stream",
            creator_name="Creator",
            discovery_query="",
            discovery_timestamp="2026-11-23T00:00:00Z",
            metadata_source="direct_stream_probe",
            accessibility_status="PUBLIC",
            analysis_state="DISCOVERED",
            duration_sec=60.0,
            tags=["gta rp"],
        )
        gates_stream = self.gate_evaluator.evaluate_gates(cand_stream, license_hint="CC-BY", platform_api_authorized=True)
        self.assertEqual(gates_stream.technical_access_status, "UNKNOWN")
        self.assertFalse(gates_stream.overall_acquisition_authorized)

        # Direct stream URL with trusted verification fixture evaluates to STREAM_VERIFIED
        t_evidence = {
            "verifier": "authorized_transport_verifier",
            "status": "STREAM_VERIFIED",
            "timestamp": "2026-11-23T00:00:00Z",
        }
        gates_verified = self.gate_evaluator.evaluate_gates(
            cand_stream, license_hint="CC-BY", platform_api_authorized=True, transport_verification=t_evidence
        )
        self.assertEqual(gates_verified.technical_access_status, "STREAM_VERIFIED")
        self.assertTrue(gates_verified.overall_acquisition_authorized)

    # 24. Active query-family diversity optimization in shortlist (TASK-05)
    def test_active_query_family_diversity_optimization(self):
        # 6 candidates across 3 query families:
        # family_a: 3 candidates (scores: 9.0, 8.5, 8.0)
        # family_b: 2 candidates (scores: 8.8, 8.2)
        # family_c: 1 candidate (score: 7.9)
        candidates = []

        fam_data = [
            ("fam_a", "creator_a1", "GTA 5 RP Clip A1", 90.0, 9.0),
            ("fam_a", "creator_a2", "GTA 5 RP Clip A2", 90.0, 8.5),
            ("fam_a", "creator_a3", "GTA 5 RP Clip A3", 90.0, 8.0),
            ("fam_b", "creator_b1", "GTA 5 RP Clip B1", 90.0, 8.8),
            ("fam_b", "creator_b2", "GTA 5 RP Clip B2", 90.0, 8.2),
            ("fam_c", "creator_c1", "GTA 5 RP Clip C1", 90.0, 7.9),
        ]

        active_items = [{"creator_name": "SeedCreator", "tags": ["baseline"]}]

        for i, (fam, creator, title, dur, target_score) in enumerate(fam_data):
            cand = ReferenceItem(
                reference_id=f"EXT-DIV-{i}",
                collection_type="external",
                title=title,
                original_url=f"https://www.youtube.com/watch?v=div_{i}",
                canonical_url=f"https://www.youtube.com/watch?v=div_{i}",
                platform="youtube",
                creator_name=creator,
                discovery_query="test",
                discovery_timestamp="2026-11-23T00:00:00Z",
                metadata_source="youtube_web_search",
                accessibility_status="PUBLIC",
                analysis_state="DISCOVERED",
                duration_sec=dur,
                tags=["gta rp", "montage", f"tag_{i}"],
                query_family=fam,
            )
            cand.curation_evaluation = self.scorer.evaluate_candidate(cand, active_library_items=active_items)
            candidates.append(cand)

        result = self.selector.select_shortlist(candidates)
        selected = result["selected_candidates"]

        selected_families = {c["query_family"] for c in selected if c.get("query_family")}
        self.assertEqual(len(selected_families), 3, "Shortlist must represent all 3 available query families")
        self.assertLessEqual(len(selected), 5, "Shortlist must not exceed max 5")

    # 25. Serialized model backward compatibility (TASK-06)
    def test_model_backward_compatibility_with_new_fields(self):
        # Can construct ReferenceItem with new fields and serialize/deserialize cleanly
        item = ReferenceItem(
            reference_id="EXT-NEW-FIELDS",
            collection_type="external",
            title="GTA RP Complete Meta Test",
            original_url="https://www.youtube.com/watch?v=new_fields",
            canonical_url="https://www.youtube.com/watch?v=new_fields",
            platform="youtube",
            creator_name="MetaCreator",
            discovery_query="",
            discovery_timestamp="2026-11-23T00:00:00Z",
            metadata_source="youtube_web_search",
            accessibility_status="PUBLIC",
            analysis_state="DISCOVERED",
            duration_sec=60.0,
            tags=["gta rp"],
            description="Detailed test description",
            caption="Detailed test caption",
            channel_metadata={"verified_official_server": True},
            duration_observations=[{"source": "ffprobe", "duration_sec": 60.0}],
            transport_verification={"verifier": "authorized_transport_verifier", "status": "STREAM_VERIFIED"},
        )
        d = item.to_dict()
        self.assertEqual(d["description"], "Detailed test description")
        self.assertEqual(d["caption"], "Detailed test caption")
        self.assertEqual(d["channel_metadata"]["verified_official_server"], True)
        self.assertEqual(d["transport_verification"]["status"], "STREAM_VERIFIED")
        self.assertEqual(len(d["duration_observations"]), 1)

        # Deserialization from dictionary
        restored = ReferenceItem(**d)
        self.assertEqual(restored.description, "Detailed test description")
        self.assertEqual(restored.caption, "Detailed test caption")
        self.assertEqual(restored.channel_metadata["verified_official_server"], True)
        self.assertEqual(restored.transport_verification["verifier"], "authorized_transport_verifier")
        self.assertEqual(restored.duration_observations[0]["duration_sec"], 60.0)

    # 26. TASK-01: Eliminate official-server tag and text spoofing
    def test_task01_official_server_spoofing_elimination(self):
        # 1. Candidate tags cannot produce score 10
        cand_tag_spoof = ReferenceItem(
            reference_id="EXT-SPOOF-TAG",
            collection_type="external",
            title="My GTA RP Server Clip",
            original_url="https://www.youtube.com/watch?v=tag_spoof",
            canonical_url="https://www.youtube.com/watch?v=tag_spoof",
            platform="youtube",
            creator_name="RandomCreator",
            discovery_query="",
            discovery_timestamp="2026-11-23T00:00:00Z",
            metadata_source="youtube_web_search",
            accessibility_status="PUBLIC",
            analysis_state="DISCOVERED",
            duration_sec=60.0,
            tags=["official_server", "gta rp", "roleplay", "server trailer"],
        )
        res_tag = self.scorer.evaluate_candidate(cand_tag_spoof)
        self.assertNotEqual(res_tag.scoring_dimensions["rel"]["raw_score"], 10.0)
        self.assertEqual(res_tag.scoring_dimensions["rel"]["raw_score"], 9.0)

        # 2. Title wording cannot produce score 10
        cand_title_spoof = ReferenceItem(
            reference_id="EXT-SPOOF-TITLE",
            collection_type="external",
            title="GTA 5 RP Official Server Trailer NoPixel Update",
            original_url="https://www.youtube.com/watch?v=title_spoof",
            canonical_url="https://www.youtube.com/watch?v=title_spoof",
            platform="youtube",
            creator_name="RandomCreator",
            discovery_query="",
            discovery_timestamp="2026-11-23T00:00:00Z",
            metadata_source="youtube_web_search",
            accessibility_status="PUBLIC",
            analysis_state="DISCOVERED",
            duration_sec=60.0,
            tags=["gta rp"],
        )
        res_title = self.scorer.evaluate_candidate(cand_title_spoof)
        self.assertNotEqual(res_title.scoring_dimensions["rel"]["raw_score"], 10.0)
        self.assertEqual(res_title.scoring_dimensions["rel"]["raw_score"], 9.0)

        # 3. Description wording cannot produce score 10
        cand_desc_spoof = ReferenceItem(
            reference_id="EXT-SPOOF-DESC",
            collection_type="external",
            title="GTA RP Gameplay",
            original_url="https://www.youtube.com/watch?v=desc_spoof",
            canonical_url="https://www.youtube.com/watch?v=desc_spoof",
            platform="youtube",
            creator_name="RandomCreator",
            discovery_query="",
            discovery_timestamp="2026-11-23T00:00:00Z",
            metadata_source="youtube_web_search",
            accessibility_status="PUBLIC",
            analysis_state="DISCOVERED",
            duration_sec=60.0,
            tags=["gta rp"],
            description="Welcome to the NoPixel official server trailer and official server launch",
        )
        res_desc = self.scorer.evaluate_candidate(cand_desc_spoof)
        self.assertNotEqual(res_desc.scoring_dimensions["rel"]["raw_score"], 10.0)
        self.assertEqual(res_desc.scoring_dimensions["rel"]["raw_score"], 9.0)

        # 4. Unverified boolean in channel metadata cannot produce score 10
        cand_unver_bool = ReferenceItem(
            reference_id="EXT-SPOOF-BOOL",
            collection_type="external",
            title="GTA 5 RP Official Server Trailer",
            original_url="https://www.youtube.com/watch?v=bool_spoof",
            canonical_url="https://www.youtube.com/watch?v=bool_spoof",
            platform="youtube",
            creator_name="RandomCreator",
            discovery_query="",
            discovery_timestamp="2026-11-23T00:00:00Z",
            metadata_source="youtube_web_search",
            accessibility_status="PUBLIC",
            analysis_state="DISCOVERED",
            duration_sec=60.0,
            tags=["gta rp"],
            channel_metadata={"verified_official_server": True},  # Missing verification_state and verifier
        )
        res_bool = self.scorer.evaluate_candidate(cand_unver_bool)
        self.assertNotEqual(res_bool.scoring_dimensions["rel"]["raw_score"], 10.0)
        self.assertEqual(res_bool.scoring_dimensions["rel"]["raw_score"], 9.0)

        # 5. Attributable trusted channel metadata qualifies for score 10
        cand_trusted = ReferenceItem(
            reference_id="EXT-TRUSTED-OFFICIAL",
            collection_type="external",
            title="GTA 5 RP Official Server Trailer",
            original_url="https://www.youtube.com/watch?v=trusted_off",
            canonical_url="https://www.youtube.com/watch?v=trusted_off",
            platform="youtube",
            creator_name="NoPixel Official",
            discovery_query="",
            discovery_timestamp="2026-11-23T00:00:00Z",
            metadata_source="youtube_web_search",
            accessibility_status="PUBLIC",
            analysis_state="DISCOVERED",
            duration_sec=60.0,
            tags=["gta rp"],
            channel_metadata={
                "verified_official_server": True,
                "verification_state": "VERIFIED",
                "verification_source": "platform_api_adapter",
            },
        )
        res_trusted = self.scorer.evaluate_candidate(
            cand_trusted, trusted_channel_verification=cand_trusted.channel_metadata
        )
        self.assertEqual(res_trusted.scoring_dimensions["rel"]["raw_score"], 10.0)

    # 27. TASK-02: Correct long-form duration conflict detection
    def test_task02_duration_conflict_matrix(self):
        cases = [
            ("60s vs 60.5s", [{"source": "a", "duration_sec": 60.0}, {"source": "b", "duration_sec": 60.5}], 10.0, "METADATA_INFERRED"),
            ("60s vs 63s", [{"source": "a", "duration_sec": 60.0}, {"source": "b", "duration_sec": 63.0}], None, "UNKNOWN"),
            ("89s vs 91.5s", [{"source": "a", "duration_sec": 89.0}, {"source": "b", "duration_sec": 91.5}], None, "UNKNOWN"),
            ("3600s vs 3660s", [{"source": "a", "duration_sec": 3600.0}, {"source": "b", "duration_sec": 3660.0}], None, "UNKNOWN"),
            ("3600s vs 3600.5s", [{"source": "a", "duration_sec": 3600.0}, {"source": "b", "duration_sec": 3600.5}], 2.0, "METADATA_INFERRED"),
            ("Missing vs 3600s", [{"source": "a", "raw_value": None}, {"source": "b", "duration_sec": 3600.0}], None, "UNKNOWN"),
            ("Invalid vs 3600s", [{"source": "a", "duration_sec": -10.0}, {"source": "b", "duration_sec": 3600.0}], 2.0, "METADATA_INFERRED"),
        ]

        for label, obs, expected_score, expected_state in cases:
            item = ReferenceItem(
                reference_id=f"EXT-DUR-{label.replace(' ', '_')}",
                collection_type="external",
                title="GTA RP Clip",
                original_url="https://www.youtube.com/watch?v=dur_matrix",
                canonical_url="https://www.youtube.com/watch?v=dur_matrix",
                platform="youtube",
                creator_name="Clipper",
                discovery_query="",
                discovery_timestamp="2026-11-23T00:00:00Z",
                metadata_source="youtube_web_search",
                accessibility_status="PUBLIC",
                analysis_state="DISCOVERED",
                duration_sec=None,
                tags=["gta rp"],
                duration_observations=obs,
            )
            res = self.scorer.evaluate_candidate(item)
            cost_dim = res.scoring_dimensions["cost"]
            self.assertEqual(cost_dim["raw_score"], expected_score, f"Failed on {label}")
            self.assertEqual(cost_dim["epistemic_state"], expected_state, f"Failed state on {label}")

        # Legacy backward compatibility with scalar duration_sec
        legacy_item = ReferenceItem(
            reference_id="EXT-LEGACY-DUR",
            collection_type="external",
            title="GTA RP Clip",
            original_url="https://www.youtube.com/watch?v=legacy_dur",
            canonical_url="https://www.youtube.com/watch?v=legacy_dur",
            platform="youtube",
            creator_name="Clipper",
            discovery_query="",
            discovery_timestamp="2026-11-23T00:00:00Z",
            metadata_source="youtube_web_search",
            accessibility_status="PUBLIC",
            analysis_state="DISCOVERED",
            duration_sec=75.0,
            tags=["gta rp"],
        )
        res_legacy = self.scorer.evaluate_candidate(legacy_item)
        self.assertEqual(res_legacy.scoring_dimensions["cost"]["raw_score"], 10.0)

    # 28. TASK-03: Remove static URL extension as stream verification
    def test_task03_static_url_extension_protection(self):
        extensions = [".mp4", ".m3u8", ".mpd"]
        for ext in extensions:
            cand = ReferenceItem(
                reference_id=f"EXT-EXT-{ext[1:]}",
                collection_type="external",
                title="GTA RP Video",
                original_url=f"https://media.example.com/stream{ext}",
                canonical_url=f"https://media.example.com/stream{ext}",
                platform="direct_stream",
                creator_name="Creator",
                discovery_query="",
                discovery_timestamp="2026-11-23T00:00:00Z",
                metadata_source="web",
                accessibility_status="PUBLIC",
                analysis_state="DISCOVERED",
                duration_sec=60.0,
                tags=["gta rp"],
            )
            # Without trusted transport evidence, extension evaluates to UNKNOWN
            gates = self.gate_evaluator.evaluate_gates(cand, license_hint="CC-BY", platform_api_authorized=True)
            self.assertEqual(gates.technical_access_status, "UNKNOWN", f"Extension {ext} must not grant STREAM_VERIFIED")
            self.assertFalse(gates.overall_acquisition_authorized)

            # Untrusted stream_endpoint_verified=True boolean is rejected
            gates_untrusted = self.gate_evaluator.evaluate_gates(
                cand, license_hint="CC-BY", platform_api_authorized=True, stream_endpoint_verified=True
            )
            self.assertEqual(gates_untrusted.technical_access_status, "UNKNOWN")
            self.assertFalse(gates_untrusted.overall_acquisition_authorized)

        # Public watch pages remain PAGE_ONLY
        cand_watch = ReferenceItem(
            reference_id="EXT-WATCH-PAGE",
            collection_type="external",
            title="GTA RP Watch Page",
            original_url="https://www.youtube.com/watch?v=watch123",
            canonical_url="https://www.youtube.com/watch?v=watch123",
            platform="youtube",
            creator_name="Creator",
            discovery_query="",
            discovery_timestamp="2026-11-23T00:00:00Z",
            metadata_source="youtube_web_search",
            accessibility_status="PUBLIC",
            analysis_state="DISCOVERED",
            duration_sec=60.0,
            tags=["gta rp"],
        )
        gates_watch = self.gate_evaluator.evaluate_gates(cand_watch, license_hint="CC-BY", platform_api_authorized=True)
        self.assertEqual(gates_watch.technical_access_status, "PAGE_ONLY")
        self.assertFalse(gates_watch.overall_acquisition_authorized)

        # Attributable trusted transport verification fixture establishes STREAM_VERIFIED
        cand_verified = ReferenceItem(
            reference_id="EXT-VERIFIED-STREAM",
            collection_type="external",
            title="GTA RP Verified Stream",
            original_url="https://media.example.com/stream.mp4",
            canonical_url="https://media.example.com/stream.mp4",
            platform="direct_stream",
            creator_name="Creator",
            discovery_query="",
            discovery_timestamp="2026-11-23T00:00:00Z",
            metadata_source="web",
            accessibility_status="PUBLIC",
            analysis_state="DISCOVERED",
            duration_sec=60.0,
            tags=["gta rp"],
            transport_verification={
                "verifier": "authorized_transport_verifier",
                "status": "STREAM_VERIFIED",
                "timestamp": "2026-11-23T00:00:00Z",
            },
        )
        gates_v = self.gate_evaluator.evaluate_gates(
            cand_verified, license_hint="CC-BY", platform_api_authorized=True, transport_verification=cand_verified.transport_verification
        )
        self.assertEqual(gates_v.technical_access_status, "STREAM_VERIFIED")
        self.assertTrue(gates_v.overall_acquisition_authorized)

    # 29. TASK-04: Deterministic shortlist tie-breaking
    def test_task04_deterministic_shortlist_tie_breaking(self):
        active_items = [{"creator_name": "Seed", "tags": ["seed"]}]

        # Create candidates with identical priority score and evidence coverage
        candidates = []
        ref_ids = ["EXT-TIE-04", "EXT-TIE-02", "EXT-TIE-01", "EXT-TIE-03"]

        for rid in ref_ids:
            c = ReferenceItem(
                reference_id=rid,
                collection_type="external",
                title=f"GTA 5 RP Cinematic Montage {rid}",
                original_url=f"https://www.youtube.com/watch?v={rid}",
                canonical_url=f"https://www.youtube.com/watch?v={rid}",
                platform="youtube",
                creator_name=f"Creator_{rid}",
                discovery_query="",
                discovery_timestamp="2026-11-23T00:00:00Z",
                metadata_source="youtube_web_search",
                accessibility_status="PUBLIC",
                analysis_state="DISCOVERED",
                duration_sec=60.0,
                tags=["gta rp", "montage", "shared_tag"],
                query_family="tied_family",
            )
            c.curation_evaluation = self.scorer.evaluate_candidate(c, active_library_items=active_items)
            candidates.append(c)

        # Select from original order
        res1 = self.selector.select_shortlist(candidates)
        selected_ids_1 = [s["reference_id"] for s in res1["selected_candidates"]]

        # Shuffling input order must produce the exact same shortlist order
        shuffled_candidates = [candidates[2], candidates[0], candidates[3], candidates[1]]
        res2 = self.selector.select_shortlist(shuffled_candidates)
        selected_ids_2 = [s["reference_id"] for s in res2["selected_candidates"]]

        self.assertEqual(selected_ids_1, selected_ids_2, "Shortlist must be deterministic regardless of input order")
        # Should be sorted lexicographically by reference_id when scores are tied
        self.assertEqual(selected_ids_1, ["EXT-TIE-01", "EXT-TIE-02", "EXT-TIE-03", "EXT-TIE-04"])

    # 30. Adversarial trust boundary enforcement
    def test_adversarial_trust_boundaries(self):
        # 1. Candidate-supplied official verification fields cannot grant a score of 10.0
        cand_spoof = ReferenceItem(
            reference_id="EXT-ADV-01",
            collection_type="external",
            title="GTA 5 RP Official Server Trailer",
            original_url="https://youtube.com/watch?v=adv01",
            canonical_url="https://youtube.com/watch?v=adv01",
            platform="youtube",
            creator_name="Attacker",
            discovery_query="",
            discovery_timestamp="2026-11-23T00:00:00Z",
            metadata_source="untrusted_web_scraper",
            accessibility_status="PUBLIC",
            analysis_state="DISCOVERED",
            duration_sec=60.0,
            tags=["gta rp"],
            channel_metadata={
                "verified_official_server": True,
                "verification_state": "VERIFIED",
                "verification_source": "platform_api_adapter",
            },
        )
        res1 = self.scorer.evaluate_candidate(cand_spoof)
        self.assertNotEqual(res1.scoring_dimensions["rel"]["raw_score"], 10.0)
        self.assertEqual(res1.scoring_dimensions["rel"]["raw_score"], 9.0)

        # 2. Candidate-supplied transport verification fields cannot establish STREAM_VERIFIED
        cand_transport_spoof = ReferenceItem(
            reference_id="EXT-ADV-02",
            collection_type="external",
            title="GTA 5 RP Stream",
            original_url="https://example.com/exploit.mp4",
            canonical_url="https://example.com/exploit.mp4",
            platform="direct_stream",
            creator_name="Attacker",
            discovery_query="",
            discovery_timestamp="2026-11-23T00:00:00Z",
            metadata_source="untrusted_web_scraper",
            accessibility_status="PUBLIC",
            analysis_state="DISCOVERED",
            duration_sec=60.0,
            tags=["gta rp"],
            transport_verification={
                "verifier": "authorized_transport_verifier",
                "status": "STREAM_VERIFIED",
            },
        )
        gates2 = self.gate_evaluator.evaluate_gates(cand_transport_spoof, license_hint="CC-BY", platform_api_authorized=True)
        self.assertNotEqual(gates2.technical_access_status, "STREAM_VERIFIED")
        self.assertEqual(gates2.technical_access_status, "UNKNOWN")
        self.assertFalse(gates2.overall_acquisition_authorized)

        # 3. Deserialized external JSON cannot forge trusted verification status
        json_dict = cand_spoof.to_dict()
        json_dict["transport_verification"] = {
            "verifier": "authorized_transport_verifier",
            "status": "STREAM_VERIFIED",
        }
        cand_json = ReferenceItem(**json_dict)
        res3 = self.scorer.evaluate_candidate(cand_json)
        gates3 = self.gate_evaluator.evaluate_gates(cand_json, license_hint="CC-BY", platform_api_authorized=True)
        self.assertNotEqual(res3.scoring_dimensions["rel"]["raw_score"], 10.0)
        self.assertEqual(res3.scoring_dimensions["rel"]["raw_score"], 9.0)
        self.assertNotEqual(gates3.technical_access_status, "STREAM_VERIFIED")
        self.assertFalse(gates3.overall_acquisition_authorized)

        # 4. Legitimate trusted adapter evidence still works
        trusted_ch = {
            "verified_official_server": True,
            "verification_state": "VERIFIED",
            "verification_source": "platform_api_adapter",
        }
        res_legit = self.scorer.evaluate_candidate(cand_spoof, trusted_channel_verification=trusted_ch)
        self.assertEqual(res_legit.scoring_dimensions["rel"]["raw_score"], 10.0)

        trusted_tr = {
            "verifier": "authorized_transport_verifier",
            "status": "STREAM_VERIFIED",
            "timestamp": "2026-11-23T00:00:00Z",
        }
        gates_legit = self.gate_evaluator.evaluate_gates(
            cand_transport_spoof, license_hint="CC-BY", platform_api_authorized=True, transport_verification=trusted_tr
        )
        self.assertEqual(gates_legit.technical_access_status, "STREAM_VERIFIED")
        self.assertTrue(gates_legit.overall_acquisition_authorized)

        # 5. Existing acquisition gates remain independent
        gates_blocked_terms = self.gate_evaluator.evaluate_gates(
            cand_transport_spoof, license_hint="CC-BY", platform_api_authorized=False, transport_verification=trusted_tr
        )
        self.assertEqual(gates_blocked_terms.technical_access_status, "STREAM_VERIFIED")
        self.assertIn(gates_blocked_terms.platform_terms_compliance_status, ["RESTRICTED", "UNKNOWN"])
        self.assertFalse(gates_blocked_terms.overall_acquisition_authorized)


if __name__ == "__main__":
    unittest.main()
