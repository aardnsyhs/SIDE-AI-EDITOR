# Colab moment selection: signals landed and queued

Date: 2026-12-11. Context: the source VOD contained genuinely heated
dialogue that per-slice Qwen scoring never surfaced, while ordinary
conversation scored 8-9. Five frames per 180s slice plus a garbled
transcript is not enough eyes, and per-slice labels never compare
slices against each other.

## Landed in this package (transcript-measured, no new installs)

- Heat signals per window (`_heat_signals` in worker/colab_pipeline.py,
  mirrored in the notebook): profanity density (Indonesian RP lexicon),
  exclamations, laughter markers, overlapping speech, word repetition,
  speech rate (words/minute), segment turn rate, and silence-gap count
  (awkwardness, recorded separately from heat).
- Hottest-window scan per slice (`_hottest_window`): segment-aligned
  35s windows scored by heat. When a slice contains a clearly hotter
  window than the Qwen moment (heat >= 6 and core heat below half),
  the core is overridden to the heated window
  (`core_source=heat_signal_override`) instead of one mediocre moment
  per slice.
- Cross-slice ranking blend: ranking_score = 0.75 * discounted Qwen
  label + 0.25 * normalized heat, with heat_signals recorded in
  score_breakdown, so slices compete against each other.
- Whisper large-v3 full default (turbo fallback): better transcript
  means heat markers survive garbling more often.

## Queued, with reasons

- Audio energy + pitch/arousal (librosa): needs the 16kHz WAV kept
  alive past Whisper and per-second RMS/F0 extraction. Feasible on
  Colab CPU, but adds a dependency pin and a new artifact shape;
  design: per-second energy curve in whisper.json, peak picking
  across the whole file, Qwen verifies top peaks. Next package.
- Laughter/shout detection (PANNs/BEATs/YAMNet class): YAMNet TFLite
  already exists in the local pipeline; on Colab it needs a TF or
  ONNX runtime decision and VRAM/RAM budget next to Whisper+Qwen.
  PANNs is PyTorch-native and the likelier fit. Evaluate after audio
  energy lands, since energy peaks gate where to run it.
- CLIP-style 1fps zero-shot frame scoring: 414 frames for a 6m54s
  file is cheap, but a 4-hour VOD is 14400 frames; batch inference
  on T4 is feasible, yet model download plus a second vision stack
  beside Qwen needs a measured A/B on recall of panas/lucu/awkward
  moments before adopting. Candidate dense visual signal, not yet
  justified.
- Peak-first architecture (dense scoring -> whole-file peak picking
  -> Qwen verifies top peaks with frames + transcript and assigns
  category): the heat override is the first step; full inversion
  waits for audio-energy peaks so verification budget is spent on
  measured peaks, not transcript-only ones.
- Speaker diarization (pyannote): queued next-step per Mazino.
  Overlap and turn-rate signals already plug into the same heat
  record shape when diarization lands.
- Silero VAD: recorded false negatives on GTA RP audio (max prob
  0.037 on loud game/music/engine). Not used as a gate anywhere in
  selection; speech presence comes from Whisper segments.
