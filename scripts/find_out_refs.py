import re
from pathlib import Path

scripts = list(Path("scripts").glob("*.py"))
out_refs = {}

for s in scripts:
    text = s.read_text(encoding="utf-8", errors="ignore")
    matches = re.findall(r"['\"](out[/\\].*?)['\"]", text)
    if matches:
        out_refs[s.name] = sorted(list(set(matches)))

for s, refs in sorted(out_refs.items()):
    print(f"=== {s} ===")
    for r in refs:
        print(f"  {r}")
