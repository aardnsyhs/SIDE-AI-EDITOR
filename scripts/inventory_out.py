"""
SIDE AI VIDEO EDITOR — Full Inventory of out/ Directory
Recursively scans out/, computes SHA-256, file sizes, mtimes, types,
and maps all references in project source code, configurations, and scripts.
"""

import os
import sys
import json
import hashlib
from pathlib import Path
from datetime import datetime

BASE_DIR = Path("D:/SIDE-AI-EDITOR")
OUT_DIR = BASE_DIR / "out"

def compute_sha256(filepath):
    h = hashlib.sha256()
    with open(filepath, "rb") as f:
        while chunk := f.read(65536):
            h.update(chunk)
    return h.hexdigest()

def detect_file_type(filepath):
    ext = filepath.suffix.lower()
    try:
        with open(filepath, "rb") as f:
            header = f.read(32)
    except Exception:
        header = b""

    if header.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    elif header.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    elif b"ftyp" in header[:16] or ext == ".mp4":
        return "video/mp4"
    elif ext == ".json":
        return "application/json"
    elif ext == ".html":
        return "text/html"
    elif ext == ".md":
        return "text/markdown"
    elif ext == ".txt" or ext == ".log":
        return "text/plain"
    else:
        return f"application/octet-stream ({ext})"

def find_project_references():
    # Scan all project text files for occurrences of filenames in out/
    code_files = []
    for root, dirs, files in os.walk(BASE_DIR):
        # Skip node_modules, .git, .venv, out
        if any(skip in root for skip in ["node_modules", ".git", ".venv", "out"]):
            continue
        for f in files:
            p = Path(root) / f
            if p.suffix in [".py", ".ts", ".tsx", ".json", ".md", ".js"]:
                code_files.append(p)
    return code_files

def main():
    print("=== STARTING FULL INVENTORY OF OUT/ ===")
    
    code_files = find_project_references()
    code_contents = {}
    for cf in code_files:
        try:
            code_contents[cf] = cf.read_text(encoding="utf-8", errors="ignore")
        except Exception:
            pass
            
    print(f"Scanned {len(code_contents)} project files for reference tracking.")

    inventory = []
    sha_map = {}
    
    for root, dirs, files in os.walk(OUT_DIR):
        for f in sorted(files):
            fp = Path(root) / f
            rel_path = fp.relative_to(OUT_DIR).as_posix()
            size = fp.stat().st_size
            mtime = datetime.fromtimestamp(fp.stat().st_mtime).isoformat()
            sha = compute_sha256(fp)
            ftype = detect_file_type(fp)
            
            # Check references
            # Search both the exact filename and relative paths
            refs = []
            for cf, content in code_contents.items():
                rel_cf = cf.relative_to(BASE_DIR).as_posix()
                if f in content or rel_path in content or f"out/{f}" in content or f"out\\{f}" in content:
                    refs.append(rel_cf)

            # Check if this SHA-256 is seen before
            is_dup = sha in sha_map
            if is_dup:
                dup_of = sha_map[sha]
            else:
                sha_map[sha] = rel_path
                dup_of = None

            # Determine likely phase
            phase = "unknown"
            if "phase2c" in rel_path or "tape024" in rel_path or "tape025" in rel_path or "addendum" in rel_path:
                phase = "phase2c_visual_calibration"
            elif "phase2b" in rel_path or "tape023" in rel_path or "extracted_frame" in rel_path:
                phase = "phase2b_real_footage_validation"
            elif "phase2a" in rel_path:
                phase = "phase2a_rendering_engine"
            elif "phase1" in rel_path:
                phase = "phase1_foundation"
            elif "phase0" in rel_path:
                phase = "phase0_environment_audit"
            elif "tape022" in rel_path or "crop_wm_tape022" in rel_path or "crop_sub_tape022" in rel_path or "crop_blur_tape022" in rel_path:
                phase = "reference_ground_truth"
                
            # Determine evidence category
            cat = "unknown"
            if ftype.startswith("video"):
                cat = "video_deliverable" if "Tape #" in f else "intermediate_video"
            elif "sbs" in f or "vs" in f or "comparison" in f or "compare" in f or "sheet" in f:
                cat = "visual_comparison"
            elif "crop" in f or "f120" in f or "f300" in f or "frame" in f or "extracted" in f:
                cat = "frame_evidence"
            elif "specimen" in f or "test_shadow" in f or "test_montserrat" in f or "test_still" in f:
                cat = "typography_specimen"
            elif ftype == "application/json":
                cat = "forensic_report_json"
            elif ftype == "text/html":
                cat = "specimen_html"
            elif "heatmap" in f or "diff" in f or "over" in f:
                cat = "difference_heatmap"

            item = {
                "relative_path": rel_path,
                "filename": f,
                "extension": fp.suffix.lower(),
                "file_type": ftype,
                "size_bytes": size,
                "sha256": sha,
                "mtime": mtime,
                "is_duplicate": is_dup,
                "duplicate_of": dup_of,
                "likely_phase": phase,
                "evidence_category": cat,
                "referenced_by": refs
            }
            inventory.append(item)

    print(f"Total files in out/: {len(inventory)}")
    print(f"Unique SHA-256 hashes: {len(sha_map)}")
    dups = [i for i in inventory if i["is_duplicate"]]
    print(f"Duplicates identified: {len(dups)}")

    out_file = OUT_DIR / "pre_organization_inventory.json"
    with open(out_file, "w", encoding="utf-8") as out_f:
        json.dump(inventory, out_f, indent=2)
    print(f"Saved full inventory to {out_file}")

if __name__ == "__main__":
    main()
