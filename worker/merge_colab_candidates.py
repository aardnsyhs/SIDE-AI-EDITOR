#!/usr/bin/env python3
"""Merge per-slice Colab Plane 1 v2 candidates.json files into one VOD ledger.

Gap this closes (found 2026-11-27): the v2 notebook (cell 7 / cell 9) tells
the user to "gabungkan kandidatnya di window_clusterer lokal" for a long
VOD, but `scripts/intelligence/window_clusterer.py` in
aardnsyhs/SIDE-AI-EDITOR (main, commit 26473af, read 2026-11-27) works on an
`IntegratedTimeline` of `UnifiedTimelineEvent` objects — it has no ingestion
for Colab `candidates.json` ledgers at all. There was no bridge.

What each slice ledger actually contains:
  * `vod_id` / `job_id` = the slice filename, e.g. `vod_subslice_180s_001`
    (notebook cell 1: JOB_ID is derived from VIDEO_PATH's basename).
  * All times (`core_start_sec`, `window_start_sec`, `speech_segments`, ...)
    are *slice-relative* (0..~180), not VOD-absolute. Merging the files
    naively would stack ten candidates on top of each other at 0-180s.
  * One candidate per slice, `candidate_id = colab-<JOB_ID>-001`.

This script re-bases every time field by the slice's offset in the VOD and
writes a single ledger the local review UI / render flow can load. Word
timings inside speech_segments are rebased by the same offset.

Offset rule: slices are sorted by the `_NNN` suffix in their job_id
(`<stem>_subslice_180s_001`, ...). A slice's offset is the *cumulative sum
of the preceding slices' `total_duration_sec`* from their own ledgers, so
keyframe drift from `split_vod_180s.py` (`-c copy` cuts land on the nearest
keyframe, so a slice may be a few seconds off 180s) is accounted for.
If a slice in the middle is missing, the script refuses to guess and
fails loudly — a silent wrong offset would misplace every later clip.

Usage (Windows / local, stdlib only):
    python merge_colab_candidates.py <jobs_dir> --vod-id <vod_stem> -o merged.json
    # <jobs_dir> holds one folder per slice, each with output/candidates.json
    # and output/.done  (the Drive layout from the v2 notebook), OR a flat
    # folder of candidates.json files named <job_id>.candidates.json.
    python merge_colab_candidates.py .\\jobs --vod-id vod_30min -o merged.json

    # With a single 15s test slice, offset is 0 and the output is just a
    # re-validated copy under the VOD id:
    python merge_colab_candidates.py .\\jobs --vod-id source_slice_15s

Checks performed (fail-closed, like the rest of the pipeline):
  * every slice must have its `.done` marker (notebook cell 7) — a
    candidates.json without `.done` may be half-written; it is skipped
    only with --allow-missing-done, otherwise the run aborts.
  * every ledger must parse, have exactly the expected candidate_id
    prefix for its job, and have non-overlapping offsets after rebasing.
  * duplicate candidate_ids across slices abort the run.
  * slice indices must be contiguous from 001 (a gap aborts).

What this does NOT do (deliberately):
  * It does not run `window_clusterer` — merged candidates are still
    180s slice windows, not 15-90s final clips. Gate 7 (15-90s) still
    applies at trim/cluster time locally, exactly as the notebook's
    cell 8 NOTE says. The merged ledger is for triage/review, not render.
  * It does not recompute Qwen scores or trust `layak_render` — those
    fields pass through untouched, with the slice offset recorded in
    each candidate's provenance so the origin stays auditable.
"""
import argparse
import json
import re
import sys
from pathlib import Path

SLICE_RE = re.compile(r"^(?P<stem>.+?)_subslice_180s_(?P<idx>\d+)$")
TIME_FIELDS = (
    "core_start_sec", "core_end_sec",
    "window_start_sec", "window_end_sec",
    "suggested_trim_in_sec", "suggested_trim_out_sec",
    "trim_start_sec", "trim_end_sec",
    "original_start_sec", "original_end_sec",
    # Absolute attention-beat start (schema v2); attention_offset_sec is
    # relative to core start and stays unchanged.
    "attention_start_sec",
)
# Fields that are durations / margins, not absolute times: left unchanged.
# window_duration_sec, original_duration, pre/post margins stay as-is.


def parse_slice_index(job_id: str):
    """Return (stem, 1-based index) for a subslice job_id, else (job_id, 1)."""
    m = SLICE_RE.match(job_id)
    if m:
        return m.group("stem"), int(m.group("idx"))
    return job_id, 1


def shift_candidate(cand: dict, offset: float, job_id: str) -> dict:
    """Return a copy of one candidate with all absolute times rebased."""
    c = json.loads(json.dumps(cand))  # deep copy, stdlib only
    for f in TIME_FIELDS:
        if f in c and isinstance(c[f], (int, float)):
            c[f] = round(float(c[f]) + offset, 3)
    for seg in c.get("speech_segments") or []:
        if isinstance(seg, dict):
            if isinstance(seg.get("start_sec"), (int, float)):
                seg["start_sec"] = round(float(seg["start_sec"]) + offset, 3)
            if isinstance(seg.get("end_sec"), (int, float)):
                seg["end_sec"] = round(float(seg["end_sec"]) + offset, 3)
            # Word timings inside the segment are rebased by the same offset,
            # so words stay VOD-absolute together with their segment.
            for word in seg.get("words") or []:
                if isinstance(word, dict):
                    if isinstance(word.get("start_sec"), (int, float)):
                        word["start_sec"] = round(float(word["start_sec"]) + offset, 3)
                    if isinstance(word.get("end_sec"), (int, float)):
                        word["end_sec"] = round(float(word["end_sec"]) + offset, 3)
    prov = c.setdefault("provenance", {})
    if isinstance(prov, dict):
        prov["slice_job_id"] = job_id
        prov["slice_offset_sec"] = round(offset, 3)
        ft = prov.get("frame_times_sec")
        if isinstance(ft, list):
            prov["frame_times_sec"] = [
                round(float(t) + offset, 3) for t in ft
                if isinstance(t, (int, float))
            ]
    lims = c.setdefault("limitations", [])
    if isinstance(lims, list):
        lims.append(
            f"Times rebased by merge_colab_candidates.py: slice offset "
            f"{offset:.3f}s from job {job_id} (slice-relative in Colab output)."
        )
    return c


def discover_slices(jobs_dir: Path):
    """Find (job_id, candidates_path, done_path_or_None) for each slice."""
    found = []
    # Layout A: jobs/<job_id>/output/candidates.json (+ .done)
    for out_dir in sorted(jobs_dir.glob("*/output")):
        cand = out_dir / "candidates.json"
        if cand.is_file():
            found.append((out_dir.parent.name, cand, out_dir / ".done"))
    # Layout B: flat folder of <job_id>.candidates.json
    if not found:
        for cand in sorted(jobs_dir.glob("*.candidates.json")):
            job_id = cand.name[: -len(".candidates.json")]
            found.append((job_id, cand, cand.with_suffix(".done")))
    if not found:
        # Layout C: flat folder of candidates.json files in per-slice subdirs
        for cand in sorted(jobs_dir.glob("*/candidates.json")):
            found.append((cand.parent.name, cand, cand.parent / ".done"))
    return found


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("jobs_dir", type=Path,
                    help="Folder with one subfolder per slice (jobs/<job_id>/output/)")
    ap.add_argument("--vod-id", required=True,
                    help="VOD stem for the merged ledger, e.g. vod_30min")
    ap.add_argument("-o", "--output", type=Path, default=None,
                    help="Output path (default <vod-id>_merged_candidates.json)")
    ap.add_argument("--allow-missing-done", action="store_true",
                    help="Include slices whose .done marker is absent (not recommended)")
    args = ap.parse_args()

    slices = discover_slices(args.jobs_dir)
    if not slices:
        print(f"ERROR: no candidates.json found under {args.jobs_dir}", file=sys.stderr)
        return 2

    parsed = []
    for job_id, cand_path, done_path in slices:
        stem, idx = parse_slice_index(job_id)
        try:
            ledger = json.loads(cand_path.read_text(encoding="utf-8"))
        except Exception as e:  # noqa: BLE001 - report and abort, don't guess
            print(f"ERROR: {cand_path} is not valid JSON: {e}", file=sys.stderr)
            return 2
        if done_path is None or not done_path.is_file():
            msg = f"{job_id}: .done marker missing at {done_path}"
            if args.allow_missing_done:
                print(f"WARNING: {msg} — including anyway (--allow-missing-done)")
            else:
                print(f"ERROR: {msg}. Refusing to merge; re-run that slice "
                      f"in Colab or pass --allow-missing-done.", file=sys.stderr)
                return 2
        cands = ledger.get("candidates")
        if not isinstance(cands, list) or not cands:
            print(f"ERROR: {job_id}: no candidates in {cand_path}", file=sys.stderr)
            return 2
        for c in cands:
            cid = str(c.get("candidate_id", ""))
            if not cid.startswith(f"colab-{job_id}-"):
                print(f"ERROR: {job_id}: candidate_id {cid!r} does not match "
                      f"its slice job — wrong file in this folder?", file=sys.stderr)
                return 2
        parsed.append({
            "job_id": job_id, "stem": stem, "idx": idx,
            "duration": float(ledger.get("total_duration_sec") or 0.0),
            "candidates": cands, "path": cand_path,
        })

    # Contiguity: subslice indices must run 001..N with no gap.
    subslices = [p for p in parsed if SLICE_RE.match(p["job_id"])]
    if subslices:
        idxs = sorted(p["idx"] for p in subslices)
        if idxs != list(range(1, len(idxs) + 1)):
            print(f"ERROR: slice indices not contiguous: {idxs} — a middle "
                  f"slice is missing, offsets after the gap would be wrong.",
                  file=sys.stderr)
            return 2
        if len(subslices) != len(parsed):
            print("ERROR: mixing subslice jobs with non-subslice jobs in one "
                  "merge is not supported.", file=sys.stderr)
            return 2

    parsed.sort(key=lambda p: p["idx"])
    merged_candidates = []
    seen_ids = set()
    offset = 0.0
    total_duration = 0.0
    for p in parsed:
        for c in p["candidates"]:
            cid = str(c.get("candidate_id"))
            if cid in seen_ids:
                print(f"ERROR: duplicate candidate_id {cid!r} across slices.",
                      file=sys.stderr)
                return 2
            seen_ids.add(cid)
            merged_candidates.append(shift_candidate(c, offset, p["job_id"]))
        offset += p["duration"]
        total_duration += p["duration"]

    # Sanity: rebased windows must not overlap (each slice is disjoint).
    windows = sorted(
        (c["window_start_sec"], c["window_end_sec"], c["candidate_id"])
        for c in merged_candidates
        if isinstance(c.get("window_start_sec"), (int, float))
    )
    for (s1, e1, id1), (s2, e2, _id2) in zip(windows, windows[1:]):
        if s2 < e1 - 0.001:
            print(f"ERROR: rebased windows overlap: {id1} {s1}-{e1} vs "
                  f"{s2}-{e2}. Offsets are wrong — check slice durations.",
                  file=sys.stderr)
            return 2

    merged_candidates.sort(key=lambda c: c.get("window_start_sec", 0.0))
    by_status: dict = {}
    by_scenario: dict = {}
    for c in merged_candidates:
        by_status[str(c.get("status", "?"))] = by_status.get(str(c.get("status", "?")), 0) + 1
        by_scenario[str(c.get("scenario", "?"))] = by_scenario.get(str(c.get("scenario", "?")), 0) + 1

    out_path = args.output or Path(f"{args.vod_id}_merged_candidates.json")
    merged = {
        "vod_id": args.vod_id,
        "job_id": f"merged-{args.vod_id}",
        "total_duration_sec": round(total_duration, 3),
        "generated_at": None,  # set by caller if needed; no fake timestamp
        "generator_version": "colab-merge-1.0.0",
        "source_slices": [p["job_id"] for p in parsed],
        "candidates": merged_candidates,
        "summary": {
            "total": len(merged_candidates),
            "slices": len(parsed),
            "by_status": by_status,
            "by_scenario": by_scenario,
            "note": ("Slice windows are 180s each; trim/cluster locally to "
                     "15-90s final clips (Gate 7) before render. Times are "
                     "VOD-absolute after rebasing."),
        },
    }
    out_path.write_text(json.dumps(merged, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"merged {len(parsed)} slice(s), {len(merged_candidates)} candidate(s) "
          f"-> {out_path}  (total {total_duration:.1f}s, vod_id={args.vod_id})")
    for c in merged_candidates:
        print(f"  {c['candidate_id']}: {c.get('scenario')} "
              f"score={c.get('ranking_score')} "
              f"window={c.get('window_start_sec')}-{c.get('window_end_sec')}s "
              f"status={c.get('status')}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
