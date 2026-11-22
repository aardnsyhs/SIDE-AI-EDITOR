# SIDE EDITING INTELLIGENCE: TECHNOLOGY DISCOVERY & ARCHITECTURE ROADMAP (V1.1.0)

**Subsystem**: SIDE Editing Intelligence  
**Document Version**: 1.1.0  
**Date**: 2026-11-22  
**Status**: APPROVED ARCHITECTURAL ROADMAP (AMENDED & QUALIFIED)  
**Execution Scope**: Technical Planning and Dependency Strategy

---

## 1. Epistemic Classification and Evidence Provenance

To maintain scientific rigor and prevent unverified assumptions from propagating into production architecture, all claims, metrics, and technical assertions throughout this document are classified into four explicit epistemic tiers:

- **[VLM] Verified Local Measurement**: Empirically measured and verified directly on the local physical workstation (`Intel Core i3-1215U`, Windows 11, `.venv-forensics`, Phase 2B/2C renders).
- **[OPS] Official Package Specification**: Upstream vendor documentation, PyPI metadata, licenses, official release notes, and pre-compiled wheel manifests.
- **[TPB] Third-Party Published Benchmark**: Comparative benchmark data published by upstream maintainers or independent researchers on external testbed hardware.
- **[AEH] Architectural Estimate / Hypothesis**: Inferred memory footprints, expected pipeline throughput, or engineering projections subject to runtime profiling in future implementation phases.

---

## 2. Separation of Project Roadmaps

To prevent architectural scope creep and protect the deterministic rendering engine, the SIDE system explicitly separates three independent roadmaps:

```
+-------------------------------------------------------------------------------+
|                             SIDE AI VIDEO EDITOR                              |
+-------------------------------------------------------------------------------+
       |                                       |                               |
       v                                       v                               v
[ROADMAP 1: Visual Forensics]    [ROADMAP 2: Editing Intelligence]    [ROADMAP 3: UI/App]
- Target: Forensic parity        - Target: Reference-driven editing   - Target: Desktop GUI
- Status: Phase 4 ACCEPTED       - Status: Discovery Finalized        - Status: DEFERRED
- Scope: Typography, Blur,       - Scope: Pacing, Dialogue, Cuts,     - Future milestone;
  Shadows, Spatial Seams           Audio-Visual Understanding           out of scope
- Future Phases 5-7: Deferred    - 5-Phase Execution Plan
```

### A. SIDE Visual Forensics
- **Objective**: Quantitative visual parity against CapCut Pro reference videos (@side.ox).
- **Current Status**: Phase 4 is formally accepted as **PASS WITH CONDITIONS** [VLM].
- **Scope Boundary**: Evaluates raster layout, typography stroke mechanics, shadow vectors, blur gradient energy, and seam boundaries. Future forensic phases (Phase 5 through Phase 7) remain distinct and are not authorized by this document.

### B. SIDE Editing Intelligence
- **Objective**: Automated story cutting, pacing extraction, dialogue transcription, sound design, and adaptive editing decision-making for GTA V Roleplay content.
- **Current Status**: Technology discovery finalized and qualified.
- **Scope Boundary**: Operates upstream from rendering. It produces declarative timeline schemas ("Cut-as-Code") consumed by Remotion and FFmpeg.

### C. Desktop Application & GUI
- **Objective**: User-facing graphical interface and desktop packaging (e.g. Electron or Tauri).
- **Status**: **STRICTLY DEFERRED**. Out of scope for current phases.

---

## 3. Technology Evaluations & Dependency Decisions

All evaluations are grounded in the verified physical host environment:
- **Processor**: Intel Core i3-1215U (2 Performance cores with hyperthreading + 4 Efficient cores, 8 threads, base 1.2 GHz, turbo up to 4.4 GHz) [OPS].
- **Graphics**: Intel UHD Graphics (integrated, fixed-function Intel QSV media engine, zero NVIDIA CUDA) [OPS].
- **Memory**: 16 GB DDR4/DDR5 RAM [VLM].
- **Operating System**: Windows 11 (64-bit) [VLM].
- **Core Toolchain**: Python 3.12.10 x64, Node.js v26.13.1, FFmpeg 9.0.2 (with QSV hardware encoders) [VLM].

### Comprehensive Library Matrix

| Candidate | Package / Version | License | Windows & Python 3.12 Support | Hardware Impact (i3-1215U / 16GB) | Role & Overlap | Adoption Decision | Provenance Tier |
|---|---|---|---|---|---|---|---|
| **faster-whisper** | `faster-whisper >= 1.0.3` | MIT | Pre-built binary wheels via PyPI (`ctranslate2` backend) | CPU INT8 quantization; ~600MB peak RAM for `base`, ~1.2GB for `small`. Zero CUDA requirement. | Dialogue transcription, word timestamps, voice activity detection. No existing equivalent. | **ADOPT (Phase 2)** | [OPS] (wheels), [TPB] (speedup), [AEH] (RAM) |
| **PySceneDetect** | `scenedetect >= 0.6.4` | BSD-3-Clause | Pure Python wheel via PyPI; integrates with OpenCV/FFmpeg | Published benchmarks report >150 FPS on downscaled passes. <200MB memory footprint. | Automatic shot boundary detection, cut-rate rhythm extraction. Replaces manual frame stepping. | **ADOPT (Phase 1)** | [OPS] (license/API), [TPB] (FPS), [AEH] (RAM) |
| **OpenTimelineIO** | `opentimelineio >= 0.17.0` | Apache-2.0 | Pre-built Windows x64 binary wheels via PyPI | In-memory timeline model; <50MB RAM footprint. | Standard editorial cut list interchange format. Facilitates future NLE export. | **ADOPT (Phase 3)** | [OPS] (wheels), [AEH] (RAM) |
| **OpenCV** | `opencv-python == 5.1.0.95` | Apache-2.0 | Installed and locked in `.venv-forensics` | Native C++ acceleration; ~150MB working RAM. | Edge detection, template matching, frame comparison. Already present. | **REUSE EXISTING** | [VLM] (installed), [AEH] (RAM) |
| **FFmpeg QSV** | `ffmpeg 9.0.2` (gyan.dev) | GPL/LGPL | Native Windows binary with QSV encoders | GPU-accelerated video decode/encode; observed 10-15% CPU load in Phase 2 single-stream tests. | Video split, crop, blur, overlay, AAC audio ducking, EBU R128 mastering. | **REUSE EXISTING** | [VLM] (observed baseline), [OPS] (binary) |
| **MMAction2** | `open-mmlab/mmaction2` | Apache-2.0 | Broken/unsupported on Windows without MSVC/Ninja; CPU mode too slow | Computational bottleneck on CPU (<0.5 FPS); no Intel QSV acceleration. | Heavy action classification. Unusable for production VODs on local hardware. | **REJECT** | [OPS] (build deps), [AEH] (CPU latency) |
| **OpenAI Whisper** | `openai-whisper` | MIT | Python package requiring full PyTorch CPU | Unquantized FP32 on CPU; published benchmarks report up to 4x slower and 2-4x higher RAM vs CTranslate2. | Redundant with `faster-whisper`. | **REJECT** | [OPS] (PyTorch dep), [TPB] (speed comparison) |
| **librosa** | `librosa >= 0.10.0` | ISC | Pure Python, but pulls `numba` and `llvmlite` compilation deps | Heavy compilation overhead; slow import times on Python 3.12. | Audio spectral analysis. FFmpeg native filters (`ebur128`, `astats`) suffice. | **DEFER / REJECT** | [OPS] (deps), [AEH] (overhead) |

### Critical Technical Considerations & Dependency Management

1. **PySceneDetect Throughput Qualification**:
   Published benchmarks claiming >150 FPS for PySceneDetect ContentDetector rely on aggressive frame downscaling (e.g. `--downscale 4` or `downscale_factor=4`). On full-resolution 1080p60 VOD footage without downscaling, decoding and frame evaluation throughput is bounded by CPU video decoding overhead and disk I/O. Therefore, >150 FPS is classified as a **Third-Party Published Benchmark [TPB]** under downscaled conditions, rather than a guaranteed local empirical measurement for native 1080p60 files.

2. **FFmpeg QSV Hardware Offload Boundaries**:
   During Phase 2B and 2C single-stream specimen generation (horizontal-to-vertical crop, boxblur/gblur, and `h264_qsv` encode), CPU utilization remained low (observed ~10-15%) [VLM]. However, when constructing complex multi-track filter graphs that combine CPU-bound software filters, dynamic alpha overlays, or concurrent audio filters (`ebur128`, `loudnorm`), CPU utilization will increase above 15%. The <15% figure is an **observed baseline [VLM]** for single-stream encoding, not a universal guarantee for arbitrary future multi-track graphs.

3. **MMAction2 Rejection Nuance**:
   While MMAction2 and PyTorch technically include CPU inference execution paths in Python code [OPS], spatial-temporal action detection models (such as SlowFast or Video-Swin) running on low-power mobile CPUs like the i3-1215U are computationally intractable for multi-hour VOD footage, frequently executing below 0.5 FPS [AEH]. Furthermore, upstream MMAction2 and MMCV require native C++ / CUDA extension compilation (`mmcv-full`), which exhibits frequent build failures on Windows without MSVC C++ toolchains and Ninja. MMAction2 lacks Intel QSV or OpenVINO execution backends in standard releases. It is rejected for build fragility, lack of hardware support on Intel UHD, and computational intractability, rather than theoretical impossibility of CPU execution.

4. **Faster-Whisper vs OpenAI Whisper Benchmarking**:
   The claim that OpenAI Whisper PyTorch FP32 is approximately 4x slower with 2-4x higher RAM usage compared to `faster-whisper` originates from **Third-Party Published Benchmarks [TPB]** provided by SYSTRAN and the CTranslate2 team on x86-64 CPU architectures. This is an official publisher benchmark comparison, not a local empirical measurement on this machine.

5. **Memory and Model Size Estimates**:
   The memory footprints cited for `faster-whisper` (~600MB peak RAM for `base`, ~1.2GB for `small`) are **Architectural Estimates [AEH]** based on published model weight sizes (~145MB for `base`, ~460MB for `small` in CTranslate2 INT8/FP16 format) plus CTranslate2 runtime buffer overhead. Similarly, PySceneDetect (<200MB) and OpenTimelineIO (<50MB) are architectural estimates that will be empirically measured during Phase 1/2 runtime profiling.

6. **OpenCV Environment Hygiene**:
   `opencv-python 5.1.0.95` is already installed and verified in `.venv-forensics` [VLM]. When installing `scenedetect`, it must be installed with `--no-deps` or verified against a constraints file to prevent pip from installing `opencv-python-headless`, which would create duplicate C++ runtimes and potential symbol collisions.

7. **Faster-Whisper Model Acquisition and Offline Storage**:
   Initial invocation of `faster-whisper` downloads weights from Hugging Face Hub (approx. 145 MB for `base`, 460 MB for `small`) [OPS]. To ensure deterministic, offline execution, an explicit local storage directory must be configured (e.g. `models/whisper/`) and passed to `WhisperModel(..., download_root="models/whisper")`.

8. **Dependency Locking and Hash Integrity**:
   Transitive dependencies and exact SHA-256 package hashes must be compiled during Phase 1/2 environment provisioning using `pip-compile --generate-hashes` or `pip freeze --hash`. Exact hashes are NOT fabricated or pre-declared prior to environment creation.

9. **Indonesian GTA RP Slang and Acoustic Environment**:
   Indonesian GTA V Roleplay dialogue contains extensive colloquial slang, radio filter distortion, and codeswitching (`mengkudeta`, `gaspoll`, `bjir`, `wkwk`, `anjir`). While OpenAI Whisper supports Indonesian (`id`) [OPS], transcription accuracy on colloquial GTA RP dialogue cannot be claimed without an empirical Word Error Rate (WER) benchmark on Tape #022 [AEH]. An initial domain prompt dictionary must be supplied to prime the decoder.

10. **Audio Energy Spikes vs Semantic Detection**:
    FFmpeg audio filters (`silencedetect`, `astats`) identify signal amplitude and energy peaks [OPS]. However, energy spikes are non-semantic: a sudden amplitude spike may be a siren, a gunshot, a car engine rev, or a vocal shout. Semantic classification cannot be claimed based on audio amplitude alone.

11. **Timeline Format Representation**:
    While `OpenTimelineIO` provides an open interchange format for NLE software [OPS], SIDE's internal execution pipeline requires a lightweight declarative JSON schema ("Cut-as-Code") mapping source time intervals to Remotion composition frames. OpenTimelineIO will be used as a serializable interchange structure rather than an execution bottleneck.

---

## 4. Skill Source & Upstream Playbook Evaluation

| Candidate Repository | License & Publisher | Architectural Pattern | Safety & Local Operation | Suitability for SIDE |
|---|---|---|---|---|
| **WhiteTowerAI/cut-as-code** | MIT ([WhiteTowerAI](https://github.com/WhiteTowerAI/cut-as-code)) | Declarative JSON/YAML schemas representing keep/drop decisions, pacing, lower thirds, 9:16 reformatting | Local-first. Zero external API calls. Strict schema validation protects against prompt injection | **ADOPT PATTERN**: Formally adopt the declarative timeline JSON schema pattern for SIDE edit proposals |
| **iamaanahmad/agents-video-editing-skills** | MIT ([iamaanahmad](https://github.com/iamaanahmad/agents-video-editing-skills)) | Progressive-disclosure `SKILL.md` playbooks covering FFmpeg trimming, Whisper subtitle burning, audio normalization | Local-first. Uses local toolchains (FFmpeg, Python, Node.js). Reject global npm package runners | **SELECTIVE ADAPTATION**: Adapt individual prompt playbooks into `.agents/skills/`. Reject global npm installer |
| **takiw3/hermes-video-editor-agent** | Open Source ([takiw3](https://github.com/takiw3/hermes-video-editor-agent)) | Agent profile for Nous Research Hermes Agent; "Outlier Analysis First" workflow | Tied to external Hermes CLI runtime and HyperFrames framework | **ARCHITECTURAL REFERENCE**: Emulate reference rhythm extraction; reject Hermes runtime framework |

### In-Depth Upstream Skill Evaluation

1. **WhiteTowerAI/cut-as-code**:
   - **Provenance & Maintenance**: Maintained by WhiteTowerAI under the permissive MIT license. Active repository focusing on programmatic video editing workflows.
   - **Prompt Injection Defense & Operational Safety**: In an agentic editing pipeline, LLMs generate editing proposals. If raw LLM strings are directly interpolated into shell commands, there is a risk of command injection or malformed execution. `cut-as-code` addresses this through rigid schema enforcement (JSONSchema / Pydantic). By requiring the LLM to output structured JSON matching a strict schema, invalid parameters, command injections, or malformed timecodes are rejected at the parsing boundary before reaching FFmpeg or Remotion.
   - **Adoption Strategy**: Formally adopt the declarative JSON timeline schema pattern for SIDE edit proposals (`candidate_edit_proposal.json`).

2. **iamaanahmad/agents-video-editing-skills**:
   - **Provenance & Maintenance**: Authored by iamaanahmad under the permissive MIT license. Designed as modular skills for AI coding agents.
   - **Supply Chain Security & Tooling Isolation**: The upstream project provides an `npx agents-video-editing-skills --agent all` installer. Running global npm package runners introduces supply chain exposure and modifies local agent configuration paths unexpectedly.
   - **Adoption Strategy**: Reject global npm execution. Instead, selectively extract human-readable Markdown reasoning playbooks directly into `.agents/skills/`. Ensure all script commands call verified local executables (FFmpeg QSV, Python 3.12).

3. **takiw3/hermes-video-editor-agent**:
   - **Provenance & Maintenance**: Community project tailored for Nous Research Hermes Agent ecosystem.
   - **Runtime Constraints**: Heavily coupled to the Hermes Agent CLI framework and HyperFrames rendering pipeline, which are external dependencies not present in the SIDE environment.
   - **Adoption Strategy**: Reject the Hermes runtime and CLI toolchain. Adopt the core analytical philosophy: "Outlier Analysis First". Before generating candidate cuts, the agent must inspect reference videos to extract empirical rhythm metrics (shot frequency, dialogue ratio, punchline holds) rather than applying arbitrary cutting rules.

### Operational Guardrails for Skill Integration
- **No Global Installers**: Never run `npx` or global `pip install` commands. All skills must exist as local, repository-contained Markdown files.
- **Isolated Playbooks**: Skills added to `.agents/skills/` must consist solely of Markdown documentation and deterministic script invocations.
- **Deterministic Schema Validation**: Every editing decision produced by an AI agent must be validated against a strict JSON schema before execution.

---

## 5. Five-Phase Editing Intelligence Roadmap

```
+-----------------------------------------------------------------------------------+
|                     SIDE EDITING INTELLIGENCE: 5-PHASE ROADMAP                    |
+-----------------------------------------------------------------------------------+

[PHASE 1: Reference Video Intelligence]
- Ingest Tape #021, #022, #023, #024, #025
- Extract cut duration, average shot length (ASL), visual motion vectors
- Tooling: PySceneDetect (OpenCV backend), FFmpeg ffprobe
- Deliverable: reference_pacing_profile.json

[PHASE 2: Audio-Visual Intelligence]
- Extract dialogue transcripts, word-level timestamps, voice activity detection (VAD)
- Benchmark Indonesian GTA RP transcription accuracy (WER) on Tape #022
- Map dialogue density, speech-to-pause ratios, background music ducking curves
- Tooling: faster-whisper (CPU INT8), FFmpeg ebur128/astats
- Deliverable: reference_audio_dialogue_profile.json

[PHASE 3: Editing Technique Intelligence]
- Formulate GTA V RP narrative cutting heuristics:
  * Hook Beat (0-3s): High-energy visual or intriguing speech punchline
  * Context/Setup (3-10s): Dialogue pacing, character establishment
  * Escalation/Climax (10-30s): Rapid cut pacing, action synchronization
  * Punchline/Outro: Subtitle card freeze, brand watermark emphasis
- Tooling: OpenTimelineIO / Cut-as-Code schema
- Deliverable: editing_technique_rules.json

[PHASE 4: Adaptive Editing Decision Engine]
- Ingest raw multi-hour VOD footage (e.g. Tes Concat.mp4)
- Propose candidate 30-60s rough cuts matching the reference pacing profile
- Generate inspectable, human-readable draft timelines in JSON
- Deliverable: candidate_edit_proposal.json

[PHASE 5: Integration & Quality Validation]
- Assemble proposed timeline via FFmpeg QSV hardware pipeline and Remotion typography
- Validate rendered deliverable through 7-gate automated quality validation (qa_validate.py)
- Confirm exact compliance with @side.ox brand guidelines
- Deliverable: fully rendered, verified GTA V RP TikTok shorts
```

---

## 6. Implementation Guardrails & Epistemic Boundaries

1. **Hardware Envelope Strictness**: All future implementations must operate strictly within the Intel Core i3-1215U and Intel UHD envelope. Heavy neural frameworks (PyTorch CUDA, MMAction2, large local LLMs) are barred from local core pipelines [OPS].
2. **Deterministic Rendering Boundary**: AI intelligence is restricted to decision-making, pacing analysis, and rough-cut proposal. Final video compositing must remain 100% deterministic through FFmpeg and Remotion [VLM].
3. **Preservation of Brand Identity**: Reference videos inform cutting rhythm, dialogue density, and scene transitions, but NEVER overwrite the `@side.ox` layout geometry (460/1000/460), Montserrat Bold watermark, or Bungee Regular subtitles [VLM].
4. **Epistemic Integrity**: Third-party benchmark figures, model estimates, and local measurements must never be conflated. Any performance metric cited in technical reports must state its provenance explicitly.
