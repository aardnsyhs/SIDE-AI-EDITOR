# Phase 3B: Data Models Specification
# Schemas for Multi-Modal Jobs, Triage, 3-Tier Temporal Context, and Highlights

**Document Version:** 2.0.0 (Corrected and Frozen)  
**Schema Language:** JSON Schema / Python Dataclasses  
**Target:** Local-First Persistence (`.side-cache/vod-analysis/<job_id>/`)

---

## 1. Multi-Modal Analysis Job Schema

Represents the end-to-end execution lifecycle of a VOD analysis task:

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "title": "VodAnalysisJob",
  "type": "object",
  "required": ["job_id", "vod_id", "vod_path", "status", "created_at", "checkpoint"],
  "properties": {
    "job_id": { "type": "string", "format": "uuid" },
    "vod_id": { "type": "string" },
    "vod_path": { "type": "string" },
    "status": {
      "type": "string",
      "enum": [
        "UNANALYZED",
        "QUEUED",
        "PREPARING",
        "COARSE_MULTI_MODAL_ANALYSIS",
        "MULTI_MODAL_TRIAGE",
        "DETAILED_ANALYSIS",
        "EVENT_AGGREGATION",
        "SCORING",
        "COMPLETED",
        "PAUSED",
        "FAILED",
        "CANCELED"
      ]
    },
    "created_at": { "type": "string", "format": "date-time" },
    "updated_at": { "type": "string", "format": "date-time" },
    "checkpoint": {
      "type": "object",
      "required": ["last_completed_chunk_index", "total_chunks", "chunk_duration_sec"],
      "properties": {
        "last_completed_chunk_index": { "type": "integer" },
        "total_chunks": { "type": "integer" },
        "chunk_duration_sec": { "type": "integer", "default": 600 },
        "completed_chunk_indices": { "type": "array", "items": { "type": "integer" } }
      }
    },
    "triage_summary": {
      "type": "object",
      "properties": {
        "total_duration_sec": { "type": "number" },
        "priority_1_sec": { "type": "number" },
        "priority_2a_sec": { "type": "number" },
        "priority_2b_sec": { "type": "number" },
        "priority_3_sec": { "type": "number" }
      }
    },
    "candidates_count": { "type": "integer", "default": 0 },
    "error_message": { "type": ["string", "null"] }
  }
}
```

---

## 2. Three-Tier Temporal Context Models

To avoid imposing a hard 20-90 second limit on narrative understanding, Phase 3B explicitly models three temporal horizons:

### 2.1 Macro Tier: Analysis Context Window (5 to 15 minutes)

Captures broad narrative progression, recurring characters, and overarching stream situations:

```json
{
  "title": "AnalysisContextWindow",
  "type": "object",
  "required": ["context_id", "start_sec", "end_sec", "dominant_activity"],
  "properties": {
    "context_id": { "type": "string" },
    "start_sec": { "type": "number" },
    "end_sec": { "type": "number" },
    "dominant_activity": {
      "type": "string",
      "enum": ["POLICE_PURSUIT", "COURTROOM_DRAMA", "ROBBERY_HEIST", "STREET_BANTER", "CASUAL_DRIVING", "COMBAT_SHOOTOUT"]
    },
    "participants": { "type": "array", "items": { "type": "string" } },
    "narrative_summary": { "type": "string" },
    "child_event_ids": { "type": "array", "items": { "type": "string" } }
  }
}
```

### 2.2 Meso Tier: Story Event (1 to 3 minutes)

Represents a specific roleplay incident or conversational exchange:

```json
{
  "title": "StoryEvent",
  "type": "object",
  "required": ["event_id", "context_id", "start_sec", "end_sec", "event_type", "primary_evidence"],
  "properties": {
    "event_id": { "type": "string" },
    "context_id": { "type": "string" },
    "start_sec": { "type": "number" },
    "end_sec": { "type": "number" },
    "duration_sec": { "type": "number" },
    "event_type": {
      "type": "string",
      "enum": ["CHASE", "DRAMA", "COMEDY", "COMBAT", "GENERAL"]
    },
    "primary_evidence": { "$ref": "#/definitions/EvidenceReference" },
    "child_candidate_ids": { "type": "array", "items": { "type": "string" } }
  }
}
```

### 2.3 Micro Tier: Highlight Candidate (20 to 90 seconds)

Represents the precise vertical short-form edit deliverable:

```json
{
  "title": "HighlightCandidate",
  "type": "object",
  "required": [
    "candidate_id",
    "event_id",
    "context_id",
    "nominal_start_sec",
    "nominal_end_sec",
    "duration_sec",
    "scores",
    "editorial_summary",
    "review_status"
  ],
  "properties": {
    "candidate_id": { "type": "string" },
    "event_id": { "type": "string" },
    "context_id": { "type": "string" },
    "nominal_start_sec": { "type": "number" },
    "nominal_end_sec": { "type": "number" },
    "duration_sec": { "type": "number" },
    "boundary_metadata": {
      "type": "object",
      "properties": {
        "speech_start_sec": { "type": "number" },
        "speech_end_sec": { "type": "number" },
        "pre_speech_pad_sec": { "type": "number" },
        "post_speech_buffer_sec": { "type": "number" },
        "nearest_visual_cut_sec": { "type": ["number", "null"] },
        "adaptive_cut_snapped": { "type": "boolean" }
      }
    },
    "long_range_context": {
      "type": "object",
      "properties": {
        "preceding_context_summary": { "type": "string" },
        "post_context_summary": { "type": "string" },
        "recurring_character_threads": { "type": "array", "items": { "type": "string" } }
      }
    },
    "scores": {
      "type": "object",
      "required": ["composite", "clarity", "vocal_energy", "action", "narrative", "standalone", "weights_used"],
      "properties": {
        "composite": { "type": "number", "minimum": 0, "maximum": 100 },
        "clarity": { "type": "number", "minimum": 0, "maximum": 1 },
        "vocal_energy": { "type": "number", "minimum": 0, "maximum": 1 },
        "action": { "type": "number", "minimum": 0, "maximum": 1 },
        "narrative": { "type": "number", "minimum": 0, "maximum": 1 },
        "standalone": { "type": "number", "minimum": 0, "maximum": 1 },
        "weights_used": {
          "type": "object",
          "properties": {
            "w_clarity": { "type": "number" },
            "w_energy": { "type": "number" },
            "w_action": { "type": "number" },
            "w_narrative": { "type": "number" },
            "w_standalone": { "type": "number" }
          }
        }
      }
    },
    "transcript_slice": {
      "type": "array",
      "items": {
        "type": "object",
        "properties": {
          "start": { "type": "number" },
          "end": { "type": "number" },
          "text": { "type": "string" },
          "words": {
            "type": "array",
            "items": {
              "type": "object",
              "properties": {
                "word": { "type": "string" },
                "start": { "type": "number" },
                "end": { "type": "number" },
                "confidence": { "type": "number" }
              }
            }
          }
        }
      }
    },
    "editorial_summary": {
      "type": "object",
      "properties": {
        "hook_sentence": { "type": "string" },
        "key_quote": { "type": "string" },
        "why_recommended": { "type": "string" }
      }
    },
    "review_status": {
      "type": "string",
      "enum": ["PENDING", "APPROVED", "DISCARDED", "EXPORTED"],
      "default": "PENDING"
    },
    "user_adjusted_start_sec": { "type": ["number", "null"] },
    "user_adjusted_end_sec": { "type": ["number", "null"] }
  }
}
```

---

## 3. Evidence Reference Schema

Records multi-modal feature signals that triggered event creation:

```json
{
  "definitions": {
    "EvidenceReference": {
      "type": "object",
      "properties": {
        "speech_density": { "type": "number" },
        "peak_rms_energy": { "type": "number" },
        "motion_energy_delta": { "type": "number" },
        "visual_transition_count": { "type": "integer" },
        "adaptive_sample_fps": { "type": "number", "default": 1.0 },
        "detected_audio_tags": {
          "type": "array",
          "items": {
            "type": "object",
            "properties": {
              "tag": { "type": "string" },
              "confidence": { "type": "number" },
              "timestamp_sec": { "type": "number" }
            }
          }
        }
      }
    }
  }
}
```
