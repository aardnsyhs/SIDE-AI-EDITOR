"""
Comprehensive analysis of out/ inventory for Phase 2C repository organization.
"""
import json
from pathlib import Path

def main():
    inv_path = Path("out/pre_organization_inventory.json")
    with open(inv_path, "r", encoding="utf-8") as f:
        items = json.load(f)

    print(f"Total items in inventory: {len(items)}")

    # Analyze references
    unreferenced = []
    referenced = []

    for item in items:
        rp = item["relative_path"].replace("\\", "/")
        refs = item.get("referenced_by", [])
        if refs:
            referenced.append((rp, refs, item["size_bytes"], item["sha256"]))
        else:
            unreferenced.append((rp, item["size_bytes"], item["sha256"]))

    print(f"\nUnreferenced items (safe to relocate): {len(unreferenced)}")
    for rp, sz, h in sorted(unreferenced):
        print(f"  {rp:55s} {sz:>10d} bytes")

    print(f"\nReferenced items (candidates to retain in place): {len(referenced)}")
    for rp, refs, sz, h in sorted(referenced):
        ref_str = ", ".join(refs)
        print(f"  {rp:55s} [{len(refs)} refs: {ref_str}]")

if __name__ == "__main__":
    main()
