"""Mode 1 (improved dialogue) bumbu regression tests.

Every assertion checks a real effect in generated ASS / filtergraph / audio
commands: karaoke word coloring on word timings, kinetic emphasis pop,
persistent headline after the hook, hook transition, push-in/punch zoom,
grade/vignette, synthesized SFX pops, and BGM sidechain ducking retained.
"""

from __future__ import annotations

from pathlib import Path

from scripts import typography_utils
from scripts.audio_master import build_bgm_sidechain_mix_filter, build_sfx_pop_chain
from scripts.render_orchestrator import (
    build_audio_master_bgm_command,
    build_audio_master_command,
    build_base_filter_graph,
    build_mode1_zoom_expression,
    resolve_audio_settings,
    resolve_mode1_video_bumbu,
)


def _candidate() -> dict:
    return {
        "candidate_id": "cand_bumbu",
        "subtitle_cards": [
            {
                "id": "c1",
                "startFrame": 90,
                "endFrame": 270,
                "text": "KENAPA DIA KABUR SEKARANG",
                "words": [
                    {"word": "kenapa", "start_sec": 1.5, "end_sec": 1.9},
                    {"word": "dia", "start_sec": 1.95, "end_sec": 2.1},
                    {"word": "kabur", "start_sec": 2.15, "end_sec": 2.9},
                    {"word": "sekarang", "start_sec": 3.0, "end_sec": 4.4},
                ],
            },
            {
                "id": "c2",
                "startFrame": 330,
                "endFrame": 480,
                "text": "POLISI UDAH DATANG WOI",
                "words": [
                    {"word": "polisi", "start_sec": 5.5, "end_sec": 6.0},
                    {"word": "udah", "start_sec": 6.05, "end_sec": 6.3},
                    {"word": "datang", "start_sec": 6.35, "end_sec": 7.2},
                    {"word": "woi", "start_sec": 7.3, "end_sec": 7.9},
                ],
            },
        ],
    }


def _ass(tmp_path: Path, hook: str = "KENAPA DIA KABUR PAS POLISI DATANG?") -> str:
    cards = typography_utils.resolve_subtitle_cards(_candidate(), 0.0, 10.0)
    plan = typography_utils.plan_mode1_bumbu(cards, hook_window_sec=1.5)
    ass_path = tmp_path / "bumbu.ass"
    typography_utils.create_ass_subtitle_file(
        cards, "[ SIDE ] • oX", 10.0, str(ass_path), hook_text=hook, bumbu_plan=plan
    )
    return ass_path.read_text(encoding="utf-8")


def test_word_timings_normalized_clip_relative_both_coordinate_forms() -> None:
    # Handoff-projected form: startFrame + clip-relative words.
    cards = typography_utils.resolve_subtitle_cards(_candidate(), 0.0, 10.0)
    assert cards[0]["words_clip"][2] == {"word": "KABUR", "start_sec": 2.15, "end_sec": 2.9}
    # Raw form: VOD-absolute card + words with trim offset.
    raw = {
        "subtitle_cards": [
            {
                "id": "r1",
                "start_sec": 101.5,
                "end_sec": 104.5,
                "text": "KENAPA DIA KABUR",
                "words": [
                    {"word": "kenapa", "start_sec": 101.5, "end_sec": 101.9},
                    {"word": "dia", "start_sec": 101.95, "end_sec": 102.1},
                    {"word": "kabur", "start_sec": 102.15, "end_sec": 102.9},
                ],
            }
        ]
    }
    resolved = typography_utils.resolve_subtitle_cards(raw, 100.0, 110.0)
    assert resolved[0]["words_clip"][0]["start_sec"] == 1.5
    assert resolved[0]["words_clip"][2]["start_sec"] == 2.15
    # Legacy speech segments carry timings through chunking.
    legacy = typography_utils.chunk_speech_to_subtitle_cards(
        [
            {
                "start_sec": 11.5,
                "end_sec": 14.5,
                "text": "kenapa dia kabur sekarang",
                "words": [
                    {"word": "kenapa", "start_sec": 11.5, "end_sec": 11.9},
                    {"word": "dia", "start_sec": 11.95, "end_sec": 12.1},
                    {"word": "kabur", "start_sec": 12.15, "end_sec": 12.9},
                    {"word": "sekarang", "start_sec": 13.0, "end_sec": 14.4},
                ],
            }
        ],
        trim_start=10.0,
        trim_end=20.0,
    )
    assert legacy[0]["words_clip"][2]["start_sec"] == 2.15


def test_emphasis_plan_caps_two_per_clip_and_explicit_wins() -> None:
    cards = typography_utils.resolve_subtitle_cards(_candidate(), 0.0, 10.0)
    plan = typography_utils.plan_mode1_bumbu(cards, hook_window_sec=1.5)
    assert len(plan["emphasis"]) == 2
    # Longest-held content words: SEKARANG (1.4s) and DATANG (0.85s).
    assert plan["emphasis_times_sec"] == [3.0, 6.35]
    # Dialogue restart after 1.0s pause is a camera beat.
    assert 5.5 in plan["beat_times_sec"]

    explicit = _candidate()
    explicit["subtitle_cards"][0]["emphasis_words"] = ["KABUR"]
    cards2 = typography_utils.resolve_subtitle_cards(explicit, 0.0, 10.0)
    plan2 = typography_utils.plan_mode1_bumbu(cards2, hook_window_sec=1.5)
    assert plan2["emphasis"] == {(0, 2)}
    assert plan2["emphasis_times_sec"] == [2.15]


def test_ass_karaoke_emphasis_headline_and_hook_transition(tmp_path: Path) -> None:
    content = _ass(tmp_path)
    # Active-word color (ASS BGR for #FFD60A) moves word by word on timings.
    assert "{\\1c&H000AD6FF&}KENAPA{\\r}" in content
    assert "Dialogue: 1,0:00:01.95,0:00:02.15,Subtitle" in content
    assert "{\\1c&H000AD6FF&}DIA{\\r}" in content
    assert "Dialogue: 1,0:00:02.15,0:00:03.00,Subtitle" in content
    assert "{\\1c&H000AD6FF&}KABUR{\\r}" in content
    # Emphasis word: enlarged while waiting (black outline kept for QA
    # gate_6 outlined-fill detection), kinetic pop (100 -> 118 overshoot ->
    # 112 settle) when it becomes active at 3.00s.
    assert "{\\fscx112\\fscy112}SEKARANG{\\r}" in content
    assert "\\t(0,140,\\fscx118\\fscy118)\\t(140,280,\\fscx112\\fscy112)" in content
    # Hook: fade + settle zoom, still exactly the 0-1.5s window.
    hook_lines = [ln for ln in content.splitlines() if ",Hook,," in ln]
    assert hook_lines and all(",0:00:00.00,0:00:01.50,Hook," in ln for ln in hook_lines)
    assert all("\\fad(60,180)" in ln and "\\fscx112\\fscy112\\t(0,240," in ln for ln in hook_lines)
    # Persistent headline starts when the hook ends, fades in, runs to clip end.
    headline = [ln for ln in content.splitlines() if ",Headline,," in ln]
    assert headline
    assert all(",0:00:01.50,0:00:10.00,Headline," in ln for ln in headline)
    assert "\\fad(250,0)" in headline[0] and "\\pos(540,150)" in headline[0]
    assert "Style: Headline,Montserrat," in content
    # Watermark and subtitle anchors unchanged.
    assert "\\pos(540,428)" in content


def test_ass_without_hook_has_no_headline_and_edited_text_still_karaokes(
    tmp_path: Path,
) -> None:
    content = _ass(tmp_path, hook="")
    assert ",Headline,," not in content
    assert ",Hook,," not in content
    assert "{\\1c&H000AD6FF&}KENAPA{\\r}" in content

    # Edited text (word count mismatch vs timings) falls back to even-split
    # timing instead of dropping the color progression or the edited words.
    cards = [
        {
            "id": "e1",
            "startFrame": 90,
            "endFrame": 270,
            "text": "DIA KABUR CEPAT SEKALI",
            "words_clip": [{"word": "DIA", "start_sec": 1.5, "end_sec": 1.9}],
        }
    ]
    ass_path = tmp_path / "edited.ass"
    typography_utils.create_ass_subtitle_file(cards, "[ SIDE ] • oX", 10.0, str(ass_path))
    edited = ass_path.read_text(encoding="utf-8")
    assert "CEPAT" in edited and "{\\1c&H000AD6FF&}" in edited


def test_filtergraph_push_punch_grade_vignette_single_pass() -> None:
    graph = build_base_filter_graph(
        0.25,
        ass_path="/tmp/subs.ass",
        out_label="out_v",
        duration_sec=10.0,
        beat_times_sec=[3.0, 5.5],
        hook_window_sec=1.5,
    )
    # Slow push-in 5% over clip + hook punch at 1.5s + beat punches.
    assert "eval=frame" in graph
    assert "1+0.05*min(t/10\\,1)" in graph
    assert "0.06*exp(-max(t-1.5\\,0)/0.18)*gt(t\\,1.5)" in graph
    assert "0.045*exp(-max(t-3\\,0)/0.22)*gt(t\\,3)" in graph
    assert "0.045*exp(-max(t-5.5\\,0)/0.22)*gt(t\\,5.5)" in graph
    # Candidate crop offset honored, fixed center crop, light grade+vignette.
    assert "crop=1080:1000:x='(in_w-1080)*0.2500':y='(in_h-1000)/2'" in graph
    assert "eq=contrast=1.04:saturation=1.08:brightness=0.01" in graph
    assert "vignette=angle=0.4" in graph
    # Existing layout invariants: blur bands, overlay seam, ASS after overlay.
    assert "gblur=sigma=12,eq=brightness=-0.02" in graph
    assert "overlay=0:460,ass=" in graph
    assert graph.endswith("[out_v]")
    # Beat cap bounds expression cost.
    expr = build_mode1_zoom_expression(30.0, beat_times_sec=[float(i) for i in range(1, 20)])
    assert expr.count("gt(t") == 6
    # Config without mode1_bumbu resolves to defaults (no fake toggles).
    defaults = resolve_mode1_video_bumbu({"canvas": {}, "bands": {}})
    assert defaults["push_in_total"] == 0.05
    assert defaults["push_in_scale_flags"] == "bicubic"


def test_sfx_pops_synthesized_and_mixed_voice_and_bgm() -> None:
    chain = build_sfx_pop_chain([1.5, 3.0], duration_sec=10.0)
    assert "aevalsrc=exprs='0.16*sin(2*PI*(880-520*t)*t)*exp(-t*26)" in chain
    assert "adelay=1500|1500" in chain and "adelay=3000|3000" in chain
    assert "[sfx_pops]" in chain
    # Silent anchor pins the amix timeline (adelay shifts PTS, not samples);
    # without it pops land early and the last one truncates.
    assert "anullsrc" in chain and "[sfx_anchor]" in chain
    assert "amix=inputs=3:duration=first" in chain
    assert build_sfx_pop_chain([], duration_sec=10.0) == ""
    # Cap: at most 4 pops.
    assert build_sfx_pop_chain([1, 2, 3, 4, 5, 6], 10.0).count("aevalsrc") == 4

    settings = resolve_audio_settings()
    voice_cmd = build_audio_master_command(
        "in.mp4", 0.0, 10.0, "out.aac", sfx_times_sec=[1.5, 3.0]
    )
    graph = voice_cmd[voice_cmd.index("-filter_complex") + 1]
    assert "[clean_voice][sfx_pops]amix=inputs=2" in graph
    assert "loudnorm=I=-16.0" in graph and "alimiter=limit=" in graph
    # Without pops the original single -af chain is preserved byte-for-byte.
    plain_cmd = build_audio_master_command("in.mp4", 0.0, 10.0, "out.aac")
    assert "-af" in plain_cmd and "-filter_complex" not in plain_cmd

    bgm_graph = build_bgm_sidechain_mix_filter(
        voice_pre_filter="highpass=f=80",
        duration_sec=10.0,
        audio_settings=settings,
        bgm_cfg={"ducking_attack_ms": 50, "ducking_release_ms": 450},
        sfx_times_sec=[1.5],
    )
    # Ducking retained; pops join after the sidechain, before loudnorm.
    assert "sidechaincompress=threshold=0.05:ratio=4:attack=50:release=450" in bgm_graph
    assert "[clean_voice][ducked_bgm][sfx_pops]amix=inputs=3" in bgm_graph

    bgm_cmd = build_audio_master_bgm_command(
        "in.mp4", 0.0, 10.0, "out.aac", bgm_path="bgm.wav", sfx_times_sec=[1.5]
    )
    assert "sidechaincompress" in " ".join(bgm_cmd)
    assert "adelay=1500|1500" in " ".join(bgm_cmd)


def test_typography_bumbu_config_defaults_and_validation() -> None:
    resolved = typography_utils.resolve_typography_settings()
    assert resolved["mode1_bumbu"]["active_word_color"] == "#FFD60A"
    assert resolved["mode1_bumbu"]["max_emphasis_words_per_clip"] == 2
    # Older config without the section still resolves with defaults.
    import copy
    import json

    cfg = json.loads(Path("config/typography.json").read_text(encoding="utf-8"))
    stripped = copy.deepcopy(cfg)
    del stripped["mode1_bumbu"]
    assert (
        typography_utils.resolve_typography_settings(stripped)["mode1_bumbu"][
            "emphasis_scale_pct"
        ]
        == 112.0
    )
