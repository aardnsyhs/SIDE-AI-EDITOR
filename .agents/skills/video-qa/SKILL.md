---
name: video-qa
description: 7-gate automated quality assurance validation for rendered SIDE videos.
---

# Video Quality Assurance Skill

## Execution
Run validation in `.venv-intelligence` on any rendered MP4 deliverable:
```powershell
.\.venv-intelligence\Scripts\python.exe scripts\qa_validate.py <path_to_video.mp4> --handoff <render_handoff.json> --candidate <candidate_id>
```
- Omit `--allow-short-fixture` for production clips (strictly enforces `15.0s-90.0s`).
- QA validates against `config/layout.json`, `config/typography.json`, and `config/audio.json` and fails closed on any failed gate, unreadable frame, or SHA-256 mismatch.

## The 7 Authoritative QA Gates (`scripts/qa_validate.py`)
1. **`gate_1_container_and_codec`:** MP4 container, `h264` video stream, stereo `48000 Hz` AAC audio at `192 kbps (+/- 5%)`.
2. **`gate_2_geometry`:** Exact `1080x1920` resolution.
3. **`gate_3_frame_rate`:** Constant `60.0 fps`.
4. **`gate_4_audio_compliance`:** Decoded EBU R128 integrated loudness `-16.0 LUFS (+/- 1.0 LU)` and True Peak `<= -2.5 dBTP` (with eligibility handling only for silent/near-silent fixtures).
5. **`gate_5_watermark`:** `[ SIDE ] • oX` pixel geometry near `anchor_y: 428` (target visual center `539.5, 430.5`, width `245-270 px`, height `30-42 px`, no drop shadow) plus top-band blur luminance and edge-energy checks.
6. **`gate_6_subtitles`:** Metadata-aware dynamic timestamp sampling across active cards and off-interval gaps (plus explicit empty `subtitle_cards: []` verification). Checks presence/absence, core glyph-body height (`33-44 px` scaled, isolating `<25%` punctuation tails with outer height `<= 50 px`), multiline pitch (`54 * 1.2 = 64.8 px +/- 6.0`), `Y=1562 (+/- 10 px)`, horizontal bounds (`<= 920 px`, `80 px` side margins), vertical zone (`1400..1680`), and `~3.0 px` exterior black outline (`6.0 px` CSS stroke).
7. **`gate_7_duration`:** Production duration `15.0s` to `90.0s` (`1.0s-90.0s` only under explicit `--allow-short-fixture`).
