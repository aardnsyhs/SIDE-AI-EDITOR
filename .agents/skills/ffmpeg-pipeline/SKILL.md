---
name: ffmpeg-pipeline
description: FFmpeg and Intel QSV hardware encoding commands for SIDE video processing.
---

# FFmpeg Hardware Pipeline Skill

## Intel QSV Hardware Render Command
```bash
ffmpeg -y -i <input_vod> \
  -filter_complex "[0:v]split=2[raw_main][raw_bg];[raw_bg]scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,boxblur=25:25,eq=brightness=-0.15[bg_blur];[raw_main]scale=-1:1000,crop=1080:1000[center_gameplay];[bg_blur][center_gameplay]overlay=0:460[base_video]" \
  -map "[base_video]" -map 0:a:0? \
  -c:v h264_qsv -b:v 16M -maxrate 20M -bufsize 30M -r 60 -pix_fmt nv12 \
  -c:a aac -b:a 192k -ar 44100 -movflags +faststart \
  <output_path>
```

## Audio Mastering Filter Graph
```bash
[0:a]highpass=f=80,afftdn=nr=10:nf=-25:tn=1,equalizer=f=300:width_type=o:width=1.5:g=-2.0,equalizer=f=3200:width_type=o:width=1.2:g=2.5,deesser=i=0.4:f=7.0,acompressor=threshold=-20dB:ratio=2.5:attack=20:release=150:makeup=2dB[clean_voice];
[1:a]volume=-22dB[base_bgm];
[base_bgm][clean_voice]sidechaincompress=threshold=0.03:ratio=4:attack=50:release=450[ducked_bgm];
[clean_voice][ducked_bgm]amix=inputs=2:duration=first:dropout_transition=2[mixed];
[mixed]loudnorm=I=-16.0:TP=-3.0:LRA=3.5[master_out]
```
