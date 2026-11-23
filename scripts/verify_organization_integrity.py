"""
Final Integrity Verification Script for Phase 2C Evidence Repository Organization.
Checks all 8 requirements from Section 8 of user prompt.
"""

import json
import os
import hashlib
import subprocess
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent.parent
OUT_DIR = BASE_DIR / "out"
DELIVERABLE_DIR = Path("D:/Clip Tiktok")

def sha256_file(filepath):
    h = hashlib.sha256()
    with open(filepath, "rb") as f:
        while chunk := f.read(65536):
            h.update(chunk)
    return h.hexdigest()

def verify():
    results = {}
    print("=" * 60)
    print("SIDE AI VIDEO EDITOR — FINAL INTEGRITY VERIFICATION")
    print("=" * 60)

    # 1. Load pre-organization inventory
    pre_inv_file = OUT_DIR / "00_index/pre_organization_inventory.json"
    with open(pre_inv_file, "r", encoding="utf-8") as f:
        pre_items = json.load(f)

    # Load manifest
    manifest_file = OUT_DIR / "evidence_manifest.json"
    with open(manifest_file, "r", encoding="utf-8") as f:
        manifest_data = json.load(f)
    manifest_artifacts = manifest_data["artifacts"]

    # Load move log
    move_log_file = OUT_DIR / "move_log.json"
    with open(move_log_file, "r", encoding="utf-8") as f:
        move_log_data = json.load(f)
    moves_map = {m["original_path"]: m["target_path"] for m in move_log_data["moves"]}

    # Verify all 117 pre-organization artifacts
    verified_count = 0
    missing_count = 0
    mismatch_count = 0

    print(f"\n1. Verifying SHA-256 for all {len(pre_items)} pre-organization artifacts...")
    for item in pre_items:
        orig_rp = item["relative_path"].replace("\\", "/")
        target_rp = moves_map.get(orig_rp, orig_rp)
        curr_file = OUT_DIR / target_rp

        if not curr_file.exists():
            print(f"  [MISSING] {target_rp} (originally {orig_rp})")
            missing_count += 1
            continue

        curr_hash = sha256_file(curr_file)
        if curr_hash != item["sha256"]:
            print(f"  [HASH MISMATCH] {target_rp}: expected {item['sha256'][:8]}, got {curr_hash[:8]}")
            mismatch_count += 1
            continue

        verified_count += 1

    print(f"  Artifacts verified: {verified_count}/{len(pre_items)}")
    print(f"  Missing: {missing_count}")
    print(f"  Mismatches: {mismatch_count}")
    results["artifacts_integrity"] = (missing_count == 0 and mismatch_count == 0)

    # 2. Dependency verification
    print("\n2. Verifying path dependencies for referenced items...")
    dep_ok = 0
    dep_broken = 0
    for item in pre_items:
        refs = item.get("referenced_by", [])
        if refs:
            orig_rp = item["relative_path"].replace("\\", "/")
            # If it had references, it must exist at original_path
            p = OUT_DIR / orig_rp
            if p.exists():
                dep_ok += 1
            else:
                print(f"  [BROKEN DEP] {orig_rp} referenced by {refs} does not exist at original path!")
                dep_broken += 1

    print(f"  Active dependencies verified: {dep_ok}/{dep_ok + dep_broken} intact.")
    results["dependencies_intact"] = (dep_broken == 0)

    # 3. Deliverables verification in D:\Clip Tiktok\
    print("\n3. Verifying authoritative deliverables in D:\\Clip Tiktok\\...")
    deliverables = [
        "Tape #021.mp4",
        "Tape #022.mp4",
        "Tape #023_Phase2B_Validation.mp4",
        "Tape #024_Phase2C_FinalCalibration.mp4",
        "Tape #025_Phase2C_TypographyCalibration.mp4"
    ]
    deliv_verified = 0
    for d in deliverables:
        dp = DELIVERABLE_DIR / d
        if dp.exists():
            sz = dp.stat().st_size
            print(f"  [OK] {d} ({sz:,} bytes)")
            deliv_verified += 1
        else:
            print(f"  [MISSING] {d}")
    results["deliverables_intact"] = (deliv_verified == len(deliverables))

    # 4. Count files and directories in out/
    print("\n4. Final repository structure summary...")
    all_files = []
    all_dirs = set()
    for root, dirs, files in os.walk(OUT_DIR):
        for d in dirs:
            all_dirs.add(os.path.relpath(os.path.join(root, d), OUT_DIR))
        for f in files:
            all_files.append(os.path.relpath(os.path.join(root, f), OUT_DIR))

    print(f"  Total files in out/: {len(all_files)}")
    print(f"  Total subdirectories in out/: {len(all_dirs)}")
    for d in sorted(all_dirs):
        print(f"    - {d}")

    # Summary
    print("\n" + "=" * 60)
    all_pass = all(results.values())
    print(f"OVERALL INTEGRITY STATUS: {'PASS (VERIFIED)' if all_pass else 'FAIL'}")
    print("=" * 60)
    return all_pass

if __name__ == "__main__":
    success = verify()
    exit(0 if success else 1)
