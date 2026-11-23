"""
SIDE Autonomous Reference Discovery Engine (V1.1.0)
Discovers, canonicalizes, deduplicates, and metadata-verifies public GTA V RP
video references using live YouTube web search and platform oEmbed APIs.
"""

import sys
import re
import json
import hashlib
import urllib.request
import urllib.parse
from pathlib import Path

# Ensure repository root is on sys.path
BASE_DIR = Path(__file__).resolve().parent.parent.parent
if str(BASE_DIR) not in sys.path:
    sys.path.insert(0, str(BASE_DIR))

from typing import List, Dict, Tuple, Optional, Any
from datetime import datetime, timezone

from scripts.intelligence.models import (
    ReferenceItem,
    EvaluationScores,
)
from scripts.intelligence.evaluator import ReferenceEvaluator


class URLCanonicalizer:
    """Standardizes video URLs and extracts canonical IDs across platforms."""

    @staticmethod
    def canonicalize(url: str) -> Tuple[str, str, Optional[str]]:
        """
        Normalize URL and return (canonical_url, platform, video_id).
        Removes tracking parameters, session tokens, and redirect wrappers.
        """
        cleaned = url.strip()
        parsed = urllib.parse.urlparse(cleaned)
        netloc = parsed.netloc.lower()
        path = parsed.path

        # 1. YouTube Watch
        if "youtube.com" in netloc and "/watch" in path:
            query = urllib.parse.parse_qs(parsed.query)
            v_id = query.get("v", [None])[0]
            if v_id:
                return f"https://www.youtube.com/watch?v={v_id}", "youtube", v_id

        # 2. YouTube Shorts
        if "youtube.com" in netloc and "/shorts/" in path:
            m = re.search(r"/shorts/([a-zA-Z0-9_-]+)", path)
            if m:
                v_id = m.group(1)
                return f"https://www.youtube.com/shorts/{v_id}", "youtube_shorts", v_id

        # 3. YouTube Shortlink (youtu.be)
        if "youtu.be" in netloc:
            v_id = path.strip("/").split("/")[0]
            if v_id:
                return f"https://www.youtube.com/watch?v={v_id}", "youtube", v_id

        # 4. TikTok Video
        if "tiktok.com" in netloc and "/video/" in path:
            m = re.search(r"/@([^/]+)/video/(\d+)", path)
            if m:
                creator, v_id = m.group(1), m.group(2)
                return f"https://www.tiktok.com/@{creator}/video/{v_id}", "tiktok", v_id
            m2 = re.search(r"/video/(\d+)", path)
            if m2:
                v_id = m2.group(1)
                return f"https://www.tiktok.com/@video/video/{v_id}", "tiktok", v_id

        # 5. TikTok Shortlinks
        if "tiktok.com" in netloc and ("vt.tiktok.com" in netloc or "vm.tiktok.com" in netloc):
            slug = path.strip("/").split("/")[0]
            return f"https://{netloc}/{slug}", "tiktok", slug

        # 6. Instagram Reel
        if "instagram.com" in netloc and "/reel/" in path:
            m = re.search(r"/reel/([a-zA-Z0-9_-]+)", path)
            if m:
                r_id = m.group(1)
                return f"https://www.instagram.com/reel/{r_id}/", "instagram_reels", r_id

        # Fallback for unrecognized or local URLs
        return cleaned, "web", None


class OEmbedMetadataResolver:
    """Fetches public oEmbed metadata from official platform endpoints without authentication."""

    @staticmethod
    def resolve_youtube(canonical_url: str) -> Optional[Dict[str, Any]]:
        oembed_url = f"https://www.youtube.com/oembed?url={urllib.parse.quote(canonical_url)}&format=json"
        req = urllib.request.Request(
            oembed_url,
            headers={"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36"}
        )
        try:
            with urllib.request.urlopen(req, timeout=5) as resp:
                if resp.status == 200:
                    data = json.loads(resp.read().decode("utf-8", errors="replace"))
                    return {
                        "title": data.get("title"),
                        "creator_name": data.get("author_name"),
                        "creator_url": data.get("author_url"),
                        "thumbnail_url": data.get("thumbnail_url"),
                        "source": "youtube_oembed",
                    }
        except Exception:
            pass
        return None

    @staticmethod
    def resolve_tiktok(canonical_url: str) -> Optional[Dict[str, Any]]:
        """
        Resolves TikTok oEmbed metadata.
        CRITICAL FIX: Validates that title or author_name is non-empty before reporting success.
        Empty iframe shells returned for non-existent IDs are rejected.
        """
        oembed_url = f"https://www.tiktok.com/oembed?url={urllib.parse.quote(canonical_url)}"
        req = urllib.request.Request(
            oembed_url,
            headers={"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36"}
        )
        try:
            with urllib.request.urlopen(req, timeout=5) as resp:
                if resp.status == 200:
                    data = json.loads(resp.read().decode("utf-8", errors="replace"))
                    title = data.get("title")
                    author = data.get("author_name")
                    # If both title and author are missing, this is an invalid ID returning a generic iframe
                    if not (title or author):
                        return None
                    return {
                        "title": title,
                        "creator_name": author,
                        "creator_url": data.get("author_url"),
                        "thumbnail_url": data.get("thumbnail_url"),
                        "source": "tiktok_oembed",
                    }
        except Exception:
            pass
        return None


class YouTubeWebSearchProvider:
    """Genuinely executes live web queries on YouTube and extracts real video results."""

    SEARCH_ENDPOINT = "https://www.youtube.com/results"

    @staticmethod
    def parse_duration_to_seconds(dur_str: str) -> Optional[float]:
        """Convert duration string like '1:15' or '14:23' or '1:02:15' to seconds."""
        if not dur_str or dur_str == "N/A":
            return None
        parts = dur_str.strip().split(":")
        try:
            if len(parts) == 1:
                return float(parts[0])
            elif len(parts) == 2:
                return float(parts[0]) * 60.0 + float(parts[1])
            elif len(parts) == 3:
                return float(parts[0]) * 3600.0 + float(parts[1]) * 60.0 + float(parts[2])
        except ValueError:
            pass
        return None

    def search(self, query: str, max_results: int = 10) -> List[Dict[str, Any]]:
        """
        Executes an unauthenticated search query on YouTube and extracts video candidate dicts.
        """
        encoded_query = urllib.parse.quote_plus(query)
        url = f"{self.SEARCH_ENDPOINT}?search_query={encoded_query}"
        headers = {
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
            "Accept-Language": "en-US,en;q=0.9,id;q=0.8",
        }
        req = urllib.request.Request(url, headers=headers)

        candidates = []
        try:
            with urllib.request.urlopen(req, timeout=8) as resp:
                if resp.status != 200:
                    return []
                html = resp.read().decode("utf-8", errors="replace")

            match = re.search(r"var ytInitialData\s*=\s*({.+?});</script>", html)
            if not match:
                match = re.search(r"window\[\"ytInitialData\"\]\s*=\s*({.+?});", html)
            if not match:
                return []

            data = json.loads(match.group(1))
            sections = data.get("contents", {}).get("twoColumnSearchResultsRenderer", {}).get("primaryContents", {}).get("sectionListRenderer", {}).get("contents", [])

            for sec in sections:
                items = sec.get("itemSectionRenderer", {}).get("contents", [])
                for item in items:
                    vr = item.get("videoRenderer")
                    if vr and "videoId" in vr:
                        vid = vr["videoId"]
                        # Extract title
                        title = "".join(r.get("text", "") for r in vr.get("title", {}).get("runs", [])) or vr.get("title", {}).get("simpleText", "")
                        # Extract channel
                        channel = "".join(r.get("text", "") for r in vr.get("ownerText", {}).get("runs", []))
                        # Extract duration
                        dur_str = vr.get("lengthText", {}).get("simpleText", "N/A")
                        dur_sec = self.parse_duration_to_seconds(dur_str)

                        candidates.append({
                            "url": f"https://www.youtube.com/watch?v={vid}",
                            "title": title,
                            "creator": channel,
                            "duration": dur_sec,
                            "duration_str": dur_str,
                            "query": query,
                            "provider": "youtube_web_search",
                        })
                        if len(candidates) >= max_results:
                            return candidates
        except Exception:
            return []

        return candidates


class DiscoveryEngine:
    """Coordinates autonomous reference discovery, deduplication, quarantine, and ranking."""

    QUERY_FAMILIES = [
        "GTA 5 RP cinematic edits",
        "GTA V roleplay TikTok edits",
        "GTA RP funny moments edits",
        "GTA RP action montage",
        "GTA RP storytelling",
        "GTA RP police chase edits",
        "GTA RP cinematic transitions",
        "GTA RP dialogue and comedy edits",
        "GTA RP emotional scenes",
        "GTA RP streamer highlights",
        "GTA 5 RP Indonesian roleplay edits",
        "GTA RP best editing techniques",
    ]

    def __init__(
        self,
        library_dir: Path = Path("data/reference-library/external"),
        index_dir: Path = Path("data/reference-library/index"),
    ):
        self.library_dir = library_dir
        self.index_dir = index_dir
        self.library_dir.mkdir(parents=True, exist_ok=True)
        self.index_dir.mkdir(parents=True, exist_ok=True)
        self.evaluator = ReferenceEvaluator()
        self.canonicalizer = URLCanonicalizer()
        self.metadata_resolver = OEmbedMetadataResolver()
        self.search_provider = YouTubeWebSearchProvider()

    def load_index(self) -> Dict[str, Any]:
        """Load global canonical index separating active from quarantined references."""
        index_file = self.index_dir / "canonical_index.json"
        if index_file.exists():
            try:
                with open(index_file, "r", encoding="utf-8") as f:
                    data = json.load(f)
                    if "active" in data and "quarantined" in data:
                        return data
                    # Backward compatibility with flat index
                    return {"active": data, "quarantined": {}}
            except Exception:
                return {"active": {}, "quarantined": {}}
        return {"active": {}, "quarantined": {}}

    def save_index(self, index: Dict[str, Any]) -> None:
        index_file = self.index_dir / "canonical_index.json"
        with open(index_file, "w", encoding="utf-8") as f:
            json.dump(index, f, indent=2)

    def is_known(self, canonical_url: str) -> bool:
        idx = self.load_index()
        return (canonical_url in idx.get("active", {})) or (canonical_url in idx.get("quarantined", {}))

    def process_candidate(
        self,
        raw_url: str,
        query: str,
        classification: str = "LIVE_DISCOVERED_AND_VERIFIED",
        discovery_provider: str = "youtube_web_search",
        title_hint: Optional[str] = None,
        creator_hint: Optional[str] = None,
        duration_hint: Optional[float] = None,
        tags: Optional[List[str]] = None,
    ) -> ReferenceItem:
        """Process, normalize, resolve metadata, rank, and persist a candidate reference."""
        canonical_url, platform, v_id = self.canonicalizer.canonicalize(raw_url)
        index = self.load_index()

        # Check for pre-existing reference ID
        existing_ref_id = index.get("active", {}).get(canonical_url) or index.get("quarantined", {}).get(canonical_url)
        if existing_ref_id:
            existing_path = self.library_dir / f"{existing_ref_id}.json"
            if existing_path.exists():
                try:
                    with open(existing_path, "r", encoding="utf-8") as f:
                        data = json.load(f)
                    return ReferenceItem(**data)
                except Exception:
                    pass

        # Generate new stable reference ID
        slug = (v_id or hashlib.md5(canonical_url.encode()).hexdigest()[:10]).upper()
        ref_id = f"EXT-{platform[:2].upper()}-{slug}"

        # Resolve public metadata via oEmbed
        meta = None
        if platform in ["youtube", "youtube_shorts"]:
            meta = self.metadata_resolver.resolve_youtube(canonical_url)
        elif platform == "tiktok":
            meta = self.metadata_resolver.resolve_tiktok(canonical_url)

        title = (meta and meta.get("title")) or title_hint or "Untitled GTA RP Reference"
        title = title.replace("\u2014", " - ").replace("\u2013", " - ").strip()
        creator = (meta and meta.get("creator_name")) or creator_hint or "Unknown Creator"
        creator = creator.replace("\u2014", " - ").replace("\u2013", " - ").strip()
        meta_source = meta.get("source") if meta else (discovery_provider if title_hint else "raw_url")
        analysis_state = "METADATA_VERIFIED" if meta else "DISCOVERED"
        accessibility_status = "VERIFIED_PUBLIC" if meta else "PUBLIC"

        missing_fields = []
        if not meta:
            missing_fields.append("oembed_metadata")
        if not duration_hint:
            missing_fields.append("duration_sec")
        if creator == "Unknown Creator":
            missing_fields.append("creator_name")

        item = ReferenceItem(
            reference_id=ref_id,
            collection_type="external",
            title=title,
            original_url=raw_url,
            canonical_url=canonical_url,
            platform=platform,
            creator_name=creator,
            discovery_query=query,
            discovery_timestamp=datetime.now(timezone.utc).isoformat(),
            metadata_source=meta_source,
            accessibility_status=accessibility_status,
            analysis_state=analysis_state,
            classification=classification,
            quarantine_status="ACTIVE",
            discovery_provider=discovery_provider,
            duration_sec=duration_hint,
            tags=sorted(list(set(tags or []))),
            missing_fields=missing_fields,
            analysis_version="1.1.0",
        )

        # Run explainable evaluation and ranking
        item.evaluation = self.evaluator.evaluate(item)

        # Attach Phase 2A curation evaluation and acquisition gates for external references
        if item.collection_type == "external":
            try:
                item.curation_evaluation = self.evaluator.evaluate_curation(item)
                from scripts.intelligence.curation_engine import AcquisitionGateEvaluator
                item.acquisition_gates = AcquisitionGateEvaluator().evaluate_gates(item)
            except Exception:
                pass

        # Persist reference item
        out_path = self.library_dir / f"{ref_id}.json"
        with open(out_path, "w", encoding="utf-8") as f:
            json.dump(item.to_dict(), f, indent=2)

        # Update and persist canonical index
        index["active"][canonical_url] = ref_id
        self.save_index(index)

        return item

    def run_autonomous_discovery(
        self,
        queries: Optional[List[str]] = None,
        max_per_query: int = 3,
    ) -> List[ReferenceItem]:
        """
        Executes genuine autonomous discovery across selected query families.
        Fetches live search results from YouTube Web Search and registers new candidates.
        """
        target_queries = queries or self.QUERY_FAMILIES
        newly_discovered: List[ReferenceItem] = []

        for q in target_queries:
            results = self.search_provider.search(q, max_results=max_per_query * 2)
            for res in results:
                raw_url = res["url"]
                canon_url, _, _ = self.canonicalizer.canonicalize(raw_url)
                if self.is_known(canon_url):
                    continue

                item = self.process_candidate(
                    raw_url=raw_url,
                    query=q,
                    classification="LIVE_DISCOVERED_AND_VERIFIED",
                    discovery_provider="youtube_web_search",
                    title_hint=res.get("title"),
                    creator_hint=res.get("creator"),
                    duration_hint=res.get("duration"),
                    tags=["live_discovered", "youtube", "gta_rp"],
                )
                newly_discovered.append(item)
                if sum(1 for x in newly_discovered if x.discovery_query == q) >= max_per_query:
                    break

        return newly_discovered
