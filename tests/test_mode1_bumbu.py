"""Mode 1 (improved dialogue) bumbu regression tests.

Every assertion checks a real effect in generated ASS / filtergraph / audio
commands: karaoke word coloring on word timings, kinetic emphasis pop,
prepended hook segment with shifted subtitles and no persistent headline,
static reframes at edit points plus a sparse slow push (no animated
zoom during continuous speech), grade/vignette, synthesized SFX pops,
and BGM sidechain ducking
retained.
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
    select_camera_events,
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
    plan = typography_utils.plan_mode1_bumbu(cards)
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


def test_emphasis_plan_frequency_cap_and_explicit_wins() -> None:
    cards = typography_utils.resolve_subtitle_cards(_candidate(), 0.0, 10.0)
    plan = typography_utils.plan_mode1_bumbu(cards)
    # Keyword frequency: roughly one per three cards, so this 2-card clip
    # gets one keyword, the longest-held content word SEKARANG (1.4s).
    assert len(plan["emphasis"]) == 1
    assert plan["emphasis_times_sec"] == [3.0]
    # Camera reframes only at the dialogue restart after the 1.0s pause.
    # Emphasis words during continuous speech (3.0, 6.35) never reframe.
    assert plan["reframe_times_sec"] == [5.5]

    explicit = _candidate()
    explicit["subtitle_cards"][0]["emphasis_words"] = ["KABUR"]
    cards2 = typography_utils.resolve_subtitle_cards(explicit, 0.0, 10.0)
    plan2 = typography_utils.plan_mode1_bumbu(cards2)
    assert plan2["emphasis"] == {(0, 2)}
    assert plan2["emphasis_times_sec"] == [2.15]


def test_ass_karaoke_emphasis_hook_segment_no_headline(tmp_path: Path) -> None:
    # Clip is 10s; the 1.5s hook is prepended, so clip-relative card times
    # shift +1.5s in the ASS timeline (card 1.5-4.5s renders at 3.0-6.0s).
    content = _ass(tmp_path)
    # Active-word color (ASS BGR for #FFD60A) moves word by word on timings.
    # Active word: amber color only. Scale transforms resample glyphs
    # and read as blur during animation (2026-12-11 export evidence).
    assert "{\\1c&H000AD6FF&}KENAPA{\\r}" in content
    assert "\\t(" not in content
    assert "Dialogue: 1,0:00:03.45,0:00:03.65,Subtitle" in content
    assert "}DIA{\\r}" in content and "\\1c&H000AD6FF&" in content
    assert "Dialogue: 1,0:00:03.65,0:00:04.50,Subtitle" in content
    assert "}KABUR{\\r}" in content
    # Keyword: held at 112% while waiting (no outline,, peaks 115% over 100ms and settles
    # back to 112% when it becomes active.
    assert "{\\fscx112\\fscy112}SEKARANG{\\r}" in content
    assert "{\\1c&H000AD6FF&\\fscx112\\fscy112}SEKARANG{\\r}" in content
    # Hook segment: fade + settle zoom, exactly the prepended 0-1.5s.
    hook_lines = [ln for ln in content.splitlines() if ",Hook,," in ln]
    assert hook_lines and all(",0:00:00.00,0:00:01.50,Hook," in ln for ln in hook_lines)
    # Text present from frame 1, hard cut out: no fades.
    assert all("\\fad(0,0)" in ln and "\\t(" not in ln for ln in hook_lines)
    # No persistent headline: no style, no events, hook text appears only
    # inside the hook segment.
    assert "Headline" not in content
    # No black outline on subtitle/hook styles: Outline width 0, outline
    # color fully transparent, shadow depth 2, and no \blur tag ever
    # (libass \blur softens the glyph fill, not only the shadow).
    for style in ("Subtitle", "Hook"):
        line = next(ln for ln in content.splitlines() if ln.startswith(f"Style: {style},"))
        fields = line.split(",")
        assert fields[5] == "&HFF000000"  # OutlineColour transparent
        assert fields[16] == "0"  # Outline width
        assert fields[17] == "2"  # Shadow depth
    assert "\\blur" not in content
    # Watermark runs the full rendered timeline (hook + clip = 11.5s) and
    # its anchor is unchanged.
    assert "Dialogue: 0,0:00:00.00,0:00:11.50,Watermark" in content
    assert "\\pos(540,428)" in content


def test_ass_without_hook_has_no_hook_segment_and_edited_text_plain_parity(
    tmp_path: Path,
) -> None:
    content = _ass(tmp_path, hook="")
    assert "Headline" not in content
    assert ",Hook,," not in content
    # Without a hook there is no shift: first card stays at 1.5s and the
    # watermark ends at the 10s clip end.
    assert "Dialogue: 1,0:00:01.50," in content
    assert "Dialogue: 0,0:00:00.00,0:00:10.00,Watermark" in content
    assert "}KENAPA{\\r}" in content

    # Edited text (word count mismatch vs timings) renders plain, matching
    # preview (parity): no estimated even-split karaoke divergence.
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
    assert "DIA KABUR CEPAT SEKALI" in edited and "\\1c&H000AD6FF&" not in edited


def test_filtergraph_static_reframe_slow_push_hook_pad_single_pass() -> None:
    graph = build_base_filter_graph(
        0.25,
        ass_path="/tmp/subs.ass",
        out_label="out_v",
        duration_sec=10.0,
        reframe_times_sec=[5.5],
        hook_duration_sec=1.5,
    )
    # Static reframe at the dialogue restart: instant 1.000 -> 1.120 step,
    # held whole beat. No animated zoom, no decaying punch-ins.
    assert "eval=frame" in graph
    assert "1+0.12*gte(t\\,5.5)" in graph
    assert "exp(" not in graph
    # Hook segment: composed first frame held 1.5s before the clip, ASS
    # applied after the pad so shifted events land on the padded timeline.
    assert "fps=60,tpad=start_mode=clone:start_duration=1.5,setpts=PTS-STARTPTS,ass=" in graph
    # Candidate crop offset honored, fixed center crop, restrained grade:
    # contrast 1.07, saturation 1.08, brightness 0.01, unsharp 0.4,
    # vignette PI/8 (0.393 rad) on the gameplay window only.
    assert "crop=1080:1000:x='(in_w-1080)*0.2500':y='(in_h-1000)/2'" in graph
    assert "eq=contrast=1.07:saturation=1.08:brightness=0.01" in graph
    assert "unsharp=5:5:0.4" in graph
    assert "vignette=angle=0.393" in graph
    # Existing layout invariants: blur bands, overlay seam.
    assert "gblur=sigma=12,eq=brightness=-0.02" in graph
    assert "overlay=0:460," in graph
    assert graph.endswith("[out_v]")
    # Without a hook there is no pad.
    plain = build_base_filter_graph(0.5, duration_sec=10.0)
    assert "tpad" not in plain
    # Config without mode1_bumbu resolves to defaults (no fake toggles).
    defaults = resolve_mode1_video_bumbu({"canvas": {}, "bands": {}})
    assert defaults["reframe_scale"] == 1.12
    assert defaults["slow_push_total"] == 0.06
    assert defaults["push_in_scale_flags"] == "bicubic"


def test_camera_plan_stride_alternate_midpoint_and_slow_push() -> None:
    # Every 3rd eligible edit point, alternating wide -> tight -> wide,
    # never same-direction chains.
    events = select_camera_events(60.0, [float(i) for i in range(5, 60, 5)])
    assert events["reframe_times_sec"] == [5.0, 20.0, 35.0, 50.0]
    expr = build_mode1_zoom_expression(60.0, [float(i) for i in range(5, 60, 5)])
    assert expr == (
        "1+0.12*gte(t\\,5)-0.12*gte(t\\,20)"
        "+0.12*gte(t\\,35)-0.12*gte(t\\,50)"
    )
    # Midpoint re-hook on >40s clips: nearest eligible point to midpoint
    # joins when selected reframes miss it by more than 8s.
    events = select_camera_events(50.0, [4.0, 24.0, 44.0])
    assert events["reframe_times_sec"] == [4.0, 24.0]
    # Slow push: long wide tail gets one +6% push over 6s ease-in-out,
    # held to the end; short clips and tight tails get none.
    events = select_camera_events(30.0, [])
    assert events["slow_push_start_sec"] == 18.0
    expr = build_mode1_zoom_expression(30.0, [])
    assert expr.startswith("1+0.06*(min(max((t-18)/6\\,0)\\,1))")
    assert select_camera_events(10.0, [])["slow_push_start_sec"] is None
    assert select_camera_events(30.0, [5.0])["slow_push_start_sec"] is None


def test_camera_magnitude_caps_fail_closed() -> None:
    import pytest

    base = {"canvas": {}, "bands": {}}
    for bad in (
        {"reframe_scale": 1.30},
        {"reframe_stride": 1},
        {"slow_push_total": 0.20},
        {"slow_push_duration_sec": 2.0},
        {"slow_push_min_tail_sec": 5.0},
    ):
        with pytest.raises(ValueError):
            resolve_mode1_video_bumbu({**base, "mode1_bumbu": bad})


def test_sfx_pops_synthesized_and_mixed_voice_and_bgm() -> None:
    chain = build_sfx_pop_chain([1.5, 3.0], duration_sec=10.0)
    assert "aevalsrc=exprs='0.1*sin(2*PI*(880-520*t)*t)*exp(-t*26)" in chain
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

    # Hook lead-in: voice delayed 1.5s behind silence, mastered timeline is
    # hook + clip (11.5s); SFX times are render-timeline (transition pop at
    # 1.5s, emphasis pop shifted to 4.5s). No dialogue under the hook.
    hook_cmd = build_audio_master_command(
        "in.mp4", 0.0, 10.0, "out.aac",
        sfx_times_sec=[1.5, 4.5], lead_in_sec=1.5,
    )
    hook_graph = hook_cmd[hook_cmd.index("-filter_complex") + 1]
    assert "atrim=0:10.000,asetpts=N/SR/TB,adelay=1500|1500,asetpts=N/SR/TB,apad,atrim=0:11.500" in hook_graph
    assert "adelay=4500|4500" in hook_graph
    # Lead-in without SFX still delays voice (filter_complex, no pops).
    silent_cmd = build_audio_master_command(
        "in.mp4", 0.0, 10.0, "out.aac", lead_in_sec=1.5
    )
    silent_graph = silent_cmd[silent_cmd.index("-filter_complex") + 1]
    assert "adelay=1500|1500" in silent_graph and "sfx_pops" not in silent_graph
    # BGM path: voice stem delayed the same way, BGM/SFX on render timeline.
    hook_bgm_cmd = build_audio_master_bgm_command(
        "in.mp4", 0.0, 10.0, "out.aac", bgm_path="bgm.wav",
        sfx_times_sec=[1.5], lead_in_sec=1.5,
    )
    hook_bgm_graph = hook_bgm_cmd[hook_bgm_cmd.index("-filter_complex") + 1]
    assert "atrim=0:10.000,asetpts=N/SR/TB,adelay=1500|1500,asetpts=N/SR/TB,apad,atrim=0:11.500" in hook_bgm_graph
    assert "sidechaincompress" in hook_bgm_graph


def test_typography_bumbu_config_defaults_and_validation() -> None:
    resolved = typography_utils.resolve_typography_settings()
    assert resolved["mode1_bumbu"]["active_word_color"] == "#FFD60A"
    assert not any(k.startswith("headline") for k in resolved["mode1_bumbu"])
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


def test_sfx_event_mapped_set_varies_by_kind() -> None:
    chain = build_sfx_pop_chain(
        [
            {"time_sec": 1.5, "kind": "whoosh", "reason": "hook_transition"},
            {"time_sec": 6.0, "kind": "whoosh", "reason": "camera_reframe"},
            {"time_sec": 9.0, "kind": "sub", "reason": "explicit_emphasis"},
        ],
        duration_sec=12.0,
    )
    assert chain.count("aevalsrc") == 3
    # Whoosh sweep, sub low sine: not one identical pop repeated.
    assert "300+900" in chain
    assert "90-45" in chain
    # Pitch variation between the two whooshes.
    assert chain.count("aevalsrc") == 3 and "0.89" in chain
