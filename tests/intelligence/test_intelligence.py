"""
SIDE Intelligence Subsystem Test Suite (V1.1.0)
Unit and integration tests for Phase 1: Reference Discovery,
Canonicalization, Ranking, Pacing Metrics, Quarantine, and Library Persistence.
"""

import os
import io
import sys
import json
import tempfile
import unittest
from unittest.mock import patch, MagicMock
from pathlib import Path

# Ensure repository root is on sys.path
BASE_DIR = Path(__file__).resolve().parent.parent.parent
if str(BASE_DIR) not in sys.path:
    sys.path.insert(0, str(BASE_DIR))

from scripts.intelligence.models import (
    VideoMetadata,
    ShotBoundary,
    PacingMetrics,
    EvaluationScores,
    ReferenceItem,
)
from scripts.intelligence.pacing_analyzer import PacingAnalyzer
from scripts.intelligence.evaluator import ReferenceEvaluator
from scripts.intelligence.discovery_engine import (
    URLCanonicalizer,
    OEmbedMetadataResolver,
    YouTubeWebSearchProvider,
    DiscoveryEngine,
)
from scripts.intelligence.library_manager import LibraryManager


class TestIntelligenceSubsystem(unittest.TestCase):

    def setUp(self):
        self.temp_dir = tempfile.TemporaryDirectory()
        self.temp_path = Path(self.temp_dir.name)
        self.internal_dir = self.temp_path / "internal"
        self.external_dir = self.temp_path / "external"
        self.index_dir = self.temp_path / "index"
        self.out_dir = self.temp_path / "out"

        self.internal_dir.mkdir(parents=True)
        self.external_dir.mkdir(parents=True)
        self.index_dir.mkdir(parents=True)
        self.out_dir.mkdir(parents=True)

        self.evaluator = ReferenceEvaluator()
        self.canonicalizer = URLCanonicalizer()
        self.engine = DiscoveryEngine(
            library_dir=self.external_dir,
            index_dir=self.index_dir,
        )

    def tearDown(self):
        self.temp_dir.cleanup()

    # 1. Canonical URL Handling
    def test_canonical_url_handling_youtube_watch(self):
        urls = [
            ("https://www.youtube.com/watch?v=vg9bbmLESLI&t=10s&feature=share", "https://www.youtube.com/watch?v=vg9bbmLESLI", "vg9bbmLESLI"),
            ("https://youtu.be/vg9bbmLESLI?si=abc123xyz", "https://www.youtube.com/watch?v=vg9bbmLESLI", "vg9bbmLESLI"),
            ("https://m.youtube.com/watch?v=vg9bbmLESLI&app=desktop", "https://www.youtube.com/watch?v=vg9bbmLESLI", "vg9bbmLESLI"),
        ]
        for raw, expected_canon, expected_id in urls:
            canon, plat, v_id = self.canonicalizer.canonicalize(raw)
            self.assertEqual(canon, expected_canon)
            self.assertEqual(plat, "youtube")
            self.assertEqual(v_id, expected_id)

    def test_canonical_url_handling_youtube_shorts(self):
        raw = "https://youtube.com/shorts/x5zA_JpXkTk?feature=share"
        canon, plat, v_id = self.canonicalizer.canonicalize(raw)
        self.assertEqual(canon, "https://www.youtube.com/shorts/x5zA_JpXkTk")
        self.assertEqual(plat, "youtube_shorts")
        self.assertEqual(v_id, "x5zA_JpXkTk")

    def test_canonical_url_handling_tiktok(self):
        raw = "https://www.tiktok.com/@gtarp_edits/video/719283746592817283?is_from_webapp=1"
        canon, plat, v_id = self.canonicalizer.canonicalize(raw)
        self.assertEqual(canon, "https://www.tiktok.com/@gtarp_edits/video/719283746592817283")
        self.assertEqual(plat, "tiktok")
        self.assertEqual(v_id, "719283746592817283")

    # 2. Duplicate Detection
    def test_duplicate_detection(self):
        cand1 = {
            "url": "https://youtu.be/test_dup_001",
            "query": "GTA 5 RP cinematic edits",
            "title": "Initial Title",
            "creator": "Creator A",
            "duration": 45.0,
            "tags": ["cinematic", "tag1"],
        }
        cand2 = {
            "url": "https://www.youtube.com/watch?v=test_dup_001&feature=share",
            "query": "GTA RP action montage",
            "title": "Duplicate With Tracking",
            "creator": "Creator A",
            "duration": 45.0,
            "tags": ["cinematic", "tag2"],
        }
        res1 = self.engine.process_candidate(
            raw_url=cand1["url"],
            query=cand1["query"],
            title_hint=cand1["title"],
            creator_hint=cand1["creator"],
            duration_hint=cand1["duration"],
            tags=cand1["tags"],
        )
        res2 = self.engine.process_candidate(
            raw_url=cand2["url"],
            query=cand2["query"],
            title_hint=cand2["title"],
            creator_hint=cand2["creator"],
            duration_hint=cand2["duration"],
            tags=cand2["tags"],
        )
        self.assertEqual(res1.reference_id, res2.reference_id)
        # Verify only one file exists on disk
        external_files = list(self.external_dir.glob("*.json"))
        self.assertEqual(len(external_files), 1)

    # 3. Missing Metadata Handling
    def test_missing_metadata_handling(self):
        item = self.engine.process_candidate(
            raw_url="https://www.youtube.com/watch?v=nonexistent_dummy_999",
            query="GTA RP test",
        )
        self.assertIn("duration_sec", item.missing_fields)
        self.assertEqual(item.creator_name, "Unknown Creator")
        self.assertIn("creator_name", item.missing_fields)
        self.assertIsNotNone(item.evaluation)
        self.assertLessEqual(item.evaluation.evaluation_confidence, 0.85)

    # 4. Search Provenance
    def test_search_provenance(self):
        query_text = "GTA 5 RP Indonesian roleplay edits"
        item = self.engine.process_candidate(
            raw_url="https://www.youtube.com/watch?v=provenance_test_123",
            query=query_text,
            title_hint="Indonesian RP Video",
            creator_hint="IndoCreator",
            discovery_provider="youtube_web_search",
        )
        self.assertEqual(item.discovery_query, query_text)
        self.assertIsNotNone(item.discovery_timestamp)
        self.assertEqual(item.metadata_source, "youtube_web_search")

    # 5. Reference Ranking and Technique Score Withholding
    def test_reference_ranking_technique_withholding_when_unanalyzed(self):
        # Metadata-only reference without pacing_metrics: technique score MUST be withheld
        item = ReferenceItem(
            reference_id="TEST-REF-001",
            collection_type="external",
            title="GTA 5 RP Cinematic Chase Edit FiveM",
            original_url="https://www.youtube.com/watch?v=test_rank",
            canonical_url="https://www.youtube.com/watch?v=test_rank",
            platform="youtube",
            creator_name="TestCinematic",
            discovery_query="GTA 5 RP cinematic edits",
            discovery_timestamp="2026-11-22T00:00:00Z",
            metadata_source="youtube_web_search",
            accessibility_status="PUBLIC",
            analysis_state="METADATA_VERIFIED",
            duration_sec=42.0,
            tags=["cinematic", "police_chase", "fivem"],
        )
        scores = self.evaluator.evaluate(item)
        self.assertGreater(scores.content_relevance, 7.0)
        self.assertEqual(scores.content_relevance_tier, "METADATA_INFERRED")
        self.assertIsNone(scores.editing_technique_value)
        self.assertEqual(scores.editing_technique_tier, "NOT_ANALYZED")
        self.assertGreater(scores.technical_analyzability, 7.0)
        self.assertGreater(scores.composite_rank, 6.0)
        self.assertIn("editing_technique_value", scores.rationales)
        self.assertIn("withheld", scores.rationales["editing_technique_value"])

    def test_reference_ranking_technique_awarded_when_analyzed(self):
        # Reference with empirical pacing_metrics: technique score IS computed
        item = ReferenceItem(
            reference_id="TEST-REF-002",
            collection_type="external",
            title="GTA 5 RP Cinematic Edit Analyzed",
            original_url="https://www.youtube.com/watch?v=test_analyzed",
            canonical_url="https://www.youtube.com/watch?v=test_analyzed",
            platform="youtube",
            creator_name="TestCinematic",
            discovery_query="GTA 5 RP cinematic edits",
            discovery_timestamp="2026-11-22T00:00:00Z",
            metadata_source="youtube_web_search",
            accessibility_status="PUBLIC",
            analysis_state="ANALYZED",
            duration_sec=30.0,
            pacing_metrics=PacingMetrics(
                total_shots=10,
                asl_sec=3.0,
                median_shot_sec=2.8,
                min_shot_sec=1.5,
                max_shot_sec=4.5,
                std_shot_sec=0.8,
                cuts_per_minute=20.0,
                short_shot_ratio=0.2,
                long_shot_ratio=0.0,
                opening_3s_cuts=1,
                opening_10s_cuts=3,
                middle_rhythm_asl=3.0,
                ending_rhythm_asl=3.0,
            ),
        )
        scores = self.evaluator.evaluate(item)
        self.assertIsNotNone(scores.editing_technique_value)
        self.assertGreater(scores.editing_technique_value, 7.0)
        self.assertEqual(scores.editing_technique_tier, "OBSERVED")

    # 6. Platform Accessibility Failures
    def test_platform_accessibility_failures(self):
        res = OEmbedMetadataResolver.resolve_youtube("https://invalid-nonexistent-domain.xyz/test")
        self.assertIsNone(res)

    # 7. TikTok Empty oEmbed Rejection
    def test_tiktok_empty_oembed_rejection(self):
        empty_resp = io.BytesIO(b'{"title": "", "author_name": "", "html": "<blockquote class=\\"tiktok-embed\\"></blockquote>"}')
        mock_response = MagicMock()
        mock_response.status = 200
        mock_response.read.return_value = empty_resp.getvalue()
        mock_response.__enter__.return_value = mock_response

        with patch("urllib.request.urlopen", return_value=mock_response):
            result = OEmbedMetadataResolver.resolve_tiktok("https://www.tiktok.com/@fake/video/719283746592817283")
            self.assertIsNone(result)

    # 8. YouTube Web Search Parsing (Mock)
    def test_youtube_search_parsing_mock(self):
        provider = YouTubeWebSearchProvider()
        mock_yt_data = {
            "contents": {
                "twoColumnSearchResultsRenderer": {
                    "primaryContents": {
                        "sectionListRenderer": {
                            "contents": [
                                {
                                    "itemSectionRenderer": {
                                        "contents": [
                                            {
                                                "videoRenderer": {
                                                    "videoId": "mockVid123",
                                                    "title": {"runs": [{"text": "Mock GTA RP Video"}]},
                                                    "ownerText": {"runs": [{"text": "Mock Creator"}]},
                                                    "lengthText": {"simpleText": "1:45"},
                                                }
                                            }
                                        ]
                                    }
                                }
                            ]
                        }
                    }
                }
            }
        }
        mock_html = f"<html><body><script>var ytInitialData = {json.dumps(mock_yt_data)};</script></body></html>"
        mock_response = MagicMock()
        mock_response.status = 200
        mock_response.read.return_value = mock_html.encode("utf-8")
        mock_response.__enter__.return_value = mock_response

        with patch("urllib.request.urlopen", return_value=mock_response):
            candidates = provider.search("GTA RP mock query", max_results=5)
            self.assertEqual(len(candidates), 1)
            c = candidates[0]
            self.assertEqual(c["url"], "https://www.youtube.com/watch?v=mockVid123")
            self.assertEqual(c["title"], "Mock GTA RP Video")
            self.assertEqual(c["creator"], "Mock Creator")
            self.assertEqual(c["duration"], 105.0)
            self.assertEqual(c["provider"], "youtube_web_search")

    # 9. Duration String Parsing
    def test_duration_string_parsing(self):
        parse = YouTubeWebSearchProvider.parse_duration_to_seconds
        self.assertEqual(parse("45"), 45.0)
        self.assertEqual(parse("1:15"), 75.0)
        self.assertEqual(parse("14:23"), 863.0)
        self.assertEqual(parse("1:02:15"), 3735.0)
        self.assertIsNone(parse("N/A"))
        self.assertIsNone(parse(None))

    # 10. Quarantine Filtering in LibraryManager
    def test_quarantine_filtering_in_library_manager(self):
        active_item = {
            "reference_id": "EXT-YO-ACTIVE01",
            "collection_type": "external",
            "title": "Active Reference",
            "canonical_url": "https://www.youtube.com/watch?v=active01",
            "classification": "LIVE_DISCOVERED_AND_VERIFIED",
            "quarantine_status": "ACTIVE",
            "evaluation": {"composite_rank": 8.1},
        }
        quarantined_item = {
            "reference_id": "EXT-YO-QUARANTINED01",
            "collection_type": "external",
            "title": "Quarantined Reference",
            "canonical_url": "https://www.youtube.com/watch?v=AUZIYQ123",
            "classification": "INVALID_URL",
            "quarantine_status": "QUARANTINED",
            "quarantine_reason": "Invalid video ID",
            "evaluation": {"composite_rank": 0.0},
        }

        with open(self.external_dir / "EXT-YO-ACTIVE01.json", "w", encoding="utf-8") as f:
            json.dump(active_item, f)
        with open(self.external_dir / "EXT-YO-QUARANTINED01.json", "w", encoding="utf-8") as f:
            json.dump(quarantined_item, f)

        manager = LibraryManager(
            internal_dir=self.internal_dir,
            external_dir=self.external_dir,
            out_dir=self.out_dir,
        )

        active_list = manager.load_active_external()
        quarantined_list = manager.load_quarantined_external()

        self.assertEqual(len(active_list), 1)
        self.assertEqual(active_list[0]["reference_id"], "EXT-YO-ACTIVE01")

        self.assertEqual(len(quarantined_list), 1)
        self.assertEqual(quarantined_list[0]["reference_id"], "EXT-YO-QUARANTINED01")

        manifest = manager.generate_library_manifest()
        self.assertEqual(manifest["summary"]["external_active_count"], 1)
        self.assertEqual(manifest["summary"]["external_quarantined_count"], 1)
        self.assertEqual(manifest["summary"]["live_discovered_count"], 1)
        self.assertEqual(manifest["summary"]["invalid_url_quarantined_count"], 1)

    # 11. Quarantined Evaluation Scores
    def test_quarantined_evaluation_scores(self):
        item = ReferenceItem(
            reference_id="EXT-YO-AUZIYQ_BAD",
            collection_type="external",
            title="Invalid Reference",
            original_url="https://youtube.com/watch?v=AUZIYQ_BAD",
            canonical_url="https://www.youtube.com/watch?v=AUZIYQ_BAD",
            platform="youtube",
            creator_name="Unknown",
            discovery_query="test",
            discovery_timestamp="2026-11-22T00:00:00Z",
            metadata_source="search_index",
            accessibility_status="INVALID_URL",
            analysis_state="DISCOVERED",
            classification="INVALID_URL",
            quarantine_status="QUARANTINED",
            quarantine_reason="Invalid video ID from truncated search token",
        )
        scores = self.evaluator.evaluate(item)
        self.assertEqual(scores.composite_rank, 0.0)
        self.assertEqual(scores.content_relevance, 0.0)
        self.assertEqual(scores.content_relevance_tier, "UNVERIFIED")
        self.assertIsNone(scores.editing_technique_value)
        self.assertEqual(scores.editing_technique_tier, "NOT_ANALYZED")
        self.assertEqual(scores.technical_analyzability, 0.0)
        self.assertEqual(scores.source_accessibility, 0.0)
        self.assertEqual(scores.evaluation_confidence, 0.0)

    # 12. Classification Distinction
    def test_classification_distinction(self):
        item_pred = ReferenceItem(
            reference_id="EXT-YO-PRED",
            collection_type="external",
            title="Predefined Seed Reference",
            original_url="https://youtube.com/watch?v=pred",
            canonical_url="https://www.youtube.com/watch?v=pred",
            platform="youtube",
            creator_name="SeedCreator",
            discovery_query="GTA RP",
            discovery_timestamp="2026-11-22T00:00:00Z",
            metadata_source="youtube_oembed",
            accessibility_status="VERIFIED_PUBLIC",
            analysis_state="METADATA_VERIFIED",
            classification="PREDEFINED_URL_INGESTED",
            discovery_provider="predefined_seed",
        )
        item_live = ReferenceItem(
            reference_id="EXT-YO-LIVE",
            collection_type="external",
            title="Live Discovered Reference",
            original_url="https://youtube.com/watch?v=live",
            canonical_url="https://www.youtube.com/watch?v=live",
            platform="youtube",
            creator_name="LiveCreator",
            discovery_query="GTA RP",
            discovery_timestamp="2026-11-22T00:00:00Z",
            metadata_source="youtube_web_search",
            accessibility_status="VERIFIED_PUBLIC",
            analysis_state="METADATA_VERIFIED",
            classification="LIVE_DISCOVERED_AND_VERIFIED",
            discovery_provider="youtube_web_search",
        )
        self.assertEqual(item_pred.classification, "PREDEFINED_URL_INGESTED")
        self.assertEqual(item_live.classification, "LIVE_DISCOVERED_AND_VERIFIED")
        self.assertNotEqual(item_pred.discovery_provider, item_live.discovery_provider)

    # 13. Reference Library Persistence & Schema Validation
    def test_reference_library_persistence_and_schema(self):
        item = self.engine.process_candidate(
            raw_url="https://www.youtube.com/watch?v=persist_test_456",
            query="GTA RP storytelling",
            title_hint="Storytelling Episode 1",
            creator_hint="Storyteller",
            duration_hint=65.0,
            tags=["story", "drama"],
        )
        file_path = self.external_dir / f"{item.reference_id}.json"
        self.assertTrue(file_path.exists())

        with open(file_path, "r", encoding="utf-8") as f:
            data = json.load(f)

        required_keys = [
            "reference_id", "collection_type", "title", "original_url",
            "canonical_url", "platform", "creator_name", "discovery_query",
            "discovery_timestamp", "metadata_source", "accessibility_status",
            "analysis_state", "classification", "quarantine_status",
            "tags", "evaluation",
        ]
        for k in required_keys:
            self.assertIn(k, data, f"Missing required key: {k}")

    # 14. Source Hash Verification
    def test_source_hash_verification(self):
        test_file = self.temp_path / "dummy_video.dat"
        payload = b"SIDE_INTELLIGENCE_SYNTHETIC_DATA_PAYLOAD_12345"
        with open(test_file, "wb") as f:
            f.write(payload)

        calculated_hash = PacingAnalyzer.calculate_sha256(test_file)
        import hashlib
        expected_hash = hashlib.sha256(payload).hexdigest()
        self.assertEqual(calculated_hash, expected_hash)

    # 15. Exact Rational Frame-Rate Handling
    def test_exact_rational_frame_rate_handling(self):
        def parse_rational(r):
            if "/" in r:
                n, d = r.split("/")
                return float(n) / float(d) if float(d) != 0 else 30.0
            return float(r)

        self.assertAlmostEqual(parse_rational("60/1"), 60.0)
        self.assertAlmostEqual(parse_rational("30000/1001"), 29.97002997, places=4)
        self.assertAlmostEqual(parse_rational("24000/1001"), 23.97602398, places=4)
        self.assertEqual(parse_rational("0/0"), 30.0)

    # 16. Shot-Boundary Indexing & Pacing Metrics Calculation
    def test_pacing_metrics_calculation(self):
        shots = [
            ShotBoundary(index=1, start_sec=0.0, end_sec=1.5, duration_sec=1.5, start_frame=0, end_frame=45),
            ShotBoundary(index=2, start_sec=1.5, end_sec=5.0, duration_sec=3.5, start_frame=45, end_frame=150),
            ShotBoundary(index=3, start_sec=5.0, end_sec=11.0, duration_sec=6.0, start_frame=150, end_frame=330),
            ShotBoundary(index=4, start_sec=11.0, end_sec=15.0, duration_sec=4.0, start_frame=330, end_frame=450),
            ShotBoundary(index=5, start_sec=15.0, end_sec=20.0, duration_sec=5.0, start_frame=450, end_frame=600),
        ]
        metrics = PacingAnalyzer.compute_pacing_metrics(shots, 20.0)
        self.assertEqual(metrics.total_shots, 5)
        self.assertAlmostEqual(metrics.asl_sec, 4.0, places=2)
        self.assertEqual(metrics.min_shot_sec, 1.5)
        self.assertEqual(metrics.max_shot_sec, 6.0)
        self.assertEqual(metrics.median_shot_sec, 4.0)
        self.assertEqual(metrics.opening_3s_cuts, 1)
        self.assertEqual(metrics.opening_10s_cuts, 2)
        self.assertAlmostEqual(metrics.short_shot_ratio, 0.2)
        self.assertAlmostEqual(metrics.long_shot_ratio, 0.2)
        self.assertEqual(len(metrics.temporal_bins), 4)

    # 17. Deterministic Results
    def test_deterministic_results(self):
        shots = [
            ShotBoundary(index=1, start_sec=0.0, end_sec=2.0, duration_sec=2.0, start_frame=0, end_frame=60),
            ShotBoundary(index=2, start_sec=2.0, end_sec=6.0, duration_sec=4.0, start_frame=60, end_frame=180),
        ]
        m1 = PacingAnalyzer.compute_pacing_metrics(shots, 6.0)
        m2 = PacingAnalyzer.compute_pacing_metrics(shots, 6.0)
        self.assertEqual(m1.asl_sec, m2.asl_sec)
        self.assertEqual(m1.cuts_per_minute, m2.cuts_per_minute)
        self.assertEqual(m1.std_shot_sec, m2.std_shot_sec)

    # 18. Safe Reruns
    def test_safe_reruns(self):
        cand = {
            "url": "https://www.youtube.com/watch?v=safe_rerun_001",
            "query": "GTA RP test",
            "title": "Rerun Test",
            "creator": "Rerunner",
        }
        item1 = self.engine.process_candidate(cand["url"], cand["query"], title_hint=cand["title"], creator_hint=cand["creator"])
        item2 = self.engine.process_candidate(cand["url"], cand["query"], title_hint=cand["title"], creator_hint=cand["creator"])
        self.assertEqual(item1.reference_id, item2.reference_id)

    # 19. Separation Between Internal and External Collections
    def test_separation_between_internal_and_external_collections(self):
        int_file = self.internal_dir / "INT-TAPE-022.json"
        ext_file = self.external_dir / "EXT-YT-VGMLESLI.json"

        with open(int_file, "w", encoding="utf-8") as f:
            f.write(json.dumps({"reference_id": "INT-TAPE-022", "collection_type": "internal"}))

        with open(ext_file, "w", encoding="utf-8") as f:
            f.write(json.dumps({"reference_id": "EXT-YT-VGMLESLI", "collection_type": "external", "quarantine_status": "ACTIVE"}))

        manager = LibraryManager(
            internal_dir=self.internal_dir,
            external_dir=self.external_dir,
            out_dir=self.out_dir,
        )
        internals = manager.load_all_internal()
        externals = manager.load_all_external()

        self.assertEqual(len(internals), 1)
        self.assertEqual(len(externals), 1)
        self.assertEqual(internals[0]["collection_type"], "internal")
        self.assertEqual(externals[0]["collection_type"], "external")
        self.assertNotEqual(internals[0]["reference_id"], externals[0]["reference_id"])


if __name__ == "__main__":
    unittest.main()
