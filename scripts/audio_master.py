"""
SIDE AI VIDEO EDITOR — Dialogue & BGM Audio Mastering Pipeline
Implements the 5-stage speech chain + adaptive sidechain BGM ducking normalized to -16.0 LUFS.
"""

import os
import sys
import json

def get_audio_config():
    base_dir = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    with open(os.path.join(base_dir, 'config', 'audio.json'), 'r') as f:
        return json.load(f)

def build_audio_filter_graph(voice_input_idx: int = 0, bgm_input_idx: int = 1) -> str:
    """
    Builds the FFmpeg audio filter graph:
    1. Dialogue: Highpass 80Hz -> afftdn denoise -> presence EQ (3.2kHz) -> de-esser -> transparent compressor
    2. BGM: Highpass/lowpass contour -> sidechaincompress triggered by dialogue
    3. Mix: amix normalized to -16.0 LUFS EBU R128
    """
    cfg = get_audio_config()
    vocal = cfg['vocal_chain']
    master = cfg['mastering']
    bgm = cfg['bgm_mixing']

    # 1. Dialogue Voice Chain
    voice_chain = (
        f"[{voice_input_idx}:a]"
        f"highpass=f={vocal['highpass_hz']},"
        f"afftdn=nr={vocal['denoise_nr_db']}:nf={vocal['denoise_floor_db']}:tn=1,"
        f"equalizer=f=300:width_type=o:width=1.5:g=-2.0,"
        f"equalizer=f={vocal['presence_eq_hz']}:width_type=o:width=1.2:g={vocal['presence_eq_gain_db']},"
        f"deesser=i={vocal['deesser']['intensity']}:f={vocal['deesser']['max_frequency_khz']},"
        f"acompressor=threshold={vocal['compressor']['threshold_db']}dB:"
        f"ratio={vocal['compressor']['ratio']}:"
        f"attack={vocal['compressor']['attack_ms']}:"
        f"release={vocal['compressor']['release_ms']}:"
        f"makeup={vocal['compressor']['makeup_gain_db']}dB[clean_voice];"
    )

    # 2. Sidechain Ducked BGM Chain
    bgm_chain = (
        f"[{bgm_input_idx}:a]"
        f"volume={bgm['baseline_level_dbfs']}dB[base_bgm];"
        f"[base_bgm][clean_voice]sidechaincompress="
        f"threshold=0.03:ratio=4:attack={bgm['ducking_attack_ms']}:release={bgm['ducking_release_ms']}[ducked_bgm];"
    )

    # 3. Master Mix & Loudness Normalization
    mix_chain = (
        f"[clean_voice][ducked_bgm]amix=inputs=2:duration=first:dropout_transition=2[mixed];"
        f"[mixed]loudnorm=I={master['integrated_lufs']}:TP={master['true_peak_dbfs']}:LRA={master['lra_max']}[master_out]"
    )

    return voice_chain + bgm_chain + mix_chain

if __name__ == '__main__':
    print("Audio Master Pipeline Generator Ready.")
    graph = build_audio_filter_graph(0, 1)
    print("Filter graph preview:\n", graph)
