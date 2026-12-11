#!/usr/bin/env python3
"""Import a merged Colab Plane 1 ledger as the subtitle source for a VOD job.

The Colab worker (PRD Section 3.3.1) transcribes with Whisper
large-v3-turbo and writes one ``candidates.json`` per slice; the merge
script (``merge_colab_candidates.py``) joins them into a single ledger
with VOD-absolute timestamps. This script is the missing half of that
flow: it imports the merged ledger into the desktop app's analysis
directory for a VOD job, so Highlight Review shows the Colab transcript
instead of the local base-model transcript.

What it writes (atomically, ``.tmp`` + ``os.replace``):
  * ``candidate_highlights.json`` — the merged candidates verbatim,
    except every status is forced to ``PENDING`` and per-candidate
    transcript provenance is added. The review UI lists candidates
    ONLY from this file (Path 0 of ``candidateSynthesizer.js``), so
    writing the review state alone would not make them appear.
  * ``review_state.json`` — merged by ``candidate_id``: subtitle cards,
    ``transcript_source`` and provenance are updated; existing status,
    trim bounds, crop offset and notes are kept. Entries for candidates
    that are not in the ledger are never deleted.

Rules (PRD Section 3.3.1, AGENTS.md Section 7):
  * Colab output is untrusted input. The ledger is validated
    fail-closed before anything is written; a bad ledger exits 2
    with no writes.
  * Candidates always enter as ``PENDING``; approval state in the
    file is never trusted.
  * Each candidate records model name, quantization and the worker
    script commit hash (``provenance.worker_commit`` is required).
    ``provenance.snapshot_commit`` (pushed snapshot SHA, or None) and
    ``provenance.commit_provenance`` (``snapshot`` or ``local-head``)
    carry through with it.
  * No result means no candidates. There is no silent fallback to a
    different pipeline, and this script never touches
    ``vod-registry.json``.

Subtitle cards mirror ``shared/subtitleUtils.js``
``buildSubtitleCardsFromSpeech`` exactly (target 4 words per card,
minimum 3, maximum 6, rebalance a trailing tail under 3 words into
the previous card when it still fits in 6; timed words are first split
into phrases at speech pauses -- inter-word gap over 0.4s, or after a
word over 0.8s long, which is how contiguous DTW timings absorb a
pause -- so a card never spans a pause and post-pause words are not
displayed before they are spoken; a short phrase stays a small card;
card start is
``max(0, previous card end, first word start)``; card end is at least
start + 0.1s; words clamped into card bounds; times rounded to
milliseconds; ids ``sub-1``, ``sub-2``, ... per candidate; source
``"ai"``; case preserved, no uppercasing). One documented deviation:
a segment with no words gets its timings interpolated evenly across
the segment instead of emitting wordless cards, so word-level UI
features (word chips, click-to-seek, active-word sync) keep working
for every Colab card. The app's own validator accepts interpolated
words. Card text is the joined words (already proper-noun-corrected
by the notebook, identical to ``text_clean`` when both are present);
for a wordless segment the text comes from ``text_clean`` else
``text``.

Usage (Windows / local, stdlib only):
    python worker/import_colab_transcript.py <merged.json> --job-dir <path>
    python worker/import_colab_transcript.py merged.json --job-dir <path> --force
    python worker/import_colab_transcript.py merged.json --job-dir <path> --dry-run

``--job-dir`` is the app's analysis directory for the VOD, e.g.
``%APPDATA%\\side-ai-video-editor\\side-editor\\vod-analysis\\job_<vodId>_<ts>``.
It must already exist: import the VOD in the app and open Highlight
Review once so the job directory exists, then re-run the import.

Exit codes: 0 success, 2 validation / usage / refusal (same convention
as ``merge_colab_candidates.py``).
"""

from __future__ import annotations

import argparse
import json
import math
import os
import re
import sys
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

TRANSCRIPT_SOURCE = "colab-large-v3-turbo"
TRANSCRIPT_MODEL = "openai/whisper-large-v3-turbo"
TRANSCRIPT_QUANTIZATION = "fp16"
IMPORTER_GENERATOR_VERSION = "colab-import-1.0.0"
WORD_EPSILON = 0.001
MIN_CARD_DURATION_SEC = 0.1
TARGET_WORDS_PER_CARD = 4
MIN_WORDS_PER_CARD = 3
MAX_WORDS_PER_CARD = 6
# Pause-aware card grouping, mirroring shared/subtitleUtils.js: a card
# must never span a speech pause, or post-pause words appear on a card
# that activates at the pre-pause words (subtitles ahead of the voice).
# Whisper segments only split at gaps > 1.0s, so shorter pauses stayed
# inside one segment and one card. DTW word timings are contiguous, so
# a pause is often absorbed into the preceding word's duration instead
# of appearing as a gap; both shapes break the phrase.
PAUSE_BREAK_GAP_SEC = 0.4
PAUSE_ABSORBED_WORD_SEC = 0.8

_JOB_DIR_NAME_RE = re.compile(r"^job_(.+)_([0-9a-f]{8})$")


class ImportFailure(Exception):
    """Raised for any validation, usage or refusal failure (exit 2)."""


def _is_number(value: Any) -> bool:
    """True for a finite real number (booleans are not numbers here)."""
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)


def _round_sec(value: float) -> float:
    """Round to milliseconds, matching JS Math.round(x * 1000) / 1000."""
    return math.floor(value * 1000 + 0.5) / 1000


def _utc_now_iso() -> str:
    """Current UTC time in the same Z-suffixed ISO form the worker uses."""
    return datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")


# ---------------------------------------------------------------------------
# Ledger validation (fail-closed; nothing is written on failure)
# ---------------------------------------------------------------------------


def _validate_word(word: Any, seg: dict[str, Any], index: int) -> None:
    label = f"word {index} in segment {seg.get('start_sec')}-{seg.get('end_sec')}"
    if not isinstance(word, dict):
        raise ImportFailure(f"{label} must be an object")
    text = word.get("word")
    if not isinstance(text, str) or not text.strip():
        raise ImportFailure(f"{label} must have non-empty text")
    start = word.get("start_sec")
    end = word.get("end_sec")
    if not _is_number(start) or not _is_number(end):
        raise ImportFailure(f"{label} must have finite start_sec/end_sec")
    if start < 0 or end < start:
        raise ImportFailure(f"{label} has invalid time bounds")
    if start < seg["start_sec"] - WORD_EPSILON or end > seg["end_sec"] + WORD_EPSILON:
        raise ImportFailure(f"{label} falls outside its segment")


def _validate_segment(seg: Any, prev_end: float | None) -> float:
    if not isinstance(seg, dict):
        raise ImportFailure("speech segment must be an object")
    start = seg.get("start_sec")
    end = seg.get("end_sec")
    if not _is_number(start) or not _is_number(end):
        raise ImportFailure("speech segment must have finite start_sec/end_sec")
    if start < 0 or end <= start:
        raise ImportFailure(f"speech segment {start}-{end} has invalid time bounds")
    if prev_end is not None and start < prev_end - WORD_EPSILON:
        raise ImportFailure(
            f"speech segments overlap or are out of order at {start}s "
            f"(previous segment ends at {prev_end}s)"
        )
    text = seg.get("text")
    if not isinstance(text, str) or not text.strip():
        raise ImportFailure(f"speech segment {start}-{end} must have non-empty text")
    text_clean = seg.get("text_clean")
    if text_clean is not None and not isinstance(text_clean, str):
        raise ImportFailure(f"speech segment {start}-{end} has non-string text_clean")
    words = seg.get("words")
    if words is not None:
        if not isinstance(words, list):
            raise ImportFailure(f"speech segment {start}-{end} has non-list words")
        prev_word_start: float | None = None
        for i, word in enumerate(words):
            _validate_word(word, seg, i)
            if prev_word_start is not None and word["start_sec"] < prev_word_start - WORD_EPSILON:
                raise ImportFailure(f"word timings in segment {start}-{end} are not chronological")
            prev_word_start = word["start_sec"]
    return end


def _validate_candidate(cand: Any, seen_ids: set[str], total_duration: float | None) -> None:
    if not isinstance(cand, dict):
        raise ImportFailure("candidate entry must be an object")
    candidate_id = cand.get("candidate_id")
    if not isinstance(candidate_id, str) or not candidate_id.strip():
        raise ImportFailure("candidate entry is missing a non-empty candidate_id")
    if candidate_id in seen_ids:
        raise ImportFailure(f"duplicate candidate_id {candidate_id!r} in ledger")
    seen_ids.add(candidate_id)
    win_start = cand.get("window_start_sec")
    win_end = cand.get("window_end_sec")
    if not _is_number(win_start) or not _is_number(win_end):
        raise ImportFailure(f"candidate {candidate_id} must have finite window bounds")
    if win_start < 0 or win_end <= win_start:
        raise ImportFailure(f"candidate {candidate_id} has invalid window bounds")
    if total_duration is not None and win_end > total_duration + 0.5:
        raise ImportFailure(
            f"candidate {candidate_id} window ends at {win_end}s, beyond "
            f"total_duration_sec {total_duration}s"
        )
    for field in ("ranking_score", "confidence"):
        value = cand.get(field)
        if value is not None and (not _is_number(value) or not 0.0 <= value <= 1.0):
            raise ImportFailure(f"candidate {candidate_id} has invalid {field}")
    trim_in = cand.get("suggested_trim_in_sec")
    trim_out = cand.get("suggested_trim_out_sec")
    if trim_in is not None:
        if not _is_number(trim_in) or trim_in < win_start - WORD_EPSILON:
            raise ImportFailure(f"candidate {candidate_id} has invalid suggested_trim_in_sec")
    if trim_out is not None:
        if not _is_number(trim_out) or trim_out > win_end + WORD_EPSILON:
            raise ImportFailure(f"candidate {candidate_id} has invalid suggested_trim_out_sec")
    if trim_in is not None and trim_out is not None and trim_out <= trim_in:
        raise ImportFailure(f"candidate {candidate_id} has inverted suggested trim bounds")
    crop = cand.get("suggested_crop_offset_x")
    if crop is not None and (not _is_number(crop) or not 0.0 <= crop <= 1.0):
        raise ImportFailure(f"candidate {candidate_id} has invalid suggested_crop_offset_x")
    provenance = cand.get("provenance")
    if not isinstance(provenance, dict):
        raise ImportFailure(f"candidate {candidate_id} is missing provenance")
    worker_commit = provenance.get("worker_commit")
    if not isinstance(worker_commit, str) or not worker_commit.strip():
        raise ImportFailure(
            f"candidate {candidate_id} is missing provenance.worker_commit "
            "(re-run the notebook with NOTEBOOK_COMMIT set in cell 1)"
        )
    segments = cand.get("speech_segments")
    if segments is None:
        segments = []
    if not isinstance(segments, list):
        raise ImportFailure(f"candidate {candidate_id} has non-list speech_segments")
    prev_end: float | None = None
    for seg in segments:
        prev_end = _validate_segment(seg, prev_end)


def validate_ledger(data: Any) -> list[dict[str, Any]]:
    """Validate a merged Colab ledger; return its candidates or raise."""
    if not isinstance(data, dict):
        raise ImportFailure("merged ledger must be a JSON object")
    generator_version = data.get("generator_version")
    if not isinstance(generator_version, str) or not generator_version.strip():
        raise ImportFailure("merged ledger is missing generator_version")
    total_duration = data.get("total_duration_sec")
    if total_duration is not None and (not _is_number(total_duration) or total_duration <= 0):
        raise ImportFailure("total_duration_sec must be a positive number")
    candidates = data.get("candidates")
    if not isinstance(candidates, list) or not candidates:
        raise ImportFailure("merged ledger has no candidates")
    seen_ids: set[str] = set()
    total_segments = 0
    for cand in candidates:
        _validate_candidate(cand, seen_ids, total_duration)
        total_segments += len(cand.get("speech_segments") or [])
    if total_segments == 0:
        raise ImportFailure("merged ledger has zero speech segments: nothing to import")
    return candidates


# ---------------------------------------------------------------------------
# Subtitle card building (mirrors shared/subtitleUtils.js)
# ---------------------------------------------------------------------------


def _split_tokens_into_groups(tokens: list) -> list[list]:
    """Group tokens 3-6 per card (target 4); rebalance a tiny trailing tail."""
    if not tokens:
        return []
    if len(tokens) <= MAX_WORDS_PER_CARD:
        return [list(tokens)]
    groups = [
        tokens[i : i + TARGET_WORDS_PER_CARD] for i in range(0, len(tokens), TARGET_WORDS_PER_CARD)
    ]
    if len(groups) >= 2:
        last = groups[-1]
        prev = groups[-2]
        if len(last) < MIN_WORDS_PER_CARD and len(prev) + len(last) <= MAX_WORDS_PER_CARD:
            groups[-2] = prev + last
            groups.pop()
    return groups


def _group_timed_words_into_cards(words: list[dict[str, Any]]) -> list[list[dict[str, Any]]]:
    """Group timed words into cards without spanning a speech pause.

    Splits into phrases at pauses (see PAUSE_* constants), then applies
    the usual 3-6 word grouping inside each phrase. A phrase shorter
    than MIN_WORDS_PER_CARD stays a small card: showing 1-2 words on
    time beats padding with post-pause words shown before they are
    spoken. Mirrors ``groupTimedWordsIntoCards`` in shared JS.
    """
    phrases: list[list[dict[str, Any]]] = []
    phrase: list[dict[str, Any]] = []
    for i, word in enumerate(words):
        phrase.append(word)
        if i + 1 >= len(words):
            break
        nxt = words[i + 1]
        gap_sec = nxt["start_sec"] - word["end_sec"]
        word_dur_sec = word["end_sec"] - word["start_sec"]
        pause_break = gap_sec > PAUSE_BREAK_GAP_SEC + WORD_EPSILON or (
            word_dur_sec > PAUSE_ABSORBED_WORD_SEC + WORD_EPSILON and gap_sec >= -0.05
        )
        if pause_break:
            phrases.append(phrase)
            phrase = []
    if phrase:
        phrases.append(phrase)
    groups: list[list[dict[str, Any]]] = []
    for p in phrases:
        groups.extend(_split_tokens_into_groups(p))
    return groups


def _interpolate_words(tokens: list[str], start: float, end: float) -> list[dict[str, Any]]:
    """Spread tokens evenly across [start, end] so every card has word timings."""
    words: list[dict[str, Any]] = []
    count = len(tokens)
    for i, token in enumerate(tokens):
        w_start = _round_sec(start + (end - start) * i / count)
        w_end = _round_sec(start + (end - start) * (i + 1) / count)
        if w_end < w_start:
            w_end = w_start
        words.append(
            {"word": token, "start_sec": w_start, "end_sec": w_end, "alignment_status": "UNCERTAIN"}
        )
    return words


def build_subtitle_cards(segments: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Build review-state subtitle cards from validated speech segments.

    Mirrors ``buildSubtitleCardsFromSpeech`` in ``shared/subtitleUtils.js``.
    One documented deviation: a segment without words gets its timings
    interpolated evenly instead of emitting wordless cards.
    """
    ordered = sorted(segments, key=lambda s: s["start_sec"])
    cards: list[dict[str, Any]] = []
    next_card_num = 1
    prev_end_sec = 0.0

    for seg in ordered:
        display_text = seg.get("text_clean") or seg["text"]
        raw_words = seg.get("words") or []
        words: list[dict[str, Any]] = [
            {
                "word": str(w["word"]).strip(),
                "start_sec": float(w["start_sec"]),
                "end_sec": float(w["end_sec"]),
                "alignment_status": "UNCERTAIN",
            }
            for w in raw_words
        ]
        if words:
            groups = _group_timed_words_into_cards(words)
            for group in groups:
                raw_start = group[0]["start_sec"]
                raw_end = group[-1]["end_sec"]
                c_start = _round_sec(max(0.0, prev_end_sec, raw_start))
                c_end = _round_sec(max(c_start + MIN_CARD_DURATION_SEC, raw_end))
                word_floor = c_start
                clamped: list[dict[str, Any]] = []
                for w in group:
                    w_start = _round_sec(max(word_floor, min(c_end, w["start_sec"])))
                    w_end = _round_sec(max(w_start, min(c_end, w["end_sec"])))
                    word_floor = w_start
                    clamped.append(
                        {
                            "word": w["word"],
                            "start_sec": w_start,
                            "end_sec": w_end,
                            "alignment_status": "UNCERTAIN",
                        }
                    )
                cards.append(
                    {
                        "id": f"sub-{next_card_num}",
                        "start_sec": c_start,
                        "end_sec": c_end,
                        "text": " ".join(w["word"] for w in group),
                        "words": clamped,
                        "source": "ai",
                    }
                )
                next_card_num += 1
                prev_end_sec = c_end
        else:
            tokens = str(display_text).strip().split()
            if not tokens:
                continue
            token_groups = _split_tokens_into_groups(tokens)
            total_tokens = len(tokens)
            seg_start = max(prev_end_sec, float(seg["start_sec"]))
            seg_dur = max(
                len(token_groups) * MIN_CARD_DURATION_SEC,
                float(seg["end_sec"]) - seg_start,
            )
            cursor = seg_start
            for idx, group in enumerate(token_groups):
                proportion = len(group) / total_tokens
                c_start = _round_sec(cursor)
                raw_end = (
                    seg_start + seg_dur
                    if idx == len(token_groups) - 1
                    else cursor + seg_dur * proportion
                )
                c_end = _round_sec(max(c_start + MIN_CARD_DURATION_SEC, raw_end))
                cards.append(
                    {
                        "id": f"sub-{next_card_num}",
                        "start_sec": c_start,
                        "end_sec": c_end,
                        "text": " ".join(group),
                        "words": _interpolate_words(group, c_start, c_end),
                        "source": "ai",
                    }
                )
                next_card_num += 1
                cursor = c_end
                prev_end_sec = c_end
    return cards


# ---------------------------------------------------------------------------
# Job directory resolution
# ---------------------------------------------------------------------------


def _read_json_if_exists(path: Path) -> Any | None:
    """Return parsed JSON, or None when the file is missing or unparsable."""
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return None


def resolve_vod_id(
    job_dir: Path, job_id: str, merged: dict[str, Any], cli_vod_id: str | None
) -> tuple[str, str]:
    """Resolve the app's VOD id for this job; return (vod_id, source)."""
    if cli_vod_id:
        return cli_vod_id, "--vod-id"
    checkpoint = _read_json_if_exists(job_dir / "checkpoint.json")
    if isinstance(checkpoint, dict):
        cp_job = checkpoint.get("job_id")
        if isinstance(cp_job, str) and cp_job and cp_job != job_id:
            raise ImportFailure(
                f"checkpoint.json in {job_dir} belongs to job {cp_job!r}, not {job_id!r}"
            )
        cp_vod = checkpoint.get("vod_id")
        if isinstance(cp_vod, str) and cp_vod.strip():
            return cp_vod, "checkpoint.json"
    highlights = _read_json_if_exists(job_dir / "candidate_highlights.json")
    if isinstance(highlights, dict):
        hl_job = highlights.get("job_id")
        if isinstance(hl_job, str) and hl_job and hl_job != job_id:
            raise ImportFailure(
                f"candidate_highlights.json in {job_dir} belongs to job {hl_job!r}, not {job_id!r}"
            )
        hl_vod = highlights.get("vod_id")
        if isinstance(hl_vod, str) and hl_vod.strip():
            return hl_vod, "candidate_highlights.json"
    match = _JOB_DIR_NAME_RE.fullmatch(job_id)
    if match:
        return match.group(1), "job directory name"
    merged_vod = merged.get("vod_id")
    if isinstance(merged_vod, str) and merged_vod.strip():
        return merged_vod, "merged ledger vod_id"
    raise ImportFailure("cannot determine the app vod_id for this job: pass --vod-id explicitly")


# ---------------------------------------------------------------------------
# Output building
# ---------------------------------------------------------------------------


def _transcript_provenance(
    cand: dict[str, Any], merged: dict[str, Any], imported_at: str
) -> dict[str, Any]:
    """Per-candidate transcript provenance (Colab source, kept auditable).

    Commit provenance carries through explicitly: notebook_commit (local
    HEAD, same value as the required worker_commit), snapshot_commit (the
    pushed snapshot SHA, or None when the run never supplied one), and
    commit_provenance ("snapshot" only when a snapshot SHA is present,
    else "local-head"). Ledgers written before the snapshot fields existed
    get snapshot_commit None and the local-head label, never a snapshot
    claim they cannot support.
    """
    provenance = dict(cand.get("provenance") or {})
    snapshot_commit = provenance.get("snapshot_commit")
    if not isinstance(snapshot_commit, str) or not snapshot_commit.strip():
        snapshot_commit = None
    commit_provenance = provenance.get("commit_provenance")
    if commit_provenance not in ("snapshot", "local-head"):
        commit_provenance = "snapshot" if snapshot_commit else "local-head"
    provenance.update(
        {
            "transcript_source": TRANSCRIPT_SOURCE,
            "transcript_model": TRANSCRIPT_MODEL,
            "transcript_quantization": TRANSCRIPT_QUANTIZATION,
            "worker_commit": provenance.get("worker_commit"),
            "notebook_commit": provenance.get("notebook_commit") or provenance.get("worker_commit"),
            "snapshot_commit": snapshot_commit,
            "commit_provenance": commit_provenance,
            "slice_job_id": provenance.get("slice_job_id"),
            "slice_offset_sec": provenance.get("slice_offset_sec"),
            "merged_job_id": merged.get("job_id"),
            "imported_at_utc": imported_at,
        }
    )
    return provenance


def build_highlights(
    candidates: list[dict[str, Any]],
    merged: dict[str, Any],
    job_id: str,
    vod_id: str,
    imported_at: str,
) -> dict[str, Any]:
    """Build candidate_highlights.json: merged candidates, all PENDING."""
    out_candidates: list[dict[str, Any]] = []
    for cand in candidates:
        copy = json.loads(json.dumps(cand))
        copy["status"] = "PENDING"
        copy["provenance"] = _transcript_provenance(cand, merged, imported_at)
        out_candidates.append(copy)
    total_duration = merged.get("total_duration_sec")
    if total_duration is None:
        total_duration = max(c["window_end_sec"] for c in candidates)
    return {
        "vod_id": vod_id,
        "job_id": job_id,
        "total_duration_sec": round(float(total_duration), 3),
        "generated_at": imported_at,
        "generator_version": IMPORTER_GENERATOR_VERSION,
        "candidates": out_candidates,
        "summary": {
            "total_candidates": len(out_candidates),
            "imported_from": merged.get("job_id"),
            "transcript_source": TRANSCRIPT_SOURCE,
        },
    }


def build_review_state(
    existing: dict[str, Any] | None,
    candidates: list[dict[str, Any]],
    cards_by_id: dict[str, list[dict[str, Any]]],
    merged: dict[str, Any],
    job_id: str,
    imported_at: str,
) -> tuple[dict[str, Any], int, int, list[str]]:
    """Merge imported transcripts into review_state.json.

    Returns (state, created_count, updated_count, warnings). Existing
    entries keep their status, trim bounds, crop offset and notes;
    only subtitle_cards, transcript_source and provenance are updated.
    Entries for candidates outside the ledger are never deleted.
    """
    entries: dict[str, Any] = dict((existing or {}).get("candidates") or {})
    created = 0
    updated = 0
    warnings: list[str] = []
    for cand in candidates:
        candidate_id = str(cand["candidate_id"])
        segments = cand.get("speech_segments") or []
        cards = cards_by_id[candidate_id]
        if not segments:
            warnings.append(
                f"candidate {candidate_id} has no speech segments: "
                "imported with empty subtitle cards"
            )
        provenance = _transcript_provenance(cand, merged, imported_at)
        raw_hook = cand.get("hook_text")
        hook_text = str(raw_hook).strip() if isinstance(raw_hook, str) else ""
        if candidate_id in entries:
            entry = dict(entries[candidate_id])
            entry["subtitle_cards"] = cards
            entry["transcript_source"] = TRANSCRIPT_SOURCE
            entry["provenance"] = provenance
            if not entry.get("hook_text"):
                entry["hook_text"] = hook_text
            updated += 1
        else:
            win_start = float(cand["window_start_sec"])
            win_end = float(cand["window_end_sec"])
            trim_in = cand.get("suggested_trim_in_sec")
            trim_out = cand.get("suggested_trim_out_sec")
            crop = cand.get("suggested_crop_offset_x")
            entry = {
                "status": "PENDING",
                "trim_start_sec": float(trim_in) if trim_in is not None else win_start,
                "trim_end_sec": float(trim_out) if trim_out is not None else win_end,
                "crop_offset_x": float(crop) if crop is not None else 0.5,
                "notes": str(cand.get("notes") or ""),
                "hook_text": hook_text,
                "subtitle_cards": cards,
                "transcript_source": TRANSCRIPT_SOURCE,
                "provenance": provenance,
            }
            created += 1
        entries[candidate_id] = entry
    state = {
        "version": 1,
        "job_id": job_id,
        "updated_at": imported_at,
        "candidates": entries,
    }
    return state, created, updated, warnings


def _atomic_write_json(path: Path, data: dict[str, Any]) -> None:
    """Write JSON via temp file + replace (no half-written state)."""
    tmp_path = path.with_name(path.name + ".tmp")
    tmp_path.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
    os.replace(tmp_path, path)


def _load_existing_review_state(job_dir: Path, job_id: str) -> dict[str, Any] | None:
    """Load the existing review state, or None when there is none yet."""
    path = job_dir / "review_state.json"
    if not path.exists():
        return None
    try:
        state = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise ImportFailure(f"existing review_state.json is unreadable: {exc}") from exc
    if not isinstance(state, dict) or not isinstance(state.get("candidates"), dict):
        raise ImportFailure("existing review_state.json has an unexpected shape")
    state_job = state.get("job_id")
    if isinstance(state_job, str) and state_job and state_job != job_id:
        raise ImportFailure(
            f"review_state.json in {job_dir} belongs to job {state_job!r}, not {job_id!r}"
        )
    return state


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description=(
            "Import a merged Colab Plane 1 ledger as the subtitle source "
            "for a VOD job (Whisper large-v3-turbo transcripts)."
        )
    )
    parser.add_argument(
        "merged", type=Path, help="merged candidates.json from merge_colab_candidates.py"
    )
    parser.add_argument(
        "--job-dir",
        type=Path,
        required=True,
        help="app analysis directory for the VOD job (must already exist)",
    )
    parser.add_argument(
        "--vod-id", default=None, help="app VOD id (resolved from the job dir when omitted)"
    )
    parser.add_argument(
        "--force",
        action="store_true",
        help="replace an already-imported Colab transcript (approval status is still never altered)",
    )
    parser.add_argument(
        "--dry-run", action="store_true", help="validate and report without writing"
    )
    args = parser.parse_args(argv)

    try:
        job_dir = args.job_dir
        if not job_dir.is_dir():
            raise ImportFailure(
                f"job directory does not exist: {job_dir}\n"
                "Import the VOD in the app and open Highlight Review once so "
                "the job directory exists, then re-run the import."
            )
        job_id = job_dir.name
        if (
            not job_id.startswith("job_")
            or "/" in job_id
            or "\\" in job_id
            or job_id in (".", "..")
        ):
            raise ImportFailure(
                f"{job_dir} does not look like an app job directory "
                "(expected a job_<vodId>_<ts> folder)"
            )
        try:
            merged = json.loads(args.merged.read_text(encoding="utf-8"))
        except OSError as exc:
            raise ImportFailure(f"cannot read merged ledger: {exc}") from exc
        except json.JSONDecodeError as exc:
            raise ImportFailure(f"merged ledger is not valid JSON: {exc}") from exc
        candidates = validate_ledger(merged)
        vod_id, vod_source = resolve_vod_id(job_dir, job_id, merged, args.vod_id)
        existing = _load_existing_review_state(job_dir, job_id)
        if not args.force and existing is not None:
            already = [
                cid
                for cid, entry in existing.get("candidates", {}).items()
                if isinstance(entry, dict) and entry.get("transcript_source") == TRANSCRIPT_SOURCE
            ]
            if already:
                raise ImportFailure(
                    "review state already carries a Colab transcript for "
                    f"{len(already)} candidate(s) ({', '.join(sorted(already)[:3])}"
                    f"{', ...' if len(already) > 3 else ''}); "
                    "re-run with --force to replace it (approval status is kept)"
                )
        imported_at = _utc_now_iso()
        cards_by_id: dict[str, list[dict[str, Any]]] = {}
        total_segments = 0
        total_words = 0
        total_cards = 0
        for cand in candidates:
            segments = cand.get("speech_segments") or []
            total_segments += len(segments)
            total_words += sum(len(s.get("words") or []) for s in segments)
            cards = build_subtitle_cards(segments)
            cards_by_id[str(cand["candidate_id"])] = cards
            total_cards += len(cards)
        highlights = build_highlights(candidates, merged, job_id, vod_id, imported_at)
        review_state, created, updated, warnings = build_review_state(
            existing, candidates, cards_by_id, merged, job_id, imported_at
        )
        if not args.dry_run:
            _atomic_write_json(job_dir / "candidate_highlights.json", highlights)
            _atomic_write_json(job_dir / "review_state.json", review_state)
        for warning in warnings:
            print(f"WARNING: {warning}")
        print(
            f"imported {len(candidates)} candidate(s), {total_segments} segment(s), "
            f"{total_words} word(s), {total_cards} subtitle card(s)"
        )
        print(f"job_id={job_id} vod_id={vod_id} (from {vod_source})")
        print(f"review state entries: {created} created, {updated} updated")
        print(
            "candidate_highlights.json + review_state.json written"
            if not args.dry_run
            else "dry run: nothing written"
        )
        return 0
    except ImportFailure as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
