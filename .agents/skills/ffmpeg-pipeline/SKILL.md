---
name: ffmpeg-pipeline
description: FFmpeg and Intel QSV hardware encoding commands for SIDE video processing.
---

# FFmpeg Hardware Pipeline Skill

## Production Entrypoint
Use `scripts/render_orchestrator.py` inside `.venv-intelligence` (`engine="ffmpeg"` is the production default). It consumes `config/layout.json`, `config/typography.json`, and `config/audio.json` dynamically.

## Single-Pass Fused Video + ASS Command (`scripts/render_orchestrator.py`)
```bash
ffmpeg -y -ss <trim_start_sec> -t <duration_sec> -i <input_vod> -i <mastered_aac> \
  -filter_complex "[0:v]split=2[raw_main][raw_bg];[raw_bg]scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,gblur=sigma=12,eq=brightness=-0.02[bg_blur];[raw_main]scale=-1:1000,crop=1080:1000:(in_w-1080)*<x_offset_pct>:0[center_gameplay];[bg_blur][center_gameplay]overlay=0:460,ass='<escaped_ass>':fontsdir='<escaped_assets_fonts>'[outv]" \
  -map "[outv]" -map "1:a:0" \
  -c:v h264_qsv -preset veryfast -global_quality 21 -pix_fmt nv12 -r 60 \
  -color_primaries bt709 -color_trc bt709 -colorspace bt709 \
  -c:a copy -movflags +faststart <output_path>
```
- **Software Fallback:** When `h264_qsv` fails or software encoding is requested, fall back explicitly to `-c:v libx264 -preset veryfast -crf 18 -pix_fmt yuv420p`.
- **Deprecated Filters (Never Use):** `boxblur=25:25`, `eq=brightness=-0.15`, and `-ar 44100`.

## Audio Mastering & Sidechain Mixing (`scripts/audio_master.py`)
- Output format: `48000 Hz` stereo AAC (`-c:a aac -b:a 192k -ar 48000 -ac 2`).
- Single-stream voice chain:
  `highpass=f=80,afftdn=nr=10:nf=-25:tn=1,equalizer=f=300:width_type=o:width=1.5:g=-2.0,equalizer=f=3200:width_type=o:width=1.2:g=2.5,deesser=i=0.4:f=7.0,acompressor=threshold=-20.0dB:ratio=2.5:attack=20.0:release=150.0:makeup=2.0dB`
- Two-pass `loudnorm` targeting `-16.0 LUFS` (`+/- 1.0 LU`) and true-peak limiter (`alimiter`) enforcing `<= -2.5 dBTP`.
- Optional local BGM sidechain graph (`[base_bgm][sc_voice]sidechaincompress=threshold=0.05:ratio=4:attack=50:release=450:knee=2.828[ducked_bgm]` mixed via `amix=inputs=2:duration=first:normalize=0`).
