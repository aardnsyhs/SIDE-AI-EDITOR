# AGENTS.md: SIDE AI Video Editor Operating Charter

This document governs the behavior, boundaries, and execution rules for all AI agents working in this repository.

---

## 1. Project Purpose & Product Vision

SIDE AI Video Editor is a specialized local desktop application for editing GTA V Roleplay (FiveM) long-form stream recordings (VODs) into branded, publication-ready vertical videos (TikTok / Shorts / Reels) for the [@side.ox](https://www.tiktok.com/@side.ox) brand.

The core product workflow:
1. User selects a local GTA V RP VOD recording.
2. AI-assisted analysis inspects the footage within bounded hardware limits to discover and rank candidate roleplay moments (dialogue density, pacing, chases, comedic timing, dramatic story arcs).
3. Human user reviews, adjusts, and approves proposed clips through a dedicated UI.
4. Deterministic rendering pipeline applies brand-calibrated typography, 3-band layout, audio normalization, and Intel QSV hardware encoding to produce 9:16 vertical video.
5. Automated quality assurance validates audio, layout, typography, and container compliance before final export.

For product scope, acceptance criteria, and non-goals, consult the authoritative [PRD.md](file:///D:/SIDE-AI-EDITOR/PRD.md).

---

## 2. Link to Authoritative Product Requirements

The single source of truth for product definition is:
- **Product Requirements Document:** [PRD.md](file:///D:/SIDE-AI-EDITOR/PRD.md)

Agents must never expand requirements, add phases, or alter the definition of completion without explicit written authorization from the user.

---

## 3. Architecture Principles: Separation of Concerns

The repository enforces a strict two-plane architecture:

### Plane 1: Intelligence & Recommendation Plane (Probabilistic / AI)
- Analyzes candidate metadata, VOD audio/visual characteristics, pacing, and dialogue.
- Suggests candidate slice boundaries, captions, and narrative tags.
- Output is strictly advisory. Recommendations require user confirmation before timeline assembly.
- Implemented in Python (`scripts/intelligence/`).

### Plane 2: Editing, Mastering & Rendering Plane (Deterministic / Engine)
- Consumes user-approved timeline decisions and generates final audiovisual deliverables.
- Enforces exact pixel coordinates, typography metrics, and audio mastering thresholds.
- Consumes configuration files as the Single Source of Truth (`config/layout.json`, `config/typography.json`, `config/audio.json`).
- Executes through FFmpeg (Intel QSV hardware acceleration) and Remotion React compositor (`scripts/qsv_pipeline.py`, `src/`).

AI models must never bypass deterministic specifications or hardcode visual parameters into renderers.

---

## 4. Visual Identity & Brand Invariants

The `@side.ox` visual identity has been calibrated against empirical ground truth and must be preserved:

- **Canvas Geometry:** 1080x1920 (9:16 vertical), 60.0 fps, BT.709, YUV420p.
- **Three-Band Layout:**
  - Top blur band: exactly 460px height (`gblur=sigma=12`, brightness `-0.02`).
  - Center sharp band: exactly 1000px height ($Y=460$ to $Y=1460$).
  - Bottom blur band: exactly 460px height (`gblur=sigma=12`, brightness `-0.02`).
- **Watermark Specification:**
  - Content: `[ SIDE ] • oX`
  - Font: Montserrat Bold 700 (`assets/fonts/Montserrat-Bold.ttf`).
  - Font Size: `38px` (width $251 \pm 5$px, height $35 \pm 4$px).
  - Color & Opacity: `rgba(255, 255, 255, 0.90)`.
  - Position Anchor: `anchor_y: 428` (visual center $X=539.5, Y=430.5$).
  - Shadow: Disabled (`none`).
- **Subtitle Specification:**
  - Font: Bungee Regular (`assets/fonts/Bungee-Regular.ttf`).
  - Font Size: `54px` (single-line glyph height $35.5 \pm 2$px).
  - Outline Stroke: `6.0px` solid black (`#000000`).
  - Anchor: `anchor_y: 1562` (card center $Y=1562 \pm 1.5$px).
  - Directional Shadow: Disabled (`none`).
  - Safe Margins: Max width 920px (80px horizontal padding).
- **Audio Mastering:**
  - Integrated Loudness: -16.0 LUFS ($\pm 0.5$ LUFS).
  - True Peak: -2.5 dBFS maximum.
  - Background Music: Sidechain ducked under speech (-18 dB to -24 dB relative).

Agents must never alter visual geometry, typography anchors, or outline stroke weights in `config/typography.json` or `config/layout.json` unless explicitly authorized for calibration.

---

## 5. Scope & Phase Authorization Rules

Work in this repository proceeds in authorized phases. An agent must never begin work on a phase that has not been explicitly authorized:

- **Phase 1 (Discovery & Baseline):** COMPLETE and FROZEN.
- **Phase 2A (Curation Engine & Scoring):** COMPLETE, AUDITED, and FROZEN.
- **Phase 2B (External Media Acquisition):** STRICTLY NOT AUTHORIZED.
- **Phase 2C (Empirical Benchmarking):** STRICTLY NOT AUTHORIZED.
- **Phase 3 (Local VOD Ingestion & In-App UI):** COMPLETE, ACCEPTED, and FROZEN (Slices 3B.1-3B.4 and Rendering Pipeline Integration accepted).
- **Phase 4A (Unified Multi-Modal Candidate Scorer):** ACCEPTED and CLOSED.
- **Phase 4B-4D (Subsequent Highlight Milestones):** PENDING AUTHORIZATION (Strictly not authorized).
- **Phase 5 (End-to-End Pipeline Integration):** PENDING AUTHORIZATION.

### Phase 4A Milestone Closure & Recorded Limitations
Phase 4A (Unified Multi-Modal Candidate Scorer) is formally accepted and closed.
Verified capabilities:
- Multi-modal timeline integration, candidate window clustering, and transparent scoring breakdowns.
- Accurate boundary margin tracking (actual_pre_margin_sec, actual_post_margin_sec) and temporal visual coverage.
- Safe fallbacks for missing confidence (null) and scenario (UNKNOWN).
- Full compatibility with Desktop Review Workspace and rendering handoff contracts.

Empirical Limitations Recorded During Acceptance:
1. **Silero VAD False-Negative Behavior:** In real GTA V RP stream footage with loud background game sound, music, and engine rumble, Silero VAD v5 output low probabilities (max 0.037), misclassifying intervals as silent action (P2B). Faster-Whisper demonstrated that Indonesian dialogue was present in the audio.
2. **Visual-Only Scored Candidates:** The candidates produced during real-media validation were VISUAL_ONLY with ranking scores clamped to 0.0 due to highway cruising motion penalties without speech corroboration.
3. **Highlight Discovery Effectiveness Unverified:** Full pipeline execution, data contracts, and error handling were verified on real footage, but ranking effectiveness and meaningful highlight discovery on multi-hour VODs have not yet been empirically established.

External reference acquisition is a supporting research subsystem, not a blocking prerequisite for the core editor MVP. Agents must focus on the primary product goal: local VOD editing.

---

## 6. Engineering, Environment & Testing Rules

### Virtual Environments
- Production & Ingestion: Local `.venv` (Python 3.12).
- Visual Forensics: Dedicated `.venv-forensics`.
- Editing Intelligence: Dedicated `.venv-intelligence`.
- Node.js runtime: v20+ for Remotion compositor (`package.json`).

### Hardware Baseline & Execution Limits
The authoritative development machine profile is:
- **CPU:** Intel Core i3-1215U (6 cores: 2 Performance cores, 4 Efficient cores, 8 logical threads).
- **GPU:** Intel UHD Graphics (integrated, shared system memory, 64 EUs).
- **RAM:** 16 GB DDR4 (2 x 8 GB dual-channel).
- **OS:** Windows 11.
- **Hardware Acceleration:** Intel Quick Sync Video (QSV) via `h264_qsv` (Intel Media SDK / oneVPL via FFmpeg). CPU `libx264` fallback.
- **Hardware Constraints:**
  - No CUDA, NVIDIA GPU, or discrete VRAM is available. Do not write code or tests requiring CUDA or NVENC.
  - Background worker concurrency must not exceed 4 threads to keep the system and UI responsive on the 2P+4E architecture.
  - Video and audio models must run on CPU or DirectML/OpenVINO with quantized or lightweight architectures.

### Dependency Rules
- No global package installations (`pip install` without active virtual environment).
- No speculative dependencies. Use standard library or existing dependencies.
- Changes to dependencies require updating `requirements.txt` or `package.json`.

### Testing Requirements
- Every code change must be validated against existing unit and regression tests before completion.
- Automated tests must cover edge cases, boundaries, and adversarial inputs.
- Test counts must be reported explicitly: passed, failed, skipped, total.

---

## 7. Security, Provenance & Trust Boundaries

External data entering the repository (metadata, crawlers, public URLs, third-party JSON) is untrusted:

1. **Untrusted Input Rule:** No candidate record, crawler payload, or external JSON may establish trusted status (such as official server verification or transport verification) through self-supplied strings or boolean flags.
2. **Attributable Provenance Rule:** Verification states can only be asserted by authenticated internal adapters, local registries, or cryptographic signatures passed directly by the internal runtime.
3. **Fail-Closed Default:** If provenance is missing, unverified, or unrecognized, the system must assign `UNKNOWN` or fallback states. It must never award favorable scores or access permissions by default.

---

## 8. Media Access, Licensing & Platform Compliance Boundaries

1. **Strictly Read-Only External Access:** Agents are forbidden from downloading external media streams, invoking unauthorized video extraction tools, or bypassing platform terms of service.
2. **License Governance:**
   - Creative Commons licenses must be evaluated per intended operation (`METADATA_INSPECTION`, `AUDIOVISUAL_ANALYSIS`, `CONTENT_ADAPTATION`, `COMMERCIAL_DISTRIBUTION`).
   - ShareAlike (SA) and NoDerivatives (ND) restrictions must be respected. ShareAlike content cannot be remixed into proprietary deliverables.
   - Fair use is never automatically inferred.
3. **Platform Terms Compliance:** Automated stream extraction against standard platform terms (YouTube, TikTok) is classified as `RESTRICTED` unless authenticated developer API agreements exist.
4. **Independent Gating:** Acquisition authorization requires all three gates (Technical Access, Rights/Permissions, Platform Terms) to be explicitly eligible.

---

## 9. Git, Working Tree & Asset Preservation Rules

1. **Dirty Working Tree Awareness:** The repository contains pre-existing tracked modifications and untracked research artifacts. Agents must never run destructive commands:
   - FORBIDDEN: `git reset --hard`, `git clean -fd`, `git stash drop`, `git checkout -- .`.
   - FORBIDDEN: `git add -A` or staging unrelated pre-existing modified files.
2. **Preservation of Tracked Modifications:** Exactly 13 pre-existing tracked modified files must remain intact unless specifically assigned for editing.
3. **Reference Library Invariant:** Exactly 26 reference records in `data/reference-library/` (5 internal ground truth, 21 external records) must be preserved. Internal records must never be modified, deleted, or mixed into external scoring.
4. **No Autonomous Commits:** Agents must not stage, commit, push, or branch without explicit instruction from the user.

---

## 10. Mandatory Agent Reporting & Evidence Standards

Every agent report must follow the Ponytail communication style:
- Lean, direct, short sentences, everyday words.
- Explain technical terms on first use.
- Use GitHub-style markdown formatting.
- FORBIDDEN: Em dashes (`—`). Use commas, colons, hyphens, or parentheses.
- Label evidence explicitly:
  - `VERIFIED`: Directly inspected, executed, or tested in the current environment.
  - `DOCUMENTED`: Supported by authoritative reference files or existing specifications.
  - `UNKNOWN`: Insufficient evidence or unverified assumptions.
- End every report with clear next steps and open questions for the user.
