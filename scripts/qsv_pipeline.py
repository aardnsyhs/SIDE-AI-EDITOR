"""
SIDE AI VIDEO EDITOR — Intel QSV Hardware Render Pipeline
Executes hardware-accelerated 1080x1920 60fps encoding with verified parameters.
"""

import os
import sys
import subprocess
import json

def get_config():
    base_dir = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    with open(os.path.join(base_dir, 'config', 'layout.json'), 'r') as f:
        layout = json.load(f)
    return layout

def build_qsv_command(input_vod: str, output_path: str, start_time: str = None, duration: str = None) -> list:
    """
    Builds the verified 1080x1920 60fps Intel QSV render command.
    Applies the verified 3-band layout:
    - Top blur (Y: 0-460)
    - Center sharp gameplay (Y: 460-1460, 1080x1000)
    - Bottom blur (Y: 1460-1920)
    """
    cmd = ["ffmpeg", "-y"]
    if start_time:
        cmd.extend(["-ss", str(start_time)])
    
    cmd.extend(["-i", input_vod])
    
    if duration:
        cmd.extend(["-t", str(duration)])
    
    # Filter graph: creates blurred ambient 1080x1920 background + sharp center 1080x1000 crop
    filter_graph = (
        "[0:v]split=2[raw_main][raw_bg];"
        "[raw_bg]scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,boxblur=25:25,eq=brightness=-0.15[bg_blur];"
        "[raw_main]scale=-1:1000,crop=1080:1000[center_gameplay];"
        "[bg_blur][center_gameplay]overlay=0:460[base_video]"
    )
    
    cmd.extend([
        "-filter_complex", filter_graph,
        "-map", "[base_video]",
        "-map", "0:a:0?",
        "-c:v", "h264_qsv",
        "-b:v", "16M",
        "-maxrate", "20M",
        "-bufsize", "30M",
        "-r", "60",
        "-pix_fmt", "nv12",
        "-c:a", "aac",
        "-b:a", "192k",
        "-ar", "44100",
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
        print("\nExecuting QSV pipeline render...")
        res = subprocess.run(cmd)
        if res.returncode == 0:
            print(f"QSV render completed successfully: {args.output}")
        else:
            print(f"QSV render failed with return code {res.returncode}")
            sys.exit(res.returncode)
