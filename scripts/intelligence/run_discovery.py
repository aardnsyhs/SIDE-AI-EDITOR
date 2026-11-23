"""
SIDE Autonomous Discovery Runner (V1.1.0)
Executes autonomous reference discovery across query families,
evaluates and ranks references, and produces Phase 1 intelligence deliverables.
"""

import sys
import json
from pathlib import Path

# Ensure repository root is on sys.path
BASE_DIR = Path(__file__).resolve().parent.parent.parent
if str(BASE_DIR) not in sys.path:
    sys.path.insert(0, str(BASE_DIR))

from scripts.intelligence.internal_indexer import InternalIndexer
from scripts.intelligence.discovery_engine import DiscoveryEngine
from scripts.intelligence.library_manager import LibraryManager
from scripts.intelligence.models import ReferenceItem
from scripts.intelligence.evaluator import ReferenceEvaluator


def reconcile_existing_records(external_dir: Path, index_dir: Path) -> None:
    """Ensure all existing records have proper V1.1.0 classifications and quarantine states."""
    evaluator = ReferenceEvaluator()
    index_file = index_dir / "canonical_index.json"

    active_index = {}
    quarantined_index = {}

    for p in external_dir.glob("*.json"):
        try:
            with open(p, "r", encoding="utf-8") as f:
                data = json.load(f)
        except Exception:
            continue

        ref_id = data.get("reference_id", "")
        url = data.get("canonical_url", "")
        q_status = data.get("quarantine_status", "ACTIVE")

        if "AUZIYQ" in ref_id or "AUZIYQ" in url:
            data["quarantine_status"] = "QUARANTINED"
            data["classification"] = "INVALID_URL"
            data["quarantine_reason"] = "Invalid video ID from truncated search redirect token; returns HTTP 400/404"
            data["accessibility_status"] = "INVALID_URL"
            data["discovery_provider"] = data.get("discovery_provider") or "predefined_seed"
            quarantined_index[url] = ref_id
        elif "EXT-TI-" in ref_id or "tiktok.com" in url:
            data["quarantine_status"] = "QUARANTINED"
            data["classification"] = "SUSPECTED_FIXTURE"
            data["quarantine_reason"] = "Unverifiable synthetic video ID; oEmbed returned empty metadata"
            data["accessibility_status"] = "INVALID_URL"
            data["discovery_provider"] = data.get("discovery_provider") or "predefined_seed"
            quarantined_index[url] = ref_id
        elif q_status == "QUARANTINED":
            quarantined_index[url] = ref_id
        else:
            data["quarantine_status"] = "ACTIVE"
            data["classification"] = data.get("classification") or "PREDEFINED_URL_INGESTED"
            data["quarantine_reason"] = None
            data["discovery_provider"] = data.get("discovery_provider") or "predefined_seed"
            active_index[url] = ref_id

        data["analysis_version"] = "1.1.0"
        item = ReferenceItem(**{k: v for k, v in data.items() if k != "evaluation"})
        item.evaluation = evaluator.evaluate(item)

        with open(p, "w", encoding="utf-8") as f:
            json.dump(item.to_dict(), f, indent=2)

    index_data = {"active": active_index, "quarantined": quarantined_index}
    with open(index_file, "w", encoding="utf-8") as f:
        json.dump(index_data, f, indent=2)


def run_pipeline():
    print("=== SIDE EDITING INTELLIGENCE: PHASE 1 PIPELINE (V1.1.0) ===")

    # 1. Ingest and analyze internal ground truth
    print("\n[Step 1] Ingesting and analyzing internal SIDE ground truth references...")
    indexer = InternalIndexer()
    internal_refs = indexer.index_all()
    print(f"  Indexed {len(internal_refs)} internal references.")

    # 2. Reconcile existing records
    print("\n[Step 2] Reconciling existing records and quarantine ledger...")
    ext_dir = Path("data/reference-library/external")
    idx_dir = Path("data/reference-library/index")
    reconcile_existing_records(ext_dir, idx_dir)

    # 3. Execute live autonomous discovery if active library has fewer than 10 references
    print("\n[Step 3] Checking autonomous reference discovery...")
    engine = DiscoveryEngine()
    current_idx = engine.load_index()
    active_count = len(current_idx.get("active", {}))

    if active_count < 10:
        print(f"  Active references ({active_count}) < 10. Executing live autonomous discovery...")
        queries = [
            "GTA 5 RP cinematic edits",
            "GTA 5 RP indopride edit",
            "GTA RP lucu indonesia edit",
        ]
        newly_discovered = engine.run_autonomous_discovery(queries=queries, max_per_query=3)
        print(f"  Discovered and verified {len(newly_discovered)} new live references.")
    else:
        print(f"  Library contains {active_count} verified active references. Skipping live query pass.")

    # 4. Generate library manifests, pacing profiles, and catalogs
    print("\n[Step 4] Building library manifests, pacing profiles, and technique catalogs...")
    manager = LibraryManager()
    manifest = manager.generate_library_manifest()
    pacing = manager.generate_pacing_profile()
    catalog = manager.generate_technique_catalog()
    report_path = manager.generate_markdown_report(manifest, pacing, catalog)

    summary = manifest["summary"]
    print(f"\n[Done] Discovery report generated at: {report_path}")
    print(f"  Total references in library: {summary['total_references']}")
    print(f"  Internal ground truth tapes: {summary['internal_ground_truth_count']}")
    print(f"  Active external references: {summary['external_active_count']}")
    print(f"    - Live discovered: {summary['live_discovered_count']}")
    print(f"    - Predefined URL ingested: {summary['predefined_url_ingested_count']}")
    print(f"  Quarantined external records: {summary['external_quarantined_count']}")
    print(f"    - Invalid URLs: {summary['invalid_url_quarantined_count']}")
    print(f"    - Suspected fixtures: {summary['suspected_fixture_quarantined_count']}")
    print(f"  External audiovisual streams analyzed: {summary['external_audiovisual_stream_analyzed_count']}")
    print(f"  Deliverables written to: {manager.out_dir}")


if __name__ == "__main__":
    run_pipeline()
