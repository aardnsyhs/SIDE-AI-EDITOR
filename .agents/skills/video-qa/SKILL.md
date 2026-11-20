---
name: video-qa
description: 7-gate automated quality assurance validation for rendered SIDE videos.
---

# Video Quality Assurance Skill

## Execution
Run validation on any candidate video:
```bash
python scripts/qa_validate.py <path_to_video.mp4>
```

## The 7 QA Gates
1. **Container & Stream:** 1080x1920, 60fps constant, H.264 High Profile, stereo AAC.
2. **Audio Loudness:** -16.0 LUFS (+/- 0.5 LUFS), True Peak <= -2.5 dBFS.
3. **Template Geometry:** Top seam at Y=460 (+/- 1px), Bottom seam at Y=1460 (+/- 1px).
4. **Watermark Match:** Template correlation >= 0.96, anchor X=540, Y=431.
5. **Subtitle Bounds:** Vertical anchor Y=1562 (+/- 4px), width <= 920 px, 100% uppercase.
6. **Collision Prevention:** Unique filename required; never overwrite existing files.
7. **Regression Comparison:** Masked SSIM >= 0.98 against ground-truth reference crops.
