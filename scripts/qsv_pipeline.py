"""
SIDE AI VIDEO EDITOR — Intel QSV Hardware Render Pipeline
Executes hardware-accelerated 1080x1920 60fps encoding with verified parameters.
Consumes config/layout.json as Single Source of Truth for background blur and geometry.
"""

import os
import sys
import subprocess
import json
from pathlib import Path

_BASE_DIR = str(Path(__file__).resolve().parent.parent)
if _BASE_DIR not in sys.path:
    sys.path.insert(0, _BASE_DIR)

try:
    from scripts.render_orchestrator import (
        resolve_audio_settings,
        build_audio_filter_chain,
        build_audio_output_args,
    )
except ImportError:
    from render_orchestrator import (
        resolve_audio_settings,
        build_audio_filter_chain,
        build_audio_output_args,
    )
from scripts.runtime_safety import (
    compute_media_timeout_sec,
    configure_logging,
    decode_stderr_excerpt,
    run_subprocess,
)

logger = configure_logging("side.qsv_pipeline")


def get_layout_config():
    base_dir = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    with open(os.path.join(base_dir, 'config', 'layout.json'), 'r', encoding='utf-8') as f:
        layout = json.load(f)
    return layout


def build_qsv_command(input_vod: str, output_path: str, start_time: str = None, duration: str = None) -> list:
    """
    Builds the verified 1080x1920 60fps Intel QSV render command.
    Consumes config/layout.json for 3-band blur/crop geometry and config/audio.json
    for 48 kHz stereo AAC mastering (-16 LUFS, TP <= -2.5 dBTP).
    """
    layout = get_layout_config()
    audio_settings = resolve_audio_settings()
    canvas = layout['canvas']
    bands = layout['bands']
    top_blur = bands['top_blur']
    center_sharp = bands['center_sharp']

    cmd = ["ffmpeg", "-y"]
    if start_time:
        cmd.extend(["-ss", str(start_time)])
    
    cmd.extend(["-i", input_vod])
    
    if duration:
        cmd.extend(["-t", str(duration)])
    
    # Construct background filter from layout.json
    filter_type = top_blur.get('filter_type', 'gblur')
    blur_sigma = top_blur.get('blur_sigma', 12)
    brightness_offset = top_blur.get('brightness_offset', -0.02)
    
    if filter_type == 'gblur':
        bg_blur_filter = f"gblur=sigma={blur_sigma},eq=brightness={brightness_offset}"
    elif filter_type == 'boxblur':
        bg_blur_filter = f"boxblur={blur_sigma}:{blur_sigma},eq=brightness={brightness_offset}"
    else:
        bg_blur_filter = f"gblur=sigma={blur_sigma},eq=brightness={brightness_offset}"

    center_h = center_sharp.get('height', 1000)
    center_w = center_sharp.get('width', 1080)
    overlay_y = center_sharp.get('y_start', 460)

    # Filter graph: creates calibrated ambient 1080x1920 background + sharp center crop
    filter_graph = (
        f"[0:v]split=2[raw_main][raw_bg];"
        f"[raw_bg]scale={canvas['width']}:{canvas['height']}:force_original_aspect_ratio=increase,"
        f"crop={canvas['width']}:{canvas['height']},{bg_blur_filter}[bg_blur];"
        f"[raw_main]scale=-1:{center_h},crop={center_w}:{center_h}[center_gameplay];"
        f"[bg_blur][center_gameplay]overlay=0:{overlay_y}[base_video]"
    )
    
    cmd.extend([
        "-filter_complex", filter_graph,
        "-map", "[base_video]",
        "-map", "0:a:0?",
        "-c:v", "h264_qsv",
        "-b:v", "16M",
        "-maxrate", "20M",
        "-bufsize", "30M",
        "-r", str(canvas.get('fps', 60)),
        "-pix_fmt", canvas.get('pixel_format', 'nv12'),
        "-af", build_audio_filter_chain(audio_settings),
        *build_audio_output_args(audio_settings),
        "-movflags", "+faststart",
        output_path
    ])
    
    return cmd

if __name__ == '__main__':
    import argparse
    parser = argparse.ArgumentParser(description="SIDE AI QSV Render Pipeline")
    parser.add_argument("input", help="Input VOD video path")
    parser.add_argument("output", help="Output MP4 path")
    parser.add_argument("--start", default=None, help="Start time in seconds or HH:MM:SS")
    parser.add_argument("--duration", default=None, help="Duration in seconds")
    parser.add_argument("--execute", action="store_true", help="Execute the FFmpeg command immediately")
    args = parser.parse_args()

    cmd = build_qsv_command(args.input, args.output, start_time=args.start, duration=args.duration)
    print("Generated FFmpeg QSV command:\n" + " ".join(cmd))
    
    if args.execute:
        logger.info("Executing QSV pipeline render to %s", args.output)
        res = run_subprocess(
            cmd,
            timeout_sec=compute_media_timeout_sec(60.0, multiplier=12.0, minimum=300.0),
            text=False,
            runner=subprocess.run,
            logger=logger,
            context="qsv_pipeline_execute",
        )
        if res.returncode == 0:
            print(f"QSV render completed successfully: {args.output}")
        else:
            logger.error("QSV render failed (rc=%s): %s", res.returncode, decode_stderr_excerpt(res.stderr, 300))
            print(f"QSV render failed with return code {res.returncode}")
            sys.exit(res.returncode or 1)
            sys.exit(res.returncode)
