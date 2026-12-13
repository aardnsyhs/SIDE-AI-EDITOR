import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "worker"))
from merge_colab_candidates import resolve_window_overlaps


def cand(cid, ws, we, cs, ce, score=8.0):
    return {"candidate_id": cid, "window_start_sec": ws, "window_end_sec": we,
            "core_start_sec": cs, "core_end_sec": ce, "ranking_score": score,
            "provenance": {}, "limitations": []}


def test_live_overlap_distinct_cores_kept_both():
    # Live 2026-12-14 job mxm7g7wp exact windows.
    a = cand("colab-x-002", 268.96, 332.0, 283.96, 332.0)
    b = cand("colab-x-003", 300.7, 381.1, 332.0, 381.1)
    kept, warnings = resolve_window_overlaps([a, b])
    assert len(kept) == 2
    assert warnings and "distinct cores" in warnings[0]
    assert kept[0]["provenance"]["overlap_warning"]


def test_same_core_moment_deduped_higher_score():
    a = cand("colab-x-001", 100.0, 160.0, 110.0, 150.0, score=7.0)
    b = cand("colab-x-002", 105.0, 165.0, 112.0, 152.0, score=9.0)
    kept, warnings = resolve_window_overlaps([a, b])
    assert len(kept) == 1
    assert kept[0]["candidate_id"] == "colab-x-002"
    assert kept[0]["provenance"]["overlap_deduped_candidate_ids"] == ["colab-x-001"]


def test_slice_boundary_touching_windows_no_warning():
    a = cand("colab-x-001", 0.0, 180.0, 20.0, 60.0)
    b = cand("colab-x-002", 180.0, 360.0, 200.0, 240.0)
    kept, warnings = resolve_window_overlaps([a, b])
    assert len(kept) == 2 and warnings == []


def test_no_window_fields_pass_through():
    kept, warnings = resolve_window_overlaps([{"candidate_id": "x"}])
    assert len(kept) == 1 and warnings == []
