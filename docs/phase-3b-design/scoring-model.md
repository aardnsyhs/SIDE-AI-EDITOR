# Phase 3B: Scoring Model Specification
# Multi-Factor Formula, Feature Calibration, and Deduplication

**Document Version:** 2.0.0 (Corrected and Frozen)  
**Target:** Python Highlight Scorer (`scripts/intelligence/candidate_scorer.py`)  
**Design Guarantee:** Transparent Explainability, Calibration Readiness, Zero Black-Box Weights

---

## 1. Multi-Factor Scoring Formula

The composite highlight score ($S_{\text{composite}}$) ranks candidate moments on a scale of $0.0$ to $100.0$:

$$S_{\text{composite}} = 100 \times \left( w_{\text{clarity}} S_{\text{clarity}} + w_{\text{energy}} S_{\text{energy}} + w_{\text{action}} S_{\text{action}} + w_{\text{narrative}} S_{\text{narrative}} + w_{\text{standalone}} S_{\text{standalone}} \right)$$

where all sub-scores $S_i \in [0.0, 1.0]$ and $\sum w_i = 1.0$.

---

## 2. Independent Sub-Score Definitions

Every sub-score represents a concrete physical, linguistic, or structural attribute:

### 2.1 Speech Clarity ($S_{\text{clarity}}$)
Measures dialogue intelligibility and transcription confidence:
$$S_{\text{clarity}} = \alpha_c \cdot \overline{\text{Confidence}}_{\text{whisper}} + (1 - \alpha_c) \cdot \left( 1.0 - \min(1.0, \frac{\text{NoiseRMS}}{\text{SpeechRMS}}) \right)$$
- If speech is absent (silent action / chase), $S_{\text{clarity}}$ is neutral ($0.50$) or replaced by the action-focused preset where $w_{\text{clarity}}$ is minimized.

### 2.2 Vocal Energy & Dynamics ($S_{\text{energy}}$)
Measures vocal excitement, elevated loudness, laughter, or shouting:
$$S_{\text{energy}} = \min\left(1.0, \frac{\text{RMS}_{95} - \text{RMS}_{\text{ambient}}}{3.0 \cdot \sigma_{\text{ambient}}} \right)$$
- Evaluates emotional spikes: screaming during a car crash, heated arguments, or explosive laughter.

### 2.3 Action & Kinetic Intensity ($S_{\text{action}}$)
Measures kinetic gameplay intensity, vehicle pursuits, shootouts, and environmental sound cues:
$$S_{\text{action}} = 0.5 \cdot \min\left(1.0, \frac{\overline{\Delta M}_{\text{motion}}}{\theta_{\text{motion\_max}}}\right) + 0.5 \cdot \max_{t} P_{\text{yamnet\_action}}(t)$$
- Combines optical frame differences with YAMNet audio event detections (sirens, gunshots, explosions, tire squeals, collisions).
- **Crucial Rule:** High visual motion and loud sirens award a high $S_{\text{action}}$ even when zero speech is detected.

### 2.4 Narrative Arc Structure ($S_{\text{narrative}}$)
Measures structural completeness within the candidate clip:
- **Hook (First 5 seconds):** Must contain an immediate speech prompt, loud sound, or high-motion event ($S_{\text{hook}} \in [0, 1]$).
- **Climax (Middle):** Peak energy or dense exchange.
- **Resolution (Last 5 seconds):** Natural conversational conclusion or dramatic visual resolution.
$$S_{\text{narrative}} = 0.4 \cdot S_{\text{hook}} + 0.3 \cdot S_{\text{climax}} + 0.3 \cdot S_{\text{resolution}}$$

### 2.5 Standalone Comprehensibility ($S_{\text{standalone}}$)
Evaluates whether a TikTok viewer without prior stream context can understand the clip:
- Checks whether dialogue references unknown entity IDs or starts mid-sentence.
- Checks whether the candidate clip connects logically to its parent context window.

---

## 3. Weight Presets and Calibration Process

To avoid freezing arbitrary weights without human evaluation, the scoring engine supports presets and a calibration procedure:

### 3.1 Initial Heuristic Weight Presets

| Feature Weight | Balanced Preset (Default) | Action / Chase Preset | Dialogue / Banter Preset |
| :--- | :--- | :--- | :--- |
| $w_{\text{clarity}}$ (Clarity) | 0.25 | 0.10 | 0.35 |
| $w_{\text{energy}}$ (Vocal Energy) | 0.25 | 0.30 | 0.20 |
| $w_{\text{action}}$ (Action & Sounds) | 0.20 | 0.40 | 0.05 |
| $w_{\text{narrative}}$ (Narrative Arc) | 0.15 | 0.10 | 0.25 |
| $w_{\text{standalone}}$ (Standalone Context)| 0.15 | 0.10 | 0.15 |

### 3.2 Human Calibration Procedure
1. Assemble a calibration set of 5 to 10 representative GTA RP stream recordings from local footage.
2. A human editor annotates candidate moments with qualitative labels: `Approved` (High Quality), `Marginal` (Needs Trimming), or `Rejected` (Boring / Bad Cut).
3. A calibration script runs multi-variable logistic regression or rank-order correlation (Spearman $\rho$) to optimize feature weights $w_i$ against human editorial consensus.
4. The desktop UI exposes the calibrated weights and allows the user to switch presets or adjust sliders in Settings.

---

## 4. Temporal IoU Deduplication

When multiple candidate proposals overlap around the same peak event, 1D temporal Intersection-over-Union (IoU) suppresses redundant variants:

$$\text{IoU}(C_A, C_B) = \frac{\max(0, \min(T_{\text{end}}^A, T_{\text{end}}^B) - \max(T_{\text{start}}^A, T_{\text{start}}^B))}{\max(T_{\text{end}}^A, T_{\text{end}}^B) - \min(T_{\text{start}}^A, T_{\text{start}}^B)}$$

### Suppression Rule
1. Sort all candidates descending by $S_{\text{composite}}$.
2. Iterate through the sorted list. For each candidate $C_A$, compare against all already accepted candidates $C_B$.
3. If $\text{IoU}(C_A, C_B) \ge 0.40$, suppress $C_A$ as a duplicate variant.
4. Output the top $K$ non-overlapping candidates (typically 10 to 20 clips per 4-hour VOD).
