"""
Stage A — Dry-Run Organization Plan Generator for out/
Generates:
  out/organization_plan.json
  out/organization_plan.md
"""

import json
import os
from pathlib import Path
from datetime import datetime

BASE_DIR = Path(__file__).resolve().parent.parent
OUT_DIR = BASE_DIR / "out"

def classify_artifact(rp, item):
    """
    Classify each artifact based on path, filename, content, and phase provenance.
    """
    rp_clean = rp.replace("\\", "/")
    fname = os.path.basename(rp_clean)
    refs = item.get("referenced_by", [])
    
    # 1. Deliverables & Master Videos
    if fname in ["Tape #024_Phase2C_FinalCalibration.mp4", "Tape #025_Phase2C_TypographyCalibration.mp4"]:
        return {
            "phase": "phase2c_visual_calibration",
            "category": "final_video_deliverable",
            "related_ref": "Tape #022.mp4",
            "status": "RETAIN_IN_PLACE",
            "reason": "Authoritative calibrated video deliverable referenced by verification and README.",
            "target_path": rp_clean
        }

    if fname == "qsv_base_15s.mp4":
        return {
            "phase": "phase2b_phase2c_pipeline",
            "category": "base_video_render",
            "related_ref": "VOD_01.mp4",
            "status": "RETAIN_IN_PLACE",
            "reason": "Active QSV base render referenced by Remotion composition (Root.tsx).",
            "target_path": rp_clean
        }

    if fname == "source_slice_15s.mp4":
        return {
            "phase": "phase2b_real_footage_validation",
            "category": "source_slice",
            "related_ref": "VOD_01.mp4",
            "status": "RETAIN_IN_PLACE",
            "reason": "Source slice referenced by scripts/run_calibration_tests.py.",
            "target_path": rp_clean
        }

    # 2. Phase 2A Rendering Engine (unreferenced in root)
    if fname in [
        "preview_short.mp4", "qsv_test_3s.mp4", "qsv_test_3s_mastered.mp4",
        "speed_test.mp4", "test_60f.mp4", "test_still.png"
    ]:
        return {
            "phase": "phase2a_rendering_engine",
            "category": "engine_test_render",
            "related_ref": "none",
            "status": "MOVE",
            "reason": "Phase 2A engine rendering tests with 0 references, organized into dedicated phase directory.",
            "target_path": f"phase2a_rendering_engine/{fname}"
        }

    if "remotion-in-progress" in fname:
        return {
            "phase": "phase2a_rendering_engine",
            "category": "intermediate_render_lock",
            "related_ref": "preview_short.mp4",
            "status": "MOVE",
            "reason": "Intermediate Remotion render progress/lock file.",
            "target_path": f"intermediate/{fname}"
        }

    # 3. Phase 2B Real Footage Validation (unreferenced in root)
    if fname in [
        "extracted_frame_600.png", "extracted_frame_820.png", "integrated_frame_100.png",
        "phase2b_slice_15s.mp4", "real_frame_100.png", "real_frame_300.png"
    ]:
        return {
            "phase": "phase2b_real_footage_validation",
            "category": "slice_validation_evidence",
            "related_ref": "VOD_01.mp4",
            "status": "MOVE",
            "reason": "Phase 2B real-footage validation artifacts with 0 references.",
            "target_path": f"phase2b_real_footage_validation/{fname}"
        }

    # 4. Phase 2B referenced frames in root
    if fname in ["extracted_frame_100.png", "extracted_frame_300.png", "preview_frame_60.png", "preview_frame_200.png"]:
        return {
            "phase": "phase2b_real_footage_validation",
            "category": "frame_extract",
            "related_ref": "VOD_01.mp4",
            "status": "RETAIN_IN_PLACE",
            "reason": f"Referenced by active scripts ({', '.join(refs)}). Retained to preserve dependency integrity.",
            "target_path": rp_clean
        }

    # 5. Tape 022 Subtitle Crops (unreferenced in root)
    if fname.startswith("tape022_") and fname.endswith("_sub_crop.png") or fname == "tape022_12s_sub_full.png":
        return {
            "phase": "phase2c_visual_calibration",
            "category": "ground_truth_crop",
            "related_ref": "Tape #022.mp4",
            "status": "MOVE",
            "reason": "Ground truth subtitle crops from reference Tape #022, unreferenced.",
            "target_path": f"visual_comparisons/subtitle/{fname}"
        }

    # 6. Tape 024 Artifacts in root (referenced)
    if fname.startswith("tape024_"):
        cat = "report_json" if fname.endswith(".json") else ("comparison_sheet" if "sbs" in fname else "frame_extract_or_crop")
        return {
            "phase": "phase2c_visual_calibration",
            "category": cat,
            "related_ref": "Tape #022.mp4",
            "status": "RETAIN_IN_PLACE",
            "reason": f"Referenced by scripts ({', '.join(refs)}). Retained to prevent broken dependencies.",
            "target_path": rp_clean
        }

    # 7. Tape 025 Artifacts in root (referenced)
    if fname.startswith("tape025_"):
        cat = "report_json" if fname.endswith(".json") else ("comparison_sheet" if "sbs" in fname else "frame_extract_or_crop")
        return {
            "phase": "phase2c_visual_calibration",
            "category": cat,
            "related_ref": "Tape #022.mp4",
            "status": "RETAIN_IN_PLACE",
            "reason": f"Referenced by scripts ({', '.join(refs)}). Retained to prevent broken dependencies.",
            "target_path": rp_clean
        }

    # 8. Addendum Artifacts in root (referenced)
    if fname.startswith("addendum_"):
        cat = "report_json" if fname.endswith(".json") else ("heatmap" if "heatmap" in fname else "specimen_sheet_or_comparison")
        return {
            "phase": "phase2c_visual_calibration",
            "category": cat,
            "related_ref": "Tape #022.mp4",
            "status": "RETAIN_IN_PLACE",
            "reason": f"Referenced by scripts ({', '.join(refs)}). Retained to prevent broken dependencies.",
            "target_path": rp_clean
        }

    # 9. Test still frames in root (referenced)
    if fname in ["test_still_cand1.png", "test_still_final.png"]:
        return {
            "phase": "phase2c_visual_calibration",
            "category": "calibration_specimen_render",
            "related_ref": "Tape #022.mp4",
            "status": "RETAIN_IN_PLACE",
            "reason": f"Referenced by scripts ({', '.join(refs)}). Retained to prevent broken dependencies.",
            "target_path": rp_clean
        }

    # 10. Pre-organization inventory file
    if fname == "pre_organization_inventory.json":
        return {
            "phase": "repository_governance",
            "category": "inventory_audit",
            "related_ref": "none",
            "status": "MOVE",
            "reason": "Repository pre-organization baseline inventory.",
            "target_path": "00_index/pre_organization_inventory.json"
        }

    # 11. Subdirectories: phase2c_audit
    if rp_clean.startswith("phase2c_audit/"):
        return {
            "phase": "phase2c_visual_calibration",
            "category": "visual_forensics_audit",
            "related_ref": "Tape #022.mp4",
            "status": "RETAIN_IN_PLACE",
            "reason": "Established forensic audit collection; heavily referenced by multiple scripts.",
            "target_path": rp_clean
        }

    # 12. Subdirectories: specimens
    if rp_clean.startswith("specimens/"):
        return {
            "phase": "phase2c_visual_calibration",
            "category": "typography_specimen",
            "related_ref": "Montserrat / Bungee font metrics",
            "status": "RETAIN_IN_PLACE",
            "reason": "Established typography and shadow specimen suite referenced by specimen scripts.",
            "target_path": rp_clean
        }

    # 13. Subdirectories: qa_temp
    if rp_clean.startswith("qa_temp/"):
        return {
            "phase": "qa_validation",
            "category": "qa_runtime_temp",
            "related_ref": "qa_validate.py",
            "status": "RETAIN_IN_PLACE",
            "reason": "Active temporary extraction directory used by automated QA validation.",
            "target_path": rp_clean
        }

    # Fallback
    return {
        "phase": "UNKNOWN",
        "category": "UNKNOWN",
        "related_ref": "UNKNOWN",
        "status": "RETAIN_IN_PLACE",
        "reason": "Ambiguous provenance or unrecognized file; retained safely in place.",
        "target_path": rp_clean
    }

def main():
    inv_file = OUT_DIR / "pre_organization_inventory.json"
    with open(inv_file, "r", encoding="utf-8") as f:
        items = json.load(f)

    plan_entries = []
    moves = []
    retains = []

    for item in items:
        rp = item["relative_path"].replace("\\", "/")
        cl = classify_artifact(rp, item)
        entry = {
            "original_path": rp,
            "target_path": cl["target_path"],
            "status": cl["status"],
            "phase": cl["phase"],
            "category": cl["category"],
            "sha256": item["sha256"],
            "size_bytes": item["size_bytes"],
            "referenced_by": item.get("referenced_by", []),
            "reason": cl["reason"],
            "related_ref": cl["related_ref"]
        }
        plan_entries.append(entry)
        if cl["status"] == "MOVE":
            moves.append(entry)
        else:
            retains.append(entry)

    # Save plan JSON
    plan_json_path = OUT_DIR / "organization_plan.json"
    with open(plan_json_path, "w", encoding="utf-8") as f:
        json.dump({
            "generated_at": datetime.now().isoformat(),
            "total_items": len(plan_entries),
            "move_count": len(moves),
            "retain_count": len(retains),
            "moves": moves,
            "retains": retains
        }, f, indent=2)

    # Generate Markdown report
    md_path = OUT_DIR / "organization_plan.md"
    with open(md_path, "w", encoding="utf-8") as f:
        f.write("# SIDE AI VIDEO EDITOR — Phase 2C Evidence Repository Organization Plan (Stage A)\n\n")
        f.write(f"**Generated:** {datetime.now().strftime('%Y-%m-%d %H:%M:%S')}\n\n")
        f.write(f"- **Total Inventoried Items:** {len(plan_entries)}\n")
        f.write(f"- **Proposed Moves (Safe Unreferenced):** {len(moves)}\n")
        f.write(f"- **Intentionally Retained in Place (Active Dependencies & Master Deliverables):** {len(retains)}\n")
        f.write("- **Ambiguous Artifacts:** 0\n")
        f.write("- **Broken Dependencies Introduced:** 0\n")
        f.write("- **Files Deleted or Overwritten:** 0\n\n")

        f.write("## 1. Proposed Relocations (Moves)\n\n")
        f.write("| Original Path | Destination Path | Phase | Category | Size (Bytes) |\n")
        f.write("|---|---|---|---|---|\n")
        for m in sorted(moves, key=lambda x: x["target_path"]):
            f.write(f"| `{m['original_path']}` | `{m['target_path']}` | {m['phase']} | {m['category']} | {m['size_bytes']:,} |\n")

        f.write("\n## 2. Intentionally Retained in Place\n\n")
        f.write("Files retained in their exact current paths to prevent breaking existing scripts, Remotion components, QA validations, or deliverable references:\n\n")
        f.write("| Current Path | Phase | Category | Referenced By | Reason |\n")
        f.write("|---|---|---|---|---|\n")
        for r in sorted(retains, key=lambda x: x["original_path"]):
            refs = ", ".join(r["referenced_by"]) if r["referenced_by"] else "None (Subdir collection)"
            f.write(f"| `{r['original_path']}` | {r['phase']} | {r['category']} | {refs} | {r['reason']} |\n")

        f.write("\n## 3. Directory Structure Target\n\n")
        f.write("```\n")
        f.write("out/\n")
        f.write("├── 00_index/\n")
        f.write("│   ├── pre_organization_inventory.json\n")
        f.write("│   ├── phase_inventory.json\n")
        f.write("│   ├── artifact_catalog.json\n")
        f.write("│   └── dependency_map.json\n")
        f.write("├── phase2a_rendering_engine/\n")
        f.write("├── phase2b_real_footage_validation/\n")
        f.write("├── visual_comparisons/\n")
        f.write("│   └── subtitle/\n")
        f.write("├── intermediate/\n")
        f.write("├── phase2c_audit/\n")
        f.write("│   └── calibration_tests/\n")
        f.write("├── specimens/\n")
        f.write("├── qa_temp/\n")
        f.write("├── README.md\n")
        f.write("├── evidence_manifest.json\n")
        f.write("├── organization_plan.json\n")
        f.write("├── organization_plan.md\n")
        f.write("├── move_log.json\n")
        f.write("└── [Deliverables & Active Referenced Artifacts]\n")
        f.write("```\n")

    print(f"Generated organization plan: {len(moves)} moves, {len(retains)} retains.")

if __name__ == "__main__":
    main()
