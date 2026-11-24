# Phase 3B: Desktop UI Integration and Human-in-the-Loop Review

**Document Version:** 2.0.0 (Corrected and Frozen)  
**Target:** Electron Desktop App (`electron/`, `src/app/`)  
**Design Philosophy:** Advisory AI, Total Human Control, High Keyboard Productivity

---

## 1. Architectural Role and Principles

The Phase 3B user interface is an advisory review workspace. AI generates candidate highlight proposals, but human roleplay editors retain final editorial control.

### Core UI Principles

1. **Advisory by Default:** Highlight candidates are proposals. No candidate is rendered, exported, or altered without explicit human approval.
2. **Explainable Recommendations:** Every candidate displays the exact reasons for its selection, including vocal energy, scene pace, and dialogue keywords.
3. **Frictionless Boundary Adjustment:** Trimming in-points and out-points is instantaneous via dual-handle timeline sliders and keyboard hotkeys.
4. **Synchronized Multi-Modal Inspection:** Video playback, audio waveform, and dialogue transcript move in locked synchronization.
5. **Long-Range Context Inspection:** Editors can view the broader 5-15 minute narrative context window to understand what led up to a scene without lengthening the short-form clip.

---

## 2. Desktop Navigation and Workflow Integration

The Phase 3B UI integrates into the existing Phase 3A Electron application (`src/app/`):

```
+------------------------------------------------------------------------------------+
|  SIDE AI VIDEO EDITOR                                      [ _ ] [ 口 ] [ X ]      |
+------------------------------------------------------------------------------------+
|  [VOD Library]   [Highlight Review]   [Timeline / Render]   [Settings]              |
+------------------------------------------------------------------------------------+
|  Active VOD: VOD_2026-11-20_GTA_RP.mp4 (4h 12m)                                    |
|  Analysis Status: [COMPLETED] 16 Candidate Highlights Discovered                   |
+------------------------------------------------------------------------------------+
|                                                                                    |
|  +------------------------------------------+  +--------------------------------+  |
|  |                                          |  | Candidate Queue (16)           |  |
|  |           Master Preview Player          |  | Preset: [Balanced] [Action]    |  |
|  |            (16:9 or 9:16 Crop)           |  | Filter: [All] [Chase] [Drama]  |  |
|  |                                          |  |                                |  |
|  +------------------------------------------+  | [#1] Score: 94  [CHASE] 48s    |  |
|  |  Waveform and Dual-Handle Timeline       |  | "Pengejaran sengit di paleto"  |  |
|  |  [<===In===|=========Playhead========Out==>] | [APPROVED]                     |  |
|  +------------------------------------------+  |                                |  |
|  |  Synchronized Dialogue Transcript        |  | [#2] Score: 88  [COMEDY] 34s   |  |
|  |  "Warga: Ampun pak, saya cuma lewat..."  |  | "Sultan kena tilang polisi"    |  |
|  +------------------------------------------+  | [PENDING REVIEW]               |  |
|  |  Macro Context: [Traffic Stop Escalates] |  |                                |  |
|  +------------------------------------------+  | [#3] Score: 82  [ACTION] 42s   |  |
|  |  [Discard (X)]    [Save Draft]    [Approve & Export (A)]                     |  |
|  +------------------------------------------------------------------------------+  |
+------------------------------------------------------------------------------------+
```

---

## 3. UI Component Specifications

### 3.1 Master Preview Player

Located in `src/app/components/review/MasterPlayer.tsx`:
- **Source Playback:** Native HTML5 video player backed by Electron safe local file streaming.
- **Brand Geometry Overlay:** Toggle button renders exact `@side.ox` vertical guides:
  - Top blur band: 460px height.
  - Center sharp band: 1000px height.
  - Bottom blur band: 460px height.
  - Watermark anchor: Montserrat Bold 38px at $Y=428$.
  - Subtitle anchor: Bungee Regular 54px at $Y=1562$.

### 3.2 Interactive Dual-Handle Trim Timeline

Located in `src/app/components/review/TrimTimeline.tsx`:
- **Waveform Canvas:** Visualizes RMS audio energy curve and detected speech regions.
- **Draggable Trim Handles:**
  - `In-Handle`: Adjusts start timestamp. Snaps to speech pauses and visual scene cuts.
  - `Out-Handle`: Adjusts end timestamp. Enforces mandatory trailing silence buffer (>=1.0s).
- **Duration Badge:** Color-coded short-form duration indicator:
  - Green (30s to 60s): Optimal TikTok duration.
  - Yellow (20s to 30s or 60s to 90s): Acceptable duration.
  - Red (<20s or >90s): Out of bounds.

### 3.3 Synchronized Transcript Viewer

Located in `src/app/components/review/TranscriptViewer.tsx`:
- Word-level playback following: active spoken word highlights in real-time.
- Click-to-seek: clicking any word immediately seeks the video playhead to that timestamp.
- In-place typo editing: allows human editor to correct slang spellings before burning subtitles.

### 3.4 Candidate Queue & Score Inspector

Located in `src/app/components/review/CandidateCard.tsx`:
- Displays composite score (`0-100`) and individual sub-scores:
  - Clarity, Vocal Energy, Action Intensity, Narrative Arc, Standalone Context.
- Score Preset Selector: Allows switching between `Balanced`, `Action / Chase`, and `Dialogue / Banter` weight sets.
- Long-Range Context Expander: Summarizes the parent 5-15 minute narrative context window.

---

## 4. Electron IPC Protocol

| Channel Name | Direction | Payload | Purpose |
| :--- | :--- | :--- | :--- |
| `vod:start-analysis` | Renderer -> Main | `{ vodId, preset }` | Spawns Python worker in `.venv-intelligence`. |
| `vod:pause-analysis` | Renderer -> Main | `{ jobId }` | Signals worker to finish active 10-minute chunk and pause. |
| `vod:resume-analysis` | Renderer -> Main | `{ jobId }` | Resumes worker from last completed checkpoint chunk. |
| `vod:cancel-analysis` | Renderer -> Main | `{ jobId }` | Kills subprocess and unlinks scratch files. |
| `vod:progress-event` | Main -> Renderer | `{ jobId, stage, percent, etaSeconds }` | Broadcasts 1 Hz progress updates to UI. |
| `vod:get-candidates` | Renderer -> Main | `{ vodId }` | Loads `candidates.json` from project cache. |
| `vod:update-candidate` | Renderer -> Main | `{ candidateId, startSec, endSec, status }` | Persists user trim adjustments. |
| `vod:export-candidate` | Renderer -> Main | `{ candidateId, target }` | Handoff to Remotion composition and QSV render queue. |
