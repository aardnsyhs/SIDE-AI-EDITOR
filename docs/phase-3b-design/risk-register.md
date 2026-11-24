# Phase 3B: Risk Register and Mitigation Strategy

**Document Version:** 2.0.0 (Corrected and Frozen)  
**Target:** Phase 3B Architecture and Technology Stack  
**Scope:** Technical, Operational, Legal, and Performance Risk Analysis

---

## 1. Risk Evaluation Matrix

| Risk ID | Risk Category | Severity | Likelihood | Impact Area | Primary Mitigation Strategy |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **RSK-01** | Performance | High | Medium | CPU / Memory | Multi-modal triage limits detailed analysis; 4-thread pool with `BELOW_NORMAL_PRIORITY_CLASS`. |
| **RSK-02** | Speech Accuracy | Medium | High | Indonesian Slang | Indonesian GTA RP prompt conditioning in faster-whisper; editable transcript in UI. |
| **RSK-03** | UI Responsiveness | High | Medium | Desktop Usability | Process priority `BELOW_NORMAL_PRIORITY_CLASS`; IPC progress events throttled to 1 Hz. |
| **RSK-04** | Process Stability | Medium | Medium | Long-running VODs | 10-minute chunked checkpoint ledger enables instant crash recovery. |
| **RSK-05** | Content Coverage | High | Medium | Silent Chases | Independent visual motion and acoustic sound paths prevent discarding non-speech action. |
| **RSK-06** | Boundary Clipping | High | Low | Editorial Quality | Dynamic sentence boundary snapping + mandatory >=1.0s trailing silence buffer. |
| **RSK-07** | Licensing Compliance| High | Low | Commercial Rights | Remotion Free License eligibility (<3 employees); MIT/Apache-2.0 models; zero external scraping. |
| **RSK-08** | Environment Drift | Medium | Low | Python Wheels | Phase 3B restricted to `.venv-intelligence` (Python 3.12.10) where binary wheels are verified. |

---

## 2. In-Depth Risk Analysis and Mitigations

### 2.1 RSK-01: CPU Overload and Memory Thrashing on Intel Core i3-1215U
- **Description:** The Core i3-1215U has 2 Performance cores and 4 Efficient cores with 16 GB shared memory. Heavy neural networks across a 4-hour VOD simultaneously would cause thermal throttling, frame drops, and memory swapping.
- **Mitigation:**
  1. Multi-modal triage funnel: Lightweight coarse pass (Silero VAD + 360p 1 fps motion) runs first at >15x real-time `[AEH]`.
  2. Detailed pass (faster-whisper INT8 + YAMNet) runs exclusively on prioritized intervals.
  3. Worker concurrency strictly capped to 4 threads (`OMP_NUM_THREADS=4`), and process priority is set to `BELOW_NORMAL_PRIORITY_CLASS`.
  4. Sequential model lifecycle: Whisper and LLM models are never loaded into memory simultaneously.

### 2.2 RSK-02: Misrecognition of Indonesian Roleplay Slang and Code-Switching
- **Description:** GTA V RP players frequently code-switch between Indonesian, regional slang, English gaming terms, and FiveM-specific jargon (e.g., *warga*, *senpi*, *sultan*, *mengkudeta*, *tilang*, *cutdown*, *rob*). Default multilingual Whisper models can misinterpret these terms.
- **Mitigation:**
  1. Inject a static GTA RP domain prompt prefix into faster-whisper inference:
     `"Percakapan GTA V Roleplay Indonesia: warga, polisi, senpi, rampok, sultan, tilang, komandan, mobil, paleto."`
  2. Implement an editable transcript view in the desktop UI so editors can adjust or correct burned subtitle spelling before final render.
  3. Boundary clipping relies on speech pauses rather than perfect word syntax, ensuring high-energy banter is never dropped due to spelling mismatches.

### 2.3 RSK-05: Non-Speech Roleplay Action Destruction
- **Description:** Naive video editors rely solely on speech activity to find highlights, permanently discarding silent car pursuits, sniper standoffs, and kinetic gameplay stunts.
- **Mitigation:**
  1. Independent visual motion path computes frame-to-frame optical differences across the entire stream.
  2. Non-speech intervals with high visual motion or acoustic sound spikes (sirens, crashes) are classified as Priority 2B in the triage ledger.
  3. Priority 2B intervals are forwarded to detailed analysis and scored with the Action-focused preset.

### 2.4 RSK-07: Remotion and Technology Licensing Governance
- **Description:** Inadvertently violating third-party software licenses or cloud terms.
- **Mitigation:**
  1. Remotion is governed under the Remotion License. Verified eligible for the Free License for individuals and small entities (<3 employees, <$1M revenue/funding).
  2. Underlying machine learning models (Silero VAD, faster-whisper, YAMNet, Qwen) carry permissive MIT or Apache-2.0 licenses.
  3. 100% offline local-first execution. Zero external downloading, streaming, or API billing.

### 2.5 RSK-08: Python Runtime and C-Extension Wheel Compatibility
- **Description:** Attempting to run machine learning C-extensions (CTranslate2, onnxruntime, scenedetect) in Python 3.15 causes wheel collection failures.
- **Mitigation:**
  1. Host video probing helpers remain in `.venv` (Python 3.15).
  2. Phase 3B analysis workers execute strictly within `.venv-intelligence` (Python 3.12.10) where precompiled Windows binary wheels are verified.
