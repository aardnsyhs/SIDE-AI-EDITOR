# Phase 3B: State Machine and Checkpoint Specification

**Document Version:** 2.0.0 (Corrected and Frozen)  
**Target:** Python Background Worker (`scripts/intelligence/`) & Electron Main Process (`electron/main.js`)  
**Design Guarantee:** Deterministic Execution, Crash Resiliency, Zero Redundant Re-Analysis

---

## 1. Lifecycle State Machine Diagram

The analysis job transitions through explicit, monotonic stages:

```
                  +--------------+
                  |  UNANALYZED  |
                  +--------------+
                         |
                         v (vod:start-analysis)
                  +--------------+
                  |    QUEUED    |
                  +--------------+
                         |
                         v (worker spawned)
                  +--------------+
                  |  PREPARING   | (Stage 1: Probe metadata & audio extraction)
                  +--------------+
                         |
                         v
     +-----------------------------------------+
     |       COARSE_MULTI_MODAL_ANALYSIS       | (Stage 2A & 2B: Chunked VAD + 360p 1 fps visual)
     +-----------------------------------------+
                         |
                         v
     +-----------------------------------------+
     |           MULTI_MODAL_TRIAGE            | (Stage 2C: Build Priority 1, 2A, 2B, 3 ledger)
     +-----------------------------------------+
                         |
                         v
     +-----------------------------------------+
     |            DETAILED_ANALYSIS            | (Stage 3: Whisper INT8 + YAMNet + 10 fps probing)
     +-----------------------------------------+
                         |
                         v
     +-----------------------------------------+
     |            EVENT_AGGREGATION            | (Stage 4: 3-Tier Context -> Event -> Clip)
     +-----------------------------------------+
                         |
                         v
     +-----------------------------------------+
     |                 SCORING                 | (Stage 5: 5-Factor formula + IoU deduplication)
     +-----------------------------------------+
                         |
                         v
                  +--------------+
                  |  COMPLETED   | (Stage 6: UI review ready; audio scratch unlinked)
                  +--------------+

[Any Active State] --- (User Pause) ----------> [ PAUSED ]  ---> (Resume) ---> [Active State]
[Any Active State] --- (Process Crash/Error) -> [ FAILED ]  ---> (Retry)  ---> [Resume from Checkpoint]
[Any Active State] --- (User Cancel) ---------> [ CANCELED ] -> (Cleanup scratch files)
```

---

## 2. State Transition Definitions

| Current State | Target State | Triggering Condition | Actions Executed |
| :--- | :--- | :--- | :--- |
| `UNANALYZED` | `QUEUED` | User clicks "Analyze Highlights" in UI. | Job entry registered in `vod-registry.json`. |
| `QUEUED` | `PREPARING` | Worker process initialized. | Spawn Python worker with `BELOW_NORMAL_PRIORITY_CLASS`. |
| `PREPARING` | `COARSE_MULTI_MODAL_ANALYSIS` | Container verified, audio extracted. | Initialize 10-minute chunk ledger in `checkpoint.json`. |
| `COARSE_MULTI_MODAL_ANALYSIS` | `MULTI_MODAL_TRIAGE` | All 10-minute chunks analyzed for VAD and motion. | Acoustic and visual features synchronized. |
| `MULTI_MODAL_TRIAGE` | `DETAILED_ANALYSIS` | Priority ledger generated. | Priority 1, 2A, 2B intervals scheduled. Non-speech action preserved. |
| `DETAILED_ANALYSIS` | `EVENT_AGGREGATION` | Speech transcription and YAMNet completed. | Intermediate scratch WAV unlinked. Whisper memory freed. |
| `EVENT_AGGREGATION` | `SCORING` | Events snapped to speech pauses and visual cuts. | Candidates structured with 3-tier temporal context. |
| `SCORING` | `COMPLETED` | Composite scores computed and deduplicated. | `candidates.json` persisted; IPC notification sent to UI. |
| `[Active]` | `PAUSED` | User clicks "Pause" in UI. | Worker finishes active 10-minute chunk, writes checkpoint, yields CPU. |
| `PAUSED` | `[Active]` | User clicks "Resume" in UI. | Worker reloads `checkpoint.json` and resumes next chunk. |
| `[Active]` | `FAILED` | Process error or unhandled exception. | Exception trace logged; checkpoint preserved for retry. |
| `[Active]` | `CANCELED` | User clicks "Cancel" in UI. | Subprocess killed; temporary scratch files unlinked immediately. |

---

## 3. Checkpointing and Crash Recovery Protocol

To protect long-running analysis runs (up to 45 minutes on a 4-hour VOD) against crashes or power interruptions, the engine uses a 10-minute chunk checkpoint ledger (`checkpoint.json`).

### 3.1 Checkpoint Ledger Structure

```json
{
  "job_id": "9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d",
  "vod_path": "D:/SIDE-AI-EDITOR/media/VOD_2026-11-20.mp4",
  "chunk_size_sec": 600,
  "total_chunks": 24,
  "coarse_stage": {
    "completed_chunks": [0, 1, 2, 3, 4],
    "last_completed_timestamp_sec": 3000.0,
    "feature_files": {
      "vad_mask": "vad_mask.npy",
      "rms_curve": "rms_curve.npy",
      "visual_motion": "visual_motion.npy"
    }
  },
  "detailed_stage": {
    "completed_intervals": [0, 1, 2],
    "transcript_cache": "transcript_chunks.json"
  }
}
```

### 3.2 Resumption Logic

When an analysis job starts:
1. Engine checks for existing `.side-cache/vod-analysis/<job_id>/checkpoint.json`.
2. If present, it validates the integrity of recorded `.npy` feature files.
3. In `COARSE_MULTI_MODAL_ANALYSIS`, execution skips already completed 10-minute chunks and resumes at chunk `N + 1`.
4. In `DETAILED_ANALYSIS`, already transcribed speech intervals are loaded from `transcript_chunks.json` without re-running Whisper.
5. Zero redundant computation is performed on completed intervals.
