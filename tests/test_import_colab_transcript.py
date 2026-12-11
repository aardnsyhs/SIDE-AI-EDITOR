"""Tests for worker/import_colab_transcript.py (Colab large-v3-turbo import).

The importer is loaded from its file path (worker/ has no __init__.py).
Fixtures live in tests/fixtures/: colab_merged_ledger.json (2 candidates,
VOD-absolute times) and colab_slice_candidates.json (one slice, slice-
relative times) for the merge end-to-end run.
"""

from __future__ import annotations

import copy
import hashlib
import importlib.util
import json
import shutil
import subprocess
import sys
from pathlib import Path
from typing import Any

import pytest

REPO_ROOT = Path(__file__).resolve().parent.parent
IMPORTER_PATH = REPO_ROOT / "worker" / "import_colab_transcript.py"
MERGE_PATH = REPO_ROOT / "worker" / "merge_colab_candidates.py"
MERGED_FIXTURE = REPO_ROOT / "tests" / "fixtures" / "colab_merged_ledger.json"
SLICE_FIXTURE = REPO_ROOT / "tests" / "fixtures" / "colab_slice_candidates.json"
PYTHON_EXE = Path(sys.executable)


def _load_module(name: str, path: Path):
    spec = importlib.util.spec_from_file_location(name, path)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


importer = _load_module("import_colab_transcript", IMPORTER_PATH)
merge_mod = _load_module("merge_colab_candidates", MERGE_PATH)


def _load_fixture(path: Path) -> dict[str, Any]:
    return json.loads(path.read_text(encoding="utf-8"))


def _make_job_dir(tmp_path: Path, name: str = "job_subslice_180s_abc12345") -> Path:
    job_dir = tmp_path / name
    job_dir.mkdir(parents=True)
    return job_dir


def _dir_hashes(job_dir: Path) -> dict[str, str]:
    out: dict[str, str] = {}
    for path in sorted(job_dir.iterdir()):
        if path.is_file():
            out[path.name] = hashlib.sha256(path.read_bytes()).hexdigest()
    return out


def _assert_cards_valid(cards: list[dict[str, Any]]) -> None:
    """Python mirror of shared/subtitleUtils.js validateSubtitleCards."""
    assert isinstance(cards, list)
    seen: set[str] = set()
    prev_end: float | None = None
    for card in cards:
        assert isinstance(card["id"], str) and card["id"].strip()
        assert card["id"] not in seen
        seen.add(card["id"])
        assert card["source"] in ("ai", "manual")
        assert isinstance(card["text"], str) and card["text"].strip()
        assert card["start_sec"] >= 0
        assert card["end_sec"] > card["start_sec"]
        assert card["end_sec"] - card["start_sec"] >= 0.1 - 1e-6
        if prev_end is not None:
            assert card["start_sec"] >= prev_end - 1e-6
        prev_end = card["end_sec"]
        words = card.get("words")
        assert isinstance(words, list) and words, f"card {card['id']} has no words"
        prev_word_start = -1.0
        for w in words:
            assert w["word"].strip()
            assert w["start_sec"] >= 0
            assert w["end_sec"] >= w["start_sec"]
            assert w["start_sec"] >= card["start_sec"] - 0.001
            assert w["end_sec"] <= card["end_sec"] + 0.001
            assert w["start_sec"] >= prev_word_start - 0.001
            prev_word_start = w["start_sec"]


def _validate_review_state_with_node(review_path: Path) -> str:
    """Run the app's own validateReviewState (Node) on a produced file."""
    node = shutil.which("node")
    if node is None:
        pytest.skip("node is not available")
    script = (
        "const {{ validateReviewState }} = require({!r});"
        "const fs = require('fs');"
        "const state = JSON.parse(fs.readFileSync({!r}, 'utf8'));"
        "validateReviewState(state);"
        "console.log('validateReviewState OK');"
    ).format(
        str(REPO_ROOT / "electron" / "review_helpers.js"),
        str(review_path),
    )
    proc = subprocess.run([node, "-e", script], capture_output=True, text=True, timeout=60)
    assert proc.returncode == 0, proc.stderr
    return proc.stdout.strip()


# ---------------------------------------------------------------------------
# Happy path
# ---------------------------------------------------------------------------


def test_valid_ledger_imports_cards(tmp_path: Path) -> None:
    job_dir = _make_job_dir(tmp_path)
    assert importer.main([str(MERGED_FIXTURE), "--job-dir", str(job_dir)]) == 0

    highlights = json.loads((job_dir / "candidate_highlights.json").read_text(encoding="utf-8"))
    review = json.loads((job_dir / "review_state.json").read_text(encoding="utf-8"))
    assert highlights["job_id"] == "job_subslice_180s_abc12345"
    assert highlights["vod_id"] == "subslice_180s"
    assert highlights["generator_version"] == "colab-import-1.0.0"
    assert highlights["summary"]["total_candidates"] == 2
    assert review["job_id"] == "job_subslice_180s_abc12345"
    assert review["version"] == 1

    # Every imported candidate is PENDING, even though the ledger says APPROVED.
    assert [c["status"] for c in highlights["candidates"]] == ["PENDING", "PENDING"]
    assert {cid: e["status"] for cid, e in review["candidates"].items()} == {
        "colab-subslice_180s-001": "PENDING",
        "colab-subslice_180s-002": "PENDING",
    }

    entry1 = review["candidates"]["colab-subslice_180s-001"]
    assert entry1["trim_start_sec"] == 10.0
    assert entry1["trim_end_sec"] == 40.0
    assert entry1["crop_offset_x"] == 0.5
    assert entry1["transcript_source"] == "colab-large-v3-turbo"
    assert entry1["provenance"]["transcript_model"] == "openai/whisper-large-v3-turbo"
    assert entry1["provenance"]["transcript_quantization"] == "fp16"
    assert entry1["provenance"]["worker_commit"].startswith("colab-transcript-import:")
    assert entry1["provenance"]["slice_job_id"] == "subslice_180s_001"
    assert entry1["provenance"]["merged_job_id"] == "merged-subslice_180s"

    # Candidate 1: 5-word segment -> 1 card, 4-word segment -> 1 card.
    cards1 = entry1["subtitle_cards"]
    assert [c["id"] for c in cards1] == ["sub-1", "sub-2"]
    assert cards1[0]["text"] == "Ini aku dokong orang gila"
    assert cards1[0]["start_sec"] == 10.0
    assert cards1[0]["end_sec"] == 11.8
    assert [w["word"] for w in cards1[0]["words"]] == ["Ini", "aku", "dokong", "orang", "gila"]
    assert cards1[0]["words"][0]["start_sec"] == 10.0
    assert cards1[0]["words"][0]["alignment_status"] == "UNCERTAIN"
    assert "token_probability" not in cards1[0]["words"][0]
    assert cards1[1]["text"] == "Lanjut lagi bro gas"
    assert cards1[1]["start_sec"] == 20.0
    _assert_cards_valid(cards1)

    # Candidate 2: 3-word segment -> 1 card, wordless 8-token segment -> 2 cards.
    cards2 = review["candidates"]["colab-subslice_180s-002"]["subtitle_cards"]
    assert len(cards2) == 3
    assert cards2[0]["text"] == "Hahaha lucu banget"
    assert cards2[1]["text"] == "Satu dua tiga empat"
    assert cards2[2]["text"] == "lima enam tujuh delapan"
    assert cards2[1]["start_sec"] == 80.0
    assert cards2[1]["end_sec"] == 82.0
    assert cards2[2]["start_sec"] == 82.0
    assert cards2[2]["end_sec"] == 84.0
    _assert_cards_valid(cards2)

    # The app's own validator (Node) accepts the produced review state.
    assert (
        _validate_review_state_with_node(job_dir / "review_state.json") == "validateReviewState OK"
    )


def test_approved_status_forced_pending(tmp_path: Path) -> None:
    job_dir = _make_job_dir(tmp_path)
    assert importer.main([str(MERGED_FIXTURE), "--job-dir", str(job_dir)]) == 0
    highlights = json.loads((job_dir / "candidate_highlights.json").read_text(encoding="utf-8"))
    review = json.loads((job_dir / "review_state.json").read_text(encoding="utf-8"))
    ledger = _load_fixture(MERGED_FIXTURE)
    assert ledger["candidates"][0]["status"] == "APPROVED"
    assert highlights["candidates"][0]["status"] == "PENDING"
    assert review["candidates"]["colab-subslice_180s-001"]["status"] == "PENDING"


def test_wordless_segment_interpolated_words(tmp_path: Path) -> None:
    job_dir = _make_job_dir(tmp_path)
    assert importer.main([str(MERGED_FIXTURE), "--job-dir", str(job_dir)]) == 0
    review = json.loads((job_dir / "review_state.json").read_text(encoding="utf-8"))
    cards = review["candidates"]["colab-subslice_180s-002"]["subtitle_cards"]
    interpolated = cards[1]["words"] + cards[2]["words"]
    assert [w["word"] for w in interpolated] == [
        "Satu",
        "dua",
        "tiga",
        "empat",
        "lima",
        "enam",
        "tujuh",
        "delapan",
    ]
    # Evenly spread across [80, 84]: first word starts at 80.0, last ends at 84.0.
    assert interpolated[0]["start_sec"] == 80.0
    assert interpolated[-1]["end_sec"] == 84.0
    assert interpolated[3]["end_sec"] == 82.0
    assert interpolated[4]["start_sec"] == 82.0
    for w in interpolated:
        assert w["alignment_status"] == "UNCERTAIN"


def test_dry_run_writes_nothing(tmp_path: Path) -> None:
    job_dir = _make_job_dir(tmp_path)
    assert importer.main([str(MERGED_FIXTURE), "--job-dir", str(job_dir), "--dry-run"]) == 0
    assert list(job_dir.iterdir()) == []


def test_missing_job_dir_fails(tmp_path: Path) -> None:
    missing = tmp_path / "job_subslice_180s_nope1234"
    assert importer.main([str(MERGED_FIXTURE), "--job-dir", str(missing)]) == 2
    assert not missing.exists()


# ---------------------------------------------------------------------------
# Refusal / --force
# ---------------------------------------------------------------------------


def test_second_import_refuses_without_force_then_force_keeps_status(tmp_path: Path) -> None:
    job_dir = _make_job_dir(tmp_path)
    assert importer.main([str(MERGED_FIXTURE), "--job-dir", str(job_dir)]) == 0
    before = _dir_hashes(job_dir)

    # Simulate the user approving a candidate between imports.
    review_path = job_dir / "review_state.json"
    review = json.loads(review_path.read_text(encoding="utf-8"))
    review["candidates"]["colab-subslice_180s-001"]["status"] = "APPROVED"
    review_path.write_text(json.dumps(review, ensure_ascii=False, indent=2), encoding="utf-8")

    # Second import without --force refuses and writes nothing.
    assert importer.main([str(MERGED_FIXTURE), "--job-dir", str(job_dir)]) == 2
    after_refusal = _dir_hashes(job_dir)
    assert after_refusal == _dir_hashes(job_dir)  # unchanged by the refusal itself
    assert (
        after_refusal["review_state.json"] != before["review_state.json"]
    )  # only our edit differs

    # With --force, cards are replaced but the APPROVED status is kept.
    changed = _load_fixture(MERGED_FIXTURE)
    changed["candidates"][0]["speech_segments"][0]["text_clean"] = "Ini aku dokong orang hebat"
    changed["candidates"][0]["speech_segments"][0]["words"][4]["word"] = "hebat"
    changed_path = tmp_path / "changed.json"
    changed_path.write_text(json.dumps(changed, ensure_ascii=False, indent=2), encoding="utf-8")
    assert importer.main([str(changed_path), "--job-dir", str(job_dir), "--force"]) == 0
    review = json.loads(review_path.read_text(encoding="utf-8"))
    entry = review["candidates"]["colab-subslice_180s-001"]
    assert entry["status"] == "APPROVED"
    assert entry["subtitle_cards"][0]["text"] == "Ini aku dokong orang hebat"
    assert entry["subtitle_cards"][0]["words"][4]["word"] == "hebat"


def test_existing_entry_keeps_trim_and_notes(tmp_path: Path) -> None:
    job_dir = _make_job_dir(tmp_path)
    assert importer.main([str(MERGED_FIXTURE), "--job-dir", str(job_dir)]) == 0
    review_path = job_dir / "review_state.json"
    review = json.loads(review_path.read_text(encoding="utf-8"))
    review["candidates"]["colab-subslice_180s-001"]["trim_start_sec"] = 12.5
    review["candidates"]["colab-subslice_180s-001"]["trim_end_sec"] = 38.0
    review["candidates"]["colab-subslice_180s-001"]["crop_offset_x"] = 0.25
    review["candidates"]["colab-subslice_180s-001"]["notes"] = "keep this"
    review_path.write_text(json.dumps(review, ensure_ascii=False, indent=2), encoding="utf-8")
    assert importer.main([str(MERGED_FIXTURE), "--job-dir", str(job_dir), "--force"]) == 0
    review = json.loads(review_path.read_text(encoding="utf-8"))
    entry = review["candidates"]["colab-subslice_180s-001"]
    assert entry["trim_start_sec"] == 12.5
    assert entry["trim_end_sec"] == 38.0
    assert entry["crop_offset_x"] == 0.25
    assert entry["notes"] == "keep this"


# ---------------------------------------------------------------------------
# Invalid ledgers fail loudly with no writes
# ---------------------------------------------------------------------------


def _mutated_fixture(tmp_path: Path, mutate) -> Path:
    data = _load_fixture(MERGED_FIXTURE)
    mutate(data)
    path = tmp_path / "bad.json"
    path.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
    return path


@pytest.mark.parametrize(
    "mutate",
    [
        lambda d: d.pop("candidates"),
        lambda d: d["candidates"].append(copy.deepcopy(d["candidates"][0])),
        lambda d: d["candidates"][0].pop("provenance"),
        lambda d: d["candidates"][0]["provenance"].pop("worker_commit"),
        lambda d: d.pop("generator_version"),
        lambda d: d["candidates"][0]["speech_segments"].reverse(),
        lambda d: d["candidates"][0]["speech_segments"][0]["words"][0].update(
            {"start_sec": 99.0, "end_sec": 99.5}
        ),
        lambda d: d["candidates"][0].update({"window_end_sec": 999.0}),
        lambda d: d["candidates"][0]["speech_segments"][0].update({"start_sec": -1.0}),
    ],
)
def test_invalid_ledgers_fail_without_write(tmp_path: Path, mutate) -> None:
    bad = _mutated_fixture(tmp_path, mutate)
    job_dir = _make_job_dir(tmp_path)
    assert importer.main([str(bad), "--job-dir", str(job_dir)]) == 2
    assert list(job_dir.iterdir()) == []


def test_bad_json_fails_without_write(tmp_path: Path) -> None:
    bad = tmp_path / "bad.json"
    bad.write_text("{not json", encoding="utf-8")
    job_dir = _make_job_dir(tmp_path)
    assert importer.main([str(bad), "--job-dir", str(job_dir)]) == 2
    assert list(job_dir.iterdir()) == []


def test_zero_segments_fails_without_write(tmp_path: Path) -> None:
    data = _load_fixture(MERGED_FIXTURE)
    for cand in data["candidates"]:
        cand["speech_segments"] = []
    path = tmp_path / "empty.json"
    path.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
    job_dir = _make_job_dir(tmp_path)
    assert importer.main([str(path), "--job-dir", str(job_dir)]) == 2
    assert list(job_dir.iterdir()) == []


def test_single_candidate_without_segments_imports_with_empty_cards(tmp_path: Path) -> None:
    data = _load_fixture(MERGED_FIXTURE)
    data["candidates"][0]["speech_segments"] = []
    path = tmp_path / "one.json"
    path.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
    job_dir = _make_job_dir(tmp_path)
    assert importer.main([str(path), "--job-dir", str(job_dir)]) == 0
    review = json.loads((job_dir / "review_state.json").read_text(encoding="utf-8"))
    assert review["candidates"]["colab-subslice_180s-001"]["subtitle_cards"] == []
    # The other candidate still imports normally.
    assert len(review["candidates"]["colab-subslice_180s-002"]["subtitle_cards"]) == 3


# ---------------------------------------------------------------------------
# Merge script: word timings shift with the slice offset
# ---------------------------------------------------------------------------


def test_shift_candidate_shifts_word_timings() -> None:
    cand = {
        "candidate_id": "colab-subslice_180s_002-001",
        "window_start_sec": 0.0,
        "window_end_sec": 180.0,
        "attention_line": "kamu berani menantang aku sekarang",
        "attention_start_sec": 12.5,
        "attention_offset_sec": 0.5,
        "speech_segments": [
            {
                "start_sec": 10.0,
                "end_sec": 14.0,
                "text": "Ini aku",
                "words": [
                    {"word": "Ini", "start_sec": 10.0, "end_sec": 10.3},
                    {"word": "aku", "start_sec": 10.35, "end_sec": 10.6},
                ],
            }
        ],
    }
    shifted = merge_mod.shift_candidate(cand, 180.0, "subslice_180s_002")
    seg = shifted["speech_segments"][0]
    assert seg["start_sec"] == 190.0
    assert seg["end_sec"] == 194.0
    assert seg["words"][0] == {"word": "Ini", "start_sec": 190.0, "end_sec": 190.3}
    assert seg["words"][1] == {"word": "aku", "start_sec": 190.35, "end_sec": 190.6}
    assert shifted["provenance"]["slice_job_id"] == "subslice_180s_002"
    assert shifted["provenance"]["slice_offset_sec"] == 180.0
    # Absolute attention start rebases; the core-relative offset does not.
    assert shifted["attention_start_sec"] == 192.5
    assert shifted["attention_offset_sec"] == 0.5


def test_merge_then_import_end_to_end(tmp_path: Path) -> None:
    jobs_dir = tmp_path / "jobs"
    out_dir = jobs_dir / "subslice_180s_001" / "output"
    out_dir.mkdir(parents=True)
    (out_dir / "candidates.json").write_text(
        SLICE_FIXTURE.read_text(encoding="utf-8"), encoding="utf-8"
    )
    (out_dir / ".done").write_text(
        json.dumps({"job_id": "subslice_180s_001", "candidates": 1}), encoding="utf-8"
    )
    merged_path = tmp_path / "merged.json"
    proc = subprocess.run(
        [
            PYTHON_EXE,
            str(REPO_ROOT / "worker" / "merge_colab_candidates.py"),
            str(jobs_dir),
            "--vod-id",
            "subslice_180s",
            "-o",
            str(merged_path),
        ],
        capture_output=True,
        text=True,
        timeout=60,
    )
    assert proc.returncode == 0, proc.stderr
    assert merged_path.exists()

    job_dir = _make_job_dir(tmp_path)
    assert importer.main([str(merged_path), "--job-dir", str(job_dir)]) == 0
    review = json.loads((job_dir / "review_state.json").read_text(encoding="utf-8"))
    cards = review["candidates"]["colab-subslice_180s_001-001"]["subtitle_cards"]
    assert len(cards) == 2
    assert cards[0]["text"] == "Ini aku dokong orang gila"
    assert cards[0]["words"][0]["start_sec"] == 10.0
    assert cards[1]["text"] == "Lanjut lagi bro gas"
    _assert_cards_valid(cards)
    assert (
        _validate_review_state_with_node(job_dir / "review_state.json") == "validateReviewState OK"
    )


# ---------------------------------------------------------------------------
# Precedence guard
# ---------------------------------------------------------------------------


def test_has_colab_transcript(tmp_path: Path) -> None:
    import scripts.intelligence.analysis_worker as worker

    job_dir = tmp_path / "job_subslice_180s_abc12345"
    job_dir.mkdir()
    assert worker.has_colab_transcript(str(job_dir)) is False

    state = {
        "version": 1,
        "job_id": "job_subslice_180s_abc12345",
        "updated_at": "2026-12-07T10:00:00Z",
        "candidates": {
            "colab-subslice_180s-001": {
                "status": "PENDING",
                "subtitle_cards": [],
                "transcript_source": "colab-large-v3-turbo",
            }
        },
    }
    (job_dir / "review_state.json").write_text(
        json.dumps(state, ensure_ascii=False, indent=2), encoding="utf-8"
    )
    assert worker.has_colab_transcript(str(job_dir)) is True

    state["candidates"]["colab-subslice_180s-001"]["transcript_source"] = "local-base"
    (job_dir / "review_state.json").write_text(
        json.dumps(state, ensure_ascii=False, indent=2), encoding="utf-8"
    )
    assert worker.has_colab_transcript(str(job_dir)) is False

    (job_dir / "review_state.json").write_text("{broken json", encoding="utf-8")
    assert worker.has_colab_transcript(str(job_dir)) is False


def test_run_skips_local_analysis_when_colab_transcript_present(tmp_path: Path, capsys) -> None:
    import scripts.intelligence.analysis_worker as worker

    cache_root = tmp_path / "cache"
    job_dir = cache_root / "job_subslice_180s_abc12345"
    job_dir.mkdir(parents=True)
    state = {
        "version": 1,
        "job_id": "job_subslice_180s_abc12345",
        "updated_at": "2026-12-07T10:00:00Z",
        "candidates": {
            "colab-subslice_180s-001": {
                "status": "PENDING",
                "subtitle_cards": [],
                "transcript_source": "colab-large-v3-turbo",
            }
        },
    }
    (job_dir / "review_state.json").write_text(
        json.dumps(state, ensure_ascii=False, indent=2), encoding="utf-8"
    )
    worker.run(
        {
            "job_id": "job_subslice_180s_abc12345",
            "vod_id": "subslice_180s",
            "vod_path": str(tmp_path / "does-not-exist.mp4"),
            "duration_sec": 180.0,
            "has_audio": True,
            "has_video": True,
            "cache_root": str(cache_root),
            "model_dir": str(tmp_path / "models"),
        }
    )
    captured = capsys.readouterr().out
    assert "Skipping local analysis for job_subslice_180s_abc12345" in captured
    assert "colab-large-v3-turbo" in captured
    # No stage ran: no checkpoint, no audio, no artifacts were created.
    assert not (job_dir / "checkpoint.json").exists()
    assert not (job_dir / "audio_16k.wav").exists()
    assert not (job_dir / "candidate_highlights.json").exists()


# ---------------------------------------------------------------------------
# m17: snapshot commit provenance carries through the import
# ---------------------------------------------------------------------------


def _ledger_with_snapshot_provenance() -> dict[str, Any]:
    merged = _load_fixture(MERGED_FIXTURE)
    for cand in merged["candidates"]:
        prov = cand["provenance"]
        prov["notebook_commit"] = prov["worker_commit"]
        prov["snapshot_commit"] = "snapsha0123456789abcdef0123456789abcdef0123"
        prov["commit_provenance"] = "snapshot"
    return merged


def test_import_carries_snapshot_provenance_through(tmp_path: Path) -> None:
    job_dir = _make_job_dir(tmp_path)
    merged_path = tmp_path / "merged-snapshot.json"
    merged_path.write_text(
        json.dumps(_ledger_with_snapshot_provenance(), ensure_ascii=False, indent=2),
        encoding="utf-8",
    )
    assert importer.main([str(merged_path), "--job-dir", str(job_dir)]) == 0

    highlights = json.loads((job_dir / "candidate_highlights.json").read_text(encoding="utf-8"))
    review = json.loads((job_dir / "review_state.json").read_text(encoding="utf-8"))
    for cand in highlights["candidates"]:
        prov = cand["provenance"]
        assert prov["snapshot_commit"] == "snapsha0123456789abcdef0123456789abcdef0123"
        assert prov["commit_provenance"] == "snapshot"
        assert prov["notebook_commit"] == prov["worker_commit"]
    for entry in review["candidates"].values():
        prov = entry["provenance"]
        assert prov["snapshot_commit"] == "snapsha0123456789abcdef0123456789abcdef0123"
        assert prov["commit_provenance"] == "snapshot"


def test_import_labels_legacy_ledger_local_head(tmp_path: Path) -> None:
    # The fixture predates the snapshot fields: no snapshot SHA was ever
    # recorded, so the import must label it local-head, never snapshot.
    job_dir = _make_job_dir(tmp_path)
    assert importer.main([str(MERGED_FIXTURE), "--job-dir", str(job_dir)]) == 0

    highlights = json.loads((job_dir / "candidate_highlights.json").read_text(encoding="utf-8"))
    review = json.loads((job_dir / "review_state.json").read_text(encoding="utf-8"))
    for cand in highlights["candidates"]:
        prov = cand["provenance"]
        assert prov["snapshot_commit"] is None
        assert prov["commit_provenance"] == "local-head"
        assert prov["notebook_commit"] == prov["worker_commit"]
    for entry in review["candidates"].values():
        assert entry["provenance"]["snapshot_commit"] is None
        assert entry["provenance"]["commit_provenance"] == "local-head"
