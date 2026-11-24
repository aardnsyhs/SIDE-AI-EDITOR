# Phase 3B: Resource Budget and Hardware Execution Limits

**Document Version:** 2.0.0 (Corrected and Frozen)  
**Target Architecture:** Intel Core i3-1215U / 16 GB DDR4 / Intel UHD Graphics / Windows 11  
**Execution Context:** Local Desktop Workstation (Local-First, Zero Cloud API)

---

## 1. Hardware Baseline and CPU Scheduling Reality

The user workstation is an Intel Core i3-1215U (Alder Lake) running Windows 11:
- 2 Performance Cores (Golden Cove, 4 threads with hyper-threading).
- 4 Efficient Cores (Gracemont, 4 threads without hyper-threading).
- 8 logical threads total across a 15W TDP power envelope.

### 1.1 Concurrency vs Core Affinity (Clarification)
- **Thread Concurrency Limit:** Setting `OMP_NUM_THREADS=4`, `MKL_NUM_THREADS=4`, and `torch.set_num_threads(4)` restricts the Python analysis worker pool to 4 concurrent worker threads.
- **Scheduler Dispatch:** Limiting concurrency does **not** physically reserve or lock threads exclusively to the 4 Efficient cores. The Windows OS thread scheduler dynamically migrates threads across P-cores and E-cores based on system-wide priority, thermals, and core availability.
- **Process Priority Management:** To prevent background analysis from degrading desktop responsiveness, the Electron main process spawns the Python worker with Windows process class `BELOW_NORMAL_PRIORITY_CLASS` (`0x00004000`). This ensures that Windows desktop compositor threads, Chromium UI rendering, and audio playback take precedence during CPU contention.
- **UI Frame Rate Target:** Chromium rendering must maintain >= 50 fps during active background analysis `[AEH]`.

---

## 2. Memory (RAM) Budget: Average vs Peak

All memory estimates are explicitly labeled as analytical estimations `[AEH]` until locally benchmarked:

```
Total Physical RAM: 16,384 MB (16.0 GB)
+---------------------------------------------------------------------------------+
| Windows 11 OS + Background Services: ~3,800 MB (23.2%)                         |
+---------------------------------------------------------------------------------+
| Electron Desktop App (Main + Chromium UI Renderer): ~550 MB (3.4%)             |
+---------------------------------------------------------------------------------+
| SIDE Analysis Worker (Average): ~950 MB (5.8%)                                  |
| SIDE Analysis Worker (Peak Spikes): <= 2,250 MB (13.7%)                         |
+---------------------------------------------------------------------------------+
| System File Cache & Buffers: ~1,500 MB (9.2%)                                   |
+---------------------------------------------------------------------------------+
| Free System Headroom (Safety Buffer): ~7,584 MB (46.3%)                         |
+---------------------------------------------------------------------------------+
```

### 2.1 Subsystem Memory Breakdown

| Subsystem Component | Idle Memory | Average Active Memory | Peak Memory Spikes | Model Eviction Strategy |
| :--- | :--- | :--- | :--- | :--- |
| **Electron Main Process** | 85 MB | 120 MB | 160 MB | Resident process. |
| **Chromium UI Renderer** | 180 MB | 280 MB | 450 MB | Releases unmounted views. |
| **FFmpeg Audio Extractor** | 0 MB | 45 MB | 90 MB | Subprocess unlinks after Stage 1. |
| **Silero VAD v5 (ONNX)** | 0 MB | 75 MB | 95 MB | Unloaded after Stage 2 completion. |
| **PySceneDetect + OpenCV** | 0 MB | 110 MB | 180 MB | 360p frame buffers; flushed per chunk. |
| **faster-whisper (base-int8)**| 0 MB | 140 MB | 220 MB | Baseline candidate; loaded only in Stage 3. |
| **faster-whisper (small-int8)**| 0 MB | 450 MB | 780 MB | Comparison candidate; loaded only in Stage 3. |
| **YAMNet (ONNX Runtime)** | 0 MB | 55 MB | 80 MB | Retained during Stage 3; unloaded after. |
| **Qwen2.5-1.5B (Optional)** | 0 MB | 1,150 MB | 1,380 MB | Optional research only; sequential swap. |

### 2.2 Model Swapping and Memory Reclamation
1. Whisper model weights are loaded lazily when entering Stage 3 (Detailed Analysis).
2. Upon Stage 3 completion, Whisper and YAMNet instances are explicitly deleted and garbage collected (`gc.collect()`).
3. Under no circumstances are speech transcription models and LLM inference models resident in RAM simultaneously.

---

## 3. Storage and Scratch Disk Lifecycle (Recalculated)

A 4-hour 1080p60 VOD produces substantial media data. We recalculate disk usage to distinguish temporary scratch files from persistent project metadata:

### 3.1 Storage Footprint Breakdown (4-Hour VOD)

| Storage Artifact | Role | Format & Size per Hour | Total Size (4 Hours) | Retention Policy |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Extracted PCM Audio** | Temporary Scratch | 16 kHz Mono 16-bit WAV (~115.2 MB/h) | 460.8 MB | Auto-unlinked immediately upon Stage 3 completion. |
| **Piped Visual Frames** | Streaming Memory | Decoded 360p stream via stdout pipe | **0.0 MB** | Streamed directly to OpenCV in memory; zero disk write. |
| **Keyframe Sample Cache**| Persistent Review | JPEG (640x360, q=80, ~40 KB each) | ~35.0 MB (800 frames) | Retained for desktop candidate thumbnail display. |
| **Audio RMS / VAD Arrays**| Persistent Review | Binary NumPy (.npy) | 12.0 MB | Retained for interactive waveform display in UI. |
| **Whisper Transcript** | Persistent Review | Segmented JSON with word timestamps | 6.5 MB | Permanent project metadata in job directory. |
| **Checkpoint & State** | Transient Ledger | JSON (`checkpoint.json`) | 2.0 MB | Retained until user completes or purges job. |
| **Model Weight Cache** | Reusable Global Cache | Pretrained INT8 weights in `.side-cache/` | ~650.0 MB | Shared across all jobs (downloaded once per model). |

### 3.2 Scratch vs Persistent Totals
- **Peak Scratch Usage (During Active Stage 2 & 3):** ~1,166 MB (~1.17 GB).
- **Final Persistent Metadata Footprint (Post Completion):** ~55.5 MB per VOD.
- **Compliance withPRD Limit:** The peak active footprint of ~1.17 GB represents **<5% of the 25.0 GB limit**, leaving over 23.8 GB headroom.

---

## 4. Hardware Acceleration and Thermal Governance

1. **Intel Quick Sync Video (QSV):**
   - Reserved strictly for UI preview scrubbing and final 9:16 vertical render encoding.
   - Analysis frame downscaling is handled via CPU to prevent locking the QSV decoder instance.
2. **Thermal Dissipation on 15W TDP:**
   - Intel Core i3-1215U throttles sustained all-core clock rates if TDP limits are exceeded.
   - Running at 4 threads (`OMP_NUM_THREADS=4`) keeps CPU package power under 12W, preventing thermal throttling.
