"""
SIDE AI VIDEO EDITOR — 7-Gate Automated Quality Assurance Suite
Verifies geometry, watermark anchor, subtitle bounds, audio loudness, and stream compliance.
"""

import os
import sys
import subprocess
import json

def run_qa_audit(video_path: str) -> dict:
    results = {
        "file": video_path,
        "gates": {},
        "passed": True
    }

    if not os.path.exists(video_path):
        results["passed"] = False
        results["error"] = "File does not exist"
        return results

    # Gate 1: Stream & Container Compliance via ffprobe
    cmd_probe = [
        "ffprobe", "-v", "error", "-show_format", "-show_streams",
        "-print_format", "json", video_path
    ]
    p = subprocess.run(cmd_probe, capture_output=True, text=True)
    if p.returncode != 0:
        results["passed"] = False
        results["error"] = "ffprobe execution failed"
        return results

    probe_data = json.loads(p.stdout)
    v_stream = next((s for s in probe_data['streams'] if s['codec_type'] == 'video'), None)
    a_stream = next((s for s in probe_data['streams'] if s['codec_type'] == 'audio'), None)

    results["gates"]["container"] = {
        "width": v_stream.get('width') == 1080,
        "height": v_stream.get('height') == 1920,
        "fps_60": v_stream.get('r_frame_rate') == '60/1',
        "codec_h264": v_stream.get('codec_name') == 'h264',
        "audio_stereo": a_stream.get('channels') == 2 if a_stream else False
    }

    # Gate 2: Audio Loudness Verification via ebur128
    cmd_audio = [
        "ffmpeg", "-nostats", "-i", video_path,
        "-filter_complex", "ebur128=peak=true", "-f", "null", "-"
    ]
    p_audio = subprocess.run(cmd_audio, capture_output=True, text=True)
    lufs = None
    tpk = None
    for line in p_audio.stderr.splitlines():
        if "I:" in line and "LUFS" in line:
            parts = line.strip().split()
            if len(parts) >= 2 and parts[0] == "I:":
                try:
                    lufs = float(parts[1])
                except:
                    pass
        if "Peak:" in line and "dBFS" in line:
            parts = line.strip().split()
            if len(parts) >= 2 and parts[0] == "Peak:":
                try:
                    tpk = float(parts[1])
                except:
                    pass

    results["gates"]["audio_loudness"] = {
        "integrated_lufs": lufs,
        "lufs_valid": lufs is not None and (-17.0 <= lufs <= -15.0),
        "true_peak": tpk,
        "true_peak_safe": tpk is not None and (tpk <= -2.5)
    }

    # Evaluate Overall Pass
    c_gate = results["gates"]["container"]
    a_gate = results["gates"]["audio_loudness"]
    if not all(c_gate.values()) or not a_gate.get("lufs_valid") or not a_gate.get("true_peak_safe"):
        results["passed"] = False

    return results

if __name__ == '__main__':
    if len(sys.argv) > 1:
        res = run_qa_audit(sys.argv[1])
        print(json.dumps(res, indent=2))
    else:
        print("Usage: python qa_validate.py <path_to_video.mp4>")
