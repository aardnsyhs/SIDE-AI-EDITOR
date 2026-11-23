"""
Stage B — Execution of Safe Evidence Repository Organization
Executes approved moves, verifies SHA-256 hashes, generates:
  out/move_log.json
  out/00_index/phase_inventory.json
  out/00_index/artifact_catalog.json
  out/00_index/dependency_map.json
  out/evidence_manifest.json
  out/README.md
"""

import json
import os
import shutil
import hashlib
from pathlib import Path
from datetime import datetime

BASE_DIR = Path(__file__).resolve().parent.parent
OUT_DIR = BASE_DIR / "out"

def sha256_file(filepath):
    h = hashlib.sha256()
    with open(filepath, "rb") as f:
        while chunk := f.read(65536):
            h.update(chunk)
    return h.hexdigest()

def execute():
    plan_file = OUT_DIR / "organization_plan.json"
    with open(plan_file, "r", encoding="utf-8") as f:
        plan = json.load(f)

    moves = plan["moves"]
    retains = plan["retains"]

    print(f"Executing {len(moves)} approved moves...")
    move_log = []

    for m in moves:
        src = OUT_DIR / m["original_path"]
        dst = OUT_DIR / m["target_path"]

        if not src.exists():
            raise FileNotFoundError(f"Source file not found: {src}")

        pre_hash = sha256_file(src)
        if pre_hash != m["sha256"]:
            raise ValueError(f"Hash mismatch before move for {src}: expected {m['sha256']}, got {pre_hash}")

        # Ensure target directory exists
        dst.parent.mkdir(parents=True, exist_ok=True)

        if dst.exists():
            raise FileExistsError(f"Target file already exists (would overwrite): {dst}")

        # Move file
        shutil.move(str(src), str(dst))

        post_hash = sha256_file(dst)
        if post_hash != pre_hash:
            raise ValueError(f"Hash mismatch after move for {dst}!")

        log_entry = {
            "timestamp": datetime.now().isoformat(),
            "original_path": m["original_path"],
            "target_path": m["target_path"],
            "sha256": post_hash,
            "size_bytes": m["size_bytes"],
            "verified": True
        }
        move_log.append(log_entry)
        print(f"  Moved: {m['original_path']} -> {m['target_path']} [SHA-256 OK]")

    # Save move log
    move_log_path = OUT_DIR / "move_log.json"
    with open(move_log_path, "w", encoding="utf-8") as f:
        json.dump({
            "executed_at": datetime.now().isoformat(),
            "total_moves": len(move_log),
            "moves": move_log
        }, f, indent=2)
    print(f"Move log written to {move_log_path}")

    # Build 00_index directory
    index_dir = OUT_DIR / "00_index"
    index_dir.mkdir(parents=True, exist_ok=True)

    # Move or copy pre_organization_inventory.json to 00_index/
    pre_inv = OUT_DIR / "pre_organization_inventory.json"
    if pre_inv.exists():
        shutil.copy2(str(pre_inv), str(index_dir / "pre_organization_inventory.json"))

    # Generate Manifest & Catalogues
    all_artifacts = []
    art_id_counter = 1

    # Mapping of all 117 items
    # Moved items:
    for m in moves:
        all_artifacts.append({
            "artifact_id": f"ART-{art_id_counter:03d}",
            "current_relative_path": m["target_path"],
            "original_relative_path": m["original_path"],
            "sha256": m["sha256"],
            "file_type": os.path.splitext(m["target_path"])[1].lower(),
            "size_bytes": m["size_bytes"],
            "phase": m["phase"],
            "category": m["category"],
            "related_ref": m["related_ref"],
            "related_report": get_related_report(m["phase"], m["category"]),
            "dependency_status": "UNREFERENCED",
            "classification_confidence": "HIGH"
        })
        art_id_counter += 1

    # Retained items:
    for r in retains:
        rp = r["original_path"]
        dep_status = "REFERENCED_ACTIVE" if r["referenced_by"] else "RETAINED_COLLECTION"
        all_artifacts.append({
            "artifact_id": f"ART-{art_id_counter:03d}",
            "current_relative_path": rp,
            "original_relative_path": rp,
            "sha256": r["sha256"],
            "file_type": os.path.splitext(rp)[1].lower(),
            "size_bytes": r["size_bytes"],
            "phase": r["phase"],
            "category": r["category"],
            "related_ref": r["related_ref"],
            "related_report": get_related_report(r["phase"], r["category"]),
            "dependency_status": dep_status,
            "classification_confidence": "HIGH"
        })
        art_id_counter += 1

    # Sort artifacts by ID
    all_artifacts.sort(key=lambda x: x["artifact_id"])

    # 1. evidence_manifest.json
    manifest_path = OUT_DIR / "evidence_manifest.json"
    with open(manifest_path, "w", encoding="utf-8") as f:
        json.dump({
            "schema_version": "1.0.0",
            "repository": "D:/SIDE-AI-EDITOR/out",
            "generated_at": datetime.now().isoformat(),
            "total_artifacts": len(all_artifacts),
            "artifacts": all_artifacts
        }, f, indent=2)
    print(f"Manifest written: {manifest_path}")

    # 2. 00_index/phase_inventory.json
    phase_inv = {}
    for a in all_artifacts:
        ph = a["phase"]
        if ph not in phase_inv:
            phase_inv[ph] = []
        phase_inv[ph].append({
            "artifact_id": a["artifact_id"],
            "current_path": a["current_relative_path"],
            "category": a["category"],
            "size_bytes": a["size_bytes"]
        })
    with open(index_dir / "phase_inventory.json", "w", encoding="utf-8") as f:
        json.dump(phase_inv, f, indent=2)

    # 3. 00_index/artifact_catalog.json
    cat_inv = {}
    for a in all_artifacts:
        cat = a["category"]
        if cat not in cat_inv:
            cat_inv[cat] = []
        cat_inv[cat].append({
            "artifact_id": a["artifact_id"],
            "current_path": a["current_relative_path"],
            "phase": a["phase"],
            "size_bytes": a["size_bytes"]
        })
    with open(index_dir / "artifact_catalog.json", "w", encoding="utf-8") as f:
        json.dump(cat_inv, f, indent=2)

    # 4. 00_index/dependency_map.json
    dep_map = {}
    for r in retains:
        dep_map[r["original_path"]] = {
            "status": "RETAINED_IN_PLACE",
            "referenced_by": r["referenced_by"],
            "reason": r["reason"]
        }
    for m in moves:
        dep_map[m["original_path"]] = {
            "status": "RELOCATED",
            "new_path": m["target_path"],
            "referenced_by": [],
            "reason": m["reason"]
        }
    with open(index_dir / "dependency_map.json", "w", encoding="utf-8") as f:
        json.dump(dep_map, f, indent=2)

    # 5. README.md
    write_readme(all_artifacts, moves, retains)

def get_related_report(phase, category):
    if "tape025" in category or "Tape #025" in category:
        return "out/tape025_verification_report.json"
    if "tape024" in category or "Tape #024" in category:
        return "out/tape024_verification_report.json"
    if "addendum" in category or "specimen" in category:
        return "out/addendum_typography_forensics.json"
    if "calibration" in phase:
        return "out/phase2c_audit/calibration_tests/calibration_summary.json"
    return "UNKNOWN"

def write_readme(artifacts, moves, retains):
    readme_path = OUT_DIR / "README.md"
    with open(readme_path, "w", encoding="utf-8") as f:
        f.write("# SIDE AI Video Editor — Evidence Repository\n\n")
        f.write("This directory contains the organized visual evidence, forensic audit assets, test renders, calibration experiments, and verification reports produced during the development of the SIDE AI Video Editor rendering engine.\n\n")
        
        f.write("## 1. Directory Structure & Purpose\n\n")
        f.write("| Directory | Purpose |\n")
        f.write("|---|---|\n")
        f.write("| `00_index/` | Machine-readable repository metadata, phase inventories, artifact catalog, dependency maps, and pre-organization baseline audit. |\n")
        f.write("| `phase2a_rendering_engine/` | Early Phase 2A deterministic rendering engine tests, 60fps render checks, QSV encoding benchmarks, and preview slices. |\n")
        f.write("| `phase2b_real_footage_validation/` | Phase 2B 15-second real footage slice extraction and full pipeline integration test frames. |\n")
        f.write("| `phase2c_audit/` | Authoritative visual forensics audit assets comparing Tape #023 AI render to Tape #022 CapCut Pro reference. |\n")
        f.write("| `phase2c_audit/calibration_tests/` | Controlled calibration variants for background blur (BoxBlur vs Gaussian Blur) and typography candidates (A vs B). |\n")
        f.write("| `visual_comparisons/subtitle/` | Ground-truth subtitle crops extracted from Tape #022 for visual reference. |\n")
        f.write("| `specimens/` | Controlled DOM/Canvas typography specimens for Montserrat Bold 700 watermark and Bungee Regular directional shadow mechanics. |\n")
        f.write("| `intermediate/` | Temporary lock and partial render files from Remotion rendering processes. |\n")
        f.write("| `qa_temp/` | Runtime extraction scratch directory utilized by `scripts/qa_validate.py` during automated 4-gate QA runs. |\n")
        f.write("| Root `out/` | Authoritative deliverable candidates (`Tape #024`, `Tape #025`), base QSV render (`qsv_base_15s.mp4`), and active referenced verification assets. |\n\n")

        f.write("## 2. Evidence Classification Hierarchy\n\n")
        f.write("Every artifact in this repository is tracked in `evidence_manifest.json` under one of the following evidence categories:\n")
        f.write("- **final_video_deliverable**: Authoritative calibrated master MP4s produced by the full rendering pipeline.\n")
        f.write("- **base_video_render**: Headless FFmpeg QSV intermediate video providing hardware-blurred background and center sharp gameplay.\n")
        f.write("- **visual_forensics_audit**: Crops, side-by-side sheets, and difference analyses comparing AI outputs against reference.\n")
        f.write("- **typography_specimen**: Controlled HTML/PNG rendering specimens testing font rasterization, glyph fill, stroke order, and shadows.\n")
        f.write("- **frame_extract**: Exact 1080x1920 PNG frames extracted at key timestamps for automated and visual inspection.\n")
        f.write("- **report_json**: Machine-readable numerical metrics, edge energy, variance, bounding boxes, and loudness measurements.\n\n")

        f.write("## 3. How to Find Tape #022 Reference Evidence\n\n")
        f.write("- **Reference Video**: Deliverable ground truth is maintained at `D:\\Clip Tiktok\\Tape #022.mp4`.\n")
        f.write("- **Extracted Reference Frames**: Standard reference timestamps (02s, 05s, 08s, 12s, 16s, 20s, 24s, 28s, 35s, 44s, 50s) reside in `phase2c_audit/tape022_*.png`.\n")
        f.write("- **Subtitle Ground Truth Crops**: See `visual_comparisons/subtitle/tape022_*_sub_crop.png` and `out/tape022_12s_sub_crop.png`.\n")
        f.write("- **Audit Crops (Watermark, Subtitle, Blur)**: See `phase2c_audit/crop_wm_tape022.png`, `crop_sub_tape022.png`, `crop_blur_tape022.png`.\n\n")

        f.write("## 4. How to Find Tape #024 and Tape #025 Comparisons\n\n")
        f.write("- **Tape #024 (Provisional Calibration)**:\n")
        f.write("  - Video: `out/Tape #024_Phase2C_FinalCalibration.mp4` (Mirror in `D:\\Clip Tiktok\\`)\n")
        f.write("  - Verification Report: `out/tape024_verification_report.json`\n")
        f.write("  - Side-by-Side Comparison: `out/tape024_vs_tape022_sbs.png`\n")
        f.write("  - Extracted Frames & Crops: `out/tape024_f120.png`, `out/tape024_f300.png`, `out/tape024_watermark_crop.png`, `out/tape024_subtitle_single_crop.png`.\n")
        f.write("- **Tape #025 (Typography & Shadow Calibration)**:\n")
        f.write("  - Video: `out/Tape #025_Phase2C_TypographyCalibration.mp4` (Mirror in `D:\\Clip Tiktok\\`)\n")
        f.write("  - Verification Report: `out/tape025_verification_report.json`\n")
        f.write("  - Side-by-Side Comparison: `out/tape025_vs_tape022_sbs.png`\n")
        f.write("  - Extracted Frames & Crops: `out/tape025_f120.png`, `out/tape025_f300.png`, `out/tape025_watermark_crop.png`, `out/tape025_subtitle_crop.png`.\n\n")

        f.write("## 5. How to Locate Typography-Specific Evidence\n\n")
        f.write("- **Montserrat Bold 700 Watermark**:\n")
        f.write("  - Loading Verification: `specimens/test_montserrat_rendered.png` and `specimens/test_montserrat_load.html`.\n")
        f.write("  - Controlled Specimen Sheet: `specimens/watermark_controlled_specimen_sheet.png`.\n")
        f.write("  - Addendum Visual Comparison: `out/addendum_watermark_compare.png` and `out/addendum_watermark_specimen_sheet.png`.\n")
        f.write("- **Bungee Subtitle Glyph Fill & Outline (paint-order: stroke fill)**:\n")
        f.write("  - Specimen Sheet: `specimens/subtitle_controlled_specimen_sheet.png`.\n")
        f.write("  - Per-Character Visual Weights: `specimens/subtitle_specimens.html` and `specimens/subtitle_specimens.png`.\n")
        f.write("  - Word-level 'MENGKUDETA' Comparison: `out/addendum_sub_mengkudeta_compare.png`.\n")
        f.write("- **Directional Subtitle Shadow (3px X, 3px Y, 4px Blur, rgba(0,0,0,0.70))**:\n")
        f.write("  - Shadow Mechanics Test: `specimens/test_shadow_mechanics.html` and `specimens/test_shadow_mechanics.png`.\n")
        f.write("  - Directional Intensity Heatmap: `out/addendum_shadow_directional_heatmap.png`.\n\n")

        f.write("## 6. How to Locate JSON Measurements and Forensic Reports\n\n")
        f.write("| Report | Location | Focus |\n")
        f.write("|---|---|---|\n")
        f.write("| Tape #025 Calibration Report | `out/tape025_verification_report.json` | Final typography calibration, glyph metrics, audio peak, QA status. |\n")
        f.write("| Tape #024 Verification Report | `out/tape024_verification_report.json` | First provisional calibration metrics. |\n")
        f.write("| Typography Forensic Addendum | `out/addendum_typography_forensics.json` | Detailed glyph fill ratios, stroke thickness, shadow delta. |\n")
        f.write("| Typography Specimen Metrics | `specimens/typography_specimens_metrics.json` | DOM-rendered text bounding boxes and pixel weight. |\n")
        f.write("| Calibration Variant Summary | `phase2c_audit/calibration_tests/calibration_summary.json` | Background blur benchmark times, Edge Energy, Variance across sigma 10-20. |\n\n")

        f.write("## 7. How to Distinguish Final Outputs from Intermediate Artifacts\n\n")
        f.write("- **Authoritative Final Deliverables**:\n")
        f.write("  - Always titled `Tape #025_Phase2C_TypographyCalibration.mp4` (or `Tape #024...` for prior version).\n")
        f.write("  - Mirrored in production delivery directory `D:\\Clip Tiktok\\`.\n")
        f.write("  - Fully QA-validated with 4 passing gates in `qa_validate.py`.\n")
        f.write("- **Intermediate Renders**:\n")
        f.write("  - Found in `intermediate/` (e.g. `.remotion-in-progress` lock files).\n")
        f.write("  - Intermediate pipeline stage: `out/qsv_base_15s.mp4` (background + gameplay base without Remotion overlay).\n")
        f.write("  - Test slices: `phase2a_rendering_engine/*.mp4`, `phase2c_audit/calibration_tests/*.mp4`.\n\n")

        f.write("## 8. Integrity & Reversibility\n\n")
        f.write("All relocations are recorded in `out/move_log.json` with pre- and post-move SHA-256 hashes. Full provenance is indexed in `out/evidence_manifest.json` and `out/00_index/`.\n")

    print(f"README written to {readme_path}")

if __name__ == "__main__":
    execute()
